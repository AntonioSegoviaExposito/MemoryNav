import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serializeNote } from '../src/note.js';
import { MemoryStore } from '../src/store.js';

/** Paths of the hits, in order. */
function hitPaths(output) {
  return [...output.matchAll(/^(\S+)  ·  .*\(in: /gm)].map(m => m[1]);
}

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

test('FTS search covers every field, ranks metadata first and normalizes accents', () => {
  withSeededStore(store => {
    // 1. Tag and title hits, without quoting bodies that add nothing
    const metaHits = store.search({ query: 'payment' });
    assert.match(metaHits, /mode=fts  ·  scope=all/);
    assert.deepEqual(hitPaths(metaHits).sort(), ['ucp/pago', 'ucp/pago/token']);
    assert.doesNotMatch(metaHits, /L1:/);

    // 2. Accent-insensitive FTS ("configuracion" matches "Configuración" in subtitle)
    const accentHits = store.search({ query: 'configuracion' });
    assert.match(accentHits, /ucp\/pago\/token/);

    // 3. A rule written only in a body is found and quoted next to the metadata hits
    const googlePay = store.search({ query: 'Google Pay' });
    assert.deepEqual(hitPaths(googlePay), ['ucp/pago/token', 'ucp/pago']);
    assert.match(googlePay, /L1: Actualmente solo se soporta Google Pay en Estados Unidos\./);
    assert.match(store.search({ query: 'estados', scope: 'meta' }), /0 hits/);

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

test('irrelevant notes, filler words and plurals do not hide or fake hits', () => {
  withSeededStore(store => {
    store.write({
      path: 'ops/dashboard',
      title: 'Panel de ventas',
      subtitle: 'Seguimiento diario',
      tags: ['operaciones'],
      content: 'Evolución de las ventas por tienda.',
    });
    assert.deepEqual(hitPaths(store.search({ query: 'PAN' })), ['ucp/pago/token', 'ops/dashboard']);

    assert.deepEqual(
      hitPaths(store.search({ query: 'pagos' })).sort(),
      ['ucp/flujo/complete', 'ucp/pago', 'ucp/pago/token'],
    );
    assert.deepEqual(hitPaths(store.search({ query: 'validaciones' })).sort(), ['ucp/flujo/complete', 'ucp/pago/token']);

    const unknown = store.search({ query: 'crear un servicio de reembolsos' });
    assert.match(unknown, /0 hits/);
    assert.match(unknown, /Missing terms \(in no note\): \[crear, servicio, reembolsos\]/);

    const partial = store.search({ query: 'reembolsos de la sesión' });
    assert.deepEqual(hitPaths(partial), ['ucp/flujo/complete']);
    assert.match(partial, /partial matches/);
    assert.match(partial, /Missing terms \(in no note\): \[reembolsos\]/);

    // Only filler words: still searched instead of failing
    assert.match(store.search({ query: 'de la' }), /SEARCH/);
  });
});

test('hits and reads show the parent domain note', () => {
  withSeededStore(store => {
    const hit = store.search({ query: 'credenciales' });
    assert.deepEqual(hitPaths(hit), ['ucp/pago/token']);
    assert.match(hit, /Domain rule: ucp\/pago  ·  Resumen del dominio de pago/);
    assert.match(store.read({ path: 'ucp/pago/token' }), /Domain rule: ucp\/pago  ·  /);

    // Not repeated when the domain note is already a hit, nor when it no longer applies
    assert.doesNotMatch(store.search({ query: 'payment' }), /Domain rule:/);
    store.patch({ path: 'ucp/pago', status: 'superseded' });
    assert.doesNotMatch(store.search({ query: 'credenciales' }), /Domain rule:/);
  });
});

test('superseded notes rank last and are marked in every mode', () => {
  withSeededStore(store => {
    store.patch({ path: 'ucp/pago/token', status: 'superseded', source: 'ADR-042' });
    for (const args of [{ query: 'Google Pay' }, { query: 'Google Pay', mode: 'exact' }, { query: 'google.pay', mode: 'regex' }]) {
      const out = store.search(args);
      assert.deepEqual(hitPaths(out), ['ucp/pago', 'ucp/pago/token'], JSON.stringify(args));
      assert.match(out, /ucp\/pago\/token .*status=superseded/);
    }
    assert.match(store.read({ path: 'ucp/pago/token' }), /Status: superseded \(historical: do not apply\)\nSource: ADR-042/);
  });
});

test('writes and moves never replace a file by accident', () => {
  withSeededStore((store, dir) => {
    const note = { title: 'Plazo de devolución', subtitle: 'La web admite 30 días', tags: ['devoluciones'], content: 'Regla de plazo.' };
    const read = path => readFileSync(join(dir, path), 'utf-8');

    // Existing note
    const before = read('ucp/pago.md');
    assert.throws(() => store.write({ ...note, path: 'ucp/pago' }), /PATH_EXISTS "ucp\/pago" already exists.*NOT saved.*memory_patch/);
    assert.equal(read('ucp/pago.md'), before);

    // File that is not a valid note: rejected even with overwrite, both as write and as move target
    const legacy = '# Documento previo\nContenido anterior.';
    writeFileSync(join(dir, 'legado.md'), legacy);
    for (const overwrite of [false, true]) {
      assert.throws(() => store.write({ ...note, path: 'legado', overwrite }), /PATH_EXISTS.*not indexed.*Missing YAML/);
      assert.throws(() => store.move({ from: 'a_b/nota', to: 'legado', overwrite }), /PATH_EXISTS.*not indexed/);
    }
    assert.equal(read('legado.md'), legacy);
    assert.equal(existsSync(join(dir, 'a_b/nota.md')), true);

    // Explicit overwrite replaces the note and keeps foreign metadata
    writeFileSync(join(dir, 'ucp/pago.md'), before.replace('---\n', '---\nowner: ana\n'));
    assert.match(store.write({ ...note, path: 'ucp/pago', overwrite: true }), /UPDATED ucp\/pago/);
    assert.match(read('ucp/pago.md'), /owner: ana/);
    assert.match(read('ucp/pago.md'), /Regla de plazo\./);

    // A case-only rename is not a collision with itself
    store.move({ from: 'axb/nota', to: 'axb/Nota' });
    assert.deepEqual(readdirSync(join(dir, 'axb')), ['Nota.md']);
  });
});

test('duplicates are reported before saving', () => {
  withSeededStore((store, dir) => {
    const rule = {
      path: 'dominio/limite',
      title: 'Límite de reembolso',
      subtitle: 'La web admite reembolsos hasta 30 días',
      tags: ['pagos', 'reembolso'],
      content: 'Se admiten hasta 30 días después de la compra.',
    };
    store.write(rule);

    // Same content under another title and folder
    assert.throws(
      () => store.write({ ...rule, path: 'otro/sitio', title: 'Ventana temporal', tags: ['varios'] }),
      /POSSIBLE_DUPLICATE "otro\/sitio" was NOT saved.*\n  - dominio\/limite .*\(identical content\)/,
    );
    // Contradicting rule under the same title, singular or plural
    const contradiction = { ...rule, path: 'dominio/otro', title: 'Límites de reembolsos', content: 'Solo hasta 14 días.' };
    assert.throws(() => store.write(contradiction), /dominio\/limite .*\(near-identical title\)/);
    assert.equal(existsSync(join(dir, 'dominio/otro.md')), false);
    assert.equal(existsSync(join(dir, 'otro')), false);

    // Same generic title in unrelated folders is fine, and so is replacing a superseded rule
    store.write({ ...rule, path: 'envios/limite', tags: ['envios'], content: 'Límite de peso por paquete.' });
    assert.match(store.write({ ...contradiction, confirmDistinct: true }), /CREATED dominio\/otro/);
    store.remove({ path: 'dominio/otro' });
    store.patch({ path: 'dominio/limite', status: 'superseded' });
    assert.match(store.write(contradiction), /CREATED dominio\/otro/);
  });
});

test('responses stay bounded and say what they leave out', () => {
  withSeededStore((store, dir) => {
    store.write({ path: 'hub', title: 'Regla común', subtitle: 'Alcance', tags: ['central'], content: 'Una línea.' });
    for (let i = 1; i <= 60; i++) {
      writeFileSync(join(dir, `lector-${i}.md`), serializeNote({
        title: `Consumidor ${i}`, subtitle: 'Integración', tags: ['lector'], related: ['hub'], body: `Texto ${i}.`,
      }));
    }

    const read = store.read({ path: 'hub', lines: 1 });
    assert.equal(read.match(/  <- /g).length, 5);
    assert.match(read, /… and 55 more \(pass allLinks: true/);
    assert.equal(store.read({ path: 'hub', allLinks: true }).match(/  <- /g).length, 60);

    // Paging visits every note exactly once, in each mode
    for (const args of [{ tags: ['lector'] }, { query: 'consumidor' }, { query: 'Consumidor', mode: 'exact' }]) {
      const first = store.search({ ...args, limit: 40 });
      assert.match(first, /40 of 60 hits  ·  offset=0  ·  next offset=40/);
      const second = store.search({ ...args, limit: 40, offset: 40 });
      assert.match(second, /20 of 60 hits  ·  offset=40  ·  mode/);
      assert.equal(new Set([...hitPaths(first), ...hitPaths(second)]).size, 60);
      assert.match(store.search({ ...args, offset: 60 }), /No results at offset 60\./);
    }

    const tree = store.browse();
    assert.match(tree, /50 of 64 entries  ·  offset=0  ·  next offset=50/);
    assert.match(store.browse({ offset: 50 }), /14 of 64 entries  ·  offset=50\n/);
  });
});

test('patch, move and delete keep unknown frontmatter of every rewritten note', () => {
  withSeededStore((store, dir) => {
    const file = join(dir, 'ucp/pago/token.md');
    writeFileSync(file, readFileSync(file, 'utf-8').replace('---\n', '---\nreviewers:\n  - ana\n'));
    const kept = () => assert.match(readFileSync(file, 'utf-8'), /\nreviewers:\n  - ana\n---\n/);

    store.patch({ path: 'ucp/pago/token', addTags: ['tokens'] });
    kept();
    store.move({ from: 'ucp/flujo/complete', to: 'ucp/cierre' });
    assert.match(readFileSync(file, 'utf-8'), /related: \[ucp\/cierre\]/);
    kept();
    store.remove({ path: 'ucp/cierre' });
    assert.doesNotMatch(readFileSync(file, 'utf-8'), /related:/);
    kept();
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
    assert.match(zeroLen, /2 of 5 hits/);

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

    // Related but distinct notes are saved with a link suggestion
    const createdDup = store.write({
      path: 'ucp/pago/google-token-v2',
      title: 'Caducidad del token en StoreFront',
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
