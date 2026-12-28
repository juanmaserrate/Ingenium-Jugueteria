// Ventas — historial de ventas (y devoluciones) en forma de listado.
// Cada fila: fecha · hora · método de pago (combinado indica cuáles) · total.
// Las DEVOLUCIONES aparecen como importe negativo y descuentan del total facturado.
// Al clickear una fila se despliega (chevron) el detalle de productos con su valor c/u.
// Boxes de total facturado / devuelto / neto (estilo dashboard), según el período.

import { api } from '../core/api.js';
import { getAll } from '../core/db.js';
import * as Settings from '../repos/settings.js';
import { money, fmtDateTime, todayKey } from '../core/format.js';
import { activeBranchId, isAdmin } from '../core/auth.js';
import { toast } from '../core/notifications.js';
import { on, EV } from '../core/events.js';
import { openModal, confirmModal } from '../components/modal.js';
import { multiFilterHtml, mountMultiFilter } from '../components/multifilter.js';
import { fetchGoalSummary, goalCardHtml, mountGoalsTab, hasUnsavedGoals } from './ventas-objetivos.js';

const AR = '-03:00';
// Tope de seguridad al pedir ventas. Antes era 2000 contando las dos sucursales y los tres
// canales juntos: un mes cargado lo superaba y el total facturado quedaba corto (faltaban
// las ventas más viejas del período). Si alguna vez se llega a este tope, se avisa en pantalla.
const MAX_ROWS = 100000;
// Filas que se dibujan de entrada; los totales siempre cuentan TODO el período.
const PAGE = 300;

const state = {
  period: 'day',      // por defecto: el día actual (todayKey abajo)
  date: todayKey(),
  customFrom: todayKey(),
  customTo: todayKey(),
  // Filtros de selección múltiple (vacío = todos).
  branches: [],
  methods: [],   // nombres de medio de pago
  types: [],     // sale | return
  sources: [],   // pos | tn | ml
  q: '',
  expanded: new Set(),
  entries: [],
  vName: {},
  brMap: {},
  methodsCfg: [],
  tab: 'historial',   // historial | objetivos (Objetivos festivos, solo admin)
  stale: false,       // entró una venta mientras se miraban los objetivos
  goal: null,         // objetivo del período que se está mirando (una sola sucursal)
  shown: PAGE,        // cuántas filas del listado se están dibujando
  truncated: false,   // el servidor devolvió el tope: puede faltar algo
};

export async function mount(el) {
  // Default del filtro de sucursal = la sucursal del usuario. El encargado (no puede
  // filtrar otra) queda SIEMPRE ceñido a la suya; el admin arranca en la suya pero puede
  // pasar a 'Todas'/otra, y recordamos su elección mientras no cierre sesión.
  const mine = activeBranchId();
  if (!isAdmin()) {
    state.branches = mine ? [mine] : [];
  } else if (!state._branchInit) {
    state.branches = mine ? [mine] : [];
    state._branchInit = true;
  }
  // El panel puede mandar directo a la pestaña de objetivos.
  try {
    if (sessionStorage.getItem('ventas_tab') === 'objetivos') { sessionStorage.removeItem('ventas_tab'); state.tab = 'objetivos'; }
  } catch { /* noop */ }
  if (!isAdmin()) state.tab = 'historial';
  await load(el);
  // Con la pestaña de objetivos abierta no se recarga sola (se perdería lo que se está
  // cargando): se actualiza al volver al historial.
  const refresh = () => { if (state.tab === 'objetivos') { state.stale = true; return; } load(el).catch(() => {}); };
  const off = on(EV.SALE_CONFIRMED, refresh);
  const off2 = on(EV.RETURN_CONFIRMED, refresh);
  return () => { try { off && off(); off2 && off2(); } catch { /* noop */ } };
}

function rangeISO() {
  let fromD, toD;
  if (state.period === 'day') {
    fromD = new Date(`${state.date}T00:00:00.000${AR}`); toD = new Date(fromD.getTime() + 86400000);
  } else if (state.period === 'month') {
    const m = state.date.slice(0, 7); fromD = new Date(`${m}-01T00:00:00.000${AR}`);
    const [y, mm] = m.split('-').map(Number); const ny = mm === 12 ? y + 1 : y, nm = mm === 12 ? 1 : mm + 1;
    toD = new Date(`${ny}-${String(nm).padStart(2, '0')}-01T00:00:00.000${AR}`);
  } else if (state.period === 'year') {
    const y = state.date.slice(0, 4); fromD = new Date(`${y}-01-01T00:00:00.000${AR}`); toD = new Date(`${Number(y) + 1}-01-01T00:00:00.000${AR}`);
  } else if (state.period === 'custom') {
    fromD = new Date(`${state.customFrom || todayKey()}T00:00:00.000${AR}`);
    toD = new Date(new Date(`${state.customTo || todayKey()}T00:00:00.000${AR}`).getTime() + 86400000);
  } else { // all
    return { from: null, to: null };
  }
  return { from: fromD.toISOString(), to: toD.toISOString() };
}

