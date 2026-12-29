import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parseNote, serializeNote } from '../src/note.js';
import { MemoryStore } from '../src/store.js';

/** Paths of the hits, in order. */
function hitPaths(output) {
  return [...output.matchAll(/^(\S+)  ·  .*\(in: /gm)].map(m => m[1]);
}

function createProject(store, path) {
  store.write({ path, title: path, subtitle: 'Proyecto de prueba', tags: ['proyecto'], content: `Alcance ${path}.`, newProject: true });
}

function withSeededStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-search-'));
  const store = new MemoryStore(dir);
  try {
    for (const project of ['ucp', 'a_b', 'axb']) createProject(store, project);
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
    const metaHits = store.search({ query: 'payment', path: 'ucp' });
    assert.match(metaHits, /mode=fts  ·  scope=all/);
    assert.deepEqual(hitPaths(metaHits).sort(), ['ucp/pago', 'ucp/pago/token']);
    assert.doesNotMatch(metaHits, /L1:/);

    // 2. Accent-insensitive FTS ("configuracion" matches "Configuración" in subtitle)
    const accentHits = store.search({ query: 'configuracion', path: 'ucp' });
    assert.match(accentHits, /ucp\/pago\/token/);

    // 3. A rule written only in a body is found and quoted next to the metadata hits
    const googlePay = store.search({ query: 'Google Pay', path: 'ucp' });
    assert.deepEqual(hitPaths(googlePay), ['ucp/pago/token', 'ucp/pago']);
    assert.match(googlePay, /L1: Actualmente solo se soporta Google Pay en Estados Unidos\./);
    assert.match(store.search({ query: 'estados', scope: 'meta', path: 'ucp' }), /0 hits/);

    // 4. FTS reserved operators ("not and near") & punctuation-only ("#authorize") never crash
    const reservedRes = store.search({ query: 'not and near', path: 'ucp' });
    assert.match(reservedRes, /SEARCH/);

    const punctRes = store.search({ query: '#authorize', path: 'ucp' });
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
      path: 'ucp/ops/dashboard',
      title: 'Panel de ventas',
      subtitle: 'Seguimiento diario',
      tags: ['operaciones'],
      content: 'Evolución de las ventas por tienda.',
    });
    assert.deepEqual(hitPaths(store.search({ query: 'PAN', path: 'ucp' })), ['ucp/pago/token', 'ucp/ops/dashboard']);

    assert.deepEqual(
      hitPaths(store.search({ query: 'pagos', path: 'ucp' })).sort(),
      ['ucp/flujo/complete', 'ucp/pago', 'ucp/pago/token'],
    );
    assert.deepEqual(hitPaths(store.search({ query: 'validaciones', path: 'ucp' })).sort(), ['ucp/flujo/complete', 'ucp/pago/token']);

    const unknown = store.search({ query: 'crear un servicio de reembolsos', path: '*' });
    assert.match(unknown, /0 hits/);
    assert.match(unknown, /Missing terms \(in no note\): \[crear, servicio, reembolsos\]/);

    const partial = store.search({ query: 'reembolsos de la sesión', path: 'ucp' });
    assert.deepEqual(hitPaths(partial), ['ucp/flujo/complete']);
    assert.match(partial, /partial matches/);
    assert.match(partial, /Missing terms \(in no note of ucp\): \[reembolsos\]/);

    // Only filler words: still searched instead of failing
    assert.match(store.search({ query: 'de la', path: 'ucp' }), /SEARCH/);
  });
});

test('hits and reads show the parent domain note', () => {
  withSeededStore(store => {
    const hit = store.search({ query: 'credenciales', path: 'ucp' });
    assert.deepEqual(hitPaths(hit), ['ucp/pago/token']);
    assert.match(hit, /Domain rule: ucp\/pago  ·  Resumen del dominio de pago/);
    assert.match(store.read({ path: 'ucp/pago/token' }), /Domain rule: ucp\/pago  ·  /);

    // Not repeated when the domain note is already a hit, nor when it no longer applies
    assert.doesNotMatch(store.search({ query: 'payment', path: 'ucp' }), /Domain rule: ucp\/pago/);
    store.patch({ path: 'ucp/pago', status: 'superseded' });
    assert.doesNotMatch(store.search({ query: 'credenciales', path: 'ucp' }), /Domain rule: ucp\/pago/);
  });
});

