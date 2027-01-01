// Inventario — módulo completo.
// Tabs: Productos | Categorías | Marcas | Proveedores | Subcategorías | Transferencias.
// Productos: grilla con filtros, mostrar/ocultar columnas, edición inline (doble-click), bulk actions.

import * as P from '../repos/products.js';
import { api } from '../core/api.js';
import { Categories, Brands, Suppliers, Subcategories } from '../repos/catalog.js';
import { getAll, newId, put, del, tx, stockId, get } from '../core/db.js';
import { money, fmtDateTime } from '../core/format.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toast } from '../core/notifications.js';
import { activeBranchId, currentSession, isAdmin } from '../core/auth.js';
import * as Audit from '../core/audit.js';
import { exportSimple, exportToXLSX } from '../core/xlsx.js';
import { printHTML } from '../core/pdf.js';
import { multiFilterHtml, mountMultiFilter, closeMultiFilters } from '../components/multifilter.js';
import { openMlPublishModal, openMlProductModal, openMlSyncModal, bulkUnpublishMl, mlUrl } from './inventory-ml.js';

// Escapa caracteres reservados para incrustar contenido en value="..." de un input.
function escapeAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Orden alfabético (español, insensible a mayúsculas/acentos) por .name
function byName(a, b) {
  return String(a?.name ?? '').localeCompare(String(b?.name ?? ''), 'es', { sensitivity: 'base' });
}

// Combobox filtrable: input con desplegable que se puede escribir (autocompleta),
// clickear (despliega todo, en orden alfabético) y crear una opción nueva desde ahí.
// wrap = contenedor .combo-wrap (input + .combo-menu). onPick(id|'') al elegir/limpiar,
// onCreate(name) -> Promise<{id,name}> para dar de alta un registro nuevo del catálogo.
function mountCombo(wrap, { options, selectedId = '', allLabel = 'Todos', onPick, onCreate }) {
  const input = wrap.querySelector('input');
  const menu = wrap.querySelector('.combo-menu');
  if (!input || !menu) return;
  const sorted = [...(options || [])].sort(byName);
  const selected = sorted.find((o) => o.id === selectedId) || null;
  input.value = selected ? selected.name : '';

  const draw = (q = '') => {
    const needle = q.trim().toLowerCase();
    const matches = needle ? sorted.filter((o) => (o.name || '').toLowerCase().includes(needle)) : sorted;
    const exact = sorted.some((o) => (o.name || '').toLowerCase() === needle);
    const item = (id, label, extra = '') =>
      `<div class="combo-item px-3 py-2 cursor-pointer hover:bg-[#fff1e6] ${extra}" data-id="${escapeAttr(id)}">${label}</div>`;
    let html = `<div class="combo-item px-3 py-2 cursor-pointer hover:bg-[#fff1e6] italic text-[#7d6c5c]" data-id="">${allLabel}</div>`;
    html += matches.map((o) => item(o.id, escapeAttr(o.name))).join('');
    if (needle && !exact && onCreate) {
      html += `<div class="combo-item combo-create px-3 py-2 cursor-pointer hover:bg-[#fff1e6] text-[#d82f1e] font-bold" data-create="1">➕ Crear «${escapeAttr(q.trim())}»</div>`;
    }
    if (!matches.length && !needle) html += `<div class="px-3 py-2 text-[#7d6c5c] italic">Sin opciones</div>`;
    menu.innerHTML = html;
  };
  const openMenu = (q = '') => { draw(q); menu.classList.remove('hidden'); };
  const closeMenu = () => menu.classList.add('hidden');

  input.addEventListener('focus', () => { openMenu(''); setTimeout(() => input.select(), 0); });
  input.addEventListener('input', () => openMenu(input.value));
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenu(); input.blur(); } });
  input.addEventListener('blur', () => setTimeout(() => { if (!wrap.matches(':hover')) closeMenu(); }, 150));
  menu.addEventListener('mousedown', async (e) => {
    const it = e.target.closest('.combo-item');
    if (!it) return;
    e.preventDefault();
    if (it.dataset.create && onCreate) {
      const name = input.value.trim();
      if (!name) return;
      try { const created = await onCreate(name); input.value = created?.name || name; closeMenu(); onPick(created?.id || ''); }
      catch { /* el repo ya avisa con toast */ }
      return;
    }
    const pid = it.dataset.id || '';
    // Reflejar la elección en el input visible (para usarlo sin re-render, p. ej. en formularios).
    input.value = pid ? (sorted.find((o) => o.id === pid)?.name || '') : '';
    closeMenu();
    onPick(pid);
  });
}

// ---- Fotos (miniaturas) de la grilla ----
// Se piden al servidor solo para los productos de la página visible y se guardan en memoria.
// Las de Tienda Nube se piden en tamaño chico (su CDN acepta el sufijo -240-0); si falla, la original.
const _thumbs = new Map(); // productId -> url | null
const smallImg = (u) => String(u || '').replace(/-(\d+)-(\d+)\.(webp|jpe?g|png)(\?.*)?$/i, '-240-0.$3');
function paintThumbs(container) {
  container.querySelectorAll('img[data-thumb]').forEach((img) => {
    const url = _thumbs.get(img.dataset.thumb);
    if (!url || img.dataset.painted) return;
    img.dataset.painted = '1';
    // Oculta con opacidad (no display:none): una imagen lazy oculta con display:none nunca se baja.
    img.onerror = () => { if (img.src !== url) img.src = url; else { img.classList.add('opacity-0'); img.nextElementSibling?.classList.remove('hidden'); } };
    img.onload = () => { img.classList.remove('opacity-0'); img.nextElementSibling?.classList.add('hidden'); };
    img.src = smallImg(url);
  });
}
async function loadThumbs(container, ids) {
  paintThumbs(container);
  const need = ids.filter((id) => !_thumbs.has(id));
  if (!need.length) return;
  try {
    const res = await api('/api/products/thumbs', { method: 'POST', body: { ids: need } });
    // Las que todavía no tienen foto buscada vuelven null: se reintenta en la próxima página.
    for (const id of need) if (res && res[id]) _thumbs.set(id, res[id]);
    paintThumbs(container);
  } catch { /* sin fotos: la grilla funciona igual */ }
}
function openThumbModal(productId, name) {
  const url = _thumbs.get(productId);
  if (!url) { toast('Este producto no tiene foto cargada', 'info'); return; }
  openModal({ title: name || 'Foto', size: 'md',
    bodyHTML: `<div class="flex justify-center"><img src="${escapeAttr(url)}" alt="" class="max-h-[70vh] max-w-full rounded-xl object-contain" /></div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="close">Cerrar</button>`,
    onOpen: (el, close) => el.querySelector('[data-act="close"]').addEventListener('click', () => close(null)) });
}

// Claves de variante para filtrar: "Talle: S", "Color: Rojo"… (o el nombre si no tiene atributos).
function variantKeys(v) {
  const attrs = Object.entries(v.attributes || {}).filter(([, val]) => String(val ?? '').trim());
  if (attrs.length) return attrs.map(([k, val]) => `${k}: ${String(val).trim()}`);
  const n = String(v.name || '').trim();
  return n && n !== 'default' && !v.is_default ? [n] : [];
}

// Parseo de número tolerante al formato argentino (1.234,56) y al plano (1234.56).
// Devuelve null si no es un número válido (para NO guardar 0 por error de formato).
function parseNumAR(s) {
  s = String(s ?? '').trim();
  if (!s) return null;
  if (s.includes(',')) {
    // Formato AR: el punto es separador de miles y la coma, decimal.
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (s.includes('.')) {
    // Sin coma: un punto seguido de 3 dígitos (o varios puntos) son miles (1.500 → 1500);
    // si son 1-2 dígitos, es decimal (1500.50 → 1500.50).
    const parts = s.split('.');
    if (parts.length > 2 || parts[parts.length - 1].length === 3) s = s.replace(/\./g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Redondeo de precio a la decena ($10). El usuario puede editarlo manualmente.
function roundPrice(x) { return Math.round((Number(x) || 0) / 10) * 10; }
// Margen (% de utilidad) real, derivado de costo y precio.
function marginOf(p) { return (p && p.cost > 0) ? ((p.price / p.cost - 1) * 100) : 0; }

// Debounce del re-render al tipear en filtros: evita reconstruir la tabla (100
// filas + detalles de variantes) en cada tecla y restaura el foco/cursor del
// input tras el render (antes se sentía "cortado" al escribir/borrar).
let _filterRenderTimer = null;
function scheduleFilterRender(container, focusId) {
  clearTimeout(_filterRenderTimer);
  _filterRenderTimer = setTimeout(() => {
    renderProducts(container);
    if (focusId) {
      const el = container.querySelector('#' + focusId);
      if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* noop */ } }
    }
  }, 250);
}

// Recalcula el stock agregado por sucursal (p._stocks) a partir de las variantes.
function recomputeProductStocks(p) {
  const byBranch = {};
  for (const v of (p.variants || [])) {
    for (const [bid, s] of Object.entries(v.stocks || {})) {
      const e = byBranch[bid] || { qty: 0, reserved_qty: 0, senado_qty: 0 };
      e.qty += s.qty || 0; e.reserved_qty += s.reserved || 0; e.senado_qty += s.senado || 0;
      byBranch[bid] = e;
    }
  }
  p._stocks = Object.entries(byBranch).map(([branch_id, e]) => ({ product_id: p.id, branch_id, qty: e.qty, reserved_qty: e.reserved_qty, senado_qty: e.senado_qty }));
}

// Fila expandible con el detalle de variantes (valor, código, precio y stock
// editable por sucursal). El stock se guarda al salir de la celda y sincroniza a TN.
function variantDetailRow(p, nCols) {
  const rows = (p.variants || []).map(v => {
    const val = Object.values(v.attributes || {})[0] || (v.name && v.name !== 'default' ? v.name : '—');
    const qL = v.stocks?.br_lomas?.qty ?? 0;
    const qB = v.stocks?.br_banfield?.qty ?? 0;
    const resv = (v.stocks?.br_lomas?.reserved ?? 0) + (v.stocks?.br_banfield?.reserved ?? 0);
    const snL = v.stocks?.br_lomas?.senado ?? 0, snB = v.stocks?.br_banfield?.senado ?? 0;
    const senTxt = [snL > 0 && `${snL} Lomas`, snB > 0 && `${snB} Banfield`].filter(Boolean).join(' · ');
    const stkInput = (branch, val) => isAdmin()
      ? `<input type="number" min="0" step="1" value="${val}" data-vstock="${v.id}" data-vbranch="${branch}" data-pid="${p.id}" class="w-16 text-center border border-[#e3ceba] rounded-md py-0.5 focus:border-[#d82f1e] focus:ring-1 focus:ring-[#d82f1e]" />`
      : `<span class="font-bold">${val}</span>`;
    return `<tr>
      <td class="py-1 pr-4 font-bold text-[#241a0d]">${escapeAttr(val)}</td>
      <td class="py-1 pr-4 font-mono text-xs text-[#7d6c5c]">${escapeAttr(v.code || '')}</td>
      <td class="py-1 pr-4 text-right">${money(v.price_override ?? p.price)}</td>
      <td class="py-1 pr-2 text-center">${stkInput('br_lomas', qL)}</td>
      <td class="py-1 pr-2 text-center">${stkInput('br_banfield', qB)}</td>
      <td class="py-1 pr-4 text-center font-black">${qL + qB}</td>
      <td class="py-1 pr-4 text-center text-xs text-[#7d6c5c]">${resv > 0 ? resv : ''}</td>
      <td class="py-1 text-center">${senTxt ? `<span class="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-xs font-black whitespace-nowrap" title="Unidades apartadas por señas">${senTxt}</span>` : ''}</td>
    </tr>`;
  }).join('');
  return `<tr data-vdetail="${p.id}" class="${state.expandedVariants.has(p.id) ? '' : 'hidden'}">
    <td colspan="${nCols + 2}" class="bg-[#fffdfb] px-6 py-3 border-b border-[#fff1e6]">
      <div class="text-[11px] font-black uppercase tracking-wider text-[#7d6c5c] mb-2">Variantes${p.variant_type ? ' · ' + escapeAttr(p.variant_type) : ''}</div>
      <table class="w-auto text-sm">
        <thead><tr class="text-[10px] uppercase text-[#7d6c5c] border-b border-[#fff1e6]">
          <th class="text-left pr-4 pb-1">Valor</th><th class="text-left pr-4 pb-1">Código</th><th class="text-right pr-4 pb-1">Precio</th>
          <th class="pr-2 pb-1">Stock Lomas</th><th class="pr-2 pb-1">Stock Banfield</th><th class="pr-4 pb-1">Total</th><th class="pr-4 pb-1">Reserv.</th><th class="pb-1">Señado</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="text-[10px] text-[#7d6c5c] mt-2">Editá el stock y salí de la celda para guardar · sincroniza a Tienda Nube.</div>
    </td>
  </tr>`;
}

// Pregunta al usuario cómo borrar un producto. Si está publicado en TN ofrece
// 3 opciones: cancelar / solo POS / POS + TN. Si no está en TN, confirm simple.
// Devuelve 'cancel' | 'local' | 'both'.
async function chooseDeleteScope(product) {
  if (!product.published_tn) {
    const ok = await confirmModal({
      title: 'Eliminar producto',
      message: `¿Eliminar "${product.name}"?`,
      danger: true,
      confirmLabel: 'Eliminar',
    });
    return ok ? 'local' : 'cancel';
  }
  // Modal de 3 opciones para productos publicados en TN.
  const safeName = String(product.name || '').replace(/</g, '&lt;');
  return openModal({
    title: 'Eliminar producto',
    bodyHTML: `
      <p class="text-[#241a0d] mb-2">¿Cómo querés eliminar <b>"${safeName}"</b>?</p>
      <p class="text-sm text-[#7d6c5c]">Está publicado en Tienda Nube. Podés borrarlo solo del POS (queda activo en tu tienda online) o también de Tienda Nube.</p>
    `,
    footerHTML: `
      <button class="ing-btn-secondary" data-act="cancel">Cancelar</button>
      <button class="ing-btn-secondary" data-act="local">Solo del POS</button>
      <button class="ing-btn-primary !bg-red-600 hover:!bg-red-700" data-act="both">Borrar también de Tienda Nube</button>
    `,
    size: 'md',
    onOpen: (el, close) => {
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close('cancel'));
      el.querySelector('[data-act="local"]').addEventListener('click', () => close('local'));
      el.querySelector('[data-act="both"]').addEventListener('click', () => close('both'));
    },
  }).then((v) => v || 'cancel');
}

const state = {
  tab: 'products',
  selected: new Set(),
  page: 0,
  filters: { search: '', categories: [], brands: [], suppliers: [], channels: [], variants: [], stockBranches: [], stocks: [], senados: [], stockMin: null, stockMax: null },
  // Orden de la lista: 'newest' (más nuevos primero, por defecto) o 'name' (A → Z). Lo cambia
  // el botón "A-Z" y se recuerda entre sesiones.
  sort: (() => { try { return localStorage.getItem('inv_sort') === 'name' ? 'name' : 'newest'; } catch { return 'newest'; } })(),
  expandedVariants: new Set(), // productos con el detalle de variantes desplegado
  visibleCols: new Set(['photo', 'code', 'name', 'category', 'brand', 'supplier', 'cost', 'price', 'margin', 'stock_lomas', 'stock_banfield', 'total', 'senado_lomas', 'senado_banfield', 'meli', 'tn']),
  // Caché de datos: se carga una sola vez y los filtros operan sobre él
  cache: null, // { products, stocks, categories, brands, suppliers, branches, subcats }
};
const PAGE_SIZE = 100;

// Nombre tal como se ordena alfabéticamente: sin los símbolos del principio ("¡Odio todo!" va
// en la O) ni los restos de Excel ("_x000D_" + salto de línea) que quedaron en algún nombre.
function alphaKey(name) {
  return String(name ?? '').replace(/_x000D_/gi, '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
}


export async function mount(el) {
  // Enlace directo a un producto: "#/inventory?buscar=<código o nombre>" abre la lista de
  // productos con esa búsqueda puesta (lo usa Ventas Mercado Libre). El parámetro se saca
  // de la dirección para que, al volver a entrar, no pise lo que la persona busque después.
  try {
    const query = location.hash.split('?')[1] || '';
    const term = (new URLSearchParams(query).get('buscar') || '').trim();
    if (term) {
      state.tab = 'products';
      state.page = 0;
      state.selected.clear();
      state.filters = { search: term, categories: [], brands: [], suppliers: [], channels: [], variants: [], stockBranches: [], stocks: [], senados: [], stockMin: null, stockMax: null };
      history.replaceState(null, '', location.pathname + location.search + '#/inventory');
    }
  } catch { /* dirección rara: se abre el inventario normal */ }
  render(el);
}

function render(el) {
  const tab = state.tab;
  el.innerHTML = `
    <div class="mb-6 flex justify-between items-center">
      <div>
        <h1 class="text-3xl font-black text-[#241a0d]">Inventario</h1>
        <p class="text-sm text-[#7d6c5c] mt-1">Productos, categorías, marcas, proveedores y transferencias</p>
      </div>
    </div>

    <div class="flex gap-2 mb-6 border-b border-[#fff1e6]">
      ${tabBtn('products',      'Productos',       'inventory_2')}
      ${tabBtn('categories',    'Categorías',      'category')}
      ${tabBtn('brands',        'Marcas',          'sell')}
      ${tabBtn('suppliers',     'Proveedores',     'local_shipping')}
      ${tabBtn('subcategories', 'Subcategorías',   'label')}
      <a href="#/transferencias" class="flex items-center gap-2 px-4 py-3 font-bold text-sm border-b-2 border-transparent text-[#7d6c5c] hover:text-[#d82f1e]"><span class="material-symbols-outlined text-base">swap_horiz</span>Transferencias<span class="material-symbols-outlined text-sm">north_east</span></a>
    </div>

    <div id="inv-content"></div>
  `;
  el.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => { state.tab = b.dataset.tab; state.selected.clear(); render(el); }));
  const content = el.querySelector('#inv-content');
  const renderer = {
    products: () => renderProducts(content),
    categories: () => renderCatalog(content, 'Categorías', Categories, 'categoria'),
    brands: () => renderCatalog(content, 'Marcas', Brands, 'marca'),
    suppliers: () => renderCatalog(content, 'Proveedores', Suppliers, 'proveedor'),
    subcategories: () => renderCatalog(content, 'Subcategorías', Subcategories, 'subcategoria', true),
  };
  (renderer[tab] || renderer.products)();
}

function tabBtn(id, label, icon) {
  const active = state.tab === id;
  return `<button data-tab="${id}" class="flex items-center gap-2 px-4 py-3 font-bold text-sm border-b-2 transition-all ${active ? 'border-[#d82f1e] text-[#d82f1e]' : 'border-transparent text-[#7d6c5c] hover:text-[#d82f1e]'}">
    <span class="material-symbols-outlined text-base">${icon}</span>${label}
  </button>`;
}

// ==================== PRODUCTOS ====================

// Carga (o recarga) todos los datos del inventario desde la API y los guarda en state.cache.
// Solo se llama al montar el módulo o al presionar "Actualizar".
async function loadProductsData(container) {
  container.innerHTML = `
    <div class="ing-card p-8 text-center">
      <span class="material-symbols-outlined text-4xl text-[#d82f1e] animate-spin">autorenew</span>
      <p class="mt-3 font-bold text-[#241a0d]">Cargando inventario...</p>
    </div>`;
  try {
    const products = await P.list();
    const [categories, brands, suppliers, branches, subcats] = await Promise.all([
      Categories.list().catch(() => []),
      Brands.list().catch(() => []),
      Suppliers.list().catch(() => []),
      getAll('branches').catch(() => []),
      Subcategories.list().catch(() => []),
    ]);
    // P.list() ya devuelve la lista procesada por toFront(), donde p._stocks es la lista plana.
    const stocks = (products || []).flatMap(p => p._stocks || []);
    state.cache = {
      products: products || [],
      stocks,
      categories: categories || [],
      brands: brands || [],
      suppliers: suppliers || [],
      branches: branches || [],
      subcats: subcats || [],
    };
    return true;
  } catch (e) {
    console.error('Error cargando datos de inventario:', e);
    const isOffline = e?.status === 0;
    container.innerHTML = `
      <div class="ing-card p-6 text-center">
        <span class="material-symbols-outlined text-4xl ${isOffline ? 'text-amber-500' : 'text-red-500'}">
          ${isOffline ? 'cloud_off' : 'error'}
        </span>
        <p class="mt-2 font-bold text-[#241a0d]">${isOffline ? 'Sin conexión' : 'Error al cargar inventario'}</p>
        <p class="text-sm text-[#7d6c5c] mb-4">${isOffline ? 'El inventario necesita internet para operar.' : (e.message || 'Ocurrió un error inesperado.')}</p>
        <button id="btn-retry-load" class="ing-btn-primary text-sm inline-flex items-center gap-1">
          <span class="material-symbols-outlined text-base">refresh</span> Reintentar
        </button>
      </div>`;
    container.querySelector('#btn-retry-load')?.addEventListener('click', () => renderProducts(container, true));
    return false;
  }
}

