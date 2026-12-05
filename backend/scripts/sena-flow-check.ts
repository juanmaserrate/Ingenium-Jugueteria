// Prueba de punta a punta de las señas con productos contra una base de PRUEBA.
// Uso: DATABASE_URL=<base de prueba> npx tsx scripts/sena-flow-check.ts
// Se niega a correr si la base no es local (no se ejecuta nunca contra producción).
import assert from 'node:assert/strict';

const url = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(url)) { console.error('Solo contra una base local de prueba'); process.exit(1); }

const { prisma } = await import('../src/db.js');
const { runSeed } = await import('../src/scripts/seed.js');
const { createSena, cancelSena, listSenas } = await import('../src/services/senas.js');
const { confirmSale, cancelSale } = await import('../src/services/sales.js');
const { confirmTransfer, resolveTransfer } = await import('../src/services/transfers.js');
const { computeMlStockForVariant } = await import('../src/services/stock.js');

await runSeed();
const L = 'br_lomas', B = 'br_banfield';
const st = async (v: string, b: string) => {
  const s = await prisma.stock.findUnique({ where: { id: `${v}|${b}` } });
  return { qty: s?.qty ?? 0, senado: s?.senadoQty ?? 0 };
};
const expectErr = async (p: Promise<any>, re: RegExp, label: string) => {
  try { await p; assert.fail(`${label}: debía fallar`); } catch (e: any) { assert.match(String(e?.message ?? e), re, label); }
};

// Producto de prueba: 3 en Lomas, 2 en Banfield.
const pid = 'p_test_sena', vid = 'v_test_sena';
await prisma.product.upsert({ where: { id: pid }, update: {}, create: { id: pid, code: 'TEST-SENA', name: 'Producto prueba seña', price: 1000, cost: 500 } as any });
await prisma.variant.upsert({ where: { id: vid }, update: {}, create: { id: vid, productId: pid, name: 'default', isDefault: true } as any });
for (const [b, q] of [[L, 3], [B, 2]] as const) {
  await prisma.stock.upsert({ where: { id: `${vid}|${b}` }, update: { qty: q, senadoQty: 0, reservedQty: 0 }, create: { id: `${vid}|${b}`, variantId: vid, branchId: b, qty: q } });
}
const cust = await prisma.customer.upsert({ where: { id: 'c_test_sena' }, update: {}, create: { id: 'c_test_sena', name: 'Cliente Prueba' } as any });

// 1) Seña en Lomas: 2 unidades de Lomas + 1 de Banfield (transferencia pendiente).
const s1: any = await createSena({ customerId: cust.id, amount: 500, branchId: L, methodId: 'transfer', methodName: 'Transferencia', affectsCash: false, items: [{ variantId: vid, qty: 2 }, { variantId: vid, qty: 1, fromBranchId: B }] });
assert.deepEqual(await st(vid, L), { qty: 3, senado: 2 }, 'Lomas: 2 señadas');
assert.deepEqual(await st(vid, B), { qty: 2, senado: 1 }, 'Banfield: 1 apartada en origen');
assert.equal(await computeMlStockForVariant(vid), 2, 'online: 5 - 3 señadas = 2');
const tr = await prisma.transfer.findFirst({ where: { notes: `Seña #${s1.number}`, status: 'pending' } });
assert.ok(tr, 'se creó la transferencia pendiente');
console.log('1 ok: seña creada, apartado y transferencia');

// 2) No se puede vender lo señado: en Lomas hay 1 libre.
await expectErr(confirmSale({ branchId: L, items: [{ variantId: vid, qty: 2, unitPrice: 1000 } as any], payments: [{ methodId: 'cash', methodName: 'Efectivo', amount: 2000 } as any] }), /insuficiente|Insufficient|stock/i, 'venta de lo señado');
// Ni señarlo de nuevo.
await expectErr(createSena({ customerId: cust.id, amount: 100, branchId: L, items: [{ variantId: vid, qty: 2 }] }), /disponible/, 'doble seña');
console.log('2 ok: lo señado no se vende ni se vuelve a señar');

// 3) Banfield aprueba la transferencia: el stock y lo señado pasan a Lomas.
await confirmTransfer(tr!.id);
assert.deepEqual(await st(vid, L), { qty: 4, senado: 3 }, 'Lomas recibió 1 y queda señada');
assert.deepEqual(await st(vid, B), { qty: 1, senado: 0 }, 'Banfield sin apartado');
const it1 = await prisma.senaItem.findMany({ where: { senaId: s1.id } });
assert.ok(it1.every((i) => i.status === 'reserved' && i.branchId === L), 'items apartados en Lomas');
console.log('3 ok: transferencia aprobada');

// 4) El cliente vuelve: venta de 3 en Lomas pagada con la seña + efectivo.
const sale: any = await confirmSale({ branchId: L, customerId: cust.id, items: [{ variantId: vid, qty: 3, unitPrice: 1000 } as any], payments: [{ methodId: 'sena', methodName: `Seña #${s1.number}`, amount: 500, senaId: s1.id } as any, { methodId: 'cash', methodName: 'Efectivo', amount: 2500 } as any] });
assert.deepEqual(await st(vid, L), { qty: 1, senado: 0 }, 'vendidas y liberadas');
const it2 = await prisma.senaItem.findMany({ where: { senaId: s1.id } });
assert.ok(it2.every((i) => i.status === 'sold' && i.saleId === sale.id), 'items vendidos en esa venta');
console.log('4 ok: venta con la seña');

