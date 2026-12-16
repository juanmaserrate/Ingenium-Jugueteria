// Ventas → Objetivos festivos.
// Objetivo de venta por día y por sucursal (Navidad, Reyes, Día del Niño…), cargado a mano,
// comparado contra lo vendido (la misma cuenta que el "Total facturado" de Ventas).
// - Pestaña (solo admin): tabla día por día, editable, con diferencia y acumulado.
// - Tarjeta para el historial de Ventas: objetivo del período que se está mirando.

import { api } from '../core/api.js';
import { money0 } from '../core/format.js';
import { activeBranchId } from '../core/auth.js';
import { toast } from '../core/notifications.js';

const DAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayName = (d) => DAY_NAMES[new Date(`${d}T12:00:00Z`).getUTCDay()];
const dmy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const fmtNum = (n) => Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 });
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${money0(Math.abs(n))}`;
const diffColor = (n) => (n > 0 ? 'text-green-700' : n < 0 ? 'text-[#d82f1e]' : 'text-[#7d6c5c]');

// Acepta lo que venga de Excel o tipeado: "1.070.228,75", "1070228.75", "$ 1.070.229".
// Devuelve número, null (vacío = sin objetivo) o NaN (no se entiende).
export function parseAmount(txt) {
  let s = String(txt ?? '').replace(/[$\s ]/g, '');
  if (!s || s === '-') return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Math.round(Number(s) * 100) / 100;
  return n === 0 ? null : n;
}

// ---------- Tarjeta para el historial de Ventas ----------

/** Resumen de objetivos de una sucursal entre dos días (null si no hay o falla). */
export async function fetchGoalSummary(branchId, from, to) {
  if (!branchId || !from || !to) return null;
  try {
    const r = await api(`/api/sales-goals?${new URLSearchParams({ branchId, from, to })}`);
    return r && r.summary && r.summary.daysWithGoal > 0 ? r : null;
  } catch { return null; }
}

/** Tarjeta "Objetivo del día / mes / período" con lo que falta o lo que se superó. */
export function goalCardHtml(info, label) {
  if (!info) return '';
  const s = info.summary;
  const open = info.to >= info.today; // el período todavía no terminó
  let line, color;
  if (s.sold >= s.goal) {
    color = 'text-green-700';
    line = s.exceeded > 0 ? `Superado por ${money0(s.exceeded)}` : 'Objetivo cumplido';
  } else {
    color = 'text-[#d82f1e]';
    line = open ? `Faltan ${money0(s.remaining)}` : `Quedó ${money0(s.remaining)} abajo`;
  }
  const pct = s.goal > 0 ? Math.round((s.sold / s.goal) * 100) : 0;
  return `
    <div class="ing-card p-4">
      <div class="text-[10px] font-black uppercase text-[#7d6c5c]">${esc(label)}</div>
      <div class="text-3xl font-black text-[#241a0d] dark:text-[#fff1e6] mt-1">${money0(s.goal)}</div>
      <div class="text-xs font-black ${color}">${line} <span class="font-bold text-[#7d6c5c]">· ${pct}%</span></div>
    </div>`;
}

// ---------- Pestaña "Objetivos festivos" ----------

const g = { branchId: '', from: '', to: '', data: null, dirty: {}, branches: [] };
// "Ambas sucursales": objetivos y ventas sumados; se mira, no se edita (se carga por sucursal).
const ALL = 'all';
const isAll = () => g.branchId === ALL;

export function hasUnsavedGoals() { return Object.keys(g.dirty).length > 0; }

export async function mountGoalsTab(el, { branches }) {
  g.branches = branches || [];
  if (!g.branchId || (!isAll() && !g.branches.some((b) => b.id === g.branchId))) g.branchId = activeBranchId() || g.branches[0]?.id || '';
  g.dirty = {};
  await loadGoals(el);
}

async function loadGoals(el) {
  el.innerHTML = `<div class="ing-stub"><span class="material-symbols-outlined">hourglass_top</span><p>Cargando objetivos…</p></div>`;
  try {
    const qs = new URLSearchParams({ branchId: g.branchId });
    if (g.from && g.to) { qs.set('from', g.from); qs.set('to', g.to); }
    g.data = await api(`/api/sales-goals?${qs}`);
    g.from = g.data.from; g.to = g.data.to;
  } catch (e) {
    el.innerHTML = `<div class="ing-card p-6 text-center"><span class="material-symbols-outlined text-4xl text-red-500">error</span>
      <p class="mt-2 font-bold">No se pudieron cargar los objetivos</p><p class="text-sm text-[#7d6c5c]">${esc(e?.status === 0 ? 'Sin conexión' : (e?.message || ''))}</p></div>`;
    return;
  }
  renderGoals(el);
}

function renderGoals(el) {
  const d = g.data, s = d.summary;
  const all = isAll();
  const branchName = all ? 'Ambas sucursales' : (g.branches.find((b) => b.id === g.branchId)?.name || '');
  const shortName = (id) => (g.branches.find((b) => b.id === id)?.name || '').replace(/^Sucursal\s+/i, '');
  // Detalle por sucursal debajo del total del día (solo en "Ambas sucursales").
  const split = (r, key) => (all && Array.isArray(r.byBranch)
    ? `<div class="text-[10px] font-bold text-[#7d6c5c] whitespace-nowrap">${r.byBranch.map((p) => `${esc(shortName(p.branchId))} ${p[key] == null ? '—' : money0(p[key])}`).join(' · ')}</div>`
    : '');
  const reached = s.goal > 0 && s.sold >= s.goal;
  const pct = s.goal > 0 ? Math.min(100, Math.round((s.sold / s.goal) * 100)) : 0;

  const rows = d.rows.map((r) => {
    const val = r.date in g.dirty ? g.dirty[r.date] : r.goal;
    const future = r.sold == null;
    return `
      <tr class="border-b border-[#fff1e6] dark:border-[#2a2018] ${r.isToday ? 'bg-[#fff1e6] dark:bg-[#2a2018]' : ''}">
        <td class="px-3 py-1.5 whitespace-nowrap font-bold">${dmy(r.date)}${r.isToday ? ' <span class="text-[10px] font-black uppercase text-[#d82f1e]">hoy</span>' : ''}</td>
        <td class="px-3 py-1.5 text-[#7d6c5c]">${dayName(r.date)}</td>
        <td class="px-3 py-1.5 text-right">
          ${all
            ? `<span class="font-bold">${r.goal != null ? money0(r.goal) : '—'}</span>${split(r, 'goal')}`
            : `<input data-goal="${r.date}" inputmode="decimal" autocomplete="off" placeholder="—" value="${val != null ? fmtNum(val) : ''}"
            class="ing-filter !w-36 text-right font-bold ${r.date in g.dirty ? '!border-[#d82f1e]' : ''}" />`}
        </td>
        <td class="px-3 py-1.5 text-right ${future ? 'text-[#b9a999]' : 'font-bold'}">${future ? '—' : money0(r.sold)}${future ? '' : split(r, 'sold')}</td>
        <td class="px-3 py-1.5 text-right font-black ${r.diff == null ? '' : diffColor(r.diff)}">${r.diff == null ? '' : signed(r.diff)}${r.isToday && r.diff != null ? ' <span class="text-[10px] font-bold text-[#7d6c5c]">en curso</span>' : ''}</td>
        <td class="px-3 py-1.5 text-right font-bold ${r.cumDiff == null ? '' : diffColor(r.cumDiff)}">${r.cumDiff == null ? '' : signed(r.cumDiff)}</td>
      </tr>`;
  }).join('');

  const nDirty = Object.keys(g.dirty).length;
  // Cómo va cada sucursal dentro del total (solo en "Ambas sucursales").
  const perBranch = all && Array.isArray(d.branches) ? `
    <div class="grid grid-cols-1 md:grid-cols-${Math.min(3, d.branches.length || 1)} gap-3 mb-4">
      ${d.branches.map((b) => {
        const bs = b.summary; const ok = bs.goal > 0 && bs.sold >= bs.goal;
        const bp = bs.goal > 0 ? Math.round((bs.sold / bs.goal) * 100) : 0;
        return `<div class="ing-card p-4">
          <div class="text-[10px] font-black uppercase text-[#7d6c5c]">${esc(b.name)}</div>
          <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1 mt-1">
            <div><span class="text-xs text-[#7d6c5c]">Objetivo</span> <b>${money0(bs.goal)}</b></div>
            <div><span class="text-xs text-[#7d6c5c]">Vendido</span> <b>${money0(bs.sold)}</b> <span class="text-xs text-[#7d6c5c]">${bp}%</span></div>
          </div>
          <div class="text-xs font-black mt-1 ${ok ? 'text-green-700' : 'text-[#d82f1e]'}">${ok ? `Superado por ${money0(bs.exceeded)}` : `Faltan ${money0(bs.remaining)}`}
            <span class="font-bold ${diffColor(bs.diffToYesterday)}">· hasta ayer ${signed(bs.diffToYesterday)}</span></div>
        </div>`;
      }).join('')}
    </div>` : '';
  el.innerHTML = `
    <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">Objetivo del período</div>
        <div class="text-2xl font-black text-[#241a0d] dark:text-[#fff1e6] mt-1">${money0(s.goal)}</div>
        <div class="text-xs text-[#7d6c5c]">${s.daysWithGoal} día(s) con objetivo</div>
      </div>
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">Vendido hasta hoy</div>
        <div class="text-2xl font-black text-[#241a0d] dark:text-[#fff1e6] mt-1">${money0(s.sold)}</div>
        <div class="mt-2 h-1.5 rounded-full bg-[#fff1e6] dark:bg-[#2a2018] overflow-hidden"><div class="h-full ${reached ? 'bg-green-600' : 'bg-[#d82f1e]'}" style="width:${pct}%"></div></div>
        <div class="text-xs text-[#7d6c5c] mt-1">${pct}% del objetivo</div>
      </div>
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">${reached ? 'Objetivo superado por' : 'Falta para el objetivo'}</div>
        <div class="text-2xl font-black ${reached ? 'text-green-700' : 'text-[#d82f1e]'} mt-1">${money0(reached ? s.exceeded : s.remaining)}</div>
      </div>
      <div class="ing-card p-4">
        <div class="text-[10px] font-black uppercase text-[#7d6c5c]">Diferencia hasta ayer</div>
        <div class="text-2xl font-black ${diffColor(s.diffToYesterday)} mt-1">${signed(s.diffToYesterday)}</div>
        <div class="text-xs text-[#7d6c5c]">Vendido ${money0(s.soldToYesterday)} · objetivo ${money0(s.goalToYesterday)}</div>
      </div>
    </div>
    ${perBranch}
    <div class="ing-card p-2.5 mb-4">
      <div class="flex flex-wrap gap-2 items-center">
        <select id="go-branch" class="ing-filter font-bold" title="Sucursal">
          ${g.branches.map((b) => `<option value="${esc(b.id)}" ${b.id === g.branchId ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
          ${g.branches.length > 1 ? `<option value="${ALL}" ${all ? 'selected' : ''}>Ambas sucursales</option>` : ''}
        </select>
        <label class="text-xs font-bold text-[#7d6c5c]">Desde <input id="go-from" type="date" value="${g.from}" class="ing-filter" /></label>
        <label class="text-xs font-bold text-[#7d6c5c]">Hasta <input id="go-to" type="date" value="${g.to}" class="ing-filter" /></label>
        <span class="flex-1"></span>
        ${all ? '' : `<span id="go-dirty" class="text-xs font-bold text-[#d82f1e] ${nDirty ? '' : 'hidden'}">${nDirty} cambio(s) sin guardar</span>
        <button id="go-cancel" class="ing-btn-secondary !py-1.5 text-sm ${nDirty ? '' : 'hidden'}">Descartar</button>
        <button id="go-save" class="ing-btn-primary !py-1.5 text-sm" ${nDirty ? '' : 'disabled style="opacity:.5"'}>Guardar objetivos</button>`}
      </div>
      ${all
        ? `<p class="text-xs text-[#7d6c5c] mt-2 px-1">Objetivos y ventas de <b>las dos sucursales sumados</b>. Debajo de cada monto, lo de cada sucursal. Para cargar o cambiar objetivos, elegí una sucursal.</p>`
        : `<p class="text-xs text-[#7d6c5c] mt-2 px-1">Escribí el objetivo de cada día en la columna <b>Objetivo</b> y tocá <b>Guardar objetivos</b>. También podés copiar la columna desde Excel y pegarla en el primer día: se completa hacia abajo. Dejar un día vacío = sin objetivo.</p>`}
    </div>

    <div class="ing-card overflow-x-auto">
      <table class="w-full text-sm">
        <thead>
          <tr class="text-[0.7rem] font-black uppercase tracking-wider text-[#7d6c5c] border-b border-[#fff1e6] dark:border-[#2a2018]">
            <th class="px-3 py-2 text-left">Fecha</th><th class="px-3 py-2 text-left">Día</th>
            <th class="px-3 py-2 text-right">Objetivo</th><th class="px-3 py-2 text-right">Vendido</th>
            <th class="px-3 py-2 text-right">Diferencia</th><th class="px-3 py-2 text-right">Acumulado</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
        <tfoot>
          <tr class="font-black">
            <td class="px-3 py-2" colspan="2">TOTAL · ${esc(branchName)}</td>
            <td class="px-3 py-2 text-right">${money0(s.goal)}</td>
            <td class="px-3 py-2 text-right">${money0(s.sold)}</td>
            <td class="px-3 py-2 text-right ${diffColor(s.diffToYesterday)}" colspan="2">${signed(s.diffToYesterday)} <span class="text-[10px] font-bold text-[#7d6c5c]">hasta ayer</span></td>
          </tr>
        </tfoot>
      </table>
    </div>`;
  wireGoals(el);
}

function setDirty(date, value) {
  const saved = g.data.rows.find((r) => r.date === date)?.goal ?? null;
  if (value === saved) delete g.dirty[date]; else g.dirty[date] = value;
}

function refreshDirtyBar(el) {
  const n = Object.keys(g.dirty).length;
  const lbl = el.querySelector('#go-dirty');
  if (lbl) { lbl.textContent = `${n} cambio(s) sin guardar`; lbl.classList.toggle('hidden', !n); }
  el.querySelector('#go-cancel')?.classList.toggle('hidden', !n);
  const save = el.querySelector('#go-save');
  if (save) { save.disabled = !n; save.style.opacity = n ? '' : '.5'; }
}

function applyInput(el, inp) {
  const v = parseAmount(inp.value);
  if (Number.isNaN(v)) {
    inp.classList.add('!border-[#d82f1e]');
    toast('Ese monto no se entiende. Escribí solo números, por ejemplo 1.070.228', 'error');
    return false;
  }
  setDirty(inp.dataset.goal, v);
  inp.value = v != null ? fmtNum(v) : '';
  inp.classList.toggle('!border-[#d82f1e]', inp.dataset.goal in g.dirty);
  refreshDirtyBar(el);
  return true;
}

function confirmLoseChanges() {
  return !hasUnsavedGoals() || window.confirm('Hay objetivos sin guardar. ¿Descartar los cambios?');
}

function wireGoals(el) {
  const inputs = [...el.querySelectorAll('[data-goal]')];
  inputs.forEach((inp, i) => {
    inp.addEventListener('focus', () => inp.select());
    inp.addEventListener('change', () => applyInput(el, inp));
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === 'ArrowDown') { ev.preventDefault(); inputs[i + 1]?.focus(); }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); inputs[i - 1]?.focus(); }
    });
    // Pegar una columna de Excel: completa hacia abajo desde este día.
    inp.addEventListener('paste', (ev) => {
      const text = (ev.clipboardData || window.clipboardData)?.getData('text') || '';
      const lines = text.replace(/\r/g, '').replace(/\n+$/, '').split('\n');
      if (lines.length < 2) return; // un solo valor: pegado normal
      ev.preventDefault();
      let bad = 0, done = 0;
      lines.forEach((line, k) => {
        const target = inputs[i + k];
        if (!target) return;
        const v = parseAmount(line.split('\t')[0]);
        if (Number.isNaN(v)) { bad++; return; }
        setDirty(target.dataset.goal, v);
        target.value = v != null ? fmtNum(v) : '';
        target.classList.toggle('!border-[#d82f1e]', target.dataset.goal in g.dirty);
        done++;
      });
      refreshDirtyBar(el);
      toast(`Se completaron ${done} día(s)${bad ? ` · ${bad} valor(es) no se entendieron` : ''}. Revisá y tocá Guardar objetivos.`, bad ? 'warn' : 'success');
    });
  });

  const sel = el.querySelector('#go-branch');
  sel?.addEventListener('change', () => {
    if (!confirmLoseChanges()) { sel.value = g.branchId; return; }
    g.branchId = sel.value; g.from = ''; g.to = ''; g.dirty = {};
    loadGoals(el);
  });
  const onRange = () => {
    const f = el.querySelector('#go-from').value, t = el.querySelector('#go-to').value;
    if (!f || !t) return;
    if (t < f) { toast('La fecha "hasta" es anterior a la fecha "desde"', 'error'); return; }
    if (!confirmLoseChanges()) { el.querySelector('#go-from').value = g.from; el.querySelector('#go-to').value = g.to; return; }
    g.from = f; g.to = t; g.dirty = {};
    loadGoals(el);
  };
  el.querySelector('#go-from')?.addEventListener('change', onRange);
  el.querySelector('#go-to')?.addEventListener('change', onRange);

  el.querySelector('#go-cancel')?.addEventListener('click', () => { g.dirty = {}; renderGoals(el); });
  el.querySelector('#go-save')?.addEventListener('click', async () => {
    // Un monto escrito y todavía sin "salir" del casillero también se guarda.
    const active = document.activeElement;
    if (active && active.dataset && active.dataset.goal && !applyInput(el, active)) return;
    if (!hasUnsavedGoals()) return;
    const btn = el.querySelector('#go-save');
    btn.disabled = true; btn.textContent = 'Guardando…';
    try {
      await api('/api/sales-goals', { method: 'PUT', body: { branchId: g.branchId, goals: g.dirty } });
      g.dirty = {};
      toast('Objetivos guardados', 'success');
      await loadGoals(el);
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Guardar objetivos';
      toast(e?.status === 0 ? 'Sin conexión: no se guardaron los objetivos' : `No se pudieron guardar: ${e?.message || ''}`, 'error');
    }
  });
}
