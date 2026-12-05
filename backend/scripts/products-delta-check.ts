// Prueba del listado incremental de productos (GET /api/products/changes) contra una base
// de PRUEBA local. Uso: DATABASE_URL=<base de prueba> npx tsx scripts/products-delta-check.ts
// Se niega a correr si la base no es local.
import assert from 'node:assert/strict';

const url = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(url)) { console.error('Solo contra una base local de prueba'); process.exit(1); }

const { prisma } = await import('../src/db.js');
const { runSeed } = await import('../src/scripts/seed.js');
const { listProductChanges, listProducts, deleteProduct } = await import('../src/services/products.js');
const { confirmSale } = await import('../src/services/sales.js');

await runSeed();
const L = 'br_lomas', B = 'br_banfield';

// Misma cuenta que hace el navegador (src/repos/products.js → fingerprint).
function fingerprint(map: Map<string, any>) {
  let np = 0, nv = 0, ns = 0, sq = 0, sr = 0, ss = 0, nt = 0, nm = 0;
  let tn = 0n, ml = 0n;
  const digits = (s: any) => { const m = /[0-9]+/.exec(String(s ?? '')); return m ? BigInt(m[0]) : 0n; };
  for (const p of map.values()) {
    np++;
    for (const v of p.variants || []) { nv++; for (const s of v.stocks || []) { ns++; sq += s.qty || 0; sr += s.reservedQty || 0; ss += s.senadoQty || 0; } }
    if (p.tnMapping) { nt++; tn += digits(p.tnMapping.tnProductId); }
    if (p.mlMapping) { nm++; ml += digits(p.mlMapping.mlItemId); }
  }
  return [np, nv, `${ns}:${sq}:${sr}:${ss}`, `${nt}:${tn}`, `${nm}:${ml}`].join('|');
}
// Copia del navegador + aplicar una respuesta incremental, igual que el front.
let raw = new Map<string, any>();
let since = 0;
const full = async () => { const r: any = await listProductChanges(); raw = new Map(r.products.map((p: any) => [p.id, p])); since = r.serverTime; return r; };
const delta = async () => {
  const r: any = await listProductChanges(since);
  for (const p of r.products) { if (p.active === false) raw.delete(p.id); else raw.set(p.id, p); }
  const ok = fingerprint(raw) === r.check;
  if (ok) since = r.serverTime;
  return { r, ok, ids: r.products.map((p: any) => p.id).sort() };
};
// Todo lo existente pasa a "modificado hace una hora" (fuera del margen de 2 minutos).
const age = async () => {
  await prisma.$executeRawUnsafe(`UPDATE products SET updated_at = now() - interval '1 hour'`);
  await prisma.$executeRawUnsafe(`UPDATE variants SET updated_at = now() - interval '1 hour'`);
  await prisma.$executeRawUnsafe(`UPDATE stock SET updated_at = now() - interval '1 hour'`);
  await prisma.$executeRawUnsafe(`UPDATE product_tn_mapping SET created_at = now() - interval '1 hour'`);
  await prisma.$executeRawUnsafe(`UPDATE product_meli_mapping SET created_at = now() - interval '1 hour'`);
};

// 300 productos de prueba, algunos con dos variantes, con stock negativo y vínculos.
const N = 300;
for (let i = 0; i < N; i++) {
  const pid = `p_dl_${i}`;
  await prisma.product.upsert({ where: { id: pid }, update: { active: true }, create: { id: pid, code: `DL-${i}`, name: `Producto delta ${String(i).padStart(3, '0')}`, price: 1000 + i, cost: 500 } as any });
  const nvar = i % 7 === 0 ? 2 : 1;
  for (let k = 0; k < nvar; k++) {
    const vid = `v_dl_${i}_${k}`;
    await prisma.variant.upsert({ where: { id: vid }, update: {}, create: { id: vid, productId: pid, name: nvar > 1 ? `Talle ${k}` : 'default', isDefault: nvar === 1 } as any });
    for (const b of [L, B]) {
      const q = (i % 11) - 2; // incluye negativos
      await prisma.stock.upsert({ where: { id: `${vid}|${b}` }, update: { qty: q, senadoQty: 0, reservedQty: i % 13 === 0 ? 1 : 0 }, create: { id: `${vid}|${b}`, variantId: vid, branchId: b, qty: q, reservedQty: i % 13 === 0 ? 1 : 0 } });
    }
  }
  if (i % 5 === 0) await prisma.productMeliMapping.upsert({ where: { productId: pid }, update: { mlItemId: `MLA${2000000000 + i}` }, create: { productId: pid, mlItemId: `MLA${2000000000 + i}` } });
  if (i % 4 === 0) await prisma.productTnMapping.upsert({ where: { productId: pid }, update: { tnProductId: String(300000000 + i) }, create: { productId: pid, tnProductId: String(300000000 + i) } });
}

