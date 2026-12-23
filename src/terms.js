const WORD = /[\p{L}\p{N}\p{M}]+/gu;

const STOPWORDS = new Set([
  'a', 'al', 'de', 'del', 'e', 'el', 'en', 'es', 'la', 'las', 'lo', 'los', 'o', 'se', 'su', 'sus', 'u', 'un', 'una',
  'uno', 'unos', 'unas', 'y', 'para', 'como', 'con', 'por', 'sin', 'sobre', 'entre', 'desde', 'hasta', 'que',
  'cuando', 'donde', 'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'solo', 'mas', 'muy',
  'an', 'as', 'at', 'be', 'by', 'in', 'is', 'of', 'on', 'or', 'to', 'the', 'and', 'for', 'with', 'from', 'into',
  'when', 'where', 'what', 'how', 'this', 'that', 'these', 'those', 'only', 'about', 'over', 'under',
]);

/** Lowercase without accents, like the FTS5 tokenizer (`unicode61 remove_diacritics 2`). */
function fold(text) {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/**
 * One query word. `loose` is its FTS5 expression and `matches` applies the same rule to a word, so
 * explanations never disagree with the index. `strict` is set for short words and acronyms, whose
 * whole-word hits must rank above prefix hits ("PAN" before "Panel").
 */
function compileTerm(raw) {
  const word = fold(raw);
  const plural = word.length > 3 && /[^s]s$/.test(word);
  const prefix = word.length <= 2 ? null : plural ? word.slice(0, -1) : word;
  // "validaciones" also has to find "validacion", which its prefix "validacione" misses.
  const whole = prefix === null ? word : plural && word.endsWith('es') ? word.slice(0, -2) : null;
  const acronym = raw !== raw.toLowerCase() && raw === raw.toUpperCase();

  return {
    word,
    loose: `(${[prefix && `"${prefix}"*`, whole && `"${whole}"`].filter(Boolean).join(' OR ')})`,
    strict: word.length <= 3 || acronym ? `"${word}"` : null,
    matches: w => w === whole || (prefix !== null && w.startsWith(prefix)),
  };
}

/** Distinct query terms without stopwords (kept only when the query has nothing else). */
export function parseTerms(text) {
  const terms = new Map();
  for (const [raw] of String(text ?? '').matchAll(WORD)) {
    const term = compileTerm(raw);
    if (term.word && !terms.has(term.word)) terms.set(term.word, term);
  }
  const all = [...terms.values()];
  const relevant = all.filter(t => !STOPWORDS.has(t.word));
  return relevant.length ? relevant : all;
}

/** FTS5 expressions for `terms` joined by `operator` ("AND" | "OR"). */
export function ftsQuery(terms, operator) {
  const join = pick => terms.map(pick).join(` ${operator} `);
  return {
    match: join(t => t.loose),
    boost: terms.some(t => t.strict) ? join(t => t.strict ?? t.loose) : null,
  };
}

/** Terms of `terms` present in `text`. */
export function termsIn(text, terms) {
  const words = [...text.matchAll(WORD)].map(([w]) => fold(w));
  return terms.filter(t => words.some(t.matches));
}

/** Position of the first word of `text` that matches any term, or null. */
export function locateTerm(text, terms) {
  for (const m of text.matchAll(WORD)) {
    const word = fold(m[0]);
    if (terms.some(t => t.matches(word))) return { index: m.index, length: m[0].length };
  }
  return null;
}

/** Significant words of a title, reduced so that singular and plural compare equal. */
export function titleStems(title) {
  return new Set(parseTerms(title).map(t => t.word.replace(/e?s?$/, '') || t.word));
}