test('superseded notes rank last and are marked in every mode', () => {
  withSeededStore(store => {
    store.patch({ path: 'ucp/pago', related: [] });
    store.patch({ path: 'ucp/pago/token', status: 'superseded', source: ['ADR-042'] });
    for (const args of [{ query: 'Google Pay' }, { query: 'Google Pay', mode: 'exact' }, { query: 'google.pay', mode: 'regex' }]) {
      const out = store.search({ ...args, path: 'ucp' });
      assert.deepEqual(hitPaths(out), ['ucp/pago', 'ucp/pago/token'], JSON.stringify(args));
      assert.match(out, /ucp\/pago\/token .*status=superseded/);
    }
    assert.match(store.read({ path: 'ucp/pago/token' }), /Status: superseded \(historical: do not apply\)\nSource: ADR-042/);
  });
});

test('write and patch reject historical targets even with force', () => {
  withSeededStore((store, dir) => {
    store.patch({ path: 'ucp/pago', status: 'superseded' });
    const path = 'ucp/flujo/complete';
    const file = join(dir, path + '.md');
    const original = readFileSync(file, 'utf8');
    const note = { title: 'Old link', subtitle: 'Invalid target', tags: ['test'], content: 'New body.' };
    const link = { related: ['ucp/pago.md'], force: true };
    const error = /^Error: TARGET_SUPERSEDED .*ucp\/pago/;
    assert.throws(() => store.write({ ...note, ...link, path: 'ucp/new' }), error);
    assert.throws(() => store.patch({ ...note, ...link, path }), error);
    assert.throws(() => store.patch({ path, ...link, append: 'Unsaved' }), error);
    assert.equal(existsSync(join(dir, 'ucp/new.md')), false);
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.deepEqual(store.index.getBacklinks('ucp/pago'), []);
  });
});

test('only active backlinks block superseding a note, including links from other projects to shared', () => {
  withSeededStore((store, dir) => {
    const path = 'shared/rule';
    const note = { path, title: 'Rule', subtitle: 'Shared rule', tags: ['test'], content: 'Original rule.' };
    store.write(note);
    for (const [from, status] of [['ucp/pago', 'draft'], ['a_b/nota', 'accepted'], ['axb/nota', undefined]]) {
      store.patch({ path: from, status, source: ['ADR-45'], related: [path] });
    }
    const file = join(dir, path + '.md');
    const original = readFileSync(file, 'utf8');
    const retire = { path, status: 'superseded', force: true };
    const error = /ACTIVE_BACKLINKS [^]*shared\/rule[^]*a_b\/nota[^]*axb\/nota[^]*ucp\/pago/;
    assert.throws(() => store.patch({ ...retire, append: 'Unsaved' }), error);
    assert.throws(() => store.patch({ ...retire, content: 'Unsaved' }), error);
    assert.equal(readFileSync(file, 'utf8'), original);

    store.patch({ path: 'ucp/pago', status: 'superseded' });
    store.patch({ path: 'a_b/nota', related: [] });
    assert.throws(() => store.patch(retire), /ACTIVE_BACKLINKS [^]*axb\/nota/);
    store.patch({ path: 'axb/nota', related: [] });
    store.patch({ path, status: 'superseded' });
    assert.throws(() => store.patch({ path: 'ucp/pago', status: 'draft' }), /TARGET_SUPERSEDED/);
    store.patch({ path: 'ucp/pago', status: 'draft', related: ['ucp/pago/token'] });
    assert.deepEqual(store.index.getBacklinks(path), []);
  });
});

test('moves cannot redirect active links to a historical note even after an external edit', () => {
  withSeededStore((store, dir) => {
    const from = 'ucp/flujo/complete';
    const to = 'ucp/legado';
    const file = join(dir, from + '.md');
    const historical = serializeNote({ ...parseNote(readFileSync(file, 'utf8')), status: 'superseded' });
    writeFileSync(file, historical);
    assert.throws(() => store.move({ from, to }), /ACTIVE_BACKLINKS [^]*ucp\/pago\/token/);
    assert.equal(readFileSync(file, 'utf8'), historical);
    assert.equal(existsSync(join(dir, to + '.md')), false);
    store.patch({ path: 'ucp/pago/token', related: [] });
    store.move({ from, to });
    assert.equal(store.index.getNote(to).status, 'superseded');
  });
});

