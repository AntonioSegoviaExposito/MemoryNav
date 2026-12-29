# MemoryNav

MCP server for an agent-managed knowledge tree of concise Markdown notes. It replaces human-oriented note vaults with fast triage search (SQLite FTS5 BM25 + exact + regex), automatic folder/tag indexing, a bidirectional `related` graph, and write guardrails that keep notes short, structured and free of source-code dumps. Tool descriptions are complete usage manuals, so agents need no extra instructions.

## Configuration

Pass the memory root directory either as a CLI argument (`memory-nav /path/to/memory`) or via `MEMORY_DIR`.

| Variable / Arg | Required | Meaning |
|----------------|----------|---------|
| `<path>` (CLI arg) or `MEMORY_DIR` | yes | Root directory of the knowledge tree (created automatically if missing) |

Requires Node.js 22.13 or later (built-in `node:sqlite` with FTS5).

opencode (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "memory-nav": {
      "type": "local",
      "command": ["pnpm", "dlx", "github:AntonioSegoviaExposito/MemoryNav", "/Users/you/Documents/Memory"],
      "enabled": true
    }
  }
}
```

Clients using the `mcpServers` format (oh-my-pi, Claude Desktop, Cursor, …):

```json
{
  "mcpServers": {
    "memory-nav": {
      "type": "stdio",
      "command": "pnpm",
      "args": ["dlx", "github:AntonioSegoviaExposito/MemoryNav", "/Users/you/Documents/Memory"]
    }
  }
}
```

## Tools

| Tool | Does |
|------|------|
| `memory_browse` | Automatic tree index by `path`, `depth` and optional `tags`: subfolders with note counts, notes (`path · title — subtitle [tags]`), and top existing tags with counts. Paged with `limit`/`offset` |
| `memory_search` | `fts` (BM25 over every field, metadata first), `exact` (literal symbols/IDs), or `regex` (patterns) inside one project (`path`, required) plus `shared/`, filterable by `tags` and `scope`. `path: "*"` searches every project. Reports the total and pages with `limit`/`offset` |
| `memory_read` | Read a note (full body or line range `from`/`lines`) with its parent domain rules, `related` links and `Backlinks` (five of each unless `allLinks: true`) |
| `memory_write` | Create a new note at an unused path. Use `newProject: true` for a new project card |
| `memory_patch` | Edit an existing note’s metadata or body, or both. Pass `verified: true` after checking a note to clear its review reminder |
| `memory_move` | Move a note or folder subtree to an unused destination, rewriting `related` links across the tree and pruning empty folders. Also renames a whole project |
| `memory_delete` | Delete a note immediately, cleaning incoming `related` references and pruning empty folders |

### Editing a note

Use `memory_read` first, then `memory_patch`. Include only the metadata fields that change. Choose at most one body operation per call.

| Goal | Example patch |
|---|---|
| Edit one passage | `{"path":"ucp/payment/token","oldText":"first attempt","newText":"each attempt"}` |
| Add a paragraph | `{"path":"ucp/payment/token","append":"Check authorization before retrying."}` |
| Replace the full body | `{"path":"ucp/payment/token","content":"Check authorization on each attempt."}` |

`content` contains just the Markdown body. A full replacement preserves links and metadata unless explicitly edited, updates `updated` and runs the usual checks. When several agents edit a note, prefer a unique text replacement or an append. Full body replacement can discard concurrent edits made since the last read.

### Projects

The first folder of every path is the project, so a note always belongs to exactly one and its rules never apply to another:

```text
memory/
├── ucp.md        project card: what it is, its repositories and its limits
├── ucp/          its notes
├── store.md
├── store/
└── shared/       rules for every project (reserved name, needs no card)
```

- **Create one:** `memory_write` with `path: "ucp"` and `newProject: true`. Name its repositories in the subtitle: agents find their project by comparing it with the repository they work in. Without a card, a mistyped project is rejected with the list of valid ones.
- **Search:** covers one project. Matching `shared/` rules follow in their own section, and the project wins when they disagree. Use `path: "*"` only to compare projects.
- **Duplicates and links:** a note is compared with its own project and with exact copies in `shared/`. `related` accepts current notes of the same project or of `shared/`, and moves that would link two projects are rejected.
- **Rename or remove:** `memory_move` from `ucp` to `checkout` renames the card, the folder and the links. A card cannot be deleted while its project has notes.

This prevents mix-ups, it is not access control: an agent can still read every project. For confidential notes, run another server with its own directory.

### How search ranks

- Every field is searched. Title, tags, subtitle and path weigh more than the body, and a body line is quoted only when the match is not visible in the metadata.
- Accents, plurals and filler words (`de`, `un`, `the`, …) are ignored. Short words and acronyms rank whole-word hits first, so `PAN` finds "PAN" before "Panel".
- When no note has every term, partial matches are shown together with the terms found in no note.
- A hit such as `ucp/payment/token` also prints the note `ucp/payment`, if it exists, as a `Domain rule`. Keep the boundaries of a domain in `payment.md` and its individual decisions in `payment/`.

## Note Format & Guardrails

Every note is a plain `.md` file on disk (source of truth):

```markdown
---
title: "Payment token validation"
subtitle: "Checkout only completes after the Google Pay token is authorized"
tags: [ucp, payment, google-pay]
related: [ucp/flow/complete]
status: accepted
source: ["ADR-042", "PR-1063"]
created: 2026-12-23T14:35:12Z
updated: 2026-12-23T15:02:44Z
---

