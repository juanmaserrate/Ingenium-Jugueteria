import { prisma } from '../db.js';
import { adjustStock } from './stock.js';
import { enqueueSync } from '../sync/queue.js';
import { logAudit, AUDIT_ACTIONS } from '../utils/audit.js';
import { ValidationError } from '../utils/errors.js';
import { planDecision, reviewStatus, lineIsOpen, type CancelReview, type CancelLine } from './mlCancelMath.js';
import { loadReviews, loadReview, saveReview, invalidateHeld } from './mlCancelStore.js';

// =========================================================
// CANCELACIONES DE VENTAS ONLINE A DECIDIR (Mercado Libre y Tienda Nube)
// Antes, cuando se cancelaba una venta online, el stock volvía solo a la venta y a veces
// se revendía algo que no estaba físicamente. Ahora la cancelación NO repone nada: queda
// anotada acá y el administrador marca producto por producto cuándo VOLVIÓ (módulo
// "Cancelaciones"). No hay "no volvió": lo que no se marca sigue descontado / apartado.
// (Los nombres "ml" de archivos, colección y rutas quedaron de cuando era solo Mercado Libre.)
//  - Si la orden ya era una venta del sistema: la venta se anula igual (no cuenta en las
//    ventas del día) pero el stock de la sucursal queda descontado hasta que se decida.
//  - Si todavía no estaba asignada: el stock físico nunca bajó; las unidades quedan
//    APARTADAS del stock publicado (ML y Tienda Nube) hasta que se decida.
// =========================================================

type PendingRow = { mlOrderId?: string; tnOrderId?: string; number: string | null; customerName: string; total: number; items: unknown; rawPayload?: unknown };
type SaleRow = { id: string; number: number; branchId: string; items: Array<{ variantId: string; productNameSnap: string; variantNameSnap: string | null; qty: number; unitPrice: number }> };

const cleanVariant = (name: string | null | undefined, manyVariants: boolean) => (manyVariants && name && name !== 'default' ? name : null);
const VARIANT_SELECT = { name: true, code: true, barcode: true, product: { select: { name: true, code: true, _count: { select: { variants: true } } } } } as const;

/**
 * Anota la cancelación para decidir. Devuelve null si no hay ningún producto del sistema.
 * - channel: 'ml' (por defecto) o 'tn'.
 * - sale: si la orden ya era una venta del sistema (las líneas salen de la venta).
 * - id / kind 'edit': para una edición de Tienda Nube que sacó productos de una orden pendiente
 *   (pending.items trae SOLO lo que se sacó).
 */
