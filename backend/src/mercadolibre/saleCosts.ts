import { prisma } from '../db.js';
import { requireMlClient, type MlClient } from './client.js';
import { commissionOf, mlCostMetaFrom } from './saleCostsPure.js';

// =========================================================
// COSTO REAL DE CADA VENTA DE MERCADO LIBRE
// Antes el costo se tomaba de la copia de la orden guardada cuando entró (recién pagada): en
// casi la mitad de las ventas la comisión todavía venía en 0, no se multiplicaba por la
// cantidad y el envío a cargo del vendedor no se guardaba nunca → los reportes de ganancia
// mostraban Mercado Libre más rentable de lo que es.
// Ahora se le pregunta a Mercado Libre: al asignar la venta, un día después (por si algún
// dato llegó tarde) y a pedido para las ventas ya registradas.
// =========================================================

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export type MlOrderCosts = {
  mlOrderId: string; status: string | null; total: number; paid: number;
  items: Array<{ qty: number; unitPrice: number; saleFee: number; listingType: string | null }>;
  commission: number;            // sale_fee × cantidad
  installments: number | null; paymentType: string | null;
  shippingId: string | number | null;
  shipSeller: number | null;     // lo que paga el vendedor por el envío (null = no se pudo leer / sin envío)
  shipBuyer: number | null;
  shipError?: string; tags: string[];
};

export async function fetchMlOrderCosts(ml: MlClient, mlOrderId: string): Promise<MlOrderCosts> {
  const o: any = await ml.getOrder(mlOrderId);
  const items = (o?.order_items ?? []).map((oi: any) => ({
    qty: Number(oi?.quantity) || 0, unitPrice: Number(oi?.unit_price) || 0, saleFee: Number(oi?.sale_fee) || 0,
    listingType: oi?.listing_type_id ?? null,
  }));
  const pays = (o?.payments ?? []).filter((p: any) => p?.status === 'approved');
  const row: MlOrderCosts = {
    mlOrderId, status: o?.status ?? null, total: Number(o?.total_amount) || 0, paid: Number(o?.paid_amount) || 0,
    items, commission: commissionOf(o?.order_items),
    installments: pays[0]?.installments ?? null, paymentType: pays[0]?.payment_type ?? null,
    shippingId: o?.shipping?.id ?? null, shipSeller: null, shipBuyer: null,
    tags: Array.isArray(o?.tags) ? o.tags.slice(0, 10) : [],
  };
  if (row.shippingId) {
    try {
      const c: any = await ml.getShipmentCosts(row.shippingId);
      row.shipSeller = round2((c?.senders ?? []).reduce((s: number, x: any) => s + (Number(x?.cost) || 0), 0));
      row.shipBuyer = Number(c?.receiver?.cost) || 0;
    } catch (e: any) { row.shipError = String(e?.response?.status ?? e?.message ?? 'error'); }
  } else {
    row.shipSeller = 0; // orden sin envío de Mercado Libre (retiro / acordar)
  }
  return row;
}

/** Costo para guardar al registrar la venta. null si no se pudo consultar a Mercado Libre. */
export async function mlCostMetaForOrder(mlOrderId: string, amount: number, datetime: Date) {
  try {
    const costs = await fetchMlOrderCosts(await requireMlClient(), mlOrderId);
    if (!(costs.commission > 0)) return null; // todavía sin comisión informada: se usa el respaldo
    return mlCostMetaFrom(costs, amount, datetime);
  } catch { return null; }
}

/** Vuelve a leer de Mercado Libre el costo de una venta ya registrada y lo deja guardado. */
export async function refreshMlSaleCost(mlOrderId: string, mlClient?: MlClient) {
  const sale = await prisma.sale.findFirst({ where: { offlineId: `ml_${mlOrderId}` }, include: { payments: true } });
  if (!sale) return { mlOrderId, skipped: 'sin venta en el sistema' };
  if (sale.status !== 'confirmed') return { mlOrderId, saleNumber: sale.number, skipped: 'venta anulada' };
  const pay = sale.payments.find((p) => p.methodId === 'mercadolibre') ?? sale.payments[0];
  if (!pay) return { mlOrderId, saleNumber: sale.number, skipped: 'venta sin pago' };
  const costs = await fetchMlOrderCosts(mlClient ?? (await requireMlClient()), mlOrderId);
  if (!(costs.commission > 0)) return { mlOrderId, saleNumber: sale.number, skipped: 'Mercado Libre todavía no informa la comisión' };
  const prev: any = pay.costMeta ?? null;
  // Si esta vez no se pudo leer el envío pero ya estaba guardado, se conserva el anterior.
  if (costs.shipSeller == null && prev?.shippingKnown) costs.shipSeller = Number(prev.shippingAmount) || 0;
  const meta = mlCostMetaFrom(costs, pay.amount, sale.datetime, prev);
  await prisma.salePayment.update({ where: { id: pay.id }, data: { costMeta: meta as any } });
  return {
    mlOrderId, saleNumber: sale.number, ok: true, amount: pay.amount,
    before: round2(Number(prev?.costAmount) || 0), after: meta.costAmount,
    commission: round2(costs.commission), shipping: meta.shippingAmount, shippingKnown: meta.shippingKnown,
  };
}

/** Deja programada una relectura del costo (por defecto, un día después). */
export async function scheduleMlCostRefresh(mlOrderId: string, inMs = 24 * 3600 * 1000) {
  await prisma.syncQueue.create({
    data: { operation: 'ml_refresh_sale_cost', payload: { mlOrderId } as any, status: 'queued', nextRunAt: new Date(Date.now() + inMs) },
  });
}