// Primer y último día (AAAA-MM-DD) del período que se está mirando, para buscar su objetivo.
function rangeDays() {
  if (state.period === 'day') return { from: state.date, to: state.date, label: 'Objetivo del día' };
  if (state.period === 'month') {
    const m = state.date.slice(0, 7); const [y, mm] = m.split('-').map(Number);
    return { from: `${m}-01`, to: `${m}-${String(new Date(Date.UTC(y, mm, 0)).getUTCDate()).padStart(2, '0')}`, label: 'Objetivo del mes' };
  }
  if (state.period === 'year') { const y = state.date.slice(0, 4); return { from: `${y}-01-01`, to: `${y}-12-31`, label: 'Objetivo del año' }; }
  if (state.period === 'custom' && state.customFrom && state.customTo) return { from: state.customFrom, to: state.customTo, label: 'Objetivo del período' };
  return null;
}

// El objetivo se muestra cuando se mira UNA sucursal (el encargado, siempre la suya) o, para el
// administrador, todas juntas ('all': objetivos y ventas de las sucursales sumados).
function goalBranch() {
  if (!isAdmin()) return activeBranchId() || null;
  if (state.branches.length === 1) return state.branches[0];
  const n = Object.keys(state.brMap || {}).length;
  return !state.branches.length || (n > 1 && state.branches.length === n) ? 'all' : null;
}

async function loadGoal() {
  const rd = rangeDays(); const b = goalBranch();
  state.goal = null;
  if (!rd || !b) return;
  const info = await fetchGoalSummary(b, rd.from, rd.to);
  // Si mientras tanto cambió lo que se mira, este resultado ya no sirve.
  const now = rangeDays();
  if (info && goalBranch() === b && now && now.from === rd.from && now.to === rd.to) state.goal = { info, label: b === 'all' ? `${rd.label} · ambas sucursales` : rd.label };
}

async function load(el) {
  el.innerHTML = `<div class="ing-stub"><span class="material-symbols-outlined">hourglass_top</span><p>Cargando ventas…</p></div>`;
  const { from, to } = rangeISO();
  let sales, returns, products, branches, methodsCfg;
  try {
    const qs = new URLSearchParams({ status: 'confirmed', limit: String(MAX_ROWS) });
    const rqs = new URLSearchParams({ limit: String(MAX_ROWS) });
    if (from) { qs.set('from', from); qs.set('to', to); rqs.set('from', from); rqs.set('to', to); }
    [sales, returns, products, branches, methodsCfg] = await Promise.all([
      api(`/api/sales?${qs.toString()}`),
      api(`/api/returns?${rqs.toString()}`),
      getAll('products'),
      getAll('branches'),
      Settings.getConfig('payment_methods', []),
    ]);
  } catch (e) {
    if (e?.status === 0) {
      el.innerHTML = `<div class="ing-card p-6 text-center"><span class="material-symbols-outlined text-4xl text-amber-500">cloud_off</span>
        <p class="mt-2 font-bold">Sin conexión</p><p class="text-sm text-[#7d6c5c]">El historial de ventas necesita internet.</p></div>`;
      return;
    }
    el.innerHTML = `<div class="ing-card p-6 text-center"><span class="material-symbols-outlined text-4xl text-red-500">error</span>
      <p class="mt-2 font-bold">No se pudieron cargar las ventas</p><p class="text-sm text-[#7d6c5c]">${escapeHtml(e.message || '')}</p></div>`;
    return;
  }

  state.methodsCfg = methodsCfg || [];
  state.truncated = (sales || []).length >= MAX_ROWS || (returns || []).length >= MAX_ROWS;
  state.shown = PAGE;
  state.brMap = Object.fromEntries((branches || []).map(b => [b.id, b.name]));
  // variantId -> nombre legible (para el detalle de las devoluciones, que sólo guardan variantId)
  state.vName = {};
  state.vProd = {}; // variantId -> productId (para la foto de cada producto)
  for (const p of (products || [])) {
    for (const v of (p.variants || [])) {
      const suf = v.name && v.name !== 'default' ? ` · ${v.name}` : '';
      state.vName[v.id] = `${p.name}${suf}`;
      state.vProd[v.id] = p.id;
    }
  }

  // Filtrar devoluciones por rango de fecha en el cliente (el endpoint no filtra por fecha).
  const inRange = (dt) => {
    if (!from) return true;
    const t = new Date(dt).getTime();
    return t >= new Date(from).getTime() && t < new Date(to).getTime();
  };

  const saleEntries = (sales || []).map(s => ({
    kind: 'sale',
    id: s.id, number: s.number, datetime: s.datetime, branchId: s.branchId, source: s.source,
    seller: s.sellerName || '',
    mlOrderNumber: s.mlOrderNumber || '', // N° de venta en Mercado Libre (solo ventas de ML)
    tnOrderNumber: s.tnOrderNumber || '', // N° de orden en Tienda Nube (solo ventas de TN)
    mlOrderUrl: s.mlOrderUrl || '', tnOrderUrl: s.tnOrderUrl || '', // para abrir la venta en su canal
    customerName: s.customer?.name || '', payments: s.payments || [],
    amount: s.total || 0,
    items: (s.items || []).map(it => ({
      name: `${it.productNameSnap}${it.variantNameSnap && it.variantNameSnap !== 'default' ? ` · ${it.variantNameSnap}` : ''}`,
      productId: state.vProd[it.variantId] || '',
      qty: it.qty, unitPrice: it.unitPrice, subtotal: it.subtotal,
    })),
    raw: s,
  }));

  const returnEntries = (returns || []).filter(r => inRange(r.datetime)).map(r => ({
    kind: 'return',
    id: r.id, number: r.number, datetime: r.datetime, branchId: r.branchId, source: r.source || 'pos',
    customerName: '', payments: r.payments || [],
    amount: -(r.returnedTotal || 0), // negativo: descuenta del facturado
    returnedTotal: r.returnedTotal || 0, takenTotal: r.takenTotal || 0, difference: r.difference || 0,
    returnedItems: (r.returnedItems || []).map(it => ({ name: state.vName[it.variantId] || it.variantId, productId: state.vProd[it.variantId] || '', qty: it.qty, unitPrice: it.unitPrice })),
    takenItems: (r.takenItems || []).map(it => ({ name: state.vName[it.variantId] || it.variantId, productId: state.vProd[it.variantId] || '', qty: it.qty, unitPrice: it.unitPrice })),
    raw: r,
  }));

  state.entries = [...saleEntries, ...returnEntries].sort((a, b) => String(b.datetime).localeCompare(String(a.datetime)));
  state.stale = false;
  await loadGoal();
  render(el);
}