export async function createCancelReview(input: { channel?: 'ml' | 'tn'; pending: PendingRow; sale?: SaleRow | null; id?: string; kind?: 'cancel' | 'edit' }): Promise<CancelReview | null> {
  const { pending, sale } = input;
  const channel = input.channel ?? 'ml';
  const orderId = String((channel === 'tn' ? pending.tnOrderId : pending.mlOrderId) ?? '');
  if (!orderId) return null;
  let lines: CancelLine[] = [];

  if (sale) {
    const vars = await prisma.variant.findMany({
      where: { id: { in: sale.items.map((i) => i.variantId) } },
      select: { id: true, code: true, barcode: true, product: { select: { code: true, _count: { select: { variants: true } } } } },
    });
    const vm = new Map(vars.map((v) => [v.id, v]));
    lines = sale.items.map((it, i) => {
      const v = vm.get(it.variantId);
      return {
        id: `l${i + 1}`, variantId: it.variantId, name: it.productNameSnap,
        variant: cleanVariant(it.variantNameSnap, (v?.product._count.variants ?? 1) > 1),
        code: v?.barcode || v?.code || v?.product.code || null, title: null,
        qty: it.qty, unitPrice: it.unitPrice, decision: null,
      };
    });
  } else if (channel === 'tn') {
    const items = (Array.isArray(pending.items) ? pending.items : []) as any[];
    const ids = [...new Set(items.map((i) => String(i?.tnVariantId ?? '')).filter(Boolean))];
    const maps = ids.length ? await prisma.variantTnMapping.findMany({ where: { tnVariantId: { in: ids } }, select: { tnVariantId: true, variantId: true, variant: { select: VARIANT_SELECT } } }) : [];
    lines = items.map((it, i) => {
      const hit = maps.find((m) => m.tnVariantId === String(it?.tnVariantId ?? ''));
      const title = [it?.productName, it?.variantName].filter(Boolean).join(' – ') || null;
      return {
        id: `l${i + 1}`, variantId: hit?.variantId ?? null,
        name: hit?.variant.product.name ?? String(it?.productName ?? 'Producto'),
        variant: hit ? cleanVariant(hit.variant.name, hit.variant.product._count.variants > 1) : (it?.variantName ? String(it.variantName) : null),
        code: hit ? (hit.variant.barcode || hit.variant.code || hit.variant.product.code || null) : null,
        title, qty: Math.max(0, Math.round(Number(it?.qty) || 0)), unitPrice: Number(it?.unitPrice) || 0, decision: null,
      };
    });
  } else {
    const items = (Array.isArray(pending.items) ? pending.items : []) as any[];
    const itemIds = [...new Set(items.map((i) => String(i?.mlItemId ?? '')).filter(Boolean))];
    const maps = itemIds.length ? await prisma.variantMeliMapping.findMany({
      where: { mlItemId: { in: itemIds } },
      select: { mlItemId: true, mlVariationId: true, variantId: true, variant: { select: VARIANT_SELECT } },
    }) : [];
    lines = items.map((it, i) => {
      const list = maps.filter((m) => m.mlItemId === String(it?.mlItemId ?? ''));
      const v = it?.mlVariationId != null && it.mlVariationId !== '' ? String(it.mlVariationId) : null;
      const hit = (v && list.find((m) => m.mlVariationId === v)) || list.find((m) => !m.mlVariationId) || list[0];
      return {
        id: `l${i + 1}`, variantId: hit?.variantId ?? null,
        name: hit?.variant.product.name ?? String(it?.title ?? it?.mlItemId ?? 'Producto'),
        variant: hit ? cleanVariant(hit.variant.name, hit.variant.product._count.variants > 1) : null,
        code: hit ? (hit.variant.barcode || hit.variant.code || hit.variant.product.code || null) : null,
        title: it?.title ? String(it.title) : null,
        qty: Math.max(0, Math.round(Number(it?.qty) || 0)), unitPrice: Number(it?.unitPrice) || 0, decision: null,
      };
    });
  }
  lines = lines.filter((l) => l.qty > 0);
  if (!lines.some((l) => l.variantId)) return null;

  const raw = pending.rawPayload as any;
  const review: CancelReview = {
    id: input.id ?? (channel === 'tn' ? `tn-${orderId}` : orderId),
    channel, kind: input.kind ?? 'cancel',
    mlOrderId: orderId, number: pending.number ?? null,
    customerName: pending.customerName, total: pending.total,
    orderDate: ((channel === 'tn' ? raw?.created_at : raw?.date_created) as string | undefined) ?? null,
    cancelledAt: new Date().toISOString(),
    assigned: !!sale, branchId: sale?.branchId ?? null, saleId: sale?.id ?? null, saleNumber: sale?.number ?? null,
    status: 'pending', lines,
  };
  review.status = reviewStatus(review);
  await saveReview(review);
  return review;
}

