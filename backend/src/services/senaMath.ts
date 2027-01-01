// Cálculos PUROS de señas (sin base), testeables: ver backend/tests/senas.test.ts.

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Cuánto sobra al usar una seña de `senaAmount` para cubrir `applied` (0 si no sobra).
export function senaLeftover(senaAmount: number, applied: number): number {
  const left = round2(Number(senaAmount) - Number(applied));
  return left > 0.01 ? left : 0;
}

// Reparte las señas elegidas contra el total de la venta, en orden: cada una cubre lo que
// falta y lo que no se usa queda como sobrante a devolver. `fixedOther` = lo ya cubierto por
// otros pagos fijos (vales).
export function allocateSenas(total: number, senaAmounts: number[], fixedOther = 0): Array<{ applied: number; leftover: number }> {
  let remaining = Math.max(0, round2(Number(total) - Number(fixedOther)));
  return senaAmounts.map((amt) => {
    const a = Math.max(0, Number(amt) || 0);
    const applied = round2(Math.min(a, remaining));
    remaining = round2(remaining - applied);
    return { applied, leftover: senaLeftover(a, applied) };
  });
}

// ===== Productos señados al usar la seña en una venta =====
export type SenaItemLike = {
  id: string; senaId?: string; variantId: string; name?: string | null; qty: number;
  branchId: string; status: string; transferId?: string | null;
};
export type SenaItemSplit = {
  itemId: string; senaId: string | null; variantId: string; name: string | null; branchId: string;
  status: string; transferId: string | null; qty: number;
  soldQty: number;   // unidades que se llevan en esta venta
  returnQty: number; // unidades que no se llevan: vuelven al stock
};

// Reparte cada renglón apartado entre lo que se vende en ESTA venta y lo que vuelve al stock.
// Solo se puede vender lo que ya está apartado en la sucursal de la venta; lo que está en otra
// sucursal o en camino vuelve entero. Los renglones se consumen en el orden recibido.
export function splitSenaItems(
  senaItems: SenaItemLike[],
  saleItems: Array<{ variantId: string; qty: number }>,
  saleBranchId: string,
): SenaItemSplit[] {
  const inSale = new Map<string, number>();
  for (const it of saleItems) inSale.set(it.variantId, (inSale.get(it.variantId) ?? 0) + (Math.trunc(Number(it.qty)) || 0));
  const out: SenaItemSplit[] = [];
  for (const it of senaItems) {
    if (it.status !== 'reserved' && it.status !== 'in_transfer') continue;
    const qty = Math.max(0, Math.trunc(Number(it.qty)) || 0);
    const here = it.status === 'reserved' && it.branchId === saleBranchId;
    const left = Math.max(0, inSale.get(it.variantId) ?? 0);
    const soldQty = here ? Math.min(qty, left) : 0;
    if (soldQty > 0) inSale.set(it.variantId, left - soldQty);
    out.push({
      itemId: it.id, senaId: it.senaId ?? null, variantId: it.variantId, name: it.name ?? null,
      branchId: it.branchId, status: it.status, transferId: it.transferId ?? null, qty,
      soldQty, returnQty: qty - soldQty,
    });
  }
  return out;
}
