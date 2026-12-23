#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { LIMITS } from './guardrails.js';
import { MemoryStore } from './store.js';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
);

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const WRITE_SAFE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export function createMemoryServer(configuredRoot) {
  let store = null;

  function getStore() {
    if (!store) {
      store = new MemoryStore(configuredRoot);
    }
    return store;
  }

  const server = new McpServer(
    { name: 'memory-nav', version },
    {
      instructions: [
        'Agent-managed knowledge tree of concise Markdown notes indexed with SQLite FTS5 and a relation graph.',
        'Find before reading: call memory_search (searches title, subtitle, tags and path first, auto-falling back to note bodies on 0 hits) or memory_browse to inspect folders and existing tags. Every hit prints `path · title — subtitle [tags]` so you can triage at a glance and call memory_read only on relevant notes.',
        'For global deep searches across note bodies, pass scope="all", mode="exact" (literal symbols, endpoints, ticket IDs) or mode="regex" (edge-case patterns).',
        `Write atomic, high-signal notes without source code: title <= ${LIMITS.MAX_TITLE_CHARS} chars, subtitle <= ${LIMITS.MAX_SUBTITLE_CHARS} chars, 1-${LIMITS.MAX_TAGS} kebab-case tags, 0-${LIMITS.MAX_RELATED} related note paths, body <= ${LIMITS.MAX_BODY_CHARS} chars. Oversized notes or notes containing source code are rejected unless force=true.`,
      ].join(' '),
    },
  );

  function register(name, annotations, config, run) {
    server.registerTool(name, { ...config, annotations }, async args => {
      try {
        return { content: [{ type: 'text', text: await run(getStore(), args) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `ERR ${err.message}` }], isError: true };
      }
    });
  }

  register(
    'memory_browse',
    READ_ONLY,
    {
      title: 'Browse memory tree and tags',
      description: [
        'List folders (with note counts), notes (`path · title — subtitle [tags]`), and top existing tags with counts.',
        'Generated automatically from note metadata — never create manual index notes. Check TAGS in the footer to reuse existing tag names when filtering or writing.',
      ].join(' '),
      inputSchema: {
        path: z.string().optional().describe('Subtree folder path relative to root, e.g. "ucp/pago". Omit for root.'),
        depth: z.number().int().min(1).max(5).optional().describe('Folder levels to expand (default 1, max 5).'),
        tags: z.array(z.string()).optional().describe('Keep only notes having all these tags (normalized to lowercase kebab-case).'),
      },
    },
    (s, args) => s.browse(args),
  );

  register(
    'memory_search',
    READ_ONLY,
    {
      title: 'Search notes by metadata, content, exact text or regex',
      description: [
        'Primary discovery tool. Every result shows `path · title — subtitle [tags]` so you can decide what to read.',
        '- `mode: "fts"` (default): accent-insensitive FTS5 BM25 prefix search. Defaults to `scope: "meta"` (`title`, `subtitle`, `tags`, `path`) for clean triage; if 0 metadata hits are found, automatically expands to note bodies.',
        '- `mode: "exact"`: global literal substring match (ideal for class/method names, endpoints, error codes, IDs). Defaults to `scope: "all"`.',
        '- `mode: "regex"`: global regular-expression search for edge-case patterns. Defaults to `scope: "all"`.',
        'Pass `tags` without `query` to list every note carrying those tags.',
      ].join('\n'),
      inputSchema: {
        query: z.string().optional().describe('Search terms, literal string (`mode: "exact"`), or regular expression (`mode: "regex"`). Optional if `tags` is set.'),
        mode: z.enum(['fts', 'exact', 'regex']).optional().describe('Search engine: "fts" (default, BM25), "exact" (literal substring), or "regex" (regular expression).'),
        scope: z.enum(['meta', 'all']).optional().describe('"meta" searches title, subtitle, tags and path; "all" also searches note bodies and returns line snippets.'),
        path: z.string().optional().describe('Restrict search to a folder subtree, e.g. "ucp/flujo".'),
        tags: z.array(z.string()).optional().describe('Require all of these tags on matching notes.'),
        caseSensitive: z.boolean().optional().describe('Case-sensitive matching for "exact" and "regex" modes (default false).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum results to return (default 15, max 50).'),
      },
    },
    (s, args) => s.search(args),
  );

  register(
    'memory_read',
    READ_ONLY,
    {
      title: 'Read a memory note and its relation graph',
      description: 'Read a note by path, including its metadata (`title`, `subtitle`, `tags`), outgoing `related` links, incoming `Backlinks` from other notes, and full Markdown body (or a 1-based line slice via `from`/`lines`).',
      inputSchema: {
        path: z.string().describe('Note path relative to root (with or without `.md`), e.g. "ucp/pago/token".'),
        from: z.number().int().min(1).optional().describe('Optional 1-based starting line of the body.'),
        lines: z.number().int().min(1).max(500).optional().describe('Optional number of body lines to read starting at `from`.'),
      },
    },
    (s, args) => s.read(args),
  );

  register(
    'memory_write',
    WRITE_SAFE,
    {
      title: 'Create or overwrite a memory note',
      description: [
        'Create or overwrite a note with strict metadata and quality guardrails.',
        `Limits enforced by default (note is NOT saved on violation): body <= ${LIMITS.MAX_BODY_CHARS} chars, no source code (prose, contracts and ASCII/mermaid diagrams only), title <= ${LIMITS.MAX_TITLE_CHARS} chars, subtitle <= ${LIMITS.MAX_SUBTITLE_CHARS} chars, 1-${LIMITS.MAX_TAGS} tags, 0-${LIMITS.MAX_RELATED} related paths.`,
        'If rejected for size or code, summarize the essential facts in prose and retry; pass `force: true` only when strictly necessary. Creating a new note also reports similar existing notes so you can avoid duplicates.',
      ].join(' '),
      inputSchema: {
        path: z.string().describe('Target note path relative to root (without `.md`), e.g. "ucp/pago/token".'),
        title: z.string().describe(`Short descriptive title (max ${LIMITS.MAX_TITLE_CHARS} chars).`),
        subtitle: z.string().describe(`One-line summary of what rule, contract or decision the note covers (max ${LIMITS.MAX_SUBTITLE_CHARS} chars).`),
        tags: z.array(z.string()).min(1).describe(`1 to ${LIMITS.MAX_TAGS} tags; normalized automatically to lowercase kebab-case without accents.`),
        related: z.array(z.string()).optional().describe(`Optional paths of up to ${LIMITS.MAX_RELATED} directly related existing notes.`),
        content: z.string().describe(`Concise Markdown body (max ${LIMITS.MAX_BODY_CHARS} chars, no source code).`),
        force: z.boolean().optional().describe('Bypass length, count and source-code guardrails when you are certain (default false).'),
      },
    },
    (s, args) => s.write(args),
  );

  register(
    'memory_patch',
    WRITE_SAFE,
    {
      title: 'Update metadata or body of an existing note',
      description: 'Surgically update a note without rewriting all of it: edit `title`, `subtitle`, `tags` (replace all or `addTags`/`removeTags`), `related`, replace a unique `oldText` with `newText`, or `append` a section. Enforces the same size, metadata and no-code guardrails as `memory_write` unless `force: true`.',
      inputSchema: {
        path: z.string().describe('Existing note path relative to root.'),
        title: z.string().optional().describe('New title.'),
        subtitle: z.string().optional().describe('New subtitle.'),
        tags: z.array(z.string()).optional().describe('Replace the entire tag list.'),
        addTags: z.array(z.string()).optional().describe('Add tags to the existing list (cannot combine with `tags`).'),
        removeTags: z.array(z.string()).optional().describe('Remove tags from the existing list (cannot combine with `tags`).'),
        related: z.array(z.string()).optional().describe('Replace the `related` note paths list.'),
        oldText: z.string().optional().describe('Exact unique substring in the note body to replace (requires `newText`).'),
        newText: z.string().optional().describe('Replacement text for `oldText` (pass "" to delete `oldText`).'),
        append: z.string().optional().describe('Markdown block to append at the end of the body (cannot combine with `oldText`).'),
        force: z.boolean().optional().describe('Bypass length, count and source-code guardrails when you are certain (default false).'),
      },
    },
    (s, args) => s.patch(args),
  );

  register(
    'memory_move',
    WRITE_SAFE,
    {
      title: 'Move or rename a note or folder',
      description: 'Move or rename a single note or an entire folder subtree, updating the FTS5 index, rewriting `related` links across all notes so no references break, and pruning empty directories.',
      inputSchema: {
        from: z.string().describe('Source note or folder path relative to root.'),
        to: z.string().describe('Destination note or folder path relative to root.'),
        kind: z.enum(['auto', 'note', 'folder']).optional().describe('Disambiguate when both `<from>.md` and `<from>/` exist (default "auto").'),
        overwrite: z.boolean().optional().describe('Allow replacing an existing destination note when moving a single note (default false).'),
      },
    },
    (s, args) => s.move(args),
  );

  register(
    'memory_delete',
    DESTRUCTIVE,
    {
      title: 'Delete a memory note',
      description: 'Permanently delete a note without confirmation, remove it from the FTS5 index, clean incoming `related` references in other notes, and prune empty parent folders.',
      inputSchema: {
        path: z.string().describe('Note path relative to root to delete.'),
      },
    },
    (s, args) => s.remove(args),
  );

  return {
    server,
    close: () => store?.close(),
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const cliArg = process.argv.slice(2).find(a => !a.startsWith('-'));
  const rootDir = (cliArg ?? process.env.MEMORY_DIR ?? '').trim();
  const { server, close } = createMemoryServer(rootDir);
  process.on('SIGINT', () => { close(); process.exit(0); });
  process.on('SIGTERM', () => { close(); process.exit(0); });
  await server.connect(new StdioServerTransport());
}
