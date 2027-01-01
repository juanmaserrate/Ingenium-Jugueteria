// CRUD de productos + operaciones de stock por sucursal.
// MIGRADO A "TODO ONLINE": el servidor (Postgres) es la única fuente de verdad.
// Todas las funciones llaman al backend vía api(). No se usa IndexedDB.
//
// Mapeo de shapes:
//  - Front: product_id ('prod_xxx'), snake_case, stock por {product_id, branch_id}.
//  - Backend: Variant.id (random), camelCase, stock por {variantId, branchId}.
//  El backend devuelve cada producto con variants[].id y variants[].stocks[], así que
//  el front conoce el variantId leyendo del backend. El POS usa la variante "default".

import { api, getApiBase } from '../core/api.js';
import { newId } from '../core/db.js';
import { emit, EV } from '../core/events.js';

// Cache en memoria de la última lista traída del backend. Sirve para resolver
// product_id → variantId sin un fetch extra por cada operación de stock.
let _cache = { list: [], byId: new Map(), at: 0 };

function num(v) {
  return v != null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null;
}

// Backend product (con variants/stocks) → shape que espera el front.
function toFront(bp) {
  if (!bp) return null;
  const variants = bp.variants || [];
  const dv = variants.find((v) => v.isDefault) || variants[0] || null;
  // Stock agregado por sucursal (suma de todas las variantes; el POS usa 1 "default").
  const byBranch = {};
  for (const v of variants) {
    for (const s of v.stocks || []) {
      const e = byBranch[s.branchId] || { qty: 0, reserved_qty: 0, senado_qty: 0 };
      e.qty += s.qty || 0;
      e.reserved_qty += s.reservedQty || 0;
      e.senado_qty += s.senadoQty || 0;
      byBranch[s.branchId] = e;
    }
  }
  const stocks = Object.entries(byBranch).map(([branch_id, e]) => ({
    product_id: bp.id, branch_id, qty: e.qty, reserved_qty: e.reserved_qty, senado_qty: e.senado_qty,
  }));
  // Variantes expuestas para el front (editor de inventario + selector del POS).
  const frontVariants = variants.map((v) => {
    const st = {};
    for (const s of v.stocks || []) st[s.branchId] = { qty: s.qty || 0, reserved: s.reservedQty || 0, senado: s.senadoQty || 0 };
    return {
      id: v.id,
      name: v.name,
      attributes: v.attributes || {},
      code: v.code ?? null,
      barcode: v.barcode ?? null,
      is_default: !!v.isDefault,
      price_override: v.priceOverride ?? null,
      cost_override: v.costOverride ?? null,
      stocks: st,
    };
  });
  // "Tiene variantes" = más de una, o una sola que NO es la default genérica.
  const hasVariants = frontVariants.length > 1
    || (frontVariants.length === 1 && !frontVariants[0].is_default && frontVariants[0].name !== 'default');
  const variantType = (() => {
    for (const v of frontVariants) {
      const k = Object.keys(v.attributes || {})[0];
      if (k) return k;
    }
    return null;
  })();
  return {
    id: bp.id,
    code: bp.code,
    name: bp.name,
    cost: bp.cost ?? 0,
    margin_pct: bp.marginPct ?? 0,
    price: bp.price ?? 0,
    category_id: bp.categoryId ?? null,
    brand_id: bp.brandId ?? null,
    supplier_id: bp.supplierId ?? null,
    subcategory_id: bp.subcategoryId ?? null,
    published_meli: !!bp.publishedMeli,
    published_tn: !!bp.publishedTn,
    description: bp.description ?? null,
    promotional_price: bp.promotionalPrice ?? null,
    weight: bp.weight ?? null,
    width: bp.width ?? null,
    height: bp.height ?? null,
    depth: bp.depth ?? null,
    active: bp.active !== false,
    seo_title: bp.seoTitle ?? null,
    seo_description: bp.seoDescription ?? null,
    handle: bp.handle ?? null,
    video_url: bp.videoUrl ?? null,
    tn_category_ids: Array.isArray(bp.tnCategoryIds) ? bp.tnCategoryIds : [],
    barcode: dv?.barcode ?? null,
    created_at: bp.createdAt ?? null,
    updated_at: bp.updatedAt ?? null,
    variant_id: dv?.id ?? null,
    variants: frontVariants,
    has_variants: hasVariants,
    variant_type: variantType,
    linked_tn: !!bp.tnMapping,
    tn_product_id: bp.tnMapping?.tnProductId ?? null,
    linked_ml: !!bp.mlMapping,
    ml_item_id: bp.mlMapping?.mlItemId ?? null,
    _stocks: stocks,
  };
}

