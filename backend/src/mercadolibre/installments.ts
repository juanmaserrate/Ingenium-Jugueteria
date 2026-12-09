import { prisma } from '../db.js';
import { requireMlClient, type MlClient } from './client.js';
import { pickListingPrice } from './massPure.js';
import { mlErrorText } from './repairPure.js';
import { ValidationError } from '../utils/errors.js';

// Cuotas en Mercado Libre (SOLO LECTURA): para publicaciones propias, cuánto cobra ML hoy y
// cuánto cobraría con cada opción de cuotas, más el costo del envío gratis. Con eso se arma
// la cuenta de "cuánto me queda" antes de decidir. No cambia nada en Mercado Libre.

const SITE = 'MLA';
// Opciones de cuotas de ML Argentina: tipo de publicación + etiqueta de campaña.
export const INSTALLMENT_OPTIONS = [
  { key: 'sin', label: 'Sin cuotas', listingType: 'gold_special', tag: null },
  { key: 'bajo', label: '3 a 12 cuotas con interés bajo', listingType: 'gold_special', tag: 'pcj-co-funded' },
  { key: 'x3', label: '3 cuotas al mismo precio', listingType: 'gold_pro', tag: '3x_campaign' },
  { key: 'x6', label: '6 cuotas al mismo precio', listingType: 'gold_pro', tag: null },
  { key: 'x9', label: '9 cuotas al mismo precio', listingType: 'gold_pro', tag: '9x_campaign' },
  { key: 'x12', label: '12 cuotas al mismo precio', listingType: 'gold_pro', tag: '12x_campaign' },
] as const;
const CAMPAIGN_TAGS = ['pcj-co-funded', '3x_campaign', '9x_campaign', '12x_campaign'];

type Fee = { pct: number | null; meliPct: number | null; financingPct: number | null; fixed: number; amount: number } | null;
// Las comisiones dependen de la categoría y del precio: se guardan un rato para no repetir.
const feeCache = new Map<string, { at: number; fee: Fee }>();
const FEE_TTL_MS = 6 * 60 * 60 * 1000;

async function feeFor(ml: MlClient, categoryId: string, price: number, opt: (typeof INSTALLMENT_OPTIONS)[number]): Promise<Fee> {
  const key = `${categoryId}|${price}|${opt.key}`;
  const hit = feeCache.get(key);
  if (hit && Date.now() - hit.at < FEE_TTL_MS) return hit.fee;
  let fee: Fee = null;
  try {
    const lp = await ml.listingPrices(SITE, {
      price, currency_id: 'ARS', category_id: categoryId, listing_type_id: opt.listingType,
      ...(opt.tag ? { tags: opt.tag } : {}),
    });
    const e = pickListingPrice(lp, opt.listingType);
    if (e && e.sale_fee_amount != null) {
      const d = e.sale_fee_details ?? {};
      fee = {
        pct: d.percentage_fee != null ? Number(d.percentage_fee) : null,
        meliPct: d.meli_percentage_fee != null ? Number(d.meli_percentage_fee) : null,
        financingPct: d.financing_add_on_fee != null ? Number(d.financing_add_on_fee) : null,
        fixed: Number(d.fixed_fee) || 0,
        amount: Number(e.sale_fee_amount) || 0,
      };
    }
  } catch { fee = null; }
  feeCache.set(key, { at: Date.now(), fee });
  return fee;
}

