import { prisma } from '../db.js';
import { requireMlClient } from './client.js';
import { getTnClient } from '../tiendanube/client.js';
import { computeMlStockForVariant } from '../services/stock.js';
import { enqueueSync } from '../sync/queue.js';
import { STORE_SALE_TERMS, applyStoreTermsToItem } from './terms.js';
import { mappedMlForProduct } from './categoryMap.js';
import { isValidGtin } from './pure.js';
import { priceWithFactor, pickPrediction, isGenericCategory } from './massPure.js';

// Publicación de productos del sistema en Mercado Libre (Fase 3). Es la parte más delicada:
// crea contenido real en la cuenta. NADA se publica solo — lo dispara el usuario desde la UI.
// Si ML rechaza (categoría/atributos obligatorios), se devuelve el error exacto para corregir.

const SITE = 'MLA'; // Argentina
const FALLBACK_LISTING = 'gold_special'; // "Clásica": sin costo de publicación, siempre disponible

function stripHtml(s: string): string {
  return String(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50000);
}

// Fotos: ML exige al menos una. Las del sistema no se espejan (viven en TN), así que si el
// producto no tiene imágenes locales, las traemos de la publicación de Tienda Nube.
async function resolvePictures(product: any, extra: string[]): Promise<string[]> {
  const local = (product.images || [])
    .slice().sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
    .map((im: any) => im.url).filter(Boolean);
  if (local.length) return [...local, ...extra];
  // Sin fotos locales → intentar las de TN.
  const tnId = product.tnMapping?.tnProductId;
  if (tnId) {
    try {
      const tn = await getTnClient();
      if (tn) {
        const tp: any = await tn.getProduct(tnId);
        const tnPics = (Array.isArray(tp?.images) ? tp.images : [])
          .slice().sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
          .map((im: any) => im.src).filter(Boolean);
        return [...tnPics, ...extra];
      }
    } catch { /* si TN falla, seguimos con lo que haya */ }
  }
  return [...extra];
}

const isRequiredAttr = (a: any) =>
  !!(a?.tags && (a.tags.required || a.tags.catalog_required || a.tags.fixed));

// Mapea la clave de variante local (texto libre) al atributo de variación de ML.
// Solo estas dimensiones se pueden variar; cualquier otra (p.ej. "Modelo") no es variable en ML.
function mapVariationAttr(key: string): string | null {
  if (/color/i.test(key)) return 'COLOR';
  if (/talle|talla|size|medida/i.test(key)) return 'SIZE';
  return null;
}

// Predice categorías candidatas a partir del título (domain discovery).
export async function predictCategory(title: string) {
  const ml = await requireMlClient();
  const res = await ml.predictCategory(SITE, title);
  return (Array.isArray(res) ? res : []).map((r: any) => ({
    categoryId: r.category_id, categoryName: r.category_name, domain: r.domain_name ?? r.domain_id ?? null,
  }));
}

export type PublishInput = {
  productId?: string;
  barcode?: string;
  categoryId?: string;
  dryRun?: boolean; // valida contra ML sin crear nada
  // Solo la categoría mapeada: si ML la rechaza NO se reintenta con la que predice por el
  // título (esa predicción manda cosas a rubros ajenos). Lo usa la publicación masiva.
  strictCategory?: boolean;
  listingTypeId: string;
  price?: number;
  // Recargo sobre el precio del sistema (1.15 = +15%). Solo al CREAR la publicación: después
  // Mercado Libre mantiene su precio. Lo usa la publicación masiva.
  priceFactor?: number;
  // Precio de ML ya calculado para cada precio base del sistema ({ "21600": 28810 }). Tiene
  // prioridad sobre priceFactor. Lo arma la publicación masiva (precio para ganar lo mismo).
  priceByBase?: Record<string, number>;
  quantity?: number;
  title?: string;
  condition?: string;
  familyName?: string;
  pictures?: string[]; // URLs extra (p.ej. fotos de TN que no están locales)
  attributes?: Array<{ id: string; value_name: string }>; // atributos obligatorios de la categoría
  // Publicar DIRECTO en una ficha del catálogo de ML (como los demás vendedores del mismo
  // producto): título, fotos y datos salen de la ficha, así el clasificador no la da de baja
  // por "categoría incorrecta". Solo como publicación simple (variante default).
  catalogProductId?: string;
};

