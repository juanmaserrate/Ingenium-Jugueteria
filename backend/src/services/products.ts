import { prisma } from '../db.js';
import { NotFoundError } from '../utils/errors.js';
import { logAudit, AUDIT_ACTIONS } from '../utils/audit.js';
import { randomId } from '../utils/crypto.js';
import { enqueueSync } from '../sync/queue.js';

export type ProductInput = {
  id?: string;
  code: string;
  name: string;
  description?: string | null;
  cost?: number;
  marginPct?: number;
  price?: number;
  // Campos extendidos para TN
  promotionalPrice?: number | null;
  weight?: number | null;
  width?: number | null;
  height?: number | null;
  depth?: number | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
  handle?: string | null;
  videoUrl?: string | null;
  tnCategoryIds?: Array<number | string>;
  categoryId?: string | null;
  subcategoryId?: string | null;
  brandId?: string | null;
  supplierId?: string | null;
  publishedTn?: boolean;
  publishedMeli?: boolean;
  active?: boolean;
  // Las variantes se crean con el producto. Si no se especifican, se crea una "default".
  variants?: Array<{
    id?: string;
    name?: string;
    attributes?: Record<string, string>;
    code?: string | null;
    barcode?: string | null;
    priceOverride?: number | null;
    costOverride?: number | null;
    isDefault?: boolean;
    stocks?: Array<{ branchId: string; qty: number }>;
  }>;
};

export async function listProducts() {
  // Solo productos activos: los "borrados" con historial se marcan active=false (soft-delete).
  // Payload LIVIANO para la grilla: `select` explícito con solo lo que el listado usa
  // (grilla + export + edición inline). Se EXCLUYE lo pesado y no listable —`images`,
  // `description` (~6.6 MB del total), SEO, medidas, handle, video, tnCategoryIds— que se
  // trae recién en el form individual vía GET /products/:id. Sin esto el payload eran 17 MB
  // y congelaba el navegador al abrir Inventario. De `tnMapping` solo el id (vinculado o no).
  return prisma.product.findMany({ where: { active: true }, select: LIST_SELECT, orderBy: { name: 'asc' } });
}

// Campos del listado (los mismos para la lista completa y para la incremental).
const LIST_SELECT = {
      id: true,
      code: true,
      name: true,
      cost: true,
      marginPct: true,
      price: true,
      promotionalPrice: true,
      categoryId: true,
      subcategoryId: true,
      brandId: true,
      supplierId: true,
      publishedMeli: true,
      publishedTn: true,
      active: true,
      createdAt: true,
      updatedAt: true,
      variants: {
        select: {
          id: true,
          name: true,
          attributes: true,
          priceOverride: true,
          costOverride: true,
          isDefault: true,
          code: true,
          barcode: true,
          stocks: { select: { branchId: true, qty: true, reservedQty: true, senadoQty: true } },
        },
      },
      tnMapping: { select: { tnProductId: true } },
      mlMapping: { select: { mlItemId: true } },
} as const;

// Huella del listado: cantidades y sumas que el navegador puede recalcular sobre su copia.
// Si no coincide con la del servidor, la copia quedó desfasada y se vuelve a bajar entera.
async function listFingerprint(tx: any): Promise<string> {
  const rows: any[] = await tx.$queryRaw`
    SELECT
      (SELECT count(*)::text FROM products WHERE active) AS np,
      (SELECT count(*)::text FROM variants v JOIN products p ON p.id = v.product_id WHERE p.active) AS nv,
      (SELECT count(*)::text || ':' || coalesce(sum(s.qty), 0)::text || ':' || coalesce(sum(s.reserved_qty), 0)::text || ':' || coalesce(sum(s.senado_qty), 0)::text
         FROM stock s JOIN variants v ON v.id = s.variant_id JOIN products p ON p.id = v.product_id WHERE p.active) AS st,
      (SELECT count(*)::text || ':' || coalesce(sum(substring(m.tn_product_id from '[0-9]+')::numeric), 0)::text
         FROM product_tn_mapping m JOIN products p ON p.id = m.product_id WHERE p.active) AS tn,
      (SELECT count(*)::text || ':' || coalesce(sum(substring(m.ml_item_id from '[0-9]+')::numeric), 0)::text
         FROM product_meli_mapping m JOIN products p ON p.id = m.product_id WHERE p.active) AS ml`;
  const r = rows[0] || {};
  return [r.np, r.nv, r.st, r.tn, r.ml].join('|');
}

