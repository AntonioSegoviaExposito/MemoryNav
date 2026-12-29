import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWrite } from './files.js';
import { sourceIssue } from './guardrails.js';
import { parseStoredNote, upgradeMarkdown } from './note.js';
import { REVIEW_TAG, reviewDueMs } from './time.js';
import { INDEX_DIR, isUnderSubtree, normalizeNotePath, normalizeTreePath, resolveSafePath } from './paths.js';
import { ftsQuery, locateTerm, parseTerms, termsIn, titleStems } from './terms.js';

const SCHEMA_VERSION = 4;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

// bm25 weights: path, path_tokens, title, subtitle, tags, source, body.
const FTS_WEIGHTS = '0.0, 4.0, 12.0, 6.0, 10.0, 5.0, 1.0';
// Ranking of literal and regex hits by the field where they appear.
const FIELD_PRIORITY = { title: 40, tags: 30, subtitle: 20, path: 10, source: 15, body: 1 };
const MAX_SIMILAR = 3;
const DUPLICATE_TITLE_OVERLAP = 0.6;
export const IDENTICAL_CONTENT = 'identical content';

function isBusy(err) {
  return (err.errcode & 0xff) === SQLITE_BUSY;
}

/** While another process opens the same new index, this switch fails at once instead of honoring busy_timeout. */
function enableWal(db) {
  for (let attemptsLeft = 100; ; attemptsLeft--) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (err) {
      if (!isBusy(err) || attemptsLeft === 0) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function escapeLike(str) {
  return str.replace(/[\\%_]/g, '\\$&');
}

/** SQL conditions on `notes n` for a subtree and a set of required tags. */
function noteFilters({ prefix, tags = [] }) {
  const clauses = [];
  const params = [];
  if (prefix) {
    clauses.push(`(n.path = ? OR n.path LIKE ? ESCAPE '\\')`);
    params.push(prefix, `${escapeLike(prefix)}/%`);
  }
  for (const tag of tags) {
    if (tag === REVIEW_TAG) {
      clauses.push('n.review_due_ms < ?');
      params.push(Date.now());
      continue;
    }
    clauses.push('EXISTS (SELECT 1 FROM note_tags nt WHERE nt.path = n.path AND nt.tag = ?)');
    params.push(tag);
  }
  return { clauses, params };
}

const META = 'n.path, n.title, n.subtitle, n.tags_json, n.status, n.updated, n.review_due_ms';

function toMeta(row) {
  return {
    path: row.path,
    title: row.title,
    subtitle: row.subtitle,
    tags: JSON.parse(row.tags_json),
    status: row.status ?? '',
    updated: row.updated,
    needsReview: row.review_due_ms < Date.now(),
  };
}

function supersededLast(a, b) {
  return (a.status === 'superseded') - (b.status === 'superseded');
}

function parentFolder(path) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

/** True when both notes share a folder or one lives below the folder of the other. */
function inSameSubtree(a, b) {
  const [dirA, dirB] = [parentFolder(a), parentFolder(b)];
  return dirA === dirB || (dirA !== '' && isUnderSubtree(b, dirA)) || (dirB !== '' && isUnderSubtree(a, dirB));
}

function snippetAt(body, { index, length }) {
  const line = body.slice(0, index).split('\n').length;
  const start = Math.max(0, index - 45);
  const end = Math.min(body.length, index + Math.max(length, 1) + 55);
  let snippet = body.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < body.length) snippet = `${snippet}…`;
  return { line, snippet };
}

function countLiteral(text, needle, caseSensitive) {
  const hay = caseSensitive ? text : text.toLowerCase();
  let count = 0;
  let first = null;
  for (let pos = hay.indexOf(needle); pos !== -1; pos = hay.indexOf(needle, pos + needle.length)) {
    first ??= { index: pos, length: needle.length };
    count++;
  }
  return { count, first };
}

function countBoundedRegex(text, source, flags) {
  const re = new RegExp(source, `${flags}g`);
  let count = 0;
  let first = null;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (!first) first = { index: match.index, length: match[0].length };
    count++;
    if (count >= 100) break;
    if (match[0].length === 0) re.lastIndex++;
  }
  return { count, first };
}

