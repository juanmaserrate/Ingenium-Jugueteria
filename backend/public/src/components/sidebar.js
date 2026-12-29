// Sidebar navegación. Se ancla al hash actual y se resalta solo.
// admin:true → módulo solo para el admin (oculto al encargado).

import { isAdmin } from '../core/auth.js';
import { api } from '../core/api.js';
import { toast } from '../core/notifications.js';

// Conteo de ventas web pendientes de asignación (badge en el ítem "Ventas Web").
let webPendingCount = 0;
// Ídem para las ventas de Mercado Libre (badge en "Ventas Mercado Libre").
let mlPendingCount = 0;
// Preguntas de Mercado Libre sin responder (badge en "Preguntas Mercado Libre").
let mlQuestionsCount = 0;
// Ventas online canceladas (ML y Tienda Nube) esperando que el administrador decida si vuelven al stock.
let mlCancelCount = 0;

function badgeFor(item, active) {
  const count = item.path === '/ventas-web' ? webPendingCount : item.path === '/ventas-ml' ? mlPendingCount : item.path === '/preguntas-ml' ? mlQuestionsCount : item.path === '/cancelaciones' ? mlCancelCount : 0;
  if (count <= 0) return '';
  const n = count > 99 ? '99+' : count;
  const cls = active
    ? 'bg-white text-[#d82f1e]'
    : 'bg-[#d82f1e] text-white';
  return `<span class="sb-badge ml-auto ${cls} text-[10px] font-black min-w-[18px] h-[18px] px-1 rounded-full inline-flex items-center justify-center">${n}</span>`;
}

const NAV = [
  { section: 'Operación' },
  { path: '/dashboard',    label: 'Panel',            icon: 'dashboard', admin: true },
  { path: '/pos',          label: 'POS',              icon: 'point_of_sale' },
  { path: '/ventas',       label: 'Ventas',           icon: 'receipt_long' },
  { path: '/returns',      label: 'Devoluciones',     icon: 'assignment_return' },
  { path: '/cancelaciones', label: 'Cancelaciones',   icon: 'remove_shopping_cart', admin: true },
  { path: '/cash',         label: 'Caja',             icon: 'account_balance_wallet' },
  { path: '/asistente',    label: 'Asistente IA',     icon: 'smart_toy' },

  { section: 'Catálogo' },
  { path: '/inventory',    label: 'Inventario',       icon: 'inventory_2' },
  { path: '/transferencias', label: 'Transferencias', icon: 'swap_horiz' },
  { path: '/purchases',    label: 'Compras',          icon: 'shopping_cart' },

  { section: 'Tienda Nube' },
  { path: '/ventas-web',          label: 'Ventas Web',        icon: 'shopping_bag' },
  { path: '/productos-pendientes',label: 'Productos TN',      icon: 'new_releases', admin: true },
  { path: '/integraciones',       label: 'Integraciones',     icon: 'link', admin: true },
  { path: '/conflictos',          label: 'Conflictos de sync',icon: 'sync_problem', admin: true },

  { section: 'Mercado Libre' },
  { path: '/ventas-ml',           label: 'Ventas Mercado Libre', icon: 'local_mall' },
  { path: '/preguntas-ml',        label: 'Preguntas Mercado Libre', icon: 'forum' },
  { path: '/mercadolibre',        label: 'Mercado Libre',     icon: 'storefront', admin: true },

  { section: 'Comercial' },
  { path: '/crm',          label: 'Clientes',         icon: 'group' },
  { path: '/senas',        label: 'Señas',            icon: 'savings' },
  { path: '/balance',      label: 'Saldo',            icon: 'trending_up', admin: true },
  { path: '/profits',      label: 'Ganancias',        icon: 'paid', admin: true },
  { path: '/contribution', label: 'Contribución',     icon: 'pie_chart', admin: true },
  { path: '/checks',       label: 'Cheques',          icon: 'receipt_long', admin: true },

  { section: 'Gente' },
  { path: '/employees',    label: 'Empleados',        icon: 'badge', admin: true },
  { path: '/tasks',        label: 'Tareas',           icon: 'task_alt', admin: true },

  { section: 'Adicional' },
  { path: '/notificaciones', label: 'Notificaciones',  icon: 'notifications' },
  { path: '/calendar',     label: 'Calendario',       icon: 'calendar_month', admin: true },
  { path: '/reports',      label: 'Reportes',         icon: 'summarize', admin: true },
  { path: '/history',      label: 'Historial',        icon: 'history', admin: true },
  { path: '/settings',     label: 'Configuración',    icon: 'settings', admin: true },
];

