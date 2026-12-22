import { prisma } from '../db.js';
import { heldByVariant, type CancelReview } from './mlCancelMath.js';

// Guardado de las cancelaciones de Mercado Libre a decidir (colección reservada del almacén
// clave/valor: no se lee ni escribe por la ruta genérica /api/kv) y cuenta de lo APARTADO.
// Va en un archivo aparte de mlCancelReview.ts porque lo usa el cálculo del stock publicado.

export const ML_CANCEL_COLLECTION = 'ml_cancel_reviews';

export async function loadReviews(): Promise<CancelReview[]> {
  const rows = await prisma.kvItem.findMany({ where: { collection: ML_CANCEL_COLLECTION } });
  return rows.map((r) => r.value as unknown as CancelReview).filter((r) => r && Array.isArray(r.lines));
}

export async function loadReview(id: string): Promise<CancelReview | null> {
  const row = await prisma.kvItem.findUnique({ where: { collection_key: { collection: ML_CANCEL_COLLECTION, key: id } } });
  return (row?.value as unknown as CancelReview) ?? null;
}

export async function saveReview(review: CancelReview, tx?: any) {
  const client = tx ?? prisma;
  await client.kvItem.upsert({
    where: { collection_key: { collection: ML_CANCEL_COLLECTION, key: review.id } },
    create: { collection: ML_CANCEL_COLLECTION, key: review.id, value: review as any },
    update: { value: review as any },
  });
  invalidateHeld();
}

export async function deleteReview(id: string) {
  await prisma.kvItem.deleteMany({ where: { collection: ML_CANCEL_COLLECTION, key: id } });
  invalidateHeld();
}

// Lo apartado se consulta en cada cálculo de stock publicado (muchas veces seguidas en una
// sincronización): se guarda unos segundos en memoria.
let cache: { at: number; map: Map<string, number> } | null = null;
const TTL_MS = 10_000;
export function invalidateHeld() { cache = null; }

/** Unidades de la variante apartadas por cancelaciones todavía sin decidir. */
export async function heldCancelQtyForVariant(variantId: string): Promise<number> {
  if (!cache || Date.now() - cache.at > TTL_MS) {
    const pending = (await loadReviews()).filter((r) => r.status === 'pending');
    cache = { at: Date.now(), map: heldByVariant(pending) };
  }
  return cache.map.get(variantId) ?? 0;
}
