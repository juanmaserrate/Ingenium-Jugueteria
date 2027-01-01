// POS / Ventas — multi-pestaña, scan/búsqueda, descuentos %/fijo, edición de precio (doble-click),
// descuentos globales, pagos mixtos, clientes, vendedores, drafts.
// Confirma posteando a /api/sales (el backend hace stock + caja + auditoría atómicamente).
// De repos/sales.js solo usa cálculo de totales y persistencia de borradores.

import * as Sales from '../repos/sales.js';
import * as P from '../repos/products.js';
import * as Senas from '../repos/senas.js';
import * as Employees from '../repos/employees.js';
import * as Settings from '../repos/settings.js';
import { api, ApiError } from '../core/api.js';
import { Categories, Brands } from '../repos/catalog.js';
import { money, round2, fmtDateTime } from '../core/format.js';
import { openModal, confirmModal } from '../components/modal.js';
import { toast } from '../core/notifications.js';
import { activeBranchId, currentSession } from '../core/auth.js';
import { on, EV } from '../core/events.js';
import { payLogoHtml } from '../components/pay-logos.js';
import { thumbBox, loadThumbs } from '../core/thumbs.js';
import { loadPaymentMethods as loadSenaMethods } from './senas-ui.js';

// Candado anti doble-submit: evita que un doble click / F9 repetido dispare
// dos veces la confirmación de la MISMA venta (que crearía 2 ventas y doble
// descuento de stock). Se libera siempre en el finally de confirmSale.
let _confirming = false;

// ===== Estado global del POS =====
const state = {
  tabs: [],         // [{id, label, draftId, sale}]
  activeTab: null,  // id de la tab activa
  products: [],
  stocks: [],
  customers: [],
  employees: [],
  methods: [],
  categories: [],
  brands: [],
};

export async function mount(el) {
  await refreshData();
  // Reset tabs para no acumular entre re-mounts
  state.tabs = [];
  state.activeTab = null;
  // Cargar drafts existentes de la sesión (solo de la sucursal activa)
  const br = activeBranchId();
  const drafts = (await Sales.listDrafts()).filter(d => !d.branch_id || d.branch_id === br);
  if (drafts.length) {
    for (const d of drafts) state.tabs.push({ id: d.id, label: d.tab_label || `Venta`, draftId: d.id, sale: d });
    state.activeTab = state.tabs[0].id;
  } else {
    newTab();
  }
  let pickId = null;
  try { pickId = sessionStorage.getItem('pos_pick_sena'); sessionStorage.removeItem('pos_pick_sena'); } catch { /* sin storage */ }
  if (pickId) {
    try {
      const sena = ((await Senas.list('', 'active', '')) || []).find(s => s.id === pickId);
      if (!sena) toast('Esa seña ya no está activa', 'warn');
      else {
        if (activeTab()?.sale?.items?.length) newTab();
        const sale = activeTab().sale;
        if (!state.customers.some(c => c.id === sena.customerId) && sena.customer) state.customers.push({ ...sena.customer });
        sale.customer_id = sena.customerId;
        applySenaToSale(sale, sena);
        await persistDraft();
      }
    } catch (e) { toast('No se pudo cargar la seña: ' + (e.message || ''), 'error'); }
  }
  render(el);

  // Reactividad: al tocar stock/producto actualizar datos
  // Las guardas evitan errores si el elemento ya no está en el DOM (el usuario cambió de módulo)
  const offStock = on(EV.STOCK_CHANGED, async () => {
    if (!el || !el.isConnected) { offStock(); return; }
    await refreshData();
    if (el.isConnected) renderCart(el);
  });
  const offProd = on(EV.PRODUCT_UPDATED, async () => {
    if (!el || !el.isConnected) { offProd(); return; }
    await refreshData();
    if (el.isConnected) renderCart(el);
  });

  // U-1: atajos de teclado para caja sin mouse
  const keyHandler = (ev) => {
    if (!el.isConnected) return;
    const focusSearch = () => { const s = el.querySelector('#pos-search'); if (s) { ev.preventDefault(); s.focus(); s.select?.(); } };
    const focusCustomer = () => { const s = el.querySelector('#pos-customer'); if (s) { ev.preventDefault(); s.focus(); } };
    const focusDiscount = () => { const s = el.querySelector('#pos-dpct'); if (s) { ev.preventDefault(); s.focus(); s.select?.(); } };
    const focusPay = () => { const b = el.querySelector('#pos-add-pay'); if (b) { ev.preventDefault(); b.click(); } };
    const doConfirm = () => { const b = el.querySelector('#pos-confirm'); if (b && !b.disabled) { ev.preventDefault(); b.click(); } };
    switch (ev.key) {
      case 'F1': focusSearch(); break;
      case 'F2': focusCustomer(); break;
      case 'F3': focusDiscount(); break;
      case 'F4': focusPay(); break;
      case 'F9': doConfirm(); break;
    }
    if (ev.ctrlKey && (ev.key === 't' || ev.key === 'T')) {
      ev.preventDefault();
      el.querySelector('#pos-new-tab')?.click();
    }
  };
  document.addEventListener('keydown', keyHandler);
  return () => { offStock(); offProd(); document.removeEventListener('keydown', keyHandler); };
}

async function refreshData() {
  const br = activeBranchId();
  // Datos online (única fuente de verdad). Si no hay conexión, dejamos listas vacías
  // y el POS avisa al intentar vender.
  let products = [], stocks = [], customers = [];
  state.offline = false;
  // Todo se pide a la vez (antes esta tanda salía recién cuando terminaban los productos).
  const extras = Promise.all([
    Employees.list().catch(() => []),
    Settings.getConfig('payment_methods', []).catch(() => []),
    Settings.getActivePromos().catch(() => []),
    Categories.list().catch(() => []),
    Brands.list().catch(() => []),
  ]);
  try {
    // Derivamos el stock de los productos ya traídos (cada uno trae _stocks) para evitar
    // una segunda lectura que podría devolver cache vieja por carrera.
    [products, customers] = await Promise.all([P.list(), api('/api/customers')]);
    stocks = products.flatMap(p => p._stocks || []);
  } catch (e) {
    if (e?.status === 0) {
      state.offline = true;
      toast('Sin conexión: se necesita internet para vender', 'error');
    } else {
      throw e;
    }
  }
  const [employees, paymentMethods, promos, categories, brands] = await extras;
  state.products = products;
  state.stocks = stocks;
  state.customers = customers || [];
  state.employees = (employees || []).filter(e => {
    if (e.active === false) return false;
    // Sucursales asignadas (multi). Si no tiene ninguna, aparece en todas (compat).
    const bids = Array.isArray(e.branchIds) && e.branchIds.length ? e.branchIds : (e.branchId ? [e.branchId] : []);
    return bids.length === 0 || bids.includes(br);
  });
  // Formas de pago base (Efectivo, Débito, Crédito, ...) y promos activas atadas a cada
  // forma de pago (promo.method_id). En el cobro se elige el medio y, si tiene promos, la
  // promo. La comisión/costo y las cuotas salen de la forma de pago; la promo aporta el
  // descuento (informativo) y el tope. Los medios "online" (Tienda Nube) no se cobran en
  // caja, así que no se muestran en el POS.
  state.paymentMethods = (paymentMethods || []).filter(m => m.kind !== 'online');
  state.promos = promos || [];
  state.categories = categories;
  state.brands = brands;
}

// Descuento local del stock tras UNA venta propia, para NO recargar los ~11k productos
// del backend en cada venta (era el cuello de botella del POS). El servidor ya descontó
// el stock de forma atómica; acá solo reflejamos el cambio en memoria para la vista. Si
// algo quedara desfasado, el próximo refresh (STOCK_CHANGED externo o botón Actualizar)
// lo corrige, y la venta en el servidor siempre es la fuente de verdad.
function applyLocalStockDecrement(soldItems, br) {
  for (const it of soldItems || []) {
    const qty = Number(it.qty) || 0;
    if (!it.product_id || !qty) continue;
    const st = state.stocks.find(s => s.product_id === it.product_id && s.branch_id === br);
    if (st) st.qty = (Number(st.qty) || 0) - qty;
    // Mantener también el _stocks del producto cacheado (por si se relee desde ahí).
    const prod = state.products.find(p => p.id === it.product_id);
    const ps = prod?._stocks?.find(s => s.branch_id === br);
    if (ps) ps.qty = (Number(ps.qty) || 0) - qty;
  }
}

// Las señas usadas en la venta dejan de tener productos apartados: se baja en pantalla lo
// "señado" de cada uno (lo vendido ya se descontó aparte; lo no llevado queda disponible).
function applyLocalSenaRelease(moves) {
  for (const m of moves || []) {
    const qty = Number(m.qty) || 0;
    const pid = productIdOfVariant(m.variantId);
    if (!pid || !qty) continue;
    const st = state.stocks.find(s => s.product_id === pid && s.branch_id === m.branchId);
    if (st) st.senado_qty = Math.max(0, (Number(st.senado_qty) || 0) - qty);
    const prod = state.products.find(p => p.id === pid);
    const ps = prod?._stocks?.find(s => s.branch_id === m.branchId);
    if (ps && ps.senado_qty != null) ps.senado_qty = Math.max(0, (Number(ps.senado_qty) || 0) - qty);
    const vs = (prod?.variants || []).find(v => v.id === m.variantId)?.stocks?.[m.branchId];
    if (vs && vs.senado != null) vs.senado = Math.max(0, (Number(vs.senado) || 0) - qty);
  }
}

// Aviso antes de confirmar: productos señados que no están en la venta y vuelven al stock.
// Devuelve true si se confirma; false = volver a la venta (para agregar lo que faltaba).
async function confirmSenaReturnModal(back) {
  const br = activeBranchId();
  const branches = await posBranches();
  const bName = (id) => (branches.find(b => b.id === id)?.name) || id || '';
  const bySena = new Map();
  for (const m of back) {
    const k = m.senaNumber ?? '';
    if (!bySena.has(k)) bySena.set(k, []);
    bySena.get(k).push(m);
  }
  const line = (m) => {
    const notes = [];
    if (m.inTransfer) notes.push(`en camino desde ${escapeHtml(bName(m.branchId))}: se cancela la transferencia`);
    else if (m.branchId !== br) notes.push(`está en ${escapeHtml(bName(m.branchId))}`);
    if (Number(m.soldQty) > 0) notes.push(`señó ${m.qty}, lleva ${m.soldQty}`);
    return `<li class="flex items-baseline gap-2 py-1.5 border-b border-[#fff1e6] last:border-0">
      <span class="font-black text-[#241a0d] whitespace-nowrap">${m.returnQty} ×</span>
      <span class="flex-1"><span class="font-bold text-[#241a0d]">${escapeHtml(m.name || 'Producto')}</span>${notes.length ? `<span class="block text-xs text-[#7d6c5c]">${notes.join(' · ')}</span>` : ''}</span>
    </li>`;
  };
  const total = back.reduce((n, m) => n + (Number(m.returnQty) || 0), 0);
  return !!(await openModal({
    title: total > 1 ? 'Productos señados que no se llevan' : 'Producto señado que no se lleva',
    size: 'md',
    closeOnBackdrop: false,
    bodyHTML: `
      <p class="text-[#241a0d] text-base mb-3">${total > 1 ? 'Estos productos estaban apartados' : 'Este producto estaba apartado'} por la seña y no ${total > 1 ? 'están' : 'está'} en esta venta. Al confirmar ${total > 1 ? 'vuelven' : 'vuelve'} al stock y se ${total > 1 ? 'publican' : 'publica'} otra vez en Mercado Libre y Tienda Nube.</p>
      ${[...bySena.entries()].map(([num, list]) => `
        <div class="ing-card p-3 mb-2">
          <div class="text-xs font-black uppercase tracking-wide text-indigo-700 mb-1">Seña #${escapeHtml(num)}</div>
          <ul>${list.map(line).join('')}</ul>
        </div>`).join('')}
      <p class="text-xs text-[#7d6c5c] mt-2">Si el cliente sí se lo lleva, volvé a la venta y agregalo.</p>`,
    footerHTML: `
      <button class="ing-btn-secondary" data-act="cancel">Volver a la venta</button>
      <button class="ing-btn-primary" data-act="ok">Devolver al stock y confirmar</button>`,
    onOpen: (el, close) => {
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      el.querySelector('[data-act="ok"]').addEventListener('click', () => close(true));
    },
  }));
}

function newTab() {
  const existing = state.tabs.map(t => {
    const m = String(t.label).match(/^Venta\s+(\d+)$/);
    return m ? parseInt(m[1], 10) : 0;
  });
  const n = Math.max(0, ...existing) + 1;
  const id = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  state.tabs.push({
    id,
    label: `Venta ${n}`,
    draftId: null,
    sale: emptySale(),
  });
  state.activeTab = id;
}

function emptySale() {
  return {
    items: [],
    payments: [],
    customer_id: null,
    seller_id: null,
    discount_global_pct: 0,
    discount_global_fixed: 0,
    surcharge_global_pct: 0,
    surcharge_global_fixed: 0,
    note: '',
  };
}

function activeTab() { return state.tabs.find(t => t.id === state.activeTab); }
function activeSale() { return activeTab()?.sale; }

// ===== Render principal =====
function render(el) {
  el.innerHTML = `
    <div class="mb-4 flex items-center justify-between gap-4">
      <div>
        <h1 class="text-3xl font-black text-[#241a0d]">POS <span class="text-lg font-bold text-[#7d6c5c]">(Point Of Sale)</span></h1>
      </div>
      <div class="flex items-center gap-2">
        <button id="pos-sena" class="ing-btn-secondary flex items-center gap-2 !border-indigo-300 !text-indigo-700" title="Apartar los productos del carrito para el cliente cobrando una seña">
          <span class="material-symbols-outlined text-base">bookmark_added</span> Crear Seña
        </button>
        <button id="pos-pick-sena" class="ing-btn-secondary flex items-center gap-2 !border-indigo-300 !text-indigo-700" title="Buscar una seña y cargar sus productos: se descuenta lo que dejó y se cobra la diferencia">
          <span class="material-symbols-outlined text-base">shopping_bag</span> Levantar seña
        </button>
        <button id="pos-new-tab" class="ing-btn-secondary flex items-center gap-2">
          <span class="material-symbols-outlined text-base">add</span> Nueva venta
        </button>
      </div>
    </div>

    <div id="pos-tabs" class="flex gap-1 mb-4 border-b border-[#fff1e6] overflow-x-auto"></div>

    <div class="grid grid-cols-[1fr_420px] gap-5">
      <div>
        <div class="ing-card p-4 mb-4">
          <div class="flex gap-2 items-stretch">
            <div class="relative flex-1">
              <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-[#7d6c5c]">search</span>
              <input id="pos-search" type="text" placeholder="Buscá o escaneá (código, nombre)…" class="ing-input pl-10 w-full" autocomplete="off" />
            </div>
            <button id="pos-open-picker" class="ing-btn-secondary flex items-center gap-2">
              <span class="material-symbols-outlined">grid_view</span> Catálogo
            </button>
          </div>
          <div id="pos-search-results" class="mt-2"></div>
        </div>

        <div id="pos-cart"></div>
      </div>

      <div id="pos-side"></div>
    </div>
  `;

  el.querySelector('#pos-sena').addEventListener('click', () => openPosSenaModal(el));
  el.querySelector('#pos-pick-sena').addEventListener('click', () => openPickSenaModal(el));
  el.querySelector('#pos-new-tab').addEventListener('click', async () => {
    newTab();
    await persistDraft();
    render(el);
  });
  renderTabs(el);
  renderCart(el);

  const search = el.querySelector('#pos-search');
  // El lector de código de barras teclea rapidísimo y manda un Enter al instante.
  // Guardamos cuándo entró el último caracter para distinguir ese Enter "automático"
  // (llega a < SCAN_ENTER_MS del último tecleo) del Enter MANUAL del operador (llega
  // tras una pausa, cuando ya miró el desplegable y el stock). El del lector NO agrega:
  // solo deja el código escrito y los resultados abiertos; agrega el operador a mano.
  const SCAN_ENTER_MS = 150;
  let lastInputTs = 0;
  search.addEventListener('input', () => { lastInputTs = Date.now(); renderSearchResults(el); });
  search.addEventListener('keydown', async (ev) => {
    if (ev.key !== 'Enter') return;
    // Enter disparado por el lector (pegado al tecleo) → ignorar, no agregar.
    if (Date.now() - lastInputTs < SCAN_ENTER_MS) { ev.preventDefault(); return; }
    const q = search.value.trim();
    if (!q) return;
    // Enter manual del operador: si hay match único por code/barcode → agregar directo
    // (con selector de variante si corresponde); si no, agrega el primer resultado.
    const match = state.products.filter(p => p.code?.toLowerCase() === q.toLowerCase() || p.barcode === q);
    if (match.length === 1) { pickAndAdd(match[0], el); return; }
    const first = el.querySelector('#pos-search-results [data-pid]');
    if (first) { const pid = first.dataset.pid; const p = state.products.find(x => x.id === pid); if (p) pickAndAdd(p, el); }
  });
  el.querySelector('#pos-open-picker').addEventListener('click', () => openCatalogPicker(el));
  search.focus();
}