async function renderProducts(container, forceReload = false) {
  // Si no hay caché o se pide recarga, cargar desde la API
  if (!state.cache || forceReload) {
    const ok = await loadProductsData(container);
    if (!ok) return;
  }

  const { products, stocks, categories, brands, suppliers, branches } = state.cache;
  const canEdit = isAdmin(); // el encargado ve el inventario pero NO lo modifica

  // Maps y helpers derivados del caché (O(n) lookup → O(1) map)
  const catMap = Object.fromEntries((categories || []).map(c => [c.id, c.name]));
  const brMap  = Object.fromEntries((brands || []).map(b => [b.id, b.name]));
  const spMap  = Object.fromEntries((suppliers || []).map(s => [s.id, s.name]));
  // Índice O(1) de stock por producto+sucursal (antes era un .find lineal sobre
  // ~30k stocks llamado por cada producto×sucursal → O(n²) que congelaba el render
  // con muchos productos).
  const _stockMap = new Map();
  for (const s of (stocks || [])) _stockMap.set(`${s.product_id}|${s.branch_id}`, s);
  const stockOf = (pid, bid) => _stockMap.get(`${pid}|${bid}`) || { qty: 0, reserved_qty: 0 };
  // Stock de las sucursales elegidas en el filtro "Stock en" (ninguna marcada = Lomas + Banfield).
  const stockBranchIds = state.filters.stockBranches?.length ? state.filters.stockBranches : ['br_lomas', 'br_banfield'];
  const stockIn = (pid) => stockBranchIds.reduce((n, b) => n + (stockOf(pid, b).qty || 0), 0);
  const senadoIn = (pid, bid) => Number(stockOf(pid, bid).senado_qty) || 0;
  const lomas = (branches || []).find(b => b.id === 'br_lomas');
  const banf  = (branches || []).find(b => b.id === 'br_banfield');

  const f = state.filters;
  let list = products.filter(p => {
    if (f.search) {
      const q = f.search.toLowerCase();
      if (!(p.name?.toLowerCase().includes(q) || p.code?.toLowerCase().includes(q))) return false;
    }
    // Listas de selección múltiple: '__none' = sin categoría/marca/proveedor cargado.
    if (f.categories.length && !f.categories.includes(p.category_id || '__none')) return false;
    if (f.brands.length && !f.brands.includes(p.brand_id || '__none')) return false;
    if (f.suppliers.length && !f.suppliers.includes(p.supplier_id || '__none')) return false;
    // Dónde está publicado (casillas, se puede marcar más de una; se muestra lo que cumpla
    // alguna): "Mercado Libre" = está en ML (esté o no en TN); "Tienda Nube" = está en TN (esté
    // o no en ML); "En ambos" = en los dos; "Sin publicar" = en ninguno. Sin marcar = todos.
    if (f.channels && f.channels.length) {
      const ml = !!p.linked_ml, tn = !!p.linked_tn;
      const hit = { ml, tn, both: ml && tn, none: !ml && !tn };
      if (!f.channels.some((c) => hit[c])) return false;
    }
    if (f.variants.length) {
      const want = new Set(f.variants);
      if (!(p.variants || []).some(v => variantKeys(v).some(k => want.has(k)))) return false;
    }
    // Señado: productos con unidades apartadas por señas en alguna de las sucursales marcadas.
    if (f.senados.length && !f.senados.some((b) => senadoIn(p.id, b) > 0)) return false;
    if (f.stocks.length || f.stockMin != null || f.stockMax != null) {
      const total = stockIn(p.id); // de las sucursales elegidas en "Stock en" (ninguna = las dos)
      if (f.stocks.length && !f.stocks.includes(total > 0 ? 'with' : 'zero')) return false; // con / sin stock
      if (f.stockMin != null && total < f.stockMin) return false; // stock por cantidad: total >= mínimo
      if (f.stockMax != null && total > f.stockMax) return false; // stock por cantidad: total <= máximo
    }
    return true;
  });

  // Orden. Por defecto los más nuevos primero (created_at desc). Fallback estable por nombre.
  // El orden se aplica SIEMPRE sobre lo que dejaron los filtros, así que se combinan.
  const coll = new Intl.Collator('es', { sensitivity: 'base', numeric: true });
  // Primero los que empiezan con letra (A, B, C…); los que empiezan con número van al final.
  const cmpName = (a, b) => {
    const x = alphaKey(a.name), y = alphaKey(b.name);
    const gx = /^\p{L}/u.test(x) ? 0 : 1, gy = /^\p{L}/u.test(y) ? 0 : 1;
    return gx - gy || coll.compare(x, y);
  };
  const cmpDate = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''));
  if (state.sort === 'name') list.sort(cmpName);                    // A → Z
  else list.sort((a, b) => cmpDate(a, b) || cmpName(a, b));         // más nuevos primero

  // Paginado: dibujar 15k filas de una vez es muy lento. Mostramos de a PAGE_SIZE
  // y el buscador/filtros operan sobre TODA la lista.
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (!Number.isInteger(state.page) || state.page < 0 || state.page >= totalPages) state.page = 0;
  const pageStart = state.page * PAGE_SIZE;
  const pageRows = list.slice(pageStart, pageStart + PAGE_SIZE);

  const cols = [
    // Foto: miniatura que se carga aparte (solo las de la página visible), ver loadThumbs.
    { id: 'photo', label: 'Foto', align: 'center', render: p => `<button type="button" data-thumbbtn="${p.id}" class="inv-thumb-btn relative inline-flex w-12 h-12 rounded-lg bg-[#fff1e6] dark:bg-[#2a2018] overflow-hidden items-center justify-center align-middle" title="Ver foto"><img data-thumb="${p.id}" alt="" class="absolute inset-0 w-full h-full object-cover opacity-0 transition-opacity" loading="lazy" /><span class="material-symbols-outlined text-base text-[#c9b6a3]">image</span></button>` },
    { id: 'code', label: 'Código', render: p => `<span class="font-mono text-xs text-[#7d6c5c]">${p.code}</span>` },
    { id: 'name', label: 'Nombre', render: p => `<span class="font-bold">${p.name}</span>${p.has_variants ? `<span class="ml-2 px-1.5 py-0.5 rounded-full bg-[#fff1e6] text-[#d82f1e] text-[10px] font-black align-middle">${(p.variants||[]).length} ${p.variant_type || 'var'}</span>` : ''}`, editable: 'text' },
    { id: 'category', label: 'Categoría', render: p => catMap[p.category_id] || '-' },
    { id: 'brand', label: 'Marca', render: p => brMap[p.brand_id] || '-' },
    { id: 'supplier', label: 'Proveedor', render: p => spMap[p.supplier_id] || '-' },
    { id: 'cost', label: 'Costo', render: p => money(p.cost), align: 'right', editable: 'number', field: 'cost' },
    { id: 'margin', label: '% Margen', render: p => (p.cost > 0 ? `${marginOf(p).toFixed(1)}%` : '—'), align: 'right', editable: 'number', field: 'margin_pct' },
    { id: 'price', label: 'Precio', render: p => `<span class="font-bold">${money(p.price)}</span>`, align: 'right', editable: 'number', field: 'price' },
    { id: 'stock_lomas', label: `Stock ${lomas?.name || 'Lomas'}`, render: p => stockCell(stockOf(p.id, 'br_lomas')), align: 'center' },
    { id: 'stock_banfield', label: `Stock ${banf?.name || 'Banfield'}`, render: p => stockCell(stockOf(p.id, 'br_banfield')), align: 'center' },
    { id: 'total', label: 'Total', render: p => (stockOf(p.id,'br_lomas').qty + stockOf(p.id,'br_banfield').qty), align: 'center' },
    // Señado = unidades apartadas por señas en esa sucursal (no se pueden vender ni se publican online).
    { id: 'senado_lomas', label: `Señado ${lomas?.name || 'Lomas'}`, render: p => senadoCell(stockOf(p.id, 'br_lomas')), align: 'center' },
    { id: 'senado_banfield', label: `Señado ${banf?.name || 'Banfield'}`, render: p => senadoCell(stockOf(p.id, 'br_banfield')), align: 'center' },
    { id: 'meli', label: 'Mercado Libre', align: 'center', render: p => p.linked_ml
      ? `<a href="${mlUrl(p.ml_item_id)}" target="_blank" rel="noopener" title="Ver la publicación en Mercado Libre" class="px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-800 text-[11px] font-bold whitespace-nowrap hover:underline">Vinculado</a>`
      : '<span class="px-2 py-0.5 rounded-full bg-[#fff1e6] text-[#7d6c5c] text-[11px] font-bold whitespace-nowrap">No vinculado</span>' },
    { id: 'tn', label: 'Tienda Nube', align: 'center', render: p => p.linked_tn
      ? '<span class="px-2 py-0.5 rounded-full bg-green-100 text-green-700 text-[11px] font-bold whitespace-nowrap">Vinculado</span>'
      : '<span class="px-2 py-0.5 rounded-full bg-[#fff1e6] text-[#7d6c5c] text-[11px] font-bold whitespace-nowrap">No vinculado</span>' },
  ];
  const visibleCols = cols.filter(c => state.visibleCols.has(c.id));

  // U-6: KPIs cross-sucursal sobre la lista filtrada.
  const sumLomas = list.reduce((s, p) => s + (stockOf(p.id, 'br_lomas').qty || 0), 0);
  const sumBanf  = list.reduce((s, p) => s + (stockOf(p.id, 'br_banfield').qty || 0), 0);

  // Totales de lo filtrado: unidades en stock de las sucursales elegidas en "Stock en".
  const unitsShown = list.reduce((n, p) => n + Math.max(0, stockIn(p.id)), 0);
  const stockLabel = state.filters.stockBranches?.length === 1
    ? ((branches || []).find(b => b.id === state.filters.stockBranches[0])?.name || 'la sucursal')
    : 'Lomas + Banfield';
  // Barra de paginación reutilizable (se muestra arriba y abajo de la tabla).
  const pagBar = (pos) => `
    <div class="flex items-center justify-between mt-3 flex-wrap gap-2">
      <p class="text-xs text-[#7d6c5c]"><b class="text-[#241a0d] dark:text-[#fff1e6]">${list.length.toLocaleString('es-AR')} producto(s)</b> · <b class="text-[#241a0d] dark:text-[#fff1e6]">${unitsShown.toLocaleString('es-AR')} unidades</b> en ${stockLabel}${list.length > PAGE_SIZE ? ` · mostrando ${pageStart+1}-${Math.min(pageStart+PAGE_SIZE, list.length)}` : ''}${pos==='bottom' ? ' · doble-click para editar (Nombre, Costo, %Margen, Precio)' : ''}</p>
      ${totalPages > 1 ? `
      <div class="flex items-center gap-2">
        <button class="pg-first ing-btn-secondary text-xs !py-1.5 !px-3" ${state.page===0?'disabled':''} title="Primera">«</button>
        <button class="pg-prev ing-btn-secondary text-xs !py-1.5 !px-3" ${state.page===0?'disabled':''}>‹ Anterior</button>
        <span class="text-xs font-bold text-[#7d6c5c]">Página
          <input class="pg-input ing-input !w-14 !py-1 text-center inline-block" type="number" min="1" max="${totalPages}" value="${state.page+1}" /> de ${totalPages}</span>
        <button class="pg-next ing-btn-secondary text-xs !py-1.5 !px-3" ${state.page>=totalPages-1?'disabled':''}>Siguiente ›</button>
        <button class="pg-last ing-btn-secondary text-xs !py-1.5 !px-3" ${state.page>=totalPages-1?'disabled':''} title="Última">»</button>
      </div>` : ''}
    </div>`;

  container.innerHTML = `
    <!-- U-6: banner de consolidado cross-sucursal -->
    <div class="grid grid-cols-3 gap-3 mb-4">
      <div class="ing-card p-4"><div class="text-[10px] font-black uppercase text-[#7d6c5c]">Productos visibles</div><div class="text-2xl font-black text-[#241a0d]">${list.length}</div></div>
      <div class="ing-card p-4"><div class="text-[10px] font-black uppercase text-[#7d6c5c]">Stock ${lomas?.name || 'Lomas'}</div><div class="text-2xl font-black text-[#d82f1e]">${sumLomas}</div></div>
      <div class="ing-card p-4"><div class="text-[10px] font-black uppercase text-[#7d6c5c]">Stock ${banf?.name || 'Banfield'}</div><div class="text-2xl font-black text-[#d82f1e]">${sumBanf}</div></div>
    </div>

    <!-- Toolbar -->
    <div class="ing-card mb-4">
      <!-- Fila principal: búsqueda + Filtrar + orden + acciones -->
      <div class="flex flex-wrap gap-3 items-center">
        <div class="relative flex-1 min-w-[240px]">
          <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-[#d82f1e]">search</span>
          <input id="f-search" class="ing-input pl-10 w-full" placeholder="Buscar por nombre o código..." value="${escapeAttr(f.search)}" />
        </div>
        <button id="btn-filters" class="ing-btn-secondary text-sm" title="Mostrar/ocultar filtros">
          <span class="material-symbols-outlined align-middle text-base">tune</span> Filtrar
        </button>
        <button id="btn-az" type="button" aria-pressed="${state.sort === 'name'}" class="text-sm font-bold px-4 py-2 rounded-full border transition-all ${state.sort === 'name' ? 'bg-[#d82f1e] text-white border-[#d82f1e]' : 'bg-white text-[#241a0d] border-[#e3ceba] hover:border-[#d82f1e]'}" title="${state.sort === 'name' ? 'Ordenado alfabéticamente. Tocá para volver a los más nuevos primero.' : 'Ordenar los productos alfabéticamente (A, B, C…)'}">
          <span class="material-symbols-outlined align-middle text-base">sort_by_alpha</span> A-Z
        </button>
        <div class="flex-1"></div>
        <button id="btn-cols" class="ing-btn-secondary text-sm">
          <span class="material-symbols-outlined align-middle text-base">view_column</span> Columnas
        </button>
        <button id="btn-export" class="ing-btn-secondary text-sm">
          <span class="material-symbols-outlined align-middle text-base">download</span> XLSX
        </button>
        ${canEdit ? `<button id="btn-bulkcost" class="ing-btn-secondary text-sm" title="Actualizar costos masivamente desde un Excel">
          <span class="material-symbols-outlined align-middle text-base">upload_file</span> Costos Excel
        </button>` : ''}
        ${canEdit ? `<button id="btn-mlsync" class="ing-btn-secondary text-sm" title="Vincular lo que ya tenés publicado en Mercado Libre con el inventario">
          <span class="material-symbols-outlined align-middle text-base">storefront</span> Sincronizar ML
        </button>` : ''}
        <button id="btn-refresh" class="ing-btn-secondary text-sm" title="Actualizar datos desde el servidor">
          <span class="material-symbols-outlined align-middle text-base">sync</span>
        </button>
        ${canEdit ? `<button id="btn-new" class="ing-btn-primary text-sm">
          <span class="material-symbols-outlined align-middle text-base">add</span> Nuevo
        </button>` : ''}
      </div>

      <!-- Panel de filtros: se abre con "Filtrar". Queda abierto si hay filtros activos. -->
      <div id="filter-panel" class="${(f.categories.length||f.brands.length||f.suppliers.length||f.variants.length||f.stockBranches.length||f.stocks.length||f.senados.length||f.stockMin!=null||f.stockMax!=null||f.channels.length)?'':'hidden'} mt-3 pt-3 border-t border-[#fff1e6] flex flex-wrap gap-3 items-center">
        ${multiFilterHtml('categories', 'Categoría', f.categories.length)}
        ${multiFilterHtml('brands', 'Marca', f.brands.length)}
        ${multiFilterHtml('suppliers', 'Proveedor', f.suppliers.length)}
        ${multiFilterHtml('variants', 'Variante', f.variants.length)}
        ${multiFilterHtml('stockBranches', 'Stock en', f.stockBranches.length)}
        ${multiFilterHtml('stocks', 'Stock', f.stocks.length)}
        ${multiFilterHtml('senados', 'Señado', f.senados.length)}
        <input id="f-stock-min" type="number" min="0" inputmode="numeric" class="ing-filter w-28" placeholder="Stock ≥" title="Mostrar productos con stock mayor o igual a esta cantidad (de las sucursales elegidas en «Stock en»)" value="${f.stockMin != null ? f.stockMin : ''}" />
        <input id="f-stock-max" type="number" min="0" inputmode="numeric" class="ing-filter w-28" placeholder="Stock ≤" title="Mostrar productos con stock menor o igual a esta cantidad (de las sucursales elegidas en «Stock en»)" value="${f.stockMax != null ? f.stockMax : ''}" />
        ${multiFilterHtml('channels', 'Publicado en', f.channels.length)}
        <button id="f-clear" class="text-xs text-[#d82f1e] font-bold hover:underline">Limpiar</button>
      </div>

      <!-- Bulk actions bar -->
      ${canEdit ? `<div id="bulk-bar" class="hidden mt-4 p-3 bg-[#fff1e6] rounded-2xl flex items-center gap-3 border border-[#e3ceba]">
        <span id="bulk-count" class="text-sm font-black text-[#d82f1e]"></span>
        <button id="bulk-edit" class="text-xs ing-btn-primary !py-1.5 !px-3"><span class="material-symbols-outlined align-middle text-sm">edit_note</span> Editar campos</button>
        <button id="bulk-meli-on" class="text-xs ing-btn-secondary !py-1.5 !px-3"><span class="material-symbols-outlined align-middle text-sm">storefront</span> Publicar en Mercado Libre</button>
        <button id="bulk-meli-off" class="text-xs ing-btn-secondary !py-1.5 !px-3">Cerrar en Mercado Libre</button>
        <button id="bulk-price-pct" class="text-xs ing-btn-secondary !py-1.5 !px-3">Ajuste % precio</button>
        <button id="bulk-promo-pct" class="text-xs ing-btn-secondary !py-1.5 !px-3">Promo −% del precio</button>
        <button id="bulk-delete" class="text-xs px-3 py-1.5 rounded-full bg-red-50 text-red-600 font-bold hover:bg-red-100">Eliminar</button>
        <button id="bulk-clear" class="text-xs text-[#7d6c5c] hover:underline ml-auto">Deseleccionar</button>
      </div>` : ''}
    </div>

    ${pagBar('top')}
    <div class="ing-card overflow-auto">
      <table class="ing-table w-full text-sm">
        <thead>
          <tr>
            <th class="w-8">${canEdit ? '<input type="checkbox" id="check-all" class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />' : ''}</th>
            ${visibleCols.map(c => `<th class="${c.align==='right'?'text-right':c.align==='center'?'text-center':''}">${c.label}</th>`).join('')}
            <th class="w-8"></th>
          </tr>
        </thead>
        <tbody>
          ${list.length === 0 ? `<tr><td colspan="${visibleCols.length+2}" class="text-center py-8 text-[#7d6c5c]">Sin productos que coincidan</td></tr>` :
            pageRows.map((p, i) => `
            <tr data-id="${p.id}" class="group${i % 2 ? ' ing-row-alt' : ''}">
              <td class="whitespace-nowrap">${canEdit ? `<input type="checkbox" class="row-check rounded text-[#d82f1e] focus:ring-[#d82f1e]" ${state.selected.has(p.id)?'checked':''} />` : ''}${p.has_variants ? `<button data-vexp="${p.id}" title="Ver variantes" class="ml-1 align-middle"><span class="material-symbols-outlined text-base text-[#7d6c5c] hover:text-[#d82f1e] transition-transform ${state.expandedVariants.has(p.id)?'rotate-90':''}" data-vchev="${p.id}">chevron_right</span></button>` : ''}</td>
              ${visibleCols.map(c => `<td class="${c.align==='right'?'text-right':c.align==='center'?'text-center':''}" ${c.editable && canEdit?`data-editable="${c.editable}" data-field="${c.field||c.id}"`:''}>${c.render(p)}</td>`).join('')}
              <td class="text-right">
                ${canEdit ? `<button data-mllink="${p.id}" title="${p.linked_ml ? 'Vinculado a Mercado Libre (ver estado)' : 'Publicar o vincular en Mercado Libre'}" class="p-1.5 hover:bg-[#fff1e6] rounded-full transition-all"><span class="material-symbols-outlined text-base ${p.linked_ml ? 'text-yellow-600' : 'text-[#7d6c5c]'}">storefront</span></button>` : ''}
                ${canEdit ? `<button data-tnlink="${p.id}" title="${p.linked_tn ? 'Vinculado a Tienda Nube (click para desvincular)' : 'Vincular con Tienda Nube'}" class="p-1.5 hover:bg-[#fff1e6] rounded-full transition-all"><span class="material-symbols-outlined text-base ${p.linked_tn ? 'text-green-600' : 'text-[#7d6c5c]'}">${p.linked_tn ? 'link' : 'add_link'}</span></button>` : ''}
                <button data-hist="${p.id}" title="Historial de movimientos" class="p-1.5 hover:bg-[#fff1e6] rounded-full transition-all"><span class="material-symbols-outlined text-base text-[#7d6c5c]">history</span></button>
                ${canEdit ? `<button data-edit="${p.id}" title="Editar" class="p-1.5 hover:bg-[#fff1e6] rounded-full transition-all"><span class="material-symbols-outlined text-base text-[#7d6c5c]">edit</span></button>
                <button data-del="${p.id}" title="Eliminar" class="p-1.5 hover:bg-red-50 rounded-full transition-all"><span class="material-symbols-outlined text-base text-red-500">delete</span></button>` : ''}
              </td>
            </tr>
            ${p.has_variants ? variantDetailRow(p, visibleCols.length) : ''}
          `).join('')}
        </tbody>
      </table>
    </div>
    ${pagBar('bottom')}
  `;
  const goPage = (n) => { const t = Math.max(1, Math.ceil(list.length / PAGE_SIZE)); state.page = Math.min(Math.max(0, n), t - 1); renderProducts(container); };
  container.querySelectorAll('.pg-first').forEach(b => b.addEventListener('click', () => goPage(0)));
  container.querySelectorAll('.pg-prev').forEach(b => b.addEventListener('click', () => goPage(state.page - 1)));
  container.querySelectorAll('.pg-next').forEach(b => b.addEventListener('click', () => goPage(state.page + 1)));
  container.querySelectorAll('.pg-last').forEach(b => b.addEventListener('click', () => goPage(totalPages - 1)));
  container.querySelectorAll('.pg-input').forEach(inp => inp.addEventListener('change', (e) => { const n = parseInt(e.target.value, 10); if (Number.isFinite(n)) goPage(n - 1); }));

  // Filtros
  container.querySelector('#f-search').addEventListener('input', e => { state.filters.search = e.target.value; state.page = 0; scheduleFilterRender(container, 'f-search'); });
  // Botón "Filtrar": muestra/oculta el panel de filtros (al estilo Tienda Nube).
  container.querySelector('#btn-filters')?.addEventListener('click', () => {
    container.querySelector('#filter-panel')?.classList.toggle('hidden');
  });
  // Filtros de selección múltiple con búsqueda. Cada opción muestra cuántos productos tiene
  // (sobre todo el inventario). Alfabéticos; "Sin …" al principio.
  {
    const countBy = (keyOf) => { const m = new Map(); for (const p of products) for (const k of keyOf(p)) m.set(k, (m.get(k) || 0) + 1); return m; };
    const catalogOpts = (items, field, noneLabel) => {
      const cnt = countBy((p) => [p[field] || '__none']);
      const opts = [...(items || [])].sort(byName).map((o) => ({ id: o.id, name: o.name, count: cnt.get(o.id) || 0 }));
      return cnt.get('__none') ? [{ id: '__none', name: noneLabel, count: cnt.get('__none'), muted: true }, ...opts] : opts;
    };
    const setF = (k) => (vals) => { state.filters[k] = vals; state.page = 0; renderProducts(container); };
    mountMultiFilter(container, 'categories', { options: catalogOpts(categories, 'category_id', 'Sin categoría'), selected: f.categories, onChange: setF('categories'), searchPlaceholder: 'Buscar categoría…' });
    mountMultiFilter(container, 'brands', { options: catalogOpts(brands, 'brand_id', 'Sin marca'), selected: f.brands, onChange: setF('brands'), searchPlaceholder: 'Buscar marca…' });
    mountMultiFilter(container, 'suppliers', { options: catalogOpts(suppliers, 'supplier_id', 'Sin proveedor'), selected: f.suppliers, onChange: setF('suppliers'), searchPlaceholder: 'Buscar proveedor…' });
    const vcnt = countBy((p) => [...new Set((p.variants || []).flatMap(variantKeys))]);
    const vcoll = new Intl.Collator('es', { sensitivity: 'base', numeric: true });
    const variantOpts = [...vcnt.entries()].map(([k, n]) => ({ id: k, name: k, count: n })).sort((a, b) => vcoll.compare(a.name, b.name));
    mountMultiFilter(container, 'variants', { options: variantOpts, selected: f.variants, onChange: setF('variants'), searchPlaceholder: 'Buscar talle, color…' });
    mountMultiFilter(container, 'stockBranches', { options: [
      { id: 'br_lomas', name: lomas?.name || 'Lomas' },
      { id: 'br_banfield', name: banf?.name || 'Banfield' },
    ], selected: f.stockBranches, onChange: setF('stockBranches') });
    const scnt = countBy((p) => [stockIn(p.id) > 0 ? 'with' : 'zero']);
    mountMultiFilter(container, 'stocks', { options: [
      { id: 'with', name: 'Con stock', count: scnt.get('with') || 0 },
      { id: 'zero', name: 'Sin stock (0)', count: scnt.get('zero') || 0 },
    ], selected: f.stocks, onChange: setF('stocks') });
    const sncnt = countBy((p) => ['br_lomas', 'br_banfield'].filter((b) => senadoIn(p.id, b) > 0));
    mountMultiFilter(container, 'senados', { options: [
      { id: 'br_lomas', name: `Señado en ${lomas?.name || 'Lomas'}`, count: sncnt.get('br_lomas') || 0 },
      { id: 'br_banfield', name: `Señado en ${banf?.name || 'Banfield'}`, count: sncnt.get('br_banfield') || 0 },
    ], selected: f.senados, onChange: setF('senados') });
    const ccnt = countBy((p) => [p.linked_ml && 'ml', p.linked_tn && 'tn', p.linked_ml && p.linked_tn && 'both', !p.linked_ml && !p.linked_tn && 'none'].filter(Boolean));
    // Los marcados con el criterio viejo (solo ML / solo TN) se descartan.
    const chSel = (f.channels || []).filter((c) => ['ml', 'tn', 'both', 'none'].includes(c));
    mountMultiFilter(container, 'channels', { options: [
      { id: 'ml', name: 'Mercado Libre', count: ccnt.get('ml') || 0 },
      { id: 'tn', name: 'Tienda Nube', count: ccnt.get('tn') || 0 },
      { id: 'both', name: 'En ambos', count: ccnt.get('both') || 0 },
      { id: 'none', name: 'Sin publicar', count: ccnt.get('none') || 0 },
    ], selected: chSel, onChange: setF('channels') });
  }
  container.querySelector('#f-stock-min').addEventListener('change', e => { const v = e.target.value.trim(); state.filters.stockMin = v === '' ? null : Math.max(0, Math.floor(Number(v) || 0)); state.page = 0; renderProducts(container); });
  container.querySelector('#f-stock-max').addEventListener('change', e => { const v = e.target.value.trim(); state.filters.stockMax = v === '' ? null : Math.max(0, Math.floor(Number(v) || 0)); state.page = 0; renderProducts(container); });
  // Botón A-Z: prende/apaga el orden alfabético. Ordena lo que dejen los filtros activos.
  container.querySelector('#btn-az').addEventListener('click', () => {
    state.sort = state.sort === 'name' ? 'newest' : 'name';
    state.page = 0;
    try { localStorage.setItem('inv_sort', state.sort); } catch { /* sin storage: no se recuerda */ }
    renderProducts(container);
  });
  container.querySelector('#f-clear').addEventListener('click', () => { state.filters = { search: '', categories: [], brands: [], suppliers: [], channels: [], variants: [], stockBranches: [], stocks: [], senados: [], stockMin: null, stockMax: null }; closeMultiFilters(); state.page = 0; renderProducts(container); });

  // Fotos de la página visible.
  if (state.visibleCols.has('photo')) {
    void loadThumbs(container, pageRows.map(p => p.id));
    container.querySelectorAll('[data-thumbbtn]').forEach(b => b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const p = pageRows.find(x => x.id === b.dataset.thumbbtn);
      openThumbModal(b.dataset.thumbbtn, p?.name);
    }));
  }
  container.querySelector('#btn-new')?.addEventListener('click', () => openProductForm(null, container));
  container.querySelector('#btn-bulkcost')?.addEventListener('click', () => openBulkCostModal(container));
  container.querySelector('#btn-mlsync')?.addEventListener('click', async () => {
    const changed = await openMlSyncModal();
    if (changed) renderProducts(container);
  });
  container.querySelector('#btn-cols').addEventListener('click', () => openColumnsModal(cols, container));
  container.querySelector('#btn-refresh').addEventListener('click', async () => {
    state.cache = null; // Invalida caché para forzar recarga desde el servidor
    await renderProducts(container);
  });
  container.querySelector('#btn-export').addEventListener('click', () => {
    const rows = list.map(p => ({
      Codigo: p.code, Nombre: p.name,
      Categoria: catMap[p.category_id] || '',
      Marca: brMap[p.brand_id] || '',
      Proveedor: spMap[p.supplier_id] || '',
      Costo: p.cost, Margen_pct: p.margin_pct, Precio: p.price,
      Stock_Lomas: stockOf(p.id,'br_lomas').qty,
      Reservado_Lomas: stockOf(p.id,'br_lomas').reserved_qty,
      Stock_Banfield: stockOf(p.id,'br_banfield').qty,
      Reservado_Banfield: stockOf(p.id,'br_banfield').reserved_qty,
      Senado_Lomas: stockOf(p.id,'br_lomas').senado_qty || 0,
      Senado_Banfield: stockOf(p.id,'br_banfield').senado_qty || 0,
      MercadoLibre: p.linked_ml ? 'Vinculado' : 'No vinculado',
      TiendaNube: p.linked_tn ? 'Vinculado' : 'No vinculado',
    }));
    // Segunda hoja: lo mismo que se está viendo (con los filtros puestos), resumido por categoría.
    const byCat = new Map();
    for (const r of rows) {
      const k = r.Categoria || 'Sin categoría';
      const o = byCat.get(k) || { Categoria: k, Productos: 0, Unidades_Lomas: 0, Unidades_Banfield: 0, Solo_en_Lomas: 0, Solo_en_Banfield: 0 };
      o.Productos++;
      o.Unidades_Lomas += Number(r.Stock_Lomas) || 0;
      o.Unidades_Banfield += Number(r.Stock_Banfield) || 0;
      if ((Number(r.Stock_Lomas) || 0) > 0 && !(Number(r.Stock_Banfield) > 0)) o.Solo_en_Lomas++;
      if ((Number(r.Stock_Banfield) || 0) > 0 && !(Number(r.Stock_Lomas) > 0)) o.Solo_en_Banfield++;
      byCat.set(k, o);
    }
    const catRows = [...byCat.values()].sort((a, b) => b.Productos - a.Productos);
    const sum = (k) => catRows.reduce((n, r) => n + r[k], 0);
    if (catRows.length) catRows.push({ Categoria: 'TOTAL', Productos: sum('Productos'), Unidades_Lomas: sum('Unidades_Lomas'), Unidades_Banfield: sum('Unidades_Banfield'), Solo_en_Lomas: sum('Solo_en_Lomas'), Solo_en_Banfield: sum('Solo_en_Banfield') });
    exportToXLSX({ filename: `productos_${new Date().toISOString().slice(0,10)}.xlsx`, sheets: [{ name: 'Productos', rows }, { name: 'Por categoria', rows: catRows }] });
    toast('XLSX generado', 'success');
  });

  // Selección
  container.querySelectorAll('.row-check').forEach(chk => {
    chk.addEventListener('change', e => {
      const id = e.target.closest('tr').dataset.id;
      if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
      updateBulkBar(container);
    });
  });
  container.querySelector('#check-all')?.addEventListener('change', e => {
    state.selected = new Set(e.target.checked ? list.map(p => p.id) : []);
    renderProducts(container);
  });
  updateBulkBar(container);

  // Acciones individuales
  container.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', async () => {
    const p = list.find(x => x.id === b.dataset.edit);
    openProductForm(p, container);
  }));
  container.querySelectorAll('[data-hist]').forEach(b => b.addEventListener('click', () => openMovements(b.dataset.hist)));
  // Desplegar/plegar el detalle de variantes (chevron)
  container.querySelectorAll('[data-vexp]').forEach(b => b.addEventListener('click', () => {
    const pid = b.dataset.vexp;
    const open = state.expandedVariants.has(pid) ? (state.expandedVariants.delete(pid), false) : (state.expandedVariants.add(pid), true);
    const dr = container.querySelector(`[data-vdetail="${CSS.escape(pid)}"]`);
    const ch = container.querySelector(`[data-vchev="${CSS.escape(pid)}"]`);
    if (dr) dr.classList.toggle('hidden', !open);
    if (ch) ch.classList.toggle('rotate-90', open);
  }));
  // Edición inline del stock de cada variante por sucursal (sincroniza a Tienda Nube)
  container.querySelectorAll('[data-vstock]').forEach(inp => inp.addEventListener('change', async () => {
    const variantId = inp.dataset.vstock, branchId = inp.dataset.vbranch, pid = inp.dataset.pid;
    const qty = Math.max(0, Math.trunc(Number(inp.value) || 0));
    if (inp.dataset.saving === '1') return;
    inp.dataset.saving = '1';
    inp.disabled = true;
    try {
      await P.setStock(pid, branchId, { variantId, qty, reason: 'Ajuste de variante (inventario)' });
      inp.value = qty; // normaliza lo mostrado
      // Actualizamos el cache en memoria y SOLO la celda "Total" de esta variante,
      // SIN re-renderizar toda la tabla: así una edición no pisa la otra celda
      // (Lomas/Banfield) que el operador puede estar editando en la misma fila.
      const p = state.cache.products.find(x => x.id === pid);
      if (p) {
        const v = (p.variants || []).find(x => x.id === variantId);
        if (v) {
          v.stocks = v.stocks || {};
          v.stocks[branchId] = { qty, reserved: v.stocks[branchId]?.reserved || 0, senado: v.stocks[branchId]?.senado || 0 };
          const row = inp.closest('tr');
          const totalCell = row?.querySelector('td:nth-last-child(3)');
          const qL = v.stocks?.br_lomas?.qty ?? 0, qB = v.stocks?.br_banfield?.qty ?? 0;
          if (totalCell) totalCell.textContent = String(qL + qB);
        }
        recomputeProductStocks(p);
        state.cache.stocks = state.cache.products.flatMap(x => x._stocks || []);
      }
      // Señal visual breve (sin re-render).
      inp.style.borderColor = '#16a34a';
      setTimeout(() => { inp.style.borderColor = ''; }, 900);
      toast('Stock actualizado', 'success');
    } catch (e) {
      toast('No se pudo actualizar el stock: ' + (e.message || ''), 'error');
      // Revertir al valor guardado en cache para no dejar un número que no se aplicó.
      const v = state.cache.products.find(x => x.id === pid)?.variants?.find(x => x.id === variantId);
      if (v) inp.value = v.stocks?.[branchId]?.qty ?? 0;
    } finally {
      // SIEMPRE re-habilitar: nunca más queda "tildado"/trabado.
      inp.disabled = false;
      inp.dataset.saving = '';
    }
  }));
  container.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    const p = list.find(x => x.id === b.dataset.del);
    if (!p) return;
    const choice = await chooseDeleteScope(p);
    if (choice === 'cancel') return;
    try {
      // 'local' = solo del POS (queda en TN) · 'both' = también de Tienda Nube.
      await P.remove(p.id, { keepTn: choice === 'local' });
      // Quitar del caché en memoria (optimistic remove) para que renderProducts sea instantáneo
      if (state.cache) state.cache.products = state.cache.products.filter(x => x.id !== p.id);
      toast(choice === 'both' ? 'Eliminado del POS y Tienda Nube' : 'Eliminado del POS', 'success');
      renderProducts(container);
    } catch (e) {
      console.warn('delete falló', e);
      toast('No se pudo eliminar', 'error');
    }
  }));

  // Mercado Libre: publicar / vincular / ver estado del vínculo
  container.querySelectorAll('[data-mllink]').forEach(b => b.addEventListener('click', async () => {
    const p = list.find(x => x.id === b.dataset.mllink);
    if (!p) return;
    const changed = await openMlProductModal(p);
    if (changed) renderProducts(container);
  }));

  // Vincular / desvincular con Tienda Nube
  container.querySelectorAll('[data-tnlink]').forEach(b => b.addEventListener('click', async () => {
    const p = list.find(x => x.id === b.dataset.tnlink);
    if (!p) return;
    if (p.linked_tn) {
      // Ya enlazado → ofrecer cambiar el producto de TN asociado (arreglar mal vínculo) o desvincular.
      const action = await openModal({
        title: `Tienda Nube · ${p.name}`,
        size: 'sm',
        bodyHTML: `
          <p class="text-sm text-[#7d6c5c] mb-3">Este producto ya está vinculado a Tienda Nube. ¿Qué querés hacer?</p>
          <div class="space-y-2">
            <button data-act="relink" class="w-full flex items-center gap-3 px-3 py-3 border border-[#e3ceba] rounded-xl hover:border-[#d82f1e] hover:bg-[#fff8f4] text-left">
              <span class="material-symbols-outlined text-[#d82f1e]">sync_alt</span>
              <span><span class="font-bold block text-sm">Cambiar producto de TN asociado</span><span class="text-xs text-[#7d6c5c]">Lo enlaza a otro producto de TN y elegís con qué datos quedarte</span></span>
            </button>
            <button data-act="unlink" class="w-full flex items-center gap-3 px-3 py-3 border border-[#e3ceba] rounded-xl hover:border-red-400 hover:bg-red-50 text-left">
              <span class="material-symbols-outlined text-red-500">link_off</span>
              <span><span class="font-bold block text-sm">Desvincular</span><span class="text-xs text-[#7d6c5c]">Deja de sincronizar con Tienda Nube</span></span>
            </button>
          </div>`,
        footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button>`,
        onOpen: (el, close) => {
          el.querySelector('[data-act="relink"]').addEventListener('click', () => close('relink'));
          el.querySelector('[data-act="unlink"]').addEventListener('click', () => close('unlink'));
          el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
        },
      });
      if (action === 'relink') {
        openTnLinkModal(p, container);
      } else if (action === 'unlink') {
        const ok = await confirmModal({ title: 'Desvincular de Tienda Nube', message: `¿Desvincular "${p.name}" de Tienda Nube? (deja de sincronizar stock)`, danger: true, confirmLabel: 'Desvincular' });
        if (!ok) return;
        try { await P.unlinkTn(p.id); toast('Desvinculado de Tienda Nube', 'success'); renderProducts(container); }
        catch (e) { toast('No se pudo desvincular', 'error'); }
      }
    } else {
      openTnLinkModal(p, container);
    }
  }));

  // Edición inline
  container.querySelectorAll('[data-editable]').forEach(td => {
    td.addEventListener('dblclick', () => editInline(td, list, container));
  });

  // Bulk buttons (solo existen para el admin)
  const bulkBar = container.querySelector('#bulk-bar');
  if (bulkBar) {
    bulkBar.querySelector('#bulk-clear').addEventListener('click', () => { state.selected.clear(); renderProducts(container); });
    bulkBar.querySelector('#bulk-edit').addEventListener('click', () => bulkEditFields(container));
    bulkBar.querySelector('#bulk-meli-on').addEventListener('click', () => bulkSetMeli(true, container));
    bulkBar.querySelector('#bulk-meli-off').addEventListener('click', () => bulkSetMeli(false, container));
    bulkBar.querySelector('#bulk-price-pct').addEventListener('click', () => bulkPricePct(container));
    bulkBar.querySelector('#bulk-promo-pct').addEventListener('click', () => bulkPromoPct(container));
    bulkBar.querySelector('#bulk-delete').addEventListener('click', () => bulkDelete(container));
  }
}

function senadoCell(s) {
  const n = Number(s?.senado_qty) || 0;
  return n ? `<span class="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-xs font-black" title="Unidades apartadas por señas">${n}</span>` : '<span class="text-[#c9b6a3]">—</span>';
}

function stockCell(s) {
  if (s.reserved_qty) return `${s.qty} <span class="text-[10px] text-[#d82f1e]">(${s.reserved_qty} res.)</span>`;
  return String(s.qty);
}

function updateBulkBar(container) {
  const bar = container.querySelector('#bulk-bar');
  if (!bar) return;
  if (state.selected.size === 0) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  bar.querySelector('#bulk-count').textContent = `${state.selected.size} seleccionado(s)`;
}

async function editInline(td, list, container) {
  const tr = td.closest('tr');
  const id = tr.dataset.id;
  const p = list.find(x => x.id === id);
  if (!p) return;
  const field = td.dataset.field;
  const type = td.dataset.editable;
  // El margen se edita a partir del valor REAL (derivado de costo y precio),
  // no del guardado (que puede estar desactualizado).
  const current = field === 'margin_pct' ? +marginOf(p).toFixed(2) : (p[field] ?? '');
  const input = document.createElement('input');
  // Números: type=text + inputmode decimal para aceptar formato argentino
  // (1.234,56). Un <input type=number> descarta esos valores y guardaba 0.
  input.type = 'text';
  if (type === 'number') input.inputMode = 'decimal';
  input.value = current;
  input.className = 'w-full p-1 border-2 border-[#d82f1e] rounded bg-white text-sm font-bold';
  td.innerHTML = '';
  td.appendChild(input);
  input.focus(); input.select();
  const save = async () => {
    let v;
    if (type === 'number') {
      v = parseNumAR(input.value);
      if (v === null) { toast('Número inválido — no se guardó', 'warn'); renderProducts(container); return; }
    } else {
      v = input.value;
    }
    // Vínculo costo ↔ margen ↔ precio:
    // - Editar COSTO: mantiene el margen actual y recalcula el precio (redondeado a $10).
    // - Editar MARGEN %: recalcula el precio (redondeado a $10), costo intacto.
    // - Editar PRECIO: se toma tal cual (editable libre) y recalcula el margen.
    if (field === 'cost') {
      const ratio = p.cost > 0 ? (p.price / p.cost - 1) : 0; // margen actual como fracción
      p.cost = v;
      p.price = roundPrice(v * (1 + ratio));
    } else if (field === 'margin_pct') {
      p.price = roundPrice(p.cost * (1 + v / 100));
    } else if (field === 'price') {
      p.price = v;
    } else {
      p[field] = v;
    }
    // Guardar el margen coherente con costo/precio finales.
    p.margin_pct = +marginOf(p).toFixed(2);
    await P.save(p);
    // Actualizar el objeto en el caché (optimistic update) para que renderProducts no vaya a la red
    if (state.cache) {
      const idx = state.cache.products.findIndex(x => x.id === p.id);
      if (idx !== -1) state.cache.products[idx] = { ...state.cache.products[idx], ...p };
    }
    toast('Actualizado', 'success');
    renderProducts(container);
  };
  input.addEventListener('blur', save);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { input.blur(); }
    if (e.key === 'Escape') { renderProducts(container); }
  });
}

// "Mantener todos los datos": al guardar un producto con la casilla tildada se recuerda
// todo lo cargado (menos código, códigos de barras y fotos) y el próximo alta —de a uno o en
// lote— arranca con esos datos. La casilla y los datos persisten entre aperturas del formulario.
const KEEP_ALL_KEY = 'inv_keep_all';
const KEEP_DRAFT_KEY = 'inv_last_draft';
function keepAllOn() { try { return localStorage.getItem(KEEP_ALL_KEY) === '1'; } catch { return false; } }
function loadKeptDraft() {
  try { return keepAllOn() ? JSON.parse(localStorage.getItem(KEEP_DRAFT_KEY) || 'null') : null; } catch { return null; }
}

async function openProductForm(p, container) {
  // El listado es liviano (sin descripción / SEO / medidas / video para no congelar al
  // abrir Inventario). Al EDITAR un producto existente traemos la ficha completa para
  // poblar esos campos; si no, el form los mostraría vacíos y un guardado los borraría.
  if (p?.id) {
    try { const full = await P.byId(p.id); if (full) p = { ...p, ...full }; } catch { /* fallback al item liviano */ }
  }
  const [cats, brs, sps, subs, branches] = await Promise.all([
    Categories.list(), Brands.list(), Suppliers.list(), Subcategories.list(), getAll('branches'),
  ]);
  const lomas = branches.find(b => b.id === 'br_lomas');
  const banf  = branches.find(b => b.id === 'br_banfield');
  const stockLomas = p ? (await P.getStock(p.id, 'br_lomas')).qty : 0;
  const stockBanf  = p ? (await P.getStock(p.id, 'br_banfield')).qty : 0;
  const isEdit = !!p;
  const body = `
    ${isEdit ? '' : `
    <div class="flex items-center justify-between gap-4 mb-3 flex-wrap">
      <div class="flex gap-1 p-1 bg-[#fff1e6] rounded-2xl w-fit" id="mode-toggle">
        <button type="button" data-mode="single" class="mode-btn px-4 py-2 text-sm font-bold rounded-xl bg-white text-[#d82f1e] shadow-sm">Un producto</button>
        <button type="button" data-mode="batch"  class="mode-btn px-4 py-2 text-sm font-bold rounded-xl text-[#7d6c5c]">Varios (lote)</button>
      </div>
      <div class="flex flex-col gap-1">
        <label id="keep-all-label" class="flex items-center gap-2 cursor-pointer text-sm font-bold text-[#241a0d] bg-[#eef6ff] border border-[#bcd7f5] rounded-2xl px-3 py-2" title="El próximo producto arranca con todos estos datos (menos código, códigos de barras y fotos)">
          <input type="checkbox" id="keep-all" class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <span>Mantener todos los datos para el próximo producto</span>
        </label>
      <div id="keep-fields-wrapper" class="hidden flex-col gap-1">
        <label id="keep-fields-label" class="flex items-center gap-2 cursor-pointer text-sm font-bold text-[#241a0d] bg-[#fff8f0] border border-[#e3ceba] rounded-2xl px-3 py-2">
          <input type="checkbox" id="keep-fields" checked class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <span>Mantener Categoría / Marca / Proveedor / Subcategoría</span>
        </label>
        <label id="keep-tn-cats-label" class="flex items-center gap-2 cursor-pointer text-sm font-bold text-[#241a0d] bg-[#fff8f0] border border-[#e3ceba] rounded-2xl px-3 py-2">
          <input type="checkbox" id="keep-tn-cats" checked class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <img src="assets/img/tiendanube.png" alt="" class="h-4 w-4 object-contain" />
          <span>Mantener categorías de Tienda Nube</span>
        </label>
      </div>
      </div>
    </div>`}
    <form id="prod-form" class="grid grid-cols-3 gap-3">
      <label class="col-span-3"><span class="text-xs font-black text-[#7d6c5c] uppercase">Nombre *</span>
        <input name="name" class="ing-input mt-1" required value="${p?.name || ''}" />
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Costo *</span>
        <input name="cost" type="text" inputmode="decimal" class="ing-input mt-1" required value="${p?.cost || 0}" />
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">% Margen</span>
        <input name="margin_pct" type="text" inputmode="decimal" class="ing-input mt-1" value="${p && p.cost > 0 ? marginOf(p).toFixed(2) : (p?.margin_pct || 0)}" />
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Precio</span>
        <input name="price" type="text" inputmode="decimal" class="ing-input mt-1" value="${p?.price || 0}" />
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Categoría</span>
        <div class="combo-wrap relative mt-1" data-combo-form="category">
          <input class="ing-input w-full combo-form-display" autocomplete="off" placeholder="--" />
          <input type="hidden" name="category_id" value="${p?.category_id || ''}" />
          <div class="combo-menu hidden absolute z-30 mt-1 w-full max-h-64 overflow-auto bg-white border border-[#e3ceba] rounded-xl shadow-lg text-sm"></div>
        </div>
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Marca</span>
        <div class="combo-wrap relative mt-1" data-combo-form="brand">
          <input class="ing-input w-full combo-form-display" autocomplete="off" placeholder="--" />
          <input type="hidden" name="brand_id" value="${p?.brand_id || ''}" />
          <div class="combo-menu hidden absolute z-30 mt-1 w-full max-h-64 overflow-auto bg-white border border-[#e3ceba] rounded-xl shadow-lg text-sm"></div>
        </div>
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Proveedor</span>
        <div class="combo-wrap relative mt-1" data-combo-form="supplier">
          <input class="ing-input w-full combo-form-display" autocomplete="off" placeholder="--" />
          <input type="hidden" name="supplier_id" value="${p?.supplier_id || ''}" />
          <div class="combo-menu hidden absolute z-30 mt-1 w-full max-h-64 overflow-auto bg-white border border-[#e3ceba] rounded-xl shadow-lg text-sm"></div>
        </div>
      </label>
      <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Subcategoría</span>
        <div class="combo-wrap relative mt-1" data-combo-form="subcategory">
          <input class="ing-input w-full combo-form-display" autocomplete="off" placeholder="--" />
          <input type="hidden" name="subcategory_id" value="${p?.subcategory_id || ''}" />
          <div class="combo-menu hidden absolute z-30 mt-1 w-full max-h-64 overflow-auto bg-white border border-[#e3ceba] rounded-xl shadow-lg text-sm"></div>
        </div>
      </label>
      <label class="col-span-2"><span class="text-xs font-black text-[#7d6c5c] uppercase">Código</span>
        <input name="code" class="ing-input mt-1" value="${p?.code || ''}" />
      </label>
      <div id="single-stock-block" class="col-span-3 grid grid-cols-2 gap-3 p-2 bg-[#fff1e6] rounded-xl border border-[#e3ceba]">
        <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Stock ${lomas?.name || 'Lomas'}</span>
          <input name="stock_lomas" type="number" min="0" step="1" class="ing-input mt-1" value="${stockLomas}" />
        </label>
        <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Stock ${banf?.name || 'Banfield'}</span>
          <input name="stock_banfield" type="number" min="0" step="1" class="ing-input mt-1" value="${stockBanf}" />
        </label>
      </div>

      <!-- Variantes -->
      <div class="col-span-3">
        <label class="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" id="chk-has-variants" ${p?.has_variants ? 'checked' : ''} class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <span class="text-sm font-bold">Este producto tiene variantes (talles / colores)</span>
        </label>
        <div id="variant-editor" class="${p?.has_variants ? '' : 'hidden'} mt-2 p-3 rounded-2xl bg-[#fff8f0] border border-[#e3ceba] space-y-2">
          <label class="block max-w-xs"><span class="text-xs font-black text-[#7d6c5c] uppercase">Tipo de variante</span>
            <input id="variant-type" list="variant-types-dl" class="ing-input mt-1" placeholder="Talle, Color…" value="${escapeAttr(p?.variant_type || '')}" />
            <datalist id="variant-types-dl"></datalist>
          </label>
          <datalist id="variant-values-dl"></datalist>
          <div class="grid grid-cols-[1fr_110px_140px_100px_90px_90px_32px] gap-2 px-1 text-[10px] font-black uppercase text-[#7d6c5c]">
            <div>Valor</div><div>Código</div><div>Barcode</div><div>Precio</div><div class="text-center">${lomas?.name || 'Lomas'}</div><div class="text-center">${banf?.name || 'Banfield'}</div><div></div>
          </div>
          <div id="variant-rows" class="space-y-1"></div>
          <button type="button" id="add-variant-row" class="text-sm font-bold text-[#d82f1e] hover:underline">+ Agregar valor</button>
        </div>
      </div>
      <div class="col-span-3 flex gap-6 items-center">
        <label class="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" name="published_meli" ${(p?.published_meli || p?.linked_ml) ? 'checked' : ''} class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <span class="text-sm font-bold">Publicar en MercadoLibre</span>
        </label>
        <label class="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" name="published_tn" id="chk-published-tn" ${p?.published_tn ? 'checked' : ''} class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <span class="text-sm font-bold">Publicar en Tienda Nube</span>
          <img src="assets/img/tiendanube.png" alt="Tienda Nube" class="h-6 w-6 object-contain" />
        </label>
      </div>

      <!-- Sección Mercado Libre: se muestra al tildar "Publicar en MercadoLibre" -->
      <div id="ml-section" class="${p?.published_meli ? '' : 'hidden'} col-span-3 mt-2 p-4 rounded-2xl bg-[#fffbea] border border-[#e8d9a0] space-y-3">
        <div class="flex items-center gap-2 mb-1">
          <span class="material-symbols-outlined text-[#b88700]">storefront</span>
          <h4 class="font-black text-[#241a0d]">Datos para Mercado Libre</h4>
        </div>
        <p class="text-xs text-[#7d6c5c]">Se publica al guardar. La foto, la marca y el nombre de catálogo se completan solos (la foto se toma de Tienda Nube si no hay local). La categoría se autopredice; podés fijarla. El paquete se usa para calcular el envío.</p>
        <div class="grid grid-cols-3 gap-3">
          <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Tipo de publicación</span>
            <select id="ml-listing" class="ing-input mt-1"><option value="gold_special" selected>Clásica (sin costo)</option><option value="gold_pro">Premium</option><option value="free">Gratuita</option></select></label>
          <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Condición</span>
            <select id="ml-condition" class="ing-input mt-1"><option value="new">Nuevo</option><option value="used">Usado</option></select></label>
          <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Categoría (auto si vacío)</span>
            <div class="flex gap-1 mt-1"><input id="ml-category" class="ing-input flex-1" placeholder="MLA…" /><button type="button" id="ml-predict" class="ing-btn-secondary !py-1.5 !px-2 text-xs shrink-0">Predecir</button></div></label>
        </div>
        <div class="grid grid-cols-5 gap-3 items-end">
          <label class="block"><span class="text-[10px] font-black text-[#7d6c5c] uppercase">Peso (g)</span>
            <input id="ml-pkg-weight" type="number" min="1" step="1" class="ing-input mt-1" /></label>
          <label class="block"><span class="text-[10px] font-black text-[#7d6c5c] uppercase">Alto (cm)</span>
            <input id="ml-pkg-height" type="number" min="1" step="1" class="ing-input mt-1" /></label>
          <label class="block"><span class="text-[10px] font-black text-[#7d6c5c] uppercase">Ancho (cm)</span>
            <input id="ml-pkg-width" type="number" min="1" step="1" class="ing-input mt-1" /></label>
          <label class="block"><span class="text-[10px] font-black text-[#7d6c5c] uppercase">Largo (cm)</span>
            <input id="ml-pkg-length" type="number" min="1" step="1" class="ing-input mt-1" /></label>
          <label class="block"><span class="text-[10px] font-black text-[#7d6c5c] uppercase">IVA</span>
            <select id="ml-iva" class="ing-input mt-1"><option value="21">21%</option><option value="10.5">10,5%</option><option value="0">0%</option></select></label>
        </div>
        <div id="ml-missing" class="hidden space-y-2 pt-2 border-t border-[#e8d9a0]"></div>
      </div>

      <!-- Sección Tienda Nube: se muestra al tildar "Publicar en Tienda Nube" -->
      <div id="tn-section" class="${p?.published_tn ? '' : 'hidden'} col-span-3 mt-2 p-4 rounded-2xl bg-[#fff8f0] border border-[#e3ceba] space-y-3">
        <div class="flex items-center gap-2 mb-1">
          <img src="assets/img/tiendanube.png" alt="" class="h-5 w-5 object-contain" />
          <h4 class="font-black text-[#241a0d]">Datos para Tienda Nube</h4>
        </div>

        <label class="block">
          <span class="text-xs font-black text-[#7d6c5c] uppercase">Descripción</span>
          <textarea name="description" rows="3" class="ing-input mt-1" placeholder="Descripción del producto (acepta HTML básico)">${escapeAttr(p?.description || '')}</textarea>
        </label>

        <div class="grid grid-cols-4 gap-3">
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Precio promo $</span>
            <input name="promotional_price" type="text" inputmode="decimal" class="ing-input mt-1" value="${p?.promotional_price ?? ''}" placeholder="opcional" />
          </label>
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Peso (kg)</span>
            <input name="weight" type="number" step="0.001" min="0" class="ing-input mt-1" value="${p?.weight ?? ''}" placeholder="0.5" />
          </label>
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">URL slug</span>
            <input name="handle" type="text" class="ing-input mt-1" value="${escapeAttr(p?.handle || '')}" placeholder="auto desde nombre" />
          </label>
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">URL video</span>
            <input name="video_url" type="url" class="ing-input mt-1" value="${escapeAttr(p?.video_url || '')}" placeholder="youtu.be/..." />
          </label>
        </div>

        <div class="grid grid-cols-3 gap-3">
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Ancho (cm)</span>
            <input name="width" type="number" step="0.1" min="0" class="ing-input mt-1" value="${p?.width ?? ''}" />
          </label>
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Alto (cm)</span>
            <input name="height" type="number" step="0.1" min="0" class="ing-input mt-1" value="${p?.height ?? ''}" />
          </label>
          <label><span class="text-xs font-black text-[#7d6c5c] uppercase">Profundidad (cm)</span>
            <input name="depth" type="number" step="0.1" min="0" class="ing-input mt-1" value="${p?.depth ?? ''}" />
          </label>
        </div>

        <label class="block">
          <span class="text-xs font-black text-[#7d6c5c] uppercase">SEO Título</span>
          <input name="seo_title" type="text" class="ing-input mt-1" value="${escapeAttr(p?.seo_title || '')}" placeholder="Título para buscadores (opcional)" />
        </label>
        <label class="block">
          <span class="text-xs font-black text-[#7d6c5c] uppercase">SEO Descripción</span>
          <textarea name="seo_description" rows="2" class="ing-input mt-1" placeholder="Meta description (opcional, ~155 chars)">${escapeAttr(p?.seo_description || '')}</textarea>
        </label>

        <div>
          <span class="text-xs font-black text-[#7d6c5c] uppercase block mb-1">Categorías en Tienda Nube</span>
          <div class="border border-[#e3ceba] rounded-xl bg-white overflow-hidden">
            <div class="flex items-center gap-2 px-2 border-b border-[#e3ceba]">
              <span class="material-symbols-outlined text-base text-[#7d6c5c]">search</span>
              <input id="tn-cats-search" type="search" placeholder="Buscar categoría..." class="flex-1 py-2 text-sm bg-transparent focus:outline-none" />
            </div>
            <div id="tn-cats-box" class="max-h-48 overflow-auto p-1 text-sm">
              <div class="text-[#7d6c5c] italic p-2">Cargando categorías de Tienda Nube...</div>
            </div>
          </div>
        </div>

        <div>
          <span class="text-xs font-black text-[#7d6c5c] uppercase block mb-1">Imágenes</span>
          <div id="tn-images-thumbs" class="flex gap-2 flex-wrap mb-2"></div>
          <label class="inline-flex items-center gap-2 cursor-pointer px-3 py-2 bg-white border border-[#e3ceba] rounded-xl hover:bg-[#fff1e6]">
            <input type="file" multiple accept="image/png,image/jpeg,image/webp" id="tn-image-input" class="hidden" />
            <span class="material-symbols-outlined text-base">add_photo_alternate</span>
            <span class="text-sm font-bold">Subir imágenes</span>
          </label>
          <p class="text-xs text-[#7d6c5c] mt-1">PNG/JPG/WebP. Se publican en Tienda Nube junto al producto.</p>
        </div>
      </div>
    </form>
    ${isEdit ? '' : `
    <div id="batch-panel" class="hidden mt-4 p-3 rounded-2xl bg-[#fff8f0] border border-[#e3ceba]">
      <div class="text-xs font-black uppercase text-[#7d6c5c] mb-2">Productos en este lote (<span id="batch-count">0</span>)</div>
      <div id="batch-list" class="text-sm text-[#7d6c5c] italic">Sin productos cargados aún</div>
    </div>`}
  `;
  const footerSingle = `
    <button class="ing-btn-secondary" data-act="cancel">Cancelar</button>
    <button class="ing-btn-primary" data-act="save">${isEdit ? 'Guardar' : 'Guardar'}</button>`;
  const footerBatch = `
    <button class="ing-btn-secondary" data-act="cancel-batch">Cancelar</button>
    <button class="ing-btn-secondary" data-act="save-and-continue">Agregar y seguir</button>
    <button class="ing-btn-primary" data-act="finish-batch">Terminar lote</button>`;
  openModal({
    title: isEdit ? 'Editar producto' : 'Nuevo producto',
    bodyHTML: body,
    footerHTML: `<div id="footer-single" class="flex gap-3">${footerSingle}</div>${isEdit ? '' : `<div id="footer-batch" class="hidden gap-3">${footerBatch}</div>`}`,
    size: 'xl',
    minimizable: true,
    closeOnBackdrop: false,
    onOpen: (el, close) => {
      const form = el.querySelector('#prod-form');

      // Datos del producto anterior (si quedó tildado "Mantener todos los datos"). Los ids de
      // los combos se ponen ANTES de montarlos para que muestren el nombre correcto.
      const keptDraft = isEdit ? null : loadKeptDraft();
      if (keptDraft?.values) {
        for (const k of ['category_id', 'subcategory_id', 'brand_id', 'supplier_id']) {
          const h = form.elements[k];
          if (h && keptDraft.values[k] != null) h.value = keptDraft.values[k];
        }
      }

      // Comboboxes escribibles para Categoría/Subcategoría/Marca/Proveedor (mismo UX que
      // los filtros: se escribe, se acota, alfabético, y se puede crear al vuelo).
      const mountFormCombo = (key, options, repo, cacheCol, singular) => {
        const wrap = form.querySelector(`[data-combo-form="${key}"]`);
        if (!wrap) return;
        const hidden = wrap.querySelector('input[type="hidden"]');
        mountCombo(wrap, {
          options,
          selectedId: hidden.value || '',
          allLabel: `— sin ${singular} —`,
          onPick: (id) => { hidden.value = id; },
          onCreate: async (nm) => {
            const r = await repo.save({ name: nm });
            if (state.cache) state.cache[cacheCol] = [...(state.cache[cacheCol] || []), r];
            toast(`${singular[0].toUpperCase() + singular.slice(1)} "${nm}" creada`, 'success');
            return r;
          },
        });
      };
      mountFormCombo('category', [...(state.cache?.categories || [])], Categories, 'categories', 'categoría');
      mountFormCombo('subcategory', [...(state.cache?.subcats || [])], Subcategories, 'subcats', 'subcategoría');
      mountFormCombo('brand', [...(state.cache?.brands || [])], Brands, 'brands', 'marca');
      mountFormCombo('supplier', [...(state.cache?.suppliers || [])], Suppliers, 'suppliers', 'proveedor');

      // Live recompute de precio cuando cambia costo o %
      const costIn = form.elements.cost, pctIn = form.elements.margin_pct, priceIn = form.elements.price;
      const nz = (s) => parseNumAR(s) ?? 0; // tolerante a formato AR (1.234,56)
      // Precio calculado se redondea a la decena ($10); el usuario puede editarlo igual.
      const recalcPrice = () => priceIn.value = roundPrice(nz(costIn.value) * (1 + nz(pctIn.value)/100));
      const recalcPct = () => { if (nz(costIn.value) > 0) pctIn.value = ((nz(priceIn.value)/nz(costIn.value)-1)*100).toFixed(2); };
      costIn.addEventListener('input', recalcPrice);
      pctIn.addEventListener('input', recalcPrice);
      priceIn.addEventListener('input', recalcPct);

      // ----- Editor de variantes -----
      const hasVarChk = el.querySelector('#chk-has-variants');
      const variantEditor = el.querySelector('#variant-editor');
      const singleStock = el.querySelector('#single-stock-block');
      const variantTypeIn = el.querySelector('#variant-type');
      const variantRowsEl = el.querySelector('#variant-rows');
      try {
        const sug = P.variantSuggestions();
        el.querySelector('#variant-types-dl').innerHTML = (sug.types || []).map(t => `<option value="${escapeAttr(t)}"></option>`).join('');
        el.querySelector('#variant-values-dl').innerHTML = (sug.values || []).map(v => `<option value="${escapeAttr(v)}"></option>`).join('');
      } catch { /* sin sugerencias */ }
      const variantRows = [];
      if (isEdit && p?.has_variants && p?.variants?.length) {
        for (const v of p.variants) {
          variantRows.push({
            id: v.id, valor: Object.values(v.attributes || {})[0] || v.name || '',
            code: v.code || '', barcode: v.barcode || '', price: v.price_override ?? '',
            lomas: v.stocks?.br_lomas?.qty ?? 0, banf: v.stocks?.br_banfield?.qty ?? 0,
          });
        }
      }
      const drawVariantRows = () => {
        variantRowsEl.innerHTML = variantRows.map((r, i) => `
          <div class="grid grid-cols-[1fr_110px_140px_100px_90px_90px_32px] gap-2 items-center" data-vrow="${i}">
            <input data-vk="valor" list="variant-values-dl" class="ing-input !py-1" value="${escapeAttr(r.valor)}" placeholder="M" />
            <input data-vk="code" class="ing-input !py-1" value="${escapeAttr(r.code)}" />
            <input data-vk="barcode" class="ing-input !py-1" value="${escapeAttr(r.barcode)}" />
            <input data-vk="price" type="text" inputmode="decimal" class="ing-input !py-1" value="${r.price}" placeholder="opc" />
            <input data-vk="lomas" type="number" min="0" step="1" class="ing-input !py-1 text-center" value="${r.lomas}" />
            <input data-vk="banf" type="number" min="0" step="1" class="ing-input !py-1 text-center" value="${r.banf}" />
            <button type="button" data-vrm="${i}" class="text-red-500 font-bold">✕</button>
          </div>`).join('');
        variantRowsEl.querySelectorAll('[data-vrow]').forEach((row) => {
          const i = Number(row.dataset.vrow);
          row.querySelectorAll('[data-vk]').forEach((inp) => inp.addEventListener('input', (e) => { variantRows[i][inp.dataset.vk] = e.target.value; }));
        });
        variantRowsEl.querySelectorAll('[data-vrm]').forEach((b) => b.addEventListener('click', () => { variantRows.splice(Number(b.dataset.vrm), 1); drawVariantRows(); }));
      };
      drawVariantRows();
      el.querySelector('#add-variant-row')?.addEventListener('click', () => { variantRows.push({ valor: '', code: '', barcode: '', price: '', lomas: 0, banf: 0 }); drawVariantRows(); });
      const syncVariantVisibility = () => {
        const on = !!hasVarChk?.checked;
        variantEditor?.classList.toggle('hidden', !on);
        singleStock?.classList.toggle('hidden', on);
        if (on && variantRows.length === 0) { variantRows.push({ valor: '', code: '', barcode: '', price: '', lomas: 0, banf: 0 }); drawVariantRows(); }
      };
      hasVarChk?.addEventListener('change', syncVariantVisibility);
      syncVariantVisibility();

      // Toggle de la sección TN según el checkbox "Publicar en Tienda Nube".
      const tnSection = el.querySelector('#tn-section');
      const tnChk = el.querySelector('#chk-published-tn');
      const refreshTnSection = () => {
        if (!tnSection || !tnChk) return;
        tnSection.classList.toggle('hidden', !tnChk.checked);
      };
      tnChk?.addEventListener('change', refreshTnSection);

      // Toggle de la sección ML según el checkbox "Publicar en MercadoLibre" + predecir categoría.
      const mlSection = el.querySelector('#ml-section');
      const mlChk = form.elements.published_meli;
      mlChk?.addEventListener('change', () => { if (mlSection) mlSection.classList.toggle('hidden', !mlChk.checked); });
      el.querySelector('#ml-predict')?.addEventListener('click', async () => {
        const title = (form.elements.name.value || '').trim();
        if (!title) { toast('Poné el nombre del producto primero', 'warn'); return; }
        try {
          const { api } = await import('../core/api.js');
          const preds = await api('/api/integrations/ml/predict-category?title=' + encodeURIComponent(title));
          if (preds && preds[0]) { el.querySelector('#ml-category').value = preds[0].categoryId; toast('Categoría sugerida: ' + preds[0].categoryName, 'success'); }
          else toast('Sin sugerencia; cargá la categoría a mano', 'warn');
        } catch (e) { toast(e?.message || 'No se pudo predecir', 'error'); }
      });

      // Prefill del paquete con lo último usado (se recuerda para que publicar sea un-click).
      const MLPKG_KEY = 'ml_pkg_default';
      const pkgDefaults = (() => {
        try { return { ...{ weight: 500, height: 15, width: 20, length: 20, iva: '21' }, ...(JSON.parse(localStorage.getItem(MLPKG_KEY) || '{}')) }; }
        catch { return { weight: 500, height: 15, width: 20, length: 20, iva: '21' }; }
      })();
      const setIf = (sel, v) => { const n = el.querySelector(sel); if (n && v != null) n.value = v; };
      setIf('#ml-pkg-weight', pkgDefaults.weight); setIf('#ml-pkg-height', pkgDefaults.height);
      setIf('#ml-pkg-width', pkgDefaults.width); setIf('#ml-pkg-length', pkgDefaults.length); setIf('#ml-iva', pkgDefaults.iva);

      // Carga lazy de categorías de Tienda Nube (sólo si la sección está visible o se va a mostrar).
      let tnCategoriesLoaded = false;
      const selectedTnCats = new Set((p?.tn_category_ids || []).map(Number));
      const loadTnCategories = async () => {
        if (tnCategoriesLoaded) return;
        tnCategoriesLoaded = true;
        const box = el.querySelector('#tn-cats-box');
        if (!box) return;
        try {
          const { api } = await import('../core/api.js');
          const resp = await api('/api/tiendanube/categories');
          if (!resp?.connected) {
            box.innerHTML = '<div class="text-[#7d6c5c] italic p-2">Conectá Tienda Nube en Integraciones para listar categorías.</div>';
            return;
          }
          const list = resp.categories || [];
          if (list.length === 0) {
            box.innerHTML = '<div class="text-[#7d6c5c] italic p-2">Tu tienda no tiene categorías cargadas en Tienda Nube todavía.</div>';
            return;
          }

          // Lista plana ordenada alfabéticamente (natural, ignorando símbolos iniciales).
          // sortKey: trim + saca símbolos iniciales (+, –, *) así "+18" se ordena por "18".
          // Comparación con locale es-AR y numeric:true para que "3 a 5 años" < "12 a 17 años".
          const sortKey = (n) => String(n || '').trim().replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();
          const cmp = (a, b) => sortKey(a.name).localeCompare(sortKey(b.name), 'es', { numeric: true, sensitivity: 'base' });
          const sorted = [...list].sort(cmp);

          box.innerHTML = sorted.map((c) => {
            const nameLower = c.name.toLowerCase().replace(/"/g, '&quot;');
            return `
              <label class="cat-row flex items-center gap-2 py-0.5 px-1 cursor-pointer hover:bg-[#fff1e6] rounded" data-cat-name="${nameLower}">
                <input type="checkbox" data-tn-cat="${c.id}" ${selectedTnCats.has(c.id) ? 'checked' : ''} class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
                <span style="padding-left:${(c.level || 0) * 14}px">${escapeAttr(c.name)}</span>
              </label>
            `;
          }).join('');

          // Buscador: filtro simple por substring sobre el nombre.
          const searchInput = el.querySelector('#tn-cats-search');
          const applyFilter = (q) => {
            const rows = box.querySelectorAll('.cat-row');
            rows.forEach((r) => {
              const name = r.dataset.catName || '';
              r.classList.toggle('hidden', q && !name.includes(q));
            });
          };
          searchInput?.addEventListener('input', () => applyFilter(searchInput.value.trim().toLowerCase()));
        } catch (e) {
          console.warn('No se pudieron cargar categorías TN', e);
          box.innerHTML = '<div class="text-red-700 italic p-2">No se pudieron cargar categorías (¿backend offline?).</div>';
        }
      };
      // Si arrancamos con TN tildado, cargamos ya. Si no, cargamos cuando se tilde por primera vez.
      if (tnChk?.checked) loadTnCategories();
      tnChk?.addEventListener('change', () => { if (tnChk.checked) loadTnCategories(); });

      // ----- Imágenes -----
      // Estado: `savedImages` ya viven en backend ({id, url, position}). `pendingFiles`
      // son File objects pickeados localmente que se subirán DESPUÉS de crear el producto en backend.
      const savedImages = []; // {id, url}
      const pendingFiles = []; // File
      const objectUrls = new Map(); // File -> object URL (para revocar al cerrar)

      const renderImageThumbs = () => {
        const thumbs = el.querySelector('#tn-images-thumbs');
        if (!thumbs) return;
        const items = [
          ...savedImages.map((img) => ({ kind: 'saved', id: img.id, url: img.url })),
          ...pendingFiles.map((f) => {
            let u = objectUrls.get(f);
            if (!u) { u = URL.createObjectURL(f); objectUrls.set(f, u); }
            return { kind: 'pending', file: f, url: u };
          }),
        ];
        if (items.length === 0) {
          thumbs.innerHTML = '';
          return;
        }
        thumbs.innerHTML = items.map((it, idx) => `
          <div class="relative w-20 h-20 rounded-lg overflow-hidden border border-[#e3ceba] bg-[#fff1e6]" data-img-idx="${idx}">
            <img src="${it.url}" alt="" class="w-full h-full object-cover" />
            ${it.kind === 'pending' ? '<span class="absolute bottom-0 left-0 right-0 text-[10px] text-center bg-black/50 text-white py-0.5">pendiente</span>' : ''}
            <button type="button" data-img-del="${idx}" class="absolute top-0 right-0 w-5 h-5 bg-red-600 text-white rounded-full text-xs leading-none hover:bg-red-700" title="Eliminar">×</button>
          </div>
        `).join('');
        thumbs.querySelectorAll('[data-img-del]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const i = Number(btn.dataset.imgDel);
            const it = items[i];
            if (!it) return;
            if (it.kind === 'saved') {
              // Si el producto está vinculado a TN, borrar la foto acá también la quita de
              // Tienda Nube. Confirmamos para que no se pierda una foto de TN sin querer.
              if (p?.linked_tn) {
                const ok = await confirmModal({
                  title: 'Eliminar foto',
                  message: 'Este producto está vinculado a Tienda Nube. Si esta foto está publicada allá, también se va a quitar de Tienda Nube. ¿Eliminar igual?',
                  danger: true,
                  confirmLabel: 'Eliminar',
                });
                if (!ok) return;
              }
              try {
                const { api } = await import('../core/api.js');
                await api(`/api/images/${encodeURIComponent(it.id)}`, { method: 'DELETE' });
                const idx2 = savedImages.findIndex((x) => x.id === it.id);
                if (idx2 >= 0) savedImages.splice(idx2, 1);
              } catch (e) {
                console.warn('No se pudo borrar imagen', e);
                toast('No se pudo borrar la imagen', 'error');
                return;
              }
            } else {
              const idx2 = pendingFiles.indexOf(it.file);
              if (idx2 >= 0) pendingFiles.splice(idx2, 1);
              const u = objectUrls.get(it.file);
              if (u) { URL.revokeObjectURL(u); objectUrls.delete(it.file); }
            }
            renderImageThumbs();
          });
        });
      };

      // Si estamos editando un producto que ya existe en backend, traemos sus imágenes.
      const loadExistingImages = async () => {
        if (!isEdit) return;
        try {
          const { api } = await import('../core/api.js');
          const prod = await api(`/api/products/${encodeURIComponent(p.id)}`);
          for (const img of (prod?.images || [])) savedImages.push({ id: img.id, url: img.url });
          renderImageThumbs();
        } catch {
          // El producto puede no existir en backend todavía (nunca se publicó). Sin imágenes y listo.
        }
      };
      loadExistingImages();

      // File picker → si es edición e existe el producto en backend, subimos inmediatamente.
      // Si no, queueamos en pendingFiles para subir después del POST de creación.
      const imgInput = el.querySelector('#tn-image-input');
      imgInput?.addEventListener('change', async (ev) => {
        const files = Array.from(ev.target.files || []);
        ev.target.value = ''; // permite re-seleccionar el mismo archivo
        for (const f of files) {
          if (isEdit) {
            try {
              const { uploadFile } = await import('../core/api.js');
              const img = await uploadFile(`/api/products/${encodeURIComponent(p.id)}/images`, f);
              if (img?.id) savedImages.push({ id: img.id, url: img.url });
            } catch (e) {
              console.warn('Upload de imagen falló', e);
              toast(`No se pudo subir "${f.name}"`, 'error');
            }
          } else {
            pendingFiles.push(f);
          }
        }
        renderImageThumbs();
      });

      // Estado del lote
      const batch = [];

      // Toggle de modo (sólo en alta)
      let mode = 'single';
      const setMode = (m) => {
        mode = m;
        if (isEdit) return;
        const single = el.querySelector('#footer-single');
        const bMode  = el.querySelector('#footer-batch');
        const panel  = el.querySelector('#batch-panel');
        const keepWrap = el.querySelector('#keep-fields-wrapper');
        el.querySelectorAll('.mode-btn').forEach(b => {
          const active = b.dataset.mode === m;
          b.classList.toggle('bg-white', active);
          b.classList.toggle('text-[#d82f1e]', active);
          b.classList.toggle('shadow-sm', active);
          b.classList.toggle('text-[#7d6c5c]', !active);
        });
        if (m === 'batch') {
          single.classList.add('hidden');
          bMode.classList.remove('hidden');
          bMode.classList.add('flex');
          panel.classList.remove('hidden');
          if (keepWrap) { keepWrap.classList.remove('hidden'); keepWrap.classList.add('flex'); }
        } else {
          single.classList.remove('hidden');
          single.classList.add('flex');
          bMode.classList.add('hidden');
          bMode.classList.remove('flex');
          panel.classList.add('hidden');
          if (keepWrap) { keepWrap.classList.add('hidden'); keepWrap.classList.remove('flex'); }
        }
      };
      if (!isEdit) {
        el.querySelectorAll('.mode-btn').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
      }

      // Helpers
      const readForm = () => {
        const d = Object.fromEntries(new FormData(form).entries());
        d.published_meli = form.elements.published_meli.checked;
        d.published_tn = form.elements.published_tn.checked;
        // Campos de dinero: parsear tolerando formato argentino (1.234,56).
        for (const k of ['cost', 'price', 'margin_pct', 'promotional_price']) {
          if (d[k] !== undefined && d[k] !== '') d[k] = parseNumAR(d[k]) ?? 0;
        }
        const qtyLomas = Math.max(0, parseNumAR(d.stock_lomas) ?? 0);
        const qtyBanf  = Math.max(0, parseNumAR(d.stock_banfield) ?? 0);
        delete d.stock_lomas; delete d.stock_banfield;
        // Categorías TN seleccionadas (sólo importan si va a TN)
        const tnCatIds = Array.from(el.querySelectorAll('#tn-cats-box input[data-tn-cat]:checked'))
          .map((cb) => Number(cb.dataset.tnCat))
          .filter((n) => !Number.isNaN(n));
        d.tn_category_ids = tnCatIds;
        // Variantes (si el toggle está activo): un "tipo" + filas de valores.
        let variants = null;
        if (hasVarChk?.checked) {
          const type = (variantTypeIn?.value || '').trim() || 'Variante';
          variants = variantRows
            .filter((r) => String(r.valor).trim())
            .map((r) => ({
              id: r.id || null, type, valor: String(r.valor).trim(),
              code: (r.code || '').trim() || null, barcode: (r.barcode || '').trim() || null,
              price: r.price === '' || r.price == null ? null : Number(r.price),
              lomas: Math.max(0, Number(r.lomas) || 0), banf: Math.max(0, Number(r.banf) || 0),
            }));
        }
        return { d, qtyLomas, qtyBanf, variants };
      };

      const drainImages = async (saved) => {
        if (pendingFiles.length === 0) return;
        const { uploadFile } = await import('../core/api.js');
        for (const f of pendingFiles) {
          try {
            const img = await uploadFile(`/api/products/${encodeURIComponent(saved.id)}/images`, f);
            if (img?.id) savedImages.push({ id: img.id, url: img.url });
          } catch (err) {
            console.warn('Upload imagen falló', err);
            toast(`No se pudo subir "${f.name}"`, 'warn');
          }
        }
        pendingFiles.length = 0;
        renderImageThumbs();
      };

      // Publica el producto en Mercado Libre si "Publicar en MELI" está tildado. NO es fatal:
      // el producto ya quedó guardado; si ML rechaza (categoría/atributos), se avisa y listo.
      // Idempotente del lado del backend: si ya estaba publicado, no crea otra publicación.
      // Arma los atributos que aporta el form: dimensiones del paquete (ML las exige para el envío) + IVA.
      // El resto (foto de TN, marca, nombre de catálogo, family_name) lo completa el backend solo.
      const collectMlAttributes = () => {
        const n = (sel) => Math.max(1, Math.round(Number(el.querySelector(sel)?.value) || 0));
        const weight = n('#ml-pkg-weight'), height = n('#ml-pkg-height'), width = n('#ml-pkg-width'), length = n('#ml-pkg-length');
        const iva = (el.querySelector('#ml-iva')?.value || '21');
        // Recordar para la próxima (un-click real).
        try { localStorage.setItem('ml_pkg_default', JSON.stringify({ weight, height, width, length, iva })); } catch {}
        return [
          { id: 'SELLER_PACKAGE_WEIGHT', value_name: weight + ' g' },
          { id: 'SELLER_PACKAGE_HEIGHT', value_name: height + ' cm' },
          { id: 'SELLER_PACKAGE_WIDTH', value_name: width + ' cm' },
          { id: 'SELLER_PACKAGE_LENGTH', value_name: length + ' cm' },
          { id: 'VALUE_ADDED_TAX', value_name: iva + '%' },
        ];
      };

      // Pide al usuario los atributos que ML marcó obligatorios y no pudimos resolver, y reintenta.
      const renderMissing = (missing, retry) => {
        const box = el.querySelector('#ml-missing');
        if (!box) return;
        box.classList.remove('hidden');
        box.innerHTML = `<p class="text-xs font-bold text-[#b88700]">Mercado Libre pide completar estos datos:</p>` +
          missing.map((m, i) => {
            const opts = (m.values || []);
            const field = opts.length
              ? `<select data-mlattr="${m.id}" class="ing-input mt-1">${['<option value=""></option>'].concat(opts.map(v => `<option value="${escapeAttr(v.name)}">${escapeAttr(v.name)}</option>`)).join('')}</select>`
              : `<input data-mlattr="${m.id}" class="ing-input mt-1" />`;
            return `<label class="block"><span class="text-[10px] font-black text-[#7d6c5c] uppercase">${escapeAttr(m.name || m.id)}</span>${field}</label>`;
          }).join('') +
          `<button type="button" id="ml-retry" class="ing-btn !py-1.5 text-sm mt-1">Completar y publicar</button>`;
        box.querySelector('#ml-retry')?.addEventListener('click', () => {
          const extra = [...box.querySelectorAll('[data-mlattr]')]
            .map((n) => ({ id: n.getAttribute('data-mlattr'), value_name: (n.value || '').trim() }))
            .filter((a) => a.value_name);
          retry(extra);
        });
      };

      const maybePublishMl = async (saved, d) => {
        if (!d.published_meli || !saved?.id) return;
        const listingTypeId = el.querySelector('#ml-listing')?.value || 'gold_special';
        const condition = el.querySelector('#ml-condition')?.value || 'new';
        const categoryId = (el.querySelector('#ml-category')?.value || '').trim() || undefined;
        const { api } = await import('../core/api.js');
        const doPublish = async (extraAttrs = []) => {
          const attributes = [...collectMlAttributes(), ...extraAttrs];
          try {
            const res = await api('/api/integrations/ml/publish', { method: 'POST', body: { productId: saved.id, listingTypeId, condition, categoryId, attributes } });
            if (res?.alreadyLinked) toast('Ya estaba publicado en Mercado Libre', 'info');
            else if (res?.mode === 'fanout') toast(`Publicado en Mercado Libre: ${res.count} variante${res.count === 1 ? '' : 's'} ✓`, 'success');
            else toast('Publicado en Mercado Libre ✓', 'success');
            el.querySelector('#ml-missing')?.classList.add('hidden');
          } catch (err) {
            const body = err?.body || {};
            if (body.error === 'missing_attributes' && Array.isArray(body.missing) && body.missing.length) {
              toast('Mercado Libre pide algunos datos más (completalos abajo)', 'warn');
              renderMissing(body.missing, (filled) => doPublish([...extraAttrs, ...filled]));
              return;
            }
            if (body.error === 'no_picture') { toast('ML: ' + body.message, 'error'); return; }
            const det = body.details ? (typeof body.details === 'string' ? body.details : JSON.stringify(body.details)) : '';
            toast('Producto guardado, pero Mercado Libre lo rechazó: ' + (body.message || body.error || err?.message || 'error'), 'error');
            if (det) console.warn('[ML publish] detalle:', det);
          }
        };
        await doPublish();
      };

      const persistOne = async ({ d, qtyLomas, qtyBanf, variants }) => {
        if (!d.name?.trim()) { toast('Nombre requerido', 'error'); return null; }
        if (d.published_tn) {
          if ((Number(d.cost) || 0) <= 0) { toast('Para publicar en Tienda Nube el costo debe ser mayor a 0', 'error'); return null; }
          if ((Number(d.price) || 0) <= 0) { toast('Para publicar en Tienda Nube el precio debe ser mayor a 0', 'error'); return null; }
        }

        // --- Con variantes ---
        if (variants && variants.length) {
          if (!isEdit) {
            // Alta: createProduct con variants[] (cada una con su stock por sucursal).
            const saved = await P.save({ ...d, variants: variants.map((v) => ({
              name: v.valor, attributes: { [v.type]: v.valor }, code: v.code, barcode: v.barcode,
              price_override: parseNumAR(v.price), stocks: { br_lomas: v.lomas, br_banfield: v.banf },
            })) });
            await drainImages(saved);
            await maybePublishMl(saved, d);
            return saved;
          }
          // Edición: actualizar producto + diff de variantes (el backend sincroniza a TN solo).
          const saved = await P.save({ ...(p || {}), ...d });
          const formIds = new Set(variants.filter((v) => v.id).map((v) => v.id));
          for (const ev of (p?.variants || [])) {
            if (!formIds.has(ev.id)) {
              try { await P.removeVariant(ev.id); }
              catch { toast(`No se pudo borrar la variante "${ev.name}" (¿tiene ventas?)`, 'warn'); }
            }
          }
          for (const v of variants) {
            const attrs = { [v.type]: v.valor };
            let vid = v.id;
            if (vid) {
              await P.updateVariant(vid, { name: v.valor, attributes: attrs, code: v.code, barcode: v.barcode, priceOverride: parseNumAR(v.price) });
            } else {
              const nv = await P.createVariant({ productId: saved.id, name: v.valor, attributes: attrs, code: v.code, barcode: v.barcode, priceOverride: parseNumAR(v.price) });
              vid = nv?.id;
            }
            if (vid) {
              await P.setStock(saved.id, 'br_lomas',    { qty: v.lomas, variantId: vid, reason: 'Ajuste variante' });
              await P.setStock(saved.id, 'br_banfield', { qty: v.banf,  variantId: vid, reason: 'Ajuste variante' });
            }
          }
          await drainImages(saved);
          await maybePublishMl(saved, d);
          return saved;
        }

        // --- Producto simple (sin variantes) ---
        const saved = await P.save({ ...(p || {}), ...d });
        await P.setStock(saved.id, 'br_lomas',    { qty: qtyLomas, reason: isEdit ? 'Ajuste desde inventario' : 'Stock inicial' });
        await P.setStock(saved.id, 'br_banfield', { qty: qtyBanf,  reason: isEdit ? 'Ajuste desde inventario' : 'Stock inicial' });
        await drainImages(saved);
        await maybePublishMl(saved, d);
        return saved;
      };

      const resetForBatch = (keepFields) => {
        form.elements.name.value = '';
        form.elements.code.value = '';
        form.elements.cost.value = 0;
        form.elements.margin_pct.value = 0;
        form.elements.price.value = 0;
        form.elements.stock_lomas.value = 0;
        form.elements.stock_banfield.value = 0;
        // Variantes: limpiar valores cargados (mantener el "tipo" sticky para el lote).
        variantRows.length = 0;
        drawVariantRows();
        if (hasVarChk?.checked) { variantRows.push({ valor: '', code: '', barcode: '', price: '', lomas: 0, banf: 0 }); drawVariantRows(); }
        // En lote, dejamos sticky los checkboxes de publicación: si querés publicar
        // todo el lote a TN/MELI tildás una vez y queda. Desactivá manualmente para excepciones.
        // Limpiamos los campos específicos del producto que NO son categorización.
        const clearIfPresent = (name) => { const e = form.elements[name]; if (e) e.value = ''; };
        ['description', 'promotional_price', 'weight', 'width', 'height', 'depth',
         'seo_title', 'seo_description', 'handle', 'video_url'].forEach(clearIfPresent);
        // Limpiamos imágenes (las del producto anterior ya están subidas a backend con su ID).
        savedImages.length = 0;
        for (const u of objectUrls.values()) URL.revokeObjectURL(u);
        objectUrls.clear();
        pendingFiles.length = 0;
        renderImageThumbs();
        // Categorías TN: el checkbox "Mantener categorías de Tienda Nube" controla
        // si las dejamos tildadas para el siguiente o las destildamos todas.
        const keepTnCats = el.querySelector('#keep-tn-cats')?.checked ?? true;
        if (!keepTnCats) {
          el.querySelectorAll('#tn-cats-box input[data-tn-cat]:checked').forEach((cb) => { cb.checked = false; });
        }
        if (!keepFields) {
          form.elements.category_id.value = '';
          form.elements.brand_id.value = '';
          form.elements.supplier_id.value = '';
          form.elements.subcategory_id.value = '';
          form.querySelectorAll('.combo-form-display').forEach((i) => { i.value = ''; });
        }
        setTimeout(() => form.elements.name.focus(), 30);
      };

      const renderBatchList = () => {
        const listEl = el.querySelector('#batch-list');
        const countEl = el.querySelector('#batch-count');
        if (!listEl) return;
        countEl.textContent = String(batch.length);
        if (batch.length === 0) {
          listEl.innerHTML = '<div class="text-[#7d6c5c] italic">Sin productos cargados aún</div>';
          return;
        }
        listEl.innerHTML = `
          <div class="max-h-48 overflow-auto rounded-xl border border-[#e3ceba] bg-white">
            <table class="w-full text-sm">
              <thead><tr class="bg-[#fff1e6] text-[#7d6c5c]">
                <th class="text-left py-2 px-3 w-8">#</th>
                <th class="text-left py-2 px-3">Nombre</th>
                <th class="text-right py-2 px-3">Costo</th>
                <th class="text-right py-2 px-3">Precio</th>
                <th class="text-center py-2 px-3">TN</th>
              </tr></thead>
              <tbody>
                ${batch.map((b, i) => `
                  <tr class="border-t border-[#fff1e6]">
                    <td class="py-2 px-3 text-[#7d6c5c]">${i+1}</td>
                    <td class="py-2 px-3 font-bold">${b.name}</td>
                    <td class="py-2 px-3 text-right">${money(b.cost)}</td>
                    <td class="py-2 px-3 text-right font-bold">${money(b.price)}</td>
                    <td class="py-2 px-3 text-center">${b.tn ? '<span class="text-[#d82f1e] font-black">✓</span>' : '<span class="text-[#7d6c5c]">—</span>'}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`;
      };

      // ----- Mantener todos los datos -----
      const keepAllChk = el.querySelector('#keep-all');
      const blankVariantRow = () => ({ valor: '', code: '', barcode: '', price: '', lomas: 0, banf: 0 });
      // Foto de lo cargado en el formulario (sin código, códigos de barras ni fotos).
      const snapshotForm = () => {
        const values = Object.fromEntries(new FormData(form).entries());
        delete values.code; delete values.published_meli; delete values.published_tn;
        return {
          values,
          published_meli: form.elements.published_meli.checked,
          published_tn: form.elements.published_tn.checked,
          hasVariants: !!hasVarChk?.checked,
          variantType: variantTypeIn?.value || '',
          variantRows: variantRows.filter((r) => String(r.valor).trim())
            .map((r) => ({ valor: r.valor, price: r.price ?? '', lomas: r.lomas || 0, banf: r.banf || 0 })),
          tnCats: Array.from(el.querySelectorAll('#tn-cats-box input[data-tn-cat]:checked')).map((cb) => Number(cb.dataset.tnCat)),
          ml: {
            listing: el.querySelector('#ml-listing')?.value || '',
            condition: el.querySelector('#ml-condition')?.value || '',
            category: el.querySelector('#ml-category')?.value || '',
          },
        };
      };
      const rememberDraft = (snap) => {
        try {
          if (keepAllChk?.checked) localStorage.setItem(KEEP_DRAFT_KEY, JSON.stringify(snap));
          else localStorage.removeItem(KEEP_DRAFT_KEY);
        } catch { /* sin storage: no se recuerda */ }
      };
      const setChk = (chk, on) => {
        if (chk && chk.checked !== !!on) { chk.checked = !!on; chk.dispatchEvent(new Event('change', { bubbles: true })); }
      };
      const applyKeptDraft = (d) => {
        for (const [k, v] of Object.entries(d.values || {})) {
          const e = form.elements[k];
          if (e && e.type !== 'checkbox' && 'value' in e) e.value = v;
        }
        form.elements.code.value = ''; // el código es único: siempre nuevo
        for (const id of (d.tnCats || [])) selectedTnCats.add(Number(id));
        setChk(form.elements.published_tn, d.published_tn);
        setChk(form.elements.published_meli, d.published_meli);
        el.querySelectorAll('#tn-cats-box input[data-tn-cat]').forEach((cb) => { cb.checked = selectedTnCats.has(Number(cb.dataset.tnCat)); });
        const setVal = (sel, v) => { const n = el.querySelector(sel); if (n && v) n.value = v; };
        setVal('#ml-listing', d.ml?.listing); setVal('#ml-condition', d.ml?.condition); setVal('#ml-category', d.ml?.category);
        if (hasVarChk && d.hasVariants) {
          setChk(hasVarChk, true);
          if (variantTypeIn) variantTypeIn.value = d.variantType || '';
          variantRows.length = 0;
          for (const r of (d.variantRows || [])) variantRows.push({ ...blankVariantRow(), valor: r.valor, price: r.price ?? '', lomas: r.lomas || 0, banf: r.banf || 0 });
          if (!variantRows.length) variantRows.push(blankVariantRow());
          drawVariantRows();
        }
        setTimeout(() => { form.elements.name.focus(); form.elements.name.select?.(); }, 60);
      };
      // En lote, con "mantener todo": queda TODO como está y solo se limpia lo que no se puede
      // repetir (código, códigos de barras de variantes y fotos).
      const resetKeepingAll = () => {
        form.elements.code.value = '';
        const kept = variantRows.map((r) => ({ ...blankVariantRow(), valor: r.valor, price: r.price ?? '', lomas: r.lomas || 0, banf: r.banf || 0 }));
        variantRows.length = 0; variantRows.push(...kept);
        drawVariantRows();
        savedImages.length = 0;
        for (const u of objectUrls.values()) URL.revokeObjectURL(u);
        objectUrls.clear();
        pendingFiles.length = 0;
        renderImageThumbs();
        setTimeout(() => { form.elements.name.focus(); form.elements.name.select?.(); }, 30);
      };
      if (keepAllChk) {
        keepAllChk.checked = keepAllOn();
        keepAllChk.addEventListener('change', () => {
          try {
            localStorage.setItem(KEEP_ALL_KEY, keepAllChk.checked ? '1' : '0');
            if (!keepAllChk.checked) localStorage.removeItem(KEEP_DRAFT_KEY);
          } catch { /* sin storage */ }
        });
      }
      if (keptDraft) {
        applyKeptDraft(keptDraft);
        toast('Se cargaron los datos del producto anterior', 'info');
      }

      // Acciones modo "single"
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
      el.querySelector('[data-act="save"]').addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const payload = readForm();
          const snap = isEdit ? null : snapshotForm();
          const saved = await persistOne(payload);
          if (!saved) return;
          if (snap) rememberDraft(snap);
          toast(isEdit ? 'Actualizado' : 'Creado', 'success');
          close(saved);
          renderProducts(container);
        } catch (e) {
          toast(e?.message || 'No se pudo guardar el producto', 'error');
        } finally {
          btn.disabled = false;
        }
      });

      // Acciones modo "batch"
      if (!isEdit) {
        el.querySelector('[data-act="cancel-batch"]').addEventListener('click', () => {
          if (batch.length === 0) return close(null);
          confirmModal({ title: 'Cancelar lote', message: `Ya cargaste ${batch.length} producto(s). ¿Salir sin más cambios? (los ya cargados se mantienen)`, confirmLabel: 'Salir' })
            .then(ok => { if (ok) { close({ batch }); renderProducts(container); } });
        });
        el.querySelector('[data-act="save-and-continue"]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          if (btn.disabled) return;
          btn.disabled = true;
          try {
            const payload = readForm();
            const snap = snapshotForm();
            const saved = await persistOne(payload);
            if (!saved) return;
            rememberDraft(snap);
            batch.push({
              id: saved.id, name: saved.name, code: saved.code,
              cost: saved.cost, price: saved.price,
              stockLomas: payload.qtyLomas, stockBanf: payload.qtyBanf,
              tn: !!payload.d.published_tn,
            });
            toast(`Agregado al lote (${batch.length})`, 'success');
            renderBatchList();
            if (keepAllChk?.checked) {
              resetKeepingAll();
            } else {
              const keep = el.querySelector('#keep-fields')?.checked ?? true;
              resetForBatch(keep);
            }
          } catch (e) {
            // Sin esto, un error del backend (p. ej. código duplicado) dejaba la UI
            // "trabada" sin feedback. Mostramos el motivo y liberamos el botón.
            toast(e?.message || 'No se pudo agregar el producto', 'error');
          } finally {
            btn.disabled = false;
          }
        });
        el.querySelector('[data-act="finish-batch"]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          if (btn.disabled) return;
          btn.disabled = true;
          try {
            // Si el formulario tiene un nombre cargado, intentamos guardarlo también antes de cerrar.
            if (form.elements.name.value.trim()) {
              const payload = readForm();
              const snap = snapshotForm();
              const saved = await persistOne(payload);
              if (saved) {
                rememberDraft(snap);
                batch.push({
                  id: saved.id, name: saved.name, code: saved.code, price: saved.price,
                  stockLomas: payload.qtyLomas, stockBanf: payload.qtyBanf,
                  tn: !!payload.d.published_tn,
                });
              } else {
                // El último producto no se pudo guardar: no cerramos, dejamos que corrija.
                return;
              }
            }
            if (batch.length === 0) { toast('No agregaste ningún producto', 'warn'); return; }
            toast(`Lote terminado: ${batch.length} producto(s) creado(s)`, 'success');
            close({ batch });
            renderProducts(container);
          } catch (e) {
            toast(e?.message || 'No se pudo terminar el lote', 'error');
          } finally {
            btn.disabled = false;
          }
        });
      }
    },
  });
}

