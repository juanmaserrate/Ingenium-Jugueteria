import { prisma } from '../db.js';

// Consulta de precios (app "Precios" para el celular): dado un código escaneado, devuelve
// el producto con el MISMO precio que cobra el POS (precio de la variante si tiene, si no el
// del producto) y el stock de cada sucursal. Solo lee.

/** Variantes del código: los lectores a veces leen un EAN-13 como UPC-A (sin el 0 inicial) o al revés. */
export function codeCandidates(raw: string): string[] {
  const code = String(raw ?? '').trim();
  if (!code) return [];
  const out = new Set([code]);
  if (/^\d{12}$/.test(code)) out.add(`0${code}`);
  if (/^0\d{12}$/.test(code)) out.add(code.slice(1));
  return [...out];
}

export async function priceCheck(raw: string) {
  const codes = codeCandidates(raw);
  if (!codes.length) return { code: '', items: [] };
  const include = { product: { include: { images: { orderBy: { position: 'asc' as const }, take: 1 } } }, stocks: true } as const;
  let variants = await prisma.variant.findMany({
    where: { product: { active: true }, OR: [{ barcode: { in: codes } }, { code: { in: codes } }] },
    include, take: 10,
  });
  if (!variants.length) {
    variants = await prisma.variant.findMany({ where: { product: { active: true, code: { in: codes } } }, include, take: 30 });
  }
  const branches = await prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const items = variants.map((v) => {
    const vals = Object.values((v.attributes as Record<string, unknown>) || {}).map((x) => String(x ?? '')).filter(Boolean);
    const variant = vals.join(' / ') || (v.name && v.name !== 'default' ? v.name : '');
    const stock = branches.map((b) => ({ branchId: b.id, name: b.name, qty: v.stocks.find((s) => s.branchId === b.id)?.qty ?? 0 }));
    return {
      variantId: v.id,
      productId: v.productId,
      name: v.product.name,
      variant,
      barcode: v.barcode || v.code || v.product.code || '',
      price: Number(v.priceOverride ?? v.product.price) || 0,
      stock,
      totalStock: stock.reduce((s, x) => s + x.qty, 0),
      image: v.product.images[0]?.url ?? null,
    };
  });
  return { code: codes[0], items };
}
