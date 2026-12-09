// Dashboard — vista general con KPIs, gráficos y actividad reciente.
// Backend-first: los KPIs y agregaciones vienen de /api/metrics/dashboard
// (consolidado o por sucursal). El POS y la caja siguen offline aparte.

import { api, ApiError } from '../core/api.js';
import { money, money0, fmtDate, fmtDateTime, monthKey, todayKey } from '../core/format.js';
import { activeBranchId, currentSession, isAdmin } from '../core/auth.js';
import { on, EV } from '../core/events.js';

const charts = new Map();       // canvasId -> Chart instance
let refreshTimer = null;
let lastChartEl = null, lastChartData = null; // para re-pintar los gráficos al cambiar de tema
const state = { branch: activeBranchId() || '', branches: [] };

// Colores de los gráficos según el tema (Chart.js por defecto usa texto/gridlines
// oscuros, ilegibles en modo oscuro). text = ejes/leyendas, grid = líneas, sliceBorder
// = separación entre porciones de torta/dona.
function chartColors() {
  const dark = document.documentElement.classList.contains('dark');
  return dark
    ? { text: '#c9b6a4', grid: 'rgba(255,255,255,.08)', sliceBorder: '#1e1a16' }
    : { text: '#7d6c5c', grid: '#fff1e6', sliceBorder: '#ffffff' };
}

// Contraseña del Panel para los usuarios NO admin (por sucursal). El admin entra
// directo. Es un candado simple del lado del cliente para que los operadores no
// vean el Panel sin la clave; se desbloquea una vez por sesión del navegador.
const PANEL_PASSWORDS = { br_lomas: 'genio', br_banfield: 'genio', _default: 'genio' };

async function ensurePanelAccess() {
  const session = currentSession();
  if (session?.role === 'admin') return true;
  try { if (sessionStorage.getItem('panel_unlocked') === '1') return true; } catch {}
  const branchId = activeBranchId() || '';
  const expected = PANEL_PASSWORDS[branchId] || PANEL_PASSWORDS._default;
  const { openModal } = await import('../components/modal.js');
  const ok = await new Promise((resolve) => {
    openModal({
      title: 'Panel protegido',
      size: 'sm',
      closeOnBackdrop: false,
      bodyHTML: `
        <p class="text-[#241a0d] text-base mb-4">Ingresá la contraseña para ver el Panel.</p>
        <input id="panel-pass" type="password" class="ing-input w-full" placeholder="Contraseña" autocomplete="off" />
        <p id="panel-pass-err" class="text-red-600 text-sm mt-2 hidden">Contraseña incorrecta</p>
      `,
      footerHTML: `
        <button class="ing-btn-secondary" data-act="cancel">Cancelar</button>
        <button class="ing-btn-primary" data-act="ok">Entrar</button>
      `,
      onOpen: (root, close) => {
        const input = root.querySelector('#panel-pass');
        const err = root.querySelector('#panel-pass-err');
        const submit = () => {
          if ((input.value || '') === expected) close(true);
          else { err.classList.remove('hidden'); input.value = ''; input.focus(); }
        };
        root.querySelector('[data-act="ok"]').addEventListener('click', submit);
        root.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
        setTimeout(() => input.focus(), 60);
      },
    }).then((v) => resolve(v === true));
  });
  if (ok) {
    try { sessionStorage.setItem('panel_unlocked', '1'); } catch {}
    return true;
  }
  // Cancelado o incorrecto → lo sacamos del Panel y lo mandamos al POS.
  const { navigate } = await import('../core/router.js');
  navigate('/pos');
  return false;
}

export async function mount(el) {
  // El Panel es solo del admin (el encargado no ve datos del negocio).
  if (!isAdmin()) { const { navigate } = await import('../core/router.js'); navigate('/pos'); return () => {}; }
  state.branch = activeBranchId() || '';
  try { state.branches = await api('/auth/branches'); } catch { state.branches = []; }
  renderShell(el);
  wireBranchSelector(el);
  await refreshAll(el);
  const handler = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (el.isConnected) refreshAll(el); }, 400);
  };
  const offs = [
    on(EV.SALE_CONFIRMED, handler),
    on(EV.CASH_MOVED, handler),
    on(EV.STOCK_CHANGED, handler),
    on(EV.RETURN_CONFIRMED, handler),
    on(EV.BRANCH_CHANGED, handler),
  ];
  // Re-pintar los gráficos con los colores del tema nuevo al toggle (sin re-fetch).
  const onTheme = () => {
    if (!lastChartEl || !lastChartData || !lastChartEl.isConnected) return;
    renderSalesChart(lastChartEl, lastChartData.serie30 || []);
    renderMethodsChart(lastChartEl, lastChartData.methods || []);
    renderTopProductsChart(lastChartEl, lastChartData.topProducts || []);
    renderCategoryChart(lastChartEl, lastChartData.byCategory || []);
  };
  window.addEventListener('ingenium:theme', onTheme);
  return () => {
    offs.forEach(f => f());
    window.removeEventListener('ingenium:theme', onTheme);
    charts.forEach(c => { try { c.destroy(); } catch {} });
    charts.clear();
    if (refreshTimer) clearTimeout(refreshTimer);
  };
}

