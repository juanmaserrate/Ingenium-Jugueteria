import { prisma } from '../db.js';
import { randomId } from '../utils/crypto.js';
import { nextCounter } from './counters.js';
import { logAudit, AUDIT_ACTIONS } from '../utils/audit.js';
import { ValidationError } from '../utils/errors.js';
import { senaLeftover, splitSenaItems } from './senaMath.js';
import { enqueueSync } from '../sync/queue.js';
import { notifyBranch, branchName } from './notify.js';

// Mismo criterio que ventas/caja: sólo el efectivo mueve la caja.
function isCashMethod(methodId?: string | null) {
  return ['cash', 'efectivo', 'efvo'].includes((methodId || '').toLowerCase());
}

export type SenaInput = {
  customerId: string;
  amount: number;
  branchId: string;
  methodId?: string | null;
  methodName?: string | null;
  affectsCash?: boolean;
  note?: string | null;
  userId?: string;
  // Productos señados. fromBranchId = de qué sucursal sale (por defecto, la de la seña).
  items?: Array<{ variantId: string; qty: number; fromBranchId?: string | null }>;
};

export async function listSenas(opts: { customerId?: string; status?: string; branchId?: string } = {}) {
  const where: any = {};
  if (opts.customerId) where.customerId = opts.customerId;
  if (opts.status) where.status = opts.status;
  if (opts.branchId) where.branchId = opts.branchId;
  const rows = await prisma.sena.findMany({
    where: Object.keys(where).length ? where : undefined,
    orderBy: { createdAt: 'desc' },
    take: 100000,
    include: { customer: { select: { id: true, name: true, documentNumber: true, phone: true } }, items: { orderBy: { createdAt: 'asc' } } },
  });
  // N° de la venta en la que se usó (para mostrarlo en el listado).
  const saleIds = [...new Set(rows.map((r) => r.redeemedSaleId).filter(Boolean) as string[])];
  const sales = saleIds.length
    ? await prisma.sale.findMany({ where: { id: { in: saleIds } }, select: { id: true, number: true } })
    : [];
  const numById = new Map(sales.map((x) => [x.id, x.number]));
  return rows.map((r) => ({ ...r, redeemedSaleNumber: r.redeemedSaleId ? numById.get(r.redeemedSaleId) ?? null : null }));
}

export async function getSenaByNumber(number: number) {
  return prisma.sena.findFirst({ where: { number, status: 'active' } });
}

export async function createSena(input: SenaInput) {
  if (!input.customerId) throw new ValidationError('La seña requiere un cliente');
  if (!(input.amount > 0)) throw new ValidationError('El monto de la seña debe ser mayor a 0');
  const affectsCash = input.affectsCash ?? isCashMethod(input.methodId);

  // Productos que quedaron apartados: su stock publicado en Tienda Nube y Mercado Libre baja.
  let reservedVariants: string[] = [];
  const senaId = await prisma.$transaction(async (tx) => {
    const sid = randomId();
    const number = await nextCounter(`sena_${input.branchId}_${new Date().getFullYear()}`, tx);
    await tx.sena.create({
      data: {
        id: sid,
        number,
        customerId: input.customerId,
        amount: input.amount,
        status: 'active',
        note: input.note ?? null,
        branchId: input.branchId,
        methodId: input.methodId ?? null,
        methodName: input.methodName ?? null,
        affectsCash,
        userId: input.userId ?? null,
      },
    });
    if (input.items?.length) reservedVariants = await reserveSenaItems(sid, number, input.branchId, input.items, input.userId ?? null, tx);
    // Si se dejó en efectivo, la plata ENTRA a la caja al crear la seña.
    if (affectsCash) {
      await tx.cashMovement.create({
        data: {
          id: randomId(),
          datetime: new Date(),
          branchId: input.branchId,
          type: 'sena',
          amountIn: input.amount,
          amountOut: 0,
          description: `Seña #${number}`,
          refId: sid,
          userId: input.userId ?? null,
        },
      });
    }
    return sid;
  });

  await logAudit({
    userId: input.userId,
    action: AUDIT_ACTIONS.CREATE,
    entity: 'sena',
    entityId: senaId,
    description: `Seña por ${input.amount}`,
  });
  await pushStockOf(reservedVariants);
  return prisma.sena.findUnique({ where: { id: senaId } });
}