test('writes and moves never replace a file by accident', () => {
  withSeededStore((store, dir) => {
    const note = { title: 'Plazo de devolución', subtitle: 'La web admite 30 días', tags: ['devoluciones'], content: 'Regla de plazo.' };
    const read = path => readFileSync(join(dir, path), 'utf-8');

    // Existing note, including calls from older clients.
    const before = read('ucp/pago.md');
    const source = read('a_b/nota.md');
    for (const options of [{}, { overwrite: true, force: true, confirmDistinct: true }]) {
      assert.throws(() => store.write({ ...note, path: 'ucp/pago', ...options }), /PATH_EXISTS "ucp\/pago" already exists.*NOT saved.*memory_patch/);
      assert.throws(() => store.move({ from: 'a_b/nota', to: 'ucp/pago', ...options }), /PATH_EXISTS.*already exists/);
    }
    assert.equal(read('ucp/pago.md'), before);
    assert.equal(read('a_b/nota.md'), source);

    // File that is not a valid note: rejected even with overwrite, both as write and as move target
    const legacy = '# Documento previo\nContenido anterior.';
    writeFileSync(join(dir, 'ucp/legado.md'), legacy);
    for (const overwrite of [false, true]) {
      assert.throws(() => store.write({ ...note, path: 'ucp/legado', overwrite }), /PATH_EXISTS.*not indexed.*Missing YAML/);
      assert.throws(() => store.move({ from: 'a_b/nota', to: 'ucp/legado', overwrite }), /PATH_EXISTS.*not indexed/);
    }
    assert.equal(read('ucp/legado.md'), legacy);
    assert.equal(existsSync(join(dir, 'a_b/nota.md')), true);

    // A case-only rename is not a collision with itself
    store.move({ from: 'axb/nota', to: 'axb/Nota' });
    assert.deepEqual(readdirSync(join(dir, 'axb')), ['Nota.md']);
  });
});

test('patch content replaces only the body, reindexes it and rejects conflicting or invalid edits', () => {
  withSeededStore((store, dir) => {
    const path = 'ucp/pago';
    const file = join(dir, path + '.md');
    const legacy = readFileSync(file, 'utf8').replace('---\n', '---\nowner: ana\nstatus: draft\nsource: ADR-42\n');
    writeFileSync(file, legacy);
    store.read({ path });
    const before = readFileSync(file, 'utf8');
    const content = '  Nueva regla.\r\nSegundo párrafo.  ';
    const replace = { path, content };
    for (const edit of [{ append: 'More' }, { oldText: 'Google', newText: 'Other' }]) {
      assert.throws(() => store.patch({ ...replace, ...edit, force: true }), /Choose one body edit/);
    }
    for (const edit of [{ newText: 'Alone' }, { oldText: 'Google' }]) {
      assert.throws(() => store.patch({ ...replace, ...edit }), /"oldText" and "newText" together/);
    }
    assert.throws(() => store.patch({ path, content: ' ', force: true }), /cannot be empty/);
    assert.throws(() => store.patch({ path, content: '```ts\nexport const x = 42;\n```' }), /Code is not allowed/);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.match(store.patch(replace), /^PATCHED ucp\/pago/);
    const after = parseNote(readFileSync(file, 'utf8'));
    assert.deepEqual(after, { ...parseNote(before), body: 'Nueva regla.\nSegundo párrafo.', updated: after.updated });
    assert.deepEqual(hitPaths(store.search({ path: 'ucp', query: 'Segundo párrafo' })), [path]);
    assert.deepEqual(hitPaths(store.search({ path: 'ucp', query: 'Actualmente solo se soporta', mode: 'exact' })), []);
    assert.deepEqual(store.index.getBacklinks('ucp/pago/token').map(n => n.path), [path]);
  });
});

