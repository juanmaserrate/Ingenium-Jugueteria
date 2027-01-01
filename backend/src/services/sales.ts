import { prisma } from '../db.js';
import { Prisma } from '@prisma/client';
import { NotFoundError, StockInsufficientError, ValidationError } from '../utils/errors.js';
import { logAudit, AUDIT_ACTIONS } from '../utils/audit.js';
import { randomId } from '../utils/crypto.js';
import { nextCounter } from './counters.js';
import { adjustStock, releaseReserved } from './stock.js';
import { enqueueSync } from '../sync/queue.js';
import { redeemSena, reactivateSenasOfSale, releaseSenaItemsForSale } from './senas.js';
import { redeemCreditNote } from './returns.js';
import { buildCostMetaForPromo } from './paymentCost.js';

export type SalePaymentInput = {
  methodId: string;
  methodName: string;
  amount: number;
  // ¿Este medio de pago impacta la caja (efectivo)? Lo decide la config del front.
  affectsCash?: boolean;
  // Si el pago es con una SEÑA, su id. La seña ya entró a la caja al crearse, así
  // que este pago NO mueve la caja (affectsCash=false) ni suma a lo facturado.
  senaId?: string | null;
  // Si la seña es mayor que lo que cubre en la venta: cómo se devuelve el sobrante.
  senaRefund?: { methodId?: string | null; methodName?: string | null; affectsCash?: boolean } | null;
  // Si el pago es con un VALE (nota de crédito), su id. No mueve la caja; se canjea
  // (marca usado) al confirmar la venta.
  creditNoteId?: string | null;
  // Snapshot de costos del pago. Si no viene (POS), se calcula desde la promo (methodId).
  costMeta?: any;
};

// Fallback cuando el front no manda affectsCash: tratamos efectivo por id conocido.
function isCashMethod(methodId: string) {
  return ['cash', 'efectivo', 'efvo'].includes((methodId || '').toLowerCase());
}

// Redondeo monetario a 2 decimales con corrección de Number.EPSILON
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
// Plata en formato argentino para textos ($10.000 / $1.234,50).
// Se arma a mano para no depender del idioma instalado en el servidor.
const fmtMoney = (n: number) => {
  const [int, dec] = round2(Math.abs(n)).toFixed(2).split('.');
  return (n < 0 ? '-$' : '$') + int.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (dec === '00' ? '' : ',' + dec);
};


export type SaleItemInput = {
  variantId: string;
  qty: number;
  unitPrice: number;
  discountPct?: number | null;
  discountFixed?: number | null;
  priceOverridden?: boolean;
};

export type SaleInput = {
  id?: string;
  branchId: string;
  sellerId?: string | null;
  sellerName?: string | null;
  customerId?: string | null;
  items: SaleItemInput[];
  payments: SalePaymentInput[];
  discountGlobalPct?: number | null;
  discountGlobalFixed?: number | null;
  surchargeGlobalPct?: number | null;
  surchargeGlobalFixed?: number | null;
  source?: 'pos' | 'tn' | 'ml';
  tnOrderId?: string | null;
  offlineId?: string | null;
  datetime?: Date;
};

export async function listSales(opts: { branchId?: string; limit?: number; from?: string; to?: string; status?: string; source?: string; customerId?: string } = {}) {
  const where: any = {};
  if (opts.branchId) where.branchId = opts.branchId;
  if (opts.status) where.status = opts.status;
  if (opts.source) where.source = opts.source;
  if (opts.customerId) where.customerId = opts.customerId;
  if (opts.from || opts.to) {
    where.datetime = {};
    if (opts.from) where.datetime.gte = new Date(opts.from);
    if (opts.to) where.datetime.lt = new Date(opts.to);
  }
  const sales = await prisma.sale.findMany({
    where: Object.keys(where).length ? where : undefined,
    include: { items: true, payments: true, customer: true },
    orderBy: { datetime: 'desc' },
    take: opts.limit ?? 1000,
  });
  return withOnlineOrderNumber(sales);
}

// A las ventas online se les agrega el número con el que figuran en su canal, para poder
// buscarlas allá:
//  - Mercado Libre (mlOrderNumber): el que muestra ML en "Ventas" (el del carrito si fue una
//    compra de varios productos, si no el de la orden). Las ventas viejas sin la orden
//    guardada usan el número que quedó en offlineId ("ml_<orden>").
//  - Tienda Nube (tnOrderNumber): el número de orden de la tienda (#1234), no el id interno.
// Además va el enlace para abrir esa venta en su canal (mlOrderUrl / tnOrderUrl).

