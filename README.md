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
| `memory_write` | Create a note enforcing frontmatter, size and no-code guardrails (`force: true` overrides). Rejects existing paths (`overwrite: true`), likely duplicates (`confirmDistinct: true`) and unknown projects (`newProject: true` creates one) |
| `memory_patch` | Surgical edits to `title`, `subtitle`, `tags` (`addTags`/`removeTags`), `related`, `status`, `source`, `oldText` -> `newText` or `append`, enforcing the same guardrails |
| `memory_move` | Move or rename a note or folder subtree, rewriting `related` links across the tree and pruning empty folders. Also renames a whole project |
| `memory_delete` | Delete a note immediately, cleaning incoming `related` references and pruning empty folders |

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
- **Duplicates and links:** a note is compared with its own project and with exact copies in `shared/`. `related` accepts notes of the same project or of `shared/`, and moves that would link two projects are rejected.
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
source: "ADR-042"
created: 2026-12-23T14:35:12Z
updated: 2026-12-23T15:02:44Z
---

Reasons, exceptions, how to verify the rule and ASCII/mermaid flows.
```

The subtitle states the rule and where it applies, not the topic, because searches and links show it without opening the note.

| Optional field | Meaning |
|----------------|---------|
| `status` | `accepted`: team decision to respect. `draft`: not validated yet. `superseded`: history, ranked last and never blocks a new note as a duplicate |
| `source` | Evidence behind the note (ADR, ticket, PR, meeting) |
| `created` | Set automatically by the server (ISO-8601 UTC) when the note is created; preserved across edits and overwrites |
| `updated` | Updated automatically by the server (ISO-8601 UTC) on every `memory_write` and `memory_patch` |
| `forced` | Written by the server when a note was saved with `force: true`, with the reason. Removed once the note complies |

Any other frontmatter field is kept as it is when a note is patched, moved or overwritten.

By default, `memory_write` and `memory_patch` reject and **do not save** notes that break any guardrail unless `force: true` is passed:

- **Body length:** max `10,000` characters (instructs the agent to summarize essential facts and retry).
- **No source code:** blocks fenced programming language blocks (`js`, `ts`, `java`, `py`, `sql`, `bash`, …) and pasted code syntax while allowing inline `` `ClassName#method` `` references, ```` ```text ```` ASCII diagrams and ```` ```mermaid ```` diagrams.
- **Metadata limits:** `title` ≤ `80` chars, `subtitle` ≤ `160` chars, `1–6` tags (auto-normalized to ASCII `kebab-case`), `0–5` `related` paths to existing notes.

`memory_write` also protects what is already stored. `force` does not skip these checks, each one has its own parameter:

- **No silent replacement:** an existing path is rejected unless `overwrite: true`. A file on disk that is not a valid note is never replaced.
- **No duplicates:** a new note with the same body as another one, or nearly the same title in the same folder subtree or with two shared tags, within its project, is rejected unless `confirmDistinct: true`.

## Index

The derived index lives at `<memory-root>/.memory-nav/index.db` (SQLite WAL + FTS5 `unicode61 remove_diacritics 2`). Hidden directories (`.` prefix) and symlinks are ignored. Before each call, `MemoryNav` incrementally checks `(mtime, size)` of `.md` files on disk and self-heals if files were added, edited or removed externally, or if `index.db` is deleted.