function wireBranchSelector(el) {
  const sel = el.querySelector('#dash-branch');
  sel?.addEventListener('change', () => { state.branch = sel.value; refreshAll(el); });
}

function kpiCard(id, label, icon, color) {
  return `
    <div id="${id}" class="ing-card" data-color="${color}">
      <div class="flex justify-between items-start">
        <div class="flex-1 min-w-0">
          <div class="text-[0.625rem] font-black text-[#7d6c5c] uppercase tracking-[0.2em]">${label}</div>
          <div class="flex items-baseline gap-2 mt-2">
            <div class="text-3xl font-black break-words kpi-value" style="color:${color}">—</div>
            <span class="kpi-delta"></span>
          </div>
          <div class="text-xs text-[#7d6c5c] mt-1 break-words kpi-hint">Cargando…</div>
        </div>
        <span class="material-symbols-outlined text-3xl opacity-70 shrink-0 kpi-icon" style="color:${color}">${icon}</span>
      </div>
    </div>
  `;
}

function alertKpiCard(id, label, icon, href, color) {
  return `
    <a id="${id}" href="#${href}" class="ing-card block hover:shadow-lg hover:border-[#d82f1e] transition-all" data-color="${color}">
      <div class="flex justify-between items-start">
        <div class="flex-1 min-w-0">
          <div class="text-[0.625rem] font-black text-[#7d6c5c] uppercase tracking-[0.2em]">${label}</div>
          <div class="text-2xl font-black mt-2 break-words kpi-value" style="color:${color}">—</div>
          <div class="text-xs text-[#7d6c5c] mt-1 break-words kpi-hint">Cargando…</div>
        </div>
        <span class="material-symbols-outlined text-2xl opacity-70 shrink-0 kpi-icon" style="color:${color}">${icon}</span>
      </div>
    </a>
  `;
}

function quickLink(href, icon, label) {
  return `
    <a href="#${href}" class="flex flex-col items-center justify-center gap-1 p-3 rounded-xl bg-[#fff8f4] hover:bg-[#fff1e6] border border-[#fff1e6] hover:border-[#d82f1e] transition-all text-center">
      <span class="material-symbols-outlined text-[#d82f1e] text-2xl">${icon}</span>
      <span class="text-xs font-bold text-[#241a0d]">${label}</span>
    </a>
  `;
}

