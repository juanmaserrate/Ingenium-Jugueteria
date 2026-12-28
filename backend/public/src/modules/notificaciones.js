// Notificaciones — todo lo que pasó por la campana: avisos del sistema (servidor, compartidos
// por sucursal) y avisos de pantalla de esta PC. Filtrar, marcar leídas, borrar y limpiar.

import * as Notif from '../core/notifications.js';
import { confirmModal } from '../components/modal.js';
import { emptyState } from '../components/empty-state.js';
import { navigate } from '../core/router.js';
import { on, EV } from '../core/events.js';

const FILTERS = [
  { id: 'all', label: 'Todas' },
  { id: 'unread', label: 'Sin leer' },
  { id: 'problems', label: 'Errores y advertencias' },
  { id: 'system', label: 'Del sistema' },
  { id: 'local', label: 'Avisos de esta PC' },
];
const TYPE = {
  error: { icon: 'error', color: 'text-red-600', bg: 'bg-red-50' },
  warn: { icon: 'warning', color: 'text-amber-600', bg: 'bg-amber-50' },
  success: { icon: 'check_circle', color: 'text-green-600', bg: 'bg-green-50' },
  info: { icon: 'info', color: 'text-[#d82f1e]', bg: 'bg-[#fff1e6]' },
};

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function dayLabel(d) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  const diff = Math.round((today - x) / 86400000);
  if (diff === 0) return 'Hoy';
  if (diff === 1) return 'Ayer';
  return x.toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long' });
}