function renderTabs(root) {
  if (!root || !root.isConnected) return;
  const container = root.querySelector('#pos-tabs');
  if (!container) return;
  container.innerHTML = state.tabs.map(t => {
    const active = t.id === state.activeTab;
    const items = t.sale.items.length;
    return `
      <div class="relative group">
        <button data-tab="${t.id}" class="flex items-center gap-2 px-4 py-2.5 border-b-2 text-sm font-bold whitespace-nowrap transition-all
          ${active ? 'border-[#d82f1e] text-[#d82f1e] bg-white' : 'border-transparent text-[#7d6c5c] hover:text-[#d82f1e]'}">
          <span class="material-symbols-outlined text-base">shopping_cart</span>
          ${t.label}
          <span class="text-xs ${active ? 'bg-[#d82f1e] text-white' : 'bg-[#fff1e6] text-[#7d6c5c]'} px-1.5 py-0.5 rounded-full">${items}</span>
        </button>
        ${state.tabs.length > 1 ? `<button data-close="${t.id}" class="absolute -top-1 -right-1 opacity-0 group-hover:opacity-100 w-4 h-4 rounded-full bg-[#241a0d] text-white text-[10px] flex items-center justify-center">×</button>` : ''}
      </div>
    `;
  }).join('');
  container.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', async () => {
    state.activeTab = b.dataset.tab; renderTabs(root); renderCart(root);
  }));
  container.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const id = b.dataset.close;
    const t = state.tabs.find(x => x.id === id);
    if (t?.sale.items.length) {
      const ok = await confirmModal({ title: 'Cerrar venta', message: '¿Descartar esta pestaña? Se perderán los items cargados.', danger: true, confirmLabel: 'Descartar' });
      if (!ok) return;
    }
    if (t?.draftId) await Sales.removeDraft(t.draftId).catch(() => {});
    state.tabs = state.tabs.filter(x => x.id !== id);
    if (state.activeTab === id) state.activeTab = state.tabs[0]?.id || null;
    if (!state.tabs.length) newTab();
    renderTabs(root); renderCart(root);
  }));
}

function renderSearchResults(root) {
  const q = root.querySelector('#pos-search').value.trim().toLowerCase();
  const box = root.querySelector('#pos-search-results');
  if (!q) { box.innerHTML = ''; return; }
  const results = state.products.filter(p =>
    p.name?.toLowerCase().includes(q) || p.code?.toLowerCase().includes(q) || (p.barcode || '').includes(q)
  ).slice(0, 8);
  if (!results.length) { box.innerHTML = `<div class="text-sm text-[#7d6c5c] p-2">Sin resultados</div>`; return; }
  const br = activeBranchId();
  box.innerHTML = `
    <div class="border border-[#fff1e6] rounded-xl overflow-hidden divide-y divide-[#fff1e6] bg-white">
      ${results.map(p => {
        const st = state.stocks.find(s => s.product_id === p.id && s.branch_id === br);
        const qty = st?.qty || 0;
        return `<button data-pid="${p.id}" class="w-full flex items-center justify-between gap-3 px-3 py-2 hover:bg-[#fff8f4] text-left">
          ${thumbBox('p', p.id, { size: 'w-[72px] h-[72px]', zoom: true, title: p.name })}
          <div class="flex-1 min-w-0">
            <div class="font-bold text-sm text-[#241a0d] break-words leading-tight">${p.name}</div>
            <div class="text-xs text-[#7d6c5c] font-mono break-all">${p.code} · Stock: <span class="${qty <= 0 ? 'text-red-600 font-bold' : ''}">${qty}</span></div>
          </div>
          <div class="text-right">
            <div class="font-bold text-[#d82f1e] whitespace-nowrap">${money(p.price)}</div>
          </div>
        </button>`;
      }).join('')}
    </div>
  `;
  box.querySelectorAll('[data-pid]').forEach(b => b.addEventListener('click', () => {
    const p = state.products.find(x => x.id === b.dataset.pid);
    if (p) pickAndAdd(p, root);
  }));
  loadThumbs(box); // fotos de los productos encontrados
}

// ===== Cart =====
// Si el producto tiene variantes, abre el selector; si no, agrega directo.
async function pickAndAdd(product, root) {
  if (product?.has_variants && (product.variants || []).length > 1) {
    const variant = await openVariantPicker(product);
    if (variant) addToCart(product, 1, variant);
  } else {
    addToCart(product);
  }
  if (root) { const s = root.querySelector('#pos-search'); if (s) s.value = ''; renderSearchResults(root); renderCart(root); }
}

// Modal para elegir la variante (talle/color) con su stock en la sucursal activa.
function openVariantPicker(product) {
  const br = activeBranchId();
  const variants = product.variants || [];
  return openModal({
    title: `Elegí variante · ${product.name}`,
    size: 'md',
    bodyHTML: `
      <div class="space-y-2">
        ${variants.map((v, i) => {
          const qty = v.stocks?.[br]?.qty ?? 0;
          const price = v.price_override ?? product.price;
          const label = Object.values(v.attributes || {})[0] || v.name || `Variante ${i + 1}`;
          return `<button data-vi="${i}" class="w-full flex items-center justify-between gap-3 px-3 py-2 border border-[#fff1e6] rounded-xl hover:border-[#d82f1e] text-left">
            <div><div class="font-bold text-sm">${escapeHtml(label)}</div><div class="text-xs text-[#7d6c5c]">Stock: <span class="${qty <= 0 ? 'text-red-600 font-bold' : ''}">${qty}</span></div></div>
            <div class="font-black text-[#d82f1e]">${money(price)}</div>
          </button>`;
        }).join('')}
      </div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button>`,
    onOpen: (el, close) => {
      el.querySelectorAll('[data-vi]').forEach(b => b.addEventListener('click', () => close(variants[Number(b.dataset.vi)])));
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
    },
  });
}

function addToCart(product, qty = 1, variant = null) {
  const sale = activeSale();
  const variantId = variant?.id || product.variant_id || null;
  const ex = sale.items.find(it => it.product_id === product.id && it.variant_id === variantId && !it.manual);
  if (ex) { ex.qty = (Number(ex.qty) || 0) + qty; ex.subtotal = Sales.computeItemSubtotal(ex); }
  else {
    const vLabel = variant ? (Object.values(variant.attributes || {})[0] || variant.name) : null;
    const item = {
      product_id: product.id,
      variant_id: variantId,
      variant_name: vLabel,
      name: vLabel ? `${product.name} · ${vLabel}` : product.name,
      code: variant?.code || product.code,
      qty,
      unit_price: Number(variant?.price_override ?? product.price) || 0,
      discount_pct: 0,
      discount_fixed: 0,
      cost_snapshot: Number(variant?.cost_override ?? product.cost) || 0,
    };
    item.subtotal = Sales.computeItemSubtotal(item);
    sale.items.push(item);
  }
  persistDraft();
}

function renderCart(root) {
  if (!root || !root.isConnected) return;
  const container = root.querySelector('#pos-cart');
  if (!container) return;
  const tab = activeTab();
  if (!tab) return;
  const sale = tab.sale;
  const totals = Sales.computeTotals(sale);

  if (!sale.items.length) {
    container.innerHTML = `
      <div class="ing-card p-8 text-center">
        <span class="material-symbols-outlined text-6xl text-[#c9b6a4]">shopping_cart</span>
        <h3 class="font-black text-xl text-[#241a0d] mt-2">Carrito vacío</h3>
        <p class="text-sm text-[#7d6c5c]">Buscá un producto o escaneá un código para empezar.</p>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="ing-card overflow-hidden">
        <div class="grid grid-cols-[48px_1fr_120px_140px_90px_140px_40px] min-[1500px]:grid-cols-[88px_1fr_120px_140px_90px_140px_40px] gap-3 px-4 py-2 bg-[#fff8f4] text-xs font-bold text-[#7d6c5c] uppercase">
          <div>#</div><div>Producto</div><div class="text-center">Cant.</div><div class="text-right">Precio</div><div class="text-center">Dto %</div><div class="text-right">Subtotal</div><div></div>
        </div>
        <div class="divide-y divide-[#fff1e6]">
          ${sale.items.map((it, i) => cartRow(it, i)).join('')}
        </div>
      </div>
    `;
    container.querySelectorAll('[data-item-qty-plus]').forEach(b => b.addEventListener('click', () => { const i = Number(b.dataset.itemQtyPlus); sale.items[i].qty++; sale.items[i].subtotal = Sales.computeItemSubtotal(sale.items[i]); persistDraft(); renderCart(root); }));
    container.querySelectorAll('[data-item-qty-minus]').forEach(b => b.addEventListener('click', () => { const i = Number(b.dataset.itemQtyMinus); sale.items[i].qty = Math.max(1, (sale.items[i].qty || 1) - 1); sale.items[i].subtotal = Sales.computeItemSubtotal(sale.items[i]); persistDraft(); renderCart(root); }));
    container.querySelectorAll('[data-item-qty-input]').forEach(inp => inp.addEventListener('change', () => { const i = Number(inp.dataset.itemQtyInput); sale.items[i].qty = Math.max(1, Number(inp.value) || 1); sale.items[i].subtotal = Sales.computeItemSubtotal(sale.items[i]); persistDraft(); renderCart(root); }));
    container.querySelectorAll('[data-item-discount]').forEach(inp => inp.addEventListener('change', () => { const i = Number(inp.dataset.itemDiscount); sale.items[i].discount_pct = Math.min(100, Math.max(0, Number(inp.value) || 0)); sale.items[i].subtotal = Sales.computeItemSubtotal(sale.items[i]); persistDraft(); renderCart(root); }));
    container.querySelectorAll('[data-item-remove]').forEach(b => b.addEventListener('click', () => { const i = Number(b.dataset.itemRemove); sale.items.splice(i, 1); persistDraft(); renderCart(root); }));
    container.querySelectorAll('[data-item-edit-price]').forEach(el => el.addEventListener('dblclick', () => { const i = Number(el.dataset.itemEditPrice); editItemPrice(root, i); }));
    loadThumbs(container); // fotos de los productos del carrito
  }

  renderSide(root, totals);
}

function cartRow(it, i) {
  return `
    <div class="grid grid-cols-[48px_1fr_120px_140px_90px_140px_40px] min-[1500px]:grid-cols-[88px_1fr_120px_140px_90px_140px_40px] gap-3 px-4 py-2 items-center hover:bg-[#fff8f4]">
      <div class="relative w-12 h-12 min-[1500px]:w-[88px] min-[1500px]:h-[88px]">
        ${thumbBox('p', it.manual ? '' : it.product_id, { size: 'w-12 h-12 min-[1500px]:w-[88px] min-[1500px]:h-[88px]', zoom: true, title: it.name })}
        <span class="absolute -top-1.5 -left-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[#241a0d] text-white text-[10px] font-bold flex items-center justify-center border border-white">${i + 1}</span>
      </div>
      <div class="min-w-0">
        <div class="font-bold text-sm text-[#241a0d] break-words leading-tight">${it.name}</div>
        <div class="text-[10px] text-[#7d6c5c] font-mono break-all">${it.code || ''}</div>
      </div>
      <div class="flex items-center justify-center gap-1">
        <button data-item-qty-minus="${i}" class="w-8 h-8 rounded-md bg-[#fff1e6] text-[#7d6c5c] hover:bg-[#d82f1e] hover:text-white flex items-center justify-center font-bold">−</button>
        <input data-item-qty-input="${i}" type="number" min="1" value="${it.qty}" class="w-14 h-8 text-center border border-[#fff1e6] rounded-md text-sm font-bold" />
        <button data-item-qty-plus="${i}" class="w-8 h-8 rounded-md bg-[#fff1e6] text-[#7d6c5c] hover:bg-[#d82f1e] hover:text-white flex items-center justify-center font-bold">+</button>
      </div>
      <div data-item-edit-price="${i}" class="text-right font-bold text-sm text-[#241a0d] cursor-pointer hover:text-[#d82f1e]" title="Doble-click para editar">${money(it.unit_price)}</div>
      <div class="flex items-center justify-center">
        <input data-item-discount="${i}" type="number" min="0" max="100" value="${it.discount_pct || 0}" class="w-16 h-8 text-center border border-[#fff1e6] rounded-md text-sm" />
      </div>
      <div class="text-right font-bold text-sm text-[#d82f1e]">${money(it.subtotal || 0)}</div>
      <div>
        <button data-item-remove="${i}" class="w-7 h-7 rounded-md text-[#7d6c5c] hover:bg-red-50 hover:text-red-600 flex items-center justify-center">
          <span class="material-symbols-outlined text-base">delete</span>
        </button>
      </div>
    </div>
  `;
}

async function editItemPrice(root, i) {
  const sale = activeSale();
  const it = sale.items[i];
  await openModal({
    title: `Editar precio · ${it.name}`,
    size: 'sm',
    bodyHTML: `
      <label class="text-xs font-bold text-[#7d6c5c] uppercase">Precio unitario</label>
      <input id="epp" type="number" step="0.01" value="${it.unit_price}" class="ing-input w-full mt-1" />
      <p class="text-xs text-[#7d6c5c] mt-2">El precio original en catálogo no cambia.</p>
    `,
    footerHTML: `
      <button class="ing-btn-secondary" data-act="cancel">Cancelar</button>
      <button class="ing-btn-primary" data-act="ok">Aplicar</button>
    `,
    onOpen: (el, close) => {
      const inp = el.querySelector('#epp');
      inp.focus(); inp.select();
      const go = () => {
        const v = Math.max(0, Number(inp.value) || 0);
        it.unit_price = v;
        it.subtotal = Sales.computeItemSubtotal(it);
        persistDraft();
        close(true);
      };
      el.querySelector('[data-act="ok"]').addEventListener('click', go);
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(); });
    },
  });
  renderCart(root);
}

