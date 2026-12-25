// Prueba de punta a punta de las cancelaciones de Mercado Libre "a decidir" contra una base
// de PRUEBA. Uso: DATABASE_URL=<base de prueba> npx tsx scripts/ml-cancel-flow-check.ts
// Se niega a correr si la base no es local (no se ejecuta nunca contra producción).
import assert from 'node:assert/strict';

const url = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(url)) { console.error('Solo contra una base local de prueba'); process.exit(1); }

const { prisma } = await import('../src/db.js');
const { runSeed } = await import('../src/scripts/seed.js');
const { confirmSale } = await import('../src/services/sales.js');
const { computeMlStockForVariant, computeTnStockForVariant } = await import('../src/services/stock.js');
const { handleMlOrderCancelled } = await import('../src/mercadolibre/webhooks.js');
const { listCancelReviews, countPendingCancelReviews, decideCancelLine } = await import('../src/services/mlCancelReview.js');
const { ML_CANCEL_COLLECTION } = await import('../src/services/mlCancelStore.js');

await runSeed();
const L = 'br_lomas', B = 'br_banfield';
const qty = async (v: string, b: string) => (await prisma.stock.findUnique({ where: { id: `${v}|${b}` } }))?.qty ?? 0;
const expectErr = async (p: Promise<any>, re: RegExp, label: string) => {
  try { await p; assert.fail(`${label}: debía fallar`); } catch (e: any) { assert.match(String(e?.message ?? e), re, label); }
};

// Limpieza de corridas anteriores.
await prisma.kvItem.deleteMany({ where: { collection: ML_CANCEL_COLLECTION } });
await prisma.mlOrderPending.deleteMany({ where: { mlOrderId: { startsWith: 'T' } } });

// Producto de prueba vinculado a una publicación de ML: 3 en Lomas, 2 en Banfield.
const pid = 'p_test_mlc', vid = 'v_test_mlc', item = 'MLA_TEST_1';
await prisma.product.upsert({ where: { id: pid }, update: {}, create: { id: pid, code: 'TEST-MLC', name: 'Producto prueba cancelación', price: 1000, cost: 500 } as any });
await prisma.variant.upsert({ where: { id: vid }, update: {}, create: { id: vid, productId: pid, name: 'default', isDefault: true } as any });
await prisma.variantMeliMapping.upsert({ where: { variantId: vid }, update: { mlItemId: item }, create: { variantId: vid, mlItemId: item } });
const setStock = async (l: number, b: number) => {
  for (const [br, q] of [[L, l], [B, b]] as const) {
    await prisma.stock.upsert({ where: { id: `${vid}|${br}` }, update: { qty: q, senadoQty: 0, reservedQty: 0 }, create: { id: `${vid}|${br}`, variantId: vid, branchId: br, qty: q } });
  }
};
const order = async (id: string, status: string, q: number, saleId?: string) => prisma.mlOrderPending.create({
  data: {
    mlOrderId: id, number: id, customerName: 'Comprador Prueba', items: [{ mlItemId: item, mlVariationId: null, qty: q, unitPrice: 1000, title: 'Título en ML' }] as any,
    total: 1000 * q, paymentStatus: 'paid', rawPayload: { date_created: new Date().toISOString() } as any, status,
    assignedBranchId: saleId ? L : null, assignedSaleId: saleId ?? null, receivedAt: new Date(),
  },
});
const sell = async (q: number) => confirmSale({ branchId: L, source: 'ml', items: [{ variantId: vid, qty: q, unitPrice: 1000 } as any], payments: [{ methodId: 'mercadopago', methodName: 'Mercado Pago', amount: 1000 * q, affectsCash: false } as any] } as any) as Promise<any>;
const review = async (id: string, status: 'pending' | 'done' = 'pending') => (await listCancelReviews(status)).find((r) => r.id === id)!;

// 1) Ya era venta: se anula, pero el stock NO vuelve solo.
await setStock(3, 2);
const s1 = await sell(1);
assert.equal(await qty(vid, L), 2, 'la venta descontó 1 de Lomas');
await order('T1', 'assigned', 1, s1.id);
await handleMlOrderCancelled({ id: 'T1' });
assert.equal((await prisma.sale.findUnique({ where: { id: s1.id } }))!.status, 'cancelled', 'la venta quedó anulada');
assert.equal(await qty(vid, L), 2, 'el stock NO volvió solo');
assert.equal(await computeMlStockForVariant(vid), 4, 'ML publica 2 + 2');
assert.equal(await countPendingCancelReviews(), 1);
const r1 = await review('T1');
assert.equal(r1.assigned, true); assert.equal(r1.branchId, L); assert.equal(r1.saleNumber, s1.number);
assert.deepEqual(r1.lines[0].stock, { [L]: 2, [B]: 2 });
assert.deepEqual(await handleMlOrderCancelled({ id: 'T1' }), { skipped: 'already cancelled' }, 'la segunda notificación no hace nada');
console.log('1 ok: venta anulada, stock sin reponer, cancelación a decidir');

