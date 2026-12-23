import { lstatSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export const INDEX_DIR = '.memory-nav';

/** Reserved project whose notes apply to every other project. */
export const SHARED = 'shared';

const FORBIDDEN_CHARS = /[\x00-\x1f\x7f<>:"|?*#[\]{},]/;

function splitAndValidate(raw, { allowEmpty = false, stripMd = false } = {}) {
  if (typeof raw !== 'string') {
    if (allowEmpty && raw == null) return '';
    throw new Error('Path must be a string.');
  }

  let cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned === '.') {
    if (allowEmpty) return '';
    throw new Error('Note path cannot be empty.');
  }

  const parts = cleaned.split('/');
  if (stripMd && parts.length > 0) {
    parts[parts.length - 1] = parts[parts.length - 1].replace(/\.md$/i, '');
  }

  for (const seg of parts) {
    if (!seg) {
      throw new Error(`Invalid path "${raw}": empty path segment.`);
    }
    if (seg === '.' || seg === '..') {
      throw new Error(`Invalid path "${raw}": relative traversal ("..") is not allowed.`);
    }
    if (seg.startsWith('.')) {
      throw new Error(`Invalid path "${raw}": hidden files and directories (starting with ".") are reserved.`);
    }
    if (seg !== seg.trim()) {
      throw new Error(`Invalid path "${raw}": segment "${seg}" has leading or trailing spaces.`);
    }
    if (FORBIDDEN_CHARS.test(seg)) {
      throw new Error(`Invalid path "${raw}": segment "${seg}" contains forbidden characters.`);
    }
  }

  return parts.join('/');
}

/** Canonical note path without `.md`, e.g. `"ucp/pago/token"`. */
export function normalizeNotePath(raw) {
  return splitAndValidate(raw, { allowEmpty: false, stripMd: true });
}

/** Canonical tree/folder path (`""` for root), e.g. `"ucp/pago"`. */
export function normalizeTreePath(raw) {
  return splitAndValidate(raw, { allowEmpty: true, stripMd: true });
}

/** First path segment: every note belongs to exactly one project. `"ucp"` itself is the project card. */
export function projectOf(notePath) {
  return notePath.split('/', 1)[0];
}

/** Notes may link inside their own project and to shared rules, never to another project. */
export function canLink(fromPath, toPath) {
  const target = projectOf(toPath);
  return target === SHARED || target === projectOf(fromPath);
}

/** True when `notePath` equals `prefix` or sits inside `prefix/...`. */
export function isUnderSubtree(notePath, prefix) {
  if (!prefix) return true;
  return notePath === prefix || notePath.startsWith(`${prefix}/`);
}

/**
 * Resolve a relative file/folder inside `rootDir`, ensuring lexical containment
 * and rejecting any symlink along existing path components.
 */
export function resolveSafePath(rootDir, relativeTarget = '') {
  const rootResolved = resolve(rootDir);
  const full = relativeTarget ? resolve(rootResolved, relativeTarget) : rootResolved;

  if (full !== rootResolved && !full.startsWith(rootResolved + sep)) {
    throw new Error(`Path "${relativeTarget}" escapes the memory root directory.`);
  }

  // Verify no existing component inside rootResolved is a symlink.
  if (full !== rootResolved) {
    const rel = full.slice(rootResolved.length + 1).split(sep);
    let current = rootResolved;
    for (const part of rel) {
      current = resolve(current, part);
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          throw new Error(`Symlinks are not allowed inside the memory directory ("${relativeTarget}").`);
        }
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
    }
  }

  return full;
}

export function noteFilePath(rootDir, canonicalNotePath) {
  return resolveSafePath(rootDir, `${canonicalNotePath}.md`);
}
