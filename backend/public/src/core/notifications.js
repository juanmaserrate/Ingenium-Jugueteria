// Notificaciones in-app (campana).

import { newId } from './db.js';
import * as Kv from '../repos/kv.js';
import { emit, EV } from './events.js';
import { currentSession, activeBranchId } from './auth.js';

// Notificaciones persistentes: ahora en el servidor (compartidas entre PC).
export async function push({ title, body = '', type = 'info', link = null, branch_id = null }) {
  const s = currentSession();
  const notif = {
    id: newId('ntf'),
    datetime: new Date().toISOString(),
    user_id: s?.user_id || null,
    branch_id: branch_id ?? s?.branch_id ?? null,
    type,          // info | warn | success | error
    title,
    body,
    link,
    read_at: null,
  };
  try { await Kv.put('notifications', notif); } catch { /* no bloquear el flujo si falla */ }
  emit(EV.NOTIFICATION_NEW, notif);
  return notif;
}

// Avisos de pantalla (toasts) guardados en ESTA PC, para que también queden en la campana.
// Se guardan como ya leídos (el usuario los vio al aparecer) y no viajan al servidor:
// si no, cada aviso de una PC saltaría en todas las demás de la sucursal.
const LOCAL_KEY = 'ntf_local';
const LOCAL_MAX = 300;
function readLocal() { try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]'); } catch { return []; } }
function writeLocal(arr) { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(arr.slice(-LOCAL_MAX))); } catch { /* sin storage */ } }
function logLocal(message, kind) {
  const now = new Date().toISOString();
  const s = currentSession();
  const arr = readLocal();
  arr.push({ id: newId('ntl'), datetime: now, user_id: s?.user_id || null, branch_id: s?.branch_id ?? null,
    type: kind, title: String(message ?? ''), body: '', link: null, read_at: now, local: true });
  writeLocal(arr);
}

export async function listAll({ onlyUnread = false, includeLocal = true } = {}) {
  const all = (await Kv.list('notifications').catch(() => [])) || [];
  // Cada sucursal ve las suyas y las generales (sin sucursal).
  const br = activeBranchId();
  const local = includeLocal ? readLocal() : [];
  const mine = [...all, ...local].filter(n => !n.branch_id || !br || n.branch_id === br);
  const filt = onlyUnread ? mine.filter(n => !n.read_at) : mine;
  return filt.sort((a, b) => String(b.datetime).localeCompare(String(a.datetime)));
}

// Borra notificaciones por id (las del servidor y las de esta PC).
export async function remove(ids) {
  const set = new Set(Array.isArray(ids) ? ids : [ids]);
  const local = readLocal();
  const keep = local.filter(n => !set.has(n.id));
  if (keep.length !== local.length) writeLocal(keep);
  const localIds = new Set(local.map(n => n.id));
  const server = [...set].filter(id => !localIds.has(id));
  // De a 10 a la vez: limpiar cientos no tarda una eternidad ni satura el servidor.
  for (let i = 0; i < server.length; i += 10) {
    await Promise.all(server.slice(i, i + 10).map(id => Kv.del('notifications', id).catch(() => null)));
  }
  emit(EV.NOTIFICATION_NEW, null);
}

// Limpia la campana: todas las que ve esta sucursal, o solo las ya leídas.
export async function clear({ onlyRead = false } = {}) {
  const list = await listAll();
  const ids = list.filter(n => !onlyRead || n.read_at).map(n => n.id);
  if (ids.length) await remove(ids);
  return ids.length;
}

export async function markRead(id) {
  const all = (await Kv.list('notifications').catch(() => [])) || [];
  const n = all.find(x => x.id === id);
  if (!n) return; // las de esta PC ya nacen leídas
  n.read_at = new Date().toISOString();
  try { await Kv.put('notifications', n); } catch { /* noop */ }
  emit(EV.NOTIFICATION_NEW, n);
}

export async function markAllRead() {
  const all = (await Kv.list('notifications').catch(() => [])) || [];
  const now = new Date().toISOString();
  for (const n of all) {
    if (!n.read_at) { n.read_at = now; try { await Kv.put('notifications', n); } catch { /* noop */ } }
  }
  emit(EV.NOTIFICATION_NEW, null);
}

// Toast (UI transitorio).
// U-8: soporta { action: { label, onClick, timeoutMs } } para "deshacer".
export function toast(message, kind = 'info', opts = {}) {
  let c = document.getElementById('toast-container');
  if (!c) { c = document.createElement('div'); c.id = 'toast-container'; document.body.appendChild(c); }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const icons = { success: 'check_circle', error: 'error', warn: 'warning', info: 'info' };
  const actionHTML = opts.action
    ? `<button type="button" class="toast-action ml-2 px-3 py-1 rounded-full bg-[#d82f1e] text-white text-xs font-black hover:brightness-110">${opts.action.label || 'Deshacer'}</button>`
    : '';
  // Escapamos el mensaje: a veces incluye datos del servidor o de TN (nombres, errores)
  // y el toast se pinta con innerHTML. Ningún llamador pasa HTML a propósito.
  const safeMessage = String(message ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  el.innerHTML = `
    <span class="material-symbols-outlined text-[#d82f1e]">${icons[kind] || 'info'}</span>
    <div class="flex-1 text-sm font-medium text-secondary">${safeMessage}</div>
    ${actionHTML}
  `;
  c.appendChild(el);
  // Todo aviso queda guardado en la campana (salvo los que ya vienen de la campana).
  if (!opts.noLog && String(message ?? '').trim()) logLocal(message, kind);
  // Máximo 3 avisos a la vista: si llega uno más, se va el más viejo (no tapan la pantalla).
  while (c.children.length > 3) c.firstElementChild.remove();
  // Duración corta: éxito/info 2,5 s; advertencias y errores 4 s (hay que leerlos).
  const ttl = opts.action?.timeoutMs ?? (kind === 'error' || kind === 'warn' ? 4000 : 2500);
  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return; dismissed = true;
    el.style.opacity = '0'; el.style.transform = 'translateX(20px)';
    setTimeout(() => el.remove(), 400);
  };
  if (opts.action) {
    const btn = el.querySelector('.toast-action');
    btn.addEventListener('click', async () => {
      try { await opts.action.onClick?.(); } catch (e) { console.error(e); }
      dismiss();
    });
  }
  // Tocar el aviso lo cierra en el momento (salvo el botón de acción, que hace lo suyo).
  el.style.cursor = 'pointer';
  el.title = 'Tocá para cerrar';
  el.addEventListener('click', (ev) => { if (!ev.target.closest('.toast-action')) dismiss(); });
  setTimeout(dismiss, ttl);
  return { dismiss };
}