// Margen hacia atrás al pedir cambios: cubre transacciones que tardaron en confirmarse
// (la fecha de modificación se fija antes del commit). Repetir filas no hace daño.
const CHANGES_MARGIN_MS = 120_000;

// Listado incremental: sin `since` devuelve todo; con `since` (el serverTime de la respuesta
// anterior) solo los productos que cambiaron desde entonces —el producto, alguna variante,
// su stock o su vínculo con TN/ML—, incluidos los dados de baja (active=false) para que el
// navegador los quite. Los borrados definitivos se detectan por la huella (`check`).
// Lectura en una sola foto de la base (RepeatableRead) para que filas y huella coincidan.
export async function listProductChanges(since?: number) {
  const serverTime = Date.now();
  const full = !since || since <= 0 || since > serverTime;
  return prisma.$transaction(async (tx) => {
    let products;
    if (full) {
      products = await tx.product.findMany({ where: { active: true }, select: LIST_SELECT, orderBy: { name: 'asc' } });
    } else {
      const d = new Date(since! - CHANGES_MARGIN_MS);
      products = await tx.product.findMany({
        where: {
          OR: [
            { updatedAt: { gte: d } },
            { variants: { some: { updatedAt: { gte: d } } } },
            { variants: { some: { stocks: { some: { updatedAt: { gte: d } } } } } },
            { tnMapping: { is: { createdAt: { gte: d } } } },
            { mlMapping: { is: { createdAt: { gte: d } } } },
          ],
        },
        select: LIST_SELECT,
        orderBy: { name: 'asc' },
      });
    }
    const check = await listFingerprint(tx);
    return { serverTime, full, check, products };
  }, { isolationLevel: 'RepeatableRead', timeout: 30_000, maxWait: 10_000 });
}

// Alta masiva idempotente (importación del consolidado). Saltea por `code` existente;
// crea producto + variante "default" + stock por sucursal. No toca TN.
export async function bulkCreateProducts(
  items: Array<{ code: string; name?: string; cost?: number; price?: number; marginPct?: number; stocks?: Record<string, number> }>,
  userId?: string,
) {
  const codes = items.map((i) => i.code).filter(Boolean);
  const existing = new Set(
    (await prisma.product.findMany({ where: { code: { in: codes } }, select: { code: true } })).map((p) => p.code),
  );
  let created = 0, skipped = 0;
  for (const it of items) {
    if (!it.code || existing.has(it.code)) { skipped++; continue; }
    const pid = randomId(); const vid = randomId();
    try {
      await prisma.$transaction(async (tx) => {
        await tx.product.create({
          data: { id: pid, code: it.code, name: it.name || it.code, cost: it.cost ?? 0, marginPct: it.marginPct ?? 0, price: it.price ?? 0, active: true },
        });
        await tx.variant.create({ data: { id: vid, productId: pid, name: 'default', attributes: {}, isDefault: true } });
        for (const [branchId, qty] of Object.entries(it.stocks ?? {})) {
          await tx.stock.create({ data: { id: `${vid}|${branchId}`, variantId: vid, branchId, qty: Math.max(0, Math.trunc(Number(qty) || 0)) } });
        }
      });
      existing.add(it.code); created++;
    } catch {
      skipped++;
    }
  }
  return { created, skipped, total: items.length };
}

// Asignación masiva de categoría/proveedor/marca por GRUPOS: cada grupo trae el
// valor destino y la lista de códigos de producto. Usa updateMany (un query por
// grupo) para no hacer miles de updates individuales.
export async function bulkAssignProducts(
  groups: Array<{ categoryId?: string | null; supplierId?: string | null; brandId?: string | null; codes: string[] }>,
) {
  let updated = 0;
  for (const g of groups) {
    if (!g.codes?.length) continue;
    const data: Record<string, unknown> = {};
    if (g.categoryId !== undefined) data.categoryId = g.categoryId;
    if (g.supplierId !== undefined) data.supplierId = g.supplierId;
    if (g.brandId !== undefined) data.brandId = g.brandId;
    if (Object.keys(data).length === 0) continue;
    const r = await prisma.product.updateMany({ where: { code: { in: g.codes } }, data });
    updated += r.count;
  }
  return { updated };
}