function renderShell(el) {
  const session = currentSession();
  el.innerHTML = `
    <div class="mb-6 flex justify-between items-end">
      <div>
        <h1 class="text-3xl font-black text-[#241a0d]">Panel principal</h1>
        <p class="text-sm text-[#7d6c5c] mt-1" id="dash-greeting">Hola <b>${session?.user_name || 'usuario'}</b></p>
      </div>
      <div class="flex gap-2 items-center">
        <select id="dash-branch" class="ing-input !py-2 !w-auto text-sm font-bold">
          <option value="">Total (todas)</option>
          ${state.branches.map(b => `<option value="${b.id}" ${state.branch === b.id ? 'selected' : ''}>${b.name}</option>`).join('')}
        </select>
        <a href="#/pos" class="ing-btn-primary flex items-center gap-2"><span class="material-symbols-outlined text-base">point_of_sale</span> Vender</a>
        <a href="#/cash" class="ing-btn-secondary flex items-center gap-2"><span class="material-symbols-outlined text-base">account_balance_wallet</span> Caja</a>
      </div>
    </div>
    <div id="dash-offline" class="hidden mb-4 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-sm font-bold">
      Sin conexión: los informes necesitan internet. El POS y la caja siguen funcionando normalmente.
    </div>

    <div class="grid grid-cols-4 gap-4 mb-5">
      ${kpiCard('kpi-today', 'Ventas de hoy', 'trending_up', '#d82f1e')}
      ${kpiCard('kpi-month', 'Ventas del mes', 'calendar_month', '#f97316')}
      ${kpiCard('kpi-cash', 'Saldo de caja', 'account_balance_wallet', '#16a34a')}
      ${kpiCard('kpi-inv', 'Inventario (costo)', 'inventory_2', '#0ea5e9')}
    </div>

    <div id="dash-goal" class="hidden mb-5"></div>

    <div class="grid grid-cols-4 gap-4 mb-6">
      ${alertKpiCard('kpi-stock', 'Stock crítico', 'warning', '/inventory', '#f59e0b')}
      ${alertKpiCard('kpi-checks', 'Cheques pendientes', 'receipt_long', '/checks', '#dc2626')}
      ${alertKpiCard('kpi-expenses', 'Gastos del mes', 'shopping_bag', '/cash', '#7c3aed')}
      ${alertKpiCard('kpi-birthdays', 'Cumpleaños del mes', 'cake', '/crm', '#ec4899')}
    </div>

    <div class="grid grid-cols-3 gap-5 mb-5">
      <div class="ing-card col-span-2">
        <div class="flex justify-between items-center mb-3">
          <h2 class="font-black text-lg text-[#241a0d]">Ventas · últimos 30 días</h2>
          <span class="text-xs font-bold text-[#7d6c5c]" id="dash-branch-name">—</span>
        </div>
        <div style="position:relative;height:280px"><canvas id="chart-sales"></canvas></div>
      </div>
      <div class="ing-card">
        <h2 class="font-black text-lg text-[#241a0d] mb-3">Medios de pago · mes</h2>
        <div style="position:relative;height:280px"><canvas id="chart-methods"></canvas></div>
      </div>
    </div>

    <div class="grid grid-cols-2 gap-5 mb-5">
      <div class="ing-card">
        <h2 class="font-black text-lg text-[#241a0d] mb-3">Top productos del mes</h2>
        <div style="position:relative;height:280px"><canvas id="chart-top"></canvas></div>
      </div>
      <div class="ing-card">
        <h2 class="font-black text-lg text-[#241a0d] mb-3">Ventas por categoría · mes</h2>
        <div style="position:relative;height:280px"><canvas id="chart-cat"></canvas></div>
      </div>
    </div>

    <div class="grid grid-cols-3 gap-5">
      <div class="ing-card col-span-2">
        <h2 class="font-black text-lg text-[#241a0d] mb-3">Actividad reciente</h2>
        <div id="activity-list"></div>
      </div>
      <div class="ing-card">
        <h2 class="font-black text-lg text-[#241a0d] mb-3">Accesos rápidos</h2>
        <div class="grid grid-cols-2 gap-2">
          ${quickLink('/inventory', 'inventory_2', 'Inventario')}
          ${quickLink('/crm', 'groups', 'Clientes')}
          ${quickLink('/returns', 'assignment_return', 'Devoluciones')}
          ${quickLink('/tasks', 'checklist', 'Tareas')}
          ${quickLink('/calendar', 'calendar_month', 'Calendario')}
          ${quickLink('/reports', 'summarize', 'Reportes')}
          ${quickLink('/balance', 'balance', 'Saldo')}
          ${quickLink('/profits', 'paid', 'Ganancias')}
        </div>
      </div>
    </div>
  `;
}

function setKpi(el, id, value, hint, delta = null) {
  const card = el.querySelector(`#${id}`);
  if (!card) return;
  const valNode = card.querySelector('.kpi-value');
  const hintNode = card.querySelector('.kpi-hint');
  const deltaNode = card.querySelector('.kpi-delta');
  if (valNode) valNode.textContent = value;
  if (hintNode) hintNode.textContent = hint;
  if (deltaNode) {
    if (delta != null && isFinite(delta)) {
      const up = delta >= 0;
      const cls = up ? 'text-green-700 bg-green-100' : 'text-red-700 bg-red-100';
      const arrow = up ? 'trending_up' : 'trending_down';
      deltaNode.innerHTML = `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-black ${cls}"><span class="material-symbols-outlined" style="font-size:12px">${arrow}</span>${Math.abs(delta).toFixed(1)}%</span>`;
    } else if (delta === Infinity) {
      deltaNode.innerHTML = `<span class="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-black text-green-700 bg-green-100">nuevo</span>`;
    } else {
      deltaNode.innerHTML = '';
    }
  }
}

