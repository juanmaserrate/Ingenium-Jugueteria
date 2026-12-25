// Pruebas del costo real de una venta de Mercado Libre. Correr: npm test (desde backend/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commissionOf, mlCostMetaFrom } from '../src/mercadolibre/saleCostsPure.js';

test('la comisión viene por unidad: se multiplica por la cantidad', () => {
  assert.equal(commissionOf([{ sale_fee: 6795.2, quantity: 3 }, { sale_fee: 100.555, quantity: 1 }]), 20486.16);
  assert.equal(commissionOf([{ sale_fee: 0, quantity: 2 }]), 0);
  assert.equal(commissionOf(null), 0);
});

test('el costo guardado suma comisión y envío a cargo del vendedor', () => {
  const m = mlCostMetaFrom({ commission: 27140, shipSeller: 10308, installments: 6 }, 118000, new Date('2026-12-20T15:00:00Z'));
  assert.equal(m.costAmount, 37448);
  assert.equal(m.commissionPct, 23);
  assert.equal(m.shippingAmount, 10308);
  assert.equal(m.shippingPct, 8.74);
  assert.equal(m.costPct, 31.74);
  assert.equal(m.installments, 6);
  assert.equal(m.shippingKnown, true);
  assert.equal(m.creditDate, '2026-12-20T15:00:00.000Z');
  assert.ok(m.feesAt);
});

test('sin dato de envío queda en 0 y marcado como no leído; conserva la fecha de acreditación anterior', () => {
  const m = mlCostMetaFrom({ commission: 5000, shipSeller: null }, 20000, new Date(), { creditDate: '2026-12-01T00:00:00.000Z' });
  assert.equal(m.costAmount, 5000); assert.equal(m.shippingAmount, 0); assert.equal(m.shippingKnown, false);
  assert.equal(m.creditDate, '2026-12-01T00:00:00.000Z');
  assert.equal(m.installments, 1);
});
