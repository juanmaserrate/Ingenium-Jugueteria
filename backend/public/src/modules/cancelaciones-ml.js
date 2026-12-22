// Módulo Cancelaciones (solo administrador): ventas online canceladas, de Mercado Libre y de
// Tienda Nube. (El archivo y las rutas se llaman "ml" porque nació solo para Mercado Libre.)
// Cuando se cancela una venta online, el stock NO vuelve solo: la cancelación aparece acá
// y se decide, producto por producto, si las unidades vuelven a la venta o no (a veces el
// producto no está físicamente y se volvía a vender).
//  - Si ya era una venta del sistema: la venta quedó anulada y el stock de la sucursal sigue
//    descontado. "Vuelve" = se suma a esa sucursal. "No vuelve" = queda como está.
//  - Si no estaba asignada: el stock de las sucursales nunca bajó; las unidades están apartadas
//    (no se ofrecen online). "Vuelve" = se liberan. "No vuelve" = se descuentan de una sucursal.

import { api, ApiError } from '../core/api.js';
import { toast } from '../core/notifications.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
const when = (d) => (d ? new Date(d).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

const state = { tab: 'pending', rows: [], branches: [], busy: false };
const branchName = (id) => state.branches.find((b) => b.id === id)?.name || id || '';

export async function mount(el) {
  el.innerHTML = `
    <div class="max-w-5xl mx-auto space-y-5">
      <header>
        <h1 class="text-3xl font-black text-[#241a0d] dark:text-[#fff1e6]">Cancelaciones</h1>
        <p class="text-[#7d6c5c] text-sm mt-1">Cuando se cancela una venta de <b>Mercado Libre</b> o de <b>Tienda Nube</b>, el stock <b>no vuelve solo</b>. Acá decidís, producto por producto, si vuelve a la venta o no.</p>
      </header>
      <div class="flex gap-2">
        <button data-tab="pending" class="cm-tab px-4 py-2 rounded-full font-bold text-sm"></button>
        <button data-tab="done" class="cm-tab px-4 py-2 rounded-full font-bold text-sm"></button>
      </div>
      <div id="cm-list" class="space-y-4"><div class="text-center py-8 text-[#7d6c5c]">Cargando...</div></div>
    </div>`;
  const listEl = el.querySelector('#cm-list');

  const paintTabs = (pendingCount) => {
    el.querySelectorAll('.cm-tab').forEach((b) => {
      const on = b.dataset.tab === state.tab;
      b.className = `cm-tab px-4 py-2 rounded-full font-bold text-sm ${on ? 'bg-[#d82f1e] text-white' : 'bg-white dark:bg-[#2a2018] text-[#241a0d] dark:text-[#fff1e6] border border-[#fff1e6] dark:border-[#3a2c20]'}`;
      b.textContent = b.dataset.tab === 'pending' ? `A decidir${pendingCount != null ? ` (${pendingCount})` : ''}` : 'Resueltas';
    });
  };

  async function refresh(silent = false) {
    if (state.busy) return;
    try {
      const [rows, branches, cnt] = await Promise.all([
        api(`/api/ml-cancels?status=${state.tab}`),
        state.branches.length ? Promise.resolve(state.branches) : api('/auth/branches'),
        api('/api/ml-cancels/count').catch(() => null),
      ]);
      state.rows = rows || []; state.branches = branches || [];
      paintTabs(cnt?.count ?? null);
      // Mientras se está escribiendo una cantidad no se redibuja (se perdería lo tipeado).
      if (silent && listEl.contains(document.activeElement) && document.activeElement.tagName !== 'BUTTON') return;
      render();
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) listEl.innerHTML = '<div class="text-center py-8 text-red-700">Sin conexión con el servidor</div>';
      else if (!silent) toast(err.message, 'error');
    }
  }

  function render() {
    if (!state.rows.length) {
      listEl.innerHTML = `
        <div class="text-center py-12 text-[#7d6c5c]">
          <span class="material-symbols-outlined text-5xl">${state.tab === 'pending' ? 'task_alt' : 'inbox'}</span>
          <p class="mt-2">${state.tab === 'pending' ? 'No hay cancelaciones esperando tu decisión' : 'Todavía no hay cancelaciones resueltas'}</p>
        </div>`;
      return;
    }
    listEl.innerHTML = state.rows.map(card).join('');
  }

  function card(r) {
    const open = r.status === 'pending';
    const tn = r.channel === 'tn';
    const chip = tn
      ? '<span class="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 align-middle">Tienda Nube</span>'
      : '<span class="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-800 align-middle">Mercado Libre</span>';
    const edited = r.kind === 'edit';
    const where = edited
      ? `En Tienda Nube <b>se sacaron estos productos</b> de la orden (la orden sigue en Ventas Web con el resto).${open ? ' Las unidades están <b>apartadas</b> (no se ofrecen online) hasta que decidas.' : ''}`
      : r.assigned
      ? `Era la <b>venta #${esc(r.saleNumber)}</b> de <b>${esc(branchName(r.branchId))}</b> (ya quedó anulada).${open ? ` El stock de ${esc(branchName(r.branchId))} <b>sigue descontado</b> hasta que decidas.` : ''}`
      : `Todavía <b>no estaba asignada</b> a una sucursal: el stock de los locales nunca bajó.${open ? ' Las unidades están <b>apartadas</b> (no se ofrecen en Mercado Libre ni en Tienda Nube) hasta que decidas.' : ''}`;
    return `
      <div class="bg-white dark:bg-[#1d140b] rounded-2xl shadow-sm border border-[#fff1e6] dark:border-[#2a2018] p-5 space-y-3">
        <header class="flex items-start justify-between gap-3">
          <div>
            <p class="font-bold text-lg">Orden #${esc(r.number ?? r.mlOrderId)} ${chip}</p>
            <p class="text-sm text-[#7d6c5c]">${esc(r.customerName)} · ${edited ? 'modificada' : 'cancelada'} el ${when(r.cancelledAt)}</p>
          </div>
          <p class="text-xl font-black whitespace-nowrap">${money(r.total)}</p>
        </header>
        <p class="text-sm bg-[#fff8f2] dark:bg-[#2a2018] rounded-xl px-3 py-2">${where}</p>
        <div class="divide-y divide-[#fff1e6] dark:divide-[#2a2018]">${r.lines.map((l) => lineHtml(r, l)).join('')}</div>
      </div>`;
  }

  function lineHtml(r, l) {
    const stock = l.stock ? state.branches.map((b) => `${esc(b.name)} <b>${Number(l.stock[b.id] ?? 0)}</b>`).join(' · ') : '';
    const head = `
      <div class="min-w-0">
        <div class="font-bold">${esc(l.name)}${l.variant ? ` <span class="font-semibold text-[#7d6c5c]">– ${esc(l.variant)}</span>` : ''}</div>
        <div class="text-xs text-[#7d6c5c]">${l.qty} unidad${l.qty === 1 ? '' : 'es'}${l.code ? ` · código ${esc(l.code)}` : ''}${stock ? ` · stock hoy: ${stock}` : ''}</div>
      </div>`;
    if (!l.variantId) {
      return `<div class="py-3">${head}<div class="text-sm text-[#7d6c5c] mt-1">Esa publicación no está vinculada a un producto del sistema: no hay stock que decidir.</div></div>`;
    }
    if (l.decision) {
      const d = l.decision; const parts = [];
      if (d.restoreQty > 0) parts.push(r.assigned ? `<span class="text-green-700 font-bold">Volvió al stock: +${d.restoreQty} en ${esc(branchName(d.branchId || r.branchId))}</span>` : `<span class="text-green-700 font-bold">Vuelve a la venta: ${d.restoreQty}</span>`);
      if (d.discardQty > 0) parts.push(r.assigned ? `<span class="text-[#d82f1e] font-bold">No volvió: ${d.discardQty}</span>` : `<span class="text-[#d82f1e] font-bold">No está: ${d.discardQty} (se descontó ${Math.abs(d.applied || 0)} de ${esc(branchName(d.branchId))})</span>`);
      return `<div class="py-3">${head}<div class="text-sm mt-1">${parts.join(' · ')} <span class="text-xs text-[#7d6c5c]">· ${esc(d.userName || '')} ${when(d.at)}</span></div></div>`;
    }
    // Sin asignar: si no está, hay que elegir de qué sucursal se descuenta (por defecto, la que más tiene).
    const best = [...state.branches].sort((a, b) => Number(l.stock?.[b.id] ?? 0) - Number(l.stock?.[a.id] ?? 0))[0]?.id;
    const branchSel = r.assigned ? '' : `
      <label class="text-xs font-bold text-[#7d6c5c]">Si no está, descontar de
        <select data-branch class="ing-filter ml-1">${state.branches.map((b) => `<option value="${esc(b.id)}" ${b.id === best ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
      </label>`;
    const yes = r.assigned ? (l.qty === 1 ? `Sí, volvió a ${esc(branchName(r.branchId))}` : `Volvieron las ${l.qty} a ${esc(branchName(r.branchId))}`) : (l.qty === 1 ? 'Sí, lo tengo: que se venda' : `Tengo las ${l.qty}: que se vendan`);
    const no = r.assigned ? (l.qty === 1 ? 'No volvió' : 'No volvió ninguna') : (l.qty === 1 ? 'No lo tengo' : 'No tengo ninguna');
    const some = l.qty > 1 ? `
      <span class="text-xs font-bold text-[#7d6c5c] inline-flex items-center gap-1">Solo algunas:
        <input data-some type="number" min="0" max="${l.qty}" value="${l.qty - 1}" class="ing-filter !w-16 text-center" /> de ${l.qty}
        <button data-act="some" class="px-3 py-1.5 rounded-xl font-bold text-xs bg-[#fff1e6] dark:bg-[#2a2018]">Aplicar</button>
      </span>` : '';
    return `
      <div class="py-3 space-y-2" data-review="${esc(r.id)}" data-line="${esc(l.id)}" data-qty="${l.qty}" data-assigned="${r.assigned ? '1' : ''}" data-name="${esc(l.name)}">
        ${head}
        <div class="flex flex-wrap items-center gap-2">
          <button data-act="yes" class="px-4 py-2 rounded-xl font-bold text-sm bg-green-600 text-white">${yes}</button>
          <button data-act="no" class="px-4 py-2 rounded-xl font-bold text-sm bg-[#d82f1e] text-white">${no}</button>
          ${branchSel}
          ${some}
        </div>
      </div>`;
  }

  async function decide(row, restoreQty) {
    const qty = Number(row.dataset.qty); const assigned = !!row.dataset.assigned;
    const discard = qty - restoreQty;
    const branchId = assigned ? null : (row.querySelector('[data-branch]')?.value || null);
    if (discard > 0) {
      const msg = assigned
        ? `"${row.dataset.name}": ${discard} unidad(es) NO vuelven al stock. Quedan descontadas. ¿Confirmar?`
        : `"${row.dataset.name}": ${discard} unidad(es) no están. Se descuentan del stock de ${branchName(branchId)}. ¿Confirmar?`;
      if (!confirm(msg)) return;
    }
    state.busy = true;
    row.querySelectorAll('button').forEach((b) => { b.disabled = true; b.style.opacity = '.5'; });
    try {
      await api(`/api/ml-cancels/${encodeURIComponent(row.dataset.review)}/decide`, { method: 'POST', body: { lineId: row.dataset.line, restoreQty, branchId } });
      toast(restoreQty > 0 && discard === 0 ? 'Listo: vuelve al stock' : restoreQty === 0 ? 'Listo: no vuelve al stock' : `Listo: vuelven ${restoreQty} y ${discard} no`, 'success');
    } catch (err) { toast(err.message, 'error'); }
    state.busy = false;
    await refresh();
    window.dispatchEvent(new CustomEvent('ml-cancels-changed'));
  }

  listEl.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-act]'); if (!btn || btn.disabled) return;
    const row = btn.closest('[data-line]'); if (!row) return;
    const qty = Number(row.dataset.qty);
    if (btn.dataset.act === 'yes') return decide(row, qty);
    if (btn.dataset.act === 'no') return decide(row, 0);
    const n = Math.round(Number(row.querySelector('[data-some]')?.value));
    if (!Number.isFinite(n) || n < 0 || n > qty) { toast(`Escribí cuántas vuelven: entre 0 y ${qty}`, 'error'); return; }
    return decide(row, n);
  });
  el.querySelectorAll('.cm-tab').forEach((b) => b.addEventListener('click', () => {
    state.tab = b.dataset.tab; listEl.innerHTML = '<div class="text-center py-8 text-[#7d6c5c]">Cargando...</div>'; refresh();
  }));

  paintTabs(null);
  await refresh();
  const interval = setInterval(() => refresh(true), 30_000);
  return () => clearInterval(interval);
}