// Pestañas del módulo: el historial de siempre y los objetivos festivos (solo admin).
function tabsHtml() {
  if (!isAdmin()) return '';
  const tab = (id, icon, label) => `<button data-tab="${id}" class="px-3 py-1.5 text-sm font-black rounded-lg flex items-center gap-1.5 ${state.tab === id ? 'bg-[#d82f1e] text-white' : 'bg-[#fff1e6] text-[#7d6c5c] dark:bg-[#2a2018]'}"><span class="material-symbols-outlined text-base">${icon}</span>${label}</button>`;
  return `<div class="flex gap-2 mb-4">${tab('historial', 'receipt_long', 'Historial')}${tab('objetivos', 'flag', 'Objetivos festivos')}</div>`;
}

function wireTabs(el) {
  el.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
    const next = b.dataset.tab;
    if (next === state.tab) return;
    if (state.tab === 'objetivos' && hasUnsavedGoals() && !window.confirm('Hay objetivos sin guardar. ¿Salir sin guardar?')) return;
    state.tab = next;
    if (next === 'historial') load(el); else render(el);
  }));
}

function renderGoalsTab(el) {
  el.innerHTML = `
    <div class="mb-5">
      <h1 class="text-3xl font-black text-[#241a0d] dark:text-[#fff1e6]">Ventas</h1>
      <p class="text-sm text-[#7d6c5c] mt-1">Objetivos festivos · objetivo de venta por día y cuánto falta para lograrlo</p>
    </div>
    ${tabsHtml()}
    <div id="v-goals"></div>`;
  wireTabs(el);
  const branches = Object.entries(state.brMap || {}).map(([id, name]) => ({ id, name }));
  mountGoalsTab(el.querySelector('#v-goals'), { branches });
}

function filtered() {
  const q = state.q.trim().toLowerCase();
  return state.entries.filter(e => {
    if (state.types.length && !state.types.includes(e.kind)) return false;
    if (state.branches.length && !state.branches.includes(e.branchId)) return false;
    if (state.sources.length && !state.sources.includes(e.source || 'pos')) return false;
    if (state.methods.length && !(e.payments || []).some(p => state.methods.includes(p.methodName || p.methodId))) return false;
    if (!q) return true;
    if (String(e.number).includes(q)) return true;
    if (e.mlOrderNumber && String(e.mlOrderNumber).includes(q)) return true;
    if (e.tnOrderNumber && String(e.tnOrderNumber).includes(q)) return true;
    if ((e.customerName || '').toLowerCase().includes(q)) return true;
    if ((e.seller || '').toLowerCase().includes(q)) return true;
    const items = e.kind === 'sale' ? e.items : [...(e.returnedItems || []), ...(e.takenItems || [])];
    return (items || []).some(it => (it.name || '').toLowerCase().includes(q));
  });
}