// 1) Lista completa: mismas filas que el listado de siempre y la huella coincide.
const f: any = await full();
const legacy: any[] = await listProducts();
assert.equal(f.full, true);
assert.equal(f.products.length, legacy.length, 'mismas filas que /products');
assert.deepEqual(JSON.parse(JSON.stringify(f.products)), JSON.parse(JSON.stringify(legacy)), 'mismo contenido que /products');
assert.equal(fingerprint(raw), f.check, 'huella navegador = huella servidor');
console.log(`1 ok: lista completa (${f.products.length} productos), huella ${f.check}`);

// 2) Sin cambios (todo viejo): la incremental viene vacía.
await age();
let d = await delta();
assert.equal(d.r.full, false); assert.equal(d.ids.length, 0, 'sin cambios → vacío'); assert.ok(d.ok);
console.log('2 ok: sin cambios no baja nada');

// 3) Cambio de stock de UN producto.
await prisma.stock.update({ where: { id: `v_dl_3_0|${L}` }, data: { qty: { increment: 5 } } });
d = await delta();
assert.deepEqual(d.ids, ['p_dl_3']); assert.ok(d.ok);
assert.equal(raw.get('p_dl_3').variants[0].stocks.find((s: any) => s.branchId === L).qty, (3 % 11) - 2 + 5);
console.log('3 ok: cambio de stock');

// 4) Precio del producto, código de barras de una variante, baja lógica.
await age();
await prisma.product.update({ where: { id: 'p_dl_10' }, data: { price: 9999 } });
await prisma.variant.update({ where: { id: 'v_dl_14_1' }, data: { barcode: '7790000000014' } });
await prisma.product.update({ where: { id: 'p_dl_20' }, data: { active: false } });
d = await delta();
assert.deepEqual(d.ids, ['p_dl_10', 'p_dl_14', 'p_dl_20']); assert.ok(d.ok);
assert.equal(raw.get('p_dl_10').price, 9999); assert.ok(!raw.has('p_dl_20'), 'el dado de baja sale de la copia');
console.log('4 ok: precio, variante y baja lógica');

// 5) Venta real (servicio de ventas): el producto vendido aparece en la incremental.
await age();
await prisma.stock.update({ where: { id: `v_dl_30_0|${L}` }, data: { qty: 10 } });
await age();
await confirmSale({ branchId: L, items: [{ variantId: 'v_dl_30_0', qty: 2, unitPrice: 1030 } as any], payments: [{ methodId: 'cash', methodName: 'Efectivo', amount: 2060 } as any] });
d = await delta();
assert.deepEqual(d.ids, ['p_dl_30']); assert.ok(d.ok);
assert.equal(raw.get('p_dl_30').variants[0].stocks.find((s: any) => s.branchId === L).qty, 8);
console.log('5 ok: venta');

// 6) Vínculo nuevo con ML → aparece. Cambio de publicación (mismo vínculo, otro ítem) y
//    desvinculación → no aparecen como cambio, pero la huella lo detecta (se baja entera).
await age();
await prisma.productMeliMapping.create({ data: { productId: 'p_dl_1', mlItemId: 'MLA2999999991' } });
d = await delta();
assert.deepEqual(d.ids, ['p_dl_1']); assert.ok(d.ok);
await age();
await prisma.productMeliMapping.update({ where: { productId: 'p_dl_1' }, data: { mlItemId: 'MLA2999999992' } });
d = await delta();
assert.equal(d.ok, false, 'cambio de ítem ML → huella distinta');
await full();
await prisma.productMeliMapping.delete({ where: { productId: 'p_dl_1' } });
d = await delta();
assert.equal(d.ok, false, 'desvinculación → huella distinta');
await full();
console.log('6 ok: vínculos de ML');

// 7) Borrado definitivo (producto sin historial) → huella distinta.
await age();
await deleteProduct('p_dl_2');
d = await delta();
assert.equal(d.ok, false, 'borrado definitivo → huella distinta');
const f2: any = await full();
assert.equal(fingerprint(raw), f2.check);
assert.ok(!raw.has('p_dl_2'));
console.log('7 ok: borrado definitivo');

// 8) `since` inválido o del futuro → lista completa.
assert.equal(((await listProductChanges(Date.now() + 10 * 60_000)) as any).full, true);
assert.equal(((await listProductChanges(0)) as any).full, true);
console.log('8 ok: since inválido');

console.log('TODO OK');
await prisma.$disconnect();