// Publica un producto. La categoría sale, en orden, de: la que mande el form → la mapeada
// para su subcategoría/categoría (Inventario ↔ Mercado Libre) → la que predice ML por el
// título. Si ML rechaza la categoría MAPEADA, se reintenta una vez con la predicha y se avisa.
export async function publishProduct(input: PublishInput): Promise<any> {
  if (input.categoryId) return publishProductCore(input);
  let productId = input.productId;
  if (!productId && input.barcode) {
    const v = await prisma.variant.findFirst({ where: { OR: [{ barcode: input.barcode }, { code: input.barcode }] }, select: { productId: true } });
    productId = v?.productId;
  }
  const mapped = productId ? await mappedMlForProduct(productId).catch(() => null) : null;
  if (!mapped) return publishProductCore(input); // sin mapeo: la que predice ML por el título
  // Mapeada a una categoría genérica ("... > Otros"): ML da de baja lo publicado ahí cuando
  // existe una específica, y la predicción automática se equivoca seguido (probado 2026-11-25:
  // manda cosas a rubros ajenos). No se publica: la categoría se elige a mano.
  if (mapped.generic) {
    return { error: 'generic_category', message: 'Este producto cae en una categoría "Otros" de Mercado Libre: hay que elegirle la categoría a mano' };
  }
  // Datos fijos de la categoría (ej. "Tipo de mochila"): lo que mande el form tiene prioridad.
  const sent = new Set((input.attributes || []).map((a) => a.id));
  const attributes = [...(input.attributes || []), ...mapped.attributes.filter((a) => !sent.has(a.id))];
  const first: any = await publishProductCore({ ...input, categoryId: mapped.categoryId, attributes });
  if (first?.error !== 'ml_rejected' || input.strictCategory) return { ...first, categorySource: 'mapeada' };
  const second: any = await publishProductCore(input);
  if (second?.error) return { ...first, categorySource: 'mapeada' };
  return { ...second, categorySource: 'predicha', categoryFallback: true };
}