function render(el) {
  if (state.tab === 'objetivos' && isAdmin()) { renderGoalsTab(el); return; }
  const list = filtered();
  // Ventas: suman al facturado. Devoluciones/cambios: impacta la DIFERENCIA neta, no lo
  // devuelto bruto. inv = llevado − devuelto (+ el cliente pagó → entra a facturado;
  // − se le devolvió al cliente → suma a devuelto). Así un canje donde el cliente paga la
  // diferencia se refleja como ingreso y el neto cierra bien (antes ignoraba lo llevado).
  let facturado = list.filter(e => e.kind === 'sale').reduce((s, e) => s + e.amount, 0);
  let devuelto = 0;
  for (const e of list) {
    if (e.kind !== 'return') continue;
    const inv = (e.takenTotal || 0) - (e.returnedTotal || 0);
    if (inv >= 0) facturado += inv;      // el cliente pagó la diferencia
    else devuelto += -inv;               // se le devolvió plata al cliente
  }
  const neto = facturado - devuelto;
  const nVentas = list.filter(e => e.kind === 'sale').length;
  const nDev = list.filter(e => e.kind === 'return').length;

  // Encargado: solo su sucursal (fija, sin filtro). Admin: elige una, varias o ninguna (= todas).
  const myBranchName = (state.brMap || {})[activeBranchId()] || '';

  const dateInput = state.period === 'custom' ? `
      <input id="v-from" type="date" value="${state.customFrom}" class="ing-filter" title="Desde" />
      <input id="v-to" type="date" value="${state.customTo}" class="ing-filter" title="Hasta" />
    ` : state.period === 'all' ? '' : `
      <input id="v-date" type="${state.period === 'year' ? 'number' : state.period === 'month' ? 'month' : 'date'}"
        value="${state.period === 'year' ? state.date.slice(0, 4) : state.period === 'month' ? state.date.slice(0, 7) : state.date}" class="ing-filter" />`;

  el.innerHTML = `
    <div class="mb-5 flex flex-wrap justify-between items-start gap-4">
      <div>
        <h1 class="text-3xl font-black text-[#241a0d] dark:text-[#fff1e6]">Ventas</h1>
        <p class="text-sm text-[#7d6c5c] mt-1">Historial de ventas y devoluciones</p>
      </div>
    </div>
    ${tabsHtml()}

    <div class="grid grid-cols-2 ${state.goal ? 'md:grid-cols-4' : 'md:grid-cols-3'} gap-3 mb-5">
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">Total facturado</div>
        <div class="text-3xl font-black text-[#d82f1e] mt-1">${money(facturado)}</div>
        <div class="text-xs text-[#7d6c5c]">${nVentas} venta(s)</div>
      </div>
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">Devuelto</div>
        <div class="text-3xl font-black text-orange-600 mt-1">− ${money(devuelto)}</div>
        <div class="text-xs text-[#7d6c5c]">${nDev} devolución(es)</div>
      </div>
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">Neto</div>
        <div class="text-3xl font-black text-green-700 mt-1">${money(neto)}</div>
      </div>
      ${state.goal ? goalCardHtml(state.goal.info, state.goal.label) : ''}
    </div>
    ${state.truncated ? `<div class="ing-card p-3 mb-4 border border-amber-300 bg-amber-50 text-amber-900 text-sm font-bold">Atención: el período tiene demasiados movimientos y puede faltar alguno en estos totales. Elegí un período más corto.</div>` : ''}

    <div class="ing-card p-2.5 mb-4">
      <div class="flex flex-wrap gap-1.5 items-center">
        <div class="flex gap-1">
          ${(isAdmin() ? ['day', 'month', 'year', 'custom', 'all'] : ['day']).map(p => `<button data-period="${p}" class="px-2.5 py-1 text-xs font-bold rounded-md ${state.period === p ? 'bg-[#d82f1e] text-white' : 'bg-[#fff1e6] text-[#7d6c5c]'}">${{ day: 'Día', month: 'Mes', year: 'Año', custom: 'Rango', all: 'Todo' }[p]}</button>`).join('')}
        </div>
        ${dateInput}
        ${multiFilterHtml('v-types', 'Tipo', state.types.length)}
        ${multiFilterHtml('v-methods', 'Medio de pago', state.methods.length)}
        ${isAdmin() ? multiFilterHtml('v-branches', 'Sucursal', state.branches.length) : `<span class="ing-filter inline-flex items-center opacity-80">${escapeHtml(myBranchName)}</span>`}
        ${multiFilterHtml('v-sources', 'Origen', state.sources.length)}
        <input id="v-q" placeholder="Buscar N°, cliente, vendedor o producto…" class="ing-filter flex-1 min-w-[160px]" value="${escapeHtml(state.q)}" />
      </div>
    </div>

    <div class="ing-card overflow-hidden">
      <div class="hidden md:grid grid-cols-[auto_1fr_1.4fr_auto] gap-3 px-4 py-2 text-[0.7rem] font-black uppercase tracking-wider text-[#7d6c5c] border-b border-[#fff1e6] dark:border-[#2a2018]">
        <span class="w-6"></span><span>Fecha y hora</span><span>Método de pago</span><span class="text-right">Total</span>
      </div>
      <div id="v-rows">
        ${list.length ? list.slice(0, state.shown).map(rowHTML).join('') : `
          <div class="p-10 text-center text-[#7d6c5c]"><span class="material-symbols-outlined text-4xl">receipt_long</span>
            <p class="mt-2 font-bold">No hay movimientos para mostrar</p></div>`}
      </div>
      ${list.length > state.shown ? `<div class="p-3 text-center border-t border-[#fff1e6] dark:border-[#2a2018]">
        <div class="text-xs text-[#7d6c5c] mb-2">Se muestran los ${state.shown} movimientos más nuevos de ${list.length}. Los totales de arriba cuentan los ${list.length}.</div>
        <button id="v-more" class="ing-btn-secondary text-sm">Mostrar ${Math.min(PAGE, list.length - state.shown)} más</button>
        <button id="v-all" class="ing-btn-secondary text-sm ml-2">Mostrar todos</button>
      </div>` : ''}
    </div>
  `;

  wire(el);
}