export type SenaRefund = { methodId?: string | null; methodName?: string | null; affectsCash?: boolean };

// Marca una seña como usada (redeemed) y la vincula a la venta. Se llama desde
// confirmSale cuando un pago trae senaId. Usar la seña NO mueve la caja (la plata ya
// entró al crearla). Si la seña es MAYOR que lo que cubre en la venta, el sobrante se
// devuelve al cliente por el medio elegido: solo si es efectivo sale de la caja.
export async function redeemSena(
  senaId: string,
  saleId: string,
  opts: { amount?: number; customerId?: string | null; refund?: SenaRefund | null; branchId?: string; userId?: string | null; tx?: any } = {},
) {
  const client = opts.tx ?? prisma;
  const sena = await client.sena.findUnique({ where: { id: senaId } });
  if (!sena) throw new ValidationError('Seña no encontrada');
  if (sena.status !== 'active') throw new ValidationError(`La seña #${sena.number} ya fue usada o cancelada`);
  // Debe ser del mismo cliente de la venta: no se puede usar la seña de otro.
  if (sena.customerId && opts.customerId && sena.customerId !== opts.customerId) {
    throw new ValidationError(`La seña #${sena.number} es de otro cliente`);
  }
  const applied = opts.amount ?? sena.amount;
  // El monto aplicado no puede superar el valor de la seña (evita "pagar" $20.000
  // con una seña de $500). Tolerancia de $0.01 por coma flotante.
  if (applied > sena.amount + 0.01) {
    throw new ValidationError(`La seña #${sena.number} es por $${sena.amount} y no cubre $${applied}`);
  }
  const leftover = senaLeftover(sena.amount, applied);
  // Sobrante: por defecto se devuelve por el mismo medio con el que se dejó la seña.
  const refundAffectsCash = leftover > 0 ? (opts.refund?.affectsCash ?? sena.affectsCash) : null;
  const refundMethodId = leftover > 0 ? (opts.refund?.methodId ?? sena.methodId ?? null) : null;
  const refundMethodName = leftover > 0 ? (opts.refund?.methodName ?? sena.methodName ?? null) : null;
  const refundBranchId = leftover > 0 ? (opts.branchId ?? sena.branchId) : null;

  // Canje atómico: solo si sigue activa. Evita doble canje concurrente (dos ventas
  // simultáneas con la misma seña).
  const res = await client.sena.updateMany({
    where: { id: senaId, status: 'active' },
    data: {
      status: 'redeemed', redeemedAt: new Date(), redeemedSaleId: saleId,
      usedAmount: applied,
      refundAmount: leftover > 0 ? leftover : null,
      refundMethodId, refundMethodName, refundAffectsCash, refundBranchId,
    },
  });
  if (res.count !== 1) throw new ValidationError(`La seña #${sena.number} ya fue usada`);
  // Los productos señados que se vendieron en esta venta quedan asociados a ella.
  await client.senaItem.updateMany({ where: { senaId, status: 'sold', saleId: null }, data: { saleId } });

  if (leftover > 0 && refundAffectsCash) {
    await client.cashMovement.create({
      data: {
        id: randomId(),
        datetime: new Date(),
        branchId: refundBranchId!,
        type: 'sena_refund',
        amountIn: 0,
        amountOut: leftover,
        description: `Devolución sobrante seña #${sena.number}`,
        refId: senaId,
        userId: opts.userId ?? null,
      },
    });
  }
  return sena;
}