// Dirección del administrador de Tienda Nube ("https://<tienda>.mitiendanube.com"). Se le
// pregunta a TN una vez y se recuerda; si no responde rápido, la venta sale sin enlace.
let tnAdminBaseCache: { at: number; base: string | null } | null = null;
async function tnAdminBase(): Promise<string | null> {
  if (tnAdminBaseCache && (tnAdminBaseCache.base || Date.now() - tnAdminBaseCache.at < 10 * 60_000)) return tnAdminBaseCache.base;
  let base: string | null = null;
  try {
    const { getTnClient } = await import('../tiendanube/client.js');
    const tn = await getTnClient();
    if (tn) {
      const store: any = await Promise.race([tn.getStore(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))]);
      const domain = String(store?.original_domain ?? '').trim().toLowerCase();
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) base = `https://${domain}`;
    }
  } catch { /* sin enlace por ahora */ }
  tnAdminBaseCache = { at: Date.now(), base };
  return base;
}

async function withOnlineOrderNumber<T extends { id: string; source: string | null; offlineId: string | null; tnOrderId: string | null }>(sales: T[]): Promise<Array<T & { mlOrderNumber: string | null; tnOrderNumber: string | null; mlOrderUrl: string | null; tnOrderUrl: string | null }>> {
  const CHUNK = 5000;
  const mlIds = sales.filter((s) => s.source === 'ml').map((s) => s.id);
  const mlBySale = new Map<string, string>();
  for (let i = 0; i < mlIds.length; i += CHUNK) {
    const rows = await prisma.mlOrderPending.findMany({
      where: { assignedSaleId: { in: mlIds.slice(i, i + CHUNK) } },
      select: { assignedSaleId: true, number: true, mlOrderId: true },
    });
    for (const r of rows) if (r.assignedSaleId) mlBySale.set(r.assignedSaleId, r.number || r.mlOrderId);
  }
  const tnOrderIds = [...new Set(sales.filter((s) => s.source === 'tn' && s.tnOrderId).map((s) => s.tnOrderId as string))];
  const tnByOrder = new Map<string, string>();
  for (let i = 0; i < tnOrderIds.length; i += CHUNK) {
    const rows = await prisma.tnOrderPending.findMany({
      where: { tnOrderId: { in: tnOrderIds.slice(i, i + CHUNK) } },
      select: { tnOrderId: true, number: true },
    });
    for (const r of rows) if (r.number) tnByOrder.set(r.tnOrderId, r.number);
  }
  const tnBase = tnOrderIds.length ? await tnAdminBase() : null;
  return sales.map((s) => {
    const mlOrderNumber = s.source !== 'ml' ? null
      : mlBySale.get(s.id) ?? (s.offlineId?.startsWith('ml_') ? s.offlineId.slice(3) : null);
    const isTn = s.source === 'tn' && !!s.tnOrderId;
    return {
      ...s,
      mlOrderNumber,
      tnOrderNumber: isTn ? tnByOrder.get(s.tnOrderId as string) ?? null : null,
      mlOrderUrl: mlOrderNumber && /^\d+$/.test(mlOrderNumber) ? `https://www.mercadolibre.com.ar/ventas/${mlOrderNumber}/detalle` : null,
      tnOrderUrl: isTn && tnBase && /^\d+$/.test(s.tnOrderId as string) ? `${tnBase}/admin/v2/orders/${s.tnOrderId}` : null,
    };
  });
}

export async function getSale(id: string) {
  const sale = await prisma.sale.findUnique({
    where: { id },
    include: { items: true, payments: true, customer: true, branch: true, seller: true },
  });
  if (!sale) throw new NotFoundError('Sale', id);
  return (await withOnlineOrderNumber([sale]))[0];
}

function computeItemSubtotal(item: SaleItemInput): number {
  const base = item.qty * item.unitPrice;
  const pct = item.discountPct ? (base * item.discountPct) / 100 : 0;
  const fixed = item.discountFixed ?? 0;
  return Math.max(0, base - pct - fixed);
}