function payLabel(e) {
  const pays = e.payments || [];
  if (pays.length === 0) return '—';
  if (pays.length === 1) return pays[0].methodName || pays[0].methodId || '—';
  return pays.map(p => `${p.methodName || p.methodId} (${money(p.amount)})`).join(' + ');
}

function rowHTML(e) {
  const d = new Date(e.datetime);
  const fecha = d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const hora = d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const open = state.expanded.has(e.id);
  const isReturn = e.kind === 'return';
  const tag = isReturn
    ? '<span class="text-[0.6rem] font-black uppercase bg-orange-100 text-orange-700 px-1.5 py-0.5 rounded-full">Devolución</span>'
    : (e.source === 'tn'
        ? '<span class="text-[0.6rem] font-black uppercase bg-[#eaf3ff] text-[#2563eb] px-1.5 py-0.5 rounded-full">TN</span>'
        : e.source === 'ml'
          ? '<span class="text-[0.6rem] font-black uppercase bg-[#fff9e6] text-[#b88700] px-1.5 py-0.5 rounded-full">ML</span>'
          : '<span class="text-[0.6rem] font-black uppercase bg-[#fff1e6] text-[#d82f1e] px-1.5 py-0.5 rounded-full">POS</span>');
  const combinado = (e.payments || []).length > 1
    ? '<span class="ml-1 text-[0.6rem] font-black uppercase bg-[#f3e8ff] text-[#7c3aed] px-1.5 py-0.5 rounded-full">Combinado</span>' : '';

  const amountHTML = isReturn
    ? `<span class="text-right font-black text-orange-600 whitespace-nowrap">− ${money(e.returnedTotal)}</span>`
    : `<span class="text-right font-black text-[#d82f1e] whitespace-nowrap">${money(e.amount)}</span>`;

  let detail = '';
  if (isReturn) {
    const ri = (e.returnedItems || []).map(it => lineItem(it, 'Devuelto')).join('');
    const ti = (e.takenItems || []).map(it => lineItem(it, 'Llevado')).join('');
    detail = `
      ${ri ? `<div class="text-xs font-black uppercase tracking-wider text-[#7d6c5c] mb-1">Productos devueltos</div>${ri}` : ''}
      ${ti ? `<div class="text-xs font-black uppercase tracking-wider text-[#7d6c5c] mt-2 mb-1">Productos llevados (canje)</div>${ti}` : ''}
      ${(() => {
        // Mostramos la diferencia desde la óptica del cliente: >0 = el cliente paga,
        // <0 = se le devuelve. (El backend guarda devuelto−llevado, con el signo opuesto;
        // acá lo invertimos solo para mostrar, la caja no cambia.)
        const inv = -(e.difference || 0);
        const cero = Math.abs(inv) < 0.01;
        const label = cero ? 'Sin diferencia (canje exacto)' : (inv > 0 ? 'El cliente paga' : 'Se le devuelve al cliente');
        const color = cero ? 'text-[#7d6c5c]' : (inv > 0 ? 'text-green-700' : 'text-orange-600');
        const text = cero ? money(0) : `${inv > 0 ? '+' : '−'}${money(Math.abs(inv))}`;
        return `<div class="flex justify-between items-center pt-2 mt-1 border-t border-[#fff1e6] dark:border-[#2a2018]">
        <span class="text-xs font-black uppercase tracking-wider text-[#7d6c5c]">${label}</span>
        <span class="font-black ${color}">${text}</span>
      </div>`;
      })()}`;
  } else {
    const items = (e.items || []).map(it => lineItem(it)).join('');
    detail = `
      ${items || '<div class="text-sm text-[#7d6c5c] py-1">Sin items</div>'}
      ${e.mlOrderNumber ? `<div class="flex justify-between items-center gap-3 pt-2 mt-1 border-t border-[#fff1e6] dark:border-[#2a2018]">
        <span class="text-xs font-black uppercase tracking-wider text-[#7d6c5c]">N° de venta en Mercado Libre</span>
        ${channelNumber(e.mlOrderNumber, e.mlOrderUrl, 'Abrir esta venta en Mercado Libre (otra pestaña)')}
      </div>` : ''}
      ${e.tnOrderNumber ? `<div class="flex justify-between items-center gap-3 pt-2 mt-1 border-t border-[#fff1e6] dark:border-[#2a2018]">
        <span class="text-xs font-black uppercase tracking-wider text-[#7d6c5c]">N° de orden en Tienda Nube</span>
        ${channelNumber(e.tnOrderNumber, e.tnOrderUrl, 'Abrir esta orden en Tienda Nube (otra pestaña)')}
      </div>` : ''}
      <div class="flex justify-between items-center pt-2 mt-1 border-t border-[#fff1e6] dark:border-[#2a2018]">
        <span class="text-xs font-black uppercase tracking-wider text-[#7d6c5c]">Vendedor</span>
        <span class="font-bold text-[#241a0d] dark:text-[#fff1e6]">${e.seller ? escapeHtml(e.seller) : '—'}</span>
      </div>
      <div class="flex justify-between items-center pt-2 mt-1 border-t border-[#fff1e6] dark:border-[#2a2018]">
        <span class="text-xs font-black uppercase tracking-wider text-[#7d6c5c]">Total venta</span>
        <span class="font-black text-[#d82f1e]">${money(e.amount)}</span>
      </div>
      <div class="flex gap-2 mt-3">
        <button data-print="${e.id}" class="ing-btn-secondary flex items-center gap-1 text-sm"><span class="material-symbols-outlined text-base">print</span> Imprimir recibo</button>
        <button data-del="${e.id}" class="ing-btn-secondary flex items-center gap-1 text-sm !text-red-600 !border-red-200"><span class="material-symbols-outlined text-base">delete</span> Eliminar venta</button>
      </div>`;
  }

  return `
    <div class="border-b border-[#fff1e6] dark:border-[#2a2018] last:border-0">
      <button type="button" data-row="${e.id}" class="w-full text-left px-4 py-3 grid grid-cols-[auto_1fr_auto] md:grid-cols-[auto_1fr_1.4fr_auto] gap-3 items-center hover:bg-[#fff8f4] dark:hover:bg-[#241a0d] transition-colors">
        <span class="material-symbols-outlined text-[#7d6c5c] transition-transform ${open ? 'rotate-90' : ''}" data-chev="${e.id}">chevron_right</span>
        <span class="min-w-0">
          <span class="block font-bold text-[#241a0d] dark:text-[#fff1e6]">${fecha} <span class="text-[#7d6c5c] font-semibold">${hora}</span></span>
          <span class="block text-xs text-[#7d6c5c] break-words leading-tight">#${String(e.number).padStart(6, '0')} · ${tag}${e.customerName ? ' · ' + escapeHtml(e.customerName) : ''}${e.seller ? ' · 👤 ' + escapeHtml(e.seller) : ''}</span>
        </span>
        <span class="hidden md:block text-sm text-[#241a0d] dark:text-[#fff1e6]">${escapeHtml(payLabel(e))}${combinado}</span>
        ${amountHTML}
      </button>
      <div data-detail="${e.id}" class="${open ? '' : 'hidden'} px-4 md:px-12 pb-3">
        <div class="md:hidden mb-2 text-xs text-[#7d6c5c]"><b>Pago:</b> ${escapeHtml(payLabel(e))}</div>
        <div class="bg-[#fffdfb] dark:bg-[#1c150e] border border-[#fff1e6] dark:border-[#2a2018] rounded-xl px-3 py-2">${detail}</div>
      </div>
    </div>`;
}