// Al ANULAR una venta, las señas que se usaron en ella vuelven a estar disponibles por su
// monto completo. Si se había devuelto un sobrante en efectivo, esa salida de caja se revierte.
export async function reactivateSenasOfSale(saleId: string, opts: { userId?: string | null; tx?: any } = {}) {
  const client = opts.tx ?? prisma;
  const senas = await client.sena.findMany({ where: { redeemedSaleId: saleId, status: 'redeemed' } });
  for (const sena of senas) {
    if (sena.refundAmount && sena.refundAmount > 0 && sena.refundAffectsCash) {
      await client.cashMovement.create({
        data: {
          id: randomId(),
          datetime: new Date(),
          branchId: sena.refundBranchId ?? sena.branchId,
          type: 'sena_refund',
          amountIn: sena.refundAmount,
          amountOut: 0,
          description: `Reversión devolución seña #${sena.number} (venta anulada)`,
          refId: sena.id,
          userId: opts.userId ?? null,
        },
      });
    }
    // Los productos de la seña que se vendieron en esta venta vuelven a quedar apartados
    // (la anulación ya devolvió las unidades al stock de la sucursal).
    const sold = await client.senaItem.findMany({ where: { senaId: sena.id, saleId, status: 'sold' } });
    for (const it of sold) {
      await client.stock.upsert({
        where: { id: `${it.variantId}|${it.branchId}` },
        update: { senadoQty: { increment: it.qty } },
        create: { id: `${it.variantId}|${it.branchId}`, variantId: it.variantId, branchId: it.branchId, qty: 0, senadoQty: it.qty },
      });
      await client.senaItem.update({ where: { id: it.id }, data: { status: 'reserved', saleId: null } });
    }
    await client.sena.update({
      where: { id: sena.id },
      data: {
        status: 'active', redeemedAt: null, redeemedSaleId: null, usedAmount: null,
        refundAmount: null, refundMethodId: null, refundMethodName: null, refundAffectsCash: null, refundBranchId: null,
      },
    });
  }
  return senas.length;
}

// Cancela una seña activa devolviéndole la plata al cliente. Se ELIGE cómo se devuelve:
// si es en efectivo sale de la caja (de la sucursal donde se hace la devolución); con
// cualquier otro medio no impacta en la caja.
export async function cancelSena(senaId: string, userId?: string, refund?: (SenaRefund & { branchId?: string }) | null) {
  const sena = await prisma.sena.findUnique({ where: { id: senaId } });
  if (!sena) throw new ValidationError('Seña no encontrada');
  if (sena.status !== 'active') throw new ValidationError('Solo se pueden cancelar señas activas');
  const refundAffectsCash = refund?.affectsCash ?? sena.affectsCash;
  const refundBranchId = refund?.branchId ?? sena.branchId;
  let releasedVariants: string[] = [];
  await prisma.$transaction(async (tx) => {
    const upd = await tx.sena.updateMany({
      where: { id: senaId, status: 'active' },
      data: {
        status: 'cancelled', cancelledAt: new Date(),
        refundAmount: sena.amount,
        refundMethodId: refund?.methodId ?? sena.methodId ?? null,
        refundMethodName: refund?.methodName ?? sena.methodName ?? null,
        refundAffectsCash, refundBranchId,
      },
    });
    if (upd.count !== 1) throw new ValidationError('La seña ya fue usada o cancelada');
    // Los productos apartados se liberan (y la transferencia pendiente, si había, se cancela).
    releasedVariants = await releaseSenaItems(senaId, tx, { reason: `Seña #${sena.number} cancelada` });
    if (refundAffectsCash) {
      await tx.cashMovement.create({
        data: {
          id: randomId(),
          datetime: new Date(),
          branchId: refundBranchId,
          type: 'sena_refund',
          amountIn: 0,
          amountOut: sena.amount,
          description: `Devolución seña #${sena.number}`,
          refId: senaId,
          userId: userId ?? null,
        },
      });
    }
  });
  await logAudit({ userId, action: AUDIT_ACTIONS.UPDATE, entity: 'sena', entityId: senaId, description: `Seña cancelada y devuelta (${refund?.methodName ?? sena.methodName ?? 's/medio'})` });
  // Lo que estaba apartado vuelve a estar disponible: se publica otra vez online.
  await pushStockOf(releasedVariants);
  return prisma.sena.findUnique({ where: { id: senaId } });
}

