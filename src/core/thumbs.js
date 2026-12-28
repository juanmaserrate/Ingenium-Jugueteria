// Fotos (miniaturas) de productos para mostrar al lado de cada producto en las pantallas
// (carrito del POS, detalle de una venta). La dirección de la foto ya está guardada en cada
// producto: acá solo se pide al servidor la de los productos que se están viendo y se
// recuerda en memoria mientras el sistema está abierto. No guarda nada nuevo.
//
// Uso:  html += thumbBox('p', productId)      // por producto
//       html += thumbBox('v', variantId)      // por variante vendida (las ventas guardan esa)
//       ...después de poner el html en pantalla:  loadThumbs(contenedor)

import { api } from './api.js';

const cache = { p: new Map(), v: new Map() }; // id -> url
// Los que no tienen foto se vuelven a preguntar recién a los 5 minutos (no en cada redibujo).
const missAt = { p: new Map(), v: new Map() };
const MISS_MS = 5 * 60_000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Las fotos de Tienda Nube se piden en tamaño chico (su CDN acepta el sufijo -240-0).
const small = (u) => String(u || '').replace(/-(\d+)-(\d+)\.(webp|jpe?g|png)(\?.*)?$/i, '-240-0.$3');
const safe = (u) => (/^https?:\/\/[^\s"'<>]+$/i.test(String(u || '')) || /^\/[^\s"'<>]*$/.test(String(u || '')) ? String(u) : '');

const EMPTY = '<span class="material-symbols-outlined text-[#e3ceba]" style="font-size:22px">image</span>';

// Recuadro con la foto. kind: 'p' (producto) o 'v' (variante). Si la foto ya se conoce sale
// puesta de entrada (sin parpadeo al redibujar); si no, queda el ícono hasta que loadThumbs la traiga.
// link: al tocar la foto se abre en grande en otra pestaña.
// zoom: al tocar la foto se abre en grande en una ventanita encima (title = texto de abajo).
export function thumbBox(kind, id, { size = 'w-12 h-12', link = false, zoom = false, title = '' } = {}) {
  const box = `${size} flex-none rounded-lg border border-[#fff1e6] dark:border-[#2a2018] bg-white overflow-hidden relative flex items-center justify-center`;
  if (zoom) {
    installZoom();
    const inner = thumbBox(kind, id, { size });
    return inner.replace('<div class="', `<div data-thumb-zoom data-zoom-title="${esc(title)}" title="Ver la foto en grande" class="cursor-zoom-in hover:ring-2 hover:ring-[#d82f1e] `);
  }
  if (!id || !cache[kind]) return `<div class="${box}">${EMPTY}</div>`;
  const url = safe(cache[kind].get(id));
  const img = url
    ? `<img src="${esc(small(url))}" data-full="${esc(url)}" data-painted="1" alt="" loading="lazy" onerror="if(this.src!==this.dataset.full){this.src=this.dataset.full}else{this.style.visibility='hidden'}" class="w-full h-full object-contain absolute inset-0 bg-white" />`
    : `<img data-thumb-kind="${kind}" data-thumb-id="${esc(id)}" alt="" loading="lazy" class="w-full h-full object-contain absolute inset-0 bg-white opacity-0" />`;
  if (link) return `<a data-thumb-link ${url ? `href="${esc(url)}"` : ''} target="_blank" rel="noopener noreferrer" title="Ver la foto en grande" class="${box}">${EMPTY}${img}</a>`;
  return `<div class="${box}">${EMPTY}${img}</div>`;
}

function paint(root) {
  root.querySelectorAll('img[data-thumb-kind]').forEach((img) => {
    const url = safe(cache[img.dataset.thumbKind]?.get(img.dataset.thumbId));
    if (!url || img.dataset.painted) return;
    img.dataset.painted = '1';
    img.onerror = () => { if (img.src !== url && !img.dataset.retried) { img.dataset.retried = '1'; img.src = url; } else img.classList.add('opacity-0'); };
    img.onload = () => img.classList.remove('opacity-0');
    img.src = small(url);
    img.dataset.full = url;
    const a = img.closest('a[data-thumb-link]');
    if (a) a.href = url;
  });
}

// Trae las fotos que falten de los recuadros que hay dentro de `root` y las pinta.
export async function loadThumbs(root) {
  if (!root) return;
  paint(root);
  const need = { p: new Set(), v: new Set() };
  root.querySelectorAll('img[data-thumb-kind]').forEach((img) => {
    const k = img.dataset.thumbKind, id = img.dataset.thumbId;
    if (need[k] && id && !cache[k].has(id) && Date.now() - (missAt[k].get(id) || 0) > MISS_MS) need[k].add(id);
  });
  for (const k of ['p', 'v']) {
    const ids = [...need[k]];
    for (let i = 0; i < ids.length; i += 300) {
      const part = ids.slice(i, i + 300);
      try {
        const res = await api('/api/products/thumbs', { method: 'POST', body: k === 'p' ? { ids: part } : { variantIds: part } });
        for (const id of part) { if (res && res[id]) cache[k].set(id, res[id]); else missAt[k].set(id, Date.now()); }
      } catch { /* sin conexión o sin fotos: la pantalla funciona igual */ }
    }
  }
  if (root.isConnected !== false) paint(root);
}

// ===== Foto en grande (ventanita encima de la pantalla) =====
// Un solo escuchador para toda la app. Se engancha "antes" que los demás (fase de captura),
// así tocar la foto de un resultado de búsqueda NO agrega el producto al carrito.
let zoomInstalled = false;
function installZoom() {
  if (zoomInstalled || typeof document === 'undefined') return;
  zoomInstalled = true;
  document.addEventListener('click', (ev) => {
    const box = ev.target.closest?.('[data-thumb-zoom]');
    if (!box) return;
    const img = box.querySelector('img');
    const url = safe(img?.dataset.full || '');
    if (!url) return; // sin foto: el toque sigue su camino normal
    ev.preventDefault();
    ev.stopPropagation();
    openZoom(url, box.dataset.zoomTitle || '');
  }, true);
}

function openZoom(url, title) {
  document.getElementById('thumb-zoom')?.remove();
  // Tienda Nube: pedimos la foto grande (el CDN acepta el sufijo -1024-1024).
  const big = String(url).replace(/-(\d+)-(\d+)\.(webp|jpe?g|png)(\?.*)?$/i, '-1024-1024.$3');
  const ov = document.createElement('div');
  ov.id = 'thumb-zoom';
  ov.className = 'fixed inset-0 z-[10000] bg-black/70 flex items-center justify-center p-6';
  ov.style.animation = 'toastIn .15s ease-out';
  ov.innerHTML = `
    <div class="relative bg-white dark:bg-[#1f1712] rounded-3xl shadow-2xl p-4 flex flex-col items-center" style="max-width:94vw">
      <button type="button" data-zoom-close title="Cerrar" class="absolute -top-3 -right-3 w-10 h-10 rounded-full bg-white dark:bg-[#2a2018] shadow-lg text-[#241a0d] dark:text-[#fff1e6] flex items-center justify-center hover:bg-[#fff1e6]">
        <span class="material-symbols-outlined">close</span>
      </button>
      <img src="${esc(big)}" alt="" class="object-contain rounded-xl bg-white" style="width:min(90vw,1000px);height:min(78vh,1000px)" />
      ${title ? `<div class="mt-3 text-center text-lg font-black text-[#241a0d] dark:text-[#fff1e6] max-w-full break-words">${esc(title)}</div>` : ''}
    </div>`;
  const img = ov.querySelector('img');
  img.onerror = () => { if (img.src !== url) img.src = url; };
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } };
  ov.addEventListener('click', (e) => { if (e.target === ov || e.target.closest('[data-zoom-close]')) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(ov);
}
