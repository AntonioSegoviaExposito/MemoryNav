import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMemoryServer } from '../src/server.js';

async function withMcpClient(rootDir, fn) {
  const { server, close } = createMemoryServer(rootDir);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    close();
  }
}

test('MCP server exposes all 7 tools and executes full workflow over protocol', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-mcp-'));
  try {
    await withMcpClient(dir, async client => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map(t => t.name).sort(),
        [
          'memory_browse',
          'memory_delete',
          'memory_move',
          'memory_patch',
          'memory_read',
          'memory_search',
          'memory_write',
        ],
      );

      // Creation is purely additive. Changes to existing notes are explicit.
      for (const t of tools.filter(t => !t.annotations.readOnlyHint)) {
        assert.equal(t.annotations.destructiveHint, ['memory_patch', 'memory_move', 'memory_delete'].includes(t.name), t.name);
        assert.equal(t.inputSchema.properties.overwrite, undefined);
      }
      const patch = tools.find(t => t.name === 'memory_patch').inputSchema;
      assert.equal(patch.properties.content.type, 'string');
      assert.ok(!patch.required.includes('content'));

      const card = await client.callTool({
        name: 'memory_write',
        arguments: { path: 'api', title: 'API', subtitle: 'Public API', tags: ['project'], content: 'Scope.', newProject: true },
      });
      assert.match(card.content[0].text, /CREATED api/);

      // Guardrail rejection returns isError: true with ERR prefix
      const badWrite = await client.callTool({
        name: 'memory_write',
        arguments: {
          path: 'api/orders',
          title: 'Orders API',
          subtitle: 'Contract for orders',
          tags: ['api'],
          content: '```js\nfunction cancelOrder() {}\n```',
        },
      });
      assert.equal(badWrite.isError, true);
      assert.match(badWrite.content[0].text, /^ERR Code is not allowed/);

      // Clean write succeeds
      const okWrite = await client.callTool({
        name: 'memory_write',
        arguments: {
          path: 'api/orders',
          title: 'Orders cancellation contract',
          subtitle: 'Idempotency and state rules for order cancellation',
          tags: ['API', 'Orders Cancellation'],
          content: 'Cancellation is idempotent once order status reaches `CANCELLED`.',
        },
      });
      assert.ok(!okWrite.isError);
      assert.match(okWrite.content[0].text, /CREATED api\/orders/);

      // Search finds it by metadata
      const found = await client.callTool({
        name: 'memory_search',
        arguments: { query: 'cancellation', path: 'api' },
      });
      assert.ok(!found.isError);
      assert.match(found.content[0].text, /api\/orders  ·  Orders cancellation contract/);

      // The schema itself asks for the project and says how to find it
      assert.ok(tools.find(t => t.name === 'memory_search').inputSchema.required.includes('path'));
      const unscoped = await client.callTool({ name: 'memory_search', arguments: { query: 'cancellation' } });
      assert.equal(unscoped.isError, true);
      assert.match(unscoped.content[0].text, /`path` is required: call memory_browse/);

      // Timestamps are automatic and not exposed as inputs on write/patch
      for (const name of ['memory_write', 'memory_patch']) {
        const props = tools.find(t => t.name === name).inputSchema.properties;
        assert.equal(props.source.type, 'array');
        assert.equal(props.source.items.type, 'string');
        assert.equal(props.created, undefined);
        assert.equal(props.updated, undefined);
      }

      // Read returns full note including automatic timestamps
      const readRes = await client.callTool({
        name: 'memory_read',
        arguments: { path: 'api/orders', from: 1, lines: 5 },
      });
      assert.ok(!readRes.isError);
      assert.match(readRes.content[0].text, /Created: just now\nUpdated: just now/);
      assert.match(readRes.content[0].text, /\[Lines 1-1 of 1\]/);

      const replaced = await client.callTool({
        name: 'memory_patch', arguments: { path: 'api/orders', content: 'Revised cancellation policy.' },
      });
      assert.match(replaced.content[0].text, /^PATCHED api\/orders/);
      const revised = await client.callTool({ name: 'memory_read', arguments: { path: 'api/orders' } });
      assert.match(revised.content[0].text, /Orders cancellation contract/);
      assert.match(revised.content[0].text, /Revised cancellation policy/);
      assert.doesNotMatch(revised.content[0].text, /CANCELLED/);

      const file = join(dir, 'api/orders.md');
      const raw = readFileSync(file, 'utf8');
      writeFileSync(file, raw.replace(/^(created|updated): .+$/gm, '$1: 2000-01-01T00:00:00Z') + '\n');
      const due = () => client.callTool({ name: 'memory_search', arguments: { path: 'api', tags: ['needs-verify'] } });
      assert.match((await due()).content[0].text, /api\/orders .*needs-verify/);
      for (const verified of [false, 'true']) {
        const bad = await client.callTool({ name: 'memory_patch', arguments: { path: 'api/orders', verified } });
        assert.equal(bad.isError, true);
      }
      const confirm = await client.callTool({ name: 'memory_patch', arguments: { path: 'api/orders', verified: true } });
      assert.match(confirm.content[0].text, /^PATCHED api\/orders/);
      assert.match((await due()).content[0].text, /0 hits/);
      assert.doesNotMatch(readFileSync(file, 'utf8'), /^(verified|needs-verify):/m);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP accepts reference arrays and requires evidence before promoting a draft', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await withMcpClient(dir, async client => {
    const path = 'shared/terms';
    const call = async (name, args) => client.callTool({ name: 'memory_' + name, arguments: { path, ...args } });
    const note = { title: 'Terms', subtitle: 'Due date', content: 'Pay immediately.', tags: ['payments'] };
    assert.equal((await call('write', { ...note, source: 'ADR-2' })).isError, true);
    assert.match((await call('write', { ...note, status: 'draft' })).content[0].text, /CREATED/);
    const invalid = await call('patch', { status: 'accepted', force: true });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /SOURCE_REQUIRED/);
    const ok = await call('patch', { status: 'accepted', source: ['ADR-2', ' ADR-2 ', 'GH-7'] });
    assert.match(ok.content[0].text, /PATCHED/);
    assert.match((await call('read')).content[0].text, /Source: ADR-2 · GH-7\n/);
    assert.match((await call('search', { mode: 'exact', query: 'GH-7' })).content[0].text, /Source: GH-7/);
  });
});

test('MCP server returns helpful ERR when root directory is unconfigured', async () => {
  await withMcpClient('', async client => {
    const res = await client.callTool({ name: 'memory_browse', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /^ERR Memory root directory is not configured/);
  });
});