// ===== Panel lateral: cliente, vendedor, totales, pagos =====
function renderSide(root, totals) {
  if (!root || !root.isConnected) return;
  const sale = activeSale();
  if (!sale) return;
  const side = root.querySelector('#pos-side');
  if (!side) return;
  const paid = round2((sale.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const pending = round2(totals.total - paid);

  side.innerHTML = `
    <div class="ing-card p-4 space-y-4 sticky top-4">
      <div>
        <div class="text-xs font-bold text-[#7d6c5c] uppercase mb-1">Cliente</div>
        <div id="pos-cust-box">${customerBoxHTML(sale)}</div>
      </div>

      <div>
        <div class="text-xs font-bold text-[#7d6c5c] uppercase mb-1">Vendedor ${sellerOptional() ? '<span class="normal-case font-semibold">(opcional)</span>' : '<span class="text-[#d82f1e]">*</span>'}</div>
        <select id="pos-seller" class="ing-input w-full">
          <option value="">${sellerOptional() ? '— Sin vendedor —' : '— Elegí el vendedor —'}</option>
          ${state.employees.map(e => `<option value="${e.id}" ${sale.seller_id===e.id?'selected':''}>${e.name} ${e.lastname||''}</option>`).join('')}
        </select>
      </div>

      <div class="grid grid-cols-2 gap-2">
        <div>
          <div class="text-[10px] font-bold text-[#7d6c5c] uppercase flex items-center gap-1">Dto <span class="text-base leading-none font-black text-[#d82f1e]">%</span></div>
          <input id="pos-dpct" type="number" min="0" max="100" value="${sale.discount_global_pct||0}" class="ing-input w-full" />
        </div>
        <div>
          <div class="text-[10px] font-bold text-[#7d6c5c] uppercase flex items-center gap-1">Dto <span class="text-base leading-none font-black text-[#d82f1e]">$</span></div>
          <input id="pos-dfix" type="number" min="0" value="${sale.discount_global_fixed||0}" class="ing-input w-full" />
        </div>
        <div>
          <div class="text-[10px] font-bold text-[#7d6c5c] uppercase flex items-center gap-1">Recargo <span class="text-base leading-none font-black text-[#d82f1e]">%</span></div>
          <input id="pos-spct" type="number" min="0" value="${sale.surcharge_global_pct||0}" class="ing-input w-full" />
        </div>
        <div>
          <div class="text-[10px] font-bold text-[#7d6c5c] uppercase flex items-center gap-1">Recargo <span class="text-base leading-none font-black text-[#d82f1e]">$</span></div>
          <input id="pos-sfix" type="number" min="0" value="${sale.surcharge_global_fixed||0}" class="ing-input w-full" />
        </div>
      </div>

      <div class="bg-[#fff8f4] rounded-xl p-3 space-y-1 text-sm">
        <div class="flex justify-between"><span class="text-[#7d6c5c]">Subtotal items</span><span class="font-bold">${money(totals.items_subtotal)}</span></div>
        ${totals.discount_total > 0 ? `<div class="flex justify-between text-green-700"><span>Descuento</span><span>− ${money(totals.discount_total)}</span></div>` : ''}
        ${totals.surcharge_total > 0 ? `<div class="flex justify-between text-orange-700"><span>Recargo</span><span>+ ${money(totals.surcharge_total)}</span></div>` : ''}
        <div class="flex justify-between border-t border-[#fff1e6] pt-1 mt-1">
          <span class="font-black text-[#241a0d]">TOTAL</span>
          <span class="font-black text-xl text-[#d82f1e]">${money(totals.total)}</span>
        </div>
        ${senaSummaryHTML(sale, totals)}
      </div>

      <div>
        <div class="flex items-center justify-between mb-1">
          <div class="text-xs font-bold text-[#7d6c5c] uppercase">Pagos</div>
          <button id="pos-add-pay" class="text-xs font-bold text-[#d82f1e] flex items-center gap-1"><span class="material-symbols-outlined text-sm">add</span> Agregar</button>
        </div>
        <div id="pos-pay-list" class="space-y-2">
          ${(sale.payments || []).map((p, i) => payRow(p, i)).join('')}
        </div>
        <div class="mt-2 text-xs flex justify-between ${Math.abs(pending) > 0.01 ? 'text-orange-600 font-bold' : 'text-green-700'}">
          <span>Pagado ${money(paid)}</span>
          <span>${pending > 0.01 ? `Falta ${money(pending)}` : pending < -0.01 ? `Vuelto ${money(-pending)}` : 'OK'}</span>
        </div>
      </div>

      <div class="space-y-2 pt-2 border-t border-[#fff1e6]">
        <button id="pos-confirm" class="w-full ing-btn-primary text-base py-3 flex items-center justify-center gap-2">
          <span class="material-symbols-outlined">payments</span> Medio de pago
        </button>
      </div>
    </div>
  `;

  wireCustomerBox(root, side, sale, totals);
  side.querySelector('#pos-seller').addEventListener('change', (ev) => { sale.seller_id = ev.target.value || null; ev.target.classList.toggle('!border-[#d82f1e]', !sale.seller_id && !sellerOptional()); persistDraft(); });
  ['dpct', 'dfix', 'spct', 'sfix'].forEach(k => {
    const map = { dpct: 'discount_global_pct', dfix: 'discount_global_fixed', spct: 'surcharge_global_pct', sfix: 'surcharge_global_fixed' };
    side.querySelector(`#pos-${k}`).addEventListener('change', (ev) => { sale[map[k]] = Math.max(0, Number(ev.target.value) || 0); persistDraft(); renderCart(root); });
  });
  side.querySelector('#pos-add-pay').addEventListener('click', () => {
    // Sin método por defecto: el cajero elige la forma de pago conscientemente.
    sale.payments.push({ method_id: '', amount: round2(Math.max(0, pending)) });
    persistDraft(); renderCart(root);
  });
  wireMethodPickers(side);
  side.querySelectorAll('[data-pay-method]').forEach(s => s.addEventListener('change', (ev) => { const i = Number(s.dataset.payMethod); sale.payments[i].method_id = ev.target.value; sale.payments[i].promo_id = null; sale.payments[i].promo_set = false; persistDraft(); renderCart(root); }));
  wirePromoChips(side, sale, () => renderCart(root));
  side.querySelectorAll('[data-pay-amount]').forEach(inp => inp.addEventListener('change', (ev) => { const i = Number(inp.dataset.payAmount); sale.payments[i].amount = Math.max(0, Number(ev.target.value) || 0); persistDraft(); renderCart(root); }));
  side.querySelectorAll('[data-pay-remove]').forEach(b => b.addEventListener('click', () => { const i = Number(b.dataset.payRemove); sale.payments.splice(i, 1); persistDraft(); renderCart(root); }));
  side.querySelector('#pos-confirm').addEventListener('click', () => openCobroModal(root));
}

// Promos activas (del mes) de una forma de pago, y lookup por id. Las carga refreshData.
function promosForMethod(methodId) {
  return (state.promos || []).filter(pr => pr.method_id === methodId);
}
function findPromoById(promoId) {
  return (state.promos || []).find(pr => pr.id === promoId) || null;
}
// Descuento que el CLIENTE ve de su banco con una promo (capeado al tope si hay). Es SOLO
// informativo: NUNCA cambia el total de la venta. El cliente lo recibe por su banco/tarjeta;
// el comercio cobra el monto completo. Sirve para avisarle al cliente en caja.
function promoCustomerDiscount(amount, promo) {
  if (!promo || !(Number(promo.discount_pct) > 0)) return { disc: 0, capped: false };
  const raw = (Number(amount) || 0) * Number(promo.discount_pct) / 100;
  const tope = Number(promo.tope_amount) || 0;
  const capped = tope > 0 && raw > tope;
  return { disc: round2(capped ? tope : raw), capped };
}

// ===== Modal de cobro (se abre con el botón "Medio de pago") =====
// Casi a pantalla completa: a la izquierda los medios (y "Usar vale"), a la derecha el total,
// los montos y el botón de cobrar. En pantallas angostas las dos partes se apilan.
// Pregunta la(s) forma(s) de pago (permite mixto), sin efectivo por defecto, y recién
// al "Confirmar venta" ejecuta la venta.
// Señas: una seña cubre como máximo lo que falta pagar. Si es MAYOR que la venta, se aplica
// solo lo necesario y el resto queda como sobrante a devolverle al cliente (sena_left).
// Los vales se respetan primero; las señas se reparten en el orden en que se agregaron.
function allocateSenaPayments(sale, total) {
  const pays = sale.payments || [];
  const vales = round2(pays.filter(p => p.method_id === 'credit_note').reduce((n, p) => n + (Number(p.amount) || 0), 0));
  let remaining = Math.max(0, round2(total - vales));
  let leftover = 0;
  for (const p of pays) {
    if (p.method_id !== 'sena') continue;
    const full = Number(p.sena_amount ?? p.amount) || 0; // drafts viejos no traen sena_amount
    p.sena_amount = full;
    p.amount = round2(Math.min(full, remaining));
    remaining = round2(remaining - p.amount);
    p.sena_left = round2(full - p.amount) > 0.01 ? round2(full - p.amount) : 0;
    leftover = round2(leftover + p.sena_left);
  }
  return leftover;
}

// Medio elegido para devolver el sobrante de seña (por defecto, el mismo con que se dejó).
function senaRefundMethod(sale) {
  const methods = state.paymentMethods || [];
  const firstSena = (sale.payments || []).find(p => p.method_id === 'sena' && p.sena_left > 0);
  const id = sale.sena_refund_method || firstSena?.sena_method_id;
  return methods.find(m => m.id === id) || methods.find(m => m.affects_cash) || methods[0] || null;
}

// Vendedor OBLIGATORIO en el POS (pedido del dueño 2026-11-28: 68 ventas de noviembre quedaron
// sin vendedor y no entran en el ranking). Las ventas web / Mercado Libre no pasan por acá.
// Si la sucursal no tiene vendedores cargados no se bloquea (no habría a quién elegir).
// PAUSA de fiestas (pedido del dueño 2026-12-23): el 23 y 24 de diciembre de 2026 el vendedor
// es opcional para cobrar más rápido. Desde el 25/12 a las 00:00 vuelve a ser obligatorio solo.
const SELLER_OPTIONAL_UNTIL = new Date('2026-12-25T00:00:00-03:00').getTime();
const sellerOptional = () => Date.now() < SELLER_OPTIONAL_UNTIL;
function sellerMissing(root, sale) {
  if (sellerOptional()) return false;
  const emps = state.employees || [];
  if (!emps.length || emps.some(e => e.id === sale.seller_id)) return false;
  toast('Elegí el vendedor antes de cobrar la venta', 'warn');
  const sel = root?.querySelector?.('#pos-seller');
  if (sel) { sel.classList.add('!border-[#d82f1e]'); sel.scrollIntoView({ block: 'center', behavior: 'smooth' }); sel.focus(); }
  return true;
}

async function openCobroModal(root) {
  const sale = activeSale();
  if (!sale) return;
  if (!sale.items.length) { toast('El carrito está vacío', 'warn'); return; }
  if (sellerMissing(root, sale)) return;
  const totals = Sales.computeTotals(sale);
  allocateSenaPayments(sale, totals.total);
  // Arrancar con una fila vacía (sin método) si no hay pagos cargados.
  if (!sale.payments.length) sale.payments = [{ method_id: '', amount: round2(totals.total) }];

  // Pregunta de confirmación cuando se cobra con 2 o más medios (se muestra en el mismo modal).
  let askMulti = false;
  const regular = () => sale.payments.filter(p => !isFixedPay(p));

  const bodyHTML = () => {
    const senaLeft = allocateSenaPayments(sale, totals.total);
    const refundM = senaLeft > 0 ? senaRefundMethod(sale) : null;
    const paid = round2((sale.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
    const pending = round2(totals.total - paid);
    const exact = Math.abs(pending) <= 0.01;
    const allChosen = sale.payments.length > 0 && !sale.payments.some(p => !p.method_id);
    const reg = regular();
    const promoPending = reg.find(needsPromo) || null;
    // Con varios medios, ninguno puede quedar en $0 (sería un pago vacío).
    const zeroPay = reg.length > 1 ? reg.find(p => p.method_id && !(Number(p.amount) > 0)) : null;
    const canConfirm = allChosen && exact && !promoPending && !zeroPay;
    const nameOf = (p) => (state.paymentMethods || []).find(m => m.id === p.method_id)?.name || p.method_id;
    const aviso = promoPending
      ? `Elegí la promo de <b>${escapeHtml(nameOf(promoPending))}</b> (o "Sin promo") para poder cobrar.`
      : zeroPay
        ? `<b>${escapeHtml(nameOf(zeroPay))}</b> está en $0: poné cuánto se paga con ese medio o quitalo.`
        : '';
    const estado = pending > 0.01
      ? `<span class="text-orange-600 font-bold">Falta ${money(pending)}</span>`
      : pending < -0.01
        ? `<span class="text-orange-600 font-bold">Se pasó ${money(-pending)} — ajustá los montos</span>`
        : `<span class="text-green-700 font-bold">Monto exacto ✓</span>`;
    const hasVale = sale.payments.some(p => p.method_id === 'credit_note');
    return `
      <div class="grid grid-cols-1 lg:grid-cols-5 gap-6 lg:gap-8">
      <div class="lg:col-span-3">
          <div class="text-sm font-bold text-[#7d6c5c] uppercase mb-2">Elegí el medio de pago <span class="normal-case font-normal">— tocá uno o más</span></div>
          <div class="grid grid-cols-3 xl:grid-cols-4 gap-3 xl:gap-4">
            ${(state.paymentMethods || []).map(m => {
              const on = reg.some(p => p.method_id === m.id);
              return `<button type="button" data-quick="${escapeHtml(m.id)}" title="${escapeHtml(m.name)}" aria-pressed="${on}" class="relative flex flex-col items-center justify-center gap-2 p-3 min-h-[min(120px,15vh)] xl:min-h-[min(150px,16vh)] rounded-2xl border-2 transition-all hover:border-[#d82f1e] hover:bg-[#fff8f4] dark:hover:bg-[#2a2018] ${on ? 'border-[#d82f1e] bg-[#fff1e6] dark:bg-[#2a2018]' : 'border-[#f5dfca] dark:border-[#3a2e24]'}">
                ${on ? '<span class="material-symbols-outlined absolute top-1.5 right-1.5 text-[22px] text-[#d82f1e]">check_circle</span>' : ''}
                ${payLogoHtml(m, { size: 64, w: 120, rounded: 12 })}
                <span class="text-base font-bold leading-tight text-center text-[#241a0d] dark:text-[#fff1e6] line-clamp-2">${escapeHtml(m.name)}</span>
              </button>`;
            }).join('')}
          </div>
          <button type="button" data-vale ${hasVale ? 'disabled' : ''} class="mt-4 ing-btn-secondary text-sm flex items-center justify-center gap-1 ${hasVale ? 'opacity-50 cursor-not-allowed' : ''}"><span class="material-symbols-outlined text-base">local_activity</span> ${hasVale ? 'Vale aplicado' : 'Usar vale'}</button>
      </div>
      <div class="lg:col-span-2 space-y-4">
        ${senaCovered(sale) > 0 ? `
        <div class="bg-[#fff8f4] rounded-xl p-3 space-y-1 text-sm">
          <div class="flex justify-between"><span class="text-[#7d6c5c]">Total de la venta</span><span class="font-bold">${money(totals.total)}</span></div>
          ${senaPays(sale).map(p => `<div class="flex justify-between text-indigo-700"><span>Seña #${escapeHtml(p.sena_number)} (ya pagada)</span><span class="font-bold">− ${money(p.amount)}</span></div>`).join('')}
          <div class="flex justify-between items-center border-t border-[#f5dfca] pt-1"><span class="font-black text-[#241a0d]">RESTA COBRAR</span><span class="font-black text-2xl text-[#d82f1e]">${money(Math.max(0, totals.total - senaCovered(sale)))}</span></div>
        </div>` : `
        <div class="bg-[#fff8f4] rounded-xl p-3 flex justify-between items-center">
          <span class="font-black text-[#241a0d]">TOTAL A COBRAR</span>
          <span class="font-black text-3xl text-[#d82f1e]">${money(totals.total)}</span>
        </div>`}
        <div>
          <div class="flex items-center justify-between mb-2">
            <div class="text-sm font-bold text-[#7d6c5c] uppercase">Formas de pago (podés combinar)</div>
            <button type="button" data-add class="text-sm font-bold text-[#d82f1e] flex items-center gap-1"><span class="material-symbols-outlined text-base">add</span> Agregar</button>
          </div>
          <div class="space-y-3">${sale.payments.map((p, i) => payRow(p, i, true)).join('')}</div>
          <div class="mt-3 text-base flex justify-between"><span class="text-[#7d6c5c]">Pagado ${money(paid)}</span>${estado}</div>
          ${reg.length === 2 ? `<div class="text-xs text-[#7d6c5c] mt-1">Escribí el monto de uno y el otro se completa solo.</div>` : ''}
        </div>
        ${senaLeft > 0 ? `
        <div class="bg-indigo-50 border border-indigo-200 rounded-xl p-3">
          <div class="text-sm font-bold text-indigo-800">La seña es mayor que la venta: sobran ${money(senaLeft)}</div>
          <label class="block text-xs font-bold text-[#7d6c5c] uppercase mt-2 mb-1">¿Cómo se le devuelve el sobrante al cliente?</label>
          <select data-sena-refund class="ing-input w-full">
            ${(state.paymentMethods || []).map(m => `<option value="${m.id}" ${refundM && refundM.id === m.id ? 'selected' : ''}>${escapeHtml(m.name)}</option>`).join('')}
          </select>
          <div class="text-xs mt-1 font-bold ${refundM?.affects_cash ? 'text-[#d82f1e]' : 'text-[#7d6c5c]'}">${refundM?.affects_cash ? `Salen ${money(senaLeft)} de la caja.` : 'No impacta en la caja.'}</div>
        </div>` : ''}
        ${aviso ? `<div class="text-xs bg-amber-50 dark:bg-[#3a2a12] border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 rounded-lg px-3 py-2 flex items-start gap-1.5"><span class="material-symbols-outlined text-sm leading-none mt-0.5">warning</span><span>${aviso}</span></div>` : ''}
        ${askMulti && canConfirm ? `
        <div class="rounded-xl border-2 border-[#d82f1e] p-3 space-y-2" data-multi-box>
          <div class="font-black text-[#241a0d] dark:text-[#fff1e6]">¿Seguro que querés cobrar con ${reg.length} medios de pago?</div>
          <div class="space-y-1">
            ${sale.payments.map(p => {
              const m = (state.paymentMethods || []).find(x => x.id === p.method_id);
              const promo = p.promo_id ? findPromoById(p.promo_id) : null;
              const label = p.method_id === 'credit_note' ? `Vale ${escapeHtml(p.code || '')}` : p.method_id === 'sena' ? `Seña #${p.sena_number}` : escapeHtml(m?.name || p.method_id);
              return `<div class="flex items-center gap-2 text-sm">
                ${m ? payLogoHtml(m, { size: 24, w: 40, rounded: 6 }) : ''}
                <span class="flex-1 min-w-0"><b>${label}</b>${promo ? ` <span class="text-xs text-[#7d6c5c]">· ${escapeHtml(promo.name)}</span>` : ''}</span>
                <span class="font-black">${money(p.amount || 0)}</span>
              </div>`;
            }).join('')}
          </div>
          <div class="flex gap-2 pt-1">
            <button type="button" data-multi-no class="flex-1 ing-btn-secondary text-sm">No, revisar</button>
            <button type="button" data-multi-yes class="flex-1 ing-btn-primary text-sm flex items-center justify-center gap-1"><span class="material-symbols-outlined text-base">check_circle</span> Sí, cobrar</button>
          </div>
        </div>` : `
        <button type="button" data-cobrar ${canConfirm ? '' : 'disabled'} class="w-full ing-btn-primary !text-xl !py-4 flex items-center justify-center gap-2 ${canConfirm ? '' : 'opacity-50 cursor-not-allowed'}">
          <span class="material-symbols-outlined !text-3xl">check_circle</span> Confirmar venta
        </button>`}
      </div>
      </div>`;
  };

  await openModal({
    title: 'Medio de pago',
    size: 'full',
    bodyHTML: `<div id="cobro-body">${bodyHTML()}</div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button>`,
    onOpen: (el, close) => {
      // Cualquier cambio vuelve a pedir la confirmación de "varios medios" (keepAsk la conserva).
      const redraw = (keepAsk = false) => { askMulti = keepAsk === true; el.querySelector('#cobro-body').innerHTML = bodyHTML(); wire(); };
      const restFor = () => {
        const fixedPaid = round2(sale.payments.filter(isFixedPay).reduce((s, p) => s + (Number(p.amount) || 0), 0));
        return round2(Math.max(0, totals.total - fixedPaid));
      };
      const wire = () => {
        wireMethodPickers(el.querySelector('#cobro-body'));
        el.querySelector('[data-sena-refund]')?.addEventListener('change', (ev) => {
          sale.sena_refund_method = ev.target.value; persistDraft(); redraw();
        });
        el.querySelectorAll('[data-quick]').forEach(b => b.addEventListener('click', () => {
          // Selección múltiple: tocar un medio lo agrega; tocarlo de nuevo lo quita. Los pagos
          // fijos (vale/seña) se conservan. El primero cubre todo lo que falta; al sumar otro
          // se le pide el monto y el anterior se ajusta solo (ver data-pay-amount).
          const id = b.dataset.quick;
          const rest = restFor();
          sale.payments = sale.payments.filter(p => isFixedPay(p) || p.method_id); // fuera filas vacías
          let focusIdx = -1;
          if (regular().some(p => p.method_id === id)) {
            sale.payments = sale.payments.filter(p => isFixedPay(p) || p.method_id !== id);
            const left = regular();
            if (left.length === 1) left[0].amount = rest;
          } else {
            const paidReg = round2(regular().reduce((s, p) => s + (Number(p.amount) || 0), 0));
            const had = regular().length;
            sale.payments.push({ method_id: id, promo_id: null, promo_set: false, amount: round2(Math.max(0, rest - paidReg)) });
            if (had >= 1) focusIdx = sale.payments.length - 1;
          }
          persistDraft(); redraw();
          if (focusIdx >= 0) { const inp = el.querySelector(`[data-pay-amount="${focusIdx}"]`); if (inp) { inp.focus(); inp.select(); } }
        }));
        el.querySelector('[data-vale]')?.addEventListener('click', () => {
          // El vale cubre hasta lo que falta sin contar los otros medios (que se reacomodan después).
          applyVale(root, sale, totals, {
            pending: restFor(),
            after: () => {
              const rest = restFor();
              sale.payments = sale.payments.filter(p => isFixedPay(p) || p.method_id); // fuera filas vacías
              const left = regular();
              if (left.length === 1) left[0].amount = rest;
              if (!left.length && rest > 0.01) sale.payments.push({ method_id: '', promo_id: null, promo_set: false, amount: rest });
              persistDraft(); redraw();
            },
          });
        });
        el.querySelector('[data-add]')?.addEventListener('click', () => {
          const paid = round2((sale.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0));
          sale.payments.push({ method_id: '', promo_id: null, promo_set: false, amount: round2(Math.max(0, totals.total - paid)) });
          persistDraft(); redraw();
        });
        el.querySelectorAll('[data-pay-method]').forEach(s => s.addEventListener('change', (ev) => {
          const i = Number(s.dataset.payMethod);
          sale.payments[i].method_id = ev.target.value;
          sale.payments[i].promo_id = null; // las promos dependen de la forma de pago elegida
          sale.payments[i].promo_set = false;
          persistDraft(); redraw();
        }));
        wirePromoChips(el.querySelector('#cobro-body'), sale, () => redraw());
        el.querySelectorAll('[data-pay-amount]').forEach(inp => inp.addEventListener('change', (ev) => {
          const p = sale.payments[Number(inp.dataset.payAmount)];
          p.amount = Math.max(0, Number(ev.target.value) || 0);
          // Con exactamente dos medios, el otro se completa con lo que falta.
          const two = regular();
          if (two.length === 2 && two.includes(p)) {
            const other = two.find(x => x !== p);
            other.amount = round2(Math.max(0, restFor() - p.amount));
          }
          persistDraft(); redraw();
        }));
        el.querySelectorAll('[data-pay-remove]').forEach(b => b.addEventListener('click', () => { sale.payments.splice(Number(b.dataset.payRemove), 1); persistDraft(); redraw(); }));
        const cobrar = async () => { close(true); await confirmSale(root); };
        el.querySelector('[data-cobrar]')?.addEventListener('click', async () => {
          // Con 2 o más medios se pregunta antes de cobrar (evita un medio agregado sin querer).
          if (regular().length >= 2) { redraw(true); el.querySelector('[data-multi-box]')?.scrollIntoView({ block: 'nearest' }); return; }
          await cobrar();
        });
        el.querySelector('[data-multi-no]')?.addEventListener('click', () => redraw());
        el.querySelector('[data-multi-yes]')?.addEventListener('click', cobrar);
      };
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      wire();
    },
  });
  // Al cerrar el modal (cobrar o cancelar) refrescamos el panel para reflejar los pagos.
  renderCart(root);
}

// Vale y seña son pagos "fijos": no se eligen del listado de medios ni llevan promo.
const isFixedPay = (p) => p.method_id === 'credit_note' || p.method_id === 'sena';

// El medio tiene promos cargadas y todavía no se eligió ninguna (ni "Sin promo"): el cobro
// lo pregunta y no deja confirmar hasta que se elija (así la promo no se olvida).
function needsPromo(p) {
  return !!p.method_id && !isFixedPay(p) && !p.promo_id && !p.promo_set && promosForMethod(p.method_id).length > 0;
}

// Promos del medio como botones visibles (antes era un desplegable que pasaba desapercibido).
// big = modal de cobro: grilla de botones del mismo tamaño, texto centrado (nombre + detalle).
function promoChipsHtml(p, i, promos, big = false) {
  const pending = needsPromo(p);
  if (big) {
    const detail = (pr) => [Number(pr.installments) > 1 ? `${pr.installments} cuotas` : '', Number(pr.discount_pct) > 0 ? `${pr.discount_pct}% desc` : ''].filter(Boolean).join(' · ');
    const card = (id, name, sub, on) => `<button type="button" data-pay-promo="${i}" data-promo="${escapeHtml(id)}" aria-pressed="${on}" class="min-h-[64px] px-2 py-2 rounded-xl border-2 flex flex-col items-center justify-center text-center gap-0.5 transition-all ${on ? 'bg-[#d82f1e] border-[#d82f1e] text-white' : 'bg-white dark:bg-[#1f1712] border-[#f5dfca] dark:border-[#3a2e24] text-[#241a0d] dark:text-[#fff1e6] hover:border-[#d82f1e]'}">
        <span class="text-base font-black leading-tight">${name}</span>
        ${sub ? `<span class="text-xs font-bold leading-tight ${on ? 'text-white/90' : 'text-[#7d6c5c]'}">${sub}</span>` : ''}
      </button>`;
    return `
      <div class="rounded-xl p-3 ${pending ? 'bg-amber-50 dark:bg-[#3a2a12] border border-amber-300 dark:border-amber-700' : 'bg-[#fff8f4] dark:bg-[#2a2018]'}">
        <div class="text-sm font-bold uppercase text-center ${pending ? 'text-amber-900 dark:text-amber-200' : 'text-[#7d6c5c]'}">¿Con qué promo se paga?${pending ? ' Elegí una' : ''}</div>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-2">
          ${card('', 'Sin promo', '', !p.promo_id && !!p.promo_set)}
          ${promos.map(pr => card(pr.id, escapeHtml(pr.name), detail(pr), p.promo_id === pr.id)).join('')}
        </div>
      </div>`;
  }
  const chip = (id, text, on) => `<button type="button" data-pay-promo="${i}" data-promo="${escapeHtml(id)}" class="px-2.5 py-1 rounded-full border-2 text-xs font-bold leading-tight text-left transition-all ${on ? 'bg-[#d82f1e] border-[#d82f1e] text-white' : 'border-[#f5dfca] dark:border-[#3a2e24] text-[#241a0d] dark:text-[#fff1e6] hover:border-[#d82f1e]'}">${text}</button>`;
  const desc = (pr) => `${escapeHtml(pr.name)}${Number(pr.installments) > 1 ? ` · ${pr.installments} cuotas` : ''}${Number(pr.discount_pct) > 0 ? ` · ${pr.discount_pct}% desc` : ''}`;
  return `
      <div class="rounded-lg p-2 ${pending ? 'bg-amber-50 dark:bg-[#3a2a12] border border-amber-300 dark:border-amber-700' : 'bg-[#fff8f4] dark:bg-[#2a2018]'}">
        <div class="text-[11px] font-bold uppercase ${pending ? 'text-amber-900 dark:text-amber-200' : 'text-[#7d6c5c]'}">¿Con qué promo se paga?${pending ? ' Elegí una' : ''}</div>
        <div class="flex flex-wrap gap-1.5 mt-1.5">
          ${chip('', 'Sin promo', !p.promo_id && !!p.promo_set)}
          ${promos.map(pr => chip(pr.id, desc(pr), p.promo_id === pr.id)).join('')}
        </div>
      </div>`;
}

// Botones de promo de cada pago (payRow). `after` vuelve a dibujar (panel o modal de cobro).
function wirePromoChips(scope, sale, after) {
  scope.querySelectorAll('[data-pay-promo]').forEach(b => b.addEventListener('click', () => {
    const p = sale.payments[Number(b.dataset.payPromo)];
    if (!p) return;
    p.promo_id = b.dataset.promo || null;
    p.promo_set = true;
    persistDraft(); after();
  }));
}

// Selector de forma de pago CON LOGOS (un <select> no puede mostrar imágenes). Por debajo
// mantiene un <select data-pay-method> oculto: al elegir se le cambia el valor y se dispara
// 'change', así el resto del código (renderCart / modal de cobro) sigue igual.
function methodPickerHtml(p, i, big = false) {
  const methods = state.paymentMethods || [];
  const cur = methods.find(m => m.id === p.method_id) || null;
  const label = (m) => `${escapeHtml(m.name)}${m.surcharge_pct ? ` <span class="text-[10px] text-orange-700">(+${m.surcharge_pct}%)</span>` : ''}`;
  return `
    <div class="relative flex-1 min-w-0" data-pm-wrap>
      <select data-pay-method="${i}" class="hidden">
        <option value="" ${!p.method_id ? 'selected' : ''}></option>
        ${methods.map(m => `<option value="${escapeHtml(m.id)}" ${p.method_id === m.id ? 'selected' : ''}></option>`).join('')}
      </select>
      <button type="button" data-pm-toggle class="ing-input w-full flex items-center gap-2 text-left ${big ? '!py-2.5 min-h-[56px]' : '!py-1.5'} ${cur ? '' : '!border-[#d82f1e]'}">
        ${cur ? `${payLogoHtml(cur, big ? { size: 34, w: 58, rounded: 8 } : { size: 26, w: 44, rounded: 6 })}<span class="flex-1 truncate font-bold ${big ? 'text-lg' : 'text-sm'}">${label(cur)}</span>`
              : `<span class="material-symbols-outlined text-[#d82f1e]">touch_app</span><span class="flex-1 ${big ? 'text-base' : 'text-sm'} text-[#7d6c5c]">Elegí la forma de pago</span>`}
        <span class="material-symbols-outlined text-base text-[#7d6c5c]">expand_more</span>
      </button>
      <div data-pm-panel class="hidden absolute left-0 right-0 top-full mt-1 z-50 bg-white dark:bg-[#1f1712] border border-[#f5dfca] rounded-xl shadow-xl p-1.5 grid grid-cols-1 gap-0.5 max-h-80 overflow-y-auto">
        ${methods.map(m => `
          <button type="button" data-pm-pick="${escapeHtml(m.id)}" class="flex items-center gap-2 p-1.5 rounded-lg text-left hover:bg-[#fff1e6] dark:hover:bg-[#2a2018] ${p.method_id === m.id ? 'bg-[#fff1e6] ring-2 ring-[#d82f1e]' : ''}">
            ${payLogoHtml(m, { size: 30, w: 50, rounded: 7 })}
            <span class="text-xs font-bold leading-tight min-w-0">${label(m)}</span>
          </button>`).join('')}
      </div>
    </div>`;
}

// Abre/cierra los selectores con logo y aplica la elección. Se llama después de cada render.
function wireMethodPickers(scope) {
  const closeAll = (except) => scope.querySelectorAll('[data-pm-panel]').forEach(pn => { if (pn !== except) pn.classList.add('hidden'); });
  scope.querySelectorAll('[data-pm-wrap]').forEach(w => {
    const panel = w.querySelector('[data-pm-panel]');
    w.querySelector('[data-pm-toggle]').addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeAll(panel);
      panel.classList.toggle('hidden');
    });
    w.querySelectorAll('[data-pm-pick]').forEach(b => b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const sel = w.querySelector('select[data-pay-method]');
      sel.value = b.dataset.pmPick;
      panel.classList.add('hidden');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }));
  });
  if (!scope.dataset.pmOutside) {
    scope.dataset.pmOutside = '1';
    scope.addEventListener('click', (ev) => { if (!ev.target.closest('[data-pm-wrap]')) closeAll(null); });
  }
}