async function publishProductCore(input: PublishInput): Promise<any> {
  // Resolver la variante a publicar: por productId (la variante default) o por barcode/code.
  let variant;
  const include = { product: { include: { images: true, brand: true, tnMapping: true } } };
  if (input.productId) {
    variant = await prisma.variant.findFirst({
      where: { productId: input.productId },
      orderBy: { isDefault: 'desc' },
      include,
    });
  } else if (input.barcode) {
    variant = await prisma.variant.findFirst({
      where: { OR: [{ barcode: input.barcode }, { code: input.barcode }] },
      include,
    });
  }
  if (!variant) return { error: 'not_found', message: 'No se encontró el producto a publicar' };
  const product = variant.product;
  const allVariants = await prisma.variant.findMany({ where: { productId: product.id } });

  // ¿Se puede publicar con variaciones de ML? Requiere >1 variante, una sola dimensión
  // (ej. "Color") que mapee a un atributo de variación (COLOR/SIZE). Se confirma más abajo
  // contra la categoría (allow_variations). Si no, se publica la variante default como item simple.
  const varKeys = new Set<string>();
  for (const v of allVariants) for (const k of Object.keys((v.attributes as any) || {})) varKeys.add(k);
  const varKey = [...varKeys].find((k) => mapVariationAttr(k)) ?? null;
  const mlVarAttr = varKey ? mapVariationAttr(varKey) : null;
  const canVary = allVariants.length > 1 && varKeys.size === 1 && !!mlVarAttr;

  // Idempotencia: si el producto YA está publicado/mapeado en ML, no creamos otra publicación.
  // Excepción ("completar"): el producto sale como una publicación POR VARIANTE y le faltan
  // variantes por publicar (entraron con stock después). Ahí se publican solo las que faltan.
  const already = await prisma.productMeliMapping.findUnique({ where: { productId: product.id } });
  const varMaps = await prisma.variantMeliMapping.findMany({ where: { variantId: { in: allVariants.map((v) => v.id) } } });
  const mappedVariantIds = new Set(varMaps.map((m) => m.variantId));
  const completing = !!already && !input.dryRun && allVariants.length > 1 && varMaps.length > 0
    && varMaps.every((m) => !m.mlVariationId) && allVariants.some((v) => !mappedVariantIds.has(v.id));
  if (already && !completing) return { ok: true, itemId: already.mlItemId, alreadyLinked: true };

  const title = (input.title || product.name).slice(0, 60); // ML limita el título a 60 chars
  // Precio de ML para un precio base del sistema: el calculado, o el base con recargo.
  const mlPriceOf = (base: number) => {
    const exact = input.priceByBase?.[String(base)];
    return exact && exact > 0 ? exact : priceWithFactor(base, input.priceFactor);
  };
  const price = input.price ?? mlPriceOf(Number(variant.priceOverride ?? product.price));
  if (!price || price <= 0) return { error: 'no_price', message: 'El producto no tiene precio' };
  const quantity = input.quantity ?? (await computeMlStockForVariant(variant.id));

  const ml = await requireMlClient();

  let categoryId = input.categoryId;
  if (!categoryId) {
    const preds = await predictCategory(title);
    categoryId = pickPrediction(preds)?.categoryId;
  }
  if (!categoryId) return { error: 'no_category', message: 'No se pudo determinar la categoría; elegila manualmente' };

  // Fotos (local o, en su defecto, de TN). ML rechaza sin al menos una.
  const picUrls = await resolvePictures(product, input.pictures || []);
  if (!picUrls.length && !input.catalogProductId) {
    return { error: 'no_picture', message: 'El producto no tiene foto. Subí una imagen al producto o publicalo primero en Tienda Nube.' };
  }
  const pictures = picUrls.map((url) => ({ source: url }));

  // Atributos de la categoría: traemos el esquema para saber cuáles existen/son obligatorios
  // y auto-completar lo que podemos (marca, IVA, derecho de importación, nombre de catálogo).
  let catAttrs: any[] = [];
  try { catAttrs = await ml.getCategoryAttributes(categoryId); } catch { /* seguimos sin esquema */ }
  const byId: Record<string, any> = Object.fromEntries((catAttrs || []).map((a: any) => [a.id, a]));

  // Variaciones: solo si la categoría marca el atributo como variable (allow_variations).
  const varyMode = canVary && !!(byId[mlVarAttr!]?.tags?.allow_variations);

  // Atributos de la categoría para un nombre dado: el "nombre de catálogo" required de texto
  // libre (BOARD_GAME_NAME, MODEL, etc.) se completa con ese nombre; el resto es común a todas
  // las variantes. Lo que mande el form (dimensiones del paquete, IVA) siempre gana.
  const buildAttributes = (nameValue: string, forVariant: any = variant): any[] => {
    const attrs: any[] = [];
    const have = new Set<string>();
    const put = (id: string, value: any) => {
      if (!id || value == null || value === '' || have.has(id)) return;
      attrs.push({ id, value_name: String(value) });
      have.add(id);
    };
    for (const a of input.attributes || []) put(a.id, a.value_name);
    // Código de barras: si la variante tiene un GTIN real se informa; si no, se declara que el
    // producto no tiene código (ML lo exige en muchas categorías y rechaza códigos internos).
    if (!have.has('GTIN')) {
      // El código de barras real puede estar en el barcode de la variante, en su código o (lo
      // más común en este inventario) en el CÓDIGO del producto cuando tiene una sola variante.
      // Con varias variantes (colores de un mismo artículo, ej. inflables Bestway) el código del
      // producto también sirve si NINGUNA variante tiene un código de barras propio: es el EAN
      // del fabricante para todo el surtido. Sin esto ML rechazaba esas publicaciones por GTIN.
      const ownGtin = (v: any) => [v?.barcode, v?.code].some((x) => isValidGtin(String(x ?? '').trim()));
      const productCodeOk = allVariants.length === 1 || !allVariants.some(ownGtin);
      const gtin = [forVariant?.barcode, forVariant?.code, productCodeOk ? product.code : null]
        .map((x) => String(x ?? '').trim()).find((x) => isValidGtin(x));
      if (gtin) put('GTIN', gtin);
      else if (!have.has('EMPTY_GTIN_REASON')) {
        // ML exige GTIN "condicionalmente" (no siempre figura en los atributos de la categoría),
        // así que el motivo se manda siempre que no haya un código real.
        const vals: any[] = byId['EMPTY_GTIN_REASON']?.values || [];
        const pick = vals.find((v) => /no tiene c[oó]digo/i.test(v?.name || '')) || vals[0]
          || { id: '17055160', name: 'El producto no tiene código registrado' };
        attrs.push({ id: 'EMPTY_GTIN_REASON', value_id: String(pick.id), value_name: pick.name });
        have.add('EMPTY_GTIN_REASON');
      }
    }
    if (product.brand?.name && byId['BRAND']) put('BRAND', product.brand.name);
    if (byId['VALUE_ADDED_TAX']) put('VALUE_ADDED_TAX', '21%');
    if (byId['IMPORT_DUTY']) put('IMPORT_DUTY', '0%');
    for (const a of catAttrs) {
      if (!isRequiredAttr(a) || have.has(a.id)) continue;
      const openText = (a.value_type === 'string' || a.value_type === 'text')
        && !(a.values && a.values.length) && !a.allowed_units;
      if (openText) put(a.id, nameValue); // BOARD_GAME_NAME, MODEL, etc.
    }
    return attrs;
  };

  // Atributos obligatorios que no pudimos resolver (con lista de valores acotada) → al form.
  // En modo variaciones, el atributo que varía (COLOR/SIZE) se satisface dentro de cada variación.
  const probeHave = new Set(buildAttributes(title).map((a) => a.id));
  const missing = (catAttrs || [])
    .filter((a: any) => isRequiredAttr(a) && !probeHave.has(a.id) && !/^SELLER_PACKAGE_/.test(a.id)
      && !(varyMode && a.id === mlVarAttr))
    .map((a: any) => ({
      id: a.id, name: a.name, valueType: a.value_type,
      values: (a.values || []).slice(0, 40).map((v: any) => ({ id: v.id, name: v.name })),
    }));
  if (missing.length && !input.catalogProductId) {
    return { error: 'missing_attributes', missing, categoryId, familyName: input.familyName || title };
  }

  const basePayload: any = {
    site_id: SITE,
    category_id: categoryId,
    currency_id: 'ARS',
    buying_mode: 'buy_it_now',
    condition: input.condition || 'new',
    sale_terms: STORE_SALE_TERMS, // garantía del vendedor de 30 días
    pictures,
  };

  // Crear, reintentando con Clásica si el tipo de publicación no está disponible en la categoría.
  const createWithLtFallback = async (build: (lt: string) => any): Promise<{ created?: any; error?: any }> => {
    try { return { created: await ml.createItem({ ...build(input.listingTypeId), listing_type_id: input.listingTypeId }) }; }
    catch (err: any) {
      const causes: any[] = err?.response?.data?.cause ?? [];
      if (causes.some((c) => c?.code === 'item.listing_type_id.unavailable') && input.listingTypeId !== FALLBACK_LISTING) {
        try { return { created: await ml.createItem({ ...build(FALLBACK_LISTING), listing_type_id: FALLBACK_LISTING }) }; }
        catch (e2: any) { return { error: e2 }; }
      }
      return { error: err };
    }
  };

  // Tras crear: descripción + condiciones de la tienda (retiro en persona; la garantía ya
  // viaja en el alta). Nada de esto es fatal: la publicación ya existe.
  const applyDescription = async (id: string) => {
    if (product.description) { try { await ml.setItemDescription(id, stripHtml(product.description)); } catch { /* no fatal */ } }
    try { await applyStoreTermsToItem(id, ml); } catch { /* no fatal */ }
    // Si el vendedor eligió 3 cuotas para todas sus publicaciones, la nueva también las lleva.
    try { const { applyDefaultInstallments } = await import('./installmentsApply.js'); await applyDefaultInstallments(id, ml); } catch { /* no fatal */ }
  };
  const markPublished = () => prisma.product.update({ where: { id: product.id }, data: { publishedMeli: true } }).catch(() => {});

  // Prueba en seco: ML valida el item armado (categoría, atributos, garantía, fotos) sin crearlo.
  if (input.dryRun) {
    const payload = {
      ...basePayload, attributes: buildAttributes(input.familyName || title),
      family_name: input.familyName || title, price: Number(price), available_quantity: Math.max(1, Math.round(quantity)),
      listing_type_id: input.listingTypeId,
    };
    try {
      await ml.validateItem(payload);
      return { ok: true, dryRun: true, categoryId, saleTerms: payload.sale_terms, sentAttributes: payload.attributes };
    } catch (err: any) {
      // /items/validate responde 400 también cuando solo hay ADVERTENCIAS (que al publicar de
      // verdad no frenan). Se distingue: solo advertencias = publicable. Y se compara contra
      // el mismo item SIN la garantía para saber si el problema son las condiciones de venta.
      const data = err?.response?.data;
      const causes: any[] = Array.isArray(data?.cause) ? data.cause : [];
      const onlyWarnings = (list: any[]) => list.length > 0 && list.every((c) => c?.type === 'warning');
      let withoutTerms = 'ok';
      try { const { sale_terms: _omit, ...rest } = payload; await ml.validateItem(rest); }
      catch (e2: any) {
        const c2: any[] = Array.isArray(e2?.response?.data?.cause) ? e2.response.data.cause : [];
        withoutTerms = onlyWarnings(c2) ? 'solo advertencias' : 'rechazado';
      }
      const warnings = causes.filter((c) => c?.type === 'warning').map((c) => c?.message || c?.code);
      if (onlyWarnings(causes)) return { ok: true, dryRun: true, categoryId, saleTerms: payload.sale_terms, warnings, withoutTerms, sentAttributes: payload.attributes };
      return {
        error: 'ml_rejected', dryRun: true, categoryId, withoutTerms, warnings, details: data ?? err?.message,
        sentAttributes: payload.attributes,
        gtinInfo: { enCategoria: !!byId['GTIN'], motivos: (byId['EMPTY_GTIN_REASON']?.values || []).map((v: any) => `${v.id}:${v.name}`) },
      };
    }
  }

  // Valor distintivo de una variante: une los valores de sus atributos; si no hay, su nombre.
  const variantValue = (v: any): string => {
    const vals = Object.values((v.attributes as any) || {}).map((x) => String(x).trim()).filter(Boolean);
    return vals.length ? vals.join(' ') : String(v.name || '').trim();
  };
  const baseName = title.slice(0, 48); // deja lugar para " <variante>" dentro de los 60 chars

  // =========================================================================================
  // A) Variaciones agrupadas de ML (una publicación con `title` + variations[]). Son
  //    INCOMPATIBLES con family_name. Solo en categorías no-catálogo (casi nunca en juguetería).
  // =========================================================================================
  if (varyMode && !completing && !input.catalogProductId) {
    const variationBuild: Array<{ variantId: string; value: string }> = [];
    const variations: any[] = [];
    for (const v of allVariants) {
      const value = String((v.attributes as any)?.[varKey!] ?? '').trim();
      if (!value) continue;
      const qty = await computeMlStockForVariant(v.id);
      variations.push({
        attribute_combinations: [{ id: mlVarAttr, value_name: value }],
        available_quantity: Math.max(0, Math.round(qty)),
        price: mlPriceOf(Number(v.priceOverride ?? product.price)),
      });
      variationBuild.push({ variantId: v.id, value });
    }
    if (variations.length) {
      const r = await createWithLtFallback(() => ({ ...basePayload, attributes: buildAttributes(title), title, variations }));
      if (r.created) {
        const itemId = String(r.created.id);
        await applyDescription(itemId);
        const mapped: string[] = [];
        for (const cv of (r.created.variations || [])) {
          const combo = (cv.attribute_combinations || []).find((c: any) => c.id === mlVarAttr) || (cv.attribute_combinations || [])[0];
          const val = String(combo?.value_name ?? '').trim().toLowerCase();
          const match = variationBuild.find((b) => b.value.trim().toLowerCase() === val);
          if (!match) continue;
          await prisma.variantMeliMapping.upsert({
            where: { variantId: match.variantId },
            update: { mlItemId: itemId, mlVariationId: String(cv.id) },
            create: { variantId: match.variantId, mlItemId: itemId, mlVariationId: String(cv.id) },
          });
          mapped.push(match.variantId);
        }
        await prisma.productMeliMapping.upsert({
          where: { productId: product.id }, update: { mlItemId: itemId }, create: { productId: product.id, mlItemId: itemId },
        }).catch(() => {});
        await markPublished();
        for (const vid of mapped) await enqueueSync('ml_push_stock', { variantId: vid });
        return { ok: true, itemId, permalink: r.created.permalink ?? null, status: r.created.status ?? null, variations: mapped.length, mode: 'variations' };
      }
      // Rechazo típico: categoría de catálogo que no admite variaciones del vendedor. Seguimos
      // con fan-out / item simple — el detalle queda en el log para diagnóstico.
      console.warn('[ml] variaciones rechazadas, sigo con fan-out/simple:', JSON.stringify(r.error?.response?.data ?? r.error?.message));
    }
  }

  // =========================================================================================
  // B) Una publicación por variante (fan-out). >1 variante con ≥2 valores distintos y no vacíos.
  //    En categorías de catálogo ML NO admite variaciones del vendedor, pero SÍ acepta un item
  //    por variante (family_name = nombre + valor). Probado 2026-11-01.
  // =========================================================================================
  const valued = allVariants.map((v) => ({ v, val: variantValue(v) })).filter((x) => x.val);
  const canFanOut = allVariants.length > 1 && valued.length >= 2 && new Set(valued.map((x) => x.val)).size >= 2;
  if (canFanOut && !input.catalogProductId) {
    const items: Array<{ variantId: string; itemId: string; value: string; permalink: string | null }> = [];
    const failed: Array<{ variantId: string; value: string; error: any }> = [];
    const noStock: string[] = []; // variantes sin stock: ML no deja crear una publicación en cero
    for (const { v, val } of valued) {
      if (mappedVariantIds.has(v.id)) continue; // ya publicada
      const famTitle = `${baseName} ${val}`.slice(0, 60).trim();
      const vprice = mlPriceOf(Number(v.priceOverride ?? product.price));
      if (!vprice || vprice <= 0) { failed.push({ variantId: v.id, value: val, error: 'variante sin precio' }); continue; }
      const qty = await computeMlStockForVariant(v.id);
      if (qty <= 0) { noStock.push(val); continue; }
      const r = await createWithLtFallback(() => ({
        ...basePayload, attributes: buildAttributes(famTitle, v), family_name: famTitle,
        price: vprice, available_quantity: Math.max(0, Math.round(qty)),
      }));
      if (r.created) {
        const itemId = String(r.created.id);
        await applyDescription(itemId);
        await prisma.variantMeliMapping.upsert({
          where: { variantId: v.id }, update: { mlItemId: itemId, mlVariationId: null },
          create: { variantId: v.id, mlItemId: itemId, mlVariationId: null },
        });
        items.push({ variantId: v.id, itemId, value: val, permalink: r.created.permalink ?? null });
      } else {
        failed.push({ variantId: v.id, value: val, error: r.error?.response?.data ?? r.error?.message });
      }
    }
    if (!items.length) {
      // Completando y no había nada nuevo para publicar: queda como estaba.
      if (completing && !failed.length) return { ok: true, itemId: already!.mlItemId, alreadyLinked: true };
      if (!failed.length) return { error: 'no_stock', message: 'Ninguna variante tiene stock para publicar' };
      return { error: 'ml_rejected', details: failed.map((f) => f.error) };
    }
    // El mapeo a nivel producto apunta al primer item (representativo: idempotencia + UI).
    // Al completar se conserva el que ya tenía.
    if (!completing) {
      await prisma.productMeliMapping.upsert({
        where: { productId: product.id }, update: { mlItemId: items[0].itemId }, create: { productId: product.id, mlItemId: items[0].itemId },
      }).catch(() => {});
    }
    await markPublished();
    for (const it of items) await enqueueSync('ml_push_stock', { variantId: it.variantId });
    return {
      ok: true, itemId: items[0].itemId, permalink: items[0].permalink, mode: 'fanout',
      count: items.length, items, ...(failed.length ? { failed } : {}), ...(noStock.length ? { noStock } : {}),
      ...(completing ? { completed: true } : {}),
    };
  }
  // Tenía variantes por completar pero ya no aplica el modo "una por variante": no se duplica.
  if (completing) return { ok: true, itemId: already!.mlItemId, alreadyLinked: true };

  // =========================================================================================
  // C) Item simple: una sola variante (o sin dimensión distintiva) → family_name = nombre.
  // =========================================================================================
  {
    const r = await createWithLtFallback(() => (input.catalogProductId
      ? {
        site_id: SITE, category_id: categoryId, currency_id: 'ARS', buying_mode: 'buy_it_now',
        condition: input.condition || 'new', sale_terms: STORE_SALE_TERMS,
        catalog_product_id: input.catalogProductId, catalog_listing: true,
        attributes: buildAttributes(input.familyName || title).filter((a: any) => /^(SELLER_PACKAGE_|GTIN$|EMPTY_GTIN_REASON$|SELLER_SKU$)/.test(a.id)),
        price: Number(price), available_quantity: Math.max(0, Math.round(quantity)),
      }
      : {
        ...basePayload, attributes: buildAttributes(input.familyName || title),
        family_name: input.familyName || title, price: Number(price), available_quantity: Math.max(0, Math.round(quantity)),
      }));
    if (!r.created) return { error: 'ml_rejected', details: r.error?.response?.data ?? r.error?.message };
    const itemId = String(r.created.id);
    await applyDescription(itemId);
    await prisma.variantMeliMapping.upsert({
      where: { variantId: variant.id }, update: { mlItemId: itemId, mlVariationId: null },
      create: { variantId: variant.id, mlItemId: itemId, mlVariationId: null },
    });
    await prisma.productMeliMapping.upsert({
      where: { productId: product.id }, update: { mlItemId: itemId }, create: { productId: product.id, mlItemId: itemId },
    }).catch(() => {});
    await markPublished();
    await enqueueSync('ml_push_stock', { variantId: variant.id });
    return { ok: true, itemId, permalink: r.created.permalink ?? null, status: r.created.status ?? null, variations: 0, mode: 'simple' };
  }
}