function setCardColor(el, id, color) {
  const card = el.querySelector(`#${id}`);
  if (!card) return;
  card.dataset.color = color;
  const val = card.querySelector('.kpi-value');
  const icon = card.querySelector('.kpi-icon');
  if (val) val.style.color = color;
  if (icon) icon.style.color = color;
}

function pctDelta(cur, prev) {
  if (!prev) return cur > 0 ? Infinity : null;
  return ((cur - prev) / prev) * 100;
}

function fmtDeltaInline(d) {
  if (d == null) return 'sin referencia';
  if (!isFinite(d)) return 'sin dato previo';
  const arrow = d >= 0 ? '↑' : '↓';
  return `${arrow} ${Math.abs(d).toFixed(1)}%`;
}

async function refreshAll(el) {
  if (!el || !el.isConnected) return;
  const branch = state.branch;
  const today = todayKey();
  const month = monthKey();
  const branchName = branch ? (state.branches.find(b => b.id === branch)?.name || '—') : 'Todas las sucursales';

  const greeting = el.querySelector('#dash-greeting');
  if (greeting) greeting.innerHTML = `Hola <b>${currentSession()?.user_name || 'usuario'}</b> · Vista de <b>${branchName}</b> · ${fmtDate(new Date())}`;
  const brName = el.querySelector('#dash-branch-name');
  if (brName) brName.textContent = branchName;

  let d;
  try {
    const qs = new URLSearchParams({ month, today });
    if (branch) qs.set('branchId', branch);
    d = await api(`/api/metrics/dashboard?${qs.toString()}`);
    el.querySelector('#dash-offline')?.classList.add('hidden');
  } catch (err) {
    el.querySelector('#dash-offline')?.classList.remove('hidden');
    return;
  }

  const todayDelta = pctDelta(d.today.total, d.yesterday.total);
  const monthDelta = pctDelta(d.month.total, d.prevMonth.total);
  const prevAvgTicket = d.prevMonth.count ? d.prevMonth.total / d.prevMonth.count : 0;
  const ticketDelta = pctDelta(d.month.avgTicket, prevAvgTicket);

  setKpi(el, 'kpi-today', money0(d.today.total), `${d.today.count} ticket${d.today.count !== 1 ? 's' : ''} · ayer ${money0(d.yesterday.total)}`, todayDelta);
  setKpi(el, 'kpi-month', money0(d.month.total), `${d.month.count} ventas · ticket ${money0(d.month.avgTicket)} (${fmtDeltaInline(ticketDelta)})`, monthDelta);
  setKpi(el, 'kpi-cash', money0(d.cash.balance), `${d.cash.movements} movimientos`);
  setCardColor(el, 'kpi-cash', d.cash.balance >= 0 ? '#16a34a' : '#dc2626');
  setKpi(el, 'kpi-inv', money0(d.inventory.valueCost), `${d.inventory.units} unidades · valor venta ${money0(d.inventory.valueSale)}`);
  setKpi(el, 'kpi-stock', d.inventory.outOfStock, `${d.inventory.outOfStock} sin stock`);
  setKpi(el, 'kpi-checks', d.checks.count, `${money0(d.checks.sum)} · ${d.checks.overdue} vencidos · ${d.checks.soon} esta semana`);
  setKpi(el, 'kpi-expenses', money0(d.expensesMonth), `Devoluciones: ${money0(d.returnsMonth)}`);
  setKpi(el, 'kpi-birthdays', d.birthdays, `cumpleaños este mes`);

  renderGoal(el, d.goal);

  lastChartEl = el; lastChartData = d; // para re-pintar al cambiar de tema
  renderSalesChart(el, d.serie30 || []);
  renderMethodsChart(el, d.methods || []);
  renderTopProductsChart(el, d.topProducts || []);
  renderCategoryChart(el, d.byCategory || []);
  renderActivity(el, d.recent || []);
}