// Número de la venta en su canal: enlace que la abre allá (otra pestaña) si se conoce la
// dirección; si no, solo el número.
function channelNumber(number, url, title) {
  const cls = 'font-bold select-all break-all text-right';
  const safe = /^https:\/\/[a-z0-9.-]+\/[^\s"'<>]*$/i.test(String(url || ''));
  if (!safe) return `<span class="${cls} text-[#241a0d] dark:text-[#fff1e6]">#${escapeHtml(number)}</span>`;
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(title)}" class="${cls} text-[#d82f1e] underline decoration-dotted underline-offset-2 hover:decoration-solid">#${escapeHtml(number)}<span class="material-symbols-outlined align-middle ml-0.5" style="font-size:15px">open_in_new</span></a>`;
}

// ---- Fotos de los productos en el detalle ----
// La dirección de la foto ya está guardada en cada producto: se pide al servidor recién al
// desplegar una venta (solo sus productos) y queda en memoria mientras la pantalla está abierta.
const _thumbs = new Map(); // productId -> url | null
const smallImg = (u) => String(u || '').replace(/-(\d+)-(\d+)\.(webp|jpe?g|png)(\?.*)?$/i, '-240-0.$3');
function paintThumbs(root) {
  root.querySelectorAll('img[data-thumb]').forEach((img) => {
    const url = _thumbs.get(img.dataset.thumb);
    if (!url || img.dataset.painted) return;
    img.dataset.painted = '1';
    img.onerror = () => { if (img.src !== url) img.src = url; else img.classList.add('opacity-0'); };
    img.onload = () => { img.classList.remove('opacity-0'); img.nextElementSibling?.classList.add('hidden'); };
    img.src = smallImg(url);
    const a = img.closest('a[data-thumb-link]');
    if (a) a.href = url;
  });
}
async function loadThumbsFor(root, entryIds) {
  const ids = new Set();
  for (const id of entryIds) {
    const e = state.entries.find(x => x.id === id);
    if (!e) continue;
    for (const it of [...(e.items || []), ...(e.returnedItems || []), ...(e.takenItems || [])]) if (it.productId) ids.add(it.productId);
  }
  paintThumbs(root);
  const need = [...ids].filter(id => !_thumbs.has(id));
  for (let i = 0; i < need.length; i += 300) {
    const part = need.slice(i, i + 300);
    try {
      const res = await api('/api/products/thumbs', { method: 'POST', body: { ids: part } });
      for (const id of part) if (res && res[id]) _thumbs.set(id, res[id]);
    } catch { /* sin fotos: el detalle se ve igual */ }
  }
  paintThumbs(root);
}

function thumbHtml(it) {
  const box = 'w-12 h-12 flex-none rounded-lg border border-[#fff1e6] dark:border-[#2a2018] bg-white overflow-hidden relative flex items-center justify-center';
  const empty = '<span class="material-symbols-outlined text-[#e3ceba]" style="font-size:22px">image</span>';
  if (!it.productId) return `<div class="${box}">${empty}</div>`;
  return `<a data-thumb-link target="_blank" rel="noopener noreferrer" title="Ver la foto en grande" class="${box}">
      <img data-thumb="${escapeHtml(it.productId)}" alt="" loading="lazy" class="w-full h-full object-contain opacity-0 absolute inset-0" />${empty}
    </a>`;
}

function lineItem(it, badge) {
  const b = badge ? `<span class="text-[0.6rem] font-bold uppercase text-[#7d6c5c] mr-1">${badge}</span>` : '';
  return `
    <div class="flex justify-between items-start gap-3 py-1.5 border-b border-[#fff8f4] dark:border-[#241a0d] last:border-0">
      ${thumbHtml(it)}
      <div class="min-w-0 flex-1">
        <div class="text-sm text-[#241a0d] dark:text-[#fff1e6] break-words leading-tight">${b}${escapeHtml(it.name || '')}</div>
        <div class="text-xs text-[#7d6c5c]">${it.qty} × ${money(it.unitPrice)} c/u</div>
      </div>
      <div class="text-sm font-bold text-[#241a0d] dark:text-[#fff1e6] whitespace-nowrap">${money(it.subtotal != null ? it.subtotal : it.qty * it.unitPrice)}</div>
    </div>`;
}

function wire(el) {
  wireTabs(el);
  const reRender = () => render(el);
  el.querySelectorAll('[data-period]').forEach(b => b.addEventListener('click', () => {
    state.period = b.dataset.period;
    if (state.period === 'custom' && !state.customFrom) { state.customFrom = todayKey(); state.customTo = todayKey(); }
    load(el);
  }));
  const dt = el.querySelector('#v-date');
  if (dt) dt.addEventListener('change', ev => {
    state.date = state.period === 'year' ? `${ev.target.value}-01-01` : state.period === 'month' ? `${ev.target.value}-01` : ev.target.value;
    load(el);
  });
  const f = el.querySelector('#v-from'); if (f) f.addEventListener('change', ev => { state.customFrom = ev.target.value; load(el); });
  const t = el.querySelector('#v-to'); if (t) t.addEventListener('change', ev => { state.customTo = ev.target.value; load(el); });

  // Filtros de selección múltiple: cada opción muestra cuántos movimientos tiene en el período.
  {
    const all = state.entries || [];
    // Los números de cada opción cuentan solo las sucursales que se están mirando.
    const ents = state.branches.length ? all.filter(e => state.branches.includes(e.branchId)) : all;
    const cnt = (pred) => ents.filter(pred).length;
    const setF = (k) => (vals) => { state[k] = vals; reRender(); };
    mountMultiFilter(el, 'v-types', { options: [
      { id: 'sale', name: 'Ventas', count: cnt(e => e.kind === 'sale') },
      { id: 'return', name: 'Devoluciones', count: cnt(e => e.kind === 'return') },
    ], selected: state.types, onChange: setF('types') });
    const methodNames = [...new Set([
      ...(state.methodsCfg || []).map(m => m.name),
      ...ents.flatMap(e => (e.payments || []).map(p => p.methodName || p.methodId)),
    ].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
    mountMultiFilter(el, 'v-methods', { options: methodNames.map(n => ({ id: n, name: n, count: cnt(e => (e.payments || []).some(p => (p.methodName || p.methodId) === n)) })),
      selected: state.methods, onChange: setF('methods'), searchPlaceholder: 'Buscar medio de pago…' });
    if (isAdmin()) mountMultiFilter(el, 'v-branches', { options: Object.entries(state.brMap || {}).map(([id, name]) => ({ id, name, count: all.filter(e => e.branchId === id).length })),
      selected: state.branches, onChange: async (vals) => { state.branches = vals; await loadGoal(); reRender(); } });
    mountMultiFilter(el, 'v-sources', { options: [
      { id: 'pos', name: 'POS (local)', count: cnt(e => (e.source || 'pos') === 'pos') },
      { id: 'tn', name: 'Tienda Nube', count: cnt(e => e.source === 'tn') },
      { id: 'ml', name: 'Mercado Libre', count: cnt(e => e.source === 'ml') },
    ], selected: state.sources, onChange: setF('sources') });
  }
  const more = el.querySelector('#v-more'); if (more) more.addEventListener('click', () => { state.shown += PAGE; reRender(); });
  const allBtn = el.querySelector('#v-all'); if (allBtn) allBtn.addEventListener('click', () => { state.shown = Infinity; reRender(); });
  const q = el.querySelector('#v-q');
  if (q) {
    let tm;
    q.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(() => { state.q = q.value; reRender(); const nq = el.querySelector('#v-q'); if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); } }, 200); });
  }

  el.querySelectorAll('[data-row]').forEach(btn => btn.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-print]') || ev.target.closest('[data-del]')) return;
    const id = btn.dataset.row;
    const detail = el.querySelector(`[data-detail="${CSS.escape(id)}"]`);
    const chev = el.querySelector(`[data-chev="${CSS.escape(id)}"]`);
    const willOpen = state.expanded.has(id) ? (state.expanded.delete(id), false) : (state.expanded.add(id), true);
    if (detail) detail.classList.toggle('hidden', !willOpen);
    if (chev) chev.classList.toggle('rotate-90', willOpen);
    if (willOpen && detail) loadThumbsFor(detail, [id]);
  }));
  // Las ventas que ya estaban desplegadas (al filtrar o recargar la lista) vuelven con su foto.
  if (state.expanded.size) loadThumbsFor(el, [...state.expanded]);

  el.querySelectorAll('[data-print]').forEach(b => b.addEventListener('click', () => {
    const e = state.entries.find(x => x.id === b.dataset.print);
    if (e) printReceipt(e);
  }));
  el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => {
    const e = state.entries.find(x => x.id === b.dataset.del);
    if (e) deleteSale(e, el);
  }));
}

