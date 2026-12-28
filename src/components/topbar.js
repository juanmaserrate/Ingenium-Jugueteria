// Topbar: título del módulo activo, selector sucursal, bell, avatar.

import * as Auth from '../core/auth.js';
import * as Notif from '../core/notifications.js';
import * as Cash from '../repos/cash.js';
import * as Products from '../repos/products.js';
import * as Settings from '../repos/settings.js';
import { syncCatalog } from '../repos/catalog.js';
import { navigate } from '../core/router.js';
import { api } from '../core/api.js';
import { on, EV, emit } from '../core/events.js';

// Escapa texto para innerHTML. Las notificaciones pueden traer datos de TN
// (nombres de producto/cliente), así que las tratamos como no confiables.
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Aviso "hay datos nuevos": comparamos una huella liviana del servidor
// (GET /api/sync-state) contra la última vista. Si cambió → puntito en ↻.
// No recarga nada solo: el operador actualiza cuando quiere.
let _lastSeenFp = null;
let _hasUpdates = false;
let _pollStarted = false;
let _notifPollStarted = false;

// Avisos que "saltan": cada 30 s se miran las notificaciones sin leer de esta sucursal y
// las nuevas aparecen como aviso con sonido y botón "Ver". Las ya avisadas se recuerdan
// por navegador para no repetirlas.
const SEEN_KEY = 'ntf_popped';
function seenSet() { try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); } }
function saveSeen(set) { try { localStorage.setItem(SEEN_KEY, JSON.stringify([...set].slice(-300))); } catch { /* sin storage */ } }
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [[880, 0], [1175, 0.18]].forEach(([f, t]) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = f; o.type = 'sine'; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.16);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.18);
    });
  } catch { /* sin audio */ }
}
async function popNewNotifications(firstRun = false) {
  let list = [];
  try { list = await Notif.listAll({ onlyUnread: true, includeLocal: false }); } catch { return; }
  const seen = seenSet();
  const fresh = list.filter(n => !seen.has(n.id));
  // Primera vez en este navegador: solo se avisan las de las últimas 12 h (no todo el historial).
  const cutoff = Date.now() - 12 * 3600_000;
  const toPop = firstRun && !localStorage.getItem(SEEN_KEY) ? fresh.filter(n => new Date(n.datetime).getTime() > cutoff) : fresh;
  for (const n of fresh) seen.add(n.id);
  saveSeen(seen);
  if (!toPop.length) return;
  beep();
  for (const n of toPop.slice(0, 4).reverse()) {
    const kind = n.type === 'error' ? 'error' : n.type === 'success' ? 'success' : 'warn';
    Notif.toast(`${n.title}${n.body ? ' — ' + n.body : ''}`, kind, n.link ? { noLog: true, action: { label: 'Ver', timeoutMs: 6000, onClick: async () => { await Notif.markRead(n.id); navigate(n.link); } } } : { noLog: true });
  }
  if (toPop.length > 4) Notif.toast(`Y ${toPop.length - 4} aviso(s) más en la campana`, 'info', { noLog: true });
  emit(EV.NOTIFICATION_NEW, null); // refresca el número de la campana
}
async function fetchFp() {
  try { return (await api('/api/sync-state'))?.fp ?? null; } catch { return null; }
}

const PAGE_LABELS = {
  '/dashboard': 'Panel',
  '/pos': 'POS',
  '/ventas': 'Ventas',
  '/returns': 'Devoluciones',
  '/cash': 'Caja',
  '/inventory': 'Inventario',
  '/transferencias': 'Transferencias',
  '/crm': 'Clientes',
  '/balance': 'Saldo',
  '/profits': 'Ganancias',
  '/contribution': 'Contribución marginal',
  '/checks': 'Cheques',
  '/employees': 'Empleados',
  '/tasks': 'Tareas',
  '/notificaciones': 'Notificaciones',
  '/calendar': 'Calendario',
  '/reports': 'Reportes',
  '/history': 'Historial',
  '/settings': 'Configuración',
  '/asistente': 'Asistente IA',
};

const ROLE_LABELS = {
  admin: 'ADMIN',
  encargado: 'ENCARGADO',
  cashier: 'CAJERO',
  manager: 'ENCARGADO',
  seller: 'VENDEDOR',
};