// ===== Productos señados =====
// Un producto señado queda APARTADO (stock.senado_qty) en la sucursal de donde sale: no se
// puede vender en el local ni se publica online. Si sale de otra sucursal, se crea una
// transferencia pendiente hacia la sucursal de la seña; al confirmarla, lo apartado pasa
// al destino. Al usar la seña en una venta, se libera; al cancelarla, también.

// Avisa a Tienda Nube y Mercado Libre el stock nuevo de estos productos (apartar o liberar
// cambia lo que se puede publicar). Va DESPUÉS de la transacción; si falla no rompe la seña.
async function pushStockOf(variantIds: string[]) {
  for (const variantId of new Set(variantIds)) {
    try { await enqueueSync('push_stock', { variantId }); } catch { /* el próximo movimiento lo corrige */ }
  }
}

async function addSenado(tx: any, variantId: string, branchId: string, delta: number) {
  const id = `${variantId}|${branchId}`;
  if (delta >= 0) {
    await tx.stock.upsert({
      where: { id },
      update: { senadoQty: { increment: delta } },
      create: { id, variantId, branchId, qty: 0, senadoQty: delta },
    });
    return;
  }
  const s = await tx.stock.findUnique({ where: { id } });
  if (!s) return;
  await tx.stock.update({ where: { id }, data: { senadoQty: Math.max(0, (s.senadoQty ?? 0) + delta) } });
}

async function reserveSenaItems(
  senaId: string, senaNumber: number, destBranchId: string,
  items: Array<{ variantId: string; qty: number; fromBranchId?: string | null }>,
  userId: string | null, tx: any,
): Promise<string[]> {
  const clean = items
    .map((i) => ({ variantId: i.variantId, qty: Math.trunc(Number(i.qty)), from: i.fromBranchId || destBranchId }))
    .filter((i) => i.variantId && i.qty > 0);
  const variants = await tx.variant.findMany({ where: { id: { in: clean.map((i) => i.variantId) } }, include: { product: { select: { name: true } } } });
  const vName = new Map<string, string>(variants.map((v: any) => [v.id, v.product?.name ?? v.name ?? '']));
  const byTransfer = new Map<string, Array<{ variantId: string; qty: number; senaItemId: string }>>();
  for (const it of clean) {
    if (!vName.has(it.variantId)) throw new ValidationError('Uno de los productos de la seña no existe');
    // Tiene que haber unidades libres en la sucursal de donde sale.
    const st = await tx.stock.findUnique({ where: { id: `${it.variantId}|${it.from}` } });
    const free = (st?.qty ?? 0) - (st?.reservedQty ?? 0) - (st?.senadoQty ?? 0);
    if (free < it.qty) {
      throw new ValidationError(`"${vName.get(it.variantId)}": hay ${Math.max(0, free)} disponible(s) en esa sucursal y querés señar ${it.qty}`);
    }
    await addSenado(tx, it.variantId, it.from, it.qty);
    const itemId = randomId();
    const otherBranch = it.from !== destBranchId;
    await tx.senaItem.create({
      data: {
        id: itemId, senaId, variantId: it.variantId, name: vName.get(it.variantId) || null, qty: it.qty,
        branchId: it.from, destBranchId, status: otherBranch ? 'in_transfer' : 'reserved',
      },
    });
    if (otherBranch) {
      const l = byTransfer.get(it.from) ?? [];
      l.push({ variantId: it.variantId, qty: it.qty, senaItemId: itemId });
      byTransfer.set(it.from, l);
    }
  }
  // Una transferencia pendiente por sucursal de origen: la sucursal destino la aprueba.
  for (const [from, list] of byTransfer) {
    const transferId = randomId();
    const number = await nextCounter('transfer', tx);
    await tx.transfer.create({
      data: {
        id: transferId, number, datetime: new Date(), fromBranch: from, toBranch: destBranchId,
        items: list as any, status: 'pending', notes: `Seña #${senaNumber}`, userId,
      },
    });
    await tx.senaItem.updateMany({ where: { id: { in: list.map((x) => x.senaItemId) } }, data: { transferId } });
    // Aviso a la sucursal que tiene el producto: tiene que aprobar el envío.
    await notifyBranch({ tx, branchId: from, link: '/transferencias', type: 'warn',
      title: `Seña #${senaNumber}: transferencia para aprobar`,
      body: `${await branchName(destBranchId)} señó ${list.reduce((n, x) => n + x.qty, 0)} unidad(es) que están en tu sucursal. Aprobá el envío en Transferencias.` });
  }
  return clean.map((i) => i.variantId);
}