// Modal: actualización masiva de costos por Excel (match por barcode o código interno).
async function openBulkCostModal(container) {
  if (typeof XLSX === 'undefined') { toast('No se pudo cargar el lector de Excel', 'error'); return; }
  let rows = []; // [{code, cost}] según el mapeo elegido
  await openModal({
    title: 'Actualizar costos por Excel',
    size: 'lg',
    bodyHTML: `
      <p class="text-sm text-[#7d6c5c] mb-3">Subí un Excel/CSV con una columna de <b>código</b> (de barra o interno) y una de <b>costo nuevo</b>. Matcheamos por código de barra o código interno (anda aunque el barcode haya cambiado). En los que matchean actualizamos el costo, recalculamos el precio por el margen actual y sincronizamos a Tienda Nube. Los que no están en el sistema se omiten y te los listamos.</p>
      <input id="bc-file" type="file" accept=".xlsx,.xls,.csv" class="ing-input w-full" />
      <div id="bc-map" class="mt-3 hidden grid grid-cols-2 gap-3"></div>
      <div id="bc-preview" class="mt-4"></div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="close">Cerrar</button>
                 <button class="ing-btn-primary hidden" data-act="apply"><span class="material-symbols-outlined text-sm align-middle">save</span> Aplicar cambios</button>`,
    onOpen: (el, close) => {
      el.querySelector('[data-act="close"]').addEventListener('click', () => close(null));
      const fileIn = el.querySelector('#bc-file');
      const mapEl = el.querySelector('#bc-map');
      const prevEl = el.querySelector('#bc-preview');
      const applyBtn = el.querySelector('[data-act="apply"]');
      let headers = [], data = [], colCode = '', colCost = '', lastPreview = null;

      const parseNum = (v) => {
        if (v == null) return NaN;
        let s = String(v).trim().replace(/[^0-9,.-]/g, '');
        if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
        else if (s.includes(',')) s = s.replace(',', '.');
        return Number(s);
      };

      const renderPreview = (res) => {
        lastPreview = res;
        const m = res.matched || [], u = res.unmatched || [];
        const body = m.slice(0, 200).map(x => `
          <tr><td class="font-mono text-xs">${esc(x.code)}</td><td>${esc(x.name)}</td>
          <td class="text-right">${money(x.oldCost)}</td><td class="text-right font-bold">${money(x.newCost)}</td>
          <td class="text-right">${money(x.oldPrice)}</td><td class="text-right font-bold text-[#d82f1e]">${money(x.newPrice)}</td></tr>`).join('');
        prevEl.innerHTML = `
          <div class="flex gap-4 text-sm mb-2">
            <span class="font-bold text-green-700">${m.length} a actualizar</span>
            <span class="font-bold text-[#7d6c5c]">${u.length} sin match (se omiten)</span>
          </div>
          <div class="max-h-[38vh] overflow-auto border border-[#fff1e6] rounded-xl">
            <table class="ing-table w-full text-sm"><thead><tr>
              <th>Código</th><th>Producto</th><th class="text-right">Costo ant.</th><th class="text-right">Costo nuevo</th><th class="text-right">Precio ant.</th><th class="text-right">Precio nuevo</th>
            </tr></thead><tbody>${body || '<tr><td colspan="6" class="text-center p-3 text-[#7d6c5c]">Ninguno matchea</td></tr>'}</tbody></table>
          </div>
          ${m.length > 200 ? `<p class="text-xs text-[#7d6c5c] mt-1">Mostrando 200 de ${m.length}.</p>` : ''}
          ${u.length ? `<details class="mt-2"><summary class="text-sm font-bold cursor-pointer">Ver ${u.length} sin match</summary>
            <div class="max-h-40 overflow-auto text-xs font-mono mt-1 text-[#7d6c5c]">${u.map(x => esc(x.code) + (x.reason === 'costo inválido' ? ' (costo inválido)' : '')).join('<br>')}</div></details>` : ''}`;
        applyBtn.classList.toggle('hidden', m.length === 0);
      };

      const runPreview = async () => {
        if (!colCode || !colCost) return;
        rows = data.map(r => ({ code: String(r[colCode] ?? '').trim(), cost: parseNum(r[colCost]) })).filter(r => r.code);
        if (!rows.length) { prevEl.innerHTML = '<p class="text-sm text-red-600">No se detectaron filas con código.</p>'; applyBtn.classList.add('hidden'); return; }
        prevEl.innerHTML = '<p class="text-sm text-[#7d6c5c]">Analizando…</p>';
        try { renderPreview(await P.bulkCostPreview(rows)); }
        catch (e) { prevEl.innerHTML = `<p class="text-sm text-red-600">Error: ${esc(e.message || 'no se pudo analizar')}</p>`; }
      };

      const detect = () => {
        const low = headers.map(h => String(h).toLowerCase());
        const findCol = (keys) => { const i = low.findIndex(h => keys.some(k => h.includes(k))); return i >= 0 ? headers[i] : ''; };
        colCode = findCol(['barra', 'barcode', 'ean', 'codigo', 'código', 'cod', 'sku']);
        colCost = findCol(['costo', 'cost']);
        const opts = (sel) => headers.map(h => `<option value="${escapeAttr(h)}" ${h === sel ? 'selected' : ''}>${esc(h)}</option>`).join('');
        mapEl.innerHTML = `
          <label class="block text-sm"><span class="text-xs font-bold text-[#7d6c5c]">Columna de código</span>
            <select id="bc-col-code" class="ing-input w-full mt-1">${opts(colCode)}</select></label>
          <label class="block text-sm"><span class="text-xs font-bold text-[#7d6c5c]">Columna de costo</span>
            <select id="bc-col-cost" class="ing-input w-full mt-1">${opts(colCost)}</select></label>`;
        mapEl.classList.remove('hidden');
        mapEl.querySelector('#bc-col-code').addEventListener('change', e => { colCode = e.target.value; runPreview(); });
        mapEl.querySelector('#bc-col-cost').addEventListener('change', e => { colCost = e.target.value; runPreview(); });
      };

      // Cantidad de filas de una hoja (por su rango), para elegir la hoja "principal".
      const rowCount = (ws) => { try { return XLSX.utils.decode_range(ws['!ref']).e.r; } catch { return 0; } };
      // Encuentra la fila de encabezados aunque arriba haya título/logo/notas. Busca en las
      // primeras filas una que tenga una celda de "código" y otra de costo/precio; si no, la
      // fila con más celdas de texto.
      const H_CODE = ['codigo', 'código', 'cod', 'barra', 'barcode', 'ean', 'sku'];
      const H_COSTPRICE = ['costo', 'cost', 'precio', 'pvp', 'importe'];
      const findHeaderRow = (aoa) => {
        const limit = Math.min(aoa.length, 25);
        for (let i = 0; i < limit; i++) {
          const cells = (aoa[i] || []).map(c => String(c).toLowerCase());
          const hasCode = cells.some(c => H_CODE.some(k => c.includes(k)));
          const hasCP = cells.some(c => H_COSTPRICE.some(k => c.includes(k)));
          if (hasCode && hasCP) return i;
        }
        let best = -1, bestScore = 1;
        for (let i = 0; i < limit; i++) {
          const score = (aoa[i] || []).filter(c => String(c).trim() !== '' && isNaN(Number(c))).length;
          if (score > bestScore) { bestScore = score; best = i; }
        }
        return best;
      };

      fileIn.addEventListener('change', async () => {
        const file = fileIn.files?.[0]; if (!file) return;
        prevEl.innerHTML = '<p class="text-sm text-[#7d6c5c]">Leyendo archivo…</p>';
        let wb;
        try { wb = XLSX.read(await file.arrayBuffer(), { type: 'array' }); }
        catch (err) { console.warn('[bulkcost] XLSX.read', err); prevEl.innerHTML = '<p class="text-sm text-red-600">No se pudo abrir el archivo. ¿Está dañado o protegido con contraseña? Probá "Guardar como" un .xlsx nuevo o exportá a CSV.</p>'; return; }
        try {
          // Hoja con más filas (las listas suelen tener una hoja principal y otra resumen).
          const sheetName = wb.SheetNames.slice().sort((a, b) => rowCount(wb.Sheets[b]) - rowCount(wb.Sheets[a]))[0] || wb.SheetNames[0];
          const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '', blankrows: false });
          const hi = findHeaderRow(aoa);
          if (hi < 0) { prevEl.innerHTML = '<p class="text-sm text-red-600">No encontramos los encabezados (una columna de código y otra de costo o precio). Revisá el archivo.</p>'; return; }
          // Encabezados de esa fila (celdas vacías → "Columna N"; duplicados → se numeran).
          const seen = {};
          headers = (aoa[hi] || []).map((h, i) => {
            let name = String(h).trim() || `Columna ${i + 1}`;
            if (seen[name]) { seen[name]++; name = `${name} (${seen[name]})`; } else seen[name] = 1;
            return name;
          });
          data = aoa.slice(hi + 1)
            .filter(r => (r || []).some(c => String(c).trim() !== ''))
            .map(r => { const o = {}; headers.forEach((h, i) => { o[h] = r[i] ?? ''; }); return o; });
          if (!data.length) { prevEl.innerHTML = '<p class="text-sm text-red-600">No hay filas de datos debajo de los encabezados.</p>'; return; }
          prevEl.innerHTML = '';
          detect();
          runPreview();
        } catch (err) { console.warn('[bulkcost] parse', err); prevEl.innerHTML = '<p class="text-sm text-red-600">No se pudo interpretar el contenido del archivo.</p>'; }
      });

      applyBtn.addEventListener('click', async () => {
        if (!rows.length || applyBtn.disabled) return;
        const n = lastPreview?.matched?.length || 0;
        if (!(await confirmModal({ title: 'Aplicar cambios', message: `Se van a actualizar ${n} productos (costo + precio por margen) y sincronizar los precios a Tienda Nube. ¿Continuar?`, confirmLabel: 'Aplicar' }))) return;
        applyBtn.disabled = true; applyBtn.textContent = 'Aplicando…';
        try {
          const res = await P.bulkCostApply(rows);
          const upd = (res.updated || []).map(x => ({ Codigo: x.code, Producto: x.name, Costo_anterior: x.oldCost, Costo_nuevo: x.newCost, Precio_anterior: x.oldPrice, Precio_nuevo: x.newPrice, Margen_pct: x.marginPct }));
          const un = (res.unmatched || []).map(x => ({ Codigo: x.code, Costo: x.cost, Motivo: x.reason }));
          const err = (res.errors || []).map(x => ({ Codigo: x.code, Producto: x.name, Error: x.error }));
          const sheets = [{ name: 'Actualizados', rows: upd }, { name: 'Sin match', rows: un }];
          if (err.length) sheets.push({ name: 'Errores', rows: err });
          exportToXLSX({ filename: `costos_actualizados_${new Date().toISOString().slice(0, 10)}.xlsx`, sheets });
          toast(`Actualizados: ${res.updated?.length || 0} · Sin match: ${res.unmatched?.length || 0}${err.length ? ` · Errores: ${err.length}` : ''}`, err.length ? 'warn' : 'success');
          close(true);
          await renderProducts(container);
        } catch (e) {
          toast('Error al aplicar: ' + (e.message || ''), 'error');
          applyBtn.disabled = false; applyBtn.innerHTML = '<span class="material-symbols-outlined text-sm align-middle">save</span> Aplicar cambios';
        }
      });
    },
  });
}