// ---------- Actualización masiva de costos por Excel (match por código) ----------
// Normaliza un código para comparar (barcode o código interno): sin espacios, mayúsculas.
function normCode(x: unknown) { return String(x ?? '').trim().toUpperCase(); }
// Mismo redondeo que el form de inventario: múltiplos de 10.
function roundPrice10(x: number) { return Math.round((Number(x) || 0) / 10) * 10; }

type BulkCostRow = { code: string; cost: number };
type BulkCostMatch = {
  productId: string; code: string; name: string;
  oldCost: number; newCost: number; oldPrice: number; newPrice: number; marginPct: number;
};

// Índice de productos por barcode y por código interno (producto y variantes).
async function buildCodeIndex() {
  const products = await prisma.product.findMany({
    where: { active: true },
    select: {
      id: true, code: true, name: true, cost: true, price: true, marginPct: true,
      variants: { select: { code: true, barcode: true } },
    },
  });
  const byBarcode = new Map<string, (typeof products)[number]>();
  const byCode = new Map<string, (typeof products)[number]>();
  for (const p of products) {
    if (p.code) byCode.set(normCode(p.code), p);
    for (const v of p.variants) {
      if (v.barcode) byBarcode.set(normCode(v.barcode), p);
      if (v.code) byCode.set(normCode(v.code), p);
    }
  }
  return { byBarcode, byCode };
}

// Analiza las filas del Excel contra el sistema. Prioridad: barcode, luego código
// interno (así anda aunque el código de barra haya cambiado). No escribe nada.
export async function previewBulkCost(rows: BulkCostRow[]) {
  const idx = await buildCodeIndex();
  const matchedMap = new Map<string, BulkCostMatch>(); // por productId (última fila gana)
  const unmatched: Array<{ code: string; cost: unknown; reason: string }> = [];
  for (const r of rows) {
    const cost = Number(r.cost);
    const code = String(r.code ?? '').trim();
    if (!code) continue;
    if (!Number.isFinite(cost) || cost <= 0) { unmatched.push({ code, cost: r.cost, reason: 'costo inválido' }); continue; }
    const k = normCode(code);
    const p = idx.byBarcode.get(k) || idx.byCode.get(k) || null;
    if (!p) { unmatched.push({ code, cost, reason: 'sin match' }); continue; }
    // Mantener el margen actual (precio/costo) y recalcular el precio final.
    const ratio = p.cost > 0 ? (p.price / p.cost - 1) : ((p.marginPct || 0) / 100);
    const newPrice = roundPrice10(cost * (1 + ratio));
    const newMargin = cost > 0 ? +(((newPrice / cost) - 1) * 100).toFixed(2) : p.marginPct;
    matchedMap.set(p.id, {
      productId: p.id, code, name: p.name,
      oldCost: p.cost, newCost: cost, oldPrice: p.price, newPrice, marginPct: newMargin,
    });
  }
  return { matched: [...matchedMap.values()], unmatched };
}

// Aplica los cambios: por cada match, updateProduct {cost, price, marginPct} — que
// espeja a la variante y encola el sync a Tienda Nube (precio nuevo) si corresponde.
export async function applyBulkCost(rows: BulkCostRow[], userId?: string) {
  const { matched, unmatched } = await previewBulkCost(rows);
  const updated: BulkCostMatch[] = [];
  const errors: Array<BulkCostMatch & { error: string }> = [];
  for (const m of matched) {
    try {
      await updateProduct(m.productId, { cost: m.newCost, price: m.newPrice, marginPct: m.marginPct }, userId);
      updated.push(m);
    } catch (e: any) {
      errors.push({ ...m, error: e?.message || String(e) });
    }
  }
  return { updated, unmatched, errors };
}

// Renombrado masivo por código: [{ code, name }]. updateMany por item.
export async function bulkRenameProducts(items: Array<{ code: string; name: string }>) {
  let updated = 0;
  for (const it of items) {
    if (!it.code || !it.name) continue;
    const r = await prisma.product.updateMany({ where: { code: it.code }, data: { name: it.name } });
    updated += r.count;
  }
  return { updated };
}