// big = modal de cobro (todo más grande); sin big = panel lateral del carrito.
function payRow(p, i, big = false) {
  // Pago con VALE (nota de crédito): medio fijo, monto no editable.
  if (p.method_id === 'credit_note') {
    return `
    <div class="flex gap-2 items-center">
      <div class="ing-input flex-1 !bg-amber-50 !border-amber-200 text-amber-700 font-bold text-sm flex items-center">Vale ${escapeHtml(p.code || '')}</div>
      <div class="w-28 text-right font-bold text-sm text-amber-700">${money(p.amount || 0)}</div>
      <button data-pay-remove="${i}" title="Quitar vale" class="w-8 h-8 rounded-md text-[#7d6c5c] hover:bg-red-50 hover:text-red-600 flex items-center justify-center">
        <span class="material-symbols-outlined text-base">close</span>
      </button>
    </div>`;
  }
  // Pago con SEÑA: medio fijo, monto no editable (es el valor de la seña).
  if (p.method_id === 'sena') {
    return `
    <div class="flex gap-2 items-center">
      <div class="ing-input flex-1 !bg-indigo-50 !border-indigo-200 text-indigo-700 font-bold text-sm flex items-center">Seña #${p.sena_number}</div>
      <div class="w-28 text-right font-bold text-sm text-indigo-700 leading-tight">${money(p.amount || 0)}${p.sena_left > 0 ? `<div class="text-[10px] font-normal text-[#7d6c5c]">de ${money(p.sena_amount)}</div>` : ''}</div>
      <button data-pay-remove="${i}" title="Quitar seña" class="w-8 h-8 rounded-md text-[#7d6c5c] hover:bg-red-50 hover:text-red-600 flex items-center justify-center">
        <span class="material-symbols-outlined text-base">close</span>
      </button>
    </div>`;
  }
  // Forma de pago base + (si tiene) promo asociada. La promo lleva descuento/tope/cuotas.
  const promos = p.method_id ? promosForMethod(p.method_id) : [];
  const promo = p.promo_id ? findPromoById(p.promo_id) : null;
  const { disc, capped } = promoCustomerDiscount(p.amount, promo);
  return `
    <div class="${big ? 'space-y-2' : 'space-y-1'}">
      <div class="flex ${big ? 'gap-3' : 'gap-2'} items-center">
        ${methodPickerHtml(p, i, big)}
        <input data-pay-amount="${i}" type="number" step="0.01" min="0" value="${p.amount || 0}" class="ing-input ${big ? 'w-36 shrink-0 min-h-[56px] !text-2xl' : 'w-28'} text-right font-bold" />
        <button data-pay-remove="${i}" title="Quitar" class="${big ? 'w-11 h-11' : 'w-8 h-8'} rounded-md text-[#7d6c5c] hover:bg-red-50 hover:text-red-600 flex items-center justify-center">
          <span class="material-symbols-outlined ${big ? 'text-2xl' : 'text-base'}">close</span>
        </button>
      </div>
      ${promos.length ? promoChipsHtml(p, i, promos, big) : ''}
      ${disc > 0 ? `
      <div class="${big ? 'text-sm rounded-xl px-3 py-2' : 'text-xs rounded-md px-2 py-1.5'} bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-start gap-1">
        <span class="material-symbols-outlined text-sm leading-none mt-0.5">info</span>
        <span>El cliente recibe <b>${money(disc)}</b> de descuento de su banco${capped ? ` (tope ${money(promo.tope_amount)})` : ''} → pagaría <b>${money(round2((Number(p.amount) || 0) - disc))}</b> en su resumen. No cambia lo que cobrás (${money(p.amount || 0)}).</span>
      </div>` : ''}
    </div>
  `;
}