// Modal para vincular un producto del sistema con uno de Tienda Nube (busca en el catálogo TN).
async function openTnLinkModal(product, container) {
  await openModal({
    title: `Vincular con Tienda Nube · ${product.name}`,
    size: 'lg',
    bodyHTML: `
      <input id="tnl-q" class="ing-input w-full mb-2" placeholder="Escribí el nombre del producto en Tienda Nube…" />
      <div id="tnl-list" class="max-h-[55vh] overflow-auto border border-[#fff1e6] rounded-xl divide-y divide-[#fff1e6]"><div class="p-4 text-center text-[#7d6c5c]">Escribí para buscar en Tienda Nube.</div></div>
      <p class="text-xs text-[#7d6c5c] mt-2">Buscá por nombre y elegí el producto de TN que corresponde. Después te preguntamos con qué datos quedarte (los de TN o los del sistema). El stock se sincroniza automáticamente.</p>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="close">Cerrar</button>`,
    onOpen: async (el, close) => {
      el.querySelector('[data-act="close"]').addEventListener('click', () => close(null));
      const listEl = el.querySelector('#tnl-list');
      const bind = (rows) => {
        listEl.innerHTML = rows.length ? rows.map(r => `
          <button data-tnp="${r.tnProductId}" data-tnv="${r.tnVariantId}" data-name="${escapeAttr(r.name)}" class="w-full flex items-center justify-between gap-3 px-3 py-2 hover:bg-[#fff8f4] text-left">
            <div class="min-w-0"><div class="font-bold text-sm break-words leading-tight">${escapeAttr(r.name)}</div><div class="text-xs text-[#7d6c5c] font-mono">${escapeAttr(r.barcode || r.sku || '')}${r.isVariant ? ' · (con variantes)' : ''}</div></div>
            <div class="font-bold text-[#d82f1e] whitespace-nowrap">${r.price ? ('$' + r.price) : ''}</div>
          </button>`).join('') : '<div class="p-4 text-center text-[#7d6c5c]">Sin resultados</div>';
        listEl.querySelectorAll('[data-tnp]').forEach(btn => btn.addEventListener('click', async () => {
          const tnName = btn.dataset.name || 'el producto de Tienda Nube';
          // Preguntar con qué datos quedarse antes de enlazar.
          const dataSource = await askTnDataDirection(product.name, tnName);
          if (!dataSource) return; // canceló → sigue en el picker
          try {
            const r = await P.relinkTn(product.id, btn.dataset.tnp, btn.dataset.tnv || undefined, dataSource);
            const detalle = dataSource === 'tn' ? 'datos tomados de Tienda Nube' : 'nombre/descripción/precio del sistema publicados en TN';
            const nvar = r?.linked || 1;
            toast(`Vinculado${nvar > 1 ? ` (${nvar} variantes)` : ''} — ${detalle}`, 'success');
            close(true); renderProducts(container);
          } catch (e) { toast('No se pudo vincular: ' + (e.message || ''), 'error'); }
        }));
      };
      let seq = 0;
      const search = async (q) => {
        const term = (q || '').trim();
        if (term.length < 2) { listEl.innerHTML = '<div class="p-4 text-center text-[#7d6c5c]">Escribí al menos 2 letras para buscar.</div>'; return; }
        const mine = ++seq;
        listEl.innerHTML = '<div class="p-4 text-center text-[#7d6c5c]">Buscando en Tienda Nube…</div>';
        try {
          const rows = await P.searchTnCatalog(term);
          if (mine !== seq) return; // llegó una búsqueda más nueva → descartar esta
          bind(rows);
        } catch {
          if (mine !== seq) return;
          listEl.innerHTML = '<div class="p-4 text-center text-red-600">No se pudo buscar en TN (¿conectada?).</div>';
        }
      };
      const qIn = el.querySelector('#tnl-q');
      let deb;
      qIn.addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(() => search(qIn.value), 350); });
      qIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(deb); search(qIn.value); } });
      // Arranca buscando por el nombre del producto del sistema (match probable), editable.
      qIn.value = (product.name || '').trim();
      qIn.focus(); qIn.select();
      search(qIn.value);
    },
  });
}

