// Asistente IA — chat con Claude dentro del sistema.
//
// El servidor guarda la conversación y consulta los datos (ventas, productos, stock) con
// herramientas de solo lectura; acá solo se muestra el chat. La respuesta llega en vivo
// (Server-Sent Events sobre el POST /api/ai/chat).

import { api, getApiBase, getToken } from '../core/api.js';
import { currentSession, isAdmin, activeBranchId } from '../core/auth.js';
import { toast } from '../core/notifications.js';
import { openModal } from '../components/modal.js';

const state = {
  conversationId: null,
  messages: [],       // [{ role: 'user' | 'assistant', text, error? }]
  busy: false,
  status: '',         // "Consultando las ventas…" mientras corre una herramienta
  enabled: true,
  abort: null,
  attachments: [],    // facturas ya subidas, esperando el próximo mensaje: [{ purchaseId, documentId, filename }]
  uploading: false,
};

const convKey = () => `ai_conv_${currentSession()?.user_id || 'anon'}`;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- Markdown mínimo y seguro (se escapa TODO antes de armar el HTML) ----
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code class="px-1 rounded bg-[#f5dfca] dark:bg-[#3a2e24] text-[0.85em]">$1</code>')
    .replace(/\[([^\]]+)\]\((#\/[a-z0-9\-\/]*)\)/gi, '<a href="$2" class="font-bold text-[#d82f1e] underline">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>');
}
const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const isSepRow = (l) => cells(l).every((c) => /^:?-{2,}:?$/.test(c));

export function renderMarkdown(text) {
  const lines = esc(text).split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (isTableRow(l)) {
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) rows.push(lines[i++]);
      const hasHead = rows.length > 1 && isSepRow(rows[1]);
      const body = rows.filter((r) => !isSepRow(r));
      out.push(`<div class="overflow-x-auto my-2"><table class="text-sm border-collapse">${body.map((r, idx) => {
        const tag = hasHead && idx === 0 ? 'th' : 'td';
        return `<tr>${cells(r).map((c) => `<${tag} class="border border-[#f5dfca] dark:border-[#3a2e24] px-2 py-1 text-left ${tag === 'th' ? 'font-black bg-[#fff1e6] dark:bg-[#2a2018]' : ''}">${inline(c)}</${tag}>`).join('')}</tr>`;
      }).join('')}</table></div>`);
      continue;
    }
    if (/^\s*[-*•]\s+/.test(l)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*•]\s+/, ''));
      out.push(`<ul class="list-disc pl-5 my-1 space-y-0.5">${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>`);
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(l)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+[.)]\s+/, ''));
      out.push(`<ol class="list-decimal pl-5 my-1 space-y-0.5">${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ol>`);
      continue;
    }
    if (/^#{1,4}\s+/.test(l)) {
      out.push(`<div class="font-black mt-2">${inline(l.replace(/^#{1,4}\s+/, ''))}</div>`);
      i++;
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isTableRow(lines[i]) && !/^\s*[-*•]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) && !/^#{1,4}\s+/.test(lines[i])) para.push(lines[i++]);
    out.push(`<p class="my-1">${para.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

// ---- Medidor de gasto (solo administrador) ----
// Dólares estimados con el precio de lista del modelo; la factura real es la de Anthropic.
function usd(n) {
  const v = Number(n) || 0;
  const dec = v > 0 && v < 0.1 ? 3 : 2;
  return `US$ ${v.toLocaleString('es-AR', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}
let _usage = null;
async function loadUsage(root) {
  if (!isAdmin() || !state.enabled) return;
  const chip = root.querySelector('#ai-usage');
  if (!chip) return;
  try {
    _usage = await api('/api/ai/usage');
    chip.classList.remove('hidden');
    chip.innerHTML = `<span class="material-symbols-outlined text-base">paid</span><span>Gasto: hoy <b>${usd(_usage.today.cost)}</b> · mes <b>${usd(_usage.month.cost)}</b></span>`;
  } catch { /* sin medidor: el chat funciona igual */ }
}
function openUsageModal() {
  if (!_usage) return;
  const u = _usage;
  const monthName = (ym) => { const [y, m] = ym.split('-'); return `${['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'][Number(m) - 1]} ${y}`; };
  const box = (label, v) => `<div class="bg-[#fff8f4] dark:bg-[#2a2018] rounded-xl p-3"><div class="text-[10px] font-bold uppercase text-[#7d6c5c] dark:text-[#c9b6a4]">${label}</div><div class="text-xl font-black text-[#d82f1e]">${usd(v.cost)}</div><div class="text-xs text-[#7d6c5c] dark:text-[#c9b6a4]">${v.questions} pregunta(s)</div></div>`;
  const avg = u.month.questions ? u.month.cost / u.month.questions : 0;
  openModal({
    title: 'Gasto del asistente',
    size: 'sm',
    bodyHTML: `
      <div class="grid grid-cols-3 gap-2">
        ${box('Hoy', u.today)}${box(monthName(u.month.label), u.month)}${box(monthName(u.prevMonth.label), u.prevMonth)}
      </div>
      <p class="text-xs text-[#7d6c5c] dark:text-[#c9b6a4] mt-2">Promedio de este mes: <b>${usd(avg)}</b> por pregunta.</p>
      ${u.users.length ? `
      <div class="text-xs font-bold uppercase text-[#7d6c5c] dark:text-[#c9b6a4] mt-4 mb-1">Por usuario (este mes)</div>
      <div class="space-y-1">${u.users.map(x => `<div class="flex justify-between text-sm"><span>${esc(x.name || 'Sin nombre')} <span class="text-xs text-[#7d6c5c] dark:text-[#c9b6a4]">· ${x.questions} pregunta(s)</span></span><b>${usd(x.cost)}</b></div>`).join('')}</div>` : ''}
      ${u.days.length ? `
      <div class="text-xs font-bold uppercase text-[#7d6c5c] dark:text-[#c9b6a4] mt-4 mb-1">Por día (este mes)</div>
      <div class="space-y-1 max-h-48 overflow-y-auto">${u.days.map(d => `<div class="flex justify-between text-sm"><span>${d.day.split('-').reverse().join('/')} <span class="text-xs text-[#7d6c5c] dark:text-[#c9b6a4]">· ${d.questions} pregunta(s)</span></span><b>${usd(d.cost)}</b></div>`).join('')}</div>` : '<p class="text-sm text-[#7d6c5c] dark:text-[#c9b6a4] mt-4">Todavía no hay preguntas registradas este mes.</p>'}
      <p class="text-[11px] text-[#7d6c5c] dark:text-[#c9b6a4] bg-[#fff8f4] dark:bg-[#2a2018] rounded-md p-2 mt-4">Es una <b>estimación</b> en dólares según el precio de lista del modelo y los tokens que usó cada respuesta. Lo que se cobra de verdad se ve en la consola de Anthropic. Se cuenta desde que se agregó este medidor.</p>
    `,
    footerHTML: `<button class="ing-btn-secondary" data-act="close">Cerrar</button>`,
    onOpen: (el, close) => el.querySelector('[data-act="close"]').addEventListener('click', () => close(null)),
  });
}

// ---- Pantalla ----
function suggestions() {
  const base = [
    '¿Cuánto vendimos hoy?',
    '¿Cuáles fueron los 10 productos más vendidos de este mes?',
    'Compará las ventas de esta semana con las de la semana pasada',
  ];
  return isAdmin() ? [...base, '¿Cuánta ganancia dejó este mes cada sucursal?'] : base;
}
function emptyHint() {
  return isAdmin()
    ? 'Puedo consultar las ventas, los productos y el stock. También podés adjuntarme una factura de proveedor con el clip y te armo la compra en Compras (el stock se suma cuando la recibís ahí).'
    : 'Puedo consultar las ventas, los productos y el stock del sistema. Solo leo datos: no cambio nada.';
}

function bubble(m, idx) {
  if (m.role === 'user') {
    return `<div class="flex justify-end"><div class="max-w-[85%] rounded-2xl rounded-br-md px-4 py-2.5 bg-[#d82f1e] text-white text-sm whitespace-pre-wrap break-words">${esc(m.text)}</div></div>`;
  }
  const last = idx === state.messages.length - 1;
  const waiting = last && state.busy && !m.text;
  return `
    <div class="flex justify-start gap-2">
      <span class="material-symbols-outlined text-[#d82f1e] mt-1 shrink-0">smart_toy</span>
      <div class="max-w-[85%] min-w-0 rounded-2xl rounded-bl-md px-4 py-2.5 bg-white dark:bg-[#241c16] border border-[#fff1e6] dark:border-[#3a2e24] text-sm text-[#241a0d] dark:text-[#fff1e6] break-words ${m.error ? '!border-red-300' : ''}">
        ${m.text ? `<div data-md>${renderMarkdown(m.text)}</div>` : ''}
        ${m.error ? `<div class="text-red-600 dark:text-red-400 text-xs font-bold ${m.text ? 'mt-2' : ''}">${esc(m.error)}</div>` : ''}
        ${m.costUsd != null ? `<div class="text-[10px] text-[#7d6c5c] dark:text-[#c9b6a4] mt-1.5" title="Costo estimado de esta respuesta">${usd(m.costUsd)}</div>` : ''}
        ${last && state.busy ? `<div class="text-xs text-[#7d6c5c] dark:text-[#c9b6a4] flex items-center gap-1.5 ${m.text ? 'mt-2' : ''}"><span class="material-symbols-outlined text-sm animate-spin">progress_activity</span><span>${esc(state.status || (waiting ? 'Pensando…' : 'Escribiendo…'))}</span></div>` : ''}
      </div>
    </div>`;
}

function paintMessages(root) {
  const box = root.querySelector('#ai-messages');
  if (!box) return;
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (!state.messages.length) {
    const name = currentSession()?.name ? `, ${esc(currentSession().name)}` : '';
    box.innerHTML = `
      <div class="h-full flex flex-col items-center justify-center text-center px-4">
        <span class="material-symbols-outlined text-5xl text-[#d82f1e]">smart_toy</span>
        <h2 class="text-xl font-black text-[#241a0d] dark:text-[#fff1e6] mt-2">Hola${name}. ¿En qué te ayudo?</h2>
        <p class="text-sm text-[#7d6c5c] dark:text-[#c9b6a4] mt-1 max-w-md">${emptyHint()}</p>
        <div class="flex flex-wrap justify-center gap-2 mt-5 max-w-xl">
          ${suggestions().map((s) => `<button type="button" data-suggest class="px-3 py-1.5 rounded-full border-2 border-[#f5dfca] dark:border-[#3a2e24] text-sm font-bold text-[#241a0d] dark:text-[#fff1e6] hover:border-[#d82f1e] transition-all">${esc(s)}</button>`).join('')}
        </div>
      </div>`;
    box.querySelectorAll('[data-suggest]').forEach((b) => b.addEventListener('click', () => send(root, b.innerText)));
    return;
  }
  box.innerHTML = `<div class="space-y-3 max-w-3xl mx-auto">${state.messages.map(bubble).join('')}</div>`;
  if (stick) box.scrollTop = box.scrollHeight;
}

function paintComposer(root) {
  const btn = root.querySelector('#ai-send');
  const input = root.querySelector('#ai-input');
  if (!btn || !input) return;
  input.disabled = !state.enabled;
  btn.disabled = !state.enabled || state.uploading;
  const chips = root.querySelector('#ai-attachments');
  if (chips) {
    chips.innerHTML = [
      ...state.attachments.map((a, i) => `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#fff1e6] dark:bg-[#2a2018] text-xs font-bold text-[#241a0d] dark:text-[#fff1e6]"><span class="material-symbols-outlined text-sm">description</span>${esc(a.filename)}<button type="button" data-unattach="${i}" title="Quitar" class="ml-0.5 text-[#7d6c5c] hover:text-red-600">×</button></span>`),
      state.uploading ? '<span class="inline-flex items-center gap-1 text-xs text-[#7d6c5c] dark:text-[#c9b6a4]"><span class="material-symbols-outlined text-sm animate-spin">progress_activity</span>Subiendo la factura…</span>' : '',
    ].join('');
    chips.classList.toggle('hidden', !state.attachments.length && !state.uploading);
    chips.querySelectorAll('[data-unattach]').forEach((b) => b.addEventListener('click', () => { state.attachments.splice(Number(b.dataset.unattach), 1); paintComposer(root); }));
  }
  btn.innerHTML = state.busy
    ? '<span class="material-symbols-outlined text-base">stop</span> Detener'
    : '<span class="material-symbols-outlined text-base">send</span> Enviar';
  btn.classList.toggle('opacity-50', !state.enabled);
}

// Repinta como mucho una vez por cuadro mientras llega el texto.
let _raf = 0;
function schedulePaint(root) {
  if (_raf) return;
  _raf = requestAnimationFrame(() => { _raf = 0; paintMessages(root); });
}

async function send(root, text) {
  const attachments = state.attachments.splice(0);
  const message = String(text || '').trim() || (attachments.length ? 'Cargá esta factura.' : '');
  if (!message || state.busy || !state.enabled || state.uploading) { state.attachments.push(...attachments); return; }
  const input = root.querySelector('#ai-input');
  if (input) { input.value = ''; input.style.height = ''; }
  state.messages.push({ role: 'user', text: [...attachments.map((a) => `📎 ${a.filename}`), message].join('\n\n') });
  const reply = { role: 'assistant', text: '' };
  state.messages.push(reply);
  state.busy = true; state.status = '';
  state.abort = new AbortController();
  paintComposer(root); paintMessages(root);
  const box = root.querySelector('#ai-messages');
  if (box) box.scrollTop = box.scrollHeight;

  try {
    const res = await fetch(`${getApiBase()}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken() || ''}` },
      body: JSON.stringify({ message, ...(attachments.length ? { attachments } : {}), ...(state.conversationId ? { conversationId: state.conversationId } : {}) }),
      signal: state.abort.signal,
    });
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => null);
      throw new Error(res.status === 401 ? 'Tu sesión venció. Volvé a ingresar al sistema.' : res.status === 429 ? 'Demasiadas preguntas seguidas. Esperá un minuto.' : (body?.error || `No se pudo consultar (error ${res.status})`));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, cut); buf = buf.slice(cut + 2);
        let event = 'message', data = '';
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue; // comentario de keep-alive
        let payload; try { payload = JSON.parse(data); } catch { continue; }
        if (event === 'text') { reply.text += payload.delta || ''; state.status = ''; }
        else if (event === 'tool') state.status = `${payload.label || 'Consultando el sistema'}…`;
        else if (event === 'done') {
          state.conversationId = payload.conversationId || state.conversationId;
          if (payload.costUsd != null) reply.costUsd = payload.costUsd;
          try { localStorage.setItem(convKey(), state.conversationId); } catch { /* sin storage */ }
        } else if (event === 'error') reply.error = payload.message || 'No se pudo completar la respuesta.';
        schedulePaint(root);
      }
    }
    if (!reply.text && !reply.error) reply.error = 'No llegó ninguna respuesta. Probá de nuevo.';
  } catch (e) {
    if (e?.name === 'AbortError') reply.error = 'Respuesta detenida. Esta pregunta no quedó guardada en la conversación.';
    else reply.error = e?.message || 'No se pudo consultar. Revisá la conexión.';
  } finally {
    state.busy = false; state.status = ''; state.abort = null;
    paintComposer(root); paintMessages(root);
    root.querySelector('#ai-input')?.focus();
    void loadUsage(root);
  }
}