// Front data (del formulario) → body del backend.
function toBackendBody(data) {
  const body = {
    code: data.code || `SKU-${Date.now().toString().slice(-6)}`,
    name: (data.name || '').trim(),
    cost: Number(data.cost) || 0,
    marginPct: Number(data.margin_pct) || 0,
    price: Number(data.price) || 0,
    categoryId: data.category_id || null,
    brandId: data.brand_id || null,
    supplierId: data.supplier_id || null,
    subcategoryId: data.subcategory_id || null,
    publishedMeli: !!data.published_meli,
    publishedTn: !!data.published_tn,
    description: data.description || null,
    promotionalPrice: num(data.promotional_price),
    weight: num(data.weight),
    width: num(data.width),
    height: num(data.height),
    depth: num(data.depth),
    seoTitle: data.seo_title || null,
    seoDescription: data.seo_description || null,
    handle: data.handle || null,
    videoUrl: data.video_url || null,
  };
  if (Array.isArray(data.tn_category_ids)) {
    body.tnCategoryIds = data.tn_category_ids.map(Number).filter((n) => !Number.isNaN(n));
  }
  // Solo mandamos `active` cuando viene explícito (bulk edit): así crear un producto
  // sin ese campo no lo desactiva por accidente (el backend default es activo).
  if (typeof data.active === 'boolean') body.active = data.active;
  return body;
}

function indexCache(frontList) {
  _cache = {
    list: frontList,
    byId: new Map(frontList.map((p) => [p.id, p])),
    at: Date.now(),
  };
}

// ───────────── Copia local de la lista con actualización incremental ─────────────
// Antes cada pantalla (POS, Inventario, Devoluciones, Reportes) bajaba los ~12.000 productos
// enteros cada vez (10 MB, ~2,5 s). Ahora se bajan una vez y después solo se piden los que
// cambiaron desde la última consulta (GET /api/products/changes?since=). El dato sigue
// siendo el del servidor en cada list(): solo se evita volver a transferir lo que no cambió.
//
// Resguardos:
//  - El servidor manda una huella (cantidades y sumas de stock/vínculos). Después de aplicar
//    los cambios se recalcula sobre la copia: si no coincide, se baja la lista entera.
//  - Si ni recién bajada coincide (o falla dos veces seguidas), se desactiva lo incremental
//    y todo funciona como antes (lista entera cada vez).
//  - La copia se guarda en el navegador (IndexedDB aparte) para que F5 tampoco la rebaje;
//    se descarta sola a las 12 horas y con el botón "Actualizar".
const PC_VERSION = 1;
const PC_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const PC_DB = 'ingenium_products_cache';
let _raw = null;       // Map id → fila del backend, en el orden del servidor. No se entrega afuera.
let _since = 0;        // serverTime de la última respuesta aplicada
let _fullAt = 0;       // cuándo se bajó entera por última vez
let _deltaOff = false; // sin incremental por esta sesión (la huella no cierra)
let _misses = 0;
let _idbTried = false;
let _running = null;
let _next = null;

function fingerprint(map) {
  let np = 0, nv = 0, ns = 0, sq = 0, sr = 0, ss = 0, nt = 0, nm = 0;
  let tn = 0n, ml = 0n;
  const digits = (s) => { const m = /[0-9]+/.exec(String(s ?? '')); return m ? BigInt(m[0]) : 0n; };
  for (const p of map.values()) {
    np++;
    for (const v of p.variants || []) {
      nv++;
      for (const s of v.stocks || []) { ns++; sq += s.qty || 0; sr += s.reservedQty || 0; ss += s.senadoQty || 0; }
    }
    if (p.tnMapping) { nt++; tn += digits(p.tnMapping.tnProductId); }
    if (p.mlMapping) { nm++; ml += digits(p.mlMapping.mlItemId); }
  }
  return [np, nv, `${ns}:${sq}:${sr}:${ss}`, `${nt}:${tn}`, `${nm}:${ml}`].join('|');
}