export async function mountTopbar(el) {
  const session = Auth.currentSession();
  const branches = await Auth.listBranches();
  const activeId = Auth.activeBranchId();

  let renderSeq = 0;
  const render = async () => {
    const mySeq = ++renderSeq;
    const hash = location.hash.slice(1) || '/dashboard';
    const base = '/' + (hash.split('/')[1] || 'dashboard');
    const pageLabel = PAGE_LABELS[base] || 'Ingenium';
    // Las dos consultas a la vez (antes iban una atrás de la otra en cada cambio de pantalla).
    const [unreadList, cashOpen] = await Promise.all([
      Notif.listAll({ onlyUnread: true }).catch(() => []),
      Cash.isDayOpen(Auth.activeBranchId()).catch(() => false),
    ]);
    if (mySeq !== renderSeq) return; // hubo otro render más nuevo mientras se consultaba
    const unread = unreadList.length;
    const currentBranch = branches.find(b => b.id === Auth.activeBranchId());
    // El alternador de sucursal es solo para el admin. Los demás operan en su
    // sucursal fija (la ven junto a su nombre, abajo a la derecha).
    const isAdmin = session?.role === 'admin';

    el.innerHTML = `
      <div class="flex items-center gap-10">
        <span class="text-xl font-black uppercase tracking-[0.05em] text-[#d82f1e]">Ingenium</span>
        <span class="text-[#7d6c5c] font-semibold text-sm">/ ${pageLabel}</span>
      </div>
      <div class="flex items-center gap-5">
        ${isAdmin ? `
        <div class="flex gap-2 items-center">
          ${branches.map(b => `
            <button data-branch="${b.id}" class="tb-branch px-4 py-1.5 rounded-full text-xs font-bold transition-all ${b.id === activeId ? 'bg-[#d82f1e] text-white shadow' : 'text-[#7d6c5c] hover:bg-[#fff1e6]'}">${b.name}</button>
          `).join('')}
        </div>` : ''}
        <div class="flex items-center gap-2 px-4 py-1.5 bg-[#fff1e6] rounded-full border border-[#e3ceba]">
          <span class="material-symbols-outlined text-[#d82f1e] text-lg">admin_panel_settings</span>
          <span class="text-xs font-bold text-[#b41005]">${ROLE_LABELS[session?.role] || (session?.role || '').toUpperCase()}</span>
        </div>
        <a href="#/cash" title="${cashOpen ? 'Caja abierta' : 'Caja cerrada — abrir en Caja'}" class="flex items-center gap-2 px-3 py-1.5 rounded-full border text-xs font-bold transition-all ${cashOpen ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700 hover:bg-red-100'}">
          <span class="material-symbols-outlined text-base">${cashOpen ? 'lock_open' : 'lock'}</span>
          ${cashOpen ? 'Caja abierta' : 'Caja cerrada'}
        </a>
        <div class="flex items-center gap-2">
          <button id="tb-refresh" title="${_hasUpdates ? 'Hay datos nuevos en el servidor — tocá para actualizar' : 'Actualizar: traer los últimos cambios del servidor'}" class="relative p-2.5 ${_hasUpdates ? 'text-[#d82f1e]' : 'text-[#7d6c5c]'} hover:bg-[#fff1e6] rounded-full transition-all">
            <span class="material-symbols-outlined">refresh</span>
            ${_hasUpdates ? `<span class="absolute top-1 right-1 bg-[#d82f1e] w-2.5 h-2.5 rounded-full ring-2 ring-white"></span>` : ''}
          </button>
          <button id="tb-theme" title="Modo oscuro / claro" class="p-2.5 text-[#7d6c5c] hover:bg-[#fff1e6] rounded-full transition-all">
            <span class="material-symbols-outlined">${document.documentElement.classList.contains('dark') ? 'light_mode' : 'dark_mode'}</span>
          </button>
          <button id="tb-bell" class="relative p-2.5 text-[#7d6c5c] hover:bg-[#fff1e6] rounded-full transition-all">
            <span class="material-symbols-outlined">notifications</span>
            ${unread > 0 ? `<span class="absolute top-1 right-1 bg-[#d82f1e] text-white text-[10px] font-black w-4 h-4 rounded-full flex items-center justify-center">${unread > 9 ? '9+' : unread}</span>` : ''}
          </button>
          <button class="p-2.5 text-[#7d6c5c] hover:bg-[#fff1e6] rounded-full transition-all" onclick="location.hash='/settings'">
            <span class="material-symbols-outlined">settings</span>
          </button>
          <div class="flex items-center gap-3 pl-3 border-l border-[#e3ceba]">
            <div class="text-right">
              <div class="text-xs font-bold text-[#241a0d] leading-tight">${session?.user_name || ''}</div>
              <div class="text-[10px] text-[#7d6c5c]">${currentBranch?.name || ''}</div>
            </div>
            <div class="w-10 h-10 rounded-full border-2 border-[#d82f1e]/20 p-0.5 bg-[#fff1e6] flex items-center justify-center">
              <span class="material-symbols-outlined text-[#d82f1e]">person</span>
            </div>
          </div>
        </div>
      </div>
    `;

    el.querySelectorAll('.tb-branch').forEach(btn => {
      btn.addEventListener('click', async () => {
        const bid = btn.dataset.branch;
        if (bid === Auth.activeBranchId()) return;
        // Si hay borradores con items en la sucursal actual, pedir confirmación
        const currentBr = Auth.activeBranchId();
        const { getAll } = await import('../core/db.js');
        const drafts = (await getAll('draft_sales')).filter(d =>
          (!d.branch_id || d.branch_id === currentBr) && Array.isArray(d.items) && d.items.length > 0
        );
        if (drafts.length) {
          const { confirmModal } = await import('./modal.js');
          const ok = await confirmModal({
            title: 'Hay una venta en curso',
            message: `Tenés ${drafts.length} borrador${drafts.length > 1 ? 'es' : ''} con items en la sucursal actual. Si cambiás, no vas a verlos hasta volver. ¿Cambiar igual?`,
            danger: true, confirmLabel: 'Cambiar sucursal',
          });
          if (!ok) return;
        }
        try {
          await Auth.setActiveBranch(bid);
          emit(EV.BRANCH_CHANGED, bid);
          render();
        } catch (err) {
          const { toast } = await import('../core/notifications.js');
          toast(err.message || 'No se pudo cambiar la sucursal', 'error');
        }
      });
    });
    el.querySelector('#tb-refresh').addEventListener('click', async () => {
      const btn = el.querySelector('#tb-refresh');
      if (btn.dataset.busy) return;
      btn.dataset.busy = '1';
      const icon = btn.querySelector('.material-symbols-outlined');
      icon.classList.add('animate-spin');
      try {
        // 1) Vaciar cachés en memoria (productos, config) y resincronizar el
        //    catálogo (categorías/marcas/proveedores) desde el servidor.
        try { Settings.invalidate?.(); } catch {}
        try { Products.clearCache?.(); } catch {}
        try { await syncCatalog(); } catch {}
        // 2) Re-montar el módulo actual limpio → vuelve a leer del servidor.
        const cur = location.hash.slice(1) || '/dashboard';
        await navigate(cur);
        // 3) Marcar como "visto" el estado actual → apaga el puntito de aviso.
        _lastSeenFp = await fetchFp();
        _hasUpdates = false;
        Notif.toast('Datos actualizados', 'success');
      } catch (e) {
        Notif.toast('No se pudo actualizar: ' + (e?.message || ''), 'error');
      } finally {
        // Re-renderiza el topbar (refresca caja/campana). Reemplaza este nodo,
        // así que no hace falta limpiar el spinner manualmente.
        render();
      }
    });
    el.querySelector('#tb-bell').addEventListener('click', () => openBellPanel());
    el.querySelector('#tb-theme').addEventListener('click', () => {
      const html = document.documentElement;
      const dark = html.classList.toggle('dark');
      html.classList.toggle('light', !dark);
      try { localStorage.setItem('ingenium_theme', dark ? 'dark' : 'light'); } catch {}
      window.dispatchEvent(new Event('ingenium:theme')); // avisar a los gráficos u otros que repintan por tema
      render();
    });
  };

  window.addEventListener('hashchange', render);
  on(EV.NOTIFICATION_NEW, render);
  on(EV.BRANCH_CHANGED, render);
  on(EV.CASH_MOVED, render);
  await render();

  if (!_notifPollStarted) {
    _notifPollStarted = true;
    setTimeout(() => popNewNotifications(true), 2500);
    setInterval(() => { if (!document.hidden) popNewNotifications(); }, 30_000);
    on(EV.BRANCH_CHANGED, () => popNewNotifications());
  }

  // Aviso de datos nuevos: baseline + chequeo cada 60s (una sola vez por sesión).
  if (!_pollStarted) {
    _pollStarted = true;
    _lastSeenFp = await fetchFp(); // punto de partida: sin aviso al entrar
    const check = async () => {
      const fp = await fetchFp();
      if (fp && _lastSeenFp && fp !== _lastSeenFp && !_hasUpdates) {
        _hasUpdates = true;
        render();
      }
    };
    setInterval(check, 60_000);
    // También al volver a la pestaña (si estuvo minimizada un rato).
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  }
}

