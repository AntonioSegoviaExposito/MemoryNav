import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseNote } from './note.js';
import { INDEX_DIR, normalizeNotePath, normalizeTreePath, resolveSafePath } from './paths.js';

const SCHEMA_VERSION = 1;

const STOPWORDS = new Set([
  'para', 'como', 'con', 'por', 'sin', 'sobre', 'entre', 'desde', 'hasta',
  'del', 'las', 'los', 'una', 'uno', 'unos', 'unas', 'que', 'cuando', 'donde',
  'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'solo', 'mas', 'muy',
  'the', 'and', 'for', 'with', 'from', 'into', 'when', 'where', 'what', 'how',
  'this', 'that', 'these', 'those', 'only', 'about', 'over', 'under',
]);

function stripDiacritics(str) {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function escapeLike(str) {
  return str.replace(/[\\%_]/g, '\\$&');
}

function extractTokens(text) {
  const matches = String(text ?? '').match(/[\p{L}\p{N}]+/gu) ?? [];
  const seen = new Set();
  const out = [];
  for (const raw of matches) {
    const clean = stripDiacritics(raw).toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function findBodySnippet(body, matcher) {
  if (!body) return null;
  const idx = matcher(body);
  if (idx == null || idx.index < 0) return null;

  const { index, length } = idx;
  const line = body.slice(0, index).split('\n').length;
  const start = Math.max(0, index - 45);
  const end = Math.min(body.length, index + Math.max(length, 1) + 55);
  let snippet = body.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < body.length) snippet = `${snippet}…`;
  return { line, snippet };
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
    this.stmts = null;
    this.invalidFiles = new Map(); // relPath -> error message
  }

  open() {
    if (this.db) return this.db;
    mkdirSync(this.indexDir, { recursive: true });
    try {
      this._initDb();
    } catch {
      this.close();
      rmSync(this.dbPath, { force: true });
      rmSync(`${this.dbPath}-wal`, { force: true });
      rmSync(`${this.dbPath}-shm`, { force: true });
      this._initDb();
    }
    return this.db;
  }

  _initDb() {
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
    `);

    const versionRow = db.prepare('PRAGMA user_version').get();
    if ((versionRow?.user_version ?? 0) !== SCHEMA_VERSION) {
      db.exec(`
        DROP TABLE IF EXISTS notes_fts;
        DROP TABLE IF EXISTS note_tags;
        DROP TABLE IF EXISTS note_links;
        DROP TABLE IF EXISTS notes;
      `);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        path TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        subtitle TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        related_json TEXT NOT NULL,
        body TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS note_tags (
        path TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (path, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag);

      CREATE TABLE IF NOT EXISTS note_links (
        from_path TEXT NOT NULL,
        to_path TEXT NOT NULL,
        PRIMARY KEY (from_path, to_path)
      );
      CREATE INDEX IF NOT EXISTS idx_note_links_to ON note_links(to_path);

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        path UNINDEXED,
        path_tokens,
        title,
        subtitle,
        tags,
        body,
        tokenize="unicode61 remove_diacritics 2"
      );
    `);

    this.db = db;
    this.stmts = {
      allMeta: db.prepare('SELECT path, mtime_ms, size FROM notes'),
      selectRowid: db.prepare('SELECT rowid FROM notes WHERE path = ?'),
      getNote: db.prepare('SELECT path, title, subtitle, tags_json, related_json, body, char_count FROM notes WHERE path = ?'),
      insertNote: db.prepare(`
        INSERT INTO notes (path, title, subtitle, tags_json, related_json, body, char_count, mtime_ms, size)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteNote: db.prepare('DELETE FROM notes WHERE path = ?'),
      insertFts: db.prepare(`
        INSERT INTO notes_fts (rowid, path, path_tokens, title, subtitle, tags, body)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      deleteFts: db.prepare('DELETE FROM notes_fts WHERE rowid = ?'),
      insertTag: db.prepare('INSERT OR IGNORE INTO note_tags (path, tag) VALUES (?, ?)'),
      deleteTags: db.prepare('DELETE FROM note_tags WHERE path = ?'),
      insertLink: db.prepare('INSERT OR IGNORE INTO note_links (from_path, to_path) VALUES (?, ?)'),
      deleteLinksFrom: db.prepare('DELETE FROM note_links WHERE from_path = ?'),
      selectBacklinks: db.prepare(`
        SELECT n.path, n.title, n.subtitle, n.tags_json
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

  _tx(fn) {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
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

  _upsertRow({ path, title, subtitle, tags, related, body, mtimeMs, size }) {
    this._removeRow(path);
    const info = this.stmts.insertNote.run(
      path,
      title,
      subtitle,
      JSON.stringify(tags),
      JSON.stringify(related),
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
    this._tx(() => {
      this.invalidFiles.delete(`${record.path}.md`);
      this._upsertRow(record);
    });
  }

  removeOne(path) {
    this._tx(() => {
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

    const parsedUpdates = [];
    for (const item of toParse) {
      try {
        const raw = readFileSync(item.fullPath, 'utf-8');
        const note = parseNote(raw);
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

    if (toRemove.length > 0 || parsedUpdates.length > 0) {
      this._tx(() => {
        for (const path of toRemove) this._removeRow(path);
        for (const rec of parsedUpdates) this._upsertRow(rec);
      });
    }
  }

  getNote(path) {
    this.open();
    const row = this.stmts.getNote.get(path);
    if (!row) return null;
    return {
      path: row.path,
      title: row.title,
      subtitle: row.subtitle,
      tags: JSON.parse(row.tags_json),
      related: JSON.parse(row.related_json),
      body: row.body,
      charCount: row.char_count,
    };
  }

  hasNote(path) {
    this.open();
    return Boolean(this.stmts.selectRowid.get(path));
  }

  getBacklinks(path) {
    this.open();
    return this.stmts.selectBacklinks.all(path).map(r => ({
      path: r.path,
      title: r.title,
      subtitle: r.subtitle,
      tags: JSON.parse(r.tags_json),
    }));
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
    const normPrefix = normalizeTreePath(prefix);
    const clauses = [];
    const params = [];

    if (normPrefix) {
      clauses.push(`(n.path = ? OR n.path LIKE ? ESCAPE '\\')`);
      params.push(normPrefix, `${escapeLike(normPrefix)}/%`);
    }
    for (const tag of tags) {
      clauses.push('EXISTS (SELECT 1 FROM note_tags nt WHERE nt.path = n.path AND nt.tag = ?)');
      params.push(tag);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT n.path, n.title, n.subtitle, n.tags_json, n.related_json, n.char_count
      FROM notes n
      ${where}
      ORDER BY n.path ASC
    `;
    return db.prepare(sql).all(...params).map(r => ({
      path: r.path,
      title: r.title,
      subtitle: r.subtitle,
      tags: JSON.parse(r.tags_json),
      related: JSON.parse(r.related_json),
      charCount: r.char_count,
    }));
  }

  /** List tags with occurrence counts (optionally scoped to `prefix`). */
  listTags({ prefix = '', limit = 30 } = {}) {
    const db = this.open();
    const normPrefix = normalizeTreePath(prefix);
    const params = [];
    let where = '';
    if (normPrefix) {
      where = `WHERE (nt.path = ? OR nt.path LIKE ? ESCAPE '\\')`;
      params.push(normPrefix, `${escapeLike(normPrefix)}/%`);
    }
    params.push(limit);

    return db.prepare(`
      SELECT nt.tag, COUNT(*) AS count
      FROM note_tags nt
      ${where}
      GROUP BY nt.tag
      ORDER BY count DESC, nt.tag ASC
      LIMIT ?
    `).all(...params).map(r => ({ tag: r.tag, count: Number(r.count) }));
  }

  /** Search notes via `fts` (BM25), `exact` (substring) or `regex`. */
  search({
    query = '',
    mode = 'fts',
    scope,
    prefix = '',
    tags = [],
    caseSensitive = false,
    limit = 15,
  } = {}) {
    this.open();
    const normPrefix = normalizeTreePath(prefix);
    const maxLimit = Math.max(1, Math.min(Number(limit) || 15, 50));
    const trimmedQuery = String(query ?? '').trim();

    if (!trimmedQuery) {
      if (tags.length === 0) {
        throw new Error('Provide a non-empty "query" or at least one tag in "tags".');
      }
      const items = this.listNotes({ prefix: normPrefix, tags }).slice(0, maxLimit).map(n => ({
        ...n,
        matchedIn: ['tags'],
        snippet: null,
        line: 0,
      }));
      return { mode: 'tags', scope: 'meta', fallback: null, items };
    }

    if (mode === 'exact') {
      return this._searchExact({
        query: trimmedQuery,
        scope: scope ?? 'all',
        prefix: normPrefix,
        tags,
        caseSensitive,
        limit: maxLimit,
      });
    }

    if (mode === 'regex') {
      return this._searchRegex({
        query: trimmedQuery,
        scope: scope ?? 'all',
        prefix: normPrefix,
        tags,
        caseSensitive,
        limit: maxLimit,
      });
    }

    return this._searchFts({
      query: trimmedQuery,
      scope: scope ?? 'meta',
      prefix: normPrefix,
      tags,
      caseSensitive,
      limit: maxLimit,
    });
  }

  _runFtsQuery({ matchExpr, scope, prefix, tags, limit }) {
    const db = this.open();
    const clauses = ['notes_fts MATCH ?'];
    const ftsQuery = scope === 'meta'
      ? `{path_tokens title subtitle tags} : (${matchExpr})`
      : matchExpr;
    const weights = scope === 'meta'
      ? '0.0, 4.0, 12.0, 6.0, 10.0, 0.0'
      : '0.0, 4.0, 12.0, 6.0, 10.0, 1.0';
    const params = [ftsQuery];

    if (prefix) {
      clauses.push(`(n.path = ? OR n.path LIKE ? ESCAPE '\\')`);
      params.push(prefix, `${escapeLike(prefix)}/%`);
    }
    for (const tag of tags) {
      clauses.push('EXISTS (SELECT 1 FROM note_tags nt WHERE nt.path = n.path AND nt.tag = ?)');
      params.push(tag);
    }
    params.push(limit);

    const sql = `
      SELECT
        n.path,
        n.title,
        n.subtitle,
        n.tags_json,
        n.body,
        bm25(notes_fts, ${weights}) AS score
      FROM notes_fts
      JOIN notes n ON n.rowid = notes_fts.rowid
      WHERE ${clauses.join(' AND ')}
      ORDER BY score ASC, n.path ASC
      LIMIT ?
    `;

    return db.prepare(sql).all(...params);
  }

  _searchFts({ query, scope, prefix, tags, caseSensitive, limit }) {
    const tokens = extractTokens(query);
    if (tokens.length === 0) {
      const exactRes = this._searchExact({
        query,
        scope: 'all',
        prefix,
        tags,
        caseSensitive,
        limit,
      });
      return { ...exactRes, fallback: 'exact' };
    }

    const andExpr = tokens.map(t => `"${t}"*`).join(' AND ');
    let effectiveScope = scope;
    let fallback = null;
    let rows = this._runFtsQuery({ matchExpr: andExpr, scope: effectiveScope, prefix, tags, limit });

    // Auto-fallback from metadata triage to full body when metadata has 0 hits.
    if (rows.length === 0 && scope === 'meta') {
      effectiveScope = 'all';
      rows = this._runFtsQuery({ matchExpr: andExpr, scope: 'all', prefix, tags, limit });
      if (rows.length > 0) fallback = 'body';
    }

    // Multi-word partial fallback when strict AND returns 0 hits anywhere.
    if (rows.length === 0 && tokens.length > 1) {
      const orExpr = tokens.map(t => `"${t}"*`).join(' OR ');
      effectiveScope = 'all';
      rows = this._runFtsQuery({ matchExpr: orExpr, scope: 'all', prefix, tags, limit });
      if (rows.length > 0) fallback = 'any-term';
    }

    const items = rows.map(r => {
      const noteTags = JSON.parse(r.tags_json);
      const matchedIn = [];
      const normTitle = stripDiacritics(r.title).toLowerCase();
      const normSub = stripDiacritics(r.subtitle).toLowerCase();
      const normTags = noteTags.join(' ');
      const normPath = stripDiacritics(r.path).toLowerCase();
      const normBody = stripDiacritics(r.body).toLowerCase();

      if (tokens.some(t => normTitle.includes(t))) matchedIn.push('title');
      if (tokens.some(t => normTags.includes(t))) matchedIn.push('tags');
      if (tokens.some(t => normSub.includes(t))) matchedIn.push('subtitle');
      if (tokens.some(t => normPath.includes(t))) matchedIn.push('path');

      let snippet = null;
      let line = 0;
      const bodyHit = tokens.some(t => normBody.includes(t));
      if (bodyHit && (effectiveScope === 'all' || matchedIn.length === 0)) {
        matchedIn.push('body');
        const found = findBodySnippet(r.body, bodyText => {
          const folded = stripDiacritics(bodyText).toLowerCase();
          let best = -1;
          let len = 0;
          for (const t of tokens) {
            const idx = folded.indexOf(t);
            if (idx !== -1 && (best === -1 || idx < best)) {
              best = idx;
              len = t.length;
            }
          }
          return best === -1 ? null : { index: best, length: len };
        });
        if (found) {
          snippet = found.snippet;
          line = found.line;
        }
      }

      return {
        path: r.path,
        title: r.title,
        subtitle: r.subtitle,
        tags: noteTags,
        matchedIn,
        snippet,
        line,
      };
    });

    return { mode: 'fts', scope: effectiveScope, fallback, items };
  }

  _fetchCandidates({ prefix, tags }) {
    const db = this.open();
    const clauses = [];
    const params = [];
    if (prefix) {
      clauses.push(`(n.path = ? OR n.path LIKE ? ESCAPE '\\')`);
      params.push(prefix, `${escapeLike(prefix)}/%`);
    }
    for (const tag of tags) {
      clauses.push('EXISTS (SELECT 1 FROM note_tags nt WHERE nt.path = n.path AND nt.tag = ?)');
      params.push(tag);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.prepare(`
      SELECT n.path, n.title, n.subtitle, n.tags_json, n.body
      FROM notes n
      ${where}
      ORDER BY n.path ASC
    `).all(...params);
  }

  _searchExact({ query, scope, prefix, tags, caseSensitive, limit }) {
    const needle = caseSensitive ? query : query.toLowerCase();
    const norm = s => (caseSensitive ? s : s.toLowerCase());
    const candidates = this._fetchCandidates({ prefix, tags });
    const scored = [];

    const countIn = hay => {
      const h = norm(hay);
      let count = 0;
      let pos = 0;
      while ((pos = h.indexOf(needle, pos)) !== -1) {
        count++;
        pos += Math.max(needle.length, 1);
      }
      return count;
    };

    for (const r of candidates) {
      const noteTags = JSON.parse(r.tags_json);
      const matchedIn = [];
      let priority = 0;
      let matches = 0;

      const cTitle = countIn(r.title);
      if (cTitle > 0) { matchedIn.push('title'); priority += 40; matches += cTitle; }
      const cTags = countIn(noteTags.join(' '));
      if (cTags > 0) { matchedIn.push('tags'); priority += 30; matches += cTags; }
      const cSub = countIn(r.subtitle);
      if (cSub > 0) { matchedIn.push('subtitle'); priority += 20; matches += cSub; }
      const cPath = countIn(r.path);
      if (cPath > 0) { matchedIn.push('path'); priority += 10; matches += cPath; }

      let snippet = null;
      let line = 0;
      if (scope === 'all') {
        const cBody = countIn(r.body);
        if (cBody > 0) {
          matchedIn.push('body');
          priority += 1;
          matches += cBody;
          const found = findBodySnippet(r.body, b => {
            const idx = norm(b).indexOf(needle);
            return idx === -1 ? null : { index: idx, length: needle.length };
          });
          if (found) {
            snippet = found.snippet;
            line = found.line;
          }
        }
      }

      if (matchedIn.length > 0) {
        scored.push({
          priority,
          matches,
          item: {
            path: r.path,
            title: r.title,
            subtitle: r.subtitle,
            tags: noteTags,
            matchedIn,
            matches,
            snippet,
            line,
          },
        });
      }
    }

    scored.sort((a, b) => b.priority - a.priority || b.matches - a.matches || a.item.path.localeCompare(b.item.path));
    return {
      mode: 'exact',
      scope,
      fallback: null,
      items: scored.slice(0, limit).map(s => s.item),
    };
  }

  _searchRegex({ query, scope, prefix, tags, caseSensitive, limit }) {
    const flags = caseSensitive ? 'u' : 'iu';
    try {
      new RegExp(query, flags);
    } catch (err) {
      throw new Error(`Invalid regular expression "${query}": ${err.message}`);
    }

    const candidates = this._fetchCandidates({ prefix, tags });
    const scored = [];

    for (const r of candidates) {
      const noteTags = JSON.parse(r.tags_json);
      const matchedIn = [];
      let priority = 0;
      let matches = 0;

      const tHit = countBoundedRegex(r.title, query, flags);
      if (tHit.count > 0) { matchedIn.push('title'); priority += 40; matches += tHit.count; }
      const tagHit = countBoundedRegex(noteTags.join(' '), query, flags);
      if (tagHit.count > 0) { matchedIn.push('tags'); priority += 30; matches += tagHit.count; }
      const sHit = countBoundedRegex(r.subtitle, query, flags);
      if (sHit.count > 0) { matchedIn.push('subtitle'); priority += 20; matches += sHit.count; }
      const pHit = countBoundedRegex(r.path, query, flags);
      if (pHit.count > 0) { matchedIn.push('path'); priority += 10; matches += pHit.count; }

      let snippet = null;
      let line = 0;
      if (scope === 'all') {
        const bHit = countBoundedRegex(r.body, query, flags);
        if (bHit.count > 0) {
          matchedIn.push('body');
          priority += 1;
          matches += bHit.count;
          const found = findBodySnippet(r.body, () => bHit.first);
          if (found) {
            snippet = found.snippet;
            line = found.line;
          }
        }
      }

      if (matchedIn.length > 0) {
        scored.push({
          priority,
          matches,
          item: {
            path: r.path,
            title: r.title,
            subtitle: r.subtitle,
            tags: noteTags,
            matchedIn,
            matches,
            snippet,
            line,
          },
        });
      }
    }

    scored.sort((a, b) => b.priority - a.priority || b.matches - a.matches || a.item.path.localeCompare(b.item.path));
    return {
      mode: 'regex',
      scope,
      fallback: null,
      items: scored.slice(0, limit).map(s => s.item),
    };
  }

  /** Find existing notes with overlapping title/tag concepts to warn about potential duplicates. */
  findSimilar({ excludePath, title, tags = [] }) {
    this.open();
    const titleTokens = extractTokens(title).filter(t => t.length >= 3 && !STOPWORDS.has(t));
    const tagTokens = extractTokens(tags.join(' ')).filter(t => t.length >= 3 && !STOPWORDS.has(t));
    const allTokens = [...new Set([...titleTokens, ...tagTokens])].slice(0, 12);
    if (allTokens.length === 0) return [];

    const orExpr = allTokens.map(t => `"${t}"*`).join(' OR ');
    const rows = this._runFtsQuery({
      matchExpr: orExpr,
      scope: 'meta',
      prefix: '',
      tags: [],
      limit: 8,
    });

    const tagSet = new Set(tags);
    const out = [];

    for (const r of rows) {
      if (r.path === excludePath) continue;
      const otherTags = JSON.parse(r.tags_json);
      const sharedTags = otherTags.filter(t => tagSet.has(t)).length;
      const otherTokens = new Set([
        ...extractTokens(r.title),
        ...extractTokens(r.subtitle),
        ...extractTokens(otherTags.join(' ')),
      ]);
      const sharedTerms = titleTokens.filter(t => otherTokens.has(t)).length;
      const threshold = titleTokens.length <= 1 ? 1 : 2;

      if (sharedTags >= 2 || sharedTerms >= threshold || (sharedTags >= 1 && sharedTerms >= 1)) {
        out.push({
          path: r.path,
          title: r.title,
          subtitle: r.subtitle,
          tags: otherTags,
        });
      }
      if (out.length >= 3) break;
    }

    return out;
  }
}