async function fetchFull() {
  let r;
  try {
    r = await api('/api/products/changes');
  } catch (e) {
    // Servidor sin el listado incremental: lista entera de siempre.
    if (e?.status !== 404 && e?.status !== 400) throw e;
    const arr = (await api('/api/products')) || [];
    _raw = new Map(arr.map((p) => [p.id, p]));
    _since = 0; _fullAt = Date.now(); _deltaOff = true;
    return;
  }
  const map = new Map();
  for (const p of r.products || []) map.set(p.id, p);
  _raw = map; _since = Number(r.serverTime) || 0; _fullAt = Date.now();
  if (!_since || fingerprint(map) !== r.check) _deltaOff = true;
  else { _misses = 0; persistFull(); }
}

// `pre`: respuesta ya pedida (al abrir la página sale mientras se lee la copia guardada).
async function fetchDelta(pre) {
  const r = await (pre || api(`/api/products/changes?since=${_since}`));
  if (r.full) return fetchFull();
  const changed = [], removed = [];
  for (const p of r.products || []) {
    if (p.active === false) { if (_raw.delete(p.id)) removed.push(p.id); }
    else { _raw.set(p.id, p); changed.push(p); }
  }
  if (fingerprint(_raw) !== r.check) {
    // La copia quedó desfasada (p. ej. un borrado definitivo): se baja entera.
    if (++_misses >= 2) _deltaOff = true;
    return fetchFull();
  }
  _since = Number(r.serverTime) || _since;
  persistDelta(changed, removed);
}

async function runSync() {
  let pre = null;
  if (!_raw && !_idbTried) {
    _idbTried = true;
    const meta = await idbMeta();
    if (meta) {
      // La consulta de cambios sale YA, mientras se lee la copia guardada (son ~12.000 filas).
      const p = api(`/api/products/changes?since=${meta.since}`);
      p.catch(() => null);
      await loadFromIdb(meta);
      if (_raw && _since === meta.since) pre = p;
    }
  }
  const needFull = !_raw || _deltaOff || !_since || (Date.now() - _fullAt > PC_MAX_AGE_MS);
  if (needFull) await fetchFull(); else await fetchDelta(pre);
  return [..._raw.values()];
}

// Cada llamada recibe datos consultados DESPUÉS de haber sido hecha: si ya hay una consulta
// en curso (que pudo salir antes de, por ejemplo, una venta recién confirmada), se espera y
// se hace otra; las llamadas que llegan mientras tanto comparten esa.
function syncRaw() {
  const start = () => { _running = runSync().finally(() => { _running = null; }); return _running; };
  if (!_running) return start();
  if (!_next) _next = _running.catch(() => null).then(() => { _next = null; return start(); });
  return _next;
}

