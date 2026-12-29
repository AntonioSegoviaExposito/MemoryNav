import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectCode, LIMITS } from '../src/guardrails.js';
import { normalizeTags, parseNote, serializeNote } from '../src/note.js';
import { normalizeNotePath, resolveSafePath } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';

function withTempStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-nav-guard-'));
  const store = new MemoryStore(dir);
  try {
    store.write({ path: 'ucp', title: 'UCP', subtitle: 'Proyecto de prueba', tags: ['proyecto'], content: 'Alcance.', newProject: true });
    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('path normalization & traversal/symlink protection', () => {
  assert.equal(normalizeNotePath('/ucp/pago/token.md'), 'ucp/pago/token');
  assert.equal(normalizeNotePath('ucp\\pago\\token'), 'ucp/pago/token');

  assert.throws(() => normalizeNotePath(''), /cannot be empty/);
  assert.throws(() => normalizeNotePath('../secret'), /traversal/);
  assert.throws(() => normalizeNotePath('ucp/../../secret'), /traversal/);
  assert.throws(() => normalizeNotePath('.memory-nav/index'), /hidden/);
  assert.throws(() => normalizeNotePath('ucp/.git/config'), /hidden/);
  assert.throws(() => normalizeNotePath('ucp//token'), /empty path segment/);
  assert.throws(() => normalizeNotePath('ucp/bad:name'), /forbidden/);

  const root = mkdtempSync(join(tmpdir(), 'memory-nav-sym-'));
  const outside = mkdtempSync(join(tmpdir(), 'memory-nav-out-'));
  try {
    writeFileSync(join(outside, 'leak.md'), 'secret');
    symlinkSync(outside, join(root, 'escape'));
    assert.throws(() => resolveSafePath(root, 'escape/leak.md'), /Symlinks are not allowed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('tag normalization & frontmatter round-trip with special characters', () => {
  assert.deepEqual(
    normalizeTags(['#Google Pay', 'Configuración_UCP', 'google-pay', '  PAGOS!! ']),
    ['google-pay', 'configuracion-ucp', 'pagos'],
  );

  const raw = serializeNote({
    title: 'Checkout: "Guest" & Billing — Flow',
    subtitle: 'Validación de dirección: StoreFront -> Core [v2]',
    tags: ['UCP', 'Guest Billing'],
    related: ['ucp/envio/direccion.md'],
    body: 'Regla principal con `AddressService#validate`.\n\nSegunda línea.',
  });

  const parsed = parseNote(raw);
  assert.equal(parsed.title, 'Checkout: "Guest" & Billing — Flow');
  assert.equal(parsed.subtitle, 'Validación de dirección: StoreFront -> Core [v2]');
  assert.deepEqual(parsed.tags, ['ucp', 'guest-billing']);
  assert.deepEqual(parsed.related, ['ucp/envio/direccion']);
  assert.equal(parsed.body, 'Regla principal con `AddressService#validate`.\n\nSegunda línea.');

  assert.throws(() => parseNote('# Legacy note without frontmatter\nHello'), /Missing YAML frontmatter/);
});

test('code detector blocks programming code and allows prose, inline symbols & diagrams', () => {
  // Allowed cases
  assert.equal(
    detectCode([
      'El servicio `TotalsService#buildTotals` reexpone el tax calculado por Core.',
      'Import costs are calculated in Worldwide.',
      'Select a delivery option from the list before payment.',
      '',
      '```text',
      'Google -> Janus /za/ucp -> ECOMMUCP -> Checkout Core',
      '```',
      '',
      '```mermaid',
      'classDiagram',
      '  class Order {',
      '    +complete()',
      '  }',
      '```',
    ].join('\n')),
    null,
  );

  // Blocked fenced languages
  assert.match(detectCode('Texto\n```javascript\nconst a = 1;\n```')?.detail ?? '', /fenced "javascript"/);
  assert.match(detectCode('```java\npublic class Foo {}\n```')?.detail ?? '', /fenced "java"/);
  assert.match(detectCode('```sql\nselect * from orders;\n```')?.detail ?? '', /fenced "sql"/);

  // Blocked unfenced / unlabeled code
  assert.ok(detectCode('import { readFile } from "node:fs";'));
  assert.ok(detectCode('public class PaymentValidator {\n  private final Client c;\n}'));
  assert.ok(detectCode('const totalAmount = items.length;'));
  assert.ok(detectCode('def compute_shipping(cart):\n  pass'));
  assert.ok(detectCode('SELECT order_id, total FROM checkout_orders WHERE state = 1'));
  assert.ok(detectCode('```text\nconst sneak = require("fs");\n```'));
  assert.ok(detectCode('a = 1;\nb = 2;\nc = 3;'));
  assert.ok(detectCode('select id from orders;'));
  assert.ok(detectCode('select o.id, count(*) as total from orders o where o.state = 1'));
  assert.ok(detectCode('delete from orders where id = 3'));

  // Prose that only looks like code
  assert.equal(detectCode('Si paga hoy;\nsi cancela mañana;\nsi devuelve después;'), null);
  assert.equal(detectCode('Select the item from inventory;\nUpdate the order set by the customer.\nDelete from the cart what is out of stock.'), null);
});

test('frontmatter keeps unknown fields verbatim and validates status', () => {
  const raw = [
    '---',
    'title: Regla',
    'owner:',
    '  team: pagos',
    '  contacts:',
    '    - ana',
    'subtitle: Ámbito de la regla',
    '# revisar en enero',
    'tags:',
    '  - pagos',
    'source: ADR-045',
    'status: Accepted',
    '---',
    'Cuerpo.',
  ].join('\n');
  const note = parseNote(raw);
  assert.equal(note.status, 'accepted');
  assert.deepEqual(note.source, ['ADR-045']);
  assert.equal(note.extra, 'owner:\n  team: pagos\n  contacts:\n    - ana\n# revisar en enero');
  assert.deepEqual(parseNote(serializeNote(note)), note);

  assert.throws(() => parseNote(raw.replace('Accepted', 'done')), /Invalid status "done"/);
});

test('write guardrails block oversized body, code, and metadata limits unless force=true', () => {
  withTempStore((store, dir) => {
    // 1. Oversized body (> 10,000 chars) does NOT save
    const huge = 'Regla importante de negocio. '.repeat(400); // > 11,000 chars
    assert.ok(huge.length > LIMITS.MAX_BODY_CHARS);

    assert.throws(
      () =>
        store.write({
          path: 'ucp/huge',
          title: 'Nota gigante',
          subtitle: 'Supera el límite de caracteres',
          tags: ['ucp'],
          content: huge,
        }),
      /exceeds the 10000 character limit.*NOT saved.*Summarize.*force: true/,
    );
    assert.equal(existsSync(join(dir, 'ucp/huge.md')), false);

    // Force saves it with warning
    const forcedSize = store.write({
      path: 'ucp/huge',
      title: 'Nota gigante',
      subtitle: 'Supera el límite de caracteres',
      tags: ['ucp'],
      content: huge,
      force: true,
    });
    assert.match(forcedSize, /CREATED ucp\/huge/);
    assert.match(forcedSize, /WARN saved with force=true/);
    assert.equal(existsSync(join(dir, 'ucp/huge.md')), true);

    // 2. Code in note does NOT save unless force=true
    assert.throws(
      () =>
        store.write({
          path: 'ucp/with-code',
          title: 'Validación',
          subtitle: 'Contiene código fuente',
          tags: ['ucp'],
          content: 'Ejemplo:\n```ts\nexport const x = 42;\n```',
        }),
      /Code is not allowed in notes.*NOT saved.*force: true/,
    );
    assert.equal(existsSync(join(dir, 'ucp/with-code.md')), false);

    const forcedCode = store.write({
      path: 'ucp/with-code',
      title: 'Validación',
      subtitle: 'Contiene código fuente',
      tags: ['ucp'],
      content: 'Ejemplo:\n```ts\nexport const x = 42;\n```',
      force: true,
    });
    assert.match(forcedCode, /WARN saved with force=true: code check bypassed/);

    // The exception stays visible to later readers until the note complies
    assert.match(store.read({ path: 'ucp/with-code' }), /Forced: saved over the guardrails \(code check bypassed/);
    store.patch({ path: 'ucp/with-code', oldText: '```ts\nexport const x = 42;\n```', newText: 'el valor es 42.' });
    assert.doesNotMatch(store.read({ path: 'ucp/with-code' }), /Forced:/);

    // 3. Metadata limits (title, subtitle, tags, related) blocked by default, allowed with force=true
    assert.throws(
      () =>
        store.write({
          path: 'ucp/meta-limits',
          title: 'T'.repeat(LIMITS.MAX_TITLE_CHARS + 5),
          subtitle: 'S'.repeat(LIMITS.MAX_SUBTITLE_CHARS + 5),
          tags: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'],
          content: 'Cuerpo limpio de texto.',
        }),
      /Title length.*Subtitle length.*Tag count/s,
    );

    const forcedMeta = store.write({
      path: 'ucp/meta-limits',
      title: 'T'.repeat(LIMITS.MAX_TITLE_CHARS + 5),
      subtitle: 'S'.repeat(LIMITS.MAX_SUBTITLE_CHARS + 5),
      tags: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'],
      content: 'Cuerpo limpio de texto.',
      force: true,
    });
    assert.match(forcedMeta, /WARN saved with force=true/);

    // 4. Hard invariants cannot be bypassed even with force=true
    assert.throws(
      () =>
        store.write({
          path: 'ucp/empty-title',
          title: '   ',
          subtitle: 'Subtítulo válido',
          tags: ['ucp'],
          content: 'Texto válido.',
          force: true,
        }),
      /title.*required/i,
    );
    assert.throws(
      () =>
        store.write({
          path: 'ucp/self-link',
          title: 'Self',
          subtitle: 'Apunta a sí misma',
          tags: ['ucp'],
          related: ['ucp/self-link'],
          content: 'Texto válido.',
          force: true,
        }),
      /cannot reference the note itself/,
    );
    assert.throws(
      () =>
        store.write({
          path: 'ucp/dangling-link',
          title: 'Dangling',
          subtitle: 'Apunta a nota inexistente',
          tags: ['ucp'],
          related: ['ucp/nope'],
          content: 'Texto válido.',
          force: true,
        }),
      /Related note "ucp\/nope" does not exist/,
    );
  });
});
