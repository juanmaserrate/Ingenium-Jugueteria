// Pruebas de la lógica pura de señas. Correr: npm test (desde backend/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { senaLeftover, allocateSenas, splitSenaItems } from '../src/services/senaMath.js';

test('seña igual o menor que la venta: no sobra nada', () => {
  assert.equal(senaLeftover(20000, 20000), 0);
  assert.deepEqual(allocateSenas(50000, [20000]), [{ applied: 20000, leftover: 0 }]);
});

test('seña mayor que la venta: se aplica el total y sobra la diferencia', () => {
  assert.equal(senaLeftover(20000, 15000), 5000);
  assert.deepEqual(allocateSenas(15000, [20000]), [{ applied: 15000, leftover: 5000 }]);
});

test('dos señas: la primera cubre lo que puede y la segunda el resto', () => {
  assert.deepEqual(allocateSenas(25000, [20000, 10000]), [
    { applied: 20000, leftover: 0 },
    { applied: 5000, leftover: 5000 },
  ]);
});

test('con un vale aplicado antes, la seña solo cubre lo que queda', () => {
  assert.deepEqual(allocateSenas(30000, [20000], 15000), [{ applied: 15000, leftover: 5000 }]);
});

test('venta ya cubierta: la seña sobra entera', () => {
  assert.deepEqual(allocateSenas(10000, [8000], 10000), [{ applied: 0, leftover: 8000 }]);
});

test('centavos: no inventa sobrantes por coma flotante', () => {
  assert.equal(senaLeftover(0.3, 0.1 + 0.2), 0);
  assert.deepEqual(allocateSenas(1999.99, [2000]), [{ applied: 1999.99, leftover: 0 }]);
  assert.equal(senaLeftover(2000, 1999.5), 0.5);
});

// ===== Productos señados: qué se vende y qué vuelve al stock =====
const it = (id: string, variantId: string, qty: number, branchId = 'br_lomas', status = 'reserved', senaId = 's1') =>
  ({ id, senaId, variantId, qty, branchId, status, name: variantId, transferId: status === 'in_transfer' ? 't1' : null });
const brief = (r: ReturnType<typeof splitSenaItems>) => r.map((x) => [x.itemId, x.soldQty, x.returnQty]);

test('seña con productos: se lleva todo lo señado, no vuelve nada', () => {
  const r = splitSenaItems([it('a', 'v1', 2), it('b', 'v2', 1)], [{ variantId: 'v1', qty: 2 }, { variantId: 'v2', qty: 1 }, { variantId: 'v9', qty: 3 }], 'br_lomas');
  assert.deepEqual(brief(r), [['a', 2, 0], ['b', 1, 0]]);
});

test('seña con productos: cambió el producto, lo señado vuelve entero', () => {
  const r = splitSenaItems([it('a', 'v1', 1)], [{ variantId: 'v9', qty: 1 }], 'br_lomas');
  assert.deepEqual(brief(r), [['a', 0, 1]]);
});

test('seña con productos: señó 2 y lleva 1, vuelve la que sobra', () => {
  const r = splitSenaItems([it('a', 'v1', 2)], [{ variantId: 'v1', qty: 1 }], 'br_lomas');
  assert.deepEqual(brief(r), [['a', 1, 1]]);
});

test('seña con productos: dos señas con el mismo producto se reparten lo vendido', () => {
  const r = splitSenaItems([it('a', 'v1', 1, 'br_lomas', 'reserved', 's1'), it('b', 'v1', 2, 'br_lomas', 'reserved', 's2')], [{ variantId: 'v1', qty: 2 }], 'br_lomas');
  assert.deepEqual(brief(r), [['a', 1, 0], ['b', 1, 1]]);
});

test('seña con productos: lo que está en otra sucursal o en camino vuelve aunque esté en la venta', () => {
  const r = splitSenaItems([it('a', 'v1', 1, 'br_banfield'), it('b', 'v2', 1, 'br_banfield', 'in_transfer')], [{ variantId: 'v1', qty: 1 }, { variantId: 'v2', qty: 1 }], 'br_lomas');
  assert.deepEqual(brief(r), [['a', 0, 1], ['b', 0, 1]]);
});

test('seña con productos: lo ya vendido o liberado no se vuelve a contar', () => {
  const r = splitSenaItems([it('a', 'v1', 1, 'br_lomas', 'sold'), it('b', 'v1', 1, 'br_lomas', 'released')], [{ variantId: 'v1', qty: 1 }], 'br_lomas');
  assert.deepEqual(brief(r), []);
});
