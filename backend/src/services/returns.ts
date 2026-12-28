import { prisma } from '../db.js';
import { logAudit, AUDIT_ACTIONS } from '../utils/audit.js';
import { randomId } from '../utils/crypto.js';
import { nextCounter } from './counters.js';
import { adjustStock } from './stock.js';
import { enqueueSync } from '../sync/queue.js';
import { ValidationError } from '../utils/errors.js';

export type ReturnItemInput = { variantId: string; qty: number; unitPrice: number; returnToTn?: boolean };

// Mismo criterio que ventas/gastos: un reintegro impacta la caja solo si es efectivo.
function isCashMethod(methodId: string) {
  return ['cash', 'efectivo', 'efvo'].includes((methodId || '').toLowerCase());
}

export type ReturnInput = {
  branchId: string;
  originalSaleId?: string | null;
  customerId?: string | null;
  returnedItems: ReturnItemInput[];
  takenItems: ReturnItemInput[];
  refundPayments?: Array<{ methodId: string; methodName: string; amount: number; affectsCash?: boolean }>;
  emitCreditNote?: boolean;
  reason?: string;
  userId?: string;
  source?: 'pos' | 'tn_cancelled' | 'ml_cancelled';
  tnOrderId?: string | null;
};

export async function listReturns(opts: { branchId?: string; from?: string; to?: string; limit?: number } = {}) {
  const where: any = {};
  if (opts.branchId) where.branchId = opts.branchId;
  if (opts.from || opts.to) {
    where.datetime = {};
    if (opts.from) where.datetime.gte = new Date(opts.from);
    if (opts.to) where.datetime.lt = new Date(opts.to);
  }
  return prisma.return.findMany({
    where: Object.keys(where).length ? where : undefined,
    orderBy: { datetime: 'desc' },
    take: opts.limit && opts.limit > 0 ? opts.limit : 1000,
  });
}

export async function listCreditNotes() {
  return prisma.creditNote.findMany({ orderBy: { issuedAt: 'desc' }, take: 100000 });
}

// Busca un vale por código y valida que se pueda usar (no canjeado, no vencido).
// Lo usa el POS antes de aplicarlo como pago.
export async function lookupCreditNote(code: string) {
  const cn = await prisma.creditNote.findUnique({ where: { code: code.trim() } });
  if (!cn) throw new ValidationError('Vale no encontrado');
  if (cn.redeemedAt) throw new ValidationError(`El vale ${cn.code} ya fue usado`);
  if (cn.expiresAt && cn.expiresAt.getTime() < Date.now()) throw new ValidationError(`El vale ${cn.code} está vencido`);
  return cn;
}

// Canjea un vale (nota de crédito) dentro de la venta: valida estado, vencimiento
// y monto, y lo marca usado de forma ATÓMICA (un vale = una sola vez).
export async function redeemCreditNote(
  creditNoteId: string,
  saleId: string,
  opts: { amount?: number; customerId?: string | null; tx?: any } = {},
) {
  const client = opts.tx ?? prisma;
  const cn = await client.creditNote.findUnique({ where: { id: creditNoteId } });
  if (!cn) throw new ValidationError('Vale no encontrado');
  if (cn.redeemedAt) throw new ValidationError(`El vale ${cn.code} ya fue usado`);
  if (cn.expiresAt && cn.expiresAt.getTime() < Date.now()) throw new ValidationError(`El vale ${cn.code} está vencido`);
  if (cn.customerId && opts.customerId && cn.customerId !== opts.customerId) {
    throw new ValidationError(`El vale ${cn.code} es de otro cliente`);
  }
  if (opts.amount != null && opts.amount > cn.amount + 0.01) {
    throw new ValidationError(`El vale ${cn.code} es por $${cn.amount} y no cubre $${opts.amount}`);
  }
  // Marca usado SOLO si sigue sin canjear → evita reuso concurrente/infinito.
  const res = await client.creditNote.updateMany({
    where: { id: creditNoteId, redeemedAt: null },
    data: { redeemedAt: new Date(), redeemedSaleId: saleId },
  });
  if (res.count !== 1) throw new ValidationError(`El vale ${cn.code} ya fue usado`);
  return cn;
}

