import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MemoryStore } from '../src/store.js';

const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const path = 'shared/log';
const seed = { path, title: 'Log', subtitle: 'Concurrent changes', tags: ['test'], content: 'Start' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memory-nav-concurrent-'));
  const store = new MemoryStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  store.write(seed);
  return { root, store };
}

test('independent MCP processes preserve every acknowledged append and link change', async t => {
  const { root, store } = fixture(t);
  const clients = Array.from({ length: 8 }, (_, i) => new Client({ name: 'editor-' + i, version: '1' }));
  async function call(i, action, args) {
    const res = await clients[i].callTool({ name: 'memory_' + action, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.content[0].text;
  }
  try {
    await Promise.all(clients.map(client => client.connect(
      new StdioClientTransport({ command: process.execPath, args: [server, root] }),
    )));
    // Race first-use migration against a body edit. Every lookup must see the reference.
    const file = join(root, path + '.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace('---\n', '---\nsource: ADR-42 · PR-8\n'));
    await Promise.all(clients.map(async (_, i) => {
      if (i === 0) return call(i, 'patch', { path, append: 'During upgrade' });
      const hits = await call(i, 'search', { path: 'shared', query: 'ADR-42', mode: 'exact' });
      assert.match(hits, /Source: ADR-42/);
    }));
    assert.match(readFileSync(file, 'utf8'), /source: \["ADR-42", "PR-8"\]/);
    const expected = [seed.content, 'During upgrade'];
    // Reproduce the two-client loss, then put eight writers on the same file.
    for (const [count, rounds] of [[2, 30], [8, 5]]) {
      for (let round = 0; round < rounds; round++) {
        await Promise.all(clients.slice(0, count).map(async (_, i) => {
          const append = [count, round, i].join('-');
          expected.push(append);
          assert.match(await call(i, 'patch', { path, append }), /^PATCHED /);
        }));
      }
    }
    const raw = readFileSync(join(root, path + '.md'), 'utf8');
    assert.deepEqual(raw.split('\n---\n')[1].trim().split('\n\n').sort(), expected.sort());

    // The same backlink note is edited by a move, a deletion and a patch.
    store.write({ ...seed, path: 'shared/one', title: 'One', content: 'First' });
    store.write({ ...seed, path: 'shared/two', title: 'Two', content: 'Second' });
    store.patch({ path, related: ['shared/one', 'shared/two'] });
    await Promise.all([
      call(0, 'move', { from: 'shared/one', to: 'shared/moved' }),
      call(1, 'delete', { path: 'shared/two' }),
      call(2, 'patch', { path, append: 'Last marker' }),
      call(3, 'search', { path: 'shared', query: 'Log' }),
    ]);
    const result = await call(4, 'read', { path });
    assert.match(result, /Last marker/);
    assert.match(result, /-> shared\/moved/);
    assert.doesNotMatch(result, /shared\/(one|two)|\(missing\)/);
    assert.match(await call(5, 'search', { path: 'shared', query: 'Last marker' }), /shared\/log/);
  } finally {
    await Promise.all(clients.map(c => c.close()));
  }
});

test('concurrent linking and retirement cannot both succeed over MCP', async t => {
  const { root, store } = fixture(t);
  const from = 'shared/guide';
  store.write({ ...seed, path: from, title: 'Guide', content: 'A reader.' });
  const clients = ['link', 'retire'].map(name => new Client({ name, version: '1' }));
  t.after(() => Promise.all(clients.map(client => client.close())));
  await Promise.all(clients.map(client => client.connect(
    new StdioClientTransport({ command: process.execPath, args: [server, root] }),
  )));
  const [link, retire] = await Promise.all([
    clients[0].callTool({ name: 'memory_patch', arguments: { path: from, related: [path] } }),
    clients[1].callTool({ name: 'memory_patch', arguments: { path, status: 'superseded' } }),
  ]);
  const [failed, saved] = link.isError ? [link, retire] : [retire, link];
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, link.isError ? /^ERR TARGET_SUPERSEDED/ : /^ERR ACTIVE_BACKLINKS/);
  assert.match(saved.content[0].text, /^PATCHED/);
  const target = store.read({ path, allLinks: true });
  assert.equal(target.includes('Status: superseded'), Boolean(link.isError));
  assert.equal(target.includes('<- ' + from), Boolean(retire.isError));
});

test('busy timeout is retryable, and the lock is released when a writer dies', async t => {
  const { root, store } = fixture(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.send('ready');
    setInterval(() => {}, 1000);
  `, store.index.dbPath], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    await once(child, 'message', { signal: AbortSignal.timeout(5000) });
    const db = store.index.open();
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 10000);
    db.exec('PRAGMA busy_timeout = 30');
    assert.match(store.read({ path }), /Start/);
    assert.throws(() => store.patch({ path, append: 'Blocked' }), /WRITE_BUSY/);
    assert.doesNotMatch(readFileSync(join(root, path + '.md'), 'utf8'), /Blocked/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  assert.match(store.patch({ path, append: 'Recovered' }), /^PATCHED/);
  assert.match(store.read({ path }), /Recovered/);
});