// Libera lo apartado de una seña (cancelación). Las transferencias pendientes se cancelan.
async function releaseSenaItems(senaId: string, tx: any, opts: { reason?: string } = {}): Promise<string[]> {
  const items = await tx.senaItem.findMany({ where: { senaId, status: { in: ['reserved', 'in_transfer'] } } });
  const transfers = new Set<string>();
  for (const it of items) {
    await addSenado(tx, it.variantId, it.branchId, -it.qty);
    if (it.status === 'in_transfer' && it.transferId) transfers.add(it.transferId);
    await tx.senaItem.update({ where: { id: it.id }, data: { status: 'released' } });
  }
  for (const tid of transfers) {
    await tx.transfer.updateMany({ where: { id: tid, status: 'pending' }, data: { status: 'cancelled', reason: opts.reason ?? 'Seña cancelada', confirmedAt: new Date() } });
  }
  return items.map((it: any) => it.variantId as string);
}

// Productos apartados de estas señas, en el orden en que se eligieron las señas.
async function activeSenaItems(senaIds: string[], client: any) {
  const items = await client.senaItem.findMany({
    where: { senaId: { in: senaIds }, status: { in: ['reserved', 'in_transfer'] } },
    orderBy: { createdAt: 'asc' },
  });
  const pos = new Map(senaIds.map((id, i) => [id, i]));
  return items.sort((a: any, b: any) => (pos.get(a.senaId) ?? 0) - (pos.get(b.senaId) ?? 0));
}

export type SenaReturned = { senaId: string; variantId: string; name: string | null; qty: number; branchId: string };

// Al usar señas en una venta (antes de validar el stock): de lo apartado, lo que ESTÁ en la
// venta y en su sucursal se vende ahora ('sold'); lo que el cliente no lleva (cambió de
// producto, lleva menos unidades, quedó en otra sucursal o en camino) vuelve al stock
// ('released'). La seña se descuenta del total igual: el cliente puede agregar o cambiar
// productos. Devuelve lo que volvió al stock (para publicarlo otra vez online).
export async function releaseSenaItemsForSale(senaIds: string[], saleBranchId: string, tx: any, saleItems: Array<{ variantId: string; qty: number }> = []): Promise<SenaReturned[]> {
  const items = await activeSenaItems(senaIds, tx);
  const returned: SenaReturned[] = [];
  for (const s of splitSenaItems(items, saleItems, saleBranchId)) {
    await addSenado(tx, s.variantId, s.branchId, -s.qty);
    if (s.status === 'in_transfer' && s.transferId) {
      await tx.transfer.updateMany({ where: { id: s.transferId, status: 'pending' }, data: { status: 'cancelled', reason: 'La seña se usó antes de recibir la transferencia', confirmedAt: new Date() } });
    }
    if (s.returnQty === 0) {
      await tx.senaItem.update({ where: { id: s.itemId }, data: { status: 'sold' } });
    } else if (s.soldQty === 0) {
      await tx.senaItem.update({ where: { id: s.itemId }, data: { status: 'released' } });
    } else {
      // Lleva solo una parte: el renglón queda por lo vendido y lo que sobra va en uno aparte.
      const orig = items.find((x: any) => x.id === s.itemId);
      await tx.senaItem.update({ where: { id: s.itemId }, data: { status: 'sold', qty: s.soldQty } });
      await tx.senaItem.create({
        data: {
          id: randomId(), senaId: orig.senaId, variantId: s.variantId, name: s.name, qty: s.returnQty,
          branchId: s.branchId, destBranchId: orig.destBranchId, status: 'released',
        },
      });
    }
    if (s.returnQty > 0) returned.push({ senaId: s.senaId!, variantId: s.variantId, name: s.name, qty: s.returnQty, branchId: s.branchId });
  }
  return returned;
}