export async function processReturn(input: ReturnInput) {
  if (input.returnedItems.length === 0 && input.takenItems.length === 0) {
    throw new ValidationError('La devoluci\u00f3n no tiene items');
  }
  const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

  // Si la devoluci\u00f3n referencia una VENTA original, validamos contra ella: no se
  // puede devolver un producto que no se vendi\u00f3, ni m\u00e1s cantidad que la vendida
  // (contando devoluciones previas), y el precio unitario se toma de la venta real
  // (no del cliente) para que no se pueda inflar el reintegro.
  if (input.originalSaleId) {
    const sale = await prisma.sale.findUnique({
      where: { id: input.originalSaleId },
      include: { items: true },
    });
    if (!sale) throw new ValidationError('La venta original no existe');
    const soldQty = new Map<string, number>();
    const soldPrice = new Map<string, number>();
    for (const it of sale.items) {
      soldQty.set(it.variantId, (soldQty.get(it.variantId) ?? 0) + it.qty);
      soldPrice.set(it.variantId, it.unitPrice);
    }
    // Cantidades ya devueltas de esta venta (en devoluciones anteriores).
    const prev = await prisma.return.findMany({ where: { originalSaleId: input.originalSaleId } });
    const alreadyReturned = new Map<string, number>();
    for (const r of prev) {
      for (const it of ((r.returnedItems as any[]) ?? [])) {
        alreadyReturned.set(it.variantId, (alreadyReturned.get(it.variantId) ?? 0) + (Number(it.qty) || 0));
      }
    }
    for (const it of input.returnedItems) {
      if (!soldQty.has(it.variantId)) {
        throw new ValidationError('Se intenta devolver un producto que no est\u00e1 en la venta original');
      }
      const cap = soldQty.get(it.variantId)!;
      const prevQty = alreadyReturned.get(it.variantId) ?? 0;
      if (prevQty + it.qty > cap) {
        throw new ValidationError(`No se puede devolver m\u00e1s de lo vendido (vendido ${cap}, ya devuelto ${prevQty}, ped\u00eds ${it.qty})`);
      }
      // Precio real de la venta (evita reintegros inflados).
      it.unitPrice = soldPrice.get(it.variantId) ?? it.unitPrice;
    }
  }

  const returnedTotal = round2(input.returnedItems.reduce((s, i) => s + i.qty * i.unitPrice, 0));
  const takenTotal = round2(input.takenItems.reduce((s, i) => s + i.qty * i.unitPrice, 0));
  const difference = round2(returnedTotal - takenTotal);

  const returnId = await prisma.$transaction(async (tx) => {
    const rid = randomId();
    const number = await nextCounter(`return_${input.branchId}_${new Date().getFullYear()}`, tx);

    // Restore stock of returned items
    for (const it of input.returnedItems) {
      await adjustStock(it.variantId, input.branchId, it.qty, {
        skipTnSync: true,
        tx,
        reason: `Return ${rid}`,
      });
    }
    // Decrement stock of taken items (exchange)
    for (const it of input.takenItems) {
      await adjustStock(it.variantId, input.branchId, -it.qty, {
        skipTnSync: true,
        tx,
        reason: `Exchange ${rid}`,
      });
    }

    let creditNoteId: string | null = null;
    if (input.emitCreditNote && difference > 0) {
      const cnId = randomId();
      const issuedAt = new Date();
      const expiresAt = new Date(issuedAt);
      expiresAt.setMonth(expiresAt.getMonth() + 6);
      await tx.creditNote.create({
        data: {
          id: cnId,
          code: `NC-${Date.now().toString(36).toUpperCase()}`,
          customerId: input.customerId ?? null,
          amount: difference,
          issuedAt,
          expiresAt,
        },
      });
      creditNoteId = cnId;
    }

    await tx.return.create({
      data: {
        id: rid,
        number,
        datetime: new Date(),
        branchId: input.branchId,
        originalSaleId: input.originalSaleId ?? null,
        customerId: input.customerId ?? null,
        returnedItems: input.returnedItems as any,
        takenItems: input.takenItems as any,
        returnedTotal,
        takenTotal,
        difference,
        payments: (input.refundPayments ?? []) as any,
        reason: input.reason ?? null,
        creditNoteId,
        userId: input.userId ?? null,
        source: input.source ?? 'pos',
        tnOrderId: input.tnOrderId ?? null,
      },
    });

    // Cash movement for refund: SOLO la parte reintegrada en efectivo sale del cajón.
    // Un reintegro por tarjeta/transferencia NO mueve la caja (mismo criterio que ventas).
    if (difference > 0 && input.refundPayments && input.refundPayments.length > 0) {
      const cash = round2(input.refundPayments.reduce(
        (s, p) => s + ((p.affectsCash ?? isCashMethod(p.methodId)) ? p.amount : 0),
        0,
      ));
      if (cash > 0) {
        await tx.cashMovement.create({
          data: {
            id: randomId(),
            datetime: new Date(),
            branchId: input.branchId,
            type: 'return',
            amountIn: 0,
            amountOut: cash,
            description: `Devoluci\u00f3n #${number}`,
            refId: rid,
            userId: input.userId ?? null,
          },
        });
      }
    } else if (difference < 0 && input.refundPayments && input.refundPayments.length > 0) {
      // Canje a mayor valor: el cliente PAGA la diferencia. La parte en efectivo
      // ENTRA a la caja (amountIn). Tarjeta/transferencia no mueven la caja.
      const cashIn = round2(input.refundPayments.reduce(
        (s, p) => s + ((p.affectsCash ?? isCashMethod(p.methodId)) ? p.amount : 0),
        0,
      ));
      if (cashIn > 0) {
        await tx.cashMovement.create({
          data: {
            id: randomId(),
            datetime: new Date(),
            branchId: input.branchId,
            type: 'return_charge',
            amountIn: cashIn,
            amountOut: 0,
            description: `Cambio #${number} (diferencia cobrada)`,
            refId: rid,
            userId: input.userId ?? null,
          },
        });
      }
    }

    return rid;
  });

  await logAudit({
    userId: input.userId,
    action: AUDIT_ACTIONS.RETURN_PROCESSED,
    entity: 'return',
    entityId: returnId,
    description: input.reason,
  });

  // Sincronización de stock a Tienda Nube:
  // - Items DEVUELTOS: sólo se re-empujan a TN los que el operador marcó para
  //   volver a la tienda online (returnToTn !== false). Un producto devuelto
  //   defectuoso puede restaurarse en el stock local sin re-listarlo en TN.
  // - Items LLEVADOS (canje): salieron del local, siempre se sincronizan.
  const variantsToSync = new Set<string>();
  for (const i of input.returnedItems) {
    if (i.returnToTn !== false) variantsToSync.add(i.variantId);
  }
  for (const i of input.takenItems) {
    variantsToSync.add(i.variantId);
  }
  for (const vid of variantsToSync) {
    await enqueueSync('push_stock', { variantId: vid });
  }

  return prisma.return.findUnique({ where: { id: returnId } });
}