export async function confirmSale(input: SaleInput, opts: { userId?: string; allowNegative?: boolean } = {}) {
  if (!input.items || input.items.length === 0) throw new ValidationError('La venta no tiene items');
  if (!input.payments || input.payments.length === 0) throw new ValidationError('La venta no tiene pagos');

  // Idempotencia: si el front reintenta una venta offline con el mismo offlineId,
  // no la duplicamos (devolvemos la que ya se creó).
  if (input.offlineId) {
    const dup = await prisma.sale.findFirst({ where: { offlineId: input.offlineId } });
    if (dup) return getSale(dup.id);
  }

  const itemsSubtotal = round2(input.items.reduce((s, it) => s + computeItemSubtotal(it), 0));
  const discountGlobal = round2(
    (input.discountGlobalPct ? (itemsSubtotal * input.discountGlobalPct) / 100 : 0) +
    (input.discountGlobalFixed ?? 0)
  );
  const surchargeGlobal = round2(
    (input.surchargeGlobalPct ? (itemsSubtotal * input.surchargeGlobalPct) / 100 : 0) +
    (input.surchargeGlobalFixed ?? 0)
  );
  const total = round2(Math.max(0, itemsSubtotal - discountGlobal + surchargeGlobal));
  const paymentsTotal = round2(input.payments.reduce((s, p) => s + p.amount, 0));
  // Tolerancia de $0.02 para absorber imprecisiones de coma flotante en pagos mixtos
  if (Math.abs(paymentsTotal - total) > 0.02) {
    throw new ValidationError(`Total de pagos ${paymentsTotal} no coincide con total ${total}`);
  }

  const saleDatetime = input.datetime ?? new Date();
  // Costo de cada pago (fuera de la transacción: lee config). Si el front lo manda (TN),
  // se respeta; si no (POS), se calcula desde la promo. Señas/vales no tienen costo.
  const paymentCosts = await Promise.all(
    input.payments.map(async (p) => {
      if (p.costMeta) return p.costMeta;
      if (p.senaId || p.creditNoteId) return null;
      try { return await buildCostMetaForPromo(p.methodId, p.amount, saleDatetime); } catch { return null; }
    }),
  );

  // Atomic: validate stock, decrement, create sale, create cash movement
  let sale: string;
  // Productos señados que no se llevaron en esta venta: vuelven al stock y se republican online.
  let senaReturnedVariants: string[] = [];
  try {
  sale = await prisma.$transaction(async (tx) => {
    // Señas con productos que se usan en esta venta: sus unidades dejan de estar apartadas
    // (las de esta sucursal se venden ahora; el resto se libera) ANTES de validar el stock.
    const senaIds = input.payments.map((p) => p.senaId).filter(Boolean) as string[];
    if (senaIds.length) senaReturnedVariants = (await releaseSenaItemsForSale(senaIds, input.branchId, tx, input.items.map((i) => ({ variantId: i.variantId, qty: i.qty })))).map((r) => r.variantId);
    // Validate stock per item
    for (const it of input.items) {
      const stock = await tx.stock.findUnique({
        where: { variantId_branchId: { variantId: it.variantId, branchId: input.branchId } },
      });
      const available = (stock?.qty ?? 0) - (stock?.reservedQty ?? 0) - (stock?.senadoQty ?? 0);
      if (!opts.allowNegative && available < it.qty) {
        throw new StockInsufficientError(it.variantId, input.branchId, available, it.qty);
      }
    }

    // Build snapshots
    const variantIds = input.items.map((i) => i.variantId);
    const variants = await tx.variant.findMany({
      where: { id: { in: variantIds } },
      include: { product: true },
    });
    const vmap = new Map(variants.map((v) => [v.id, v]));

    const number = await nextCounter(`sale_${input.branchId}_${new Date().getFullYear()}`, tx);
    const saleId = input.id ?? randomId();
    const datetime = saleDatetime;

    await tx.sale.create({
      data: {
        id: saleId,
        number,
        datetime,
        branchId: input.branchId,
        sellerId: input.sellerId ?? null,
        sellerName: input.sellerName ?? null,
        customerId: input.customerId ?? null,
        itemsSubtotal,
        discountTotal: discountGlobal,
        surchargeTotal: surchargeGlobal,
        total,
        discountGlobalPct: input.discountGlobalPct ?? null,
        discountGlobalFixed: input.discountGlobalFixed ?? null,
        surchargeGlobalPct: input.surchargeGlobalPct ?? null,
        surchargeGlobalFixed: input.surchargeGlobalFixed ?? null,
        status: 'confirmed',
        source: input.source ?? 'pos',
        tnOrderId: input.tnOrderId ?? null,
        offlineId: input.offlineId ?? null,
      },
    });

    for (const it of input.items) {
      const v = vmap.get(it.variantId);
      await tx.saleItem.create({
        data: {
          id: randomId(),
          saleId,
          variantId: it.variantId,
          productNameSnap: v?.product.name ?? '',
          variantNameSnap: v?.name ?? null,
          qty: it.qty,
          unitPrice: it.unitPrice,
          costSnapshot: v?.costOverride ?? v?.product.cost ?? 0,
          discountPct: it.discountPct ?? null,
          discountFixed: it.discountFixed ?? null,
          priceOverridden: it.priceOverridden ?? false,
          subtotal: round2(computeItemSubtotal(it)),
        },
      });
      // Decrement stock (atómico + guarda contra oversell por concurrencia)
      await adjustStock(it.variantId, input.branchId, -it.qty, {
        skipTnSync: true,
        tx,
        noNegative: !opts.allowNegative,
        reason: `Sale ${saleId}`,
      });
    }

    // Señas usadas en esta venta, para que el renglón de la caja muestre la venta completa.
    const senasUsed: Array<{ number: number; amount: number }> = [];
    for (let pi = 0; pi < input.payments.length; pi++) {
      const p = input.payments[pi];
      await tx.salePayment.create({
        data: {
          id: randomId(),
          saleId,
          methodId: p.methodId,
          methodName: p.methodName,
          amount: p.amount,
          costMeta: paymentCosts[pi] ?? undefined,
        },
      });
      // Pago con seña → marcarla como usada, validando cliente y monto.
      if (p.senaId) {
        const used = await redeemSena(p.senaId, saleId, { amount: p.amount, customerId: input.customerId ?? null, refund: p.senaRefund ?? null, branchId: input.branchId, userId: opts.userId ?? null, tx });
        if (p.amount > 0) senasUsed.push({ number: used.number, amount: p.amount });
      }
      // Pago con vale (nota de crédito) → canjearlo (una sola vez, valida vencimiento/monto).
      if (p.creditNoteId) await redeemCreditNote(p.creditNoteId, saleId, { amount: p.amount, customerId: input.customerId ?? null, tx });
    }

    // Movimiento de caja: SOLO los pagos en efectivo entran al cajón. Señas y vales
    // NO mueven la caja al canjearse (la seña ya entró al crearse; el vale es saldo
    // a favor, no efectivo físico), aunque el front no mande affectsCash=false.
    const cashIn = round2(input.payments.reduce(
      (s, p) => {
        if (p.senaId || p.creditNoteId) return s;
        return s + ((p.affectsCash ?? isCashMethod(p.methodId)) ? p.amount : 0);
      },
      0,
    ));
    if (cashIn !== 0) {
      await tx.cashMovement.create({
        data: {
          id: randomId(),
          datetime,
          branchId: input.branchId,
          type: 'sale',
          amountIn: cashIn,
          amountOut: 0,
          // Con seña, a la caja entra solo la diferencia: se aclara el total de la venta y
          // la seña (que ya entró el día que se dejó) para que no parezca una venta menor.
          description: senasUsed.length
            ? `Venta #${number} · total ${fmtMoney(total)} · ${senasUsed.map((x) => `seña #${x.number} ${fmtMoney(x.amount)}`).join(' + ')} ya cobrada${senasUsed.length > 1 ? 's' : ''}`
            : `Venta #${number}`,
          refId: saleId,
          userId: input.sellerId ?? null,
        },
      });
    }

    return saleId;
  });
  } catch (e) {
    // Carrera: otra request con el mismo offlineId creó la venta en paralelo.
    // El índice único de offlineId dispara P2002 → devolvemos la venta existente
    // en vez de duplicarla (garantía real de idempotencia, no best-effort).
    if (input.offlineId && (e as any)?.code === 'P2002') {
      const dup = await prisma.sale.findFirst({ where: { offlineId: input.offlineId } });
      if (dup) return getSale(dup.id);
    }
    throw e;
  }

  await logAudit({
    userId: opts.userId ?? input.sellerId ?? undefined,
    action: AUDIT_ACTIONS.SALE_CONFIRMED,
    entity: 'sale',
    entityId: sale,
    description: `Venta confirmada (${input.source ?? 'pos'})`,
  });

  // Enqueue stock sync per variant
  const uniqueVariants = [...new Set([...input.items.map((i) => i.variantId), ...senaReturnedVariants])];
  for (const vid of uniqueVariants) {
    await enqueueSync('push_stock', { variantId: vid });
  }

  // Si la venta viene de TN → marcar la orden como EMPAQUETADA (armada), no enviada.
  if (input.tnOrderId) {
    await enqueueSync('pack_tn_order', { tnOrderId: input.tnOrderId, saleId: sale });
  }

  const saved = await getSale(sale);

  // Aviso push a la app móvil (best-effort, no frena la venta ni espera a Expo).
  try {
    const { notifySalePush } = await import('./push.js');
    const br = await prisma.branch.findUnique({ where: { id: input.branchId } }).catch(() => null);
    void notifySalePush({
      number: (saved as any)?.number ?? '', branchName: br?.name || input.branchId,
      total: (saved as any)?.total ?? total, source: input.source, itemsCount: input.items.length,
    });
  } catch { /* no fatal */ }

  return saved;
}