// Pregunta con qué datos quedarse al (re)enlazar. Devuelve 'tn' | 'system' | null.
function askTnDataDirection(systemName, tnName) {
  return openModal({
    title: '¿Con qué datos me quedo?',
    size: 'sm',
    bodyHTML: `
      <p class="text-sm text-[#7d6c5c] mb-3">Vas a enlazar <b>${escapeAttr(systemName)}</b> con <b>${escapeAttr(tnName)}</b>. Elegí qué datos deben prevalecer:</p>
      <div class="space-y-2">
        <button data-dir="tn" class="w-full flex items-center gap-3 px-3 py-3 border border-[#e3ceba] rounded-xl hover:border-[#d82f1e] hover:bg-[#fff8f4] text-left">
          <span class="material-symbols-outlined text-[#2563eb]">cloud_download</span>
          <span><span class="font-bold block text-sm">Datos de Tienda Nube</span><span class="text-xs text-[#7d6c5c]">El sistema reemplaza su <b>descripción y precio</b> por los de TN</span></span>
        </button>
        <button data-dir="system" class="w-full flex items-center gap-3 px-3 py-3 border border-[#e3ceba] rounded-xl hover:border-[#d82f1e] hover:bg-[#fff8f4] text-left">
          <span class="material-symbols-outlined text-[#d82f1e]">cloud_upload</span>
          <span><span class="font-bold block text-sm">Datos del sistema</span><span class="text-xs text-[#7d6c5c]">Se publican en TN el <b>nombre, la descripción y el precio</b> del sistema</span></span>
        </button>
      </div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button>`,
    onOpen: (el, close) => {
      el.querySelector('[data-dir="tn"]').addEventListener('click', () => close('tn'));
      el.querySelector('[data-dir="system"]').addEventListener('click', () => close('system'));
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
    },
  });
}