function openBellPanel() {
  const existing = document.getElementById('bell-panel');
  if (existing) { existing.remove(); return; }

  const panel = document.createElement('div');
  panel.id = 'bell-panel';
  panel.className = 'fixed top-20 right-8 w-96 max-h-[70vh] bg-white rounded-3xl shadow-2xl border border-[#fff1e6] overflow-hidden z-[9500]';
  panel.innerHTML = `
    <div class="flex justify-between items-center p-5 border-b border-[#fff1e6]">
      <span class="font-black text-[#241a0d]">Notificaciones</span>
      <button id="bp-markall" class="text-xs text-[#d82f1e] font-bold hover:underline">Marcar todas leídas</button>
    </div>
    <div id="bp-list" class="overflow-y-auto max-h-[calc(70vh-8rem)] p-2">
      <div class="p-4 text-center text-[#7d6c5c] text-sm">Cargando...</div>
    </div>
    <div class="flex justify-between items-center px-5 py-3 border-t border-[#fff1e6]">
      <button id="bp-clear" class="text-xs text-[#7d6c5c] font-bold hover:text-[#d82f1e] flex items-center gap-1"><span class="material-symbols-outlined text-sm">delete_sweep</span> Limpiar leídas</button>
      <a href="#/notificaciones" id="bp-all" class="text-xs text-[#d82f1e] font-bold hover:underline flex items-center gap-1">Ver todas <span class="material-symbols-outlined text-sm">arrow_forward</span></a>
    </div>
  `;
  document.body.appendChild(panel);

  Notif.listAll().then(list => {
    const body = panel.querySelector('#bp-list');
    if (list.length === 0) {
      body.innerHTML = `<div class="p-8 text-center text-[#7d6c5c]"><span class="material-symbols-outlined text-4xl opacity-40">inbox</span><p class="text-sm mt-2">Sin notificaciones</p></div>`;
      return;
    }
    body.innerHTML = list.slice(0, 30).map(n => `
      <div ${n.link ? `data-ntf-link="${esc(n.link)}" data-ntf-id="${esc(n.id)}"` : ''} class="p-3 rounded-xl hover:bg-[#fff1e6] flex gap-3 ${n.link ? 'cursor-pointer' : ''} ${n.read_at ? 'opacity-60' : ''}">
        <span class="material-symbols-outlined ${n.type === 'error' ? 'text-red-600' : n.type === 'warn' ? 'text-amber-500' : n.type === 'success' ? 'text-green-600' : 'text-[#d82f1e]'}">${n.local ? ({ success: 'check_circle', error: 'error', warn: 'warning' }[n.type] || 'info') : n.read_at ? 'notifications' : 'notifications_active'}</span>
        <div class="flex-1">
          <div class="font-bold text-sm">${esc(n.title)}</div>
          ${n.body ? `<div class="text-xs text-[#7d6c5c] mt-0.5">${esc(n.body)}</div>` : ''}
          <div class="text-[10px] text-[#c9b6a4] mt-1">${new Date(n.datetime).toLocaleString('es-AR')}</div>
        </div>
      </div>
    `).join('');
    body.querySelectorAll('[data-ntf-link]').forEach(row => row.addEventListener('click', async () => {
      panel.remove();
      await Notif.markRead(row.dataset.ntfId);
      navigate(row.dataset.ntfLink);
    }));
  });

  panel.querySelector('#bp-markall').addEventListener('click', async () => {
    await Notif.markAllRead();
    panel.remove();
  });
  panel.querySelector('#bp-clear').addEventListener('click', async () => {
    const n = await Notif.clear({ onlyRead: true });
    panel.remove();
    Notif.toast(n ? `Se limpiaron ${n} notificaciones leídas` : 'No había notificaciones leídas', 'success', { noLog: true });
  });
  panel.querySelector('#bp-all').addEventListener('click', () => panel.remove());

  const close = (e) => {
    if (!panel.contains(e.target)) { panel.remove(); document.removeEventListener('click', close, true); }
  };
  setTimeout(() => document.addEventListener('click', close, true), 0);
}