export async function mount(el) {
  const st = { filter: 'all', q: '', list: [] };

  const load = async () => { st.list = await Notif.listAll(); draw(); };

  const visible = () => {
    const q = st.q.trim().toLowerCase();
    return st.list.filter(n => {
      if (st.filter === 'unread' && n.read_at) return false;
      if (st.filter === 'problems' && !['error', 'warn'].includes(n.type)) return false;
      if (st.filter === 'system' && n.local) return false;
      if (st.filter === 'local' && !n.local) return false;
      if (q && !`${n.title} ${n.body || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  };

  const row = (n) => {
    const t = TYPE[n.type] || TYPE.info;
    return `
      <div class="group flex items-start gap-3 p-3 rounded-2xl hover:bg-[#fff8f4] ${n.read_at ? '' : 'bg-[#fff8f4]'}" data-id="${esc(n.id)}">
        <span class="w-10 h-10 shrink-0 rounded-full ${t.bg} flex items-center justify-center"><span class="material-symbols-outlined ${t.color}">${t.icon}</span></span>
        <div class="flex-1 min-w-0 ${n.link ? 'cursor-pointer' : ''}" ${n.link ? `data-link="${esc(n.link)}"` : ''}>
          <div class="flex items-center gap-2">
            ${n.read_at ? '' : '<span class="w-2 h-2 rounded-full bg-[#d82f1e] shrink-0" title="Sin leer"></span>'}
            <span class="font-bold text-[#241a0d] break-words">${esc(n.title)}</span>
          </div>
          ${n.body ? `<div class="text-sm text-[#7d6c5c] mt-0.5 break-words">${esc(n.body)}</div>` : ''}
          <div class="text-xs text-[#c9b6a4] mt-1">${new Date(n.datetime).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })} · ${n.local ? 'Aviso de esta PC' : 'Sistema'}${n.link ? ' · <span class="text-[#d82f1e] font-bold">Ver</span>' : ''}</div>
        </div>
        <button data-del="${esc(n.id)}" title="Borrar" class="w-9 h-9 shrink-0 rounded-full text-[#7d6c5c] hover:bg-red-50 hover:text-red-600 flex items-center justify-center opacity-60 group-hover:opacity-100">
          <span class="material-symbols-outlined text-xl">delete</span>
        </button>
      </div>`;
  };

  const draw = () => {
    const list = visible();
    const unread = st.list.filter(n => !n.read_at).length;
    let lastDay = '';
    const rows = list.map(n => {
      const d = dayLabel(n.datetime);
      const head = d !== lastDay ? `<div class="text-xs font-black uppercase text-[#7d6c5c] mt-4 mb-1 px-3 first:mt-0">${esc(d)}</div>` : '';
      lastDay = d;
      return head + row(n);
    }).join('');
    el.innerHTML = `
      <div class="mb-6 flex flex-wrap gap-3 justify-between items-center">
        <div>
          <h1 class="text-3xl font-black text-[#241a0d]">Notificaciones</h1>
          <p class="text-sm text-[#7d6c5c] mt-1">${st.list.length} en total · ${unread} sin leer</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button id="nt-markall" class="ing-btn-secondary text-sm flex items-center gap-1" ${unread ? '' : 'disabled'}><span class="material-symbols-outlined text-base">done_all</span> Marcar todas leídas</button>
          <button id="nt-clear-read" class="ing-btn-secondary text-sm flex items-center gap-1"><span class="material-symbols-outlined text-base">delete_sweep</span> Limpiar leídas</button>
          <button id="nt-clear-all" class="ing-btn-primary text-sm flex items-center gap-1"><span class="material-symbols-outlined text-base">delete_forever</span> Limpiar todas</button>
        </div>
      </div>
      <div class="ing-card p-4">
        <div class="flex flex-wrap gap-2 items-center mb-3">
          ${FILTERS.map(f => `<button data-filter="${f.id}" class="px-4 py-1.5 rounded-full text-sm font-bold border-2 transition-all ${st.filter === f.id ? 'bg-[#d82f1e] border-[#d82f1e] text-white' : 'border-[#f5dfca] text-[#7d6c5c] hover:border-[#d82f1e]'}">${f.label}</button>`).join('')}
          <input id="nt-q" class="ing-input ml-auto w-64" placeholder="Buscar..." value="${esc(st.q)}" />
        </div>
        <div id="nt-list">${list.length ? rows : emptyState({ icon: 'notifications_off', title: 'No hay notificaciones', hint: st.filter === 'all' && !st.q ? 'Cuando el sistema avise algo, va a quedar acá.' : 'Probá con otro filtro.' })}</div>
      </div>`;
    wire();
  };

  const wire = () => {
    el.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => { st.filter = b.dataset.filter; draw(); }));
    const q = el.querySelector('#nt-q');
    q.addEventListener('input', () => {
      st.q = q.value;
      const pos = q.selectionStart;
      draw();
      const nq = el.querySelector('#nt-q'); nq.focus(); nq.setSelectionRange(pos, pos);
    });
    el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await Notif.remove(b.dataset.del);
      st.list = st.list.filter(n => n.id !== b.dataset.del);
      draw();
    }));
    el.querySelectorAll('[data-link]').forEach(d => d.addEventListener('click', async () => {
      const id = d.closest('[data-id]').dataset.id;
      await Notif.markRead(id);
      navigate(d.dataset.link);
    }));
    el.querySelector('#nt-markall').addEventListener('click', async () => { await Notif.markAllRead(); await load(); });
    el.querySelector('#nt-clear-read').addEventListener('click', async () => {
      const n = st.list.filter(x => x.read_at).length;
      if (!n) { Notif.toast('No hay notificaciones leídas para limpiar', 'info', { noLog: true }); return; }
      if (!await confirmModal({ title: 'Limpiar leídas', message: `Se borran ${n} notificaciones ya leídas. Las que están sin leer quedan.`, confirmLabel: 'Limpiar', danger: true })) return;
      await Notif.clear({ onlyRead: true }); await load();
    });
    el.querySelector('#nt-clear-all').addEventListener('click', async () => {
      if (!st.list.length) return;
      if (!await confirmModal({ title: 'Limpiar todas', message: `Se borran las ${st.list.length} notificaciones, también las sin leer. Las del sistema se borran para todas las PC de la sucursal.`, confirmLabel: 'Limpiar todas', danger: true })) return;
      await Notif.clear(); await load();
    });
  };

  el.innerHTML = '<div class="ing-stub"><span class="material-symbols-outlined">hourglass_top</span><p>Cargando...</p></div>';
  await load();
  // Si llega una notificación nueva mientras se mira la pantalla, se actualiza sola.
  const off = on(EV.NOTIFICATION_NEW, () => { load(); });
  return () => { if (typeof off === 'function') off(); };
}