Reasons, exceptions, how to verify the rule and ASCII/mermaid flows.
```

The subtitle states the rule and where it applies, not the topic, because searches and links show it without opening the note.

| Optional field | Meaning |
|----------------|---------|
| `status` | `accepted`: team decision to respect. `draft`: not validated yet. `superseded`: history, ranked last and never blocks a new note as a duplicate |
| `source` | Array of 1–5 short references, required for `accepted`, optional for drafts. Omit when retiring a note to keep its evidence |
| `created` | Set automatically by the server (ISO-8601 UTC) when the note is created and preserved across edits and moves |
| `updated` | Updated automatically by the server (ISO-8601 UTC) on every `memory_write` and `memory_patch` |
| `createdEstimated` | Set to `true` when the original creation time had to be estimated |
| `needs-verify` | Set to `true` when saving a pending reminder that could otherwise be lost, for example when editing an overdue note |
| `forced` | Written by the server when a note was saved with `force: true`, with the reason. Removed once the note complies |

Any other frontmatter field is kept as it is when a note is patched or moved.

The following content and size checks on `memory_write` and `memory_patch` can be overridden with `force: true`:

- **Body length:** max `10,000` characters (instructs the agent to summarize essential facts and retry).
- **No source code:** blocks fenced programming language blocks (`js`, `ts`, `java`, `py`, `sql`, `bash`, …) and pasted code syntax while allowing inline `` `ClassName#method` `` references, ```` ```text ```` ASCII diagrams and ```` ```mermaid ```` diagrams.
- **Metadata limits:** `title` ≤ `80` chars, `subtitle` ≤ `160` chars, `1–6` tags (auto-normalized to ASCII `kebab-case`), `0–5` `related` paths to existing notes.

These protections remain in effect even with `force: true`.

- **Occupied paths** — `memory_write` and `memory_move` always reject an occupied destination, including a file that cannot be indexed. Use `memory_patch` for an existing note.
- **Duplicates** — A new note with the same body as another one, or nearly the same title in the same folder subtree or with two shared tags, within its project, is rejected unless `confirmDistinct: true`.

## Sources

`source` identifies where the knowledge came from. Prefer stable ticket IDs, PR references, ADRs or repository revisions. For a decision, include at least one source when creating it or promoting a draft, for example `memory_patch` with `{"path":"ucp/payment/token","status":"accepted","source":["ADR-042","PR-1063"]}`. A reference records provenance. The agent still checks that it supports the decision.

- Supply an array of single-line, nonempty strings. The server trims surrounding whitespace and deduplicates exact matches in order. It accepts up to five distinct references of 80 characters each. These rules apply even with `force: true`.
- Omitting `source` in a patch keeps the current list. Providing it replaces the list. Use `[]` to clear a draft. Retired notes keep their prior references.
- `memory_browse` omits sources. `memory_read` shows all references. `memory_search` includes sources in FTS, exact and regex searches, including `scope: "meta"`, and displays matching references only. For an ID try `{"path":"ucp","mode":"exact","query":"PR-1063"}`.

## Retiring a note

An active note is any note without `status: superseded`, including drafts and notes with no status. Two checks run under the writer lock before any files change. Both checks apply even with `force: true`.