async function deleteSale(e, el) {
  let returnToTn = true;
  await openModal({
    title: `Eliminar venta #${String(e.number).padStart(6, '0')}`,
    size: 'sm',
    bodyHTML: `
      <p class="text-sm text-[#241a0d] dark:text-[#fff1e6]">Se anulará la venta por <b>${money(e.amount)}</b>, se restaurará el stock y se descontará de la caja el efectivo que había ingresado. <b>No</b> se emite nota de crédito.</p>
      <label class="flex items-center gap-2 mt-4 text-sm cursor-pointer">
        <input type="checkbox" id="del-tn" checked class="w-4 h-4" />
        <span>Devolver los productos a Tienda Nube (reponer stock online)</span>
      </label>
      <input id="del-reason" class="ing-input w-full mt-3" placeholder="Motivo (opcional)" />
    `,
    footerHTML: `
      <button class="ing-btn-secondary" data-act="cancel">Cancelar</button>
      <button class="ing-btn-primary !bg-red-600" data-act="ok">Eliminar venta</button>
    `,
    onOpen: (root, close) => {
      root.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
      root.querySelector('[data-act="ok"]').addEventListener('click', async () => {
        returnToTn = root.querySelector('#del-tn').checked;
        const reason = root.querySelector('#del-reason').value || undefined;
        close(true);
        try {
          await api(`/api/sales/${encodeURIComponent(e.id)}/cancel`, { method: 'POST', body: { reason, returnToTn } });
          toast(`Venta #${e.number} eliminada`, 'success');
          state.expanded.delete(e.id);
          await load(el);
        } catch (err) {
          toast('No se pudo eliminar: ' + (err.message || ''), 'error');
        }
      });
    },
  });
}