export async function getProduct(id: string) {
  const p = await prisma.product.findUnique({
    where: { id },
    include: { variants: { include: { stocks: true, tnMapping: true } }, images: true, tnMapping: true, mlMapping: true },
  });
  if (!p) throw new NotFoundError('Product', id);
  return p;
}

export async function createProduct(data: ProductInput, userId?: string) {
  const id = data.id ?? randomId();
  const variants = data.variants && data.variants.length > 0
    ? data.variants
    : [{ name: 'default', attributes: {}, isDefault: true }];

  const created = await prisma.$transaction(async (tx) => {
    const product = await tx.product.create({
      data: {
        id,
        code: data.code,
        name: data.name,
        description: data.description ?? null,
        cost: data.cost ?? 0,
        marginPct: data.marginPct ?? 0,
        price: data.price ?? 0,
        promotionalPrice: data.promotionalPrice ?? null,
        weight: data.weight ?? null,
        width: data.width ?? null,
        height: data.height ?? null,
        depth: data.depth ?? null,
        seoTitle: data.seoTitle ?? null,
        seoDescription: data.seoDescription ?? null,
        handle: data.handle ?? null,
        videoUrl: data.videoUrl ?? null,
        tnCategoryIds: (data.tnCategoryIds ?? []) as any,
        categoryId: data.categoryId ?? null,
        subcategoryId: data.subcategoryId ?? null,
        brandId: data.brandId ?? null,
        supplierId: data.supplierId ?? null,
        publishedTn: data.publishedTn ?? false,
        publishedMeli: data.publishedMeli ?? false,
        active: data.active ?? true,
      },
    });

    for (const v of variants) {
      const vid = v.id ?? randomId();
      await tx.variant.create({
        data: {
          id: vid,
          productId: product.id,
          name: v.name ?? 'default',
          attributes: (v.attributes ?? {}) as any,
          // '' → null: un código/barcode vacío no debe ocupar el índice único
          // (si no, el segundo producto sin código choca con el primero).
          code: v.code || null,
          barcode: v.barcode || null,
          priceOverride: v.priceOverride ?? null,
          costOverride: v.costOverride ?? null,
          isDefault: v.isDefault ?? variants.length === 1,
        },
      });
      if (v.stocks) {
        for (const s of v.stocks) {
          await tx.stock.create({
            data: { id: `${vid}|${s.branchId}`, variantId: vid, branchId: s.branchId, qty: s.qty },
          });
        }
      }
    }

    return product;
  });

  await logAudit({
    userId,
    action: AUDIT_ACTIONS.CREATE,
    entity: 'product',
    entityId: created.id,
    after: created,
    description: `Producto creado: ${created.name}`,
  });

  // Si viene marcado como published_tn → encolar creaci\u00f3n en TN
  if (data.publishedTn) {
    await enqueueSync('push_product_create', { productId: created.id });
  }

  return getProduct(created.id);
}

