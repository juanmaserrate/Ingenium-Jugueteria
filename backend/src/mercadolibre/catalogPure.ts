// Lógica pura del relevamiento de catálogo de Mercado Libre (sin red ni base).

export type CatalogState =
  | 'in_catalog'    // ya compite: tiene su publicación de catálogo sincronizada (o es una)
  | 'ready'         // Mercado Libre dice que se puede sumar ya
  | 'not_eligible'  // tiene producto de catálogo o marca de elegible, pero ML no la deja sumar
  | 'no_product'    // Mercado Libre no la asoció a ningún producto de su catálogo
  | 'matched'       // sin asociar, pero su código de barras coincide con una ficha del catálogo
  | 'inactive'      // pausada, en revisión o dada de baja: no se evalúa
  | 'optin_failed'  // se intentó sumar y Mercado Libre la rechazó
  | 'unknown';

export type CatalogRow = {
  itemId: string; productId: string; name: string; code: string;
  status: string;
  catalogProductId: string | null;
  isCatalogListing: boolean;
  twinIds: string[];            // publicaciones con las que está sincronizada (item_relations)
  eligibleTag: boolean;         // tag catalog_listing_eligible
  domainId: string | null;
  price: number; qty: number;
  eligibility: string | null;   // status que devuelve /catalog_listing_eligibility
  eligibilityReason: string | null;
  state: CatalogState;
  // Búsqueda de ficha por código de barras (solo para las 'no_product').
  gtin?: string | null;
  matchProductId?: string | null; matchName?: string | null; matchDomain?: string | null;
  matchNote?: string | null;
};

type Input = Pick<CatalogRow, 'status' | 'isCatalogListing' | 'twinIds' | 'eligibleTag' | 'catalogProductId' | 'eligibility'>;

export function catalogStateOf(r: Input): CatalogState {
  if (r.isCatalogListing || r.twinIds.length > 0) return 'in_catalog';
  const e = String(r.eligibility ?? '').toUpperCase();
  if (e === 'ALREADY_OPTED_IN' || e === 'COMPETING') return 'in_catalog';
  if (r.status !== 'active') return 'inactive';
  if (e === 'READY_FOR_OPTIN') return 'ready';
  if (e) return 'not_eligible';
  if (!r.catalogProductId && !r.eligibleTag) return 'no_product';
  return 'not_eligible';
}

export function summarizeCatalog(rows: CatalogRow[]) {
  const counts: Record<CatalogState, number> = { in_catalog: 0, ready: 0, not_eligible: 0, no_product: 0, matched: 0, inactive: 0, optin_failed: 0, unknown: 0 };
  for (const r of rows) counts[r.state] = (counts[r.state] || 0) + 1;
  const tally = (list: CatalogRow[], keyOf: (r: CatalogRow) => string) => {
    const m: Record<string, number> = {};
    for (const r of list) { const k = keyOf(r); m[k] = (m[k] || 0) + 1; }
    return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([key, n]) => ({ key, n }));
  };
  const blocked = rows.filter((r) => r.state === 'not_eligible' || r.state === 'optin_failed');
  return {
    total: rows.length,
    counts,
    // Por qué no se pueden sumar las que ML conoce pero no deja.
    blockedReasons: tally(blocked, (r) => `${r.eligibility ?? 'sin estado'}${r.eligibilityReason ? ': ' + r.eligibilityReason : ''}`.slice(0, 120)),
    // En qué rubros de ML están las que ya compiten y las listas para sumar.
    inCatalogByDomain: tally(rows.filter((r) => r.state === 'in_catalog'), (r) => r.domainId ?? 'sin rubro'),
    readyByDomain: tally(rows.filter((r) => r.state === 'ready'), (r) => r.domainId ?? 'sin rubro'),
    // Las sin ficha: por qué no se pudo encontrar una por código de barras.
    noProductNotes: tally(rows.filter((r) => r.state === 'no_product'), (r) => r.matchNote ?? 'sin buscar'),
    matchedByDomain: tally(rows.filter((r) => r.state === 'matched'), (r) => r.domainId ?? 'sin rubro'),
  };
}

// De los productos de catálogo que devuelve la búsqueda por código de barras, el que sirve para
// una publicación: activo y del MISMO rubro (domain) que la publicación. Si el código coincide
// con una ficha de otro rubro, el código está mal cargado o es otra cosa: no se asocia.
export function pickCatalogProduct(results: any[] | null | undefined, itemDomainId: string | null): { product: { id: string; name: string; domainId: string | null } | null; note: string } {
  const list = (Array.isArray(results) ? results : []).filter((p) => p?.id);
  if (!list.length) return { product: null, note: 'el código no está en el catálogo de Mercado Libre' };
  const active = list.filter((p) => !p.status || p.status === 'active');
  if (!active.length) return { product: null, note: 'la ficha del catálogo está inactiva' };
  const same = active.find((p) => !itemDomainId || !p.domain_id || p.domain_id === itemDomainId);
  if (!same) return { product: null, note: 'el código coincide con una ficha de otro rubro' };
  return { product: { id: String(same.id), name: String(same.name ?? ''), domainId: same.domain_id ?? null }, note: 'ficha encontrada por código de barras' };
}