function printReceipt(e) {
  const w = window.open('', '_blank', 'width=360,height=640');
  if (!w) { toast('El navegador bloqueó la ventana de impresión', 'error'); return; }
  const rows = (e.items || []).map(it => `
    <tr><td>${it.qty} × ${escapeHtml(it.name)}</td><td style="text-align:right">${money(it.subtotal != null ? it.subtotal : it.qty * it.unitPrice)}</td></tr>`).join('');
  const pays = (e.payments || []).map(p => `<div class="pay"><span>${escapeHtml(p.methodName || p.methodId)}</span><span>${money(p.amount)}</span></div>`).join('');
  const d = new Date(e.datetime);
  w.document.write(`<!DOCTYPE html>
<html lang="es-AR"><head><meta charset="utf-8"><title>Recibo ${e.number}</title>
<style>
  *{box-sizing:border-box}body{font:12px/1.4 -apple-system,Segoe UI,sans-serif;padding:12px;color:#111}
  h1{font-size:16px;margin:0 0 4px;letter-spacing:1px}.muted{color:#666;font-size:11px}
  table{width:100%;border-collapse:collapse;margin:8px 0}td{padding:2px 0;vertical-align:top}
  hr{border:0;border-top:1px dashed #999;margin:8px 0}.tot{font-weight:bold;font-size:14px;display:flex;justify-content:space-between}
  .pay{display:flex;justify-content:space-between;font-size:11px}@media print{@page{margin:8mm}}
</style></head><body>
  <h1>INGENIUM</h1>
  <div class="muted">Recibo N° ${String(e.number).padStart(6, '0')}</div>
  <div class="muted">${d.toLocaleString('es-AR')}</div>
  ${e.customerName ? `<div class="muted">Cliente: ${escapeHtml(e.customerName)}</div>` : ''}
  <hr><table>${rows}</table><hr>
  <div class="tot"><span>TOTAL</span><span>${money(e.amount)}</span></div>
  <hr>${pays}<hr>
  <div class="muted" style="text-align:center">¡Gracias por su compra!</div>
  <script>window.onload=()=>{window.print();setTimeout(()=>window.close(),300)};<\/script>
</body></html>`);
  w.document.close();
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
