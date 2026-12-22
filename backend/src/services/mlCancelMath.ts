// Cancelaciones de ventas online (Mercado Libre y Tienda Nube) "a decidir": cuentas puras
// (sin base), para poder probarlas. Ver services/mlCancelReview.ts.
//
// Cuando se cancela una venta online, el sistema NO repone el stock solo: deja un registro
// por orden y el administrador decide, producto por producto, si las unidades vuelven a la
// venta o no (a veces el producto no está físicamente: se rompió, no volvió, nunca estuvo).

export type CancelDecision = {
  restoreQty: number;        // unidades que SÍ vuelven al stock
  discardQty: number;        // unidades que NO vuelven
  branchId: string | null;   // sucursal donde se suma (asignada) o de la que se descuenta (sin asignar)
  at: string;
  userId: string | null;
  userName: string | null;
  applied: number;           // movimiento real hecho en el stock de esa sucursal (+ / − / 0)
};

export type CancelLine = {
  id: string;
  variantId: string | null;  // null = la publicación no estaba vinculada a un producto
  name: string;
  variant: string | null;
  code: string | null;
  title: string | null;      // título en Mercado Libre
  qty: number;
  unitPrice: number;
  decision: CancelDecision | null;
};

export type CancelReview = {
  id: string;                // ML: id de la orden · TN: "tn-<id de la orden>" (+ "-e…" si es una edición)
  channel?: 'ml' | 'tn';     // sin dato = Mercado Libre (registros anteriores)
  kind?: 'cancel' | 'edit';  // edit = en Tienda Nube se sacaron productos de una orden pendiente
  mlOrderId: string;         // id de la orden en su canal (el nombre quedó de cuando era solo ML)
  number: string | null;
  customerName: string;
  total: number;
  orderDate: string | null;
  cancelledAt: string;
  // assigned: ya era una venta del sistema (el stock de la sucursal estaba descontado).
  // Si no, solo estaba apartada del stock publicado.
  assigned: boolean;
  branchId: string | null;
  saleId: string | null;
  saleNumber: number | null;
  status: 'pending' | 'done';
  lines: CancelLine[];
};

const int = (n: unknown) => Math.max(0, Math.round(Number(n) || 0));

/** Una línea espera decisión si tiene producto del sistema y todavía no se decidió. */
export const lineIsOpen = (l: CancelLine) => !!l.variantId && !l.decision;

export const reviewStatus = (r: Pick<CancelReview, 'lines'>): 'pending' | 'done' => (r.lines.some(lineIsOpen) ? 'pending' : 'done');

/**
 * Unidades por variante que siguen APARTADAS del stock publicado: órdenes canceladas antes de
 * asignarse (el stock físico nunca bajó) cuyas líneas todavía no se decidieron. En las que ya
 * eran venta no hace falta apartar nada: el stock de la sucursal sigue descontado.
 */
export function heldByVariant(reviews: CancelReview[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of reviews) {
    if (r.assigned) continue;
    for (const l of r.lines) {
      if (!lineIsOpen(l)) continue;
      out.set(l.variantId!, (out.get(l.variantId!) ?? 0) + int(l.qty));
    }
  }
  return out;
}

export type StockMove = { variantId: string; branchId: string; delta: number };

/**
 * Valida una decisión y dice qué movimiento de stock corresponde (sin hacerlo).
 * - Orden que ya era venta: lo que vuelve se SUMA a la sucursal de la venta; lo que no vuelve
 *   no mueve nada (ya estaba descontado).
 * - Orden sin asignar: lo que vuelve no mueve nada (nunca se descontó; solo se libera); lo que
 *   NO vuelve se DESCUENTA de la sucursal que se elija.
 */
export function planDecision(review: CancelReview, lineId: string, input: { restoreQty: number; branchId?: string | null }): { line: CancelLine; restoreQty: number; discardQty: number; move: StockMove | null } {
  const line = review.lines.find((l) => l.id === lineId);
  if (!line) throw new Error('Producto no encontrado en esa cancelación');
  if (!line.variantId) throw new Error('Ese producto no está vinculado al sistema: no hay stock que decidir');
  if (line.decision) throw new Error('Ese producto ya se decidió');
  const qty = int(line.qty);
  const restoreQty = Math.round(Number(input.restoreQty));
  if (!Number.isFinite(restoreQty) || restoreQty < 0 || restoreQty > qty) throw new Error(`La cantidad que vuelve tiene que estar entre 0 y ${qty}`);
  const discardQty = qty - restoreQty;
  if (review.assigned) {
    if (!review.branchId) throw new Error('La venta no tiene sucursal');
    return { line, restoreQty, discardQty, move: restoreQty > 0 ? { variantId: line.variantId, branchId: review.branchId, delta: restoreQty } : null };
  }
  if (discardQty > 0) {
    const branchId = String(input.branchId ?? '');
    if (!branchId) throw new Error('Elegí de qué sucursal se descuenta lo que no está');
    return { line, restoreQty, discardQty, move: { variantId: line.variantId, branchId, delta: -discardQty } };
  }
  return { line, restoreQty, discardQty, move: null };
}

// Unidades que estaban en la orden y ya no están (por variante de Tienda Nube): lo que
// se sacó de una orden pendiente al editarla.
export function removedUnits(before: unknown, after: unknown): Array<{ tnProductId?: string; tnVariantId: string; qty: number; unitPrice: number; productName: string | null; variantName: string | null }> {
  const sum = (arr: unknown) => {
    const m = new Map<string, number>();
    for (const x of (Array.isArray(arr) ? arr : []) as any[]) {
      const k = String(x?.tnVariantId ?? ''); if (!k) continue;
      m.set(k, (m.get(k) ?? 0) + Math.max(0, Math.round(Number(x?.qty) || 0)));
    }
    return m;
  };
  const now = sum(after); const out: ReturnType<typeof removedUnits> = []; const seen = new Set<string>();
  const was = sum(before);
  for (const x of (Array.isArray(before) ? before : []) as any[]) {
    const k = String(x?.tnVariantId ?? ''); if (!k || seen.has(k)) continue; seen.add(k);
    const gone = (was.get(k) ?? 0) - (now.get(k) ?? 0);
    if (gone > 0) out.push({ tnProductId: x?.tnProductId, tnVariantId: k, qty: gone, unitPrice: Number(x?.unitPrice) || 0, productName: x?.productName ?? null, variantName: x?.variantName ?? null });
  }
  return out;
}