export async function installmentsQuote(itemIds: string[]) {
  if (!itemIds.length || itemIds.length > 25) throw new ValidationError('Entre 1 y 25 publicaciones');
  const ml = await requireMlClient();
  const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
  if (!integ?.mlUserId) throw new ValidationError('Mercado Libre no está conectado');
  const maps = await prisma.variantMeliMapping.findMany({
    where: { mlItemId: { in: itemIds } },
    select: { mlItemId: true, variant: { select: { priceOverride: true, costOverride: true, product: { select: { id: true, code: true, name: true, cost: true, price: true } } } } },
  });
  const byItem = new Map<string, (typeof maps)[number]>();
  for (const m of maps) if (!byItem.has(m.mlItemId)) byItem.set(m.mlItemId, m);

  const rows: any[] = [];
  for (const itemId of itemIds) {
    const m = byItem.get(itemId);
    if (!m) { rows.push({ itemId, error: 'No está vinculada a un producto del sistema' }); continue; }
    const p = m.variant.product;
    const row: any = {
      itemId, productId: p.id, code: p.code, name: p.name,
      cost: Number(m.variant.costOverride ?? p.cost) || 0,
      storePrice: Number(m.variant.priceOverride ?? p.price) || 0,
    };
    try {
      const it: any = await ml.getItem(itemId);
      const price = Number(it?.price) || 0;
      const tags: string[] = Array.isArray(it?.tags) ? it.tags : [];
      row.title = it?.title ?? null;
      row.status = it?.status ?? null;
      row.price = price;
      row.categoryId = it?.category_id ?? null;
      row.listingType = it?.listing_type_id ?? null;
      row.campaign = tags.find((t) => CAMPAIGN_TAGS.includes(t)) ?? null;
      row.freeShipping = !!it?.shipping?.free_shipping;
      row.logisticType = it?.shipping?.logistic_type ?? null;
      row.sold = Number(it?.sold_quantity) || 0;
      row.qty = Number(it?.available_quantity) || 0;
      row.permalink = it?.permalink ?? null;
      row.catalogListing = !!it?.catalog_listing;
      if (!(price > 0) || !row.categoryId) { row.error = 'Sin precio o categoría'; rows.push(row); continue; }
      row.fees = {};
      for (const opt of INSTALLMENT_OPTIONS) row.fees[opt.key] = await feeFor(ml, row.categoryId, price, opt);
      // Envío gratis a cargo del vendedor (solo si la publicación lo ofrece). Es una cotización.
      row.shipping = null;
      if (row.freeShipping) {
        try {
          const q: any = await ml.freeShippingQuote(integ.mlUserId, { item_id: itemId, verbose: true });
          const c = Number(q?.coverage?.all_country?.list_cost);
          row.shipping = Number.isFinite(c) && c > 0 ? c : null;
        } catch (err: any) { row.shippingError = mlErrorText(err).slice(0, 120); }
      }
    } catch (err: any) { row.error = mlErrorText(err).slice(0, 200); }
    rows.push(row);
  }
  return { options: INSTALLMENT_OPTIONS, rows };
}

// Envíos Flex por publicación: consultar si lo tiene y activarlo. Solo publicaciones vinculadas
// a un producto del sistema. Activar es idempotente (si ya lo tenía, queda igual).
export async function flexItems(itemIds: string[], action: 'status' | 'on') {
  if (!itemIds.length || itemIds.length > 40) throw new ValidationError('Entre 1 y 40 publicaciones');
  const ml = await requireMlClient();
  const linked = new Set((await prisma.variantMeliMapping.findMany({ where: { mlItemId: { in: itemIds } }, select: { mlItemId: true } })).map((x) => x.mlItemId));
  const out: Array<{ itemId: string; hasFlex: boolean | null; changed: boolean; detail: string | null }> = [];
  for (const itemId of itemIds) {
    if (!linked.has(itemId)) { out.push({ itemId, hasFlex: null, changed: false, detail: 'No está vinculada a un producto del sistema' }); continue; }
    try {
      const cur: any = await ml.flexItem(SITE, itemId);
      const has = !!cur?.has_flex;
      if (action === 'status' || has) { out.push({ itemId, hasFlex: has, changed: false, detail: null }); continue; }
      await ml.flexItemOn(SITE, itemId);
      out.push({ itemId, hasFlex: true, changed: true, detail: null });
    } catch (err: any) {
      out.push({ itemId, hasFlex: null, changed: false, detail: `${err?.response?.status ?? ''} ${mlErrorText(err)}`.trim().slice(0, 200) });
    }
  }
  return out;
}