/** Listado para la pantalla, con el stock actual de cada producto por sucursal. */
export async function listCancelReviews(status: 'pending' | 'done') {
  const all = (await loadReviews()).filter((r) => r.status === status);
  const since = Date.now() - 90 * 24 * 3600 * 1000;
  const rows = (status === 'done' ? all.filter((r) => new Date(r.cancelledAt).getTime() >= since) : all)
    .sort((a, b) => b.cancelledAt.localeCompare(a.cancelledAt)).slice(0, 300);
  const variantIds = [...new Set(rows.flatMap((r) => r.lines.map((l) => l.variantId).filter(Boolean) as string[]))];
  const stocks = variantIds.length ? await prisma.stock.findMany({ where: { variantId: { in: variantIds } }, select: { variantId: true, branchId: true, qty: true } }) : [];
  const stockOf = (variantId: string | null) => (variantId ? Object.fromEntries(stocks.filter((s) => s.variantId === variantId).map((s) => [s.branchId, s.qty])) : null);
  return rows.map((r) => ({ ...r, lines: r.lines.map((l) => ({ ...l, stock: stockOf(l.variantId) })) }));
}

export async function countPendingCancelReviews(): Promise<number> {
  return (await loadReviews()).filter((r) => r.status === 'pending').length;
}

// Una decisión a la vez por cancelación (doble clic / dos computadoras): el servidor es uno solo.
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(key, run);
  void run.finally(() => { if (locks.get(key) === run) locks.delete(key); }).catch(() => {});
  return run;
}

/** Marca que un producto de una cancelación VOLVIÓ al stock (todas las unidades o algunas). */
export async function decideCancelLine(reviewId: string, lineId: string, input: { restoreQty: number }, user: { userId?: string | null }) {
  return withLock(reviewId, async () => {
    const review = await loadReview(reviewId);
    if (!review) throw new ValidationError('Cancelación no encontrada');
    let plan;
    try { plan = planDecision(review, lineId, input); } catch (e: any) { throw new ValidationError(e.message); }
    const { line, restoreQty, remaining, move } = plan;

    if (move) {
      const branch = await prisma.branch.findUnique({ where: { id: move.branchId }, select: { id: true } });
      if (!branch) throw new ValidationError('Sucursal inexistente');
    }
    const who = user.userId ? await prisma.user.findUnique({ where: { id: user.userId }, select: { name: true, lastname: true } }).catch(() => null) : null;
    const ref = `orden ${review.channel === 'tn' ? 'Tienda Nube' : 'ML'} #${review.number ?? review.mlOrderId}`;
    const applied = move?.delta ?? 0;

    await prisma.$transaction(async (tx) => {
      if (move) await adjustStock(move.variantId, move.branchId, move.delta, { tx, reason: `Cancelación ${ref}: volvió al stock` });
      const decision = {
        restoreQty, discardQty: 0, branchId: move?.branchId ?? null, at: new Date().toISOString(),
        userId: user.userId ?? null, userName: who ? `${who.name} ${who.lastname || ''}`.trim() : null, applied,
      };
      if (remaining > 0) {
        // Volvieron algunas: quedan anotadas aparte y el resto sigue esperando en la misma línea.
        const n = review.lines.filter((l) => l.id.startsWith(`${line.id}-r`)).length + 1;
        review.lines.push({ ...line, id: `${line.id}-r${n}`, qty: restoreQty, decision });
        line.qty = remaining;
      } else {
        line.decision = decision;
      }
      review.status = reviewStatus(review);
      await saveReview(review, tx);
    });

    invalidateHeld(); // ya confirmado en la base: lo apartado se recalcula
    await logAudit({
      userId: user.userId ?? undefined, action: AUDIT_ACTIONS.STOCK_ADJUSTED, entity: 'ml_cancel_review', entityId: review.id,
      description: `Cancelación ${ref} · ${line.name}: volvieron ${restoreQty}${remaining ? ` (faltan ${remaining})` : ''}${applied ? ` (stock +${applied} en ${move!.branchId})` : ''}`,
    });
    // Se re-publica siempre: cambió el stock físico y/o se liberó lo apartado.
    await enqueueSync('push_stock', { variantId: line.variantId! });
    return { ok: true, review, applied, open: review.lines.filter(lineIsOpen).length };
  });
}
