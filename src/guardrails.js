export const LIMITS = Object.freeze({
  MAX_BODY_CHARS: 10_000,
  MAX_TITLE_CHARS: 80,
  MAX_SUBTITLE_CHARS: 160,
  MAX_TAGS: 6,
  MAX_RELATED: 5,
  MAX_SOURCES: 5,
  MAX_SOURCE_CHARS: 80,
});

/** Reads keep legacy evidence intact even when it exceeds today's write limits. */
export function sourceIssue(status, source) {
  if (status === 'accepted' && !source.length) {
    return 'SOURCE_REQUIRED An accepted note needs at least one reference in "source". Cite the decision or use draft.';
  }
  if (source.length > LIMITS.MAX_SOURCES || source.some(ref => [...ref].length > LIMITS.MAX_SOURCE_CHARS)) {
    return `SOURCE_LIMIT Use up to ${LIMITS.MAX_SOURCES} distinct references of at most ${LIMITS.MAX_SOURCE_CHARS} characters each.`;
  }
  return '';
}

export function validateSources(status, source, previous = []) {
  if (!Array.isArray(source) || source.some(s => typeof s !== 'string' || !s.trim() || /[\r\n]/.test(s))) {
    throw new Error('Field "source" must be an array of non-empty, single-line strings, e.g. ["ADR-42", "PR-103"].');
  }
  const refs = [...new Set(source.map(s => s.trim()))];
  const issue = sourceIssue(status, refs);
  if (issue) throw new Error(issue);
  if (status === 'superseded' && previous.some(s => !refs.includes(s))) {
    throw new Error('Keep the existing references when retiring a note. Omit "source" to preserve them.');
  }
  return refs;
}

const ALLOWED_FENCE_LANGS = new Set([
  '',
  'text',
  'txt',
  'plain',
  'plaintext',
  'ascii',
  'mermaid',
  'diagram',
]);

