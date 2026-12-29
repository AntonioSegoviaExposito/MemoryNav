import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseNote } from '../src/note.js';
import { MemoryStore } from '../src/store.js';
import { relativeTime, reviewDueMs } from '../src/time.js';

const path = 'app/limits';
const rule = {
  path, title: 'Transfer limits', subtitle: 'Maximum amount', status: 'accepted', source: ['ADR-10'],
  tags: ['payments', 'bank', 'region', 'limits', 'transfers', 'usd'], content: 'Payment conditions.',
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-nav-review-'));
  const store = new MemoryStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  let clock = Date.parse('2023-08-31T12:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  store.write({ path: 'app', title: 'App', subtitle: 'Product', tags: ['project'], content: 'Card.', newProject: true });
  return { root, store, at: date => { clock = Date.parse(date); } };
}

test('relative ages use completed units in UTC and clamp calendar anniversaries', () => {
  const start = '2024-02-29T12:00:00Z';
  for (const [now, expected] of [
    ['2024-02-29T12:00:59Z', 'just now'],
    ['2024-02-29T12:01:00Z', '1 minute ago'],
    ['2024-02-29T14:30:00Z', '2 hours ago'],
    ['2024-03-01T12:00:00Z', '1 day ago'],
    ['2024-03-16T12:00:00Z', '2 weeks ago'],
    ['2024-03-29T12:00:00Z', '1 month ago'],
    ['2025-02-28T11:59:59Z', '11 months ago'],
    ['2025-02-28T12:00:00Z', '1 year ago'],
    ['2026-03-01T12:00:00Z', '2 years ago'],
  ]) assert.equal(relativeTime(start, Date.parse(now)), expected);
  assert.equal(relativeTime(''), 'unknown');
  assert.equal(reviewDueMs({ updated: '2024-08-31T14:30:00Z' }), Date.parse('2025-02-28T14:30:00Z'));
});

test('review is dynamic and filterable in all modes, with no write on read', t => {
  const { store, root, at } = fixture(t);
  store.write(rule);
  store.write({ ...rule, path: 'app/limits/child', title: 'Child', content: 'Details.', related: [path] });
  store.write({ ...rule, path: 'shared/one', title: 'Global', content: 'Shared.' });
  const file = join(root, path + '.md');
  const original = readFileSync(file, 'utf8');
  const filter = { path: 'app', tags: ['needs-verify', 'bank'] };
  at('2024-02-29T12:00:00Z');
  assert.match(store.search(filter), /0 hits/);
  assert.doesNotMatch(store.read({ path }), /needs-verify/);
  at('2024-02-29T12:00:00.001Z');
  const page = store.search({ ...filter, limit: 1 });
  assert.match(page, /1 of 2 hits/);
  assert.match(page, /SHARED[^]*shared\/one .*needs-verify/);
  for (const mode of ['fts', 'exact', 'regex']) {
    const hit = store.search({ ...filter, mode, query: 'Maximum' });
    assert.match(hit, /app\/limits .*needs-verify.*Updated 6 months ago/);
  }
  assert.match(store.browse({ ...filter, depth: 2 }), /NOTE  app\/limits .*needs-verify/);
  assert.match(store.browse({ path, tags: ['needs-verify'] }), /needs-verify \(2\)/);
  const read = store.read({ path });
  assert.match(read, /Created: 6 months ago\nUpdated: 6 months ago\nNEEDS VERIFICATION/);
  assert.match(read, /Backlinks:\n  <- .*needs-verify/);
  const child = store.read({ path: 'app/limits/child' });
  assert.match(child, /Domain rule: app\/limits .*needs-verify/);
  assert.match(child, /Related:\n  -> .*needs-verify/);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('only verified: true clears a pending reminder, including after body replacements and index rebuilds', t => {
  const { root, store, at } = fixture(t);
  store.write(rule);
  const file = join(root, path + '.md');
  const raw = () => readFileSync(file, 'utf8');
  at('2024-05-01T00:00:00Z');
  for (const field of ['tags', 'addTags', 'removeTags']) {
    assert.throws(() => store.patch({ path, [field]: ['Needs Verify'], force: true }), /automatic/);
  }
  assert.throws(() => store.write({ ...rule, path: 'app/another', tags: ['needs-verify'] }), /automatic/);
  assert.throws(() => store.patch({ path, verified: false }), /No changes/);
  store.patch({ path, append: 'More text.' });
  assert.match(store.read({ path }), /NEEDS VERIFICATION/);
  assert.match(raw(), /^needs-verify: true$/m);
  store.patch({ path, content: rule.content });
  assert.equal(parseNote(raw()).tags.length, 6);
  store.close();
  rmSync(store.index.dbPath);
  assert.match(store.search({ path, tags: ['needs-verify'] }), /app\/limits .*needs-verify/);
  const before = parseNote(raw());
  at('2024-05-02T00:00:00Z');
  store.patch({ path, verified: true });
  assert.doesNotMatch(raw(), /^(verified|needs-verify):/m);
  assert.deepEqual(parseNote(raw()), { ...before, pendingReview: false, updated: '2024-05-02T00:00:00Z' });
  assert.doesNotMatch(store.read({ path }), /NEEDS VERIFICATION/);
  assert.match(store.search({ path, tags: ['needs-verify'] }), /0 hits/);
  at('2024-11-02T00:00:01Z');
  assert.match(store.read({ path }), /NEEDS VERIFICATION/);
  store.patch({ path, verified: true, append: 'Confirmed.' });
  assert.match(store.read({ path }), /Confirmed\./);
  assert.doesNotMatch(raw(), /^(verified|needs-verify):/m);
});

test('recover and persist legacy dates once on the first query', t => {
  const { root, store, at } = fixture(t);
  at('2025-03-01T12:00:00Z');
  mkdirSync(join(root, 'app'));
  const file = join(root, path + '.md');
  const scenarios = [
    ['created: 2024-02-31T12:00:00Z\nupdated: yesterday', '2025-03-01T12:00:00Z', true],
    ['updated: 2020-04-01T10:00:00Z', '2020-04-01T10:00:00Z', true],
    ['created: 2024-02-29T13:00:00+01:00', '2024-02-29T12:00:00Z', false],
    ['date: "2019-06-12"\ncreated: invalid', '2019-06-12T00:00:00Z', false],
    ['created: 2124-02-29T14:00:00Z\nupdated: 2020-04-01', '2020-04-01T00:00:00Z', true],
    ['created: 2023-01-01\nupdated: 2022-12-01', '2023-01-01T00:00:00Z', false],
  ];
  for (const [header, created, estimated] of scenarios) {
    const original = ['---', 'title: Amount', 'subtitle: Limits', 'tags: [test]', 'owner: Sam',
      header, '---', 'Keep this body.'].join('\n');
    writeFileSync(file, original);
    const read = store.read({ path });
    assert.match(read, /NEEDS VERIFICATION/);
    assert.doesNotMatch(read, /Invalid Date|NaN|yesterday|2124/);
    const upgraded = readFileSync(file, 'utf8');
    assert.equal(parseNote(upgraded).created, created);
    assert.ok(reviewDueMs(parseNote(upgraded)) < Date.now());
    store.read({ path });
    assert.equal(readFileSync(file, 'utf8'), upgraded);
    store.patch({ path, addTags: ['edited'] });
    const note = parseNote(readFileSync(file, 'utf8'));
    assert.equal(note.created, created);
    assert.equal(note.createdEstimated, estimated);
    assert.equal(note.updated, '2025-03-01T12:00:00Z');
    assert.equal(note.body, 'Keep this body.');
    assert.match(note.extra, /owner: Sam/);
    if (header.startsWith('date:')) assert.match(note.extra, /date: "2019-06-12"/);
  }
});

test('the last update starts the clock, and link maintenance preserves it', t => {
  const { root, store, at } = fixture(t);
  store.write(rule);
  at('2024-01-01T12:00:00Z');
  store.patch({ path, related: ['app'] });
  at('2024-04-01T12:00:00Z');
  store.move({ from: 'app', to: 'renamed' });
  const moved = 'renamed/limits';
  const note = parseNote(readFileSync(join(root, moved + '.md'), 'utf8'));
  assert.equal(note.updated, '2024-01-01T12:00:00Z');
  assert.match(store.read({ path: moved }), /Created: 7 months ago\nUpdated: 3 months ago/);
  assert.match(store.search({ path: moved, tags: ['needs-verify'] }), /0 hits/);
  at('2024-07-01T12:00:01Z');
  assert.match(store.search({ path: moved, tags: ['needs-verify'] }), /1 hit/);
});
