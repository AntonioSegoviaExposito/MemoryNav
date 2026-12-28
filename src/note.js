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
  return inner.split(',').map(unquoteYamlScalar).filter(Boolean);
}

/** Parse the known fields; everything else (other keys with their nested lines, comments) stays verbatim in `extra`. */
function parseFrontmatterBlock(yamlText) {
  const fields = {};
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
      fields[activeListKey].push(unquoteYamlScalar(listMatch[1]));
      continue;
    }

    if (!kvMatch) {
      throw new NoteFormatError(`Malformed frontmatter at line ${i + 2}: "${line}"`);
    }

    const [, key, rawVal] = kvMatch;
    const val = rawVal.trim();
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
  const tags = normalizeTags(rawTags).filter(tag => tag !== REVIEW_TAG);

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
    source: textField(fields.source),
    created: textField(fields.created),
    updated: textField(fields.updated),
    createdEstimated: fields.createdEstimated === 'true',
    pendingReview: fields[REVIEW_TAG] === 'true',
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
  source = '',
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
  if (source) header.push(`source: ${JSON.stringify(cleanSingleLine(source))}`);
  if (created) header.push(`created: ${cleanSingleLine(created)}`);
  if (updated) header.push(`updated: ${cleanSingleLine(updated)}`);
  if (createdEstimated) header.push('createdEstimated: true');
  if (pendingReview) header.push(`${REVIEW_TAG}: true`);
  if (forced) header.push(`forced: ${JSON.stringify(cleanSingleLine(forced))}`);
  if (extra) header.push(extra);
  header.push('---');

  return `${header.join('\n')}\n\n${cleanBody}\n`;
}