// Objetivo del mes (cargado en Ventas → Objetivos festivos): cuánto es y cuánto falta.
function renderGoal(el, goal) {
  const box = el.querySelector('#dash-goal');
  if (!box) return;
  if (!goal || !(goal.goal > 0)) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const reached = goal.sold >= goal.goal;
  const pct = Math.round((goal.sold / goal.goal) * 100);
  const d = goal.diffToYesterday || 0;
  const ritmo = d === 0 ? 'Hasta ayer: justo en el objetivo'
    : `Hasta ayer: <b style="color:${d > 0 ? '#15803d' : '#d82f1e'}">${money0(Math.abs(d))} ${d > 0 ? 'arriba' : 'abajo'}</b> del objetivo acumulado`;
  const hoy = goal.todayGoal != null ? ` · Hoy: objetivo ${money0(goal.todayGoal)}, vendido ${money0(goal.todaySold || 0)}` : '';
  const names = (goal.branchNames || []).join(' + ');
  box.innerHTML = `
    <div class="ing-card">
      <div class="flex flex-wrap justify-between items-end gap-4">
        <div>
          <div class="text-[0.625rem] font-black text-[#7d6c5c] uppercase tracking-[0.2em]">Objetivo del mes${names ? ` · ${names}` : ''}</div>
          <div class="text-3xl font-black text-[#241a0d] mt-2">${money0(goal.goal)}</div>
          <div class="text-xs text-[#7d6c5c] mt-1">Vendido ${money0(goal.sold)} · ${pct}% del objetivo</div>
        </div>
        <div class="text-right">
          <div class="text-[0.625rem] font-black text-[#7d6c5c] uppercase tracking-[0.2em]">${reached ? 'Objetivo superado por' : 'Falta para lograrlo'}</div>
          <div class="text-3xl font-black mt-2" style="color:${reached ? '#15803d' : '#d82f1e'}">${money0(reached ? goal.exceeded : goal.remaining)}</div>
          <a href="#/ventas" id="dash-goal-link" class="text-xs font-bold text-[#d82f1e] hover:underline">Ver día por día →</a>
        </div>
      </div>
      <div class="mt-3 h-2.5 rounded-full overflow-hidden" style="background:rgba(125,108,92,.18)">
        <div style="height:100%;width:${Math.min(100, pct)}%;background:${reached ? '#16a34a' : '#d82f1e'}"></div>
      </div>
      <div class="text-xs text-[#7d6c5c] mt-2">${ritmo}${hoy}</div>
    </div>`;
  box.classList.remove('hidden');
  box.querySelector('#dash-goal-link')?.addEventListener('click', () => { try { sessionStorage.setItem('ventas_tab', 'objetivos'); } catch { /* noop */ } });
}

function upsertChart(canvas, config) {
  if (!canvas || !window.Chart) return null;
  const id = canvas.id;
  if (charts.has(id)) {
    const c = charts.get(id);
    c.data = config.data;
    if (config.options) c.options = config.options;
    c.update('none');
    return c;
  }
  const c = new window.Chart(canvas.getContext('2d'), config);
  charts.set(id, c);
  return c;
}

function renderSalesChart(el, serie30) {
  const canvas = el.querySelector('#chart-sales');
  if (!canvas) return;
  const C = chartColors();
  const labels = serie30.map(p => { const [, m, dd] = p.day.split('-'); return `${dd}/${m}`; });
  const data = serie30.map(p => Number((p.total || 0).toFixed(2)));
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createLinearGradient(0, 0, 0, 280);
  gradient.addColorStop(0, 'rgba(216, 47, 30, 0.35)');
  gradient.addColorStop(1, 'rgba(216, 47, 30, 0.02)');
  upsertChart(canvas, {
    type: 'line',
    data: { labels, datasets: [{
      label: 'Ventas', data,
      borderColor: '#d82f1e',
      backgroundColor: gradient,
      borderWidth: 2.5, tension: 0.35, fill: true,
      pointRadius: 0, pointHoverRadius: 5, pointHoverBackgroundColor: '#d82f1e',
    }]},
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (ctx) => '$ ' + Number(ctx.parsed.y).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: C.text, font: { size: 10 }, maxRotation: 0 } },
        y: { grid: { color: C.grid }, ticks: { color: C.text, font: { size: 10 }, callback: v => '$ ' + (v >= 1000 ? (v / 1000).toFixed(0) + 'k' : v) } },
      },
    },
  });
}