// --- Guardado en el navegador (falla en silencio: sin esto solo se pierde la ventaja tras F5) ---
let _pcDb = null;
let _pcQueue = Promise.resolve();
let _pcMetaAt = 0;
function pcOpen() {
  if (_pcDb) return _pcDb;
  _pcDb = new Promise((res, rej) => {
    const rq = indexedDB.open(PC_DB, 1);
    rq.onupgradeneeded = () => { rq.result.createObjectStore('rows', { keyPath: 'id' }); rq.result.createObjectStore('meta'); };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
    rq.onblocked = () => rej(new Error('blocked'));
  });
  _pcDb.catch(() => { _pcDb = null; });
  return _pcDb;
}
function pcTx(db, mode, fn) {
  return new Promise((res, rej) => {
    const tx = db.transaction(['rows', 'meta'], mode);
    let out;
    tx.oncomplete = () => res(out);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('abort'));
    out = fn(tx.objectStore('rows'), tx.objectStore('meta'));
  });
}
function pcEnqueue(job) {
  _pcQueue = _pcQueue.then(job).catch(() => null);
}
function pcMeta() {
  return { v: PC_VERSION, base: getApiBase(), since: _since, fullAt: _fullAt, order: [..._raw.keys()] };
}
function persistFull() {
  const rows = [..._raw.values()];
  const meta = pcMeta();
  pcEnqueue(async () => {
    // Después de que la pantalla ya cargó, y de a tandas, para no trabar lo que se está usando.
    await new Promise((r) => setTimeout(r, 4000));
    const db = await pcOpen();
    await pcTx(db, 'readwrite', (rs, ms) => { ms.delete('meta'); rs.clear(); });
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400);
      await pcTx(db, 'readwrite', (rs) => { for (const r of part) rs.put(r); });
      await new Promise((r) => setTimeout(r, 25));
    }
    await pcTx(db, 'readwrite', (rs, ms) => { ms.put(meta, 'meta'); });
    _pcMetaAt = Date.now();
  });
}
function persistDelta(changed, removed) {
  if (!changed.length && !removed.length && Date.now() - _pcMetaAt < 5 * 60 * 1000) return;
  const meta = pcMeta();
  pcEnqueue(async () => {
    const db = await pcOpen();
    await pcTx(db, 'readwrite', (rs, ms) => {
      // Solo si hay una copia completa guardada (si no, la próxima carga la baja entera).
      const g = ms.get('meta');
      g.onsuccess = () => {
        if (!g.result) return;
        for (const r of changed) rs.put(r);
        for (const id of removed) rs.delete(id);
        ms.put(meta, 'meta');
      };
    });
    _pcMetaAt = Date.now();
  });
}
const metaOk = (meta) => !!meta && meta.v === PC_VERSION && meta.base === getApiBase() && !!meta.since
  && Date.now() - meta.fullAt <= PC_MAX_AGE_MS;
// Datos de la copia guardada (sin las filas), o null si no hay o ya no sirve.
async function idbMeta() {
  try {
    const db = await pcOpen();
    let meta = null;
    await pcTx(db, 'readonly', (rs, ms) => { const g = ms.get('meta'); g.onsuccess = () => { meta = g.result || null; }; });
    return metaOk(meta) ? meta : null;
  } catch { return null; }
}
// Carga la copia guardada, solo si sigue siendo la misma que se vio en `expect`.
async function loadFromIdb(expect) {
  try {
    const db = await pcOpen();
    let meta = null, rows = [];
    await pcTx(db, 'readonly', (rs, ms) => {
      const g = ms.get('meta');
      g.onsuccess = () => {
        meta = g.result || null;
        if (!meta) return;
        const a = rs.getAll();
        a.onsuccess = () => { rows = a.result || []; };
      };
    });
    if (!metaOk(meta) || meta.since !== expect.since || meta.fullAt !== expect.fullAt || !rows.length) return;
    const byId = new Map(rows.map((r) => [r.id, r]));
    const map = new Map();
    for (const id of meta.order || []) { const r = byId.get(id); if (r) { map.set(id, r); byId.delete(id); } }
    for (const [id, r] of byId) map.set(id, r);
    _raw = map; _since = meta.since; _fullAt = meta.fullAt;
  } catch { /* sin copia guardada: se baja entera */ }
}
function forgetRow(id) {
  if (!_raw?.delete(id)) return;
  pcEnqueue(async () => { const db = await pcOpen(); await pcTx(db, 'readwrite', (rs) => { rs.delete(id); }); });
}

export async function list() {
  const arr = await syncRaw();
  // Procesar en tandas cediendo el control al navegador cada 1024, así normalizar ~12k
  // productos no congela la pantalla al abrir Inventario (antes era un map sincrónico).
  const front = [];
  for (let i = 0; i < arr.length; i++) {
    const f = toFront(arr[i]);
    if (f) front.push(f);
    if ((i & 1023) === 1023) await new Promise((r) => setTimeout(r));
  }
  indexCache(front);
  return front;
}

// Vacía los cachés en memoria (lista/índice + dump de TN). Lo usa el botón
// global "Actualizar" para forzar que la próxima lectura traiga todo del servidor.
export function clearCache() {
  _cache = { list: [], byId: new Map(), at: 0 };
  _tnCatalog = null;
  // También la copia incremental: la próxima lectura baja la lista entera del servidor.
  _raw = null; _since = 0; _fullAt = 0; _idbTried = true; _deltaOff = false; _misses = 0;
}

