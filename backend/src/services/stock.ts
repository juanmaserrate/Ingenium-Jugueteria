import { prisma } from '../db.js';
import { Prisma } from '@prisma/client';
import { StockInsufficientError } from '../utils/errors.js';
import { logAudit, AUDIT_ACTIONS } from '../utils/audit.js';
import { enqueueSync } from '../sync/queue.js';
import { pendingWebQtyForVariant } from './pendingReserve.js';

/**
 * Stock publicado en TN: suma de (qty - reservedQty) de todas las sucursales
 * habilitadas por la configuraci\u00f3n. Modo actual: 'sum' (Lomas + Banfield).
 */
export async function computeTnStockForVariant(variantId: string): Promise<number> {
  const integration = await prisma.integration.findUnique({ where: { provider: 'tiendanube' } });
  const mode = integration?.stockMode ?? 'sum';
  const stocks = await prisma.stock.findMany({ where: { variantId } });
  if (stocks.length === 0) return 0;
  // Unidades ya vendidas online (ML/TN) que todavía no se asignaron a una sucursal.
  const pending = await pendingWebQtyForVariant(variantId);

  if (mode === 'sum') {
    return Math.max(0, stocks.reduce((sum, s) => sum + Math.max(0, s.qty - s.reservedQty - s.senadoQty), 0) - pending);
  }
  // modo 'lomas' o 'banfield' → solo esa sucursal
  const target = stocks.find((s) => s.branchId === mode);
  return target ? Math.max(0, target.qty - target.reservedQty - target.senadoQty - pending) : 0;
}

/**
 * Stock publicado en Mercado Libre: suma de (qty - reservedQty) de todas las sucursales,
 * menos lo vendido online que todavía está pendiente de asignar a una sucursal.
 * (Modo 'sum' fijo por ahora; ML no tiene aún un stockMode configurable como TN.)
 */
export async function computeMlStockForVariant(variantId: string): Promise<number> {
  const stocks = await prisma.stock.findMany({ where: { variantId } });
  const pending = await pendingWebQtyForVariant(variantId);
  return Math.max(0, stocks.reduce((sum, s) => sum + Math.max(0, s.qty - s.reservedQty - s.senadoQty), 0) - pending);
}

export async function getStock(variantId: string, branchId: string) {
  return prisma.stock.findUnique({
    where: { variantId_branchId: { variantId, branchId } },
  });
}

export async function setStock(
  variantId: string,
  branchId: string,
  qty: number,
  opts: { userId?: string; reason?: string; skipTnSync?: boolean } = {},
) {
  const id = `${variantId}|${branchId}`;
  const before = await prisma.stock.findUnique({ where: { id } });

  const after = await prisma.stock.upsert({
    where: { id },
    update: { qty },
    create: { id, variantId, branchId, qty },
  });

  await logAudit({
    userId: opts.userId,
    action: AUDIT_ACTIONS.STOCK_ADJUSTED,
    entity: 'stock',
    entityId: id,
    before,
    after,
    description: opts.reason ?? `Stock ajustado a ${qty}`,
  });

  if (!opts.skipTnSync) {
    await enqueueSync('push_stock', { variantId });
  }
  return after;
}

export async function adjustStock(
  variantId: string,
  branchId: string,
  delta: number,
  opts: { userId?: string; reason?: string; skipTnSync?: boolean; noNegative?: boolean; tx?: Prisma.TransactionClient } = {},
) {
  const client = opts.tx ?? prisma;
  const id = `${variantId}|${branchId}`;
  const current = await client.stock.findUnique({ where: { id } });

  // Increment ATÓMICO en la base (no set desde un read viejo): dos decrementos
  // concurrentes del último ítem se serializan y el segundo ve el valor real.
  const after = await client.stock.upsert({
    where: { id },
    update: { qty: { increment: delta } },
    create: { id, variantId, branchId, qty: (current?.qty ?? 0) + delta },
  });
  // Freno de oversell: si no se permite negativo y quedó por debajo de 0, se revierte.
  if (opts.noNegative && after.qty < 0) {
    throw new StockInsufficientError(variantId, branchId, (current?.qty ?? 0), -delta);
  }

  if (!opts.tx) {
    await logAudit({
      userId: opts.userId,
      action: AUDIT_ACTIONS.STOCK_ADJUSTED,
      entity: 'stock',
      entityId: id,
      before: current,
      after,
      description: opts.reason ?? `delta ${delta}`,
    });
    if (!opts.skipTnSync) await enqueueSync('push_stock', { variantId });
  }
  return after;
}

export async function reserveStock(variantId: string, branchId: string, qty: number, tx?: Prisma.TransactionClient) {
  const client = tx ?? prisma;
  const id = `${variantId}|${branchId}`;
  const s = await client.stock.findUnique({ where: { id } });
  const available = (s?.qty ?? 0) - (s?.reservedQty ?? 0);
  if (available < qty) throw new StockInsufficientError(variantId, branchId, available, qty);
  await client.stock.update({
    where: { id },
    data: { reservedQty: (s?.reservedQty ?? 0) + qty },
  });
}

export async function releaseReserved(variantId: string, branchId: string, qty: number, tx?: Prisma.TransactionClient) {
  const client = tx ?? prisma;
  const id = `${variantId}|${branchId}`;
  const s = await client.stock.findUnique({ where: { id } });
  if (!s) return;
  await client.stock.update({
    where: { id },
    data: { reservedQty: Math.max(0, s.reservedQty - qty) },
  });
}

export async function transferStock(input: {
  variantId: string;
  fromBranch: string;
  toBranch: string;
  qty: number;
  userId?: string;
}) {
  const { variantId, fromBranch, toBranch, qty, userId } = input;
  return prisma.$transaction(async (tx) => {
    await adjustStock(variantId, fromBranch, -qty, { userId, reason: `Transfer to ${toBranch}`, skipTnSync: true, noNegative: true, tx });
    await adjustStock(variantId, toBranch, qty, { userId, reason: `Transfer from ${fromBranch}`, skipTnSync: true, tx });
    await enqueueSync('push_stock', { variantId });
  });
}