function renderMethodsChart(el, methods) {
  const canvas = el.querySelector('#chart-methods');
  if (!canvas) return;
  const C = chartColors();
  const labels = methods.map(m => m.methodName || m.methodId || '—');
  const data = methods.map(m => Number((m.amount || 0).toFixed(2)));
  const palette = ['#d82f1e', '#f97316', '#eab308', '#16a34a', '#0ea5e9', '#8b5cf6', '#ec4899', '#64748b'];
  upsertChart(canvas, {
    type: 'doughnut',
    data: {
      labels: labels.length ? labels : ['Sin datos'],
      datasets: [{ data: data.length ? data : [1], backgroundColor: labels.length ? palette.slice(0, labels.length) : ['#e3ceba'], borderWidth: 2, borderColor: C.sliceBorder }],
    },
    options: {
      responsive: true, maintainAspectRatio: false, cutout: '65%',
      plugins: {
        legend: { display: labels.length > 0, position: 'bottom', labels: { color: C.text, font: { size: 11 }, padding: 10, boxWidth: 12 } },
        tooltip: { enabled: labels.length > 0, callbacks: { label: (ctx) => `${ctx.label}: $ ${Number(ctx.parsed).toLocaleString('es-AR', { minimumFractionDigits: 2 })}` } },
      },
    },
  });
}

function renderTopProductsChart(el, topProducts) {
  const canvas = el.querySelector('#chart-top');
  if (!canvas) return;
  const C = chartColors();
  const labels = topProducts.map(p => { const n = p.name || ''; return n.length > 22 ? n.slice(0, 20) + '…' : n; });
  const data = topProducts.map(p => p.qty || 0);
  upsertChart(canvas, {
    type: 'bar',
    data: {
      labels: labels.length ? labels : ['Sin ventas'],
      datasets: [{ label: 'Unidades', data: data.length ? data : [0], backgroundColor: '#d82f1e', borderRadius: 6 }],
    },
    options: {
      indexAxis: 'y',
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { color: C.grid }, ticks: { color: C.text, font: { size: 10 }, precision: 0 } },
        y: { grid: { display: false }, ticks: { color: C.text, font: { size: 10 } } },
      },
    },
  });
}

function renderCategoryChart(el, byCategory) {
  const canvas = el.querySelector('#chart-cat');
  if (!canvas) return;
  const C = chartColors();
  const labels = byCategory.map(c => c.name);
  const data = byCategory.map(c => Number((c.total || 0).toFixed(2)));
  const palette = ['#d82f1e', '#f97316', '#eab308', '#16a34a', '#0ea5e9', '#8b5cf6', '#ec4899', '#64748b', '#14b8a6', '#a855f7'];
  upsertChart(canvas, {
    type: 'pie',
    data: {
      labels: labels.length ? labels : ['Sin ventas'],
      datasets: [{ data: data.length ? data : [1], backgroundColor: labels.length ? palette.slice(0, labels.length) : ['#e3ceba'], borderWidth: 2, borderColor: C.sliceBorder }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: labels.length > 0, position: 'right', labels: { color: C.text, font: { size: 11 }, padding: 8, boxWidth: 12 } },
        tooltip: { enabled: labels.length > 0, callbacks: { label: (ctx) => `${ctx.label}: $ ${Number(ctx.parsed).toLocaleString('es-AR', { minimumFractionDigits: 2 })}` } },
      },
    },
  });
}

function renderActivity(el, recent) {
  const brMap = Object.fromEntries(state.branches.map(b => [b.id, b.name]));
  const top = (recent || []).map(s => ({
    t: s.datetime, icon: 'shopping_cart', color: '#16a34a',
    title: `Venta #${s.number}`, sub: brMap[s.branchId] || '', amount: s.total,
  }));
  const container = el.querySelector('#activity-list');
  if (!container) return;
  if (!top.length) {
    container.innerHTML = '<div class="text-center text-[#7d6c5c] text-sm py-6">Sin actividad aún</div>';
    return;
  }
  container.innerHTML = `
    <div class="space-y-2">
      ${top.map(f => `
        <div class="flex items-center gap-3 p-2 rounded-lg hover:bg-[#fff8f4]">
          <div class="w-9 h-9 rounded-full flex items-center justify-center shrink-0" style="background:${f.color}15">
            <span class="material-symbols-outlined text-base" style="color:${f.color}">${f.icon}</span>
          </div>
          <div class="flex-1 min-w-0">
            <div class="font-bold text-sm text-[#241a0d] break-words leading-tight">${f.title}</div>
            <div class="text-xs text-[#7d6c5c] break-words leading-tight">${f.sub}</div>
          </div>
          <div class="text-right shrink-0">
            <div class="font-black text-sm" style="color:${f.amount >= 0 ? '#16a34a' : '#dc2626'}">${f.amount >= 0 ? '+' : ''}${money0(f.amount)}</div>
            <div class="text-[10px] text-[#7d6c5c]">${fmtDateTime(f.t)}</div>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}