function openColumnsModal(cols, container) {
  const body = `
    <div class="space-y-2">
      ${cols.map(c => `
        <label class="flex items-center gap-3 p-2 hover:bg-[#fff1e6] rounded-xl cursor-pointer">
          <input type="checkbox" data-col="${c.id}" ${state.visibleCols.has(c.id)?'checked':''} class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
          <span class="font-semibold">${c.label}</span>
        </label>
      `).join('')}
    </div>
  `;
  openModal({
    title: 'Mostrar / ocultar columnas',
    bodyHTML: body,
    footerHTML: `<button class="ing-btn-primary" data-act="ok">Aplicar</button>`,
    size: 'sm',
    onOpen: (el, close) => {
      el.querySelector('[data-act="ok"]').addEventListener('click', () => {
        state.visibleCols = new Set(Array.from(el.querySelectorAll('[data-col]:checked')).map(x => x.dataset.col));
        close(true);
        renderProducts(container);
      });
    },
  });
}

// Publica (flag=true) o cierra (flag=false) en Mercado Libre los productos seleccionados.
// Publicar abre la ventana con el progreso uno por uno; ambas piden confirmación.
async function bulkSetMeli(flag, container) {
  const picked = [];
  for (const id of state.selected) { const p = await P.byId(id); if (p) picked.push(p); }
  if (!picked.length) return;
  const changed = flag ? await openMlPublishModal(picked) : await bulkUnpublishMl(picked);
  if (changed) state.selected.clear();
  renderProducts(container);
}