export async function cancelSale(
  id: string,
  opts: { userId?: string; reason?: string; returnToTn?: boolean; restock?: boolean } = {},
) {
  const sale = await getSale(id);
  if (sale.status !== 'confirmed') throw new ValidationError('Solo se pueden cancelar ventas confirmadas');
  // restock === false: se anula la venta pero el stock NO vuelve a la sucursal (cancelación de
  // Mercado Libre que queda a decidir en "Cancelaciones ML", ver services/mlCancelReview.ts).
  const restock = opts.restock !== false;
  // Por defecto se devuelven los productos a Tienda Nube (se re-empuja el stock
  // restaurado). Si returnToTn === false, el stock local se restaura igual pero
  // NO se sincroniza a TN (el operador decidió no reponer online).
  const returnToTn = opts.returnToTn !== false;

  await prisma.$transaction(async (tx) => {
    // Guarda atómica: solo cancela si la venta SIGUE confirmada. Si dos cancelaciones
    // llegan a la vez, solo una gana el updateMany (count===1); la otra aborta la tx
    // → no se restaura stock dos veces ni se revierte la caja por duplicado.
    const guard = await tx.sale.updateMany({ where: { id, status: 'confirmed' }, data: { status: 'cancelled' } });
    if (guard.count !== 1) throw new ValidationError('La venta ya fue cancelada');
    // Restore stock
    for (const it of restock ? sale.items : []) {
      await adjustStock(it.variantId, sale.branchId, it.qty, {
        skipTnSync: true,
        tx,
        reason: `Cancel sale ${id}`,
      });
    }
    // Movimiento compensatorio: revierte SOLO el efectivo que esta venta meti\u00f3 en caja
    // (puede ser menos que el total si se pag\u00f3 parte con tarjeta/transferencia).
    const booked = await tx.cashMovement.aggregate({
      _sum: { amountIn: true },
      where: { refId: id, type: 'sale' },
    });
    const cashToReverse = booked._sum.amountIn ?? 0;
    if (cashToReverse > 0) {
      await tx.cashMovement.create({
        data: {
          id: randomId(),
          datetime: new Date(),
          branchId: sale.branchId,
          type: 'adjustment',
          amountIn: 0,
          amountOut: cashToReverse,
          description: `Cancelaci\u00f3n venta #${sale.number}${opts.reason ? ' - ' + opts.reason : ''}`,
          refId: id,
          userId: opts.userId ?? null,
        },
      });
    }
    // Las señas usadas en esta venta vuelven a quedar disponibles para el cliente.
    await reactivateSenasOfSale(id, { userId: opts.userId ?? null, tx });
    // El estado ya se fijó a 'cancelled' arriba (guarda atómica).
  });

  await logAudit({
    userId: opts.userId,
    action: AUDIT_ACTIONS.SALE_CANCELLED,
    entity: 'sale',
    entityId: id,
    description: opts.reason,
  });

  if (returnToTn) {
    for (const it of sale.items) {
      await enqueueSync('push_stock', { variantId: it.variantId });
    }
  }
}
