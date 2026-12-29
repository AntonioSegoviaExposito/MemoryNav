import { normalizeNotePath } from './paths.js';
import { recoverTimes, REVIEW_TAG } from './time.js';

export const STATUSES = ['draft', 'accepted', 'superseded'];

const KNOWN_FIELDS = new Set([
  'title', 'subtitle', 'tags', 'related', 'status', 'source', 'created', 'updated', 'forced',
  'createdEstimated', REVIEW_TAG,
]);

export class NoteFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NoteFormatError';
  }
}

export function cleanSingleLine(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Normalize a tag to lowercase ASCII kebab-case (`"Google Pay"` -> `"google-pay"`). */
export function normalizeTag(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^#+/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Normalize, filter empty entries and deduplicate preserving first-seen order. */
export function normalizeTags(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = normalizeTag(item);
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

export function normalizeRelated(list) {
  if (!list) return [];
  if (!Array.isArray(list)) {
    throw new NoteFormatError('Field "related" must be an array of note paths.');
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? item.trim() : '';
    if (!raw) continue;
    const norm = normalizeNotePath(raw);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  // References can contain commas, quotes and backslashes. Never split inside quotes.
  const items = [];
  const token = /\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^"',][^,]*?)\s*(?:,|$)/y;
  while (token.lastIndex < inner.length) {
    const match = token.exec(inner);
    if (!match) throw new NoteFormatError('Malformed inline list in frontmatter.');
    items.push(unquoteYamlScalar(match[1]));
  }
  return items.filter(Boolean);
}

// Keep inline comments separate from values, including on block-list entries.
// A hash inside a quoted reference, URL or ticket number (PR #123) belongs to it.
function splitComment(value) {
  const match = value.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|\[.*\]|[^"'\[].*?)\s+(#(?!\d).*)$/);
  return match ? [match[1].trim(), match[2]] : [value.trim(), ''];
}

/** Parse the known fields; everything else (other keys with their nested lines, comments) stays verbatim in `extra`. */
function parseFrontmatterBlock(yamlText) {
  const fields = Object.create(null);
  const extra = [];
  const lines = yamlText.split('\n');
  let activeListKey = null;
  let inExtra = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kvMatch = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (kvMatch) inExtra = !KNOWN_FIELDS.has(kvMatch[1]);
    if (inExtra || line.trim().startsWith('#')) {
      extra.push(line);
      continue;
    }
    if (!line.trim()) continue;

    const listMatch = activeListKey && line.match(/^\s*-\s+(.*)$/);
    if (listMatch) {
      const [value, comment] = splitComment(listMatch[1]);
      if (comment) extra.push(comment);
      fields[activeListKey].push(unquoteYamlScalar(value));
      continue;
    }

    if (!kvMatch) {
      throw new NoteFormatError(`Malformed frontmatter at line ${i + 2}: "${line}"`);
    }

    const [, key, rawVal] = kvMatch;
    if (Object.hasOwn(fields, key)) throw new NoteFormatError(`Duplicate frontmatter field "${key}".`);
    const [val, comment] = splitComment(rawVal);
    if (comment) extra.push(comment);
    activeListKey = null;

    if (!val) {
      fields[key] = [];
      activeListKey = key;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      fields[key] = parseInlineArray(val);
    } else {
      fields[key] = unquoteYamlScalar(val);
    }
  }

  return { fields, extra: extra.join('\n').trimEnd() };
}

function textField(value) {
  return cleanSingleLine(Array.isArray(value) ? value.join(', ') : value);
}

// Only interpret separators in legacy scalars. A quoted list item is one opaque reference.
function storedSources(value) {
  if (!value) return [];
  const refs = Array.isArray(value) ? value : value.split(/\s+[·+]\s+/u).flatMap(part => {
    // Avoid splitting document titles, URLs and paths such as docs/{a,b}.md.
    const ids = part.split(/[,;]\s*/);
    return ids.every(id => /^[\w.-]+[-#]\d+$/.test(id.trim())) ? ids : [part];
  });
  return [...new Set(refs.map(ref => ref.trim()).filter(Boolean))];
}

export function normalizeStatus(value) {
  const status = textField(value).toLowerCase();
  if (status && !STATUSES.includes(status)) {
    throw new NoteFormatError(`Invalid status "${status}": use ${STATUSES.join(', ')}.`);
  }
  return status;
}

/** Parse MemoryNav Markdown without consulting the filesystem or clock. */
export function parseNote(rawMarkdown) {
  if (typeof rawMarkdown !== 'string') {
    throw new NoteFormatError('Note content must be a string.');
  }

  const normalized = rawMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (!match) {
    throw new NoteFormatError('Missing YAML frontmatter delimited by "---".');
  }

  const { fields, extra } = parseFrontmatterBlock(match[1]);
  const title = typeof fields.title === 'string' ? cleanSingleLine(fields.title) : '';
  const subtitle = typeof fields.subtitle === 'string' ? cleanSingleLine(fields.subtitle) : '';
  const rawTags = Array.isArray(fields.tags)
    ? fields.tags
    : typeof fields.tags === 'string' && fields.tags
      ? fields.tags.split(',')
      : [];
  const normalizedTags = normalizeTags(rawTags);
  const tags = normalizedTags.filter(tag => tag !== REVIEW_TAG);

  let related = [];
  if (fields.related !== undefined) {
    const rawRel = Array.isArray(fields.related)
      ? fields.related
      : typeof fields.related === 'string' && fields.related
        ? fields.related.split(',')
        : [];
    try {
      related = normalizeRelated(rawRel);
    } catch (err) {
      throw new NoteFormatError(`Invalid "related" frontmatter: ${err.message}`);
    }
  }

  if (!title) throw new NoteFormatError('Missing required frontmatter field "title".');
  if (!subtitle) throw new NoteFormatError('Missing required frontmatter field "subtitle".');
  if (tags.length === 0) throw new NoteFormatError('Missing required frontmatter field "tags" (at least 1 tag).');

  return {
    title,
    subtitle,
    tags,
    related,
    status: normalizeStatus(fields.status),
    source: storedSources(fields.source),
    created: textField(fields.created),
    updated: textField(fields.updated),
    createdEstimated: textField(fields.createdEstimated).toLowerCase() === 'true',
    pendingReview: normalizedTags.includes(REVIEW_TAG) || textField(fields[REVIEW_TAG]).toLowerCase() === 'true',
    forced: textField(fields.forced),
    extra,
    body: (match[2] ?? '').trim(),
  };
}

/** Use the same date recovery for direct reads and indexing. Keep legacy date verbatim. */
export function parseStoredNote(raw, stat) {
  const note = parseNote(raw);
  const legacyDate = note.extra.match(/^date:[ \t]*(.+)$/m)?.[1];
  const times = recoverTimes({ ...note, legacyDate: unquoteYamlScalar(legacyDate ?? '') }, stat);
  return { ...note, ...times };
}

/** Serialize the fields returned by `parseNote` into canonical `.md` text. */
export function serializeNote({
  title,
  subtitle,
  tags,
  related = [],
  status = '',
  source = [],
  created = '',
  updated = '',
  createdEstimated = false,
  pendingReview = false,
  forced = '',
  extra = '',
  body,
}) {
  const cleanTitle = cleanSingleLine(title);
  const cleanSubtitle = cleanSingleLine(subtitle);
  const normTags = normalizeTags(tags);
  const normRelated = normalizeRelated(related);
  const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').trim();

  const header = [
    '---',
    `title: ${JSON.stringify(cleanTitle)}`,
    `subtitle: ${JSON.stringify(cleanSubtitle)}`,
    `tags: [${normTags.join(', ')}]`,
  ];
  if (normRelated.length > 0) {
    header.push(`related: [${normRelated.join(', ')}]`);
  }
  if (status) header.push(`status: ${status}`);
  const refs = storedSources(source);
  if (refs.length) header.push(`source: [${refs.map(ref => JSON.stringify(ref)).join(', ')}]`);
  if (created) header.push(`created: ${cleanSingleLine(created)}`);
  if (updated) header.push(`updated: ${cleanSingleLine(updated)}`);
  if (createdEstimated) header.push('createdEstimated: true');
  if (pendingReview) header.push(`${REVIEW_TAG}: true`);
  if (forced) header.push(`forced: ${JSON.stringify(cleanSingleLine(forced))}`);
  if (extra) header.push(extra);
  header.push('---');

  return `${header.join('\n')}\n\n${cleanBody}\n`;
}

/** Normalize only known metadata. Keep the original body, line endings, comments and foreign fields. */
export function upgradeMarkdown(raw, note) {
  const header = raw.match(/^(\uFEFF?---(\r?\n))([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!header || raw.includes('\uFFFD')) return raw;
  const [, opening, newline, block, closing] = header;
  const fields = new Map();
  for (const line of serializeNote({ ...note, extra: '', body: '' }).split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) fields.set(line.slice(0, colon), line);
  }
  const lines = [];
  let replacingList = false;
  for (const line of block.split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (field) {
      const [, key, value] = field;
      replacingList = KNOWN_FIELDS.has(key) && !value;
      if (KNOWN_FIELDS.has(key)) {
        const [, comment] = splitComment(value);
        if (fields.has(key)) lines.push(fields.get(key) + (comment ? ' ' + comment : ''));
        else if (comment) lines.push(comment);
        fields.delete(key);
        continue;
      }
    }
    const item = replacingList && line.match(/^\s*-\s+(.*)$/);
    if (item) {
      const [, comment] = splitComment(item[1]);
      if (comment) lines.push(comment);
    } else {
      lines.push(line);
    }
  }
  const upgraded = opening + [...lines, ...fields.values()].join(newline) + closing + raw.slice(header[0].length);
  if (upgraded === raw) return raw;
  // Never persist a lossy conversion, even for syntax outside the supported YAML subset.
  const roundTrip = parseNote(upgraded);
  return Object.keys(roundTrip).every(key => JSON.stringify(roundTrip[key]) === JSON.stringify(note[key])) ? upgraded : raw;
}