// Items visibles según rol, sacando los headers de secciones que quedaron vacías.
function visibleNav() {
  const admin = isAdmin();
  const kept = NAV.filter(item => item.section || !(item.admin && !admin));
  return kept.filter((item, i) => {
    if (!item.section) return true;
    const next = kept[i + 1];
    return next && !next.section; // header solo si lo sigue al menos un módulo
  });
}

function renderNav(currentPath) {
  return visibleNav().map(item => {
    if (item.section) {
      return `<div class="sb-section px-6 pt-3 pb-1 text-[0.625rem] font-black text-[#7d6c5c] dark:text-[#c9b6a4] uppercase tracking-[0.18em]">${item.section}</div>`;
    }
    const active = currentPath === item.path || currentPath.startsWith(item.path + '/');
    if (active) {
      return `<a href="#${item.path}" title="${item.label}" class="sb-item relative bg-[#d82f1e] text-white rounded-full mx-3 px-4 py-2 shadow-md flex items-center gap-3 transition-transform active:scale-95">
        <span class="material-symbols-outlined text-[20px]">${item.icon}</span>
        <span class="sb-label font-bold text-[0.85rem]">${item.label}</span>
        ${badgeFor(item, true)}
      </a>`;
    }
    return `<a href="#${item.path}" title="${item.label}" class="sb-item relative text-[#241a0d] dark:text-[#fff1e6] opacity-85 hover:opacity-100 px-6 py-2 flex items-center gap-3 hover:bg-[#f5dfca] dark:hover:bg-[#2a2018] transition-all duration-200">
      <span class="material-symbols-outlined text-[20px]">${item.icon}</span>
      <span class="sb-label font-semibold text-[0.85rem]">${item.label}</span>
      ${badgeFor(item, false)}
    </a>`;
  }).join('');
}

// Barra contraída (solo íconos). Se recuerda en este navegador. La clase va en <html> para que
// el CSS (assets/css/custom.css) achique la barra y corra el contenido; app.html la aplica
// antes de dibujar para que no "salte" al cargar.
const SB_KEY = 'sb_collapsed';
function collapsed() { return document.documentElement.classList.contains('sb-collapsed'); }
function setCollapsed(on) {
  document.documentElement.classList.toggle('sb-collapsed', on);
  try { localStorage.setItem(SB_KEY, on ? '1' : '0'); } catch { /* sin storage: no se recuerda */ }
}

// Oso de la marca junto al logo. Es UN solo nodo que se conserva cuando el menú se redibuja
// (cambio de pantalla, contadores): así la imagen no se vuelve a cargar. Al reinsertarlo el
// navegador arranca las animaciones de cero; syncBear las ata al reloj de la página (inicio
// en 0), así la posición depende solo de la hora y sigue exactamente por donde iba.
let bearEl = null;
function bearNode() {
  if (!bearEl) {
    bearEl = document.createElement('span');
    bearEl.className = 'ing-bear';
    bearEl.setAttribute('aria-hidden', 'true');
    bearEl.innerHTML = '<span class="ing-bear__float"><span class="ing-bear__tilt"><span class="ing-bear__spin"><img src="./assets/img/oso-128.png" alt="" width="46" height="46" draggable="false" decoding="sync" /></span></span></span>';
  }
  return bearEl;
}
function syncBear() {
  try {
    for (const a of bearEl.getAnimations({ subtree: true })) {
      if (a.animationName !== 'ingBearSpin') a.startTime = 0;
    }
  } catch { /* navegador sin esa función: se mueve igual, solo que arranca de cero */ }
}