// Sube una factura (PDF o foto): el servidor crea una compra en borrador con el archivo y
// devuelve los identificadores que viajan con el próximo mensaje.
async function uploadInvoice(root, file) {
  if (!file || state.uploading) return;
  if (file.size > 10 * 1024 * 1024) { toast('El archivo pesa más de 10 MB', 'warn'); return; }
  state.uploading = true; paintComposer(root);
  try {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const res = await fetch(`${getApiBase()}/api/ai/attachments?branchId=${encodeURIComponent(activeBranchId() || '')}`, {
      method: 'POST', headers: { Authorization: `Bearer ${getToken() || ''}` }, body: fd,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error || `No se pudo subir (error ${res.status})`);
    state.attachments.push({ purchaseId: body.purchaseId, documentId: body.documentId, filename: body.filename });
    toast(`Factura adjunta (compra #${body.purchaseNumber} en borrador)`, 'success');
  } catch (e) {
    toast(e?.message || 'No se pudo subir la factura', 'error');
  } finally {
    state.uploading = false; paintComposer(root);
    root.querySelector('#ai-input')?.focus();
  }
}

async function newConversation(root) {
  if (state.busy) state.abort?.abort();
  state.conversationId = null; state.messages = []; state.attachments = [];
  try { localStorage.removeItem(convKey()); } catch { /* sin storage */ }
  paintMessages(root);
  root.querySelector('#ai-input')?.focus();
}

export async function mount(el) {
  state.messages = []; state.busy = false; state.status = ''; state.conversationId = null; state.enabled = true;
  state.attachments = []; state.uploading = false;
  el.innerHTML = `
    <div class="flex flex-col h-[calc(100vh-10.5rem)] min-h-[420px]">
      <div class="flex items-start justify-between gap-3 flex-wrap mb-3">
        <div>
          <h1 class="text-3xl font-black text-[#241a0d] dark:text-[#fff1e6]">Asistente IA</h1>
          <p class="text-sm text-[#7d6c5c] dark:text-[#c9b6a4] mt-1">Preguntale por las ventas, los productos y el stock</p>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          <button id="ai-usage" type="button" title="Ver el detalle del gasto" class="hidden flex items-center gap-1.5 px-3 py-2 rounded-full border-2 border-[#f5dfca] dark:border-[#3a2e24] text-xs text-[#241a0d] dark:text-[#fff1e6] hover:border-[#d82f1e] transition-all"></button>
          <button id="ai-new" class="ing-btn-secondary flex items-center gap-2"><span class="material-symbols-outlined text-base">add_comment</span> Nueva conversación</button>
        </div>
      </div>
      <div id="ai-off" class="hidden ing-card p-3 mb-3 border-l-4 border-amber-500 text-sm text-[#241a0d] dark:text-[#fff1e6]"></div>
      <div id="ai-messages" class="flex-1 overflow-y-auto rounded-2xl bg-[#fff8f4] dark:bg-[#17120e] border border-[#fff1e6] dark:border-[#2a2018] p-4"></div>
      <div id="ai-attachments" class="hidden mt-2 flex flex-wrap gap-1.5 max-w-3xl w-full mx-auto"></div>
      <form id="ai-form" class="mt-3 flex items-end gap-2 max-w-3xl w-full mx-auto">
        ${isAdmin() ? `<label title="Adjuntar una factura de proveedor (PDF o foto) para que arme la compra" class="shrink-0 w-11 h-11 rounded-full border-2 border-[#f5dfca] dark:border-[#3a2e24] flex items-center justify-center cursor-pointer text-[#7d6c5c] dark:text-[#c9b6a4] hover:border-[#d82f1e] hover:text-[#d82f1e] transition-all"><span class="material-symbols-outlined">attach_file</span><input id="ai-file" type="file" accept="application/pdf,image/jpeg,image/png,image/webp" class="hidden" /></label>` : ''}
        <textarea id="ai-input" rows="1" maxlength="4000" placeholder="Escribí tu pregunta…" class="ing-input flex-1 resize-none max-h-40" autocomplete="off"></textarea>
        <button id="ai-send" type="submit" class="ing-btn-primary flex items-center gap-2 shrink-0"></button>
      </form>
      <p class="text-[11px] text-[#7d6c5c] dark:text-[#c9b6a4] text-center mt-1.5">Las respuestas las genera una IA: revisá los números importantes en Ventas o Reportes.</p>
    </div>
  `;
  const input = el.querySelector('#ai-input');
  el.querySelector('#ai-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (state.busy) { state.abort?.abort(); return; }
    send(el, input.value);
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); if (!state.busy) send(el, input.value); }
  });
  input.addEventListener('input', () => { input.style.height = ''; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; });
  el.querySelector('#ai-new').addEventListener('click', () => newConversation(el));
  el.querySelector('#ai-usage').addEventListener('click', openUsageModal);
  el.querySelector('#ai-file')?.addEventListener('change', (ev) => { const f = ev.target.files?.[0]; ev.target.value = ''; void uploadInvoice(el, f); });
  paintComposer(el); paintMessages(el);

  // ¿Está configurada la clave en el servidor?
  try {
    const st = await api('/api/ai/status');
    state.enabled = !!st?.enabled;
  } catch { /* si falla el chequeo, se intenta igual al enviar */ }
  if (!state.enabled) {
    const off = el.querySelector('#ai-off');
    off.classList.remove('hidden');
    off.innerHTML = isAdmin()
      ? '<b>El asistente todavía no está activado.</b> Falta cargar la clave de Claude en el servidor: en Railway, en las variables del servicio, agregá <code>ANTHROPIC_CHAT_API_KEY</code> con la clave y esperá a que se reinicie.'
      : '<b>El asistente todavía no está activado.</b> Avisale al administrador.';
    paintComposer(el);
  }
  void loadUsage(el);

  // Retomar la última conversación de este usuario en este navegador.
  let saved = null;
  try { saved = localStorage.getItem(convKey()); } catch { /* sin storage */ }
  if (saved && state.enabled) {
    try {
      const conv = await api(`/api/ai/conversations/${encodeURIComponent(saved)}`);
      if (!state.messages.length && conv?.messages?.length) {
        state.conversationId = conv.id;
        state.messages = conv.messages.map((m) => ({ role: m.role, text: m.text }));
        paintMessages(el);
        const box = el.querySelector('#ai-messages');
        if (box) box.scrollTop = box.scrollHeight;
      }
    } catch (e) {
      if (e?.status === 404) { try { localStorage.removeItem(convKey()); } catch { /* noop */ } }
      else toast('No se pudo recuperar la conversación anterior', 'warn');
    }
  }
  input.focus();
  return () => { state.abort?.abort(); };
}
