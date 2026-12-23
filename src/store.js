import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { validateNote } from './guardrails.js';
import { MemoryIndex } from './index.js';
import {
  cleanSingleLine,
  normalizeRelated,
  normalizeTags,
  serializeNote,
} from './note.js';
import {
  normalizeNotePath,
  normalizeTreePath,
  noteFilePath,
  resolveSafePath,
} from './paths.js';

let tmpCounter = 0;

function atomicWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
  writeFileSync(tmpPath, content, 'utf-8');
  renameSync(tmpPath, filePath);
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

function formatNoteOneLiner(note, indent = '') {
  const tags = note.tags.length ? `  [${note.tags.join(', ')}]` : '';
  return `${indent}NOTE  ${note.path}  ·  ${note.title} — ${note.subtitle}${tags}`;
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

  browse({ path = '', depth = 1, tags = [] } = {}) {
    this.index.sync();
    const prefix = normalizeTreePath(path);
    const filterTags = normalizeTags(tags);
    const maxDepth = Math.max(1, Math.min(Number(depth) || 1, 5));

    const hasDir = prefix === '' || directoryExists(this.rootDir, prefix);
    const exactNote = prefix ? this.index.getNote(prefix) : null;

    if (prefix && !hasDir) {
      if (exactNote) {
        throw new Error(`"${prefix}" is a note, not a folder -> use memory_read with path "${prefix}".`);
      }
      throw new Error(this._missingFolderMessage(prefix));
    }

    const notes = this.index.listNotes({ prefix, tags: filterTags });
    const childNotes = prefix ? notes.filter(n => n.path.startsWith(`${prefix}/`)) : notes;

    const lines = [];
    const where = prefix ? `/${prefix}` : '/';
    const headerParts = [
      `TREE ${where}`,
      `${childNotes.length} note${childNotes.length === 1 ? '' : 's'}`,
      `depth ${maxDepth}`,
    ];
    if (filterTags.length) headerParts.push(`tags=[${filterTags.join(', ')}]`);
    lines.push(headerParts.join('  ·  '), '');

    if (exactNote && (!filterTags.length || filterTags.every(t => exactNote.tags.includes(t)))) {
      lines.push(formatNoteOneLiner(exactNote));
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
        lines.push(`${indent}DIR   ${subPath}/  ·  ${count} note${count === 1 ? '' : 's'}`);
        if (level + 1 < maxDepth) {
          renderLevel(subPath, level + 1);
        }
      }

      for (const n of directNotes) {
        lines.push(formatNoteOneLiner(n, indent));
      }
    };

    renderLevel(prefix, 0);

    if (lines.length === 2) {
      lines.push('Empty.');
    }

    const topTags = this.index.listTags({ prefix, limit: 20 });
    if (topTags.length > 0) {
      lines.push('', `TAGS  ${topTags.map(t => `${t.tag} (${t.count})`).join(', ')}`);
    }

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
  } = {}) {
    this.index.sync();
    const prefix = normalizeTreePath(path);
    const filterTags = normalizeTags(tags);
    const res = this.index.search({
      query,
      mode,
      scope,
      prefix,
      tags: filterTags,
      caseSensitive,
      limit,
    });

    const head = [
      'SEARCH',
      `${res.items.length} hit${res.items.length === 1 ? '' : 's'}`,
      `mode=${res.mode}`,
      `scope=${res.scope}`,
    ];
    if (prefix) head.push(`in=/${prefix}`);
    if (filterTags.length) head.push(`tags=[${filterTags.join(', ')}]`);

    const lines = [head.join('  ·  ')];

    if (res.fallback === 'body') {
      lines.push('Note: 0 hits in title/subtitle/tags -> automatically expanded to note bodies.');
    } else if (res.fallback === 'any-term') {
      lines.push('Note: 0 hits matching all query terms -> showing partial term matches across all fields.');
    } else if (res.fallback === 'exact') {
      lines.push('Note: punctuation-only query -> switched to exact substring search.');
    }

    lines.push('');

    if (res.items.length === 0) {
      const hints = ['No matching notes.'];
      if (prefix || filterTags.length) {
        hints.push('Try removing `path` or `tags` filters, or call memory_browse to inspect the tree.');
      } else if (mode === 'fts') {
        hints.push('Try broader keywords, `mode: "exact"` for literal symbols, or `mode: "regex"` for patterns.');
      }
      lines.push(...hints);
      return lines.join('\n');
    }

    for (const item of res.items) {
      const where = item.matchedIn?.length ? `  (in: ${item.matchedIn.join(', ')})` : '';
      lines.push(`${item.path}  ·  ${item.title} — ${item.subtitle}  [${item.tags.join(', ')}]${where}`);
      if (item.snippet) {
        const ln = item.line > 0 ? `L${item.line}: ` : '';
        lines.push(`  ${ln}${item.snippet}`);
      }
    }

    return lines.join('\n');
  }

  read({ path, from, lines: lineCount } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    const note = this.index.getNote(normPath);

    if (!note) {
      if (directoryExists(this.rootDir, normPath)) {
        const count = this.index.listNotes({ prefix: normPath }).length;
        throw new Error(`"${normPath}" is a folder (${count} notes), not a note -> use memory_browse with path "${normPath}".`);
      }
      const invalidReason = this.index.invalidFiles.get(`${normPath}.md`);
      if (invalidReason) {
        throw new Error(`"${normPath}.md" has invalid frontmatter: ${invalidReason}`);
      }
      const leaf = normPath.split('/').pop();
      let suggestionText = '';
      try {
        const sug = this.index.search({ query: leaf, mode: 'fts', scope: 'meta', limit: 3 });
        if (sug.items.length > 0) {
          suggestionText = `\nClosest notes:\n${sug.items.map(s => `  - ${s.path}  ·  ${s.title} — ${s.subtitle}`).join('\n')}`;
        }
      } catch {
        // Ignore suggestion lookup errors.
      }
      throw new Error(`Note "${normPath}" not found.${suggestionText}`);
    }

    const bodyLines = note.body.split('\n');
    const totalLines = bodyLines.length;

    const out = [
      `NOTE ${note.path}  ·  ${totalLines} line${totalLines === 1 ? '' : 's'}  ·  ${note.charCount} chars`,
      `Title: ${note.title}`,
      `Subtitle: ${note.subtitle}`,
      `Tags: ${note.tags.join(', ')}`,
    ];

    if (note.related.length > 0) {
      out.push('Related:');
      for (const rel of note.related) {
        const target = this.index.getNote(rel);
        out.push(`  -> ${rel}${target ? `  ·  ${target.title} — ${target.subtitle}` : '  ·  (missing)'}`);
      }
    }

    const backlinks = this.index.getBacklinks(normPath);
    if (backlinks.length > 0) {
      out.push('Backlinks:');
      for (const b of backlinks) {
        out.push(`  <- ${b.path}  ·  ${b.title} — ${b.subtitle}`);
      }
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

  _ensureRelatedTargetsExist(selfPath, relatedPaths) {
    for (const target of relatedPaths) {
      if (target === selfPath) {
        throw new Error(`Field "related" cannot reference the note itself ("${selfPath}").`);
      }
      if (!this.index.hasNote(target)) {
        throw new Error(`Related note "${target}" does not exist. Verify the path with memory_search or create "${target}" first.`);
      }
    }
  }

  write({ path, title, subtitle, tags, related = [], content, force = false } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    const cleanTitle = cleanSingleLine(title);
    const cleanSubtitle = cleanSingleLine(subtitle);
    const normTags = normalizeTags(tags);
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
    this._ensureRelatedTargetsExist(normPath, normRelated);

    const existed = this.index.hasNote(normPath);
    const similar = existed
      ? []
      : this.index.findSimilar({ excludePath: normPath, title: cleanTitle, tags: normTags });

    const serialized = serializeNote({
      title: cleanTitle,
      subtitle: cleanSubtitle,
      tags: normTags,
      related: normRelated,
      body: cleanBody,
    });
    const fullFile = noteFilePath(this.rootDir, normPath);
    const st = atomicWrite(fullFile, serialized);

    this.index.upsertOne({
      path: normPath,
      title: cleanTitle,
      subtitle: cleanSubtitle,
      tags: normTags,
      related: normRelated,
      body: cleanBody,
      mtimeMs: st.mtimeMs,
      size: st.size,
    });

    const out = [
      `${existed ? 'UPDATED' : 'CREATED'} ${normPath}  ·  ${cleanBody.length} chars  ·  [${normTags.join(', ')}]`,
    ];
    if (warnings.length > 0) {
      out.push(`WARN saved with force=true: ${warnings.join('; ')}`);
    }
    if (similar.length > 0) {
      out.push('', 'SIMILAR EXISTING NOTES (consider merging or linking via `related` if redundant):');
      for (const s of similar) {
        out.push(`  - ${s.path}  ·  ${s.title} — ${s.subtitle}  [${s.tags.join(', ')}]`);
      }
    }
    return out.join('\n');
  }

  patch({
    path,
    title,
    subtitle,
    tags,
    addTags,
    removeTags,
    related,
    oldText,
    newText,
    append,
    force = false,
  } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    const existing = this.index.getNote(normPath);
    if (!existing) {
      throw new Error(`Note "${normPath}" not found -> use memory_write to create a new note.`);
    }

    const hasMutation =
      title !== undefined ||
      subtitle !== undefined ||
      tags !== undefined ||
      (Array.isArray(addTags) && addTags.length > 0) ||
      (Array.isArray(removeTags) && removeTags.length > 0) ||
      related !== undefined ||
      oldText !== undefined ||
      append !== undefined;

    if (!hasMutation) {
      throw new Error('No changes specified in memory_patch.');
    }
    if (tags !== undefined && (addTags?.length || removeTags?.length)) {
      throw new Error('Pass either "tags" (replace all) or "addTags"/"removeTags", not both.');
    }
    if (oldText !== undefined && append !== undefined) {
      throw new Error('Pass either "oldText"+"newText" or "append", not both.');
    }
    if (oldText !== undefined && newText === undefined) {
      throw new Error('"newText" is required when "oldText" is provided (pass "" to delete matched text).');
    }

    const nextTitle = title !== undefined ? cleanSingleLine(title) : existing.title;
    const nextSubtitle = subtitle !== undefined ? cleanSingleLine(subtitle) : existing.subtitle;

    let nextTags = existing.tags;
    if (tags !== undefined) {
      nextTags = normalizeTags(tags);
    } else if (addTags?.length || removeTags?.length) {
      const toRemove = new Set(normalizeTags(removeTags ?? []));
      nextTags = normalizeTags([
        ...existing.tags.filter(t => !toRemove.has(t)),
        ...(addTags ?? []),
      ]);
    }

    const nextRelated = related !== undefined ? normalizeRelated(related) : existing.related;

    let nextBody = existing.body;
    if (oldText !== undefined) {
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
    this._ensureRelatedTargetsExist(normPath, nextRelated);

    const serialized = serializeNote({
      title: nextTitle,
      subtitle: nextSubtitle,
      tags: nextTags,
      related: nextRelated,
      body: nextBody,
    });
    const fullFile = noteFilePath(this.rootDir, normPath);
    const st = atomicWrite(fullFile, serialized);

    this.index.upsertOne({
      path: normPath,
      title: nextTitle,
      subtitle: nextSubtitle,
      tags: nextTags,
      related: nextRelated,
      body: nextBody,
      mtimeMs: st.mtimeMs,
      size: st.size,
    });

    const out = [
      `PATCHED ${normPath}  ·  ${nextBody.length} chars  ·  [${nextTags.join(', ')}]`,
    ];
    if (warnings.length > 0) {
      out.push(`WARN saved with force=true: ${warnings.join('; ')}`);
    }
    return out.join('\n');
  }

  move({ from, to, kind = 'auto', overwrite = false } = {}) {
    this.index.sync();
    const src = normalizeNotePath(from);
    const dst = normalizeNotePath(to);
    if (src === dst) {
      throw new Error(`Source and destination paths are identical ("${src}").`);
    }

    const hasNote = this.index.hasNote(src);
    const hasFolder = directoryExists(this.rootDir, src);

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

    if (resolvedKind === 'note') {
      if (this.index.hasNote(dst) && !overwrite) {
        throw new Error(`Destination note "${dst}" already exists. Pass overwrite: true to replace it.`);
      }
      const srcFile = noteFilePath(this.rootDir, src);
      const dstFile = noteFilePath(this.rootDir, dst);
      mkdirSync(dirname(dstFile), { recursive: true });
      renameSync(srcFile, dstFile);
      pruneEmptyParents(this.rootDir, dirname(src));

      this.index.sync();
      const rewritten = this._rewriteLinks(new Map([[src, dst]]));
      const extra = rewritten > 0 ? `  ·  updated ${rewritten} backlink note(s)` : '';
      return `MOVED NOTE ${src} -> ${dst}${extra}`;
    }

    // Folder move
    if (dst === src || dst.startsWith(`${src}/`)) {
      throw new Error(`Cannot move folder "${src}" into itself ("${dst}").`);
    }
    const srcDir = resolveSafePath(this.rootDir, src);
    const dstDir = resolveSafePath(this.rootDir, dst);
    if (existsSync(dstDir)) {
      throw new Error(`Destination folder "${dst}" already exists.`);
    }

    const folderNotes = this.index
      .listNotes({ prefix: src })
      .filter(n => n.path.startsWith(`${src}/`));
    const pathMap = new Map();
    for (const n of folderNotes) {
      pathMap.set(n.path, `${dst}${n.path.slice(src.length)}`);
    }

    mkdirSync(dirname(dstDir), { recursive: true });
    renameSync(srcDir, dstDir);
    pruneEmptyParents(this.rootDir, dirname(src));

    this.index.sync();
    const rewritten = this._rewriteLinks(pathMap);
    const extra = rewritten > 0 ? `  ·  updated ${rewritten} related note(s)` : '';
    return `MOVED FOLDER ${src}/ -> ${dst}/  ·  ${folderNotes.length} note(s)${extra}`;
  }

  _rewriteLinks(pathMap) {
    if (pathMap.size === 0) return 0;
    const allNotes = this.index.listNotes();
    let updatedCount = 0;

    for (const meta of allNotes) {
      if (!meta.related.some(r => pathMap.has(r))) continue;
      const full = this.index.getNote(meta.path);
      if (!full) continue;

      const nextRelated = normalizeRelated(
        full.related.map(r => pathMap.get(r) ?? r),
      ).filter(r => r !== full.path);

      const serialized = serializeNote({
        title: full.title,
        subtitle: full.subtitle,
        tags: full.tags,
        related: nextRelated,
        body: full.body,
      });
      const filePath = noteFilePath(this.rootDir, full.path);
      const st = atomicWrite(filePath, serialized);
      this.index.upsertOne({
        ...full,
        related: nextRelated,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
      updatedCount++;
    }

    return updatedCount;
  }

  remove({ path } = {}) {
    this.index.sync();
    const normPath = normalizeNotePath(path);
    if (!this.index.hasNote(normPath)) {
      if (directoryExists(this.rootDir, normPath)) {
        throw new Error(`"${normPath}" is a folder, not a note. Delete individual notes inside "${normPath}".`);
      }
      throw new Error(`Note "${normPath}" does not exist.`);
    }

    const backlinks = this.index.getBacklinks(normPath);
    const filePath = noteFilePath(this.rootDir, normPath);
    rmSync(filePath, { force: true });
    pruneEmptyParents(this.rootDir, dirname(normPath));
    this.index.removeOne(normPath);

    const cleaned = [];
    for (const b of backlinks) {
      const full = this.index.getNote(b.path);
      if (!full) continue;
      const nextRelated = full.related.filter(r => r !== normPath);
      const serialized = serializeNote({
        title: full.title,
        subtitle: full.subtitle,
        tags: full.tags,
        related: nextRelated,
        body: full.body,
      });
      const bFile = noteFilePath(this.rootDir, full.path);
      const st = atomicWrite(bFile, serialized);
      this.index.upsertOne({
        ...full,
        related: nextRelated,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
      cleaned.push(full.path);
    }

    const extra = cleaned.length > 0 ? `  ·  cleaned backlinks in: ${cleaned.join(', ')}` : '';
    return `DELETED ${normPath}${extra}`;
  }
}