async function bulkPricePct(container) {
  const pctStr = prompt('Ajuste % a aplicar sobre el PRECIO (ej: 10 para +10%, -5 para -5%)');
  if (pctStr === null) return;
  const pct = Number(pctStr);
  if (Number.isNaN(pct)) { toast('Valor inválido', 'error'); return; }
  for (const id of state.selected) {
    const p = await P.byId(id);
    if (!p) continue;
    p.price = +(p.price * (1 + pct / 100)).toFixed(2);
    if (p.cost > 0) p.margin_pct = +((p.price / p.cost - 1) * 100).toFixed(2);
    await P.save(p);
  }
  toast(`${state.selected.size} precios actualizados`, 'success');
  state.selected.clear();
  renderProducts(container);
}

// Setea el precio promocional de TN = precio normal − X% (por producto).
// Ese promo se publica en Tienda Nube; el POS siempre cobra el precio normal.
async function bulkPromoPct(container) {
  const pctStr = prompt('Descuento % sobre el PRECIO para la promo de Tienda Nube (ej: 10 = precio −10%).\nPoné 0 para QUITAR la promo.');
  if (pctStr === null) return;
  // Tolerante: acepta "10", "10%", "-10", "10 %" y coma decimal ("10,5"). Toma el valor absoluto.
  const pct = Math.abs(Number(String(pctStr).trim().replace('%', '').replace(',', '.').replace(/\s+/g, '')));
  if (!Number.isFinite(pct) || pct >= 100) { toast('Valor inválido (0 a 99)', 'error'); return; }
  let done = 0;
  for (const id of state.selected) {
    const p = await P.byId(id);
    if (!p) continue;
    p.promotional_price = pct === 0 ? null : +(Number(p.price) * (1 - pct / 100)).toFixed(2);
    await P.save(p);
    done++;
  }
  toast(pct === 0 ? `Promo quitada en ${done} producto(s)` : `Promo = precio −${pct}% en ${done} producto(s)`, 'success');
  state.selected.clear();
  renderProducts(container);
}