// Stock plano [{product_id, branch_id, qty, reserved_qty}] derivado de la última lista.
// Si la cache está vacía, trae primero.
export async function listStock() {
  if (!_cache.list.length) await list();
  return _cache.list.flatMap((p) => p._stocks || []);
}

export async function byId(id) {
  const bp = await api(`/api/products/${encodeURIComponent(id)}`);
  return toFront(bp);
}

// Resuelve el variantId "default" de un producto (export público para otros repos).
export async function variantIdOf(productId) {
  return resolveVariantId(productId);
}

// Resuelve el variantId "default" de un producto usando la cache; si no está, lo trae.
async function resolveVariantId(productId) {
  const cached = _cache.byId.get(productId);
  if (cached?.variant_id) return cached.variant_id;
  const bp = await api(`/api/products/${encodeURIComponent(productId)}`);
  const front = toFront(bp);
  if (front) _cache.byId.set(productId, front);
  return front?.variant_id || null;
}

// Actualización masiva de costos por Excel. rows = [{ code, cost }].
export async function bulkCostPreview(rows) {
  return api('/api/products/bulk-cost/preview', { method: 'POST', body: { rows } });
}
export async function bulkCostApply(rows) {
  const r = await api('/api/products/bulk-cost/apply', { method: 'POST', body: { rows } });
  clearCache(); // los costos/precios cambiaron → refrescar el cache local
  return r;
}

export async function save(data) {
  const isNew = !data.id;
  const body = toBackendBody(data);
  let resp;
  if (isNew) {
    const id = newId('prod');
    // Si el form trae variantes, las creamos con el producto (cada una con su stock por sucursal).
    // Si no, una sola variante "default" (producto simple).
    const variants = Array.isArray(data.variants) && data.variants.length
      ? data.variants.map((v, i) => ({
          id: v.id || newId('var'),
          name: v.name || 'default',
          attributes: v.attributes || {},
          code: v.code || null,
          barcode: v.barcode || null,
          priceOverride: num(v.price_override),
          costOverride: num(v.cost_override),
          isDefault: i === 0 && data.variants.length === 1,
          stocks: Object.entries(v.stocks || {}).map(([branchId, qty]) => ({ branchId, qty: Math.max(0, Number(qty) || 0) })),
        }))
      : [{ id: newId('var'), isDefault: true, name: 'default' }];
    resp = await api('/api/products', { method: 'POST', body: { ...body, id, variants } });
  } else {
    resp = await api(`/api/products/${encodeURIComponent(data.id)}`, { method: 'PUT', body });
  }
  const front = toFront(resp);
  if (front) {
    _cache.byId.set(front.id, front);
    const idx = _cache.list.findIndex((p) => p.id === front.id);
    if (idx >= 0) _cache.list[idx] = front; else _cache.list.push(front);
  }
  emit(EV.PRODUCT_UPDATED, front);
  return front;
}

