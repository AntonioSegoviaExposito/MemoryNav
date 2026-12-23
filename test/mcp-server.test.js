import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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

      // Every tool that can replace or remove content says so
      for (const t of tools.filter(t => !t.annotations.readOnlyHint)) {
        assert.equal(t.annotations.destructiveHint, true, t.name);
      }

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
        assert.equal(props.created, undefined);
        assert.equal(props.updated, undefined);
      }

      // Read returns full note including automatic timestamps
      const readRes = await client.callTool({
        name: 'memory_read',
        arguments: { path: 'api/orders', from: 1, lines: 5 },
      });
      assert.ok(!readRes.isError);
      assert.match(readRes.content[0].text, /Created: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\nUpdated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
      assert.match(readRes.content[0].text, /\[Lines 1-1 of 1\]/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server returns helpful ERR when root directory is unconfigured', async () => {
  await withMcpClient('', async client => {
    const res = await client.callTool({ name: 'memory_browse', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /^ERR Memory root directory is not configured/);
  });
});