- **`TARGET_SUPERSEDED`** — A write or patch cannot save a `related` list containing a historical note. This includes reactivating an old note. Read the named target and replace or remove the stale path. Automatic metadata upgrades never choose a replacement for an obsolete link.
- **`ACTIVE_BACKLINKS`** — A note cannot become historical while any active note links to it. This also protects moves that would redirect active links to a historical note. The error shows the count and up to five source paths. The check covers all sources, including other projects that use a shared note.

Create the replacement notes first. Call `memory_read` on the old note with `allLinks: true`. For each active source, use `memory_patch` to replace its full `related` list, keeping unrelated links and selecting the appropriate replacement or dropping the obsolete link. Then set the old note's status to `superseded`. If another agent added a reference in the meantime, repair it and retry.

## Dates and review reminders

Markdown keeps absolute UTC dates. `memory_read` shows the relative creation and update times. Search and browse show the update age (for example, `Updated 3 hours ago`). The server calculates these at request time. Moving notes and repairing their links preserve the original times.

New notes start with no review required. Once **more than six calendar months** have elapsed since `updated`, MemoryNav adds the automatic `needs-verify` tag to results. The deadline uses the same UTC time and clamps to the last day of the target month when necessary. The tag also appears on domain rules and links. It is separate from `status` and uses none of the six user tag slots.

1. Find notes due for review with `memory_search` or `memory_browse`, for example `{"path":"ucp","tags":["needs-verify"]}`. Combine it with other tags to narrow the results.
2. Read the note and check its claims against current evidence before using them.
3. Confirm with `memory_patch` and `{"path":"ucp/pago/token","verified":true}`. This can accompany a correction. It clears the reminder and refreshes `updated`, starting a new six-month window. The command does not store a `verified` field or approve a draft.

Before the deadline, ordinary edits refresh `updated` and move the deadline. Once the reminder is active, **only an explicit confirmation clears it**. An edit keeps it pending in the Markdown header so it survives index rebuilds. Adding or removing the reserved tag manually through the MCP is rejected.

Missing, invalid, future or inconsistent timestamps are recovered during index sync. An unambiguous legacy `date` can supply the creation time. The server uses remaining valid timestamps, file times or, as a last resort, the sync time for estimates. If neither timestamp is reliable or the dates are reversed, the note needs review. Other frontmatter is preserved.

## Concurrent writers

Multiple MCP processes on the same machine can share one local memory root. Each write, patch, move or delete takes the SQLite writer lock **before** synchronizing, reading and modifying files. An append sees the previous writer's changes. When a read needs to refresh the index, it rechecks the files under the same lock. After a 10-second wait for a writer, `WRITE_BUSY` means the operation could not start and can be retried.

External editors do not participate in the lock. SQLite rollback covers the index only. A crash during a multi-file operation can leave partial changes on disk.

## Automatic metadata upgrades

**The first call after upgrading can update Markdown headers across the entire configured root**, even for a project-scoped lookup. Later syncs process new or changed files. Lookups advertise this maintenance to MCP clients. The writer lock covers the scan and atomic file replacement. An already normalized file stays untouched. Body bytes, unknown fields, comments, existing review flags and valid note ages survive the upgrade.

- Old scalar sources become arrays. Spaced ` · ` and ` + ` separators and comma- or semicolon-separated ticket IDs are recognized in legacy strings. List items remain individual references even when they contain commas. Quote references with punctuation.
- Tags and related paths accept older scalar or block-list forms. Sync normalizes spelling, path extensions, duplicates, status casing, review flags and dates. It never fills in missing evidence or changes a decision's authority.
- Legacy references above the limits stay searchable in full. These and accepted notes without evidence appear under `needs-verify`. Read the note for `SOURCE_LIMIT` or `SOURCE_REQUIRED`, then patch the references from evidence. A review confirmation alone cannot clear a source problem. Date-based reminders still require explicit verification.
- Invalid or ambiguous headers such as duplicate keys stay untouched and are reported in browse. A readable note whose header cannot be written (for example a read-only file) can still be indexed in memory.

## Index

The derived index lives at `<memory-root>/.memory-nav/index.db` (SQLite WAL + FTS5 `unicode61 remove_diacritics 2`). Hidden directories (`.` prefix) and symlinks are ignored. Before each call, `MemoryNav` incrementally checks `(mtime, size)` of `.md` files on disk and self-heals if files were added, edited or removed externally, or if `index.db` is deleted.

Restart all MCP instances on the same release when upgrading. The server rebuilds an older index from Markdown on first use, including the review deadlines. No manual migration or background task is needed.