export async function remove(id, { keepTn = false } = {}) {
  // keepTn=true → "solo del POS": el backend NO encola el borrado en Tienda Nube.
  const qs = keepTn ? '?keepTn=1' : '';
  try {
    await api(`/api/products/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
  } catch (e) {
    // 404 = el producto no existe en el servidor (p. ej. un alta local que nunca
    // llegó a sincronizar y quedó "fantasma" en la vista). Lo tratamos como ya
    // borrado: limpiamos el cache local igual, sin romper el flujo.
    if (e?.status !== 404) throw e;
  }
  _cache.byId.delete(id);
  _cache.list = _cache.list.filter((p) => p.id !== id);
  forgetRow(id);
  emit(EV.PRODUCT_UPDATED, { id });
}

export async function getStock(productId, branchId) {
  const p = _cache.byId.get(productId);
  const found = p?._stocks?.find((s) => s.branch_id === branchId);
  if (found) return { ...found };
  // Fallback: resolver del backend.
  const variantId = await resolveVariantId(productId);
  if (!variantId) return { product_id: productId, branch_id: branchId, qty: 0, reserved_qty: 0 };
  const st = await api(`/api/stock/${encodeURIComponent(variantId)}/${encodeURIComponent(branchId)}`);
  return { product_id: productId, branch_id: branchId, qty: st?.qty || 0, reserved_qty: st?.reservedQty || 0 };
}

// Setea stock absoluto en una sucursal. fields.variantId opcional (si no, la default).
export async function setStock(productId, branchId, fields) {
  const variantId = fields?.variantId || await resolveVariantId(productId);
  if (!variantId) throw new Error('Producto sin variante en el servidor');
  const qty = Math.max(0, Number(fields?.qty) || 0);
  const st = await api('/api/stock/set', {
    method: 'POST',
    body: { variantId, branchId, qty, reason: fields?.reason || 'Ajuste desde inventario' },
  });
  patchCacheStock(productId, branchId, st, variantId);
  emit(EV.STOCK_CHANGED, { product_id: productId, branch_id: branchId });
  return { product_id: productId, branch_id: branchId, qty: st?.qty ?? qty, reserved_qty: st?.reservedQty || 0 };
}

export async function adjustStock(productId, branchId, delta, reason = '', { variantId } = {}) {
  const vid = variantId || await resolveVariantId(productId);
  if (!vid) throw new Error('Producto sin variante en el servidor');
  const st = await api('/api/stock/adjust', {
    method: 'POST',
    body: { variantId: vid, branchId, delta: Math.trunc(Number(delta) || 0), reason },
  });
  patchCacheStock(productId, branchId, st, vid);
  emit(EV.STOCK_CHANGED, { product_id: productId, branch_id: branchId });
  return { product_id: productId, branch_id: branchId, qty: st?.qty || 0, reserved_qty: st?.reservedQty || 0 };
}

export async function transferStock({ product_id, from_branch, to_branch, qty, variantId }) {
  const vid = variantId || await resolveVariantId(product_id);
  if (!vid) throw new Error('Producto sin variante en el servidor');
  await api('/api/stock/transfer', {
    method: 'POST',
    body: { variantId: vid, fromBranch: from_branch, toBranch: to_branch, qty: Math.trunc(Number(qty) || 0) },
  });
  emit(EV.STOCK_CHANGED, { product_id, branch_id: to_branch });
  return { ok: true };
}

// --- CRUD de variantes (el backend sincroniza a TN solo si el producto está publicado) ---
export async function createVariant({ productId, name, attributes, code, barcode, priceOverride, costOverride }) {
  const v = await api('/api/variants', {
    method: 'POST',
    body: { productId, name, attributes: attributes || {}, code: code || null, barcode: barcode || null,
      priceOverride: num(priceOverride), costOverride: num(costOverride) },
  });
  emit(EV.PRODUCT_UPDATED, { id: productId });
  return v;
}

export async function updateVariant(id, fields) {
  const body = {};
  if (fields.name !== undefined) body.name = fields.name;
  if (fields.attributes !== undefined) body.attributes = fields.attributes;
  if (fields.code !== undefined) body.code = fields.code || null;
  if (fields.barcode !== undefined) body.barcode = fields.barcode || null;
  if (fields.priceOverride !== undefined) body.priceOverride = num(fields.priceOverride);
  if (fields.costOverride !== undefined) body.costOverride = num(fields.costOverride);
  const v = await api(`/api/variants/${encodeURIComponent(id)}`, { method: 'PUT', body });
  return v;
}

export async function removeVariant(id) {
  await api(`/api/variants/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// --- Vinculación con Tienda Nube (módulo manual en Inventario) ---
let _tnCatalog = null; // cache del dump de TN (productos simples para elegir)
export async function getTnCatalog(force = false) {
  if (_tnCatalog && !force) return _tnCatalog;
  const resp = await api('/api/integrations/tiendanube/catalog-dump');
  // 1 fila por variante; para vincular ofrecemos productos (dedup por tnProductId, simples primero).
  const byProd = new Map();
  for (const r of (resp?.rows || [])) {
    if (!byProd.has(r.tnProductId)) {
      byProd.set(r.tnProductId, { tnProductId: r.tnProductId, tnVariantId: r.tnVariantId, name: r.name, barcode: r.barcode || '', sku: r.sku || '', price: r.price || '', isVariant: !!r.isVariantProduct });
    }
  }
  _tnCatalog = [...byProd.values()];
  return _tnCatalog;
}

// Búsqueda puntual en el catálogo de TN por término (nombre). Rápida: trae solo los que
// coinciden (en vez de volcar todo). Para el picker de vinculación en Inventario.
export async function searchTnCatalog(q) {
  const term = (q || '').trim();
  if (term.length < 2) return [];
  const resp = await api('/api/integrations/tiendanube/catalog-search?q=' + encodeURIComponent(term));
  return resp?.rows || [];
}

export async function linkTn(productId, tnProductId, tnVariantId) {
  const r = await api('/api/integrations/tiendanube/link-manual', { method: 'POST', body: { productId, tnProductId, tnVariantId } });
  const p = _cache.byId.get(productId);
  if (p) { p.linked_tn = true; p.tn_product_id = tnProductId; }
  emit(EV.PRODUCT_UPDATED, { id: productId });
  return r;
}

// Vincula un producto CON variantes contra un producto TN con variantes.
// El backend empareja cada variante (por barcode/código o por valor talle/color/modelo)
// y devuelve las que no pudo casar (unmatchedLocal / unmatchedTn) para resolver a mano.
export async function linkTnVariants(productId, tnProductId) {
  const r = await api('/api/integrations/tiendanube/link-variants', { method: 'POST', body: { productId, tnProductId } });
  const p = _cache.byId.get(productId);
  if (p) { p.linked_tn = true; p.tn_product_id = tnProductId; }
  emit(EV.PRODUCT_UPDATED, { id: productId });
  return r;
}

export async function unlinkTn(productId) {
  await api('/api/integrations/tiendanube/unlink', { method: 'POST', body: { productId } });
  const p = _cache.byId.get(productId);
  if (p) { p.linked_tn = false; p.tn_product_id = null; }
  emit(EV.PRODUCT_UPDATED, { id: productId });
}

// Re-enlaza a OTRO producto de TN en un paso y elige la dirección de datos:
// dataSource 'tn' → el sistema toma descripción+precio de TN; 'system' → publica
// nombre+descripción+precio del sistema en TN. Sirve también para un vínculo nuevo.
export async function relinkTn(productId, tnProductId, tnVariantId, dataSource) {
  const r = await api('/api/integrations/tiendanube/relink', {
    method: 'POST',
    body: { productId, tnProductId, tnVariantId, dataSource },
  });
  // Refrescar el producto completo desde el server: con "datos de TN" cambian
  // precio/descripción, y en ambos casos queda linked_tn. Sin esto la grilla mostraba
  // datos viejos (solo actualizábamos el flag de vínculo en memoria).
  try {
    const bp = await api(`/api/products/${encodeURIComponent(productId)}`);
    const front = toFront(bp);
    if (front) {
      _cache.byId.set(front.id, front);
      const idx = _cache.list.findIndex((p) => p.id === front.id);
      if (idx >= 0) _cache.list[idx] = front; else _cache.list.push(front);
    }
  } catch {
    // Fallback al comportamiento previo si el refresco falla.
    const p = _cache.byId.get(productId);
    if (p) { p.linked_tn = true; p.tn_product_id = tnProductId; }
  }
  emit(EV.PRODUCT_UPDATED, { id: productId });
  return r;
}

// Sugerencias para autocompletar tipo y valores de variante, juntando lo del catálogo en cache.
// ---------- Mercado Libre ----------
// Marca local (cache) del vínculo con ML para que la grilla lo refleje sin recargar todo.
function setMlLinked(productId, mlItemId) {
  const p = _cache.byId.get(productId);
  if (p) { p.linked_ml = !!mlItemId; p.ml_item_id = mlItemId || null; p.published_meli = !!mlItemId; }
  emit(EV.PRODUCT_UPDATED, { id: productId });
}

// Publica un producto en ML (crea la publicación real). Idempotente: si ya está vinculado
// devuelve { alreadyLinked:true }. opts: { listingTypeId, condition, categoryId, attributes }.
export async function publishMl(productId, opts = {}) {
  const res = await api('/api/integrations/ml/publish', { method: 'POST', body: { productId, listingTypeId: 'gold_special', ...opts } });
  if (res?.itemId) setMlLinked(productId, res.itemId);
  return res;
}

// Cierra la(s) publicación(es) del producto en ML y borra el vínculo.
export async function unpublishMl(productId) {
  const res = await api('/api/integrations/ml/unpublish', { method: 'POST', body: { productId } });
  setMlLinked(productId, null);
  return res;
}

// Quita el vínculo SIN tocar la publicación (sigue en ML, deja de sincronizar stock).
export async function unlinkMl(productId) {
  const res = await api('/api/integrations/ml/unlink-product', { method: 'POST', body: { productId } });
  setMlLinked(productId, null);
  return res;
}

// Estado en vivo: stock del sistema vs stock real en ML, por variante.
export function mlStatus(productId) {
  return api('/api/integrations/ml/product-status/' + encodeURIComponent(productId));
}

// Trae las publicaciones vigentes de ML y propone con qué producto va cada una.
export function mlSyncPlan() {
  return api('/api/integrations/ml/sync-plan', { method: 'POST', body: {} });
}

// Aplica vínculos confirmados: [{ variantId, mlItemId, mlVariationId, productId }].
export async function mlSyncApply(links) {
  const res = await api('/api/integrations/ml/sync-apply', {
    method: 'POST',
    body: { links: links.map((l) => ({ variantId: l.variantId, mlItemId: l.mlItemId, mlVariationId: l.mlVariationId ?? null, ...(l.push === false ? { push: false } : {}) })) },
  });
  const failed = new Set((res?.errors || []).map((e) => e.variantId));
  for (const l of links) if (l.productId && !failed.has(l.variantId)) setMlLinked(l.productId, l.mlItemId);
  return res;
}

export function variantSuggestions() {
  const types = new Set();
  const values = new Set();
  for (const p of _cache.list) {
    for (const v of p.variants || []) {
      for (const [k, val] of Object.entries(v.attributes || {})) {
        if (k) types.add(k);
        if (val) values.add(String(val));
      }
      if (v.name && v.name !== 'default') values.add(v.name);
    }
  }
  return { types: [...types].sort(), values: [...values].sort() };
}

// Actualiza la cache local tras una operación de stock (para que el próximo
// getStock/listStock refleje el nuevo valor sin refetch).
function patchCacheStock(productId, branchId, st, variantId) {
  const p = _cache.byId.get(productId);
  if (!p) return;
  const reserved = st?.reservedQty || 0;
  // Actualizar la variante específica en cache (si la conocemos).
  if (variantId && Array.isArray(p.variants)) {
    const v = p.variants.find((x) => x.id === variantId);
    // Lo señado se conserva: editar el stock no cambia lo apartado por señas.
    if (v) { v.stocks = v.stocks || {}; v.stocks[branchId] = { qty: st?.qty || 0, reserved, senado: st?.senadoQty ?? v.stocks[branchId]?.senado ?? 0 }; }
  }
  p._stocks = p._stocks || [];
  if (Array.isArray(p.variants) && p.variants.length) {
    // Recalcular el agregado por sucursal (suma de variantes).
    const byBranch = {};
    for (const v of p.variants) {
      for (const [bid, s] of Object.entries(v.stocks || {})) {
        const e = byBranch[bid] || { qty: 0, reserved_qty: 0, senado_qty: 0 };
        e.qty += s.qty || 0; e.reserved_qty += s.reserved || 0; e.senado_qty += s.senado || 0;
        byBranch[bid] = e;
      }
    }
    p._stocks = Object.entries(byBranch).map(([branch_id, e]) => ({ product_id: productId, branch_id, qty: e.qty, reserved_qty: e.reserved_qty, senado_qty: e.senado_qty }));
  } else {
    const e = p._stocks.find((s) => s.branch_id === branchId);
    if (e) { e.qty = st?.qty || 0; e.reserved_qty = reserved; if (st?.senadoQty != null) e.senado_qty = st.senadoQty; }
    else p._stocks.push({ product_id: productId, branch_id: branchId, qty: st?.qty || 0, reserved_qty: reserved, senado_qty: st?.senadoQty || 0 });
  }
}