export class MemoryIndex {
  constructor(rootDir) {
    this.rootDir = resolveSafePath(rootDir);
    this.indexDir = join(this.rootDir, INDEX_DIR);
    this.dbPath = join(this.indexDir, 'index.db');
    this.db = null;
    this.writing = false;
    this.stmts = null;
    this.upgradeWarnings = new Map();
    this.invalidFiles = new Map(); // relPath -> error message
  }

  open() {
    if (this.db) return this.db;
    mkdirSync(this.indexDir, { recursive: true });
    try {
      this._initDb();
    } catch (err) {
      this.close();
      // A lock or an I/O failure is not evidence that the index is corrupt.
      if (![SQLITE_CORRUPT, SQLITE_NOTADB].includes(err.errcode & 0xff)) throw err;
      rmSync(this.dbPath, { force: true });
      rmSync(`${this.dbPath}-wal`, { force: true });
      rmSync(`${this.dbPath}-shm`, { force: true });
      this._initDb();
    }
    return this.db;
  }

  _initDb() {
    const db = new DatabaseSync(this.dbPath);
    this.db = db;
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA synchronous = NORMAL;');
    enableWal(db);

    const isCurrent = () => db.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION;
    if (!isCurrent()) {
      this.withWrite(() => {
        // Another process may have created it while this one waited.
        if (!isCurrent()) this._createSchema();
      });
    }
    this._prepareStatements();
  }

