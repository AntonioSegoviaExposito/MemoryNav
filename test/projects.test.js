import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../src/store.js';

/** Paths of the hits, in order. */
function hitPaths(output) {
  return [...output.matchAll(/^(\S+)  ·  .*\(in: /gm)].map(m => m[1]);
}

/** Two projects with contradicting rules, plus shared ones. */
function withProjects(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-projects-'));
  const store = new MemoryStore(dir);
  const save = (path, title, subtitle, extra = {}) =>
    store.write({ path, title, subtitle, tags: ['regla', 'plazos'], content: `Detalle de ${path}.`, ...extra });
  try {
    save('ucp', 'UCP', 'Compra por agentes; repositorio ecommucp', { newProject: true });
    save('tienda', 'Tienda', 'Web para clientes; repositorio storefront-web', { newProject: true });
    save('shared/http/espera', 'Tiempo de espera HTTP', 'Las llamadas salientes esperan 10 segundos');
    save('ucp/pago/reembolso', 'Plazo de reembolso', 'Hasta 14 días tras la compra');
    save('ucp/sesion', 'Caducidad del token', 'El token caduca a los 15 minutos', { related: ['shared/http/espera'] });
    save('tienda/pago/reembolso', 'Plazo de reembolso', 'Hasta 30 días tras la entrega');
    save('tienda/espera', 'Espera de la pasarela', 'La pasarela responde en 3 segundos', { related: ['shared/http/espera'] });
    return fn(store, dir, save);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a search never shows notes of another project unless it asks for all of them', () => {
  withProjects(store => {
    for (const args of [{ query: 'reembolso' }, { query: 'Plazo de reembolso', mode: 'exact' }, { query: 'reembols.', mode: 'regex' }, { tags: ['regla'], query: 'reembolso' }]) {
      assert.deepEqual(hitPaths(store.search({ ...args, path: 'ucp' })), ['ucp/pago/reembolso'], JSON.stringify(args));
      assert.deepEqual(hitPaths(store.search({ ...args, path: 'tienda' })), ['tienda/pago/reembolso'], JSON.stringify(args));
    }

    // Documented only in the other project: says so without revealing it
    const absent = store.search({ query: 'caducidad token', path: 'tienda' });
    assert.match(absent, /0 hits/);
    assert.match(absent, /No matching notes in "tienda"/);
    assert.doesNotMatch(absent, /ucp/);

    const all = store.search({ query: 'reembolso', path: '*' });
    assert.deepEqual(hitPaths(all).sort(), ['tienda/pago/reembolso', 'ucp/pago/reembolso']);
    assert.match(all, /applies only to the project that starts its path/);

    // Missing or mistyped project: lists the valid ones
    assert.throws(() => store.search({ query: 'reembolso' }), /PROJECT_REQUIRED[^]*  tienda — Web para clientes[^]*  ucp — [^]*  shared — /);
    assert.throws(() => store.search({ query: 'reembolso', path: 'upc/pago' }), /UNKNOWN_PROJECT "upc"[^]*  ucp — /);
  });
});

test('shared rules come in their own section and never hide the project', () => {
  withProjects((store, _dir, save) => {
    // Every term matches in shared/, only one in the project: both are shown, project first
    const both = store.search({ query: 'espera HTTP', path: 'tienda' });
    assert.deepEqual(hitPaths(both), ['tienda/espera', 'shared/http/espera']);
    assert.match(both, /SHARED  ·  1 hit  ·  .*a note of "tienda", the project wins/);

    const onlyShared = store.search({ query: 'espera HTTP', path: 'ucp' });
    assert.match(onlyShared, /No matching notes in "ucp"/);
    assert.deepEqual(hitPaths(onlyShared), ['shared/http/espera']);

    // Partial shared matches are announced as such
    assert.match(store.search({ query: 'espera inexistente', path: 'ucp' }), /SHARED  ·  1 hit[^\n]*\nNote: partial matches/);
    assert.doesNotMatch(onlyShared, /partial matches/);

    // A partial shared match adds nothing to a full match of the project
    assert.deepEqual(hitPaths(store.search({ query: 'espera pasarela', path: 'tienda' })), ['tienda/espera']);
    // Not repeated in later pages nor when shared/ itself is searched
    assert.doesNotMatch(store.search({ query: 'espera', path: 'tienda', offset: 1 }), /SHARED/);
    assert.deepEqual(hitPaths(store.search({ query: 'espera', path: 'shared' })), ['shared/http/espera']);

    for (let i = 1; i <= 6; i++) save(`shared/lote/n${i}`, `Bloque ${i} número${i}`, `Espera de lote ${i}`, { confirmDistinct: true });
    const many = store.search({ query: 'espera', path: 'ucp' });
    assert.equal(hitPaths(many).length, 5);
    assert.match(many, /search with path: "shared" for the other 2/);
  });
});

test('projects are created on purpose and never by a typo', () => {
  withProjects((store, dir, save) => {
    assert.throws(() => save('upc/pago/medios', 'Medios', 'Solo Google Pay'), /UNKNOWN_PROJECT "upc"[^]*newProject: true/);
    assert.throws(() => save('medios', 'Medios', 'Solo Google Pay'), /NEW_PROJECT "medios" was NOT saved/);
    assert.throws(() => save('app/push', 'Avisos', 'Cada 30 minutos', { newProject: true }), /UNKNOWN_PROJECT "app"/);
    assert.throws(() => save('Shared', 'Comunes', 'Reglas', { newProject: true }), /"Shared" is reserved/);
    // Same project in another letter case, a separate folder only on some disks
    assert.throws(() => store.search({ query: 'token', path: 'UCP' }), /UNKNOWN_PROJECT "UCP"/);
    assert.equal(existsSync(join(dir, 'upc')) || existsSync(join(dir, 'medios.md')) || existsSync(join(dir, 'app')), false);

    save('app', 'App', 'Android e iOS; repositorio app-movil', { newProject: true });
    assert.match(save('app/push', 'Avisos', 'Cada 30 minutos'), /CREATED app\/push/);
    assert.match(store.search({ query: 'avisos', path: 'app' }), /Domain rule: app  ·  App — Android e iOS/);
  });
});

test('duplicates are judged inside the project', () => {
  withProjects((store, _dir, save) => {
    // Same title and tags as the note of another project, even with the same text
    save('tienda/sesion', 'Caducidad del token', 'El token caduca a los 60 minutos', { content: 'Detalle de ucp/sesion.' });
    // A project may override a shared rule, but not copy it
    assert.match(save('ucp/http', 'Tiempo de espera HTTP', 'Las llamadas salientes esperan 2 segundos'), /CREATED ucp\/http[^]*  - shared\/http\/espera/);
    assert.throws(
      () => save('tienda/http', 'Otra cosa', 'Copia', { content: 'Detalle de shared/http/espera.' }),
      /POSSIBLE_DUPLICATE[^]*shared\/http\/espera .*identical content/,
    );
    assert.throws(() => save('ucp/pago/plazo', 'Plazos de reembolsos', 'Hasta 20 días'), /POSSIBLE_DUPLICATE[^]*ucp\/pago\/reembolso/);
  });
});

test('links stay inside the project or point to shared rules', () => {
  withProjects(store => {
    assert.throws(() => store.patch({ path: 'ucp/sesion', related: ['tienda/espera'] }), /belongs to another project/);
    assert.throws(() => store.patch({ path: 'shared/http/espera', related: ['ucp/sesion'] }), /belongs to another project/);

    // A shared note says who uses it without showing the rules of each project
    const shared = store.read({ path: 'shared/http/espera' });
    assert.match(shared, /Used by: tienda \(1\), ucp \(1\)/);
    assert.doesNotMatch(shared, /15 minutos|3 segundos/);
    assert.match(store.read({ path: 'shared/http/espera', allLinks: true }), /  <- ucp\/sesion  ·  /);

    // Suggestions for a wrong path do not come from another project
    assert.throws(() => store.read({ path: 'tienda/token' }), err => /not found/.test(err.message) && !/ucp/.test(err.message));
    assert.throws(() => store.read({ path: 'ucp/token' }), /Closest notes:\n  - ucp\/sesion/);
  });
});

test('moves and deletes keep projects whole', () => {
  withProjects((store, dir) => {
    store.patch({ path: 'ucp/sesion', related: ['ucp/pago/reembolso', 'ucp'] });

    // Moving one end of a link to another project is rejected, in both directions
    for (const [from, to] of [['ucp/sesion', 'tienda/sesion'], ['ucp/pago', 'tienda/ucp-pago']]) {
      assert.throws(() => store.move({ from, to }), /CROSS_PROJECT_LINKS Nothing was moved[^]*  ucp\/sesion -> ucp\/pago\/reembolso/);
    }
    assert.throws(() => store.move({ from: 'ucp/sesion', to: 'nuevo/sesion' }), /UNKNOWN_PROJECT "nuevo"/);
    assert.throws(() => store.move({ from: 'ucp/sesion', to: 'sesion' }), /would be the card of a project/);
    assert.throws(() => store.move({ from: 'ucp', to: 'tienda/ucp', kind: 'note' }), /card of a project with notes/);
    assert.throws(() => store.remove({ path: 'ucp' }), /card of a project with 2 note\(s\) and 0 unindexed/);
    assert.equal(existsSync(join(dir, 'ucp/sesion.md')) && existsSync(join(dir, 'ucp.md')), true);

    // Links to shared rules do not hold a note back
    store.move({ from: 'tienda/espera', to: 'ucp/espera' });

    // Renaming moves the card, the folder and the links together
    assert.throws(() => store.move({ from: 'ucp', to: 'tienda' }), /"tienda" is already taken on disk/);
    assert.throws(() => store.move({ from: 'ucp', to: 'shared' }), /reserved/);
    assert.match(store.move({ from: 'ucp', to: 'checkout' }), /MOVED PROJECT ucp -> checkout  ·  4 note\(s\)/);
    assert.equal(existsSync(join(dir, 'ucp')) || existsSync(join(dir, 'ucp.md')), false);
    assert.match(readFileSync(join(dir, 'checkout/sesion.md'), 'utf-8'), /related: \[checkout\/pago\/reembolso, checkout\]/);
    assert.deepEqual(hitPaths(store.search({ query: 'reembolso', path: 'checkout' })), ['checkout/pago/reembolso']);
  });
});

test('files edited by hand do not lose their project', () => {
  withProjects((store, dir, save) => {
    // A card is kept while its folder has files, even those that are not valid notes
    save('app', 'App', 'Android e iOS', { newProject: true });
    save('app/push', 'Avisos', 'Cada 30 minutos');
    writeFileSync(join(dir, 'app/push.md'), 'Sin cabecera');
    assert.throws(() => store.remove({ path: 'app' }), /0 note\(s\) and 1 unindexed/);

    // A damaged card is reported as damaged, not as a missing project
    writeFileSync(join(dir, 'ucp.md'), 'Sin cabecera');
    for (const run of [() => store.search({ query: 'token', path: 'ucp' }), () => save('ucp/otra', 'Otra', 'Regla')]) {
      assert.throws(run, /card of project "ucp" is damaged: fix "ucp\.md" on disk \(Missing YAML/);
    }
  });
});
