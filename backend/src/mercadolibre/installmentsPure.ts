// Cuotas en Mercado Libre: lógica pura (sin red ni base) para decidir qué cambiar en una publicación.

export const CAMPAIGN_TAGS = ['pcj-co-funded', '3x_campaign', '9x_campaign', '12x_campaign'];

// Destinos que se pueden aplicar: tipo de publicación + etiqueta de campaña.
export const APPLY_TARGETS = {
  x3: { listingType: 'gold_pro', tag: '3x_campaign' as string | null, label: '3 cuotas al mismo precio' },
  sin: { listingType: 'gold_special', tag: null as string | null, label: 'Sin cuotas' },
} as const;
export type ApplyTarget = keyof typeof APPLY_TARGETS;

export const campaignOf = (tags: unknown): string | null =>
  (Array.isArray(tags) ? tags.map(String) : []).find((t) => CAMPAIGN_TAGS.includes(t)) ?? null;

// Etiquetas a mandar: las que ya tenía, sin ninguna campaña de cuotas, más la nueva (si hay).
export function nextTags(tags: unknown, tag: string | null): string[] {
  const keep = (Array.isArray(tags) ? tags.map(String) : []).filter((t) => !CAMPAIGN_TAGS.includes(t));
  return tag ? [...keep, tag] : keep;
}

export type InstallmentPlan =
  | { action: 'already' }
  | { action: 'skip'; reason: string }
  | { action: 'change'; setType: string | null; setTags: boolean };

// Qué hacer con una publicación. categoryEnabled: si la categoría admite la campaña pedida
// (null = no hace falta consultarlo). Nunca se pasa a "con cuotas" una categoría sin la
// campaña: quedaría en 6 cuotas, que es bastante más cara.
export function planInstallments(
  item: { status?: unknown; listing_type_id?: unknown; tags?: unknown; condition?: unknown },
  target: ApplyTarget,
  categoryEnabled: boolean | null,
): InstallmentPlan {
  const t = APPLY_TARGETS[target];
  const status = String(item?.status ?? '');
  if (status !== 'active' && status !== 'paused') return { action: 'skip', reason: `Estado ${status || 'desconocido'}: no se toca` };
  const type = String(item?.listing_type_id ?? '');
  const campaign = campaignOf(item?.tags);
  if (type === t.listingType && campaign === t.tag) return { action: 'already' };
  if (type !== 'gold_special' && type !== 'gold_pro') return { action: 'skip', reason: `Tipo de publicación ${type || 'desconocido'}: no se toca` };
  if (t.tag) {
    if (String(item?.condition ?? 'new') !== 'new') return { action: 'skip', reason: 'Producto usado: Mercado Libre no permite cuotas' };
    if (categoryEnabled === false) return { action: 'skip', reason: 'La categoría no admite 3 cuotas al mismo precio' };
    if (categoryEnabled == null) return { action: 'skip', reason: 'No se pudo consultar si la categoría admite 3 cuotas' };
  }
  return { action: 'change', setType: type === t.listingType ? null : t.listingType, setTags: campaign !== t.tag };
}