  _createSchema() {
    this.db.exec(`
      DROP TABLE IF EXISTS notes_fts;
      DROP TABLE IF EXISTS note_tags;
      DROP TABLE IF EXISTS note_links;
      DROP TABLE IF EXISTS notes;

      CREATE TABLE notes (
        path TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        subtitle TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        related_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        status TEXT,
        updated TEXT NOT NULL,
        review_due_ms INTEGER NOT NULL,
        body TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL
      );

      CREATE INDEX idx_notes_review_due ON notes(review_due_ms);

      CREATE TABLE note_tags (
        path TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (path, tag)
      );
      CREATE INDEX idx_note_tags_tag ON note_tags(tag);

      CREATE TABLE note_links (
        from_path TEXT NOT NULL,
        to_path TEXT NOT NULL,
        PRIMARY KEY (from_path, to_path)
      );
      CREATE INDEX idx_note_links_to ON note_links(to_path);

      CREATE VIRTUAL TABLE notes_fts USING fts5(
        path UNINDEXED,
        path_tokens,
        title,
        subtitle,
        tags,
        source,
        body,
        tokenize="unicode61 remove_diacritics 2"
      );

      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  _prepareStatements() {
    const { db } = this;
    this.stmts = {
      allMeta: db.prepare('SELECT path, mtime_ms, size FROM notes'),
      selectRowid: db.prepare('SELECT rowid FROM notes WHERE path = ?'),
      getNote: db.prepare(`SELECT ${META} FROM notes n WHERE path = ?`),
      insertNote: db.prepare(`
        INSERT INTO notes (path, title, subtitle, tags_json, related_json, source_json, status, updated, review_due_ms, body, char_count, mtime_ms, size)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteNote: db.prepare('DELETE FROM notes WHERE path = ?'),
      insertFts: db.prepare(`
        INSERT INTO notes_fts (rowid, path, path_tokens, title, subtitle, tags, source, body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteFts: db.prepare('DELETE FROM notes_fts WHERE rowid = ?'),
      insertTag: db.prepare('INSERT OR IGNORE INTO note_tags (path, tag) VALUES (?, ?)'),
      deleteTags: db.prepare('DELETE FROM note_tags WHERE path = ?'),
      insertLink: db.prepare('INSERT OR IGNORE INTO note_links (from_path, to_path) VALUES (?, ?)'),
      deleteLinksFrom: db.prepare('DELETE FROM note_links WHERE from_path = ?'),
      selectBacklinks: db.prepare(`
        SELECT ${META}
        FROM note_links l
        JOIN notes n ON n.path = l.from_path
        WHERE l.to_path = ?
        ORDER BY n.path ASC
      `),
      selectAllLinkingToPrefix: db.prepare(`
        SELECT DISTINCT from_path
        FROM note_links
        WHERE to_path = ? OR to_path LIKE ? ESCAPE '\\'
      `),
    };
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors.
      }
      this.db = null;
      this.stmts = null;
    }
  }

  /**
   * One writer per root, including the filesystem read/modify/write cycle.
   * Synchronous helpers join the caller's transaction. A rollback only
   * affects SQLite, so always reconcile with Markdown on the next call.
   */
  withWrite(fn) {
    if (this.writing) return fn();
    const db = this.open();
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (isBusy(err)) throw new Error('WRITE_BUSY Another process is writing to this memory. Retry the operation.', { cause: err });
      throw err;
    }
    this.writing = true;
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    } finally {
      this.writing = false;
    }
  }

  _removeRow(path) {
    const existing = this.stmts.selectRowid.get(path);
    if (existing) {
      this.stmts.deleteFts.run(existing.rowid);
    }
    this.stmts.deleteTags.run(path);
    this.stmts.deleteLinksFrom.run(path);
    this.stmts.deleteNote.run(path);
  }

  _upsertRow(record) {
    const { path, title, subtitle, tags, related, source = [], status, body, mtimeMs, size } = record;
    this._removeRow(path);
    const info = this.stmts.insertNote.run(
      path,
      title,
      subtitle,
      JSON.stringify(tags),
      JSON.stringify(related),
      JSON.stringify(source),
      status || null,
      record.updated,
      sourceIssue(status, source) ? 0 : reviewDueMs(record),
      body,
      body.length,
      mtimeMs,
      size,
    );
    const pathTokens = path.replace(/[/_-]+/g, ' ');
    this.stmts.insertFts.run(
      info.lastInsertRowid,
      path,
      pathTokens,
      title,
      subtitle,
      tags.join(' '),
      source.join(' '),
      body,
    );
    for (const tag of tags) {
      this.stmts.insertTag.run(path, tag);
    }
    for (const target of related) {
      this.stmts.insertLink.run(path, target);
    }
  }

  upsertOne(record) {
    this.withWrite(() => {
      this.upgradeWarnings.delete(record.path);
      this.invalidFiles.delete(`${record.path}.md`);
      this._upsertRow(record);
    });
  }

  removeOne(path) {
    this.withWrite(() => {
      this.invalidFiles.delete(`${path}.md`);
      this._removeRow(path);
    });
  }

  /** Incrementally synchronize SQLite index with `.md` files on disk. */
  sync() {
    this.open();
    mkdirSync(this.rootDir, { recursive: true });

    const diskFiles = new Map(); // canonicalPath -> { fullPath, relFile, mtimeMs, size }
    const nextInvalid = new Map();

    const walk = (absDir, relDir) => {
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) continue;

        const relEntry = relDir ? `${relDir}/${entry.name}` : entry.name;
        const absEntry = join(absDir, entry.name);

        if (entry.isDirectory()) {
          walk(absEntry, relEntry);
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          let canonical;
          try {
            canonical = normalizeNotePath(relEntry);
          } catch (err) {
            nextInvalid.set(relEntry, err.message);
            continue;
          }
          try {
            const st = statSync(absEntry);
            diskFiles.set(canonical, {
              fullPath: absEntry,
              relFile: relEntry,
              birthtimeMs: st.birthtimeMs,
              mtimeMs: st.mtimeMs,
              size: st.size,
            });
          } catch {
            // File disappeared during scan.
          }
        }
      }
    };

    walk(this.rootDir, '');

    const indexed = new Map();
    for (const row of this.stmts.allMeta.all()) {
      indexed.set(row.path, row);
    }

    const toRemove = [];
    for (const path of indexed.keys()) {
      if (!diskFiles.has(path)) toRemove.push(path);
    }

    const toParse = [];
    for (const [path, info] of diskFiles.entries()) {
      const prev = indexed.get(path);
      if (!prev || prev.mtime_ms !== info.mtimeMs || prev.size !== info.size) {
        toParse.push({ path, ...info });
      } else if (this.invalidFiles.has(info.relFile)) {
        nextInvalid.set(info.relFile, this.invalidFiles.get(info.relFile));
      }
    }

    // A read-only call can scan without blocking writers. If a write is
    // needed, discard the unlocked scan: a writer may have committed since.
    if (!this.writing && (toRemove.length || toParse.length)) {
      return this.withWrite(() => this.sync());
    }

    const parsedUpdates = [];
    for (const item of toParse) {
      try {
        const raw = readFileSync(item.fullPath, 'utf-8');
        const note = parseStoredNote(raw, item);
        // Repairs run only on changed files under the same lock as ordinary edits.
        // Index the NEW stat so future queries do not reprocess a migrated file.
        this.upgradeWarnings.delete(item.path);
        try {
          const upgraded = upgradeMarkdown(raw, note);
          if (upgraded !== raw) {
            const file = resolveSafePath(this.rootDir, item.relFile);
            const st = atomicWrite(file, upgraded, raw);
            item.mtimeMs = st.mtimeMs;
            item.size = st.size;
          }
        } catch (err) {
          // The original is still readable, e.g. a read-only Markdown file.
          this.upgradeWarnings.set(item.path, err.message);
        }
        parsedUpdates.push({
          path: item.path,
          ...note,
          mtimeMs: item.mtimeMs,
          size: item.size,
        });
      } catch (err) {
        nextInvalid.set(item.relFile, err.message);
        if (indexed.has(item.path)) toRemove.push(item.path);
      }
    }

    this.invalidFiles = nextInvalid;

    for (const path of toRemove) this._removeRow(path);
    for (const rec of parsedUpdates) this._upsertRow(rec);
  }

  /** Indexed metadata of a note, or null. */
  getNote(path) {
    this.open();
    const row = this.stmts.getNote.get(path);
    return row ? toMeta(row) : null;
  }

  hasNote(path) {
    this.open();
    return Boolean(this.stmts.selectRowid.get(path));
  }

  getBacklinks(path) {
    this.open();
    return this.stmts.selectBacklinks.all(path).map(toMeta);
  }

  /** Return all note paths whose `related` points to `prefix` or `prefix/...`. */
  getNotesLinkingToSubtree(prefix) {
    this.open();
    const rows = this.stmts.selectAllLinkingToPrefix.all(prefix, `${escapeLike(prefix)}/%`);
    return rows.map(r => r.from_path);
  }

  /** List notes under `prefix` (optional `tags` filter), metadata only. */
  listNotes({ prefix = '', tags = [] } = {}) {
    const db = this.open();
    const { clauses, params } = noteFilters({ prefix: normalizeTreePath(prefix), tags });
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT ${META}, n.related_json
      FROM notes n
      ${where}
      ORDER BY n.path ASC
    `;
    return db.prepare(sql).all(...params).map(r => ({ ...toMeta(r), related: JSON.parse(r.related_json) }));
  }

  /** Cards of every project: the notes at the root of the tree. */
  listProjects() {
    return this.open().prepare(`
      SELECT ${META}
      FROM notes n
      WHERE path NOT LIKE '%/%'
      ORDER BY path
    `).all().map(toMeta);
  }

  /** List tags with occurrence counts (optionally scoped to `prefix`). */
  listTags({ prefix = '', limit = 30 } = {}) {
    const db = this.open();
    const { clauses, params } = noteFilters({ prefix: normalizeTreePath(prefix) });
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return db.prepare(`
      SELECT tag, COUNT(*) AS count FROM (
        SELECT n.tag FROM note_tags n ${where}
        UNION ALL
        SELECT ? FROM notes n ${where} ${where ? 'AND' : 'WHERE'} n.review_due_ms < ?
      )
      GROUP BY tag
      ORDER BY count DESC, tag ASC
      LIMIT ?
    `).all(...params, REVIEW_TAG, ...params, Date.now(), limit).map(r => ({ tag: r.tag, count: Number(r.count) }));
  }

  /**
   * Search notes via `fts` (BM25), `exact` (substring) or `regex`. Every mode covers all fields unless
   * `scope: "meta"`. Superseded notes always rank last. `total` counts all hits, not just this page.
   */
  search({
    query = '',
    mode = 'fts',
    scope = 'all',
    prefix = '',
    tags = [],
    caseSensitive = false,
    limit = 15,
    offset = 0,
  } = {}) {
    this.open();
    const opts = {
      query: String(query ?? '').trim(),
      scope,
      prefix: normalizeTreePath(prefix),
      tags,
      caseSensitive,
      limit: Math.max(1, Math.min(Number(limit) || 15, 50)),
      offset: Math.max(0, Math.floor(Number(offset) || 0)),
    };

    if (!opts.query) {
      if (tags.length === 0) {
        throw new Error('Provide a non-empty "query" or at least one tag in "tags".');
      }
      const notes = this.listNotes({ prefix: opts.prefix, tags }).sort(supersededLast);
      return {
        mode: 'tags',
        scope: 'meta',
        total: notes.length,
        items: notes.slice(opts.offset, opts.offset + opts.limit).map(n => ({ ...n, matchedIn: ['tags'] })),
      };
    }
    if (mode === 'exact') return this._searchExact(opts);
    if (mode === 'regex') return this._searchRegex(opts);
    return this._searchFts(opts);
  }

  _ftsWhere({ match, scope, prefix, tags }) {
    const { clauses, params } = noteFilters({ prefix, tags });
    const expr = scope === 'meta' ? `{path_tokens title subtitle tags source} : (${match})` : match;
    return {
      from: `
        FROM notes_fts
        JOIN notes n ON n.rowid = notes_fts.rowid
        WHERE ${['notes_fts MATCH ?', ...clauses].join(' AND ')}
      `,
      params: [expr, ...params],
    };
  }

  _countFts(filters) {
    const { from, params } = this._ftsWhere(filters);
    return Number(this.db.prepare(`SELECT COUNT(*) AS count ${from}`).get(...params).count);
  }

  _ftsRows({ boost = null, limit, offset = 0, ...filters }) {
    const { from, params } = this._ftsWhere(filters);
    const order = [`n.status IS 'superseded'`];
    if (boost) {
      order.push('notes_fts.rowid IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?) DESC');
      params.push(boost);
    }
    order.push(`bm25(notes_fts, ${FTS_WEIGHTS})`, 'n.path');
    return this.db.prepare(`
      SELECT ${META}, n.source_json, n.body
      ${from}
      ORDER BY ${order.join(', ')}
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);
  }

  _searchFts(opts) {
    const { query, scope, prefix, tags, limit, offset } = opts;
    const filters = { scope, prefix, tags };
    let terms = parseTerms(query);
    if (terms.length === 0) {
      return { ...this._searchExact(opts), fallback: 'exact' };
    }

    let expr = ftsQuery(terms, 'AND');
    let total = this._countFts({ ...filters, match: expr.match });
    let fallback = null;
    let missing = [];

    // No note has every term: accept some of them, ignoring those too common to tell notes apart.
    if (total === 0 && terms.length > 1) {
      const counted = terms.map(term => ({ term, count: this._countFts({ ...filters, match: term.loose }) }));
      missing = counted.filter(c => c.count === 0).map(c => c.term.word);
      const present = counted.filter(c => c.count > 0);
      const half = this.listNotes({ prefix, tags }).length / 2;
      const distinctive = present.filter(c => c.count <= half);
      if (present.length > 0) {
        terms = (distinctive.length ? distinctive : present).map(c => c.term);
        expr = ftsQuery(terms, 'OR');
        total = this._countFts({ ...filters, match: expr.match });
        fallback = 'any-term';
      }
    }

    const rows = total > 0 ? this._ftsRows({ ...filters, ...expr, limit, offset }) : [];
    const items = rows.map(row => {
      const meta = toMeta(row);
      const fields = { title: meta.title, tags: meta.tags.join(' '), subtitle: meta.subtitle, path: meta.path };
      const matchedIn = [];
      const seen = new Set();
      for (const [name, text] of Object.entries(fields)) {
        const hits = termsIn(text, terms);
        if (hits.length) matchedIn.push(name);
        for (const term of hits) seen.add(term);
      }

      const full = [];
      const source = JSON.parse(row.source_json).filter(ref => {
        const hits = termsIn(ref, terms);
        for (const term of hits) seen.add(term);
        if (hits.length === terms.length) full.push(ref);
        return hits.length > 0;
      });
      if (source.length) {
        matchedIn.push('source');
        // A query for PR-1063 should not quote PR-800 just because both contain "PR".
        meta.source = full.length ? full : source;
      }
      // The body only earns a snippet when it explains a term that the metadata does not show.
      const unseen = scope === 'all' ? terms.filter(t => !seen.has(t)) : [];
      const at = unseen.length ? locateTerm(row.body, unseen) : null;
      if (!at) return { ...meta, matchedIn };
      return { ...meta, matchedIn: [...matchedIn, 'body'], ...snippetAt(row.body, at) };
    });

    return { mode: 'fts', scope, fallback, missing, total, items };
  }

  _searchExact(opts) {
    const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
    return this._scan('exact', opts, text => countLiteral(text, needle, opts.caseSensitive));
  }

  _searchRegex(opts) {
    const flags = opts.caseSensitive ? 'u' : 'iu';
    try {
      new RegExp(opts.query, flags);
    } catch (err) {
      throw new Error(`Invalid regular expression "${opts.query}": ${err.message}`);
    }
    return this._scan('regex', opts, text => countBoundedRegex(text, opts.query, flags));
  }

  /** Run `find` (text -> `{ count, first }`) over every candidate note, ranking by field and hit count. */
  _scan(mode, { scope, prefix, tags, limit, offset }, find) {
    const { clauses, params } = noteFilters({ prefix, tags });
    const rows = this.db.prepare(`
      SELECT ${META}, n.source_json, n.body
      FROM notes n
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    `).all(...params);

    const hits = [];
    for (const row of rows) {
      const meta = toMeta(row);
      const fields = { title: meta.title, tags: meta.tags.join(' '), subtitle: meta.subtitle, path: meta.path };
      if (scope === 'all') fields.body = row.body;

      const item = { ...meta, matchedIn: [] };
      let priority = 0;
      let matches = 0;
      for (const [name, text] of Object.entries(fields)) {
        const { count, first } = find(text);
        if (count === 0) continue;
        item.matchedIn.push(name);
        priority += FIELD_PRIORITY[name];
        matches += count;
        if (name === 'body') Object.assign(item, snippetAt(text, first));
      }
      // Test each reference separately so matches cannot span two unrelated IDs.
      const source = JSON.parse(row.source_json).filter(ref => {
        const { count } = find(ref);
        matches += count;
        return count > 0;
      });
      if (source.length) {
        item.source = source;
        item.matchedIn.push('source');
        priority += FIELD_PRIORITY.source;
      }
      if (matches > 0) hits.push({ priority, matches, item });
    }

    hits.sort((a, b) =>
      supersededLast(a.item, b.item) ||
      b.priority - a.priority ||
      b.matches - a.matches ||
      a.item.path.localeCompare(b.item.path));
    return {
      mode,
      scope,
      total: hits.length,
      items: hits.slice(offset, offset + limit).map(h => h.item),
    };
  }

  /**
   * Notes under `prefix` close to a new one, at most three. `duplicate` says why a note should block the
   * creation; without it the note is only a merge or link suggestion. Superseded notes never block.
   */
  findSimilar({ path, title, tags, body, prefix }) {
    this.open();
    const { clauses, params } = noteFilters({ prefix });
    const found = this.db.prepare(`
      SELECT ${META}
      FROM notes n
      WHERE n.char_count = ? AND n.body = ? AND n.path <> ? AND n.status IS NOT 'superseded' AND ${clauses.join(' AND ')}
      ORDER BY n.path
      LIMIT ?
    `).all(body.length, body, path, ...params, MAX_SIMILAR).map(r => ({ ...toMeta(r), duplicate: IDENTICAL_CONTENT }));

    const terms = parseTerms(`${title} ${tags.join(' ')}`).slice(0, 12);
    if (terms.length === 0) return found;

    const known = new Set([path, ...found.map(n => n.path)]);
    const stems = titleStems(title);
    const related = [];
    const { match } = ftsQuery(terms, 'OR');
    for (const row of this._ftsRows({ match, scope: 'meta', prefix, tags: [], limit: 20 })) {
      if (known.has(row.path)) continue;
      const note = toMeta(row);
      const sharedTags = note.tags.filter(t => tags.includes(t)).length;
      const otherStems = titleStems(note.title);
      const sharedTitle = [...stems].filter(s => otherStems.has(s)).length;
      const overlap = sharedTitle / (stems.size + otherStems.size - sharedTitle);

      if (
        note.status !== 'superseded' &&
        overlap >= DUPLICATE_TITLE_OVERLAP &&
        (inSameSubtree(path, note.path) || sharedTags >= 2)
      ) {
        found.push({ ...note, duplicate: 'near-identical title' });
        continue;
      }

      const otherAll = titleStems(`${note.title} ${note.subtitle} ${note.tags.join(' ')}`);
      const sharedTerms = [...stems].filter(s => otherAll.has(s)).length;
      if (sharedTags >= 2 || sharedTerms >= Math.max(1, Math.min(2, stems.size)) || (sharedTags >= 1 && sharedTerms >= 1)) {
        related.push(note);
      }
    }
    return [...found, ...related].slice(0, MAX_SIMILAR);
  }
}