const CODE_LINE_PATTERNS = [
  {
    label: 'import/package statement',
    re: /^\s*(?:import\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|[\w$]+\s+from\s+['"]|['"][^'"]+['"]|[\w.]+\s*;)|from\s+[A-Za-z_][\w.]*\s+import\s+\w+|package\s+[a-z][\w.]*\s*;)/,
  },
  {
    label: 'module export',
    re: /^\s*export\s+(?:default\s+|const\s+|let\s+|var\s+|function\s+|async\s+function\s+|class\s+|interface\s+|type\s+|enum\s+)/,
  },
  {
    label: 'Java/C#/TS member or type declaration',
    re: /^\s*(?:public|private|protected)\s+(?:static\s+|final\s+|abstract\s+|readonly\s+|async\s+|synchronized\s+)*(?:class|interface|enum|record|void|[A-Za-z_][\w<>[\], ?]*\s+[A-Za-z_]\w*\s*[=(;{])/,
  },
  {
    label: 'JS/TS variable declaration',
    re: /^\s*(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*|\{[^}]+\}|\[[^\]]+\])\s*(?::[^=]+)?=\s*[^=]/,
  },
  {
    label: 'function definition',
    re: /^\s*(?:async\s+)?function\s*\*?\s+[A-Za-z_$][\w$]*\s*\(|^\s*def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->[^:]+)?:\s*$|^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\(|^\s*(?:pub\s+)?fn\s+[A-Za-z_]\w*\s*[<(]/,
  },
  {
    label: 'class/interface declaration',
    re: /^\s*(?:abstract\s+|final\s+|export\s+)*(?:class|interface)\s+[A-Z]\w*(?:\s+(?:extends|implements)\s+[\w., <>]+)?\s*\{/,
  },
  {
    label: 'Java/framework annotation',
    re: /^\s*@(?:Override|Autowired|Service|Component|Repository|Controller|RestController|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping|Bean|Configuration|Entity|Table|Column|Transactional|Data|Builder|Value|Test|BeforeEach|AfterEach)\b/,
  },
  {
    label: 'control-flow block',
    re: /^\s*(?:if|else\s+if|for|while|switch|catch)\s*\([^)]+\)\s*\{\s*$|^\s*(?:try|else|finally)\s*\{\s*$/,
  },
  {
    label: 'return/throw statement',
    re: /^\s*(?:return|throw\s+new)\s+[^;\n]+;\s*$/,
  },
  {
    label: 'SQL statement',
    re: /^\s*(?:SELECT\s+.+\s+FROM\s+[A-Za-z_][\w.]*|INSERT\s+INTO\s+[A-Za-z_][\w.]*|UPDATE\s+[A-Za-z_][\w.]*\s+SET\s+|CREATE\s+(?:TABLE|INDEX|VIEW)\s+)/,
  },
  {
    // In any case, but only with a column list and a closing clause: "Select a carrier from the list" is prose.
    label: 'SQL statement',
    re: /^\s*(?:select\s+(?:distinct\s+)?[\w.*()]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.*()]+(?:\s+as\s+\w+)?)*\s+from\s+[\w."]+(?:\s+\w+)?\s*(?:;|\b(?:where|join|inner|left|order\s+by|group\s+by|limit)\b)|insert\s+into\s+[\w."]+\s*(?:\(|\bvalues\b|\bselect\b)|update\s+[\w."]+\s+set\s+[\w."]+\s*=|delete\s+from\s+[\w."]+\s*(?:;|where\s+[\w."]+\s*(?:[=<>]|in\b|is\b|like\b))|create\s+(?:table|index|view)\s+[\w."]+\s*(?:\(|\bon\b|\bas\b))/i,
  },
  {
    label: 'debug/print call',
    re: /^\s*(?:console\.(?:log|error|warn|info)|System\.out\.print(?:ln)?|fmt\.Print(?:ln|f)?|println!)\s*\(/,
  },
];

function stripInlineCode(line) {
  return line.replace(/`[^`\n]+`/g, 'symbol');
}

function isCodeEndingLine(trimmed) {
  if (!trimmed) return false;
  if (/^(?:[#>*|-]|\d+\.)\s/.test(trimmed) || trimmed.startsWith('|')) return false;
  // A semicolon also ends prose clauses: it only counts next to an assignment or a call.
  return /[{}]$/.test(trimmed) || (trimmed.endsWith(';') && /[\w$\])]\s*[-+*/]?=\s*\S|\w\(.*\)/.test(trimmed));
}

/**
 * Inspect note body for fenced programming blocks or pasted source code.
 * Allows prose, inline `symbol` mentions, ASCII flowcharts, ```text and ```mermaid.
 */
export function detectCode(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  let fence = null; // { char, len, lang }
  let consecutiveCodeEndings = 0;
  let streakStartLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    if (fence) {
      const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`);
      if (closeRe.test(line)) {
        fence = null;
        consecutiveCodeEndings = 0;
        continue;
      }
      if (fence.lang === 'mermaid') continue;
    } else {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const lang = openMatch[2].trim().split(/\s+/)[0].toLowerCase();
        if (!ALLOWED_FENCE_LANGS.has(lang)) {
          return {
            kind: 'fenced',
            line: lineNo,
            detail: `fenced "${lang}" code block at line ${lineNo}`,
          };
        }
        fence = { char: marker[0], len: marker.length, lang };
        consecutiveCodeEndings = 0;
        continue;
      }
    }

    const candidate = fence ? line : stripInlineCode(line);
    for (const rule of CODE_LINE_PATTERNS) {
      if (rule.re.test(candidate)) {
        return {
          kind: 'syntax',
          line: lineNo,
          detail: `${rule.label} at line ${lineNo}`,
        };
      }
    }

    const trimmed = candidate.trim();
    if (isCodeEndingLine(trimmed)) {
      if (consecutiveCodeEndings === 0) streakStartLine = lineNo;
      consecutiveCodeEndings++;
      if (consecutiveCodeEndings >= 3) {
        return {
          kind: 'density',
          line: streakStartLine,
          detail: `multi-line code block starting at line ${streakStartLine}`,
        };
      }
    } else if (trimmed.length > 0) {
      consecutiveCodeEndings = 0;
    }
  }

  return null;
}

/**
 * Validate structural invariants (always enforced) and guardrails (enforced unless `force: true`).
 * Returns `{ warnings: string[] }` when valid or forced; throws an Error when rejected.
 */
export function validateNote({ path, title, subtitle, tags, related = [], body, force = false }) {
  if (!title) throw new Error('Field "title" is required and cannot be empty.');
  if (!subtitle) throw new Error('Field "subtitle" is required and cannot be empty.');
  if (!Array.isArray(tags) || tags.length === 0) {
    throw new Error('Field "tags" requires at least 1 valid tag.');
  }
  if (!body || !body.trim()) {
    throw new Error('Field "content" cannot be empty.');
  }
  if (related.includes(path)) {
    throw new Error(`Field "related" cannot reference the note itself ("${path}").`);
  }

  const violations = [];

  if (body.length > LIMITS.MAX_BODY_CHARS) {
    const excess = body.length - LIMITS.MAX_BODY_CHARS;
    violations.push({
      block: `Body length ${body.length} exceeds the ${LIMITS.MAX_BODY_CHARS} character limit (+${excess} chars). The note was NOT saved. Summarize the note keeping only the most important facts and retry, or pass force: true if you are certain.`,
      warn: `body length ${body.length} > ${LIMITS.MAX_BODY_CHARS} (+${excess} chars)`,
    });
  }

  const codeHit = detectCode(body);
  if (codeHit) {
    violations.push({
      block: `Code is not allowed in notes (${codeHit.detail}). The note was NOT saved. Rewrite as concise rules, contracts or ASCII/mermaid diagrams and retry, or pass force: true if you are certain.`,
      warn: `code check bypassed (${codeHit.detail})`,
    });
  }

  if (title.length > LIMITS.MAX_TITLE_CHARS) {
    violations.push({
      block: `Title length ${title.length} exceeds the ${LIMITS.MAX_TITLE_CHARS} character limit. The note was NOT saved. Make the title shorter, or pass force: true.`,
      warn: `title length ${title.length} > ${LIMITS.MAX_TITLE_CHARS}`,
    });
  }

  if (subtitle.length > LIMITS.MAX_SUBTITLE_CHARS) {
    violations.push({
      block: `Subtitle length ${subtitle.length} exceeds the ${LIMITS.MAX_SUBTITLE_CHARS} character limit. The note was NOT saved. Make the subtitle more concise, or pass force: true.`,
      warn: `subtitle length ${subtitle.length} > ${LIMITS.MAX_SUBTITLE_CHARS}`,
    });
  }

  if (tags.length > LIMITS.MAX_TAGS) {
    violations.push({
      block: `Tag count ${tags.length} exceeds the ${LIMITS.MAX_TAGS} tag limit. The note was NOT saved. Keep only the ${LIMITS.MAX_TAGS} most relevant tags, or pass force: true.`,
      warn: `tag count ${tags.length} > ${LIMITS.MAX_TAGS}`,
    });
  }

  if (related.length > LIMITS.MAX_RELATED) {
    violations.push({
      block: `Related count ${related.length} exceeds the ${LIMITS.MAX_RELATED} link limit. The note was NOT saved. Keep only direct dependencies, or pass force: true.`,
      warn: `related count ${related.length} > ${LIMITS.MAX_RELATED}`,
    });
  }

  if (violations.length > 0 && !force) {
    throw new Error(violations.map(v => v.block).join('\n'));
  }

  return { warnings: violations.map(v => v.warn) };
}