// ===== Drafts =====
async function persistDraft() {
  const t = activeTab();
  if (!t) return;
  const session = currentSession();
  const record = {
    id: t.draftId || `draft_${t.id}`,
    tab_label: t.label,
    branch_id: activeBranchId(),
    user_id: session?.user_id || null,
    ...t.sale,
  };
  const saved = await Sales.saveDraft(record);
  t.draftId = saved.id;
}

// Mapea la venta que devuelve el backend (camelCase + snapshots) al shape que
// usan el recibo y el ticket del POS.
function saleToFront(bs) {
  return {
    id: bs.id,
    number: bs.number,
    datetime: bs.datetime,
    total: bs.total,
    items_subtotal: bs.itemsSubtotal,
    discount_total: bs.discountTotal,
    surcharge_total: bs.surchargeTotal,
    items: (bs.items || []).map(i => ({ name: i.productNameSnap, qty: i.qty, subtotal: i.subtotal })),
    payments: (bs.payments || []).map(p => ({ method_id: p.methodName || p.methodId, amount: p.amount })),
  };
}

// ===== Confirmar venta =====
async function confirmSale(root) {
  // Anti doble-submit: si ya hay una confirmación en curso, ignorar.
  if (_confirming) return;
  const btn = (root?.querySelector?.('#pos-confirm')) || document.getElementById('pos-confirm');
  const btnOrig = btn ? btn.innerHTML : null;
  _confirming = true;
  if (btn) {
    btn.disabled = true;
    btn.classList.add('opacity-60', 'cursor-not-allowed');
    btn.innerHTML = '<span class="material-symbols-outlined animate-spin">progress_activity</span> Procesando…';
  }
  try {
    await _confirmSaleInner(root);
  } finally {
    _confirming = false;
    // Si la venta salió OK el panel se re-renderiza y este botón queda
    // desconectado (hay uno nuevo, habilitado). Solo restauramos si sigue vivo
    // (caminos de validación/error que no re-renderizan).
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.classList.remove('opacity-60', 'cursor-not-allowed');
      if (btnOrig != null) btn.innerHTML = btnOrig;
    }
  }
}

async function _confirmSaleInner(root) {
  const t = activeTab();
  const sale = t.sale;
  if (!sale.items.length) { toast('El carrito está vacío', 'warn'); return; }
  if (sellerMissing(root, sale)) return;
  const totals = Sales.computeTotals(sale);
  const paid = (sale.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);
  // Ya NO se asume efectivo: la forma de pago se elige en el modal de cobro.
  if (!sale.payments || !sale.payments.length) { toast('Agregá la forma de pago', 'warn'); return; }
  if (sale.payments.some(p => !p.method_id)) { toast('Elegí la forma de pago', 'warn'); return; }
  // El descuento de la promo NO cambia el total: el cliente lo recibe por su banco (solo leyenda).
  if (Math.abs(paid - totals.total) > 0.01) {
    toast(`Los pagos (${money(paid)}) no coinciden con el total (${money(totals.total)})`, 'error');
    return;
  }

  const br = activeBranchId();

  // Resolver variantId de cada item (los items viejos de drafts pueden no tenerlo).
  for (const it of sale.items) {
    if (!it.variant_id) {
      const p = state.products.find(x => x.id === it.product_id);
      it.variant_id = p?.variant_id || null;
    }
  }
  const missingVariant = sale.items.find(it => !it.variant_id);
  if (missingVariant) {
    toast(`"${missingVariant.name}" no está sincronizado con el servidor. Recargá el catálogo.`, 'error');
    return;
  }

  // Seña con productos apartados: lo que el cliente NO lleva en esta venta (cambió de
  // producto o lleva menos unidades) vuelve al stock. Se avisa y se pide confirmar antes de cobrar.
  let senaMoves = [];
  const usedSenas = senaPays(sale).map(p => p.sena_id).filter(Boolean);
  if (usedSenas.length) {
    try {
      const pv = await Senas.previewRelease({
        senaIds: usedSenas, branchId: br,
        items: sale.items.map(it => ({ variantId: it.variant_id, qty: Number(it.qty) || 0 })),
      });
      senaMoves = (pv && pv.items) || [];
    } catch (e) {
      // Sin esta consulta no se puede avisar qué vuelve al stock: no se confirma a ciegas.
      toast('No se pudo revisar los productos de la seña' + (e && e.message ? ': ' + e.message : '') + '. Probá de nuevo.', 'error');
      return;
    }
    const back = senaMoves.filter(m => Number(m.returnQty) > 0);
    if (back.length && !(await confirmSenaReturnModal(back))) return;
  }

  // Pre-check de stock en sucursal activa (best-effort — la validación atómica la
  // hace el backend en POST /api/sales; acá sólo confirmamos con el usuario).
  let allowNegative = false;
  // Lo que liberan las señas usadas en esta venta (sus productos se venden ahora).
  const freedBySena = {};
  const usedSenaIds = new Set((sale.payments || []).filter(p => p.method_id === 'sena').map(p => p.sena_id));
  for (const list of Object.values(state.senas || {})) for (const s of (list || [])) {
    if (!usedSenaIds.has(s.id)) continue;
    for (const si of (s.items || [])) if (si.status === 'reserved' && si.branchId === br) {
      const pid = productIdOfVariant(si.variantId); if (pid) freedBySena[pid] = (freedBySena[pid] || 0) + (Number(si.qty) || 0);
    }
  }
  for (const it of sale.items) {
    const st = state.stocks.find(s => s.product_id === it.product_id && s.branch_id === br);
    const free = (st?.qty || 0) - (st?.senado_qty || 0) + (freedBySena[it.product_id] || 0);
    if (!st || free < Number(it.qty)) {
      const senadas = Math.max(0, (st?.senado_qty || 0) - (freedBySena[it.product_id] || 0));
      const ok = await confirmModal({
        title: 'Stock insuficiente',
        message: `"${it.name}" tiene stock ${st?.qty || 0}${senadas ? ` (${senadas} señado${senadas > 1 ? 's' : ''} para otros clientes)` : ''} y pediste ${it.qty}. ¿Confirmás igual? (el stock puede quedar negativo)`,
        danger: true, confirmLabel: 'Confirmar igual',
      });
      if (!ok) return;
      allowNegative = true;
      break;
    }
  }

  // Id estable de ESTA venta: se manda como offlineId para idempotencia. Si por un
  // timeout se reintenta la misma venta, el backend (offlineId @unique) devuelve la
  // que ya creó en vez de duplicarla. Una venta nueva (carrito nuevo) genera otro id.
  if (!sale.client_sale_id) {
    sale.client_sale_id = (globalThis.crypto?.randomUUID?.()) || ('cs_' + Date.now() + '_' + Math.random().toString(36).slice(2));
  }
  // Vendedor elegido en el panel: lo guardamos como NOMBRE (snapshot). Sale.sellerId tiene
  // FK a User y el vendedor es un Employee, así que no mandamos el id; el nombre alcanza
  // para verlo/filtrarlo en Ventas y queda fijo aunque el empleado cambie después.
  const sellerEmp = sale.seller_id ? (state.employees || []).find(e => e.id === sale.seller_id) : null;
  const sellerName = sellerEmp ? `${sellerEmp.name || ''}${sellerEmp.lastname ? ' ' + sellerEmp.lastname : ''}`.trim() : null;
  const buildBody = (negative) => ({
    branchId: br,
    sellerId: null, // ver nota arriba: el vendedor va como sellerName (snapshot)
    sellerName,
    customerId: sale.customer_id || null,
    offlineId: sale.client_sale_id,
    items: sale.items.map(it => ({
      variantId: it.variant_id,
      qty: Number(it.qty),
      unitPrice: Number(it.unit_price),
      discountPct: it.discount_pct ? Number(it.discount_pct) : null,
      discountFixed: it.discount_fixed ? Number(it.discount_fixed) : null,
      priceOverridden: false,
    })),
    payments: (sale.payments || []).map(p => {
      // Pago con seña: no mueve caja (la plata entró al crearla) y lleva senaId.
      if (p.method_id === 'sena') {
        const rm = p.sena_left > 0 ? senaRefundMethod(sale) : null;
        return {
          methodId: 'sena', methodName: `Seña #${p.sena_number}`, amount: Number(p.amount) || 0, affectsCash: false, senaId: p.sena_id,
          ...(rm ? { senaRefund: { methodId: rm.id, methodName: rm.name, affectsCash: !!rm.affects_cash } } : {}),
        };
      }
      // Pago con vale (nota de crédito): no mueve caja; lleva creditNoteId para canjearlo.
      if (p.method_id === 'credit_note') {
        return { methodId: 'credit_note', methodName: `Vale ${p.code || ''}`.trim(), amount: Number(p.amount) || 0, affectsCash: false, creditNoteId: p.credit_note_id };
      }
      // Forma de pago base + promo opcional. El id que mandamos como methodId es el de la
      // PROMO cuando hay (así el backend congela el cost_meta desde la promo vía
      // buildCostMetaForPromo); si no hay promo, el id del medio base (sin costo asociado).
      const base = (state.paymentMethods || []).find(x => x.id === p.method_id);
      const promo = p.promo_id ? findPromoById(p.promo_id) : null;
      return {
        methodId: promo?.id || p.method_id,
        methodName: promo?.name || base?.name || p.method_id,
        amount: Number(p.amount) || 0,
        // El backend usa esto para saber si el pago entra a la caja (efectivo). Lo define el medio base.
        affectsCash: base ? !!base.affects_cash : (p.method_id === 'cash'),
      };
    }),
    discountGlobalPct: sale.discount_global_pct || null,
    discountGlobalFixed: sale.discount_global_fixed || null,
    surchargeGlobalPct: sale.surcharge_global_pct || null,
    surchargeGlobalFixed: sale.surcharge_global_fixed || null,
    source: 'pos',
    allowNegative: negative,
  });

  try {
    let bs;
    try {
      bs = await api('/api/sales', { method: 'POST', body: buildBody(allowNegative) });
    } catch (err) {
      // El backend valida stock atómicamente. Si falta stock, ofrecemos vender en negativo.
      if (err instanceof ApiError && err.status === 409 && err.code === 'STOCK_INSUFFICIENT') {
        const d = err.details || {};
        const ok = await confirmModal({
          title: 'Stock insuficiente en el servidor',
          message: `No alcanza el stock (disponible ${d.available ?? 0}, pediste ${d.requested ?? ''}). ¿Confirmás igual? El stock va a quedar en negativo.`,
          danger: true, confirmLabel: 'Confirmar igual',
        });
        if (!ok) { await refreshData(); renderCart(root); return; }
        bs = await api('/api/sales', { method: 'POST', body: buildBody(true) });
      } else if (err instanceof ApiError && err.status === 0) {
        toast('Sin conexión: se necesita internet para vender', 'error');
        return;
      } else {
        throw err;
      }
    }
    const rec = saleToFront(bs);
    // Snapshot de lo vendido ANTES de resetear el carrito, para el descuento local de stock.
    const soldItems = (sale.items || []).map(i => ({ product_id: i.product_id, qty: Number(i.qty) || 0 }));
    // Remover draft
    if (t.draftId) await Sales.removeDraft(t.draftId).catch(() => {});
    // Si es la única tab → reset, si hay otras → cerrar
    if (state.tabs.length === 1) {
      t.draftId = null;
      t.sale = emptySale();
      const n = Math.max(0, ...state.tabs.map(t => {
        const m = String(t.label).match(/^Venta\s+(\d+)$/); return m ? parseInt(m[1], 10) : 0;
      }));
      t.label = `Venta ${n + 1}`;
    } else {
      state.tabs = state.tabs.filter(x => x.id !== t.id);
      state.activeTab = state.tabs[0].id;
    }
    // Antes acá se hacía refreshData() (recargaba TODO el catálogo, ~11k productos, en
    // cada venta). Ahora solo descontamos localmente el stock de lo vendido.
    applyLocalStockDecrement(soldItems, br);
    applyLocalSenaRelease(senaMoves); // lo señado deja de estar apartado (vendido o devuelto)
    const senaBack = senaMoves.reduce((n, m) => n + (Number(m.returnQty) || 0), 0);
    state.senas = {}; state.senasAt = {}; // invalidar cache de señas (alguna pudo quedar usada)
    renderTabs(root); renderCart(root);
    showSaleReceipt(rec);
    // U-8: toast con deshacer durante 5s (reversión: stock + caja + audit).
    toast(`Venta #${rec.number} confirmada · ${money(rec.total)}${senaBack ? ` · ${senaBack} producto${senaBack > 1 ? 's' : ''} señado${senaBack > 1 ? 's' : ''} ${senaBack > 1 ? 'volvieron' : 'volvió'} al stock` : ''}`, 'success', {
      action: {
        label: 'Deshacer',
        timeoutMs: 5000,
        onClick: async () => {
          try {
            await api(`/api/sales/${encodeURIComponent(rec.id)}/cancel`, { method: 'POST', body: { reason: 'undo-toast' } });
            toast(`Venta #${rec.number} anulada`, 'info');
            await refreshData();
            renderCart(root);
          } catch (e) {
            toast('No se pudo anular: ' + e.message, 'error');
          }
        },
      },
    });
  } catch (err) {
    toast('Error: ' + err.message, 'error');
  }
}