// Categoría de ML que va a usar la publicación de un producto (misma regla que publishProduct):
// la mapeada si es específica; si no hay o es genérica, la que predice ML por el título.
export async function resolveMlCategory(productId: string, title: string): Promise<string | null> {
  return (await resolveMlCategoryInfo(productId, title))?.categoryId ?? null;
}

// Igual, pero avisa si lo único que hay es una categoría genérica ("Otros"): ahí conviene no
// publicar, porque Mercado Libre da de baja lo que cae en esas categorías.
export async function resolveMlCategoryInfo(productId: string, title: string): Promise<{ categoryId: string; generic: boolean; source: 'mapeada' | 'predicha' } | null> {
  const mapped = await mappedMlForProduct(productId).catch(() => null);
  if (mapped && !mapped.generic) return { categoryId: mapped.categoryId, generic: false, source: 'mapeada' };
  // Mapeada a "Otros": queda marcada como genérica (quien llama decide no publicar).
  if (mapped) return { categoryId: mapped.categoryId, generic: true, source: 'mapeada' };
  const pred = pickPrediction(await predictCategory(title.slice(0, 60)));
  if (!pred?.categoryId) return null;
  return { categoryId: pred.categoryId, generic: isGenericCategory(pred.categoryName), source: 'predicha' };
}
