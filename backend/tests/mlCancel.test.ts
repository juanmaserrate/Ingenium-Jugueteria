// Pruebas de las cancelaciones de Mercado Libre a decidir. Correr: npm test (desde backend/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldByVariant, planDecision, reviewStatus, type CancelReview, type CancelLine } from '../src/services/mlCancelMath.js';

const line = (id: string, variantId: string | null, qty: number, decided = false): CancelLine => ({
  id, variantId, name: 'P', variant: null, code: null, title: null, qty, unitPrice: 100,
  decision: decided ? { restoreQty: qty, discardQty: 0, branchId: null, at: '', userId: null, userName: null, applied: 0 } : null,
});
const review = (assigned: boolean, lines: CancelLine[]): CancelReview => ({
  id: '1', mlOrderId: '1', number: null, customerName: 'x', total: 0, orderDate: null, cancelledAt: '2026-12-22T00:00:00Z',
  assigned, branchId: assigned ? 'br_lomas' : null, saleId: null, saleNumber: null, status: 'pending', lines,
});

test('apartado: solo órdenes sin asignar y líneas sin decidir', () => {
  const held = heldByVariant([
    review(false, [line('l1', 'a', 2), line('l2', 'b', 1, true), line('l3', null, 5)]),
    review(false, [line('l1', 'a', 1)]),
    review(true, [line('l1', 'a', 9)]),
  ]);
  assert.deepEqual([...held], [['a', 3]]);
});

test('ya era venta: lo que volvió se suma a la sucursal de la venta; si vuelven menos, el resto queda esperando', () => {
  const r = review(true, [line('l1', 'a', 3)]);
  const p = planDecision(r, 'l1', { restoreQty: 2 });
  assert.deepEqual(p.move, { variantId: 'a', branchId: 'br_lomas', delta: 2 });
  assert.equal(p.remaining, 1);
  assert.equal(planDecision(r, 'l1', { restoreQty: 3 }).remaining, 0);
});

test('sin asignar: marcar que volvió no mueve stock (solo libera lo apartado)', () => {
  const r = review(false, [line('l1', 'a', 2)]);
  assert.equal(planDecision(r, 'l1', { restoreQty: 2 }).move, null);
});

test('solo se marca lo que volvió: no hay "no volvió", ni dos veces, ni de más, ni sin vincular', () => {
  const r = review(true, [line('l1', 'a', 1, true), line('l2', 'b', 1), line('l3', null, 1)]);
  assert.throws(() => planDecision(r, 'l2', { restoreQty: 0 }), /entre 1 y 1/);
  assert.throws(() => planDecision(r, 'l1', { restoreQty: 1 }), /ya se marcó/);
  assert.throws(() => planDecision(r, 'l2', { restoreQty: 2 }), /entre 1 y 1/);
  assert.throws(() => planDecision(r, 'l3', { restoreQty: 1 }), /vinculado/);
  assert.throws(() => planDecision(r, 'zz', { restoreQty: 1 }), /no encontrado/);
});

test('la cancelación queda resuelta cuando no quedan productos del sistema sin decidir', () => {
  assert.equal(reviewStatus(review(true, [line('l1', 'a', 1), line('l2', null, 1)])), 'pending');
  assert.equal(reviewStatus(review(true, [line('l1', 'a', 1, true), line('l2', null, 1)])), 'done');
});

test('Tienda Nube: unidades que se sacaron de una orden al editarla', async () => {
  const { removedUnits } = await import('../src/services/mlCancelMath.js');
  const before = [{ tnVariantId: '1', qty: 2, unitPrice: 100, productName: 'A' }, { tnVariantId: '2', qty: 1, unitPrice: 50, productName: 'B' }, { tnVariantId: '3', qty: 1, unitPrice: 10, productName: 'C' }];
  const after = [{ tnVariantId: '1', qty: 1, unitPrice: 100 }, { tnVariantId: '3', qty: 4, unitPrice: 10 }, { tnVariantId: '9', qty: 1, unitPrice: 5 }];
  assert.deepEqual(removedUnits(before, after).map((r) => [r.tnVariantId, r.qty, r.productName]), [['1', 1, 'A'], ['2', 1, 'B']]);
  assert.deepEqual(removedUnits(before, before), []);
  assert.deepEqual(removedUnits(null, after), []);
});
