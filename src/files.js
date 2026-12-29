import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

/** Same-directory replacement while holding the index writer lock. A migration
 * additionally checks that the original file still contains the scanned bytes. */
export function atomicWrite(filePath, content, original) {
  const st = lstatSync(filePath);
  if (!st.isFile()) throw new Error('Expected a regular Markdown file.');
  if (original !== undefined && (st.nlink !== 1 || !(st.mode & 0o222))) {
    throw new Error('Automatic update skipped for a hard-linked or read-only file.');
  }
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: st.mode & 0o777 });
    if (original !== undefined && readFileSync(filePath, 'utf8') !== original) {
      throw new Error('Note changed during metadata upgrade. Retry the query.');
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { unlinkSync(tmpPath); } catch { /* no partial file to clean up */ }
    }
    throw err;
  }
  return statSync(filePath);
}
