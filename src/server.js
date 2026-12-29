#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { LIMITS } from './guardrails.js';
import { STATUSES } from './note.js';
import { MemoryStore } from './store.js';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
);

// Even a lookup can persist an idempotent upgrade of legacy frontmatter.
const LOOKUP = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CREATE_ONLY = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const SUBTITLE = `The rule itself and where it applies, not the topic: "UCP only accepts Google Pay in the United States", not "Overview of payment methods" (max ${LIMITS.MAX_SUBTITLE_CHARS} chars). Searches and links show it, so readers often need nothing else.`;
const STATUS = z.enum(STATUSES).optional().describe('"accepted": decision made by the team, requiring at least one reference in `source`. "draft": observation or deduction not validated yet, including anything you inferred from code. "superseded": replaced, kept as history and ranked last. Redirect or remove all active backlinks first (ACTIVE_BACKLINKS).');
const RELATED = z.array(z.string()).optional().describe(`Up to ${LIMITS.MAX_RELATED} existing notes in the same project or "shared". A superseded target is rejected (TARGET_SUPERSEDED), even with force. On patch, replaces the entire list.`);
const SOURCE = z.array(z.string().trim().min(1)).optional().describe(
  `Up to ${LIMITS.MAX_SOURCES} unique references, each at most ${LIMITS.MAX_SOURCE_CHARS} characters, e.g. ["ADR-042", "PR-1063"]. Required for accepted decisions. Optional for drafts. A patch replaces the list. Omit to keep existing references when retiring a note.`,
);
const OFFSET = z.number().int().min(0).optional().describe('Results to skip. Use the `next offset` of the previous response to continue.');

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
        'Agent-managed knowledge tree of concise Markdown notes indexed with SQLite FTS5 and a relation graph. Index sync automatically upgrades older Markdown headers. Cite sources as short references, e.g. ["ADR-042"].',
        'The first folder of every path is the project, and rules of one project never apply to another. First find yours: memory_browse without `path` lists each project with its repositories. If it has no note about something, say so instead of borrowing the answer from another project. "shared/" holds rules for every project; the project wins when they disagree.',
        'Find before reading: call memory_search (all fields, metadata ranked first) or memory_browse to inspect folders and existing tags. Every hit prints `path · title — subtitle [tags]` so you can triage at a glance and call memory_read only on relevant notes. "Domain rule" lines are the parent notes of the hits: their rules apply too.',
        'Use mode="exact" for literal symbols, endpoints and ticket IDs, or mode="regex" for edge-case patterns.',
        'status=accepted is a team decision to respect, status=draft is provisional, status=superseded no longer applies.',
        'Link only to current notes. Before marking a note superseded, use memory_read with allLinks: true and patch each source still linking to it unless that source is itself superseded.',
        'The automatic needs-verify tag flags stale or unreliable dates and missing or oversized evidence. Check the note first. Correct source warnings with memory_patch. Clear date reminders with verified: true after checking the evidence.',
        `Write one decision per note, without source code: title <= ${LIMITS.MAX_TITLE_CHARS} chars, subtitle <= ${LIMITS.MAX_SUBTITLE_CHARS} chars stating the rule and where it applies, 1-${LIMITS.MAX_TAGS} kebab-case tags, 0-${LIMITS.MAX_RELATED} related note paths, body <= ${LIMITS.MAX_BODY_CHARS} chars with reasons, exceptions and how to verify it. Put the boundaries of a domain in "domain.md" and its decisions in "domain/".`,
        'memory_write only creates notes. Use memory_patch to edit existing notes, including full body replacement with `content`. memory_move requires an unused destination.',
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
    LOOKUP,
    {
      title: 'Browse memory tree and tags',
      description: [
        'List folders (with note counts), notes (`path · title — subtitle [tags]`), and top existing tags with counts.',
        'Generated automatically from note metadata — never create manual index notes. Check TAGS in the footer to reuse existing tag names when filtering or writing.',
      ].join(' '),
      inputSchema: {
        path: z.string().optional().describe('Project or folder inside it, e.g. "ucp" or "ucp/pago". Omit to list the projects.'),
        depth: z.number().int().min(1).max(5).optional().describe('Folder levels to expand (default 1, max 5).'),
        tags: z.array(z.string()).optional().describe('Keep notes having all these tags, including the automatic needs-verify tag.'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum folders and notes to list (default 50, max 200).'),
        offset: OFFSET,
      },
    },
    (s, args) => s.browse(args),
  );

  register(
    'memory_search',
    LOOKUP,
    {
      title: 'Search notes by metadata, content, exact text or regex',
      description: [
        'Primary discovery tool. Every result shows `path · title — subtitle [tags]` so you can decide what to read.',
        '- `mode: "fts"` (default): BM25 word search ignoring accents, plurals and filler words. Metadata hits rank above body hits, and short words or acronyms rank whole-word hits first. If no note has every term, it shows partial matches and names the terms found in no note.',
        '- `mode: "exact"`: literal substring match (ideal for class/method names, endpoints, error codes, IDs).',
        '- `mode: "regex"`: regular-expression search for edge-case patterns.',
        'Only matching source references are shown. A line under a hit quotes the body when the match is not visible in the metadata. Superseded notes come last. Pass `tags` without `query` to list every note carrying those tags.',
      ].join('\n'),
      inputSchema: {
        query: z.string().optional().describe('Search terms, literal string (`mode: "exact"`), or regular expression (`mode: "regex"`). Optional if `tags` is set.'),
        mode: z.enum(['fts', 'exact', 'regex']).optional().describe('Search engine: "fts" (default, BM25), "exact" (literal substring), or "regex" (regular expression).'),
        scope: z.enum(['meta', 'all']).optional().describe('"all" (default) searches every field; "meta" only title, subtitle, tags, source and path.'),
        path: z.string({ required_error: '`path` is required: call memory_browse without arguments to list the projects.' })
          .describe('Your project ("ucp") or a folder inside it ("ucp/flujo"). Shared rules are always included, in their own section. Pass "*" only when the task is about several projects.'),
        tags: z.array(z.string()).optional().describe('Require all these tags. Use ["needs-verify"] to find notes due for review.'),
        caseSensitive: z.boolean().optional().describe('Case-sensitive matching for "exact" and "regex" modes (default false).'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum results to return (default 15, max 50).'),
        offset: OFFSET,
      },
    },
    (s, args) => s.search(args),
  );

  register(
    'memory_read',
    LOOKUP,
    {
      title: 'Read a memory note and its relation graph',
      description: 'Read a note by path with metadata, source references, relative creation and update times, review warnings, parent domain rules, outgoing `related` links, incoming `Backlinks` (five of each unless `allLinks`), and the full Markdown body (or a 1-based line slice via `from`/`lines`).',
      inputSchema: {
        path: z.string().describe('Note path relative to root (with or without `.md`), e.g. "ucp/pago/token".'),
        from: z.number().int().min(1).optional().describe('Optional 1-based starting line of the body.'),
        lines: z.number().int().min(1).max(500).optional().describe('Optional number of body lines to read starting at `from`.'),
        allLinks: z.boolean().optional().describe('List every related note and backlink instead of the first five (default false).'),
      },
    },
    (s, args) => s.read(args),
  );

  register(
    'memory_write',
    CREATE_ONLY,
    {
      title: 'Create a memory note',
      description: [
        'Create a new note. If the path exists, read the note and use memory_patch.',
        `Limits enforced by default (note is NOT saved on violation): body <= ${LIMITS.MAX_BODY_CHARS} chars, no source code (prose, contracts and ASCII/mermaid diagrams only), title <= ${LIMITS.MAX_TITLE_CHARS} chars, subtitle <= ${LIMITS.MAX_SUBTITLE_CHARS} chars, 1-${LIMITS.MAX_TAGS} tags, 0-${LIMITS.MAX_RELATED} related paths.`,
        'If rejected for size or code, summarize the essential facts in prose and retry; pass `force: true` only when strictly necessary, since the note stays marked as forced for every reader.',
        'A new note with the same content or nearly the same title as an existing one is NOT saved: patch that note, or pass `confirmDistinct: true` if yours is a different decision.',
      ].join(' '),
      inputSchema: {
        path: z.string().describe('Target note path starting with its project (without `.md`), e.g. "ucp/pago/token". Use "shared/..." only for rules that hold in every project.'),
        title: z.string().describe(`Short descriptive title (max ${LIMITS.MAX_TITLE_CHARS} chars).`),
        subtitle: z.string().describe(SUBTITLE),
        tags: z.array(z.string()).min(1).describe(`1 to ${LIMITS.MAX_TAGS} tags; normalized automatically to lowercase kebab-case without accents.`),
        related: RELATED,
        status: STATUS,
        source: SOURCE,
        content: z.string().describe(`Concise Markdown body: reasons, exceptions and how to verify the rule (max ${LIMITS.MAX_BODY_CHARS} chars, no source code).`),
        newProject: z.boolean().optional().describe('Required to start a project: `path` is its name alone ("ucp"), `subtitle` says what it is and names its repositories, and `content` sets its limits. Its notes then go in "ucp/...".'),
        confirmDistinct: z.boolean().optional().describe('Save although a possible duplicate was reported, after checking that it is a different decision (default false).'),
        force: z.boolean().optional().describe('Bypass content and metadata size checks and the code detector. Source and link rules still apply.'),
      },
    },
    (s, args) => s.write(args),
  );

  register(
    'memory_patch',
    DESTRUCTIVE,
    {
      title: 'Update metadata or body of an existing note',
      description: 'Edit an existing note. Update metadata and optionally choose one body edit: replace a unique `oldText` with `newText`, `append` a section, or replace the entire body with `content`. Omitted metadata is preserved. The same content and link checks apply as for memory_write.',
      inputSchema: {
        path: z.string().describe('Existing note path relative to root.'),
        title: z.string().optional().describe('New title.'),
        subtitle: z.string().optional().describe(SUBTITLE),
        tags: z.array(z.string()).optional().describe('Replace the entire tag list.'),
        addTags: z.array(z.string()).optional().describe('Add tags to the existing list (cannot combine with `tags`).'),
        removeTags: z.array(z.string()).optional().describe('Remove tags from the existing list (cannot combine with `tags`).'),
        related: RELATED,
        status: STATUS,
        source: SOURCE,
        content: z.string().optional().describe('Full replacement Markdown body, without frontmatter. Read the current note first. Cannot combine with append or oldText/newText.'),
        oldText: z.string().optional().describe('Exact unique substring in the note body to replace (requires `newText`).'),
        newText: z.string().optional().describe('Replacement text for `oldText` (pass "" to delete `oldText`).'),
        append: z.string().optional().describe('Markdown block to append at the end of the body.'),
        verified: z.literal(true).optional().describe('After checking current evidence, pass true to clear needs-verify and restart the six-month window. Can be used alone. Refreshes updated without changing status.'),
        force: z.boolean().optional().describe('Bypass content and metadata size checks and the code detector. Source and link rules still apply.'),
      },
    },
    (s, args) => s.patch(args),
  );

  register(
    'memory_move',
    DESTRUCTIVE,
    {
      title: 'Move or rename a note or folder',
      description: 'Move or rename a single note or an entire folder subtree, updating the FTS5 index, rewriting `related` links across all notes so no references break, and pruning empty directories. Moving a project name to another renames the whole project. Moves that would link two projects are rejected.',
      inputSchema: {
        from: z.string().describe('Source note or folder path relative to root.'),
        to: z.string().describe('Unused destination path relative to root. Existing destinations are never replaced.'),
        kind: z.enum(['auto', 'note', 'folder']).optional().describe('Disambiguate when both `<from>.md` and `<from>/` exist (default "auto"). Ignored when renaming a project, which always moves both.'),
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