async function showSaleReceipt(rec) {
  await openModal({
    title: `Venta #${rec.number} confirmada`,
    size: 'sm',
    bodyHTML: `
      <div class="text-center py-4">
        <span class="material-symbols-outlined text-6xl text-green-600">check_circle</span>
        <div class="mt-2 font-black text-2xl text-[#241a0d]">${money(rec.total)}</div>
        <div class="text-sm text-[#7d6c5c]">${rec.items.length} items · ${rec.payments.length} pago(s)</div>
      </div>
      <div class="bg-white border border-[#fff1e6] rounded-xl p-3 text-sm mb-2 max-h-52 overflow-y-auto">
        <div class="text-xs font-bold text-[#7d6c5c] uppercase tracking-wide mb-1">Detalle</div>
        ${(rec.items || []).map(it => `
          <div class="flex justify-between gap-2 py-0.5 border-b border-[#fff8f4] last:border-0">
            <span class="text-[#241a0d]"><span class="font-bold">${it.qty}×</span> ${escapeHtml(it.name)}</span>
            <span class="text-[#7d6c5c] whitespace-nowrap">${money(it.subtotal || 0)}</span>
          </div>`).join('')}
      </div>
      <div class="bg-[#fff8f4] rounded-xl p-3 text-sm space-y-1">
        <div class="flex justify-between"><span class="text-[#7d6c5c]">Subtotal items</span><span>${money(rec.items_subtotal || 0)}</span></div>
        ${rec.discount_total > 0 ? `<div class="flex justify-between text-green-700"><span>Descuento</span><span>− ${money(rec.discount_total)}</span></div>` : ''}
        ${rec.surcharge_total > 0 ? `<div class="flex justify-between text-orange-700"><span>Recargo</span><span>+ ${money(rec.surcharge_total)}</span></div>` : ''}
        <div class="flex justify-between font-bold text-[#d82f1e] border-t border-[#fff1e6] pt-1 mt-1"><span>Total</span><span>${money(rec.total)}</span></div>
      </div>
    `,
    footerHTML: `
      <button class="ing-btn-secondary flex items-center gap-2" data-act="print"><span class="material-symbols-outlined text-base">print</span> Imprimir</button>
      <button class="ing-btn-primary" data-act="ok">Listo</button>
    `,
    onOpen: (el, close) => {
      el.querySelector('[data-act="ok"]').addEventListener('click', () => close(true));
      el.querySelector('[data-act="print"]').addEventListener('click', () => printTicket(rec));
    },
  });
}

function printTicket(rec) {
  const w = window.open('', '_blank', 'width=360,height=640');
  if (!w) { toast('El navegador bloqueó la ventana de impresión', 'error'); return; }
  const rows = rec.items.map(it => `
    <tr>
      <td>${it.qty} × ${escapeHtml(it.name)}</td>
      <td style="text-align:right">${money(it.subtotal || 0)}</td>
    </tr>
  `).join('');
  const pays = (rec.payments || []).map(p => `<div class="pay"><span>${escapeHtml(p.method_id)}</span><span>${money(p.amount)}</span></div>`).join('');
  w.document.write(`<!DOCTYPE html>
<html lang="es-AR"><head><meta charset="utf-8"><title>Ticket ${rec.number}</title>
<style>
  * { box-sizing: border-box; }
  body { font: 12px/1.4 -apple-system, Segoe UI, sans-serif; padding: 12px; color: #111; }
  h1 { font-size: 16px; margin: 0 0 4px; letter-spacing: 1px; }
  .muted { color: #666; font-size: 11px; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0; }
  td { padding: 2px 0; vertical-align: top; }
  hr { border: 0; border-top: 1px dashed #999; margin: 8px 0; }
  .tot { font-weight: bold; font-size: 14px; display: flex; justify-content: space-between; }
  .pay { display: flex; justify-content: space-between; font-size: 11px; }
  @media print { @page { margin: 8mm; } }
</style></head>
<body>
  <h1>INGENIUM</h1>
  <div class="muted">Ticket N° ${String(rec.number).padStart(6, '0')}</div>
  <div class="muted">${new Date(rec.datetime).toLocaleString('es-AR')}</div>
  <hr>
  <table>${rows}</table>
  <hr>
  <div class="tot"><span>TOTAL</span><span>${money(rec.total)}</span></div>
  <hr>
  ${pays}
  <hr>
  <div class="muted" style="text-align:center">¡Gracias por su compra!</div>
  <script>window.onload = () => { window.print(); setTimeout(() => window.close(), 300); };<\/script>
</body></html>`);
  w.document.close();
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Aplica un VALE (nota de crédito) como medio de pago: pide el código, lo valida
// contra el backend (no usado, no vencido) y lo agrega por el monto pendiente
// (nunca más que el valor del vale → no genera vuelto en efectivo).
async function applyVale(root, sale, totals, opts = {}) {
  sale.payments = sale.payments || [];
  if (sale.payments.some(p => p.method_id === 'credit_note')) { toast('Ya hay un vale aplicado en esta venta', 'warn'); return; }
  const paid = sale.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const pending = opts.pending != null ? round2(opts.pending) : round2((totals.total || 0) - paid);
  if (pending <= 0.01) { toast('La venta ya está paga', 'warn'); return; }
  await openModal({
    title: 'Usar vale (nota de crédito)',
    size: 'sm',
    bodyHTML: `
      <label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Código del vale</label>
      <input id="vale-code" class="ing-input w-full" placeholder="Ej: NC-XXXXXX" autocomplete="off" />
      <div id="vale-msg" class="text-xs text-[#7d6c5c] mt-2">Falta pagar ${money(pending)}</div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button><button class="ing-btn-primary" data-act="ok">Aplicar</button>`,
    onOpen: (el, close) => {
      setTimeout(() => el.querySelector('#vale-code')?.focus(), 50);
      const msg = el.querySelector('#vale-msg');
      const apply = async () => {
        const code = (el.querySelector('#vale-code').value || '').trim();
        if (!code) { msg.textContent = 'Ingresá un código'; return; }
        try {
          const cn = await api(`/api/credit-notes/lookup?code=${encodeURIComponent(code)}`);
          const amount = round2(Math.min(Number(cn.amount) || 0, pending));
          sale.payments.push({ method_id: 'credit_note', amount, credit_note_id: cn.id, code: cn.code });
          close(true);
          if (opts.after) opts.after(); else { persistDraft(); renderCart(root); }
          toast(`Vale ${cn.code} aplicado (${money(amount)})`, 'success');
        } catch (e) {
          msg.textContent = e.message || 'Vale inválido';
          msg.className = 'text-xs text-red-600 mt-2 font-bold';
        }
      };
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      el.querySelector('[data-act="ok"]').addEventListener('click', apply);
      el.querySelector('#vale-code').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); apply(); } });
    },
  });
}

// ===== Cliente por número de documento =====
function currentCustomer(sale) {
  return sale.customer_id ? (state.customers.find(c => c.id === sale.customer_id) || null) : null;
}

function senaRowsHTML(sale, c) {
  state.senas = state.senas || {};
  const senas = state.senas[c.id];
  if (senas === undefined) return '<div class="text-[11px] text-[#7d6c5c] mt-1">Buscando señas…</div>';
  const appliedIds = new Set((sale.payments || []).filter(p => p.method_id === 'sena').map(p => p.sena_id));
  const avail = senas.filter(s => !appliedIds.has(s.id));
  if (!avail.length) return '';
  return `<div class="mt-2 space-y-1">
    <div class="text-[11px] font-bold text-indigo-700 uppercase">Tiene ${avail.length} seña(s)</div>
    ${avail.map(s => `<div class="flex items-center justify-between gap-2 bg-indigo-50 border border-indigo-200 rounded-lg px-2 py-1">
      <div class="text-xs min-w-0"><b class="text-indigo-700">Seña #${s.number}</b> · ${money(s.amount)}${s.note ? ' · ' + escapeHtml(s.note) : ''}</div>
      <button data-use-sena="${s.id}" class="text-xs font-bold text-indigo-700 hover:underline shrink-0">Usar</button>
    </div>`).join('')}
  </div>`;
}

function customerBoxHTML(sale) {
  const c = currentCustomer(sale);
  if (c) {
    return `<div class="flex items-center justify-between gap-2 bg-[#fff8f4] rounded-xl px-3 py-2">
      <div class="min-w-0">
        <div class="font-bold text-sm text-[#241a0d] break-words leading-tight">${escapeHtml(c.name)}${c.lastname ? ' ' + escapeHtml(c.lastname) : ''}</div>
        <div class="text-xs text-[#7d6c5c]">${c.documentNumber ? 'Doc ' + escapeHtml(c.documentNumber) : 'sin documento'}</div>
      </div>
      <div class="flex gap-1 shrink-0">
        <button id="cust-buys" title="Ver compras" class="ing-btn-secondary !px-2 !py-1"><span class="material-symbols-outlined text-base">receipt_long</span></button>
        <button id="cust-clear" title="Quitar" class="ing-btn-secondary !px-2 !py-1"><span class="material-symbols-outlined text-base">close</span></button>
      </div>
    </div>${senaRowsHTML(sale, c)}`;
  }
  return `<div class="flex gap-2">
      <input id="cust-doc" class="ing-input flex-1" placeholder="N° de documento (opcional)…" inputmode="numeric" />
      <button id="cust-find" class="ing-btn-secondary !px-3">Buscar</button>
      <button id="cust-new" class="ing-btn-secondary !px-2" title="Crear cliente nuevo"><span class="material-symbols-outlined text-base align-middle">person_add</span></button>
    </div>
    <div class="text-[11px] text-[#7d6c5c] mt-1">Consumidor final · tocá Buscar para elegir de la lista, o escribí el documento</div>`;
}

function wireCustomerBox(root, side, sale, totals) {
  const box = side.querySelector('#pos-cust-box');
  if (!box) return;
  const refresh = () => { box.innerHTML = customerBoxHTML(sale); wireCustomerBox(root, side, sale, totals); };
  const c = currentCustomer(sale);
  // Traer señas activas del cliente (una sola vez por cliente) y refrescar el box.
  state.senas = state.senas || {};
  state.senasAt = state.senasAt || {};
  // Se vuelven a pedir si pasaron más de 20 s: una seña creada recién (en Señas/Clientes o
  // en otra PC) tiene que aparecer sin recargar el POS.
  if (c && (state.senas[c.id] === undefined || Date.now() - (state.senasAt[c.id] || 0) > 20000)) {
    if (state.senas[c.id] === undefined) state.senas[c.id] = [];
    state.senasAt[c.id] = Date.now(); // marca "pidiendo" para no re-pedir en cada redibujo
    const before = JSON.stringify((state.senas[c.id] || []).map(x => x.id));
    Senas.list(c.id, 'active').then(list => {
      state.senas[c.id] = list || [];
      state.senasAt[c.id] = Date.now();
      const changed = JSON.stringify(state.senas[c.id].map(x => x.id)) !== before;
      if (changed && side.querySelector('#pos-cust-box')) refresh();
    }).catch(() => {});
  }
  box.querySelectorAll('[data-use-sena]').forEach(b => b.addEventListener('click', () => {
    const senaId = b.dataset.useSena;
    const sena = (state.senas[c?.id] || []).find(s => s.id === senaId);
    if (!sena) return;
    applySenaToSale(sale, sena);
    persistDraft(); renderCart(root); // renderCart -> renderSide refresca todo (pagos + box + totales)
  }));
  box.querySelector('#cust-clear')?.addEventListener('click', () => { sale.customer_id = null; persistDraft(); refresh(); });
  box.querySelector('#cust-buys')?.addEventListener('click', () => openCustomerPurchases(currentCustomer(sale)));
  const doc = box.querySelector('#cust-doc');
  const doFind = async () => {
    const v = (doc.value || '').trim();
    // Sin documento: se abre la lista de clientes con buscador para elegir uno.
    if (!v) {
      openCustomerPicker((picked) => {
        if (!state.customers.find(c => c.id === picked.id)) state.customers.push(picked);
        sale.customer_id = picked.id; persistDraft(); refresh();
        toast(`Cliente: ${picked.name}`, 'success');
      }, (created) => { state.customers.push(created); sale.customer_id = created.id; persistDraft(); refresh(); });
      return;
    }
    try {
      const found = await api(`/api/customers/by-document/${encodeURIComponent(v)}`);
      if (found) {
        if (!state.customers.find(c => c.id === found.id)) state.customers.push(found);
        sale.customer_id = found.id; persistDraft(); refresh();
        toast(`Cliente: ${found.name}`, 'success');
      } else {
        openCreateCustomer(v, (created) => { state.customers.push(created); sale.customer_id = created.id; persistDraft(); refresh(); });
      }
    } catch (e) { toast('Error buscando: ' + (e.message || ''), 'error'); }
  };
  box.querySelector('#cust-find')?.addEventListener('click', doFind);
  box.querySelector('#cust-new')?.addEventListener('click', () => {
    const v = (doc?.value || '').trim();
    openCreateCustomer(v, (created) => { state.customers.push(created); sale.customer_id = created.id; persistDraft(); refresh(); });
  });
  doc?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); doFind(); } });
}