// 5) Anular la venta: vuelve el stock y lo señado; la seña vuelve a estar activa.
await cancelSale(sale.id, { reason: 'prueba' });
assert.deepEqual(await st(vid, L), { qty: 4, senado: 3 }, 'anulación restaura apartado');
assert.equal((await prisma.sena.findUnique({ where: { id: s1.id } }))!.status, 'active');
console.log('5 ok: anulación');

// 6) Cancelar la seña: se libera todo.
await cancelSena(s1.id, undefined, { methodId: 'transfer', methodName: 'Transferencia', affectsCash: false });
assert.deepEqual(await st(vid, L), { qty: 4, senado: 0 }, 'cancelación libera');
console.log('6 ok: cancelación');

// 7) Seña de otra sucursal y se cancela ANTES de aprobar: la transferencia se cancela.
const s2: any = await createSena({ customerId: cust.id, amount: 300, branchId: L, items: [{ variantId: vid, qty: 1, fromBranchId: B }] });
const tr2 = await prisma.transfer.findFirst({ where: { notes: `Seña #${s2.number}` } });
assert.deepEqual(await st(vid, B), { qty: 1, senado: 1 });
await cancelSena(s2.id, undefined, { methodId: 'transfer', affectsCash: false });
assert.deepEqual(await st(vid, B), { qty: 1, senado: 0 }, 'origen liberado');
assert.equal((await prisma.transfer.findUnique({ where: { id: tr2!.id } }))!.status, 'cancelled', 'transferencia cancelada');
console.log('7 ok: cancelación con transferencia pendiente');

// 8) Seña de otra sucursal y la otra sucursal RECHAZA: queda apartada en origen.
const s3: any = await createSena({ customerId: cust.id, amount: 300, branchId: L, items: [{ variantId: vid, qty: 1, fromBranchId: B }] });
const tr3 = await prisma.transfer.findFirst({ where: { notes: `Seña #${s3.number}` } });
await resolveTransfer(tr3!.id, 'rejected', { reason: 'prueba' });
assert.deepEqual(await st(vid, B), { qty: 1, senado: 1 }, 'sigue apartada en Banfield');
const it3 = await prisma.senaItem.findFirst({ where: { senaId: s3.id } });
assert.equal(it3!.status, 'reserved');
const list = await listSenas({ customerId: cust.id, status: 'active' });
assert.equal(list[0].items.length, 1, 'el listado trae los productos');
console.log('8 ok: rechazo de transferencia');

// 9) El cliente CAMBIA el producto señado por otro: la seña se descuenta igual, lo señado
// que no se llevó queda liberado (no "vendido") y el otro producto baja de stock una sola vez.
const pid2 = 'p_test_sena2', vid2 = 'v_test_sena2';
await prisma.product.upsert({ where: { id: pid2 }, update: {}, create: { id: pid2, code: 'TEST-SENA-2', name: 'Otro producto prueba', price: 1500, cost: 700 } as any });
await prisma.variant.upsert({ where: { id: vid2 }, update: {}, create: { id: vid2, productId: pid2, name: 'default', isDefault: true } as any });
await prisma.stock.upsert({ where: { id: `${vid2}|${L}` }, update: { qty: 5, senadoQty: 0 }, create: { id: `${vid2}|${L}`, variantId: vid2, branchId: L, qty: 5 } });
const beforeA = await st(vid, L);
const s9: any = await createSena({ customerId: cust.id, amount: 400, branchId: L, items: [{ variantId: vid, qty: 1 }] });
assert.deepEqual(await st(vid, L), { qty: beforeA.qty, senado: beforeA.senado + 1 });
const sale9: any = await confirmSale({ branchId: L, customerId: cust.id, items: [{ variantId: vid2, qty: 2, unitPrice: 1500 } as any], payments: [{ methodId: 'sena', methodName: `Seña #${s9.number}`, amount: 400, senaId: s9.id } as any, { methodId: 'cash', methodName: 'Efectivo', amount: 2600 } as any] });
assert.deepEqual(await st(vid, L), beforeA, 'el señado que no se llevó vuelve a estar libre');
assert.deepEqual(await st(vid2, L), { qty: 3, senado: 0 }, 'el producto nuevo baja 2 una sola vez');
const it9 = await prisma.senaItem.findFirst({ where: { senaId: s9.id } });
assert.equal(it9!.status, 'released', 'figura liberado, no vendido');
assert.equal((await prisma.sena.findUnique({ where: { id: s9.id } }))!.status, 'redeemed', 'la seña queda usada: no se descuenta de nuevo');
await expectErr(confirmSale({ branchId: L, customerId: cust.id, items: [{ variantId: vid2, qty: 1, unitPrice: 1500 } as any], payments: [{ methodId: 'sena', methodName: 'x', amount: 400, senaId: s9.id } as any, { methodId: 'cash', methodName: 'Efectivo', amount: 1100 } as any] }), /usada|cancelada/, 'no se puede usar dos veces');
void sale9;
console.log('9 ok: cambio de producto con la seña');

console.log('TODO OK');
await prisma.$disconnect();