// Solo lectura: qué pasaría con lo apartado de estas señas si se confirmara esta venta. El
// POS lo usa para avisar, antes de cobrar, qué productos señados no se llevan y vuelven al stock.
export async function previewSenaRelease(senaIds: string[], saleBranchId: string, saleItems: Array<{ variantId: string; qty: number }>) {
  if (!senaIds.length) return { items: [] };
  const senas = await prisma.sena.findMany({ where: { id: { in: senaIds }, status: 'active' }, select: { id: true, number: true } });
  const numById = new Map(senas.map((s) => [s.id, s.number]));
  const items = await activeSenaItems(senas.map((s) => s.id).sort((a, b) => senaIds.indexOf(a) - senaIds.indexOf(b)), prisma);
  return {
    items: splitSenaItems(items, saleItems, saleBranchId).map((s) => ({
      senaId: s.senaId, senaNumber: s.senaId ? numById.get(s.senaId) ?? null : null,
      variantId: s.variantId, name: s.name, branchId: s.branchId,
      inTransfer: s.status === 'in_transfer',
      qty: s.qty, soldQty: s.soldQty, returnQty: s.returnQty,
    })),
  };
}

// Transferencia confirmada de un producto señado: lo apartado pasa del origen al destino.
export async function moveSenaItemOnTransfer(senaItemId: string, fromBranch: string, toBranch: string, tx: any) {
  const it = await tx.senaItem.findUnique({ where: { id: senaItemId } });
  if (!it || it.status !== 'in_transfer') return;
  await addSenado(tx, it.variantId, fromBranch, -it.qty);
  await addSenado(tx, it.variantId, toBranch, it.qty);
  await tx.senaItem.update({ where: { id: it.id }, data: { status: 'reserved', branchId: toBranch } });
}

// Elimina el REGISTRO de una seña ya cancelada (ej. pruebas): la seña, sus productos y sus
// movimientos de caja (entrada al señar + devolución al cancelar, que se compensan). Solo
// canceladas: una activa primero se cancela (libera lo apartado y devuelve la plata).
export async function deleteCancelledSena(senaId: string, userId?: string) {
  const sena = await prisma.sena.findUnique({ where: { id: senaId } });
  if (!sena) throw new ValidationError('Seña no encontrada');
  if (sena.status !== 'cancelled') throw new ValidationError('Solo se puede eliminar una seña cancelada');
  const cashIn = await prisma.cashMovement.aggregate({ _sum: { amountIn: true, amountOut: true }, where: { refId: senaId, type: { in: ['sena', 'sena_refund'] } } });
  const net = (cashIn._sum.amountIn ?? 0) - (cashIn._sum.amountOut ?? 0);
  // Si la entrada y la devolución no se compensan, borrar los movimientos cambiaría la caja.
  if (Math.abs(net) > 0.009) throw new ValidationError(`Los movimientos de caja de la seña no se compensan (neto ${net}); no se elimina`);
  await prisma.$transaction(async (tx) => {
    await tx.cashMovement.deleteMany({ where: { refId: senaId, type: { in: ['sena', 'sena_refund'] } } });
    await tx.senaItem.deleteMany({ where: { senaId } });
    await tx.sena.delete({ where: { id: senaId } });
  });
  await logAudit({ userId, action: AUDIT_ACTIONS.DELETE, entity: 'sena', entityId: senaId, before: sena as any, description: `Seña #${sena.number} eliminada (estaba cancelada)` });
  return { ok: true, number: sena.number };
}