// 2) Marco que volvió: se suma a la sucursal de la venta, una sola vez.
const d1 = await decideCancelLine('T1', 'l1', { restoreQty: 1 }, {});
assert.equal(d1.applied, 1);
assert.equal(await qty(vid, L), 3, 'volvió a Lomas');
assert.equal(await computeMlStockForVariant(vid), 5);
await expectErr(decideCancelLine('T1', 'l1', { restoreQty: 1 }, {}), /ya se marcó/, 'doble marca');
assert.equal(await qty(vid, L), 3, 'no se sumó dos veces');
assert.equal(await countPendingCancelReviews(), 0);
assert.equal((await review('T1', 'done')).lines[0].decision!.restoreQty, 1);
console.log('2 ok: "volvió" repone una sola vez');

// 3) Venta de 2: vuelve 1 y la otra sigue esperando. Dos clics a la vez no duplican.
const s3 = await sell(2);
assert.equal(await qty(vid, L), 1);
await order('T3', 'assigned', 2, s3.id);
await handleMlOrderCancelled({ id: 'T3' });
await Promise.allSettled([decideCancelLine('T3', 'l1', { restoreQty: 2 }, {}), decideCancelLine('T3', 'l1', { restoreQty: 2 }, {})]).then((both) => {
  assert.equal(both.filter((x) => x.status === 'fulfilled').length, 1, 'solo una de las dos marcas entra');
});
assert.equal(await qty(vid, L), 3, 'volvieron las 2, una sola vez');
const s3b = await sell(2);
await order('T3b', 'assigned', 2, s3b.id);
await handleMlOrderCancelled({ id: 'T3b' });
await decideCancelLine('T3b', 'l1', { restoreQty: 1 }, {});
assert.equal(await qty(vid, L), 2, 'volvió 1; la otra sigue descontada');
const r3 = await review('T3b');
assert.equal(r3.status, 'pending', 'sigue esperando la que falta');
assert.equal(r3.lines.find((l) => l.id === 'l1')!.qty, 1);
assert.equal(r3.lines.find((l) => l.id === 'l1-r1')!.decision!.restoreQty, 1);
await decideCancelLine('T3b', 'l1', { restoreQty: 1 }, {});
assert.equal(await qty(vid, L), 3);
assert.equal((await review('T3b', 'done')).status, 'done');
console.log('3 ok: vuelven de a una y doble clic');

// 4) No existe "no volvió": mientras no se marque, sigue descontado y esperando.
const s4 = await sell(1);
await order('T4', 'assigned', 1, s4.id);
await handleMlOrderCancelled({ id: 'T4' });
await expectErr(decideCancelLine('T4', 'l1', { restoreQty: 0 }, {}), /entre 1 y 1/, 'no se puede marcar 0');
assert.equal(await qty(vid, L), 2, 'sigue descontado');
assert.equal(await countPendingCancelReviews(), 1);
await decideCancelLine('T4', 'l1', { restoreQty: 1 }, {});
console.log('4 ok: sin marcar, sigue descontado');

// 5) Cancelada SIN asignar: el stock físico no cambia y sigue apartada de lo publicado.
await setStock(3, 2);
await order('T5', 'pending', 1);
assert.equal(await computeMlStockForVariant(vid), 4, 'pendiente: apartada 1');
await handleMlOrderCancelled({ id: 'T5' });
assert.equal(await qty(vid, L) + await qty(vid, B), 5, 'stock físico intacto');
assert.equal(await computeMlStockForVariant(vid), 4, 'cancelada sin marcar: sigue apartada en ML');
assert.equal(await computeTnStockForVariant(vid), 4, 'y en Tienda Nube');
const r5 = await review('T5');
assert.equal(r5.assigned, false); assert.equal(r5.lines[0].name, 'Producto prueba cancelación');
const d5 = await decideCancelLine('T5', 'l1', { restoreQty: 1 }, {});
assert.equal(d5.applied, 0);
assert.equal(await computeMlStockForVariant(vid), 5, 'vuelve a publicarse');
assert.equal(await qty(vid, L) + await qty(vid, B), 5);
console.log('5 ok: sin asignar, queda apartada y "volvió" la libera');

// 6) Sin asignar, 2 unidades: vuelve 1 → queda 1 apartada; el stock físico no se toca.
await order('T6', 'pending', 2);
await handleMlOrderCancelled({ id: 'T6' });
assert.equal(await computeMlStockForVariant(vid), 3, 'apartadas 2');
await decideCancelLine('T6', 'l1', { restoreQty: 1 }, {});
assert.equal(await computeMlStockForVariant(vid), 4, 'queda 1 apartada');
assert.equal(await qty(vid, L) + await qty(vid, B), 5);
await decideCancelLine('T6', 'l1', { restoreQty: 1 }, {});
assert.equal(await computeMlStockForVariant(vid), 5);
console.log('6 ok: sin asignar, vuelven de a una');

// 7) Una orden descartada (no reservaba nada) que se cancela: no hay nada que decidir.
await order('T8', 'dismissed', 1);
await handleMlOrderCancelled({ id: 'T8' });
assert.equal(await countPendingCancelReviews(), 0);
assert.equal(await computeMlStockForVariant(vid), 5);
console.log('7 ok: una descartada no genera decisión');