// Lista de TODOS los clientes con buscador (nombre, documento, teléfono o mail). Tocar uno
// lo elige; Enter elige el primero de la lista. Se vuelve a pedir la lista al servidor al
// abrir, así aparecen los clientes creados en otra PC sin recargar el POS.
const normTxt = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
async function openCustomerPicker(onPick, onCreated) {
  let all = [...(state.customers || [])];
  const MAX = 150;
  const listHTML = (q) => {
    const terms = normTxt(q).split(/\s+/).filter(Boolean);
    const digits = String(q || '').replace(/\D/g, '');
    const hits = all.filter(c => {
      if (!terms.length) return true;
      const hay = normTxt(`${c.name} ${c.lastname || ''} ${c.documentNumber || ''} ${c.phone || ''} ${c.email || ''}`);
      if (terms.every(t => hay.includes(t))) return true;
      return digits.length >= 3 && String(c.documentNumber || '').replace(/\D/g, '').includes(digits);
    }).sort((a, b) => normTxt(a.name).localeCompare(normTxt(b.name)));
    if (!hits.length) return { n: 0, html: `<div class="py-10 text-center text-[#7d6c5c]"><span class="material-symbols-outlined text-4xl opacity-40">person_search</span><p class="mt-2">No hay clientes que coincidan.</p></div>` };
    return { n: hits.length, first: hits[0], html: hits.slice(0, MAX).map(c => `
      <button type="button" data-pick="${escapeHtml(c.id)}" class="w-full flex items-center gap-3 p-3 rounded-xl text-left hover:bg-[#fff1e6] dark:hover:bg-[#2a2018]">
        <span class="w-10 h-10 shrink-0 rounded-full bg-[#fff1e6] dark:bg-[#2a2018] text-[#d82f1e] font-black flex items-center justify-center">${escapeHtml((c.name || '?').trim().charAt(0).toUpperCase())}</span>
        <span class="flex-1 min-w-0">
          <span class="block font-bold text-[#241a0d] dark:text-[#fff1e6] truncate">${escapeHtml(c.name)}${c.lastname ? ' ' + escapeHtml(c.lastname) : ''}</span>
          <span class="block text-xs text-[#7d6c5c] truncate">${c.documentNumber ? `${escapeHtml(c.documentType || 'Doc')} ${escapeHtml(c.documentNumber)}` : 'sin documento'}${c.phone ? ' · ' + escapeHtml(c.phone) : ''}</span>
        </span>
        <span class="material-symbols-outlined text-[#c9b6a4]">chevron_right</span>
      </button>`).join('') + (hits.length > MAX ? `<div class="text-center text-xs text-[#7d6c5c] py-2">Mostrando ${MAX} de ${hits.length}. Escribí más para achicar la lista.</div>` : '') };
  };
  await openModal({
    title: 'Elegir cliente',
    size: 'md',
    bodyHTML: `
      <div class="relative mb-3">
        <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-[#7d6c5c]">search</span>
        <input id="cp-q" class="ing-input w-full !pl-10 !text-base" placeholder="Buscar por nombre, documento, teléfono o mail…" autocomplete="off" />
      </div>
      <div id="cp-count" class="text-xs text-[#7d6c5c] mb-1"></div>
      <div id="cp-results" class="max-h-[55vh] overflow-y-auto -mx-1 px-1"></div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button><button class="ing-btn-primary flex items-center gap-1" data-act="new"><span class="material-symbols-outlined text-base">person_add</span> Cliente nuevo</button>`,
    onOpen: (el, close) => {
      const q = el.querySelector('#cp-q');
      let first = null;
      const draw = () => {
        const r = listHTML(q.value);
        first = r.first || null;
        el.querySelector('#cp-results').innerHTML = r.html;
        el.querySelector('#cp-count').textContent = `${r.n} cliente${r.n === 1 ? '' : 's'}`;
        el.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => {
          const c = all.find(x => x.id === b.dataset.pick);
          if (c) { close(true); onPick(c); }
        }));
      };
      q.addEventListener('input', draw);
      q.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && first) { ev.preventDefault(); close(true); onPick(first); } });
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      el.querySelector('[data-act="new"]').addEventListener('click', () => {
        const typed = q.value.trim();
        close(false);
        openCreateCustomer(/^[\d.\-\s]+$/.test(typed) ? typed.replace(/\D/g, '') : '', onCreated);
      });
      draw();
      setTimeout(() => q.focus(), 50);
      api('/api/customers').then(fresh => {
        if (!Array.isArray(fresh) || !fresh.length) return;
        all = fresh; state.customers = fresh;
        if (el.isConnected) draw();
      }).catch(() => {});
    },
  });
}

async function openCreateCustomer(doc, onCreated) {
  await openModal({
    title: 'Nuevo cliente',
    size: 'sm',
    bodyHTML: `
      <div class="grid grid-cols-2 gap-2 mb-3">
        <div><label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Nombre *</label>
          <input id="nc-name" class="ing-input w-full" placeholder="Nombre" /></div>
        <div><label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Apellido *</label>
          <input id="nc-lastname" class="ing-input w-full" placeholder="Apellido" /></div>
      </div>
      <div class="grid grid-cols-3 gap-2 mb-3">
        <div class="col-span-1"><label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Tipo</label>
          <select id="nc-dtype" class="ing-input w-full"><option>DNI</option><option>CUIT</option><option>CUIL</option><option>Pasaporte</option></select></div>
        <div class="col-span-2"><label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Documento *</label>
          <input id="nc-doc" class="ing-input w-full" value="${escapeHtml(doc)}" /></div>
      </div>
      <label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Teléfono</label>
      <input id="nc-phone" class="ing-input w-full" placeholder="Opcional" />
      <p class="text-[11px] text-[#7d6c5c] mt-2">Solo Nombre, Apellido y Documento son obligatorios.</p>
    `,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button><button class="ing-btn-primary" data-act="ok">Crear cliente</button>`,
    onOpen: (el, close) => {
      setTimeout(() => el.querySelector('#nc-name')?.focus(), 50);
      el.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      el.querySelector('[data-act="ok"]').addEventListener('click', async () => {
        const nombre = el.querySelector('#nc-name').value.trim();
        const apellido = el.querySelector('#nc-lastname').value.trim();
        const documentNumber = el.querySelector('#nc-doc').value.trim();
        const documentType = el.querySelector('#nc-dtype').value;
        const phone = el.querySelector('#nc-phone').value.trim() || null;
        if (!nombre) { toast('El nombre es obligatorio', 'warn'); return; }
        if (!apellido) { toast('El apellido es obligatorio', 'warn'); return; }
        if (!documentNumber) { toast('El documento es obligatorio', 'warn'); return; }
        const name = `${nombre} ${apellido}`.trim();
        try {
          const created = await api('/api/customers', { method: 'POST', body: { name, documentNumber, documentType, phone } });
          close(true); toast('Cliente creado', 'success'); onCreated && onCreated(created);
        } catch (e) { toast('No se pudo crear: ' + (e.message || ''), 'error'); }
      });
    },
  });
}

async function openCustomerPurchases(cust) {
  if (!cust) return;
  await openModal({
    title: `Compras de ${cust.name}`,
    size: 'md',
    bodyHTML: `<div id="cp-list" class="text-sm text-[#7d6c5c]">Cargando…</div>`,
    footerHTML: `<button class="ing-btn-primary" data-act="ok">Cerrar</button>`,
    onOpen: async (el, close) => {
      el.querySelector('[data-act="ok"]').addEventListener('click', () => close(true));
      try {
        const sales = await api(`/api/customers/${encodeURIComponent(cust.id)}/sales`);
        const listEl = el.querySelector('#cp-list');
        if (!sales || !sales.length) { listEl.innerHTML = 'Sin compras registradas.'; return; }
        const total = sales.reduce((s, x) => s + (x.total || 0), 0);
        listEl.innerHTML = `
          <div class="mb-2 font-bold text-[#241a0d]">${sales.length} compra(s) · Total ${money(total)}</div>
          <div class="divide-y divide-[#fff1e6] max-h-80 overflow-y-auto">
          ${sales.map(s => `
            <div class="py-2">
              <div class="flex justify-between"><span class="font-bold text-[#241a0d]">#${String(s.number).padStart(6, '0')}</span><span class="font-black text-[#d82f1e]">${money(s.total)}</span></div>
              <div class="text-xs text-[#7d6c5c]">${fmtDateTime(s.datetime)}</div>
              <div class="text-xs text-[#241a0d] mt-1">${(s.items || []).map(it => `${it.qty}× ${escapeHtml(it.productNameSnap)}`).join(', ')}</div>
            </div>`).join('')}
          </div>`;
      } catch (e) { el.querySelector('#cp-list').innerHTML = 'Error: ' + escapeHtml(e.message || ''); }
    },
  });
}

// ===== Picker de catálogo (modal) =====
async function openCatalogPicker(root) {
  const sale = activeSale();
  const br = activeBranchId();
  let selCat = '', selBr = '', q = '';
  await openModal({
    title: 'Catálogo',
    size: 'xl',
    bodyHTML: `
      <div class="flex gap-2 mb-3">
        <input id="cp-q" placeholder="Buscar…" class="ing-input flex-1" />
        <select id="cp-cat" class="ing-input">
          <option value="">Todas categorías</option>
          ${state.categories.map(c => `<option value="${c.id}">${c.name}</option>`).join('')}
        </select>
        <select id="cp-br" class="ing-input">
          <option value="">Todas marcas</option>
          ${state.brands.map(b => `<option value="${b.id}">${b.name}</option>`).join('')}
        </select>
      </div>
      <div id="cp-grid" class="grid grid-cols-4 gap-3 max-h-[60vh] overflow-y-auto pr-2"></div>
    `,
    footerHTML: `<button class="ing-btn-secondary" data-act="close">Cerrar</button>`,
    onOpen: (el, close) => {
      const grid = el.querySelector('#cp-grid');
      const renderGrid = () => {
        const list = state.products.filter(p => {
          if (q && !(p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q))) return false;
          if (selCat && p.category_id !== selCat) return false;
          if (selBr && p.brand_id !== selBr) return false;
          return true;
        });
        grid.innerHTML = list.length ? list.map(p => {
          const st = state.stocks.find(s => s.product_id === p.id && s.branch_id === br);
          const qty = st?.qty || 0;
          return `<button data-pid="${p.id}" class="text-left border border-[#fff1e6] rounded-xl p-3 hover:border-[#d82f1e] transition-all">
            <div class="font-bold text-sm break-words leading-tight">${p.name}</div>
            <div class="text-xs text-[#7d6c5c] font-mono break-all">${p.code}</div>
            <div class="flex justify-between items-end mt-2">
              <div class="text-xs ${qty <= 0 ? 'text-red-600 font-bold' : 'text-[#7d6c5c]'}">Stock: ${qty}</div>
              <div class="font-black text-[#d82f1e]">${money(p.price)}</div>
            </div>
          </button>`;
        }).join('') : '<div class="col-span-4 text-center p-8 text-[#7d6c5c]">Sin resultados</div>';
        grid.querySelectorAll('[data-pid]').forEach(b => b.addEventListener('click', async () => {
          const p = state.products.find(x => x.id === b.dataset.pid);
          if (!p) return;
          if (p.has_variants && (p.variants || []).length > 1) {
            const variant = await openVariantPicker(p);
            if (variant) { addToCart(p, 1, variant); toast(`+1 ${p.name}`, 'info'); }
          } else { addToCart(p); toast(`+1 ${p.name}`, 'info'); }
        }));
      };
      el.querySelector('#cp-q').addEventListener('input', (ev) => { q = ev.target.value.trim().toLowerCase(); renderGrid(); });
      el.querySelector('#cp-cat').addEventListener('change', (ev) => { selCat = ev.target.value; renderGrid(); });
      el.querySelector('#cp-br').addEventListener('change', (ev) => { selBr = ev.target.value; renderGrid(); });
      el.querySelector('[data-act="close"]').addEventListener('click', () => close(null));
      renderGrid();
    },
  });
  renderCart(root);
}


// ===== Seña desde el POS =====
// Aparta los productos del carrito para el cliente cobrando una seña. Por defecto salen de
// esta sucursal; con "De otra sucursal" se elige, producto por producto, de dónde sale (se
// genera una transferencia pendiente que la otra sucursal aprueba).

function productIdOfVariant(variantId) {
  const p = state.products.find(x => x.variant_id === variantId || (x.variants || []).some(v => v.id === variantId));
  return p ? p.id : null;
}

// Unidades libres (stock - reservado - señado) de una variante en una sucursal.
function freeStockOf(item, branchId) {
  const p = state.products.find(x => x.id === item.product_id);
  const v = p && (p.variants || []).find(x => x.id === item.variant_id);
  if (v && v.stocks) {
    const s = v.stocks[branchId] || {};
    return (s.qty || 0) - (s.reserved || 0) - (s.senado || 0);
  }
  const st = state.stocks.find(s => s.product_id === item.product_id && s.branch_id === branchId) || {};
  return (st.qty || 0) - (st.reserved_qty || 0) - (st.senado_qty || 0);
}

// Carga al carrito los productos de una seña que no estén ya. Devuelve cuántos agregó y
// cuántos están todavía en otra sucursal (o en camino).
function addSenaItemsToCart(sale, sena) {
  const br = activeBranchId();
  let added = 0, away = 0;
  for (const si of (sena.items || [])) {
    if (si.status !== 'reserved' && si.status !== 'in_transfer') continue;
    if (si.status === 'in_transfer' || si.branchId !== br) { away++; continue; }
    if (sale.items.some(it => it.variant_id === si.variantId)) continue;
    const p = state.products.find(x => x.variant_id === si.variantId || (x.variants || []).some(v => v.id === si.variantId));
    if (!p) continue;
    const v = (p.variants || []).find(x => x.id === si.variantId);
    addToCart(p, Number(si.qty) || 1, v && v.name !== 'default' && (p.variants || []).length > 1 ? v : null);
    const last = sale.items[sale.items.length - 1];
    if (last) last.variant_id = si.variantId;
    added++;
  }
  return { added, away };
}

let _branchesCache = null;
async function posBranches() {
  if (_branchesCache) return _branchesCache;
  try { _branchesCache = (await api('/api/branches')) || []; } catch { _branchesCache = []; }
  if (!_branchesCache.length) _branchesCache = [{ id: 'br_lomas', name: 'Lomas' }, { id: 'br_banfield', name: 'Banfield' }];
  return _branchesCache;
}

async function openPosSenaModal(root) {
  const t = activeTab();
  const sale = t.sale;
  if (!sale.items.length) { toast('Agregá los productos a señar', 'warn'); return; }
  const c = currentCustomer(sale);
  if (!c) { toast('Cargá el cliente (por documento) para hacer la seña', 'warn'); root.querySelector('#pos-customer')?.focus(); return; }
  for (const it of sale.items) {
    if (!it.variant_id) { const p = state.products.find(x => x.id === it.product_id); it.variant_id = p?.variant_id || null; }
  }
  const bad = sale.items.find(it => !it.variant_id || it.manual);
  if (bad) { toast(`"${bad.name}" no se puede señar (no es un producto del inventario)`, 'warn'); return; }

  const br = activeBranchId();
  const branches = await posBranches();
  // Esta sucursal primero, después las demás.
  const order = [br, ...branches.map(b => b.id).filter(id => id !== br)];
  const bName = (id) => (branches.find(b => b.id === id)?.name) || id;
  const methods = await loadSenaMethods();
  const totals = Sales.computeTotals(sale);

  // Reparto automático de cada producto: primero lo que hay libre en esta sucursal y lo que
  // falta, de las otras (en orden). alloc[i][branchId] = unidades que salen de esa sucursal.
  const free = sale.items.map(it => Object.fromEntries(order.map(b => [b, Math.max(0, freeStockOf(it, b))])));
  const autoAlloc = (i) => {
    let left = Number(sale.items[i].qty) || 0;
    const a = {};
    for (const b of order) { const take = Math.min(left, free[i][b]); a[b] = take; left -= take; }
    if (left > 0) a[br] += left; // no alcanza en ninguna: el faltante queda en esta sucursal (se avisa)
    return a;
  };
  const alloc = sale.items.map((_, i) => autoAlloc(i));
  let manual = false;

  return openModal({
    title: 'Seña',
    size: 'lg',
    bodyHTML: `
      <div class="text-sm mb-3">Cliente: <b>${escapeHtml(c.name)}</b>${c.documentNumber ? ' · Doc ' + escapeHtml(c.documentNumber) : ''}</div>
      <div class="ing-card overflow-auto">
        <table class="ing-table w-full text-sm">
          <thead><tr><th>Producto</th><th class="text-center">Cant.</th>${order.map(b => `<th class="text-center">De ${escapeHtml(bName(b))}</th>`).join('')}<th></th></tr></thead>
          <tbody>
            ${sale.items.map((it, i) => `<tr>
              <td>${escapeHtml(it.name)}</td>
              <td class="text-center font-black">${Number(it.qty)}</td>
              ${order.map(b => `<td class="text-center"><input type="number" min="0" step="1" data-sn-q="${i}" data-sn-b="${b}" class="ing-input !py-1 w-16 text-center" disabled /><div class="text-[10px] text-[#7d6c5c]">disp. ${free[i][b]}</div></td>`).join('')}
              <td data-sn-st="${i}" class="text-xs whitespace-nowrap"></td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <label class="flex items-center gap-2 text-sm font-bold mt-2 cursor-pointer"><input type="checkbox" id="sn-other" class="rounded text-[#d82f1e] focus:ring-[#d82f1e]" /> De otra sucursal: elegir a mano cuántas salen de cada una</label>
      <div class="text-[11px] text-[#7d6c5c]">El sistema primero usa lo que hay en ${escapeHtml(bName(br))} y lo que falta lo pide a la otra sucursal.</div>
      <div class="grid grid-cols-2 gap-3 mt-3">
        <div>
          <label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Monto de la seña *</label>
          <input id="sn-amt" type="number" step="0.01" min="0" class="ing-input w-full" placeholder="0" />
          <div class="text-[11px] text-[#7d6c5c] mt-1">Total de los productos: ${money(totals.total)}</div>
        </div>
        <div>
          <label class="block text-xs font-bold text-[#7d6c5c] uppercase mb-1">Medio de pago</label>
          <select id="sn-method" class="ing-input w-full">${methods.map((m) => `<option value="${escapeHtml(m.id)}" data-cash="${m.affects_cash ? 1 : 0}">${escapeHtml(m.name)}</option>`).join('')}</select>
          <div id="sn-cash-hint" class="text-[11px] text-[#7d6c5c] mt-1"></div>
        </div>
      </div>
      <div id="sn-transfer-hint" class="hidden mt-3 text-xs bg-amber-50 border border-amber-200 rounded-lg p-2 text-amber-800"></div>
    `,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cancelar</button><button class="ing-btn-primary" data-act="ok">Confirmar seña</button>`,
    onOpen: (m, close) => {
      const other = m.querySelector('#sn-other');
      const sel = m.querySelector('#sn-method');
      // Problema de cada fila: la suma no da la cantidad o se pide más de lo disponible.
      const rowIssue = (i) => {
        const want = Number(sale.items[i].qty) || 0;
        const sum = order.reduce((n, b) => n + (alloc[i][b] || 0), 0);
        if (sum !== want) return `Suman ${sum} de ${want}`;
        const over = order.find(b => (alloc[i][b] || 0) > free[i][b]);
        if (over) return `En ${bName(over)} hay ${free[i][over]} disponible(s)`;
        return '';
      };
      const draw = () => {
        sale.items.forEach((it, i) => {
          order.forEach(b => {
            const inp = m.querySelector(`[data-sn-q="${i}"][data-sn-b="${b}"]`);
            if (document.activeElement !== inp) inp.value = alloc[i][b] || 0;
            inp.disabled = !manual;
          });
          const issue = rowIssue(i);
          m.querySelector(`[data-sn-st="${i}"]`).innerHTML = issue
            ? `<span class="text-red-600 font-bold">${escapeHtml(issue)}</span>`
            : '<span class="text-green-700 font-bold">OK</span>';
        });
        // Transferencias que se van a pedir: por sucursal de origen.
        const asks = order.filter(b => b !== br).map(b => ({ b, n: sale.items.reduce((s, _, i) => s + (alloc[i][b] || 0), 0) })).filter(x => x.n > 0);
        const hint = m.querySelector('#sn-transfer-hint');
        hint.classList.toggle('hidden', !asks.length);
        hint.textContent = asks.length ? `Se va a pedir una transferencia: ${asks.map(x => `${x.n} unidad(es) de ${bName(x.b)}`).join(' y ')} hacia ${bName(br)}. Cuando la aprueben, quedan señadas acá.` : '';
      };
      m.querySelectorAll('[data-sn-q]').forEach(inp => inp.addEventListener('input', () => {
        const i = Number(inp.dataset.snQ);
        alloc[i][inp.dataset.snB] = Math.max(0, Math.floor(Number(inp.value) || 0));
        draw();
      }));
      other.addEventListener('change', () => {
        manual = other.checked;
        if (!manual) sale.items.forEach((_, i) => { alloc[i] = autoAlloc(i); });
        draw();
      });
      const drawCash = () => {
        const cash = sel.options[sel.selectedIndex]?.dataset.cash === '1';
        m.querySelector('#sn-cash-hint').textContent = cash ? 'Efectivo: la seña entra a la caja de esta sucursal.' : 'Este medio no mueve la caja.';
      };
      sel.addEventListener('change', drawCash); drawCash();
      draw();
      m.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
      let busy = false;
      m.querySelector('[data-act="ok"]').addEventListener('click', async () => {
        if (busy) return;
        const amount = Number(m.querySelector('#sn-amt').value) || 0;
        if (amount <= 0) { toast('Ingresá el monto de la seña', 'warn'); m.querySelector('#sn-amt').focus(); return; }
        const badRow = sale.items.findIndex((_, i) => rowIssue(i));
        if (badRow >= 0) { toast(`"${sale.items[badRow].name}": ${rowIssue(badRow)}`, 'error'); return; }
        const opt = sel.options[sel.selectedIndex];
        const note = sale.items.map(it => `${Number(it.qty)} x ${it.name}`).join(', ').slice(0, 480);
        const items = [];
        sale.items.forEach((it, i) => order.forEach(b => { const q = alloc[i][b] || 0; if (q > 0) items.push({ variantId: it.variant_id, qty: q, fromBranchId: b }); }));
        busy = true;
        const btn = m.querySelector('[data-act="ok"]'); btn.disabled = true; btn.textContent = 'Guardando…';
        try {
          const sena = await Senas.create({
            customerId: c.id, amount, branchId: br,
            methodId: sel.value, methodName: opt.text, affectsCash: opt.dataset.cash === '1', note, items,
          });
          const away = items.some(x => x.fromBranchId !== br);
          toast(`Seña #${sena.number} creada (${money(amount)}). Productos apartados${away ? ' · transferencia pedida a la otra sucursal' : ''}`, 'success');
          close(sena);
          if (state.senas) delete state.senas[c.id];
          t.sale = emptySale();
          await persistDraft();
          await refreshData();
          renderCart(root);
        } catch (e) {
          busy = false; btn.disabled = false; btn.textContent = 'Confirmar seña';
          toast('No se pudo crear la seña: ' + (e.message || ''), 'error');
        }
      });
      setTimeout(() => m.querySelector('#sn-amt').focus(), 50);
    },
  });
}