test('duplicates are reported before saving', () => {
  withSeededStore((store, dir) => {
    createProject(store, 'dominio');
    const rule = {
      path: 'dominio/pagos/limite',
      title: 'Límite de reembolso',
      subtitle: 'La web admite reembolsos hasta 30 días',
      tags: ['pagos', 'reembolso'],
      content: 'Se admiten hasta 30 días después de la compra.',
    };
    store.write(rule);

    // Same content under another title and folder
    assert.throws(
      () => store.write({ ...rule, path: 'dominio/aparte/sitio', title: 'Ventana temporal', tags: ['varios'] }),
      /POSSIBLE_DUPLICATE "dominio\/aparte\/sitio" was NOT saved.*\n  - dominio\/pagos\/limite .*\(identical content\)/,
    );
    // Contradicting rule under the same title, singular or plural
    const contradiction = { ...rule, path: 'dominio/pagos/otro', title: 'Límites de reembolsos', content: 'Solo hasta 14 días.' };
    assert.throws(() => store.write(contradiction), /dominio\/pagos\/limite .*\(near-identical title\)/);
    assert.equal(existsSync(join(dir, 'dominio/pagos/otro.md')), false);
    assert.equal(existsSync(join(dir, 'dominio/aparte')), false);

    // Same generic title in unrelated folders is fine, and so is replacing a superseded rule
    store.write({ ...rule, path: 'dominio/envios/limite', tags: ['envios'], content: 'Límite de peso por paquete.' });
    assert.match(store.write({ ...contradiction, confirmDistinct: true }), /CREATED dominio\/pagos\/otro/);
    store.remove({ path: 'dominio/pagos/otro' });
    store.patch({ path: 'dominio/pagos/limite', status: 'superseded' });
    assert.match(store.write(contradiction), /CREATED dominio\/pagos\/otro/);
  });
});