// ---------- Tienda Nube: mismo circuito ----------
const { handleOrderCancelled, refreshPendingOrderSnapshot } = await import('../src/tiendanube/webhooks.js');
await prisma.tnOrderPending.deleteMany({ where: { tnOrderId: { startsWith: 'T' } } });
await prisma.variantTnMapping.upsert({ where: { variantId: vid }, update: {}, create: { variantId: vid, tnProductId: 'TNP1', tnVariantId: 'TNV1' } });
const tnItems = (q: number) => [{ tnProductId: 'TNP1', tnVariantId: 'TNV1', qty: q, unitPrice: 1000, productName: 'Nombre en TN', variantName: null }];
const tnOrder = async (id: string, status: string, q: number, saleId?: string) => prisma.tnOrderPending.create({
  data: {
    tnOrderId: id, number: `9${id.slice(1)}`, customerName: 'Cliente TN', items: tnItems(q) as any, total: 1000 * q, paymentStatus: 'paid',
    rawPayload: { created_at: new Date().toISOString() } as any, status, assignedBranchId: saleId ? L : null, assignedSaleId: saleId ?? null, receivedAt: new Date(),
  },
});

// 8) TN, ya era venta: se anula sin reponer y queda a decidir.
await setStock(3, 2);
const s8 = await sell(1);
await tnOrder('T20', 'assigned', 1, s8.id);
await handleOrderCancelled({ id: 'T20' });
assert.equal((await prisma.sale.findUnique({ where: { id: s8.id } }))!.status, 'cancelled');
assert.equal(await qty(vid, L), 2, 'TN: el stock NO volvió solo');
const r8 = await review('tn-T20');
assert.equal(r8.channel, 'tn'); assert.equal(r8.assigned, true); assert.equal(r8.number, '920');
await decideCancelLine('tn-T20', 'l1', { restoreQty: 1 }, {});
assert.equal(await qty(vid, L), 3, 'TN: volvió al decidir');
console.log('8 ok: Tienda Nube, venta anulada sin reponer');

// 9) TN sin asignar: sigue apartada hasta decidir.
await tnOrder('T21', 'pending', 2);
assert.equal(await computeTnStockForVariant(vid), 3, 'pendiente: apartadas 2');
await handleOrderCancelled({ id: 'T21' });
assert.equal(await computeTnStockForVariant(vid), 3, 'cancelada sin decidir: sigue apartada');
assert.equal(await computeMlStockForVariant(vid), 3, 'también en ML');
assert.equal((await review('tn-T21')).lines[0].name, 'Producto prueba cancelación');
await decideCancelLine('tn-T21', 'l1', { restoreQty: 1 }, {});
assert.equal(await qty(vid, B), 2, 'el stock de las sucursales no se toca');
assert.equal(await computeTnStockForVariant(vid), 4, 'volvió 1; la otra sigue apartada');
await decideCancelLine('tn-T21', 'l1', { restoreQty: 1 }, {});
assert.equal(await computeTnStockForVariant(vid), 5);
console.log('9 ok: Tienda Nube sin asignar, apartada hasta decidir');

// 10) TN: se saca 1 unidad de una orden pendiente (edición) → esa unidad queda a decidir.
await setStock(3, 2);
await tnOrder('T22', 'pending', 2);
assert.equal(await computeTnStockForVariant(vid), 3);
await refreshPendingOrderSnapshot({ id: 'T22', number: 922, total: '1000', products: [{ product_id: 'TNP1', variant_id: 'TNV1', quantity: 1, price: '1000', name: 'Nombre en TN' }] }, { updateRaw: false });
assert.equal(await computeTnStockForVariant(vid), 3, 'la unidad sacada sigue apartada (1 pendiente + 1 a decidir)');
const edits = (await listCancelReviews('pending')).filter((r) => r.kind === 'edit');
assert.equal(edits.length, 1); assert.equal(edits[0].lines[0].qty, 1); assert.equal(edits[0].assigned, false);
await decideCancelLine(edits[0].id, 'l1', { restoreQty: 1 }, {});
assert.equal(await computeTnStockForVariant(vid), 4, 'liberada: queda solo la pendiente');
assert.deepEqual(await refreshPendingOrderSnapshot({ id: 'T22', number: 922, total: '1000', products: [{ product_id: 'TNP1', variant_id: 'TNV1', quantity: 1, price: '1000', name: 'Nombre en TN' }] }, { updateRaw: false }), { skipped: 'unchanged' });
assert.equal(await countPendingCancelReviews(), 0);
console.log('10 ok: Tienda Nube, productos sacados de una orden pendiente');

// Cada decisión re-publica el stock.
const queued = await prisma.syncQueue.count({ where: { operation: 'push_stock', payload: { equals: { variantId: vid } as any } } });
assert.ok(queued > 0, 'se encoló el envío de stock');

console.log('TODO OK');
await prisma.$disconnect();
process.exit(0);