export function mountSidebar(el, { onLogout }) {
  const render = () => {
    const path = location.hash.slice(1) || '/dashboard';
    el.innerHTML = `
      <div class="sb-head px-6 mb-3">
        <div class="flex items-center gap-1">
          <span data-bear-slot></span>
          <span class="sb-brand text-2xl font-black tracking-tighter text-[#d82f1e]">Ingenium</span>
          <button id="sb-toggle" type="button" class="ml-auto p-1.5 rounded-full text-[#7d6c5c] dark:text-[#c9b6a4] hover:bg-[#f5dfca] dark:hover:bg-[#2a2018] transition-all" title="${collapsed() ? 'Expandir menú' : 'Contraer menú'}" aria-label="${collapsed() ? 'Expandir menú' : 'Contraer menú'}">
            <span class="material-symbols-outlined text-[20px]">${collapsed() ? 'left_panel_open' : 'left_panel_close'}</span>
          </button>
        </div>
        <p class="sb-label text-[0.625rem] font-bold text-[#7d6c5c] dark:text-[#c9b6a4] uppercase tracking-[0.18em]">Sistema de Ventas</p>
      </div>
      <nav class="flex-1 overflow-y-auto">
        ${renderNav(path)}
      </nav>
      <div class="mt-2 px-3 pb-3 pt-2 border-t border-[#fff1e6] dark:border-[#2a2018] space-y-1">
        <button id="btn-new-sale" title="Nueva venta" class="w-full bg-[#d82f1e] text-white font-bold py-2.5 rounded-2xl shadow-md flex items-center justify-center gap-2 hover:brightness-110 active:scale-95 transition-all text-sm">
          <span class="material-symbols-outlined text-sm">add_circle</span>
          <span class="sb-label">Nueva venta</span>
        </button>
        <a href="#" id="btn-logout" title="Cerrar sesión" class="sb-item text-[#7d6c5c] dark:text-[#c9b6a4] px-4 py-1.5 flex items-center gap-3 hover:bg-[#f5dfca] dark:hover:bg-[#2a2018] rounded-full transition-all text-sm">
          <span class="material-symbols-outlined text-[20px]">logout</span>
          <span class="sb-label">Cerrar sesión</span>
        </a>
      </div>
    `;
    el.querySelector('[data-bear-slot]').replaceWith(bearNode());
    syncBear();
    el.querySelector('#btn-logout').addEventListener('click', (e) => {
      e.preventDefault();
      onLogout && onLogout();
    });
    el.querySelector('#btn-new-sale').addEventListener('click', () => {
      location.hash = '/pos';
    });
    el.querySelector('#sb-toggle').addEventListener('click', () => {
      setCollapsed(!collapsed());
      render();
    });
  };

  render();
  window.addEventListener('hashchange', render);

  // Poll del conteo de ventas web pendientes → actualiza el badge y avisa (toast) cuando
  // entra una nueva mientras el sistema está abierto. El respaldo del backend (reconcile)
  // se dispara desde este mismo endpoint, así se captan las órdenes de webhooks perdidos.
  let prev = null;
  const pollWeb = async () => {
    try {
      const { count } = await api('/api/tn-orders/pending-count');
      if (typeof count !== 'number') return;
      if (prev !== null && count > prev) {
        toast(`Nueva venta web — asigná sucursal (${count} pendiente${count > 1 ? 's' : ''})`, 'info');
      }
      prev = count;
      if (count !== webPendingCount) { webPendingCount = count; render(); }
    } catch { /* sin conexión / sin TN: no molestar */ }
  };
  pollWeb();
  setInterval(pollWeb, 60_000);

  // Mismo poll para las ventas de Mercado Libre.
  let prevMl = null;
  const pollMl = async () => {
    try {
      const { count } = await api('/api/ml-orders/pending-count');
      if (typeof count !== 'number') return;
      if (prevMl !== null && count > prevMl) {
        toast(`Nueva venta de Mercado Libre — asigná sucursal (${count} pendiente${count > 1 ? 's' : ''})`, 'info');
      }
      prevMl = count;
      if (count !== mlPendingCount) { mlPendingCount = count; render(); }
    } catch { /* sin conexión / sin ML: no molestar */ }
  };
  pollMl();
  setInterval(pollMl, 60_000);

  // Preguntas de compradores de Mercado Libre sin responder.
  let prevQ = null;
  const pollQuestions = async () => {
    try {
      const { count } = await api('/api/ml-questions/count');
      if (typeof count !== 'number') return;
      if (prevQ !== null && count > prevQ) {
        toast(`Nueva pregunta en Mercado Libre (${count} sin responder)`, 'info');
      }
      prevQ = count;
      if (count !== mlQuestionsCount) { mlQuestionsCount = count; render(); }
    } catch { /* sin conexión / sin ML: no molestar */ }
  };
  pollQuestions();
  setInterval(pollQuestions, 60_000);

  // Cancelaciones de ventas online a decidir (solo el administrador las ve y las resuelve).
  if (isAdmin()) {
    let prevC = null;
    const pollCancels = async () => {
      try {
        const { count } = await api('/api/ml-cancels/count');
        if (typeof count !== 'number') return;
        if (prevC !== null && count > prevC) {
          toast(`Se canceló una venta online: cuando el producto vuelva, marcalo en Cancelaciones (${count} esperando)`, 'warn');
        }
        prevC = count;
        if (count !== mlCancelCount) { mlCancelCount = count; render(); }
      } catch { /* sin conexión / sin ML: no molestar */ }
    };
    pollCancels();
    setInterval(pollCancels, 60_000);
    // Al resolver una en la pantalla, el número del menú se actualiza enseguida.
    window.addEventListener('ml-cancels-changed', pollCancels);
  }
}