// Historial de movimientos de stock de un producto (ventas, compras, ajustes,
// transferencias, devoluciones) con saldo por sucursal.
async function openMovements(productId) {
  const BR = { br_lomas: 'Lomas', br_banfield: 'Banfield' };
  const brName = (id) => BR[id] || String(id || '').replace('br_', '');
  const chip = { venta: 'bg-red-50 text-red-600', compra: 'bg-green-50 text-green-700', ajuste: 'bg-amber-50 text-amber-700', transferencia: 'bg-[#eaf3ff] text-[#2563eb]', devolucion: 'bg-indigo-50 text-indigo-700' };
  const label = { venta: 'Venta', compra: 'Compra', ajuste: 'Ajuste', transferencia: 'Transfer.', devolucion: 'Devol.' };
  await openModal({
    title: 'Historial de movimientos',
    size: 'xl',
    bodyHTML: `<div id="mov-body" class="text-sm text-[#7d6c5c]">Cargando…</div>`,
    footerHTML: `<button class="ing-btn-primary" data-act="ok">Cerrar</button>`,
    onOpen: async (el, close) => {
      el.querySelector('[data-act="ok"]').addEventListener('click', () => close(true));
      try {
        const data = await api(`/api/products/${encodeURIComponent(productId)}/movements`);
        const sb = data.stockByBranch || {};
        const header = `
          <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div class="font-bold text-[#241a0d]">${escapeAttr(data.product?.name || '')} <span class="font-mono text-xs text-[#7d6c5c]">${escapeAttr(data.product?.code || '')}</span></div>
            <div class="text-xs font-bold text-[#241a0d]">Stock actual: Lomas <span class="text-[#d82f1e]">${sb.br_lomas ?? 0}</span> · Banfield <span class="text-[#d82f1e]">${sb.br_banfield ?? 0}</span></div>
          </div>`;
        const body = el.querySelector('#mov-body');
        if (!data.movements || !data.movements.length) { body.innerHTML = header + '<div class="py-6 text-center">Sin movimientos registrados.</div>'; return; }
        body.innerHTML = header + `
          <div class="ing-card overflow-auto max-h-[60vh]">
            <table class="ing-table w-full text-sm">
              <thead><tr><th>Fecha</th><th>Tipo</th><th>Sucursal</th><th>Detalle</th><th class="text-right">Cant.</th><th class="text-right">Saldo</th></tr></thead>
              <tbody>
                ${data.movements.map((m, i) => `
                  <tr class="${i % 2 ? 'ing-row-alt' : ''}">
                    <td class="whitespace-nowrap">${fmtDateTime(m.datetime)}</td>
                    <td><span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${chip[m.type] || 'bg-[#fff1e6] text-[#7d6c5c]'}">${label[m.type] || m.type}</span></td>
                    <td>${brName(m.branchId)}</td>
                    <td class="text-xs">${[m.ref, m.detail, m.variantName].filter(Boolean).map(escapeAttr).join(' · ')}</td>
                    <td class="text-right font-bold ${m.delta >= 0 ? 'text-green-700' : 'text-red-600'}">${m.delta >= 0 ? '+' : ''}${m.delta}</td>
                    <td class="text-right font-bold text-[#241a0d]">${m.balance}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
          <div class="text-[11px] text-[#7d6c5c] mt-2">${data.count} movimiento(s). El "Saldo" es el stock de esa sucursal justo después del movimiento.</div>`;
      } catch (e) {
        el.querySelector('#mov-body').innerHTML = `<div class="text-red-600 py-4">No se pudo cargar el historial: ${escapeAttr(e?.message || '')}</div>`;
      }
    },
  });
}

async function bulkDelete(container) {
  const ok = await confirmModal({ title:'Eliminar múltiples', message:`¿Eliminar ${state.selected.size} productos?`, danger:true, confirmLabel:'Eliminar' });
  if (!ok) return;
  for (const id of state.selected) await P.remove(id);
  toast('Productos eliminados', 'success');
  state.selected.clear();
  renderProducts(container);
}

// Edición masiva de campos: aplica los campos tildados a TODOS los seleccionados.
async function bulkEditFields(container) {
  const n = state.selected.size;
  if (!n) return;
  const cats = [...(state.cache?.categories || [])].sort(byName);
  const brs  = [...(state.cache?.brands || [])].sort(byName);
  const sups = [...(state.cache?.suppliers || [])].sort(byName);
  const subs = [...(state.cache?.subcats || [])].sort(byName);
  const opts = (arr) => arr.map((x) => `<option value="${x.id}">${escapeAttr(x.name)}</option>`).join('');
  // Cada fila: checkbox "cambiar" + control (deshabilitado hasta tildar).
  const row = (key, label, controlHTML) => `
    <div class="flex items-center gap-3 py-2 border-b border-[#fff1e6]">
      <label class="flex items-center gap-2 w-40 shrink-0 cursor-pointer">
        <input type="checkbox" data-k="${key}" class="be-chk rounded text-[#d82f1e] focus:ring-[#d82f1e]" />
        <span class="text-sm font-bold text-[#241a0d]">${label}</span>
      </label>
      <div class="flex-1">${controlHTML}</div>
    </div>`;
  const bodyHTML = `
    <p class="text-sm text-[#7d6c5c] mb-3">Tildá los campos que querés cambiar en los <b>${n}</b> productos seleccionados. Los que no tildes quedan como están.</p>
    ${row('category_id', 'Categoría', `<select data-f="category_id" class="ing-input w-full" disabled><option value="">— sin categoría —</option>${opts(cats)}</select>`)}
    ${row('subcategory_id', 'Subcategoría', `<select data-f="subcategory_id" class="ing-input w-full" disabled><option value="">— sin subcategoría —</option>${opts(subs)}</select>`)}
    ${row('brand_id', 'Marca', `<select data-f="brand_id" class="ing-input w-full" disabled><option value="">— sin marca —</option>${opts(brs)}</select>`)}
    ${row('supplier_id', 'Proveedor', `<select data-f="supplier_id" class="ing-input w-full" disabled><option value="">— sin proveedor —</option>${opts(sups)}</select>`)}
    ${row('cost', 'Costo', `<input data-f="cost" type="text" inputmode="decimal" class="ing-input w-full" placeholder="Ej: 1500" disabled />`)}
    ${row('price', 'Precio', `<input data-f="price" type="text" inputmode="decimal" class="ing-input w-full" placeholder="Ej: 3000" disabled />`)}
    ${row('margin_pct', '% Margen', `<input data-f="margin_pct" type="text" inputmode="decimal" class="ing-input w-full" placeholder="Ej: 100 (recalcula el precio)" disabled />`)}
    ${row('promotional_price', 'Precio promo', `<input data-f="promotional_price" type="text" inputmode="decimal" class="ing-input w-full" placeholder="Ej: 2500 (0 = sin promo)" disabled />`)}
    ${row('published_meli', 'Publicar en MELI', `<select data-f="published_meli" class="ing-input w-full" disabled><option value="1">Sí</option><option value="0">No</option></select>`)}
    ${row('published_tn', 'Publicar en Tienda Nube', `<select data-f="published_tn" class="ing-input w-full" disabled><option value="1">Sí</option><option value="0">No</option></select>`)}
    ${row('description', 'Descripción', `<textarea data-f="description" class="ing-input w-full" rows="2" placeholder="Texto para todos los seleccionados" disabled></textarea>`)}
    ${row('weight', 'Peso (kg)', `<input data-f="weight" type="text" inputmode="decimal" class="ing-input w-full" placeholder="Ej: 0.5" disabled />`)}
    ${row('width', 'Ancho (cm)', `<input data-f="width" type="text" inputmode="decimal" class="ing-input w-full" disabled />`)}
    ${row('height', 'Alto (cm)', `<input data-f="height" type="text" inputmode="decimal" class="ing-input w-full" disabled />`)}
    ${row('depth', 'Profundidad (cm)', `<input data-f="depth" type="text" inputmode="decimal" class="ing-input w-full" disabled />`)}
    <div id="be-progress" class="text-sm font-bold text-[#7d6c5c] mt-3 hidden"></div>`;
  const footerHTML = `
    <button class="ing-btn-secondary" data-act="cancel">Cancelar</button>
    <button class="ing-btn-primary" data-act="apply">Aplicar a ${n} productos</button>`;

  await openModal({
    title: 'Editar campos en masa', size: 'md', bodyHTML, footerHTML,
    onOpen: (el, close) => {
      // Habilitar/deshabilitar cada control según su checkbox.
      el.querySelectorAll('.be-chk').forEach((chk) => {
        const ctrl = el.querySelector(`[data-f="${chk.dataset.k}"]`);
        chk.addEventListener('change', () => { ctrl.disabled = !chk.checked; if (chk.checked) ctrl.focus(); });
      });
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
      el.querySelector('[data-act="apply"]').addEventListener('click', async (ev) => {
        // Recolectar los campos tildados.
        const changes = {};
        el.querySelectorAll('.be-chk:checked').forEach((chk) => {
          const k = chk.dataset.k;
          const ctrl = el.querySelector(`[data-f="${k}"]`);
          changes[k] = ctrl.value;
        });
        if (Object.keys(changes).length === 0) { toast('No tildaste ningún campo', 'warn'); return; }

        const btn = ev.currentTarget; btn.disabled = true;
        const prog = el.querySelector('#be-progress'); prog.classList.remove('hidden');
        const ids = [...state.selected];
        let done = 0, failed = 0;
        for (const id of ids) {
          try {
            const p = await P.byId(id);
            if (!p) { failed++; continue; }
            if ('category_id' in changes) p.category_id = changes.category_id || null;
            if ('subcategory_id' in changes) p.subcategory_id = changes.subcategory_id || null;
            if ('brand_id' in changes) p.brand_id = changes.brand_id || null;
            if ('supplier_id' in changes) p.supplier_id = changes.supplier_id || null;
            if ('published_meli' in changes) p.published_meli = changes.published_meli === '1';
            if ('published_tn' in changes) p.published_tn = changes.published_tn === '1';
            if ('description' in changes) p.description = changes.description;
            if ('promotional_price' in changes) { const v = parseNumAR(changes.promotional_price); p.promotional_price = (v != null && v > 0) ? v : null; }
            if ('weight' in changes) { const v = parseNumAR(changes.weight); p.weight = v != null ? v : null; }
            if ('width' in changes) { const v = parseNumAR(changes.width); p.width = v != null ? v : null; }
            if ('height' in changes) { const v = parseNumAR(changes.height); p.height = v != null ? v : null; }
            if ('depth' in changes) { const v = parseNumAR(changes.depth); p.depth = v != null ? v : null; }
            if ('cost' in changes) { const v = parseNumAR(changes.cost); if (v != null) p.cost = v; }
            // %Margen tiene prioridad: recalcula el precio desde el costo. Si no, precio directo.
            if ('margin_pct' in changes) {
              const m = parseNumAR(changes.margin_pct);
              if (m != null) { p.margin_pct = m; if (p.cost > 0) p.price = roundPrice(p.cost * (1 + m / 100)); }
            } else if ('price' in changes) {
              const v = parseNumAR(changes.price);
              if (v != null) { p.price = v; if (p.cost > 0) p.margin_pct = +((p.price / p.cost - 1) * 100).toFixed(2); }
            }
            await P.save(p);
            done++;
          } catch { failed++; }
          prog.textContent = `Actualizando… ${done + failed}/${ids.length}`;
        }
        toast(`${done} producto(s) actualizado(s)${failed ? ` · ${failed} con error` : ''}`, failed ? 'warn' : 'success');
        close(true);
        state.selected.clear();
        renderProducts(container);
      });
    },
  });
}

// ==================== CATÁLOGO (cat/brand/supplier/subcat) ====================
async function renderCatalog(container, title, repo, entityLabel, withParentCat = false) {
  const [items, cats] = await Promise.all([repo.list(), withParentCat ? Categories.list() : Promise.resolve([])]);
  const catMap = Object.fromEntries(cats.map(c => [c.id, c.name]));
  container.innerHTML = `
    <div class="flex justify-between items-center mb-4">
      <h2 class="text-xl font-black">${title} (${items.length})</h2>
      <button id="cat-new" class="ing-btn-primary text-sm"><span class="material-symbols-outlined align-middle text-base">add</span> Nuevo</button>
    </div>
    <div class="ing-card overflow-auto">
      <table class="ing-table w-full">
        <thead><tr><th>Nombre</th>${withParentCat?'<th>Categoría padre</th>':''}${entityLabel==='proveedor'?'<th>CUIT</th><th>Teléfono</th>':''}<th class="text-right">Acciones</th></tr></thead>
        <tbody>
          ${items.length === 0 ? `<tr><td colspan="4" class="text-center py-6 text-[#7d6c5c]">Sin registros</td></tr>` :
            items.map(i => `
              <tr data-id="${i.id}" class="group">
                <td class="font-bold">${i.name}</td>
                ${withParentCat ? `<td>${catMap[i.category_id] || '-'}</td>` : ''}
                ${entityLabel==='proveedor' ? `<td>${i.cuit || '-'}</td><td>${i.phone || '-'}</td>` : ''}
                <td class="text-right">
                  <button data-edit="${i.id}" class="opacity-0 group-hover:opacity-100 p-1.5 hover:bg-[#fff1e6] rounded-full"><span class="material-symbols-outlined text-base">edit</span></button>
                  <button data-del="${i.id}"  class="opacity-0 group-hover:opacity-100 p-1.5 hover:bg-red-50 rounded-full"><span class="material-symbols-outlined text-base text-red-500">delete</span></button>
                </td>
              </tr>
            `).join('')}
        </tbody>
      </table>
    </div>
  `;
  container.querySelector('#cat-new').addEventListener('click', () => openCatalogForm(null, title, repo, entityLabel, withParentCat, container));
  container.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', async () => {
    const i = items.find(x => x.id === b.dataset.edit);
    openCatalogForm(i, title, repo, entityLabel, withParentCat, container);
  }));
  container.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    const i = items.find(x => x.id === b.dataset.del);
    if (!await confirmModal({ title:'Eliminar', message:`¿Eliminar "${i.name}"?`, danger:true })) return;
    await repo.remove(i.id);
    toast('Eliminado', 'success');
    renderCatalog(container, title, repo, entityLabel, withParentCat);
  }));
}

async function openCatalogForm(item, title, repo, entityLabel, withParentCat, container) {
  const cats = withParentCat ? await Categories.list() : [];
  const body = `
    <form id="cat-form" class="space-y-3">
      <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Nombre *</span>
        <input name="name" class="ing-input mt-1" required value="${item?.name || ''}" />
      </label>
      ${withParentCat ? `
        <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Categoría padre</span>
          <select name="category_id" class="ing-input mt-1">
            <option value="">--</option>
            ${cats.map(c => `<option value="${c.id}" ${item?.category_id===c.id?'selected':''}>${c.name}</option>`).join('')}
          </select>
        </label>` : ''}
      ${entityLabel==='proveedor' ? `
        <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">CUIT</span>
          <input name="cuit" class="ing-input mt-1" value="${item?.cuit || ''}" />
        </label>
        <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Teléfono</span>
          <input name="phone" class="ing-input mt-1" value="${item?.phone || ''}" />
        </label>
        <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Notas</span>
          <textarea name="notes" class="ing-input mt-1" rows="2">${item?.notes || ''}</textarea>
        </label>` : ''}
    </form>`;
  openModal({
    title: (item ? 'Editar ' : 'Nuevo ') + title.toLowerCase().replace(/s$/, ''),
    bodyHTML: body,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button><button class="ing-btn-primary" data-act="save">Guardar</button>`,
    onOpen: (el, close) => {
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
      el.querySelector('[data-act="save"]').addEventListener('click', async () => {
        const d = Object.fromEntries(new FormData(el.querySelector('#cat-form')).entries());
        if (!d.name?.trim()) { toast('Nombre requerido', 'error'); return; }
        await repo.save({ ...(item || {}), ...d });
        toast('Guardado', 'success');
        close(true);
        renderCatalog(container, title, repo, entityLabel, withParentCat);
      });
    },
  });
}

// ==================== TRANSFERENCIAS ====================
// Mapea una transferencia del backend al shape que usan la tabla y el remito.
function toFrontTransfer(t) {
  return {
    id: t.id,
    number: t.number,
    remito_number: `R-${String(t.number).padStart(6, '0')}`,
    datetime: t.datetime,
    from_branch: t.fromBranch,
    to_branch: t.toBranch,
    items: t.items || [],
    notes: t.notes || null,
    status: t.status || 'confirmed',
    confirmed_at: t.confirmedAt || null,
    reason: t.reason || null,
    // Pedido generado por una seña: lo pide la sucursal de la seña (destino) y lo APRUEBA
    // la sucursal que tiene el producto (origen). Al aprobar, el stock pasa y queda señado.
    sena: (t.items || []).some(i => i && i.senaItemId) || /^Seña #/.test(t.notes || ''),
  };
}

// Filtros del módulo de transferencias (se conservan entre re-renders).
const transferFilters = { from: '', to: '', branch: '', status: '' };
const TR_STATUS = {
  pending:   { label: 'Pendiente', cls: 'bg-amber-100 text-amber-700' },
  confirmed: { label: 'Confirmada', cls: 'bg-green-100 text-green-700' },
  rejected:  { label: 'Rechazada', cls: 'bg-red-100 text-red-700' },
  cancelled: { label: 'Cancelada', cls: 'bg-gray-200 text-gray-600' },
};

export async function renderTransfers(container) {
  const qs = new URLSearchParams();
  if (transferFilters.branch) qs.set('branchId', transferFilters.branch);
  if (transferFilters.status) qs.set('status', transferFilters.status);
  if (transferFilters.from) qs.set('from', transferFilters.from);
  if (transferFilters.to) qs.set('to', new Date(new Date(transferFilters.to).getTime() + 86400000).toISOString().slice(0, 10));
  const [transfersRaw, branches, products, localTransfers] = await Promise.all([
    api('/api/transfers?' + qs.toString()).catch(() => []),
    getAll('branches'), P.list(),
    getAll('transfers').catch(() => []),
  ]);
  const transfers = (transfersRaw || []).map(toFrontTransfer);
  const stocks = products.flatMap(p => p._stocks || []);
  const brMap = Object.fromEntries(branches.map(b => [b.id, b.name]));
  const pMap  = Object.fromEntries(products.map(p => [p.id, p]));
  // variantId -> producto, para resolver items nuevos (guardan variantId).
  const vMap = {};
  for (const p of products) for (const v of (p.variants || [])) vMap[v.id] = p;
  const me = activeBranchId();
  const pendingForMe = transfers.filter(t => t.status === 'pending' && !t.sena && t.to_branch === me).length;
  const toApprove = transfers.filter(t => t.status === 'pending' && t.sena && t.from_branch === me).length;

  container.innerHTML = `
    ${localTransfers.length ? `
    <div class="ing-card p-3 mb-4 border-l-4 border-amber-500 bg-amber-50 flex items-center justify-between gap-3 flex-wrap">
      <div class="text-sm text-[#241a0d]"><b>${localTransfers.length} transferencia(s)</b> quedaron guardadas solo en esta PC (registro). El stock de esas ya se movió; esto sube el remito al servidor para el historial compartido.</div>
      <button id="tr-migrate" class="ing-btn-secondary !py-1.5 !px-3 text-sm shrink-0">Archivar registro local</button>
    </div>` : ''}
    <div class="flex justify-between items-center mb-3 flex-wrap gap-2">
      <h2 class="text-xl font-black">Transferencias entre sucursales${pendingForMe ? ` · <span class="text-amber-600">${pendingForMe} pendiente(s) de recibir</span>` : ''}${toApprove ? ` · <span class="text-indigo-700">${toApprove} de seña para aprobar</span>` : ''}</h2>
      <button id="tr-new" class="ing-btn-primary text-sm"><span class="material-symbols-outlined align-middle text-base">add</span> Nueva transferencia</button>
    </div>
    <div class="ing-card p-2.5 mb-4">
      <div class="flex flex-wrap gap-1.5 items-center">
        <input id="trf-from" type="date" value="${transferFilters.from}" class="ing-filter" title="Desde" />
        <input id="trf-to" type="date" value="${transferFilters.to}" class="ing-filter" title="Hasta" />
        <select id="trf-branch" class="ing-filter">
          <option value="">Todas las sucursales</option>
          ${branches.map(b => `<option value="${b.id}" ${transferFilters.branch===b.id?'selected':''}>${b.name}</option>`).join('')}
        </select>
        <select id="trf-status" class="ing-filter">
          <option value="">Todos los estados</option>
          ${Object.entries(TR_STATUS).map(([k,v]) => `<option value="${k}" ${transferFilters.status===k?'selected':''}>${v.label}</option>`).join('')}
        </select>
        <button id="trf-clear" class="text-xs font-bold text-[#7d6c5c] hover:text-[#d82f1e] px-2">Limpiar</button>
      </div>
    </div>
    <div class="ing-card overflow-auto">
      <table class="ing-table w-full">
        <thead><tr><th>Remito</th><th>Fecha</th><th>De</th><th>A</th><th>Items</th><th>Estado</th><th class="text-right">Acciones</th></tr></thead>
        <tbody>
          ${transfers.length === 0 ? `<tr><td colspan="7" class="text-center py-6 text-[#7d6c5c]">Sin transferencias</td></tr>` :
            transfers.map(t => {
              const st = TR_STATUS[t.status] || { label: t.status, cls: 'bg-[#fff1e6] text-[#7d6c5c]' };
              const isDest = t.to_branch === me, isOrigin = t.from_branch === me;
              const acciones = [];
              if (t.status === 'pending' && t.sena) {
                // De seña: aprueba la sucursal que tiene el producto (origen).
                if (isOrigin) {
                  acciones.push(`<button data-confirm="${t.id}" data-sena="1" class="ing-btn-primary !py-1 !px-2 text-xs">Aprobar</button>`);
                  acciones.push(`<button data-reject="${t.id}" data-sena="1" class="ing-btn-secondary !py-1 !px-2 text-xs">Rechazar</button>`);
                } else if (isDest) {
                  acciones.push(`<span class="text-[11px] text-[#7d6c5c]">Esperando aprobación de ${escapeAttr(brMap[t.from_branch] || 'la otra sucursal')}</span>`);
                }
              } else {
                if (t.status === 'pending' && isDest) {
                  acciones.push(`<button data-confirm="${t.id}" class="ing-btn-primary !py-1 !px-2 text-xs">Recibir</button>`);
                  acciones.push(`<button data-reject="${t.id}" class="ing-btn-secondary !py-1 !px-2 text-xs">Rechazar</button>`);
                }
                if (t.status === 'pending' && isOrigin) {
                  acciones.push(`<button data-cancel="${t.id}" class="ing-btn-secondary !py-1 !px-2 text-xs">Cancelar</button>`);
                }
              }
              acciones.push(`<button data-print="${t.id}" title="Remito" class="p-1.5 hover:bg-[#fff1e6] rounded-full"><span class="material-symbols-outlined text-base">print</span></button>`);
              if (isAdmin()) acciones.push(`<button data-trdel="${t.id}" title="Eliminar la transferencia" class="p-1.5 hover:bg-red-50 rounded-full"><span class="material-symbols-outlined text-base text-red-600">delete</span></button>`);
              return `
              <tr>
                <td class="font-mono font-bold text-[#d82f1e]">${t.remito_number}</td>
                <td class="text-xs">${new Date(t.datetime).toLocaleString('es-AR')}</td>
                <td>${brMap[t.from_branch] || '-'}</td>
                <td>${brMap[t.to_branch] || '-'}</td>
                <td>${t.items.length} producto(s)${t.sena ? ` <span class="ml-1 px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-[10px] font-bold">${escapeAttr(t.notes || 'Seña')}</span>` : ''}</td>
                <td><span class="px-2 py-1 rounded-full font-bold uppercase text-[10px] ${st.cls}">${st.label}</span></td>
                <td class="text-right"><div class="flex gap-1 justify-end items-center">${acciones.join('')}</div></td>
              </tr>`;
            }).join('')}
        </tbody>
      </table>
    </div>
  `;
  container.querySelector('#tr-new').addEventListener('click', () => openTransferForm(branches, products, stocks, container));
  // Filtros
  const onFilter = () => {
    transferFilters.from = container.querySelector('#trf-from').value;
    transferFilters.to = container.querySelector('#trf-to').value;
    transferFilters.branch = container.querySelector('#trf-branch').value;
    transferFilters.status = container.querySelector('#trf-status').value;
    renderTransfers(container);
  };
  ['trf-from','trf-to','trf-branch','trf-status'].forEach(id => container.querySelector('#'+id).addEventListener('change', onFilter));
  container.querySelector('#trf-clear').addEventListener('click', () => { transferFilters.from = transferFilters.to = transferFilters.branch = transferFilters.status = ''; renderTransfers(container); });
  // Acciones confirmar/rechazar/cancelar
  container.querySelectorAll('[data-confirm]').forEach(b => b.addEventListener('click', () => transferAction(b.dataset.confirm, 'confirm', container, !!b.dataset.sena)));
  container.querySelectorAll('[data-reject]').forEach(b => b.addEventListener('click', () => transferAction(b.dataset.reject, 'reject', container, !!b.dataset.sena)));
  container.querySelectorAll('[data-cancel]').forEach(b => b.addEventListener('click', () => transferAction(b.dataset.cancel, 'cancel', container)));
  container.querySelector('#tr-migrate')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    let done = 0, failed = 0;
    for (const t of localTransfers) {
      try {
        // SOLO el registro (el stock de estas ya se movió). No mueve stock ni toca TN.
        await api('/api/transfers/import', { method: 'POST', body: {
          fromBranch: t.from_branch, toBranch: t.to_branch,
          items: t.items || [], notes: t.notes || null, datetime: t.datetime || null,
        }});
        try { await del('transfers', t.id); } catch { /* noop */ }
        done++;
      } catch { failed++; }
    }
    toast(`Remitos archivados: ${done}${failed ? ` · con error: ${failed}` : ''}`, failed ? 'warn' : 'success');
    renderTransfers(container);
  });
  // Fotos de los remitos: se piden de antemano, así el remito se abre al instante (y el
  // navegador no lo bloquea como ventana emergente por demorar).
  const prodIds = [...new Set(transfers.flatMap(t => (t.items || []).map(it => (vMap[it.variantId] || pMap[it.product_id] || {}).id)).filter(id => id && !(id in _remitoThumbs)))];
  if (prodIds.length) api('/api/products/thumbs', { method: 'POST', body: { ids: prodIds.slice(0, 300) } }).then(r => Object.assign(_remitoThumbs, r || {})).catch(() => {});
  // Eliminar (admin). Si estaba confirmada, el stock vuelve al origen. Una pendiente se
  // cancela primero.
  container.querySelectorAll('[data-trdel]').forEach(b => b.addEventListener('click', async () => {
    const t = transfers.find(x => x.id === b.dataset.trdel);
    if (!t) return;
    const from = brMap[t.from_branch] || 'el origen', to = brMap[t.to_branch] || 'el destino';
    const msg = t.status === 'confirmed'
      ? `Se borra el remito ${t.remito_number} y el stock vuelve: las unidades salen de ${to} y vuelven a ${from}. No se puede deshacer.`
      : t.status === 'pending'
        ? `La transferencia está pendiente: se cancela (no se mueve stock) y se borra el remito ${t.remito_number}. No se puede deshacer.`
        : `Se borra el remito ${t.remito_number}. No movió stock. No se puede deshacer.`;
    const ok = await confirmModal({ title: 'Eliminar transferencia', message: msg, danger: true, confirmLabel: 'Eliminar' });
    if (!ok) return;
    try {
      if (t.status === 'pending') await api(`/api/transfers/${encodeURIComponent(t.id)}/cancel`, { method: 'POST', body: { reason: 'Eliminada' } });
      const r = await api(`/api/transfers/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      toast(`Transferencia ${t.remito_number} eliminada${r?.reverted ? ' · el stock volvió a ' + from : ''}`, 'success');
    } catch (e) { toast('No se pudo eliminar: ' + (e?.message || ''), 'error'); }
    renderTransfers(container);
  }));
  container.querySelectorAll('[data-print]').forEach(b => b.addEventListener('click', () => {
    const t = transfers.find(x => x.id === b.dataset.print);
    printTransfer(t, brMap, pMap, vMap);
  }));
}

// Confirmar / rechazar / cancelar una transferencia pendiente.
async function transferAction(id, action, container, sena = false) {
  const labels = sena ? {
    // Pedido de una seña: aprueba la sucursal que tiene el producto.
    confirm: ['Aprobar transferencia de seña', '¿Aprobás enviar estos productos? El stock pasa a la otra sucursal y queda señado para el cliente.', 'Aprobar', 'confirm'],
    reject: ['Rechazar transferencia de seña', '¿Rechazás el envío? No se mueve stock y el producto sigue apartado acá para esa seña.', 'Rechazar', 'reject'],
  } : { confirm: ['Recibir transferencia', '¿Confirmás la recepción? Recién ahí se mueve el stock a esta sucursal.', 'Recibir', 'confirm'],
                   reject: ['Rechazar transferencia', '¿Rechazás esta transferencia? No se mueve stock.', 'Rechazar', 'reject'],
                   cancel: ['Cancelar transferencia', '¿Cancelás esta transferencia pendiente? No se mueve stock.', 'Cancelar', 'cancel'] };
  const [title, message, confirmLabel, ep] = labels[action];
  const ok = await confirmModal({ title, message, confirmLabel, danger: action !== 'confirm' });
  if (!ok) return;
  try {
    await api(`/api/transfers/${encodeURIComponent(id)}/${ep}`, { method: 'POST', body: {} });
    toast(action === 'confirm' ? (sena ? 'Transferencia aprobada · el stock pasó y quedó señado' : 'Transferencia recibida · stock actualizado') : action === 'reject' ? 'Transferencia rechazada' : 'Transferencia cancelada', 'success');
    renderTransfers(container);
  } catch (e) {
    toast(e?.message || 'No se pudo completar la acción', 'error');
  }
}

async function openTransferForm(branches, products, stocks, container) {
  const body = `
    <form id="tr-form" class="space-y-4">
      <div class="grid grid-cols-2 gap-3">
        <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Origen</span>
          <select name="from_branch" class="ing-input mt-1" required>
            ${branches.map(b => `<option value="${b.id}" ${b.id===activeBranchId()?'selected':''}>${b.name}</option>`).join('')}
          </select>
        </label>
        <label class="block"><span class="text-xs font-black text-[#7d6c5c] uppercase">Destino</span>
          <select name="to_branch" class="ing-input mt-1" required>
            ${branches.map(b => `<option value="${b.id}" ${b.id!==activeBranchId()?'selected':''}>${b.name}</option>`).join('')}
          </select>
        </label>
      </div>
      <div>
        <span class="text-xs font-black text-[#7d6c5c] uppercase block mb-2">Items</span>
        <div id="tr-items" class="space-y-2 max-h-[40vh] overflow-auto"></div>
        <button type="button" id="tr-add" class="mt-2 text-sm font-bold text-[#d82f1e] hover:underline">+ Agregar producto</button>
      </div>
    </form>`;
  openModal({
    title: 'Nueva transferencia (queda pendiente)',
    bodyHTML: body,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button><button class="ing-btn-primary" data-act="save">Generar transferencia</button>`,
    size: 'lg',
    onOpen: (el, close) => {
      const form = el.querySelector('#tr-form');
      const itemsDiv = el.querySelector('#tr-items');
      let items = [];
      const draw = () => {
        itemsDiv.innerHTML = items.map((it, idx) => `
          <div class="flex gap-2 items-center bg-[#fff1e6] p-2 rounded-xl">
            <select class="ing-input flex-1" data-idx="${idx}" data-k="product_id">
              <option value="">Elegir producto...</option>
              ${products.map(p => `<option value="${p.id}" ${it.product_id===p.id?'selected':''}>${p.code} · ${p.name}</option>`).join('')}
            </select>
            <input type="number" min="1" class="ing-input w-24" data-idx="${idx}" data-k="qty" value="${it.qty || 1}" />
            <button type="button" data-rm="${idx}" class="text-red-500 p-1"><span class="material-symbols-outlined text-base">close</span></button>
          </div>
        `).join('');
        itemsDiv.querySelectorAll('[data-k]').forEach(inp => inp.addEventListener('input', e => {
          items[+e.target.dataset.idx][e.target.dataset.k] = e.target.dataset.k === 'qty' ? Number(e.target.value) : e.target.value;
        }));
        itemsDiv.querySelectorAll('[data-rm]').forEach(b => b.addEventListener('click', () => { items.splice(+b.dataset.rm, 1); draw(); }));
      };
      el.querySelector('#tr-add').addEventListener('click', () => { items.push({ product_id:'', qty:1 }); draw(); });

      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
      el.querySelector('[data-act="save"]').addEventListener('click', async (ev) => {
        const from = form.elements.from_branch.value;
        const to   = form.elements.to_branch.value;
        if (from === to) { toast('Origen y destino deben ser distintos', 'error'); return; }
        if (items.length === 0 || items.some(i => !i.product_id || i.qty < 1)) { toast('Completá al menos un item', 'error'); return; }
        // Pre-chequeo de stock (el backend valida de forma atómica igual).
        for (const it of items) {
          const s = stocks.find(x => x.product_id === it.product_id && x.branch_id === from);
          if (!s || s.qty < it.qty) {
            const p = products.find(p => p.id === it.product_id);
            toast(`Stock insuficiente de "${p?.name}" en origen`, 'error');
            return;
          }
        }
        const btn = ev.currentTarget;
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          // Resolver el variantId de cada producto (el backend mueve stock por variante).
          const apiItems = [];
          for (const it of items) {
            const variantId = await P.variantIdOf(it.product_id);
            if (!variantId) { toast('Un producto no tiene variante en el servidor', 'error'); btn.disabled = false; return; }
            apiItems.push({ variantId, product_id: it.product_id, qty: it.qty });
          }
          // Crea la transferencia PENDIENTE (no mueve stock hasta que el destino la reciba).
          const saved = await api('/api/transfers', { method: 'POST', body: { fromBranch: from, toBranch: to, items: apiItems } });
          const remito = `R-${String(saved.number).padStart(6, '0')}`;
          toast(`Transferencia ${remito} generada · pendiente de que la reciba el destino`, 'success');
          close(true);
          renderTransfers(container);
        } catch (e) {
          toast(e?.message || 'No se pudo confirmar la transferencia', 'error');
          btn.disabled = false;
        }
      });
    },
  });
}

const _remitoThumbs = {};
function printTransfer(t, brMap, pMap, vMap = {}) {
  const stLabel = (TR_STATUS[t.status] || {}).label || t.status || '';
  // Fotos: miniatura de cada producto (las mismas que muestra Inventario).
  const prodOf = (it) => vMap[it.variantId] || pMap[it.product_id] || {};
  const thumbs = _remitoThumbs;
  const photo = (p) => { const u = thumbs[p.id] ? String(thumbs[p.id]).replace(/-\d+-0\./, '-480-0.') : ''; return u ? `<img src="${escapeAttr(u)}" alt="" style="width:72px;height:72px;object-fit:contain;border:1px solid #e3ceba;border-radius:8px;background:#fff" />` : '<div style="width:72px;height:72px;border:1px dashed #e3ceba;border-radius:8px"></div>'; };
  const totalUnits = t.items.reduce((n, it) => n + (Number(it.qty) || 0), 0);
  const body = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start">
      <div>
        <div class="brand">Ingenium</div>
        <div class="muted">Sistema de Ventas</div>
      </div>
      <div style="text-align:right">
        <h1>REMITO INTERNO</h1>
        <div style="font-family:monospace;font-size:20px;font-weight:bold">${t.remito_number}</div>
        <div class="muted">${new Date(t.datetime).toLocaleString('es-AR')}</div>
        <div style="margin-top:4px;font-weight:bold">Estado: ${stLabel}</div>
      </div>
    </div>
    <div style="display:flex;gap:32px;margin:24px 0">
      <div><strong>De:</strong> ${brMap[t.from_branch] || t.from_branch}</div>
      <div><strong>A:</strong> ${brMap[t.to_branch] || t.to_branch}</div>
    </div>
    <table>
      <thead><tr><th style="width:84px">Foto</th><th>Código</th><th>Producto</th><th style="text-align:center">Cantidad</th></tr></thead>
      <tbody>
        ${t.items.map(it => {
          const p = prodOf(it);
          return `<tr><td>${photo(p)}</td><td style="font-family:monospace;font-size:12px">${escapeAttr(p.code || '-')}</td><td style="font-weight:bold">${escapeAttr(p.name || '-')}</td><td style="text-align:center;font-size:18px;font-weight:900">${it.qty}</td></tr>`;
        }).join('')}
      </tbody>
    </table>
    <div style="text-align:right;font-weight:900">Total: ${totalUnits} unidad(es)</div>
    ${t.notes ? `<div style="margin-top:12px"><strong>Nota:</strong> ${t.notes}</div>` : ''}
    <div style="margin-top:40px;display:flex;justify-content:space-between;gap:40px">
      <div style="flex:1;border-top:1px solid #999;padding-top:6px;text-align:center" class="muted">Firma origen</div>
      <div style="flex:1;border-top:1px solid #999;padding-top:6px;text-align:center" class="muted">Firma recepción</div>
    </div>
    <div class="stamp">Traslado entre sucursales · Sin valor fiscal</div>
  `;
  printHTML({ title: `Remito ${t.remito_number} - ${brMap[t.from_branch] || ''} a ${brMap[t.to_branch] || ''}`, bodyHTML: body,
    hint: 'Para mandarlo: tocá Imprimir y en "Destino" elegí <b>Guardar como PDF</b>. Se guarda con el número de remito.' });
}
