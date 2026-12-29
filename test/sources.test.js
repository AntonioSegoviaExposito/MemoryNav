import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseNote } from '../src/note.js';
import { MemoryStore } from '../src/store.js';

const path = 'shared/limits';
const rule = { path, title: 'Limits', subtitle: 'Account limits', tags: ['limits'], content: 'Applies to wallets.' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-nav-sources-'));
  const store = new MemoryStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  store.write({ ...rule, path: 'shared/card', title: 'Setup', content: 'Prepare directory.' });
  const file = join(root, path + '.md');
  return { store, file, raw: () => readFileSync(file, 'utf8') };
}

test('accepted requires a source on create and patch, even with force, and history retains evidence', t => {
  const { store, raw } = fixture(t);
  const accept = { path, status: 'accepted', force: true };
  assert.throws(() => store.write({ ...rule, ...accept }), /SOURCE_REQUIRED/);
  store.write({ ...rule, status: 'draft' });
  assert.doesNotMatch(store.read({ path }), /Source:/);
  const original = raw();
  for (const source of ['PR-9', [22], [' '], ['a\nb'], ['s'.repeat(81)], ['a', 'b', 'c', 'd', 'e', 'f']]) {
    assert.throws(() => store.patch({ path, source, force: true }), /"source"|SOURCE_LIMIT/);
  }
  assert.throws(() => store.patch(accept), /SOURCE_REQUIRED/);
  assert.equal(raw(), original);
  const source = ['PR-9', 'ADR-4', 'Report, "a" [b]', "L'équipe", 'é'.repeat(80)];
  store.patch({ ...accept, source: [' PR-9 ', ...source] });
  assert.deepEqual(parseNote(raw()).source, source);
  assert.throws(() => store.patch({ path, source: [] }), /SOURCE_REQUIRED/);
  assert.throws(() => store.patch({ path, status: 'superseded', source: [] }), /Keep the existing/);
  store.patch({ path, status: 'superseded' });
  assert.deepEqual(parseNote(raw()).source, source);
  store.patch({ path, status: 'draft', source: [] });
  assert.deepEqual(parseNote(raw()).source, []);
});

test('source search is scoped, per reference, selective and refreshed on edits and moves', t => {
  const { store } = fixture(t);
  store.write({ ...rule, source: ['PR-1063', 'PR-800', 'ADR-17'] });
  const query = (query, mode, scope) => store.search({ path: 'shared', query, mode, scope });
  for (const mode of ['fts', 'exact', 'regex']) {
    for (const scope of ['meta', 'all']) {
      const result = query(mode === 'regex' ? '^pr-106[3]$' : 'pr-1063', mode, scope);
      assert.match(result, /shared\/limits .*\(in: source\)\n  Source: PR-1063/);
      assert.doesNotMatch(result, /ADR-17|PR-800/);
    }
    assert.doesNotMatch(query('Limits', mode), /Source:|PR-1063/);
  }
  assert.match(query('PR-1063 PR-800', 'exact'), /0 hits/);
  assert.doesNotMatch(store.browse({ path: 'shared' }), /Source:|PR-1063/);
  assert.match(store.read({ path }), /Source: PR-1063 · PR-800 · ADR-17/);
  store.patch({ path, source: ['BUG-1'] });
  store.move({ from: path, to: 'shared/rule' });
  assert.match(query('PR-1063', 'exact'), /0 hits/);
  assert.match(query('BUG-1', 'exact'), /shared\/rule/);
});

test('next query upgrades legacy fields once under lock, preserving bytes outside known metadata', t => {
  const { store, file, raw } = fixture(t);
  const body = '  Heading  \r\n\r\n---\r\n  Trailing spaces  ';
  const original = ['\uFEFF---', 'title: Limits', 'subtitle: Account limits', 'tags: Test, Test, Págos',
    '# custom', 'owner:', '  team: accounts', 'related:', '  - shared/card.md # linked', '  - shared/card',
    'status: Accepted # decision', 'source: "ADR-7, GH-5 · PR-123 + docs/{x,y}.md · PR-123"',
    'created: 2021-01-02', 'updated: 2022-02-01', '---', body].join('\r\n');
  writeFileSync(file, original, { mode: 0o600 });
  store.index.db.exec('PRAGMA user_version = 3');
  store.close();
  assert.match(store.search({ path: 'shared', query: 'PR-123', mode: 'exact' }), /Source: PR-123/);
  const upgraded = raw();
  assert.ok(upgraded.startsWith('\uFEFF---\r\n'));
  assert.ok(upgraded.endsWith('---\r\n' + body));
  assert.ok(upgraded.includes('# custom\r\nowner:\r\n  team: accounts'));
  assert.match(upgraded, /source: \["ADR-7", "GH-5", "PR-123", "docs\/\{x,y\}.md"\]/);
  assert.match(upgraded, /tags: \[test, pagos\]/);
  assert.match(upgraded, /related: \[shared\/card\]/);
  assert.match(upgraded, /status: accepted # decision/);
  assert.match(upgraded, /# linked/);
  assert.match(upgraded, /updated: 2022-02-01T00:00:00Z/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const inode = statSync(file).ino;
  store.close();
  rmSync(store.index.dbPath);
  assert.match(store.read({ path }), /Source: ADR-7 · GH-5 · PR-123 · docs\/\{x,y\}.md/);
  assert.equal(statSync(file).ino, inode);
  assert.equal(raw(), upgraded);
});

test('legacy evidence stays visible and repairable without fabrication or truncation', t => {
  const { store, file, raw } = fixture(t);
  const legacy = source => ['---', 'title: Limits', 'subtitle: Scope', 'tags: [app]', 'status: accepted',
    'created: 2022-01-01', 'updated: ' + new Date(Date.now() - 1000).toISOString(), source, '---', 'Body'].join('\n');
  writeFileSync(file, legacy(''));
  assert.match(store.read({ path }), /Status: accepted[^]*SOURCE_REQUIRED/);
  assert.match(store.search({ path: 'shared', tags: ['needs-verify'] }), /shared\/limits/);
  assert.throws(() => store.patch({ path, verified: true }), /SOURCE_REQUIRED/);
  store.patch({ path, source: ['ADR-101'] });
  assert.doesNotMatch(store.read({ path }), /SOURCE_REQUIRED|NEEDS VERIFICATION/);
  const ref = 'docs/' + 'a'.repeat(100) + '.md';
  writeFileSync(file, legacy('source:\n  - ' + ref + '\n  - "doc, extra"'));
  assert.match(store.read({ path }), /SOURCE_LIMIT/);
  assert.deepEqual(parseNote(raw()).source, [ref, 'doc, extra']);
  store.patch({ path, source: ['DOC-7'] });
  assert.doesNotMatch(store.read({ path }), /SOURCE_LIMIT/);
});

test('a read-only legacy note stays searchable, invalid metadata is never overwritten', t => {
  const { store, file, raw } = fixture(t);
  const original = '---\ntitle: Limits\nsubtitle: Account\ntags: app\nsource: ADR-321\n---\nBody';
  writeFileSync(file, original);
  chmodSync(file, 0o400);
  assert.match(store.read({ path }), /normalized in memory only/);
  assert.match(store.search({ path: 'shared', query: 'ADR-321', mode: 'exact' }), /Source: ADR-321/);
  assert.equal(raw(), original);
  chmodSync(file, 0o600);
  const invalid = original.replace('tags: app', 'tags: app\ntags: other');
  writeFileSync(file, invalid);
  assert.match(store.browse({ path: 'shared' }), /unindexed/);
  assert.equal(raw(), invalid);
});