// ===== Levantar una seña =====
// Pagos con seña de la venta y cuánto cubren.
function senaPays(sale) { return (sale.payments || []).filter(p => p.method_id === 'sena'); }
function senaCovered(sale) { return round2(senaPays(sale).reduce((n, p) => n + (Number(p.amount) || 0), 0)); }

// Resumen en el panel: lo que se dejó de seña y lo que resta cobrar.
function senaSummaryHTML(sale, totals) {
  const pays = senaPays(sale);
  if (!pays.length) return '';
  allocateSenaPayments(sale, totals.total);
  const covered = senaCovered(sale);
  return `
    ${pays.map(p => `<div class="flex justify-between text-indigo-700"><span>Seña #${escapeHtml(p.sena_number)} (ya pagada)</span><span class="font-bold">− ${money(p.amount)}</span></div>`).join('')}
    <div class="flex justify-between items-center border-t border-[#fff1e6] pt-1 mt-1">
      <span class="font-black text-[#241a0d]">RESTA COBRAR</span>
      <span class="font-black text-xl text-[#d82f1e]">${money(Math.max(0, totals.total - covered))}</span>
    </div>`;
}

// Aplica una seña a la venta: carga sus productos (si no están) y la agrega como pago ya
// cobrado. El resto de los medios se ajusta a lo que falta.
function applySenaToSale(sale, sena) {
  sale.payments = sale.payments || [];
  if (sale.payments.some(p => p.method_id === 'sena' && p.sena_id === sena.id)) { toast(`La seña #${sena.number} ya está aplicada`, 'info'); return; }
  const added = addSenaItemsToCart(sale, sena);
  if (added.away) toast(`${added.away} producto(s) de la seña todavía están en la otra sucursal o en camino`, 'warn');
  sale.payments.push({ method_id: 'sena', amount: round2(sena.amount), sena_amount: round2(sena.amount), sena_method_id: sena.methodId || null, sena_id: sena.id, sena_number: sena.number });
  const tot = Sales.computeTotals(sale).total;
  allocateSenaPayments(sale, tot);
  const fixedPaid = round2(sale.payments.filter(p => p.method_id === 'sena' || p.method_id === 'credit_note').reduce((n, p) => n + (Number(p.amount) || 0), 0));
  const others = sale.payments.filter(p => p.method_id !== 'sena' && p.method_id !== 'credit_note');
  const rest = round2(Math.max(0, tot - fixedPaid));
  if (others.length === 1) {
    if (rest > 0) others[0].amount = rest;
    else sale.payments = sale.payments.filter(p => p !== others[0]);
  }
  toast(`Seña #${sena.number}: dejó ${money(sena.amount)}${added.added ? ` · ${added.added} producto(s) cargado(s)` : ''} · resta cobrar ${money(rest)}`, 'success');
}

// Buscar una seña activa (por cliente, documento o número) y levantarla en esta venta.
async function openPickSenaModal(root) {
  const br = activeBranchId();
  let list = [];
  try { list = (await Senas.list('', 'active', '')) || []; } catch (e) { toast('No se pudieron traer las señas: ' + (e.message || ''), 'error'); return; }
  if (!list.length) { toast('No hay señas activas', 'info'); return; }
  const branches = await posBranches();
  const bName = (id) => (branches.find(b => b.id === id)?.name) || id || '';
  const itemsTxt = (s) => (s.items && s.items.length)
    ? s.items.filter(i => i.status === 'reserved' || i.status === 'in_transfer').map(i => `${i.qty} × ${escapeHtml(i.name || '')}${i.status === 'in_transfer' ? ' <span class="text-amber-700">(en camino)</span>' : i.branchId !== br ? ` <span class="text-amber-700">(en ${escapeHtml(bName(i.branchId))})</span>` : ''}`).join('<br/>')
    : escapeHtml(s.note || 'Sin productos cargados');
  const rows = (q) => {
    const qq = q.trim().toLowerCase();
    const f = list.filter(s => !qq || `${s.number} ${s.customer?.name || ''} ${s.customer?.documentNumber || ''} ${s.note || ''}`.toLowerCase().includes(qq))
      .sort((a, b) => (a.branchId === br ? 0 : 1) - (b.branchId === br ? 0 : 1) || String(b.createdAt).localeCompare(String(a.createdAt)));
    if (!f.length) return '<tr><td colspan="5" class="text-center py-6 text-[#7d6c5c]">Sin señas que coincidan</td></tr>';
    return f.map(s => `<tr>
      <td class="font-mono font-bold">#${s.number}</td>
      <td><div class="font-bold text-sm">${escapeHtml(s.customer?.name || '—')}</div><div class="text-[11px] text-[#7d6c5c]">${s.customer?.documentNumber ? 'Doc ' + escapeHtml(s.customer.documentNumber) : ''} · ${escapeHtml(bName(s.branchId))}</div></td>
      <td class="text-xs">${itemsTxt(s)}</td>
      <td class="text-right font-black text-indigo-700 whitespace-nowrap">${money(s.amount)}</td>
      <td class="text-right"><button data-pick="${s.id}" class="ing-btn-primary !py-1 !px-3 text-xs">Levantar</button></td>
    </tr>`).join('');
  };
  return openModal({
    title: 'Levantar seña',
    size: 'lg',
    bodyHTML: `
      <input id="ps-q" class="ing-input w-full mb-3" placeholder="Buscar por cliente, documento o N° de seña…" />
      <div class="ing-card overflow-auto max-h-[55vh]">
        <table class="ing-table w-full text-sm">
          <thead><tr><th>#</th><th>Cliente</th><th>Productos señados</th><th class="text-right">Dejó</th><th></th></tr></thead>
          <tbody id="ps-body">${rows('')}</tbody>
        </table>
      </div>
      <div class="text-[11px] text-[#7d6c5c] mt-2">Al levantarla se cargan sus productos y la seña queda como pago: solo se cobra lo que resta.</div>`,
    footerHTML: `<button class="ing-btn-secondary" data-act="cancel">Cerrar</button>`,
    onOpen: (m, close) => {
      const wire = () => m.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', async () => {
        const sena = list.find(s => s.id === b.dataset.pick);
        if (!sena) return;
        let sale = activeTab().sale;
        // Venta en curso de otro cliente: la seña se levanta en una venta nueva (no se mezcla).
        if (sale.items.length && sale.customer_id !== sena.customerId) { newTab(); await persistDraft(); sale = activeTab().sale; }
        if (!state.customers.some(c => c.id === sena.customerId) && sena.customer) state.customers.push({ ...sena.customer });
        sale.customer_id = sena.customerId;
        applySenaToSale(sale, sena);
        await persistDraft();
        close(sena);
        render(root);
      }));
      m.querySelector('#ps-q').addEventListener('input', (ev) => { m.querySelector('#ps-body').innerHTML = rows(ev.target.value); wire(); });
      wire();
      m.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
      setTimeout(() => m.querySelector('#ps-q').focus(), 50);
    },
  });
}