// Categoría de Mercado Libre para pasar una publicación al rubro (domain) de su ficha de
// catálogo: de las que sugiere ML para el nombre, la primera de ESE rubro; si se puede, una
// que no sea genérica ("Otros").
export function pickCategoryForDomain(cands: Array<{ categoryId: string; domainId: string | null; generic: boolean }>, domainId: string | null): string | null {
  if (!domainId) return null;
  const same = cands.filter((c) => c.categoryId && c.domainId === domainId);
  return (same.find((c) => !c.generic) ?? same[0])?.categoryId ?? null;
}

// Datos obligatorios que le faltan a la publicación para pasar a la categoría de su ficha:
// se completan con los de la PROPIA ficha de catálogo (mismo producto → mismos datos).
// blocking = nombres de los datos faltantes (como los devuelve missingForCategory).
export function fillFromCatalogProduct(
  schema: any[] | null | undefined,
  blocking: string[],
  productAttrs: any[] | null | undefined,
): { fill: Array<{ id: string; value_name: string }>; still: string[] } {
  const want = new Set(blocking);
  const byId = new Map<string, any>();
  for (const a of productAttrs || []) if (a?.id && a.value_name != null && String(a.value_name).trim() !== '') byId.set(String(a.id), a);
  const fill: Array<{ id: string; value_name: string }> = [];
  const still: string[] = [];
  for (const a of schema || []) {
    const name = String(a?.name || a?.id || '');
    if (!a?.id || !want.has(name)) continue;
    want.delete(name);
    const src = byId.get(String(a.id));
    if (src) fill.push({ id: String(a.id), value_name: String(src.value_name) });
    else still.push(name);
  }
  return { fill, still: [...still, ...want] };
}

// Categoría más usada por las publicaciones propias de cada rubro (domain): sirve de respaldo
// cuando la predicción por nombre no devuelve ninguna categoría de ese rubro.
export function categoryByDomain(pairs: Array<{ domainId: string | null; categoryId: string | null }>): Map<string, string> {
  const tally = new Map<string, Map<string, number>>();
  for (const p of pairs) {
    if (!p.domainId || !p.categoryId) continue;
    const m = tally.get(p.domainId) ?? new Map<string, number>();
    m.set(p.categoryId, (m.get(p.categoryId) || 0) + 1);
    tally.set(p.domainId, m);
  }
  const out = new Map<string, string>();
  for (const [d, m] of tally) out.set(d, [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  return out;
}

// Características que la ficha de catálogo tiene y a la publicación le faltan: se copian tal
// cual (mismo producto → mismos datos). Solo las que la categoría de la publicación admite, que
// no sean de solo lectura ni de logística/impuestos/garantía, y nunca se pisa un dato ya cargado.
const FICHA_SKIP = /(^GTIN$|^EAN$|^UPC$|^MPN$|SELLER_|ITEM_CONDITION|PACKAGE|SHIPMENT|WARRANTY|VALUE_ADDED_TAX|IMPORT_DUTY|^IS_HIGHLIGHT|^IS_TOM|EMPTY_GTIN_REASON|PRODUCT_DATA_SOURCE|EXCLUSIVE_CHANNEL|^SALE_FORMAT$|^UNITS_PER_PACK$)/;
export function attrsFromFicha(
  schema: any[] | null | undefined,
  itemAttrs: any[] | null | undefined,
  productAttrs: any[] | null | undefined,
): Array<{ id: string; value_id?: string; value_name: string }> {
  const filled = (a: any) => (a?.value_name != null && String(a.value_name).trim() !== '') || (Array.isArray(a?.values) && a.values.some((v: any) => v?.name != null && String(v.name).trim() !== ''));
  const have = new Set<string>();
  for (const a of itemAttrs || []) if (a?.id && filled(a)) have.add(String(a.id));
  const byId = new Map<string, any>();
  for (const a of productAttrs || []) if (a?.id && a.value_name != null && String(a.value_name).trim() !== '') byId.set(String(a.id), a);
  const norm = (x: any) => String(x ?? '').trim().toLowerCase();
  const out: Array<{ id: string; value_id?: string; value_name: string }> = [];
  for (const a of schema || []) {
    const id = String(a?.id || '');
    if (!id || have.has(id) || FICHA_SKIP.test(id)) continue;
    const tags = a?.tags || {};
    if (tags.read_only || tags.fixed || tags.hidden || tags.inferred) continue;
    const src = byId.get(id);
    if (!src) continue;
    const name = String(src.value_name).trim();
    const values: any[] = Array.isArray(a?.values) ? a.values : [];
    const hit = values.find((v) => (src.value_id && String(v?.id) === String(src.value_id)) || norm(v?.name) === norm(name));
    // Dato de lista cerrada (o sí/no): solo si el valor de la ficha es uno de los permitidos.
    if ((a?.value_type === 'list' || a?.value_type === 'boolean') && values.length && !hit) continue;
    out.push(hit ? { id, value_id: String(hit.id), value_name: String(hit.name) } : { id, value_name: name });
  }
  return out;
}
