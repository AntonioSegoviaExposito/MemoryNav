import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../src/store.js';

function withSeededStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-search-'));
  const store = new MemoryStore(dir);
  try {
    store.write({
      path: 'ucp/flujo/complete',
      title: 'Completar sesión de checkout',
      subtitle: 'Validación final del pago y confirmación de orden en Core',
      tags: ['ucp', 'flujo', 'checkout'],
      content: 'Al invocar `/complete`, ECOMMUCP verifica el estado autorizado antes de confirmar.\nIncidencia histórica: CHECKOUTCA-13989.',
    });

    store.write({
      path: 'ucp/pago/token',
      title: 'Token de pago Google Pay',
      subtitle: 'Configuración y validación de credenciales de pago en StoreFront',
      tags: ['ucp', 'payment', 'google-pay'],
      related: ['ucp/flujo/complete'],
      content: 'El token cifrado viaja hacia `PaymentAdapter#authorize` sin persistir PAN en base de datos.',
    });

    store.write({
      path: 'ucp/pago',
      title: 'Resumen del dominio de pago',
      subtitle: 'Visión general de medios de pago soportados en UCP',
      tags: ['ucp', 'payment'],
      related: ['ucp/pago/token'],
      content: 'Actualmente solo se soporta Google Pay en Estados Unidos.',
    });

    store.write({
      path: 'a_b/nota',
      title: 'Subárbol con guion bajo',
      subtitle: 'Prueba de escape SQL LIKE',
      tags: ['edge-case'],
      content: 'Contenido en carpeta con underscore.',
    });

    store.write({
      path: 'axb/nota',
      title: 'Subárbol similar sin guion bajo',
      subtitle: 'No debe mezclarse al filtrar por a_b',
      tags: ['edge-case'],
      content: 'Contenido en axb.',
    });

    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('triage FTS search prioritizes metadata, normalizes accents, and auto-falls back to body', () => {
  withSeededStore(store => {
    // 1. Metadata search by tag/title ("payment") returns only metadata matches cleanly
    const metaHits = store.search({ query: 'payment' });
    assert.match(metaHits, /mode=fts  ·  scope=meta/);
    assert.match(metaHits, /ucp\/pago\/token  ·  Token de pago Google Pay/);
    assert.match(metaHits, /ucp\/pago  ·  Resumen del dominio de pago/);
    assert.doesNotMatch(metaHits, /a_b\/nota/);

    // 2. Accent-insensitive FTS ("configuracion" matches "Configuración" in subtitle)
    const accentHits = store.search({ query: 'configuracion' });
    assert.match(accentHits, /ucp\/pago\/token/);

    // 3. Auto-fallback from meta to body when term only appears inside body ("PAN")
    const fallbackHits = store.search({ query: 'PAN' });
    assert.match(fallbackHits, /0 hits in title\/subtitle\/tags -> automatically expanded to note bodies/);
    assert.match(fallbackHits, /ucp\/pago\/token/);
    assert.match(fallbackHits, /L1: .*PAN/);

    // 4. FTS reserved operators ("not and near") & punctuation-only ("#authorize") never crash
    const reservedRes = store.search({ query: 'not and near' });
    assert.match(reservedRes, /SEARCH/);

    const punctRes = store.search({ query: '#authorize' });
    assert.match(punctRes, /ucp\/pago\/token/);

    // 5. SQL LIKE underscore escaping: searching inside path "a_b" must NOT match "axb"
    const scopedRes = store.search({ tags: ['edge-case'], path: 'a_b' });
    assert.match(scopedRes, /a_b\/nota/);
    assert.doesNotMatch(scopedRes, /axb\/nota/);
  });
});

test('exact and regex search modes + edge cases', () => {
  withSeededStore(store => {
    const exactHit = store.search({ query: 'PaymentAdapter#authorize', mode: 'exact' });
    assert.match(exactHit, /1 hit  ·  mode=exact/);
    assert.match(exactHit, /ucp\/pago\/token/);

    const caseMiss = store.search({ query: 'paymentadapter#authorize', mode: 'exact', caseSensitive: true });
    assert.match(caseMiss, /0 hits/);

    const regexHit = store.search({ query: 'CHECKOUTCA-\\d+', mode: 'regex' });
    assert.match(regexHit, /1 hit  ·  mode=regex/);
    assert.match(regexHit, /ucp\/flujo\/complete/);
    assert.match(regexHit, /L2: .*CHECKOUTCA-13989/);

    // Zero-length regex must not hang
    const zeroLen = store.search({ query: '^', mode: 'regex', limit: 2 });
    assert.match(zeroLen, /2 hits/);

    // Invalid regex throws clean error
    assert.throws(() => store.search({ query: '[unclosed', mode: 'regex' }), /Invalid regular expression/);
  });
});

test('browse handles coexisting note+folder names, duplicate hints, patch, move & delete graph cleanup', () => {
  withSeededStore((store, dir) => {
    // Coexisting ucp/pago.md and ucp/pago/ folder both appear cleanly when browsing ucp/pago
    const browsePago = store.browse({ path: 'ucp/pago', depth: 2 });
    assert.match(browsePago, /TREE \/ucp\/pago/);
    assert.match(browsePago, /NOTE  ucp\/pago  ·  Resumen del dominio de pago/);
    assert.match(browsePago, /NOTE  ucp\/pago\/token  ·  Token de pago Google Pay/);
    assert.match(browsePago, /TAGS  /);

    // Browsing a leaf note tells the agent to use memory_read
    assert.throws(() => store.browse({ path: 'ucp/pago/token' }), /is a note, not a folder -> use memory_read/);

    // Reading ucp/flujo/complete shows incoming Backlinks from ucp/pago/token
    const readComplete = store.read({ path: 'ucp/flujo/complete' });
    assert.match(readComplete, /Backlinks:\n  <- ucp\/pago\/token  ·  Token de pago Google Pay/);

    // Duplicate hint when creating a new note with overlapping title/tags
    const createdDup = store.write({
      path: 'ucp/pago/google-token-v2',
      title: 'Token de Google Pay en StoreFront',
      subtitle: 'Segunda nota parecida sobre token de pago',
      tags: ['payment', 'google-pay'],
      content: 'Regla adicional sobre tokens.',
    });
    assert.match(createdDup, /SIMILAR EXISTING NOTES/);
    assert.match(createdDup, /ucp\/pago\/token/);

    // Patch handles literal "$&" / "$$" safely without JS String.replace corruption
    store.patch({
      path: 'ucp/pago/google-token-v2',
      oldText: 'Regla adicional sobre tokens.',
      newText: 'Precio expresado en $& y $$ literales.',
      addTags: ['Pricing'],
    });
    const patchedRead = store.read({ path: 'ucp/pago/google-token-v2' });
    assert.match(patchedRead, /Tags: payment, google-pay, pricing/);
    assert.match(patchedRead, /Precio expresado en \$& y \$\$ literales\./);

    // Ambiguous move when both ucp/pago.md and ucp/pago/ exist requires explicit kind
    assert.throws(() => store.move({ from: 'ucp/pago', to: 'ucp/payments' }), /Ambiguous source "ucp\/pago"/);

    // Moving folder ucp/flujo -> ucp/checkout-flow rewrites ucp/pago/token's related link automatically
    const movedFolder = store.move({ from: 'ucp/flujo', to: 'ucp/checkout-flow', kind: 'folder' });
    assert.match(movedFolder, /MOVED FOLDER ucp\/flujo\/ -> ucp\/checkout-flow\/.*updated 1 related note/);
    assert.equal(existsSync(join(dir, 'ucp/flujo')), false);

    const tokenAfterMove = store.read({ path: 'ucp/pago/token' });
    assert.match(tokenAfterMove, /Related:\n  -> ucp\/checkout-flow\/complete/);

    // Deleting ucp/checkout-flow/complete cleans incoming related reference in ucp/pago/token and prunes empty folder
    const deleted = store.remove({ path: 'ucp/checkout-flow/complete' });
    assert.match(deleted, /cleaned backlinks in: ucp\/pago\/token/);
    assert.equal(existsSync(join(dir, 'ucp/checkout-flow')), false);

    const tokenAfterDelete = store.read({ path: 'ucp/pago/token' });
    assert.doesNotMatch(tokenAfterDelete, /Related:/);
  });
});

test('self-heals when index.db is corrupted or files change externally on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-heal-'));
  let store = new MemoryStore(dir);
  try {
    store.write({
      path: 'domain/rule',
      title: 'Regla inicial',
      subtitle: 'Persistida en disco',
      tags: ['domain'],
      content: 'Contenido original sincronizado.',
    });
    store.close();

    // Corrupt .memory-nav/index.db and drop an invalid legacy .md alongside valid notes
    writeFileSync(join(dir, '.memory-nav', 'index.db'), 'CORRUPTED_BYTES_NOT_SQLITE');
    mkdirSync(join(dir, 'domain'), { recursive: true });
    writeFileSync(join(dir, 'domain', 'stray.md'), '# Nota sin frontmatter\nNo debe romper el servidor.');

    store = new MemoryStore(dir);
    const searchOut = store.search({ query: 'inicial' });
    assert.match(searchOut, /domain\/rule  ·  Regla inicial/);

    const browseOut = store.browse();
    assert.match(browseOut, /WARN  1 unindexed \.md file\(s\) with invalid frontmatter: domain\/stray\.md/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
