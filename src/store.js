import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { atomicWrite } from './files.js';
import { sourceIssue, validateSources, validateNote } from './guardrails.js';
import { IDENTICAL_CONTENT, MemoryIndex } from './index.js';
import {
  cleanSingleLine,
  normalizeRelated,
  normalizeStatus,
  normalizeTags,
  parseStoredNote,
  serializeNote,
} from './note.js';
import { editTimes, relativeTime, REVIEW_TAG, reviewDueMs } from './time.js';
import {
  canLink,
  isUnderSubtree,
  normalizeNotePath,
  normalizeTreePath,
  noteFilePath,
  projectOf,
  resolveSafePath,
  SHARED,
} from './paths.js';

const MAX_LINKS = 5;
const MAX_SHARED_HITS = 5;
const MAX_DOMAIN_NOTES = 3;
const BROWSE_LIMIT = 50;

/** Create a file, failing with EEXIST instead of replacing one that is already there. */
function exclusiveWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { encoding: 'utf-8', flag: 'wx' });
  return statSync(filePath);
}

function pruneEmptyParents(rootDir, startDir) {
  const root = resolveSafePath(rootDir);
  let cur = resolveSafePath(rootDir, startDir);
  while (cur !== root && cur.startsWith(root)) {
    try {
      const entries = readdirSync(cur);
      if (entries.length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

function directoryExists(rootDir, relPath) {
  try {
    const abs = resolveSafePath(rootDir, relPath);
    return existsSync(abs) && lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** True when `target` exists and is not `source` itself (a case-only rename on a case-insensitive disk). */
function isOccupied(target, source) {
  if (!existsSync(target)) return false;
  const [a, b] = [statSync(target), statSync(source)];
  return a.ino !== b.ino || a.dev !== b.dev;
}

/** "Shared" and "shared" are the same folder on a case-insensitive disk. */
function isReservedName(project) {
  return project.toLowerCase() === SHARED;
}

function statusMark(note) {
  return note.status ? `  status=${note.status}` : '';
}

function writableTags(tags) {
  const normalized = normalizeTags(tags);
  if (normalized.includes(REVIEW_TAG)) {
    throw new Error(`"${REVIEW_TAG}" is automatic. After checking the note, call memory_patch with verified: true.`);
  }
  return normalized;
}

function displayTags(tags, needsReview) {
  return needsReview ? [...tags, REVIEW_TAG] : tags;
}

function describeLink(note) {
  const warning = note.needsReview ? `  [${REVIEW_TAG}]` : '';
  return `${note.path}  ·  ${note.title} — ${note.subtitle}${statusMark(note)}${warning}`;
}

function describeNote(note) {
  const tags = displayTags(note.tags, note.needsReview);
  return `${note.path}  ·  ${note.title} — ${note.subtitle}  [${tags.join(', ')}]${statusMark(note)}  ·  Updated ${relativeTime(note.updated)}`;
}

function describeHit(item) {
  const where = item.matchedIn?.length ? `  (in: ${item.matchedIn.join(', ')})` : '';
  const quote = item.snippet ? `\n  L${item.line}: ${item.snippet}` : '';
  const evidence = item.source?.length ? `\n  Source: ${item.source.join(' · ')}` : '';
  return `${describeNote(item)}${where}${evidence}${quote}`;
}

/** "3 hits", or "15 of 60 hits  ·  offset=0  ·  next offset=15" when the page is partial. */
function pageLabel(shown, total, offset, singular, plural) {
  const unit = total === 1 ? singular : plural;
  if (shown === total) return `${total} ${unit}`;
  const next = offset + shown < total ? `  ·  next offset=${offset + shown}` : '';
  return `${shown} of ${total} ${unit}  ·  offset=${offset}${shown ? next : ''}`;
}

export class MemoryStore {
  constructor(rootDir) {
    if (!rootDir || !String(rootDir).trim()) {
      throw new Error('Memory root directory is not configured. Pass a path argument or set MEMORY_DIR.');
    }
    this.rootDir = resolveSafePath(rootDir);
    this.index = new MemoryIndex(this.rootDir);
  }

  close() {
    this.index.close();
  }

  /** Note fields from disk, the source of truth: includes metadata that the index does not keep. */
  _load(path) {
    const file = noteFilePath(this.rootDir, path);
    return parseStoredNote(readFileSync(file, 'utf-8'), statSync(file));
  }

  _save(path, note, write = atomicWrite) {
    const st = write(noteFilePath(this.rootDir, path), serializeNote(note));
    this.index.upsertOne({ ...note, path, mtimeMs: st.mtimeMs, size: st.size });
  }

  _unindexedFileError(path) {
    const reason = this.index.invalidFiles.get(`${path}.md`) ?? 'its name differs in letter case';
    return new Error(`PATH_EXISTS A file that is not indexed as a note already occupies "${path}.md" (${reason}). Nothing was changed. Choose another path, or fix that file on disk.`);
  }

  _projectList() {
    const cards = this.index.listProjects().filter(p => p.path !== SHARED);
    return [
      'Projects:',
      ...cards.map(p => `  ${p.path} — ${p.subtitle}`),
      `  ${SHARED} — rules for every project`,
    ].join('\n');
  }

  /** Project of `path`, or an error listing the valid ones. A project exists when it has a card. */
  _requireProject(path) {
    const project = projectOf(path);
    if (project === SHARED || this.index.hasNote(project)) return project;
    const invalidCard = this.index.invalidFiles.get(`${project}.md`);
    if (invalidCard) {
      throw new Error(`The card of project "${project}" is damaged: fix "${project}.md" on disk (${invalidCard}).`);
    }
    throw new Error([
      project ? `UNKNOWN_PROJECT "${project}" has no project card.` : 'PROJECT_REQUIRED "path" must start with a project.',
      this._projectList(),
      `If yours is not listed, create its card first: memory_write with path "${project || 'my-project'}" and newProject: true.`,
    ].join('\n'));
  }

  /** Notes named like the parent folders of `paths`, closest first: they hold the rules of the domain. */
  _domainNotes(paths) {
    const seen = new Set(paths);
    const notes = [];
    for (const path of paths) {
      for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) {
        const parent = path.slice(0, i);
        if (seen.has(parent)) continue;
        seen.add(parent);
        const note = this.index.getNote(parent);
        if (!note || note.status === 'superseded') continue;
        notes.push(note);
        if (notes.length === MAX_DOMAIN_NOTES) return notes;
      }
    }
    return notes;
  }

  browse({ path = '', depth = 1, tags = [], limit = BROWSE_LIMIT, offset = 0 } = {}) {
    this.index.sync();
    const prefix = normalizeTreePath(path);
    const filterTags = normalizeTags(tags);
    const maxDepth = Math.max(1, Math.min(Number(depth) || 1, 5));

    const hasDir = prefix === '' || directoryExists(this.rootDir, prefix);
    if (prefix && !hasDir) {
      if (this.index.hasNote(prefix)) {
        throw new Error(`"${prefix}" is a note, not a folder -> use memory_read with path "${prefix}".`);
      }
      throw new Error(this._missingFolderMessage(prefix));
    }

    const notes = this.index.listNotes({ prefix, tags: filterTags });
    const childNotes = prefix ? notes.filter(n => n.path.startsWith(`${prefix}/`)) : notes;

    const entries = [];
    const exactNote = prefix && notes.find(n => n.path === prefix);
    if (exactNote) {
      entries.push(`NOTE  ${describeNote(exactNote)}`);
    }

    const renderLevel = (folderPrefix, level) => {
      const indent = '  '.repeat(level);
      const subFolders = new Map(); // folderPath -> count
      const directNotes = [];

      const scoped = folderPrefix
        ? childNotes.filter(n => n.path.startsWith(`${folderPrefix}/`))
        : childNotes;

      for (const n of scoped) {
        const rest = folderPrefix ? n.path.slice(folderPrefix.length + 1) : n.path;
        const slashIdx = rest.indexOf('/');
        if (slashIdx === -1) {
          directNotes.push(n);
        } else {
          const seg = rest.slice(0, slashIdx);
          const subPath = folderPrefix ? `${folderPrefix}/${seg}` : seg;
          subFolders.set(subPath, (subFolders.get(subPath) || 0) + 1);
        }
      }

      // Include empty subfolders on disk when no tag filter is active.
      if (filterTags.length === 0) {
        try {
          const abs = resolveSafePath(this.rootDir, folderPrefix);
          for (const entry of readdirSync(abs, { withFileTypes: true })) {
            if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
            const subPath = folderPrefix ? `${folderPrefix}/${entry.name}` : entry.name;
            if (!subFolders.has(subPath)) subFolders.set(subPath, 0);
          }
        } catch {
          // Ignore unreadable dirs.
        }
      }

      const sortedFolders = [...subFolders.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [subPath, count] of sortedFolders) {
        entries.push(`${indent}DIR   ${subPath}/  ·  ${count} note${count === 1 ? '' : 's'}`);
        if (level + 1 < maxDepth) {
          renderLevel(subPath, level + 1);
        }
      }

      for (const n of directNotes) {
        entries.push(`${indent}NOTE  ${describeNote(n)}`);
      }
    };

    renderLevel(prefix, 0);

    const page = entries.slice(offset, offset + limit);
    const headerParts = [
      `TREE ${prefix ? `/${prefix}` : '/'}`,
      `${childNotes.length} note${childNotes.length === 1 ? '' : 's'}`,
      `depth ${maxDepth}`,
    ];
    if (filterTags.length) headerParts.push(`tags=[${filterTags.join(', ')}]`);
    if (page.length < entries.length) headerParts.push(pageLabel(page.length, entries.length, offset, 'entry', 'entries'));
    const lines = [headerParts.join('  ·  '), '', ...page];
    if (page.length === 0) {
      lines.push(entries.length ? `No entries at offset ${offset}.` : 'Empty.');
    }

    const topTags = this.index.listTags({ prefix, limit: 20 });
    if (topTags.length > 0) {
      lines.push('', `TAGS  ${topTags.map(t => `${t.tag} (${t.count})`).join(', ')}`);
    }

    const skipped = [...this.index.upgradeWarnings.keys()].filter(path => isUnderSubtree(path, prefix));
    if (skipped.length) lines.push('', `WARN  Metadata normalized in memory only for ${skipped.length} note(s): ${skipped.slice(0, 5).join(', ')}`);
    const scopedInvalid = [...this.index.invalidFiles.keys()].filter(rel =>
      !prefix || rel.startsWith(`${prefix}/`) || rel === `${prefix}.md`,
    );
    if (scopedInvalid.length > 0) {
      lines.push('', `WARN  ${scopedInvalid.length} unindexed .md file(s) with invalid frontmatter: ${scopedInvalid.slice(0, 5).join(', ')}`);
    }

    return lines.join('\n');
  }

  _missingFolderMessage(prefix) {
    const segments = prefix.split('/');
    let ancestor = '';
    for (let i = segments.length - 1; i >= 1; i--) {
      const candidate = segments.slice(0, i).join('/');
      if (directoryExists(this.rootDir, candidate)) {
        ancestor = candidate;
        break;
      }
    }
    const parentWhere = ancestor ? `/${ancestor}` : '/';
    const notes = this.index.listNotes({ prefix: ancestor });
    const entries = new Set();
    for (const n of notes) {
      const rest = ancestor ? n.path.slice(ancestor.length + 1) : n.path;
      const slash = rest.indexOf('/');
      entries.add(slash === -1 ? `${n.path} (note)` : `${ancestor ? `${ancestor}/` : ''}${rest.slice(0, slash)}/ (dir)`);
    }
    const listing = entries.size ? [...entries].slice(0, 20).join('\n  ') : '(empty)';
    return `Path "${prefix}" not found. Available under ${parentWhere}:\n  ${listing}`;
  }

  search({
    query = '',
    mode = 'fts',
    scope,
    path = '',
    tags = [],
    caseSensitive = false,
    limit = 15,
    offset = 0,
  } = {}) {
    this.index.sync();
    const everywhere = path.trim() === '*';
    const prefix = everywhere ? '' : normalizeTreePath(path);
    if (!everywhere) this._requireProject(prefix);
    const filterTags = normalizeTags(tags);
    const find = (within, page) =>
      this.index.search({ query, mode, scope, prefix: within, tags: filterTags, caseSensitive, ...page });

    const res = find(prefix, { limit, offset });
    // Searched apart: in one search, a full match in shared/ would hide partial matches of the project.
    let shared = null;
    if (!everywhere && !isUnderSubtree(prefix, SHARED) && offset === 0) {
      shared = find(SHARED, { limit: MAX_SHARED_HITS });
      const projectIsPartial = res.total === 0 || res.fallback === 'any-term';
      if (shared.total === 0 || (shared.fallback === 'any-term' && !projectIsPartial)) shared = null;
    }

    const head = [
      'SEARCH',
      pageLabel(res.items.length, res.total, offset, 'hit', 'hits'),
      `mode=${res.mode}`,
      `scope=${res.scope}`,
    ];
    head.push(`in=${everywhere ? '*' : `/${prefix}`}`);
    if (filterTags.length) head.push(`tags=[${filterTags.join(', ')}]`);

    const lines = [head.join('  ·  ')];
    if (everywhere && res.total > 0) {
      lines.push(`Note: each hit applies only to the project that starts its path ("${SHARED}/" applies to all).`);
    }

    if (res.fallback === 'any-term') {
      lines.push('Note: no note has every query term -> showing partial matches, which may be unrelated.');
    } else if (res.fallback === 'exact') {
      lines.push('Note: punctuation-only query -> switched to exact substring search.');
    }
    if (res.missing?.length) {
      lines.push(`Missing terms (in no note${prefix ? ` of ${prefix}` : ''}): [${res.missing.join(', ')}]`);
    }

    lines.push('', ...res.items.map(describeHit));

    if (res.items.length === 0) {
      if (res.total > 0) {
        lines.push(`No results at offset ${offset}.`);
        return lines.join('\n');
      }
      lines.push(`No matching notes${prefix ? ` in "${prefix}"` : ''}.`);
      if (scope === 'meta') {
        lines.push('Only title, subtitle, tags, source and path were searched: drop `scope: "meta"` to include note bodies.');
      } else if (prefix.includes('/') || filterTags.length) {
        lines.push(`Try the whole project (\`path: "${projectOf(prefix) || '*'}"\`), remove \`tags\`, or call memory_browse to inspect the tree.`);
      } else if (mode === 'fts') {
        lines.push(`Its notes may use other words: try synonyms${prefix ? ` or memory_browse with path "${prefix}"` : ''}. Use \`mode: "exact"\` for literal symbols.`);
      }
    }

    if (shared) {
      const more = shared.total - shared.items.length;
      lines.push(
        '',
        `SHARED  ·  ${pageLabel(shared.items.length, shared.total, 0, 'hit', 'hits')}  ·  rules for every project: if one disagrees with a note of "${projectOf(prefix)}", the project wins`,
        ...(shared.fallback === 'any-term' ? ['Note: partial matches, which may be unrelated.'] : []),
        ...shared.items.map(describeHit),
      );
      if (more > 0) lines.push(`  … search with path: "${SHARED}" for the other ${more}`);
    }

    const domain = this._domainNotes([...res.items, ...(shared?.items ?? [])].map(i => i.path));
    if (domain.length > 0) {
      lines.push('', ...domain.map(n => `Domain rule: ${describeLink(n)}`));
    }

    return lines.join('\n');
  }

  read({ path, from, lines: lineCount, allLinks = false } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);

    if (!this.index.hasNote(normPath)) {
      if (directoryExists(this.rootDir, normPath)) {
        const count = this.index.listNotes({ prefix: normPath }).length;
        throw new Error(`"${normPath}" is a folder (${count} notes), not a note -> use memory_browse with path "${normPath}".`);
      }
      const invalidReason = this.index.invalidFiles.get(`${normPath}.md`);
      if (invalidReason) {
        throw new Error(`"${normPath}.md" has invalid frontmatter: ${invalidReason}`);
      }
      const project = this._requireProject(normPath);
      const leaf = normPath.split('/').pop();
      let suggestionText = '';
      try {
        const sug = this.index.search({ query: leaf, mode: 'fts', scope: 'meta', prefix: project, limit: 3 });
        if (sug.items.length > 0) {
          suggestionText = `\nClosest notes:\n${sug.items.map(s => `  - ${describeLink(s)}`).join('\n')}`;
        }
      } catch {
        // Ignore suggestion lookup errors.
      }
      throw new Error(`Note "${normPath}" not found.${suggestionText}`);
    }

    const note = this._load(normPath);
    const now = Date.now();
    const issue = sourceIssue(note.status, note.source);
    const needsReview = Boolean(issue) || reviewDueMs(note) < now;
    const bodyLines = note.body.split('\n');
    const totalLines = bodyLines.length;

    const out = [
      `NOTE ${normPath}  ·  ${totalLines} line${totalLines === 1 ? '' : 's'}  ·  ${note.body.length} chars`,
      `Title: ${note.title}`,
      `Subtitle: ${note.subtitle}`,
      `Tags: ${displayTags(note.tags, needsReview).join(', ')}`,
    ];
    if (note.status) {
      out.push(`Status: ${note.status}${note.status === 'superseded' ? ' (historical: do not apply)' : ''}`);
    }
    if (note.source.length) out.push(`Source: ${note.source.join(' · ')}`);
    if (issue) out.push(`WARN ${issue} Repair with memory_patch.`);
    const upgradeWarning = this.index.upgradeWarnings.get(normPath);
    if (upgradeWarning) out.push(`WARN Metadata normalized in memory only. ${upgradeWarning}`);
    out.push(`Created: ${relativeTime(note.created, now)}${note.createdEstimated ? ' (estimated)' : ''}`);
    out.push(`Updated: ${relativeTime(note.updated, now)}`);
    if (needsReview && !issue) {
      out.push('NEEDS VERIFICATION: Check current evidence before relying on this note. Confirm with memory_patch and verified: true.');
    }
    if (note.forced) out.push(`Forced: saved over the guardrails (${note.forced})`);
    for (const parent of this._domainNotes([normPath])) {
      out.push(`Domain rule: ${describeLink(parent)}`);
    }

    const addLinks = (label, links) => {
      if (links.length === 0) return;
      const shown = allLinks ? links : links.slice(0, MAX_LINKS);
      out.push(`${label}:`, ...shown);
      if (shown.length < links.length) {
        out.push(`  … and ${links.length - shown.length} more (pass allLinks: true to list them)`);
      }
    };
    addLinks('Related', note.related.map(rel => {
      const target = this.index.getNote(rel);
      return `  -> ${target ? describeLink(target) : `${rel}  ·  (missing)`}`;
    }));
    const backlinks = this.index.getBacklinks(normPath);
    if (projectOf(normPath) === SHARED && !allLinks) {
      // The rules of the projects using a shared note must not leak into each other.
      const uses = new Map();
      for (const { path: from } of backlinks) uses.set(projectOf(from), (uses.get(projectOf(from)) ?? 0) + 1);
      if (uses.size > 0) {
        out.push(`Used by: ${[...uses].map(([name, count]) => `${name} (${count})`).join(', ')}  (pass allLinks: true to list the notes)`);
      }
    } else {
      addLinks('Backlinks', backlinks.map(b => `  <- ${describeLink(b)}`));
    }

    out.push('');

    if (from != null || lineCount != null) {
      const start = Math.max(1, Math.min(Number(from) || 1, totalLines));
      const maxTake = Math.max(1, Number(lineCount) || 100);
      const end = Math.min(totalLines, start + maxTake - 1);
      out.push(`[Lines ${start}-${end} of ${totalLines}]`);
      for (let i = start - 1; i < end; i++) {
        out.push(`${i + 1}: ${bodyLines[i]}`);
      }
    } else {
      out.push(note.body);
    }

    return out.join('\n');
  }

  _ensureNoActiveBacklinks(path) {
    const active = this.index.getBacklinks(path).filter(n => n.status !== 'superseded');
    if (!active.length) return;
    const shown = active.slice(0, MAX_LINKS).map(n => `  <- ${n.path}`);
    if (shown.length < active.length) {
      shown.push(`  … and ${active.length - shown.length} more (memory_read "${path}" with allLinks: true)`);
    }
    throw new Error([
      `ACTIVE_BACKLINKS "${path}" has ${active.length} active backlink(s). Nothing was changed.`,
      ...shown,
      'Use memory_patch on each active source to remove or redirect the link in `related`, then retry.',
    ].join('\n'));
  }

  _ensureValidLinks(selfPath, relatedPaths, status, previousStatus) {
    for (const target of relatedPaths) {
      if (target === selfPath) {
        throw new Error(`Field "related" cannot reference the note itself ("${selfPath}").`);
      }
      const note = this.index.getNote(target);
      if (!note) {
        throw new Error(`Related note "${target}" does not exist. Verify the path with memory_search or create "${target}" first.`);
      }
      if (!canLink(selfPath, target)) {
        throw new Error(`Related note "${target}" belongs to another project. "${selfPath}" can only link notes of "${projectOf(selfPath)}" or "${SHARED}".`);
      }
      if (note.status === 'superseded') {
        throw new Error(`TARGET_SUPERSEDED "${selfPath}" cannot link to "${target}" (superseded). Nothing was saved. Use memory_read on "${target}" to find a current replacement or remove it from \`related\`.`);
      }
    }
    if (status === 'superseded' && previousStatus !== 'superseded') {
      this._ensureNoActiveBacklinks(selfPath);
    }
  }

  write(args) {
    return this.index.withWrite(() => this._write(args));
  }

  _write({
    path,
    title,
    subtitle,
    tags,
    related = [],
    status,
    source,
    content,
    confirmDistinct = false,
    newProject = false,
    force = false,
  } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    const existing = this.index.getNote(normPath);
    if (existing) {
      throw new Error(`PATH_EXISTS "${normPath}" already exists (${existing.title} — ${existing.subtitle}). The note was NOT saved. Read it with memory_read and update it with memory_patch. Use \`content\` to replace the entire body.`);
    }
    if (existsSync(noteFilePath(this.rootDir, normPath))) {
      throw this._unindexedFileError(normPath);
    }
    const project = projectOf(normPath);
    if (normPath !== project) {
      this._requireProject(normPath);
    } else if (project !== SHARED && isReservedName(project)) {
      throw new Error(`"${project}" is reserved: rules for every project go in "${SHARED}/".`);
    } else if (project !== SHARED && !newProject) {
      throw new Error([
        `NEW_PROJECT "${project}" was NOT saved: a note at the root is the card of a project.`,
        this._projectList(),
        `Save your note inside one of them ("<project>/${project}"), or pass newProject: true if "${project}" really is a new project.`,
      ].join('\n'));
    }

    const cleanTitle = cleanSingleLine(title);
    const cleanSubtitle = cleanSingleLine(subtitle);
    const normTags = writableTags(tags);
    const normRelated = normalizeRelated(related);
    const cleanBody = String(content ?? '').replace(/\r\n/g, '\n').trim();

    const { warnings } = validateNote({
      path: normPath,
      title: cleanTitle,
      subtitle: cleanSubtitle,
      tags: normTags,
      related: normRelated,
      body: cleanBody,
      force,
    });
    const nextStatus = normalizeStatus(status);
    this._ensureValidLinks(normPath, normRelated, nextStatus);

    const candidate = { path: normPath, title: cleanTitle, tags: normTags, body: cleanBody };
    const similar = this.index.findSimilar({ ...candidate, prefix: project });
    if (project !== SHARED) {
      // A project may override a shared rule under the same title: only a plain copy is a duplicate.
      similar.push(...this.index.findSimilar({ ...candidate, prefix: SHARED })
        .map(s => (s.duplicate === IDENTICAL_CONTENT ? s : { ...s, duplicate: undefined })));
    }
    const duplicates = similar.filter(s => s.duplicate);
    if (duplicates.length > 0 && !confirmDistinct) {
      throw new Error([
        `POSSIBLE_DUPLICATE "${normPath}" was NOT saved. Existing notes:`,
        ...duplicates.map(d => `  - ${describeNote(d)}  (${d.duplicate})`),
        'Read the existing note and update it with memory_patch, or pass confirmDistinct: true if yours is a different decision.',
      ].join('\n'));
    }

    const note = {
      title: cleanTitle,
      subtitle: cleanSubtitle,
      tags: normTags,
      related: normRelated,
      status: nextStatus,
      source: validateSources(nextStatus, source ?? []),
      ...editTimes(),
      forced: warnings.join('; '),
      body: cleanBody,
    };
    try {
      this._save(normPath, note, exclusiveWrite);
    } catch (err) {
      if (err.code === 'EEXIST') throw this._unindexedFileError(normPath);
      throw err;
    }

    const out = [
      `CREATED ${normPath}  ·  ${cleanBody.length} chars  ·  [${displayTags(normTags, note.pendingReview).join(', ')}]${statusMark(note)}`,
    ];
    if (warnings.length > 0) {
      out.push(`WARN saved with force=true: ${warnings.join('; ')}`);
    }
    const suggestions = similar.filter(s => !s.duplicate && s.status !== 'superseded');
    if (suggestions.length > 0) {
      out.push('', 'SIMILAR EXISTING NOTES (consider merging or linking via `related` if redundant):');
      out.push(...suggestions.map(s => `  - ${describeNote(s)}`));
    }
    return out.join('\n');
  }

  patch(args) {
    return this.index.withWrite(() => this._patch(args));
  }

  _patch({
    path,
    title,
    subtitle,
    tags,
    addTags,
    removeTags,
    related,
    status,
    source,
    content,
    oldText,
    newText,
    append,
    verified = false,
    force = false,
  } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    if (!this.index.hasNote(normPath)) {
      throw new Error(`Note "${normPath}" not found -> use memory_write to create a new note.`);
    }
    const existing = this._load(normPath);

    if ((oldText === undefined) !== (newText === undefined)) {
      throw new Error('Pass "oldText" and "newText" together (use newText: "" to delete the matched text).');
    }
    const bodyEdits = [content, oldText, append].filter(value => value !== undefined).length;
    if (bodyEdits > 1) {
      throw new Error('Choose one body edit: "content" to replace the body, "oldText"+"newText" to edit a passage, or "append" to add text.');
    }
    const hasMutation =
      title !== undefined ||
      subtitle !== undefined ||
      tags !== undefined ||
      (Array.isArray(addTags) && addTags.length > 0) ||
      (Array.isArray(removeTags) && removeTags.length > 0) ||
      related !== undefined ||
      status !== undefined ||
      source !== undefined ||
      bodyEdits === 1;

    if (!hasMutation && verified !== true) {
      throw new Error('No changes specified in memory_patch.');
    }
    if (tags !== undefined && (addTags?.length || removeTags?.length)) {
      throw new Error('Pass either "tags" (replace all) or "addTags"/"removeTags", not both.');
    }

    const nextTitle = title !== undefined ? cleanSingleLine(title) : existing.title;
    const nextSubtitle = subtitle !== undefined ? cleanSingleLine(subtitle) : existing.subtitle;

    let nextTags = existing.tags;
    if (tags !== undefined) {
      nextTags = writableTags(tags);
    } else if (addTags?.length || removeTags?.length) {
      const toRemove = new Set(writableTags(removeTags ?? []));
      nextTags = normalizeTags([
        ...existing.tags.filter(t => !toRemove.has(t)),
        ...writableTags(addTags ?? []),
      ]);
    }

    const nextRelated = related !== undefined ? normalizeRelated(related) : existing.related;

    let nextBody = existing.body;
    if (content !== undefined) {
      nextBody = String(content ?? '').replace(/\r\n/g, '\n').trim();
    } else if (oldText !== undefined) {
      const normOld = String(oldText).replace(/\r\n/g, '\n');
      const normNew = String(newText).replace(/\r\n/g, '\n');
      if (!normOld) {
        throw new Error('"oldText" cannot be empty.');
      }
      let matches = 0;
      let firstIdx = -1;
      let pos = 0;
      while ((pos = nextBody.indexOf(normOld, pos)) !== -1) {
        if (firstIdx === -1) firstIdx = pos;
        matches++;
        pos += normOld.length;
      }
      if (matches === 0) {
        throw new Error(`"oldText" not found in "${normPath}". Call memory_read first to inspect exact text.`);
      }
      if (matches > 1) {
        throw new Error(`"oldText" matches ${matches} places in "${normPath}". Include surrounding lines to make it unique.`);
      }
      nextBody = (nextBody.slice(0, firstIdx) + normNew + nextBody.slice(firstIdx + normOld.length)).trim();
    } else if (append !== undefined) {
      const cleanAppend = String(append).replace(/\r\n/g, '\n').trim();
      if (!cleanAppend) {
        throw new Error('"append" cannot be empty.');
      }
      nextBody = `${nextBody}\n\n${cleanAppend}`.trim();
    }

    const { warnings } = validateNote({
      path: normPath,
      title: nextTitle,
      subtitle: nextSubtitle,
      tags: nextTags,
      related: nextRelated,
      body: nextBody,
      force,
    });
    const nextStatus = status !== undefined ? normalizeStatus(status) : existing.status;
    this._ensureValidLinks(normPath, nextRelated, nextStatus, existing.status);

    const note = {
      ...existing,
      title: nextTitle,
      subtitle: nextSubtitle,
      tags: nextTags,
      related: nextRelated,
      status: nextStatus,
      source: source === undefined ? existing.source : validateSources(nextStatus, source, existing.source),
      ...editTimes(existing, verified === true),
      forced: warnings.join('; '),
      body: nextBody,
    };
    // Unrelated edits may preserve long legacy references, but never approve or verify them.
    if (source === undefined && (nextStatus === 'accepted' || verified)) {
      const issue = sourceIssue(nextStatus, note.source);
      if (issue) throw new Error(issue);
    }
    this._save(normPath, note);

    const out = [
      `PATCHED ${normPath}  ·  ${nextBody.length} chars  ·  [${displayTags(nextTags, note.pendingReview).join(', ')}]${statusMark(note)}`,
    ];
    if (warnings.length > 0) {
      out.push(`WARN saved with force=true: ${warnings.join('; ')}`);
    }
    return out.join('\n');
  }

  move(args) {
    return this.index.withWrite(() => this._move(args));
  }

  _move({ from, to, kind = 'auto' } = {}) {
    this.index.sync();
    const src = normalizeNotePath(from);
    const dst = normalizeNotePath(to);
    if (src === dst) {
      throw new Error(`Source and destination paths are identical ("${src}").`);
    }

    const hasNote = this.index.hasNote(src);
    const hasFolder = directoryExists(this.rootDir, src);
    const fromRoot = src === projectOf(src);
    const toRoot = dst === projectOf(dst);
    if (fromRoot && toRoot && hasNote) return this._renameProject(src, dst, hasFolder);

    let resolvedKind = kind;
    if (kind === 'auto') {
      if (hasNote && hasFolder) {
        throw new Error(`Ambiguous source "${src}": both note "${src}.md" and folder "${src}/" exist. Pass kind: "note" or kind: "folder".`);
      }
      if (!hasNote && !hasFolder) {
        throw new Error(`Source "${src}" does not exist.`);
      }
      resolvedKind = hasNote ? 'note' : 'folder';
    } else if (kind === 'note' && !hasNote) {
      throw new Error(`Note "${src}" does not exist.`);
    } else if (kind === 'folder' && !hasFolder) {
      throw new Error(`Folder "${src}" does not exist.`);
    }

    if (resolvedKind === 'note' && toRoot) {
      throw new Error(`"${dst}" would be the card of a project. Create it with memory_write and newProject: true, or move the note inside a project.`);
    }
    if (resolvedKind === 'note' && fromRoot && hasFolder) {
      throw new Error(`"${src}" is the card of a project with notes. Move the folder first (kind: "folder"), or rename the whole project to another root name.`);
    }
    this._requireProject(dst);

    if (resolvedKind === 'note') {
      const pathMap = new Map([[src, dst]]);
      const srcFile = noteFilePath(this.rootDir, src);
      const dstFile = noteFilePath(this.rootDir, dst);
      if (isOccupied(dstFile, srcFile)) {
        if (!this.index.hasNote(dst)) throw this._unindexedFileError(dst);
        throw new Error(`PATH_EXISTS Destination note "${dst}" already exists. Nothing was moved. Choose a free path or edit the destination with memory_patch.`);
      }
      this._ensureMoveLinks(pathMap);
      mkdirSync(dirname(dstFile), { recursive: true });
      renameSync(srcFile, dstFile);
      pruneEmptyParents(this.rootDir, dirname(src));

      this.index.sync();
      const rewritten = this._rewriteLinks(pathMap);
      const extra = rewritten > 0 ? `  ·  updated ${rewritten} backlink note(s)` : '';
      return `MOVED NOTE ${src} -> ${dst}${extra}`;
    }

    // Folder move
    if (dst === src || dst.startsWith(`${src}/`)) {
      throw new Error(`Cannot move folder "${src}" into itself ("${dst}").`);
    }
    const srcDir = resolveSafePath(this.rootDir, src);
    const dstDir = resolveSafePath(this.rootDir, dst);
    if (isOccupied(dstDir, srcDir)) {
      throw new Error(`Destination folder "${dst}" already exists.`);
    }

    const folderNotes = this.index
      .listNotes({ prefix: src })
      .filter(n => n.path.startsWith(`${src}/`));
    const pathMap = new Map();
    for (const n of folderNotes) {
      pathMap.set(n.path, `${dst}${n.path.slice(src.length)}`);
    }
    this._ensureMoveLinks(pathMap);

    mkdirSync(dirname(dstDir), { recursive: true });
    renameSync(srcDir, dstDir);
    pruneEmptyParents(this.rootDir, dirname(src));

    this.index.sync();
    const rewritten = this._rewriteLinks(pathMap);
    const extra = rewritten > 0 ? `  ·  updated ${rewritten} related note(s)` : '';
    return `MOVED FOLDER ${src}/ -> ${dst}/  ·  ${folderNotes.length} note(s)${extra}`;
  }

  /** A project is its card plus its folder: both are renamed together. */
  _renameProject(src, dst, hasFolder) {
    if (isReservedName(src) || isReservedName(dst)) {
      throw new Error(`"${SHARED}" is reserved for rules of every project and cannot be renamed or replaced.`);
    }
    const card = [noteFilePath(this.rootDir, src), noteFilePath(this.rootDir, dst)];
    const folder = [resolveSafePath(this.rootDir, src), resolveSafePath(this.rootDir, dst)];
    if (isOccupied(card[1], card[0]) || (existsSync(folder[1]) && (!hasFolder || isOccupied(folder[1], folder[0])))) {
      throw new Error(`"${dst}" is already taken on disk by a project, folder or file. Nothing was moved. To merge into an existing project, move the folders of "${src}" one by one.`);
    }

    const pathMap = new Map(this.index.listNotes({ prefix: src }).map(n => [n.path, `${dst}${n.path.slice(src.length)}`]));
    this._ensureMoveLinks(pathMap);
    if (hasFolder) renameSync(folder[0], folder[1]);
    renameSync(card[0], card[1]);

    this.index.sync();
    this._rewriteLinks(pathMap);
    return `MOVED PROJECT ${src} -> ${dst}  ·  ${pathMap.size} note(s)`;
  }

  /** Check before renaming: a rollback of the index cannot undo a filesystem move. */
  _ensureMoveLinks(pathMap) {
    const after = path => pathMap.get(path) ?? path;
    const notes = this.index.listNotes();
    for (const n of notes) {
      if (n.status !== 'superseded' || !pathMap.has(n.path)) continue;
      // Old links will be rewritten. External edits may have left dangling links to the new path.
      this._ensureNoActiveBacklinks(n.path);
      this._ensureNoActiveBacklinks(after(n.path));
    }
    const crossing = notes.flatMap(n => n.related
      .filter(rel => (pathMap.has(n.path) || pathMap.has(rel)) && !canLink(after(n.path), after(rel)))
      .map(rel => `  ${n.path} -> ${rel}`));
    if (crossing.length === 0) return;
    const shown = crossing.slice(0, MAX_LINKS);
    if (shown.length < crossing.length) shown.push(`  … and ${crossing.length - shown.length} more`);
    throw new Error(`CROSS_PROJECT_LINKS Nothing was moved: these links would join two projects.\n${shown.join('\n')}\nRemove them from \`related\` with memory_patch and retry.`);
  }

  _rewriteLinks(pathMap) {
    if (pathMap.size === 0) return 0;
    const allNotes = this.index.listNotes();
    let updatedCount = 0;

    for (const meta of allNotes) {
      if (!meta.related.some(r => pathMap.has(r))) continue;
      const note = this._load(meta.path);
      const related = normalizeRelated(note.related.map(r => pathMap.get(r) ?? r)).filter(r => r !== meta.path);
      this._save(meta.path, { ...note, related });
      updatedCount++;
    }

    return updatedCount;
  }

  remove(args) {
    return this.index.withWrite(() => this._remove(args));
  }

  _remove({ path } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    if (!this.index.hasNote(normPath)) {
      if (directoryExists(this.rootDir, normPath)) {
        throw new Error(`"${normPath}" is a folder, not a note. Delete individual notes inside "${normPath}".`);
      }
      throw new Error(`Note "${normPath}" does not exist.`);
    }
    if (normPath !== SHARED && normPath === projectOf(normPath)) {
      const inside = this.index.listNotes({ prefix: normPath }).length - 1;
      const unindexed = [...this.index.invalidFiles.keys()].filter(file => file.startsWith(`${normPath}/`)).length;
      if (inside + unindexed > 0) {
        throw new Error(`"${normPath}" is the card of a project with ${inside} note(s) and ${unindexed} unindexed file(s). Delete or move them first.`);
      }
    }

    const backlinks = this.index.getBacklinks(normPath);
    const filePath = noteFilePath(this.rootDir, normPath);
    rmSync(filePath, { force: true });
    pruneEmptyParents(this.rootDir, dirname(normPath));
    this.index.removeOne(normPath);

    const cleaned = [];
    for (const { path: from } of backlinks) {
      const note = this._load(from);
      this._save(from, { ...note, related: note.related.filter(r => r !== normPath) });
      cleaned.push(from);
    }

    const extra = cleaned.length > 0 ? `  ·  cleaned backlinks in: ${cleaned.join(', ')}` : '';
    return `DELETED ${normPath}${extra}`;
  }
}
