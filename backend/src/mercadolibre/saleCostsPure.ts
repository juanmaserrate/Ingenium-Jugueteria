// Costo real de una venta de Mercado Libre: cuentas puras (sin base ni red), para probarlas.
// Ver saleCosts.ts.

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Comisión de la orden: `sale_fee` viene POR UNIDAD → se multiplica por la cantidad. */
export function commissionOf(orderItems: unknown): number {
  const items = Array.isArray(orderItems) ? orderItems : [];
  return round2(items.reduce((s: number, oi: any) => s + (Number(oi?.sale_fee) || 0) * (Number(oi?.quantity) || 0), 0));
}

/**
 * Costo del cobro que se guarda en el pago de la venta (misma forma que usan los reportes de
 * ganancia): comisión de ML + envío a cargo del vendedor. `costAmount` es la suma de los dos.
 * `feesAt` marca cuándo se leyeron de Mercado Libre (los registros viejos no lo tienen).
 */
export function mlCostMetaFrom(
  costs: { commission: number; shipSeller: number | null; installments?: number | null },
  amount: number, datetime: Date, prev?: any,
) {
  const commission = round2(Math.max(0, Number(costs.commission) || 0));
  const shipping = round2(Math.max(0, Number(costs.shipSeller) || 0));
  const costAmount = round2(commission + shipping);
  const pct = (n: number) => (amount > 0 ? round2((n / amount) * 100) : 0);
  return {
    source: 'ml', promoId: null, promoName: 'Mercado Libre', bank: 'Mercado Pago',
    methodId: 'mercadolibre', methodName: 'Mercado Libre',
    acquirerId: null, acquirerName: 'Mercado Pago',
    cardType: null, installments: Math.max(1, Number(costs.installments) || 1),
    commissionPct: pct(commission), financingPct: 0, platformPct: 0,
    shippingAmount: shipping, shippingPct: pct(shipping), shippingKnown: costs.shipSeller != null,
    costPct: pct(costAmount), costAmount,
    settlementDays: 0, creditDate: prev?.creditDate ?? datetime.toISOString(),
    discountFunder: 'banco', discountPct: 0,
    feesAt: new Date().toISOString(),
  };
}