test('responses stay bounded and say what they leave out', () => {
  withSeededStore((store, dir) => {
    store.write({ path: 'ucp/hub', title: 'Regla común', subtitle: 'Alcance', tags: ['central'], content: 'Una línea.' });
    for (let i = 1; i <= 60; i++) {
      writeFileSync(join(dir, `ucp/lector-${i}.md`), serializeNote({
        title: `Consumidor ${i}`, subtitle: 'Integración', tags: ['lector'], related: ['ucp/hub'], body: `Texto ${i}.`,
      }));
    }

    const read = store.read({ path: 'ucp/hub', lines: 1 });
    assert.equal(read.match(/  <- /g).length, 5);
    assert.match(read, /… and 55 more \(pass allLinks: true/);
    assert.equal(store.read({ path: 'ucp/hub', allLinks: true }).match(/  <- /g).length, 60);
    assert.throws(() => store.patch({ path: 'ucp/hub', status: 'superseded' }),
      /ACTIVE_BACKLINKS [^]*60 active[^]*55 more[^]*allLinks: true/);

    // Paging visits every note exactly once, in each mode
    for (const filter of [{ tags: ['lector'] }, { query: 'consumidor' }, { query: 'Consumidor', mode: 'exact' }]) {
      const args = { ...filter, path: 'ucp' };
      const first = store.search({ ...args, limit: 40 });
      assert.match(first, /40 of 60 hits  ·  offset=0  ·  next offset=40/);
      const second = store.search({ ...args, limit: 40, offset: 40 });
      assert.match(second, /20 of 60 hits  ·  offset=40  ·  mode/);
      assert.equal(new Set([...hitPaths(first), ...hitPaths(second)]).size, 60);
      assert.match(store.search({ ...args, offset: 60 }), /No results at offset 60\./);
    }

    // The project card, two folders, two notes and the 60 readers
    const tree = store.browse({ path: 'ucp' });
    assert.match(tree, /50 of 65 entries  ·  offset=0  ·  next offset=50/);
    assert.match(store.browse({ path: 'ucp', offset: 50 }), /15 of 65 entries  ·  offset=50\n/);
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
    const exactHit = store.search({ query: 'PaymentAdapter#authorize', mode: 'exact', path: 'ucp' });
    assert.match(exactHit, /1 hit  ·  mode=exact/);
    assert.match(exactHit, /ucp\/pago\/token/);

    const caseMiss = store.search({ query: 'paymentadapter#authorize', mode: 'exact', caseSensitive: true, path: 'ucp' });
    assert.match(caseMiss, /0 hits/);

    const regexHit = store.search({ query: 'CHECKOUTCA-\\d+', mode: 'regex', path: 'ucp' });
    assert.match(regexHit, /1 hit  ·  mode=regex/);
    assert.match(regexHit, /ucp\/flujo\/complete/);
    assert.match(regexHit, /L2: .*CHECKOUTCA-13989/);

    // Zero-length regex must not hang
    const zeroLen = store.search({ query: '^', mode: 'regex', limit: 2, path: '*' });
    assert.match(zeroLen, /2 of 8 hits/);

    // Invalid regex throws clean error
    assert.throws(() => store.search({ query: '[unclosed', mode: 'regex', path: 'ucp' }), /Invalid regular expression/);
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

test('several processes can open and write the same new memory at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-parallel-'));
  const script = `
    const { MemoryStore } = await import(process.argv[1]);
    const store = new MemoryStore(process.argv[2]);
    const id = process.argv[3];
    store.write({ path: 'shared/n' + id, title: 'Nota ' + id, subtitle: 'Paralela', tags: ['t' + id], content: 'Texto ' + id, confirmDistinct: true });
    store.close();
  `;
  try {
    const module = new URL('../src/store.js', import.meta.url).href;
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, module, dir, String(i)])));
    const store = new MemoryStore(dir);
    assert.match(store.browse({ path: 'shared' }), /TREE \/shared  ·  8 notes/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-heals when index.db is corrupted or files change externally on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-heal-'));
  let store = new MemoryStore(dir);
  try {
    createProject(store, 'domain');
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
    const searchOut = store.search({ query: 'inicial', path: 'domain' });
    assert.match(searchOut, /domain\/rule  ·  Regla inicial/);

    const browseOut = store.browse();
    assert.match(browseOut, /WARN  1 unindexed \.md file\(s\) with invalid frontmatter: domain\/stray\.md/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('automatically sets and preserves created/updated timestamps across write, patch and move', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-ts-'));
  const store = new MemoryStore(dir);
  try {
    createProject(store, 'ucp');
    store.write({
      path: 'ucp/target',
      title: 'Target note',
      subtitle: 'Linked from another note',
      tags: ['ucp'],
      content: 'Target body.',
    });
    store.write({
      path: 'ucp/rule',
      title: 'Rule with timestamps',
      subtitle: 'Created and updated are managed by the server',
      tags: ['ucp'],
      related: ['ucp/target'],
      content: 'Initial body.',
    });

    const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
    const ruleFile = join(dir, 'ucp/rule.md');
    const readRule = () => parseNote(readFileSync(ruleFile, 'utf8'));
    const { created: created1, updated: updated1 } = readRule();
    assert.match(created1, isoRe);
    assert.equal(updated1, created1);

    // Pin an older timestamp on disk to verify preservation without sleeping
    const oldCreated = '2025-01-10T08:00:00Z';
    const oldUpdated = '2025-02-15T09:30:00Z';
    writeFileSync(
      ruleFile,
      readFileSync(ruleFile, 'utf-8')
        .replace(`created: ${created1}`, `created: ${oldCreated}`)
        .replace(`updated: ${updated1}`, `updated: ${oldUpdated}`),
    );

    // Moving a related target rewrites links without altering created/updated
    store.move({ from: 'ucp/target', to: 'ucp/target-moved' });
    assert.equal(readRule().created, oldCreated);
    assert.equal(readRule().updated, oldUpdated);

    // Patching preserves created and updates updated
    store.patch({ path: 'ucp/rule', append: 'Extra detail.' });
    const { updated: updatedAfterPatch } = readRule();
    assert.equal(readRule().created, oldCreated);
    assert.match(updatedAfterPatch, isoRe);
    assert.notEqual(updatedAfterPatch, oldUpdated);

    // Replacing the body and title preserves created and refreshes updated
    writeFileSync(ruleFile, readFileSync(ruleFile, 'utf-8').replace(`updated: ${updatedAfterPatch}`, `updated: ${oldUpdated}`));
    store.patch({
      path: 'ucp/rule',
      title: 'Revised rule',
      content: 'Replaced body.',
    });
    assert.equal(readRule().title, 'Revised rule');
    assert.equal(readRule().body, 'Replaced body.');
    assert.deepEqual(readRule().related, ['ucp/target-moved']);
    assert.equal(readRule().created, oldCreated);
    assert.match(readRule().updated, isoRe);
    assert.notEqual(readRule().updated, oldUpdated);

    // Legacy valid note without dates gains estimated dates on first read
    const legacyFile = join(dir, 'ucp', 'legacy.md');
    writeFileSync(legacyFile, serializeNote({
      title: 'Legacy note',
      subtitle: 'Written before timestamps existed',
      tags: ['ucp'],
      body: 'Old body.',
    }));
    assert.match(store.read({ path: 'ucp/legacy' }), /NEEDS VERIFICATION/);
    assert.equal(parseNote(readFileSync(legacyFile, 'utf8')).createdEstimated, true);
    store.patch({ path: 'ucp/legacy', append: 'Now tracked.' });
    const repaired = parseNote(readFileSync(legacyFile, 'utf8'));
    assert.match(repaired.created, isoRe);
    assert.match(repaired.updated, isoRe);
    assert.equal(repaired.createdEstimated, true);
    assert.equal(repaired.pendingReview, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