export async function updateProduct(id: string, data: Partial<ProductInput>, userId?: string) {
  const before = await getProduct(id);
  const updated = await prisma.product.update({
    where: { id },
    data: {
      code: data.code ?? undefined,
      name: data.name ?? undefined,
      description: data.description ?? undefined,
      cost: data.cost ?? undefined,
      marginPct: data.marginPct ?? undefined,
      price: data.price ?? undefined,
      // null explícito = QUITAR la promo (se limpia en DB y se baja de TN). Solo se
      // ignora cuando el campo no viene (undefined).
      promotionalPrice: data.promotionalPrice === undefined ? undefined : data.promotionalPrice,
      weight: data.weight ?? undefined,
      width: data.width ?? undefined,
      height: data.height ?? undefined,
      depth: data.depth ?? undefined,
      seoTitle: data.seoTitle ?? undefined,
      seoDescription: data.seoDescription ?? undefined,
      handle: data.handle ?? undefined,
      videoUrl: data.videoUrl ?? undefined,
      tnCategoryIds: data.tnCategoryIds !== undefined ? (data.tnCategoryIds as any) : undefined,
      categoryId: data.categoryId ?? undefined,
      subcategoryId: data.subcategoryId ?? undefined,
      brandId: data.brandId ?? undefined,
      supplierId: data.supplierId ?? undefined,
      publishedTn: data.publishedTn ?? undefined,
      publishedMeli: data.publishedMeli ?? undefined,
      active: data.active ?? undefined,
    },
  });

  await logAudit({
    userId,
    action: AUDIT_ACTIONS.UPDATE,
    entity: 'product',
    entityId: id,
    before,
    after: updated,
    description: `Producto actualizado: ${updated.name}`,
  });

  // Si est\u00e1 publicado o se acaba de publicar → encolar sync
  // Sincronizar a TN si el producto esta PUBLICADO o ya esta ENLAZADO (tiene mapeo).
  // Enlazado = fuente de verdad: nombre/descripcion por push_product_update, y
  // precio/costo/codigo de barra por variante (push_variant_update de cada una).
  // PRODUCTO SIMPLE (una sola variante default): el precio/costo editado a nivel
  // producto debe reflejarse en la variante, porque a TN el precio se empuja POR
  // VARIANTE (push_variant_update usa priceOverride/costOverride). Sin esto, editar
  // el precio de un producto importado (cuya variante quedó con override) no
  // impactaba en Tienda Nube.
  if (before.variants.length === 1 && before.variants[0].isDefault) {
    const priceChanged = updated.price !== before.price;
    const costChanged = updated.cost !== before.cost;
    if (priceChanged || costChanged) {
      await prisma.variant.update({
        where: { id: before.variants[0].id },
        data: {
          priceOverride: priceChanged ? updated.price : undefined,
          costOverride: costChanged ? updated.cost : undefined,
        },
      });
    }
  }

  const isLinked = !!before.tnMapping;
  if (updated.publishedTn && !before.publishedTn && !isLinked) {
    await enqueueSync('push_product_create', { productId: id });
  } else if (isLinked || updated.publishedTn) {
    await enqueueSync('push_product_update', { productId: id });
    for (const v of before.variants) {
      await enqueueSync('push_variant_update', { variantId: v.id });
    }
  }

  return getProduct(id);
}

export async function deleteProduct(id: string, userId?: string, opts: { keepTn?: boolean } = {}) {
  const before = await getProduct(id);
  // Si est\u00e1 publicado en TN, encolar delete en TN antes de borrar local
  // (salvo keepTn: el usuario eligi\u00f3 "solo del POS" y deja el producto vivo en su tienda).
  if (before.tnMapping && !opts.keepTn) {
    await enqueueSync('push_product_delete', {
      productId: id,
      tnProductId: before.tnMapping.tnProductId,
    });
  }

  // Si el producto tiene historial (ventas o compras), un hard-delete violar\u00eda las FK
  // de SaleItem/PurchaseItem. En ese caso hacemos soft-delete (active=false) para
  // preservar el historial; el listado de productos filtra active=true, as\u00ed desaparece.
  const variantIds = before.variants.map((v) => v.id);
  const [saleCount, purchaseCount] = await Promise.all([
    prisma.saleItem.count({ where: { variantId: { in: variantIds } } }),
    prisma.purchaseItem.count({ where: { variantId: { in: variantIds } } }),
  ]);
  const hasHistory = saleCount > 0 || purchaseCount > 0;

  if (hasHistory) {
    await prisma.product.update({ where: { id }, data: { active: false } });
  } else {
    await prisma.product.delete({ where: { id } });
  }

  await logAudit({
    userId,
    action: AUDIT_ACTIONS.DELETE,
    entity: 'product',
    entityId: id,
    before,
    description: `Producto eliminado: ${before.name}${hasHistory ? ' (soft-delete, tiene historial)' : ''}`,
  });
}

export async function findByBarcode(barcode: string) {
  // Solo productos ACTIVOS: un producto dado de baja (active=false, p. ej. soft-delete
  // con historial) no debe resolver por escaneo igual que no aparece en el inventario.
  const variant = await prisma.variant.findFirst({
    where: { product: { active: true }, OR: [{ barcode }, { code: barcode }] },
    include: { product: true, stocks: true },
  });
  if (variant) return variant;
  const product = await prisma.product.findFirst({
    where: { active: true, code: barcode },
    include: { variants: { include: { stocks: true } } },
  });
  return product;
}
