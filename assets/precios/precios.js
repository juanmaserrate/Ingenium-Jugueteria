// App "Ingenium Precios" para el celular (iPhone y Android, se instala desde el navegador).
// Solo consulta: escanear uno o varios códigos de barras con la cámara y ver precio (el mismo
// que cobra el POS), stock por sucursal, cantidad y total. No vende ni modifica nada.

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'precios_jwt';
const SESSION_KEY = 'precios_session';
const LIST_KEY = 'precios_list';
const SAME_CODE_MS = 2500; // el mismo código leído dentro de este tiempo no se cuenta dos veces

const money = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shortBranch = (n) => String(n || '').replace(/^Sucursal\s+/i, '');

// ---------- Servidor ----------
class AuthError extends Error {}
async function api(path, opts = {}) {
  const token = localStorage.getItem(TOKEN_KEY);
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401) { localStorage.removeItem(TOKEN_KEY); throw new AuthError('Sesión vencida'); }
  if (!res.ok) throw new Error(`Error ${res.status}`);
  return res.json();
}

// ---------- Ingreso ----------
async function showLogin(msg = '') {
  stopCamera();
  $('app').classList.add('hidden'); $('total').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('who').innerHTML = '';
  $('l-err').textContent = msg;
  try {
    const branches = await (await fetch('/auth/branches')).json();
    $('l-branch').innerHTML = branches.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');
    const last = localStorage.getItem('precios_branch');
    if (last && branches.some((b) => b.id === last)) $('l-branch').value = last;
    await loadUsers();
  } catch { $('l-err').textContent = 'Sin conexión. Revisá internet y volvé a abrir.'; }
}
async function loadUsers() {
  const b = $('l-branch').value;
  // Vendedores de la sucursal (los mismos que se eligen en el POS).
  const users = await (await fetch(`/api/precios/sellers?branchId=${encodeURIComponent(b)}`)).json();
  $('l-user').innerHTML = users.length
    ? users.map((u) => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join('')
    : '<option value="">(no hay vendedores cargados)</option>';
  const last = localStorage.getItem('precios_user');
  if (last && users.some((u) => u.id === last)) $('l-user').value = last;
}
async function doLogin() {
  const branchId = $('l-branch').value, userId = $('l-user').value, pin = $('l-pin').value.trim();
  if (!userId) { $('l-err').textContent = 'Elegí tu nombre'; return; }
  if (!pin) { $('l-err').textContent = 'Escribí la contraseña'; return; }
  $('l-go').disabled = true; $('l-err').textContent = '';
  try {
    const res = await fetch('/api/precios/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ branchId, employeeId: userId, password: pin }) });
    if (res.status === 401) throw new Error('Contraseña incorrecta');
    if (res.status === 429) throw new Error('Demasiados intentos. Esperá un minuto.');
    if (!res.ok) throw new Error('No se pudo ingresar. Probá de nuevo.');
    const data = await res.json();
    localStorage.setItem(TOKEN_KEY, data.token);
    localStorage.setItem(SESSION_KEY, JSON.stringify({ name: data.seller.name }));
    localStorage.setItem('precios_branch', branchId); localStorage.setItem('precios_user', userId);
    $('l-pin').value = '';
    showApp();
  } catch (e) { $('l-err').textContent = e.message; }
  finally { $('l-go').disabled = false; }
}
function showApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  let name = '';
  try { name = JSON.parse(localStorage.getItem(SESSION_KEY) || '{}').name || ''; } catch {}
  $('who').innerHTML = `${esc(name)}<button id="logout">Salir</button>`;
  $('logout').onclick = () => { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(SESSION_KEY); showLogin(); };
  render();
}

// ---------- Lista escaneada ----------
// entrada: { key, code, item|null (null = no encontrado), options?, qty }
let list = [];
try { list = JSON.parse(localStorage.getItem(LIST_KEY) || '[]'); } catch { list = []; }
const save = () => localStorage.setItem(LIST_KEY, JSON.stringify(list));

function render() {
  const el = $('list');
  if (!list.length) {
    el.innerHTML = `<div class="empty">Todavía no escaneaste nada.<br>Cada producto que escanees aparece acá con su precio y stock, y abajo el total.</div>`;
  } else {
    el.innerHTML = list.map((e, i) => {
      if (e.options) {
        return `<div class="item"><div class="body">
          <div class="name">Código ${esc(e.code)}: hay ${e.options.length} variantes</div>
          <div class="choose">Tocá la que corresponde:</div>
          ${e.options.map((o, k) => `<button class="btn" style="margin:6px 6px 0 0" data-pick="${i}:${k}">${esc(o.variant || o.name)} · ${money(o.price)}</button>`).join('')}
          <div><button class="del" data-del="${i}">Quitar</button></div>
        </div></div>`;
      }
      if (!e.item) {
        return `<div class="item missing"><div class="body">
          <div class="name">No encontrado</div>
          <div class="code">Código ${esc(e.code)} · no está cargado en el sistema</div>
          <div class="row"><span></span><button class="del" data-del="${i}">Quitar</button></div>
        </div></div>`;
      }
      const it = e.item;
      const stock = it.stock.map((s) => `${esc(shortBranch(s.name))} <b class="${s.qty > 0 ? '' : 'zero'}">${s.qty}</b>`).join(' · ');
      return `<div class="item">
        ${it.image ? `<img src="${esc(it.image)}" alt="" loading="lazy" />` : '<div class="noimg"></div>'}
        <div class="body">
          <div class="name">${esc(it.name)}</div>
          ${it.variant ? `<div class="var">${esc(it.variant)}</div>` : ''}
          <div class="code">${esc(it.barcode || e.code)}</div>
          <div class="price">${money(it.price)}</div>
          <div class="stock">Stock: ${stock}</div>
          <div class="row">
            <div class="qty"><button data-dec="${i}">−</button><span>${e.qty}</span><button data-inc="${i}">+</button></div>
            <div class="sub">${e.qty > 1 ? money(it.price * e.qty) : ''}</div>
            <button class="del" data-del="${i}">Quitar</button>
          </div>
        </div>
      </div>`;
    }).join('');
  }
  const priced = list.filter((e) => e.item);
  const units = priced.reduce((s, e) => s + e.qty, 0);
  const sum = priced.reduce((s, e) => s + e.item.price * e.qty, 0);
  $('total').classList.toggle('hidden', !list.length);
  $('t-count').textContent = `${priced.length} producto${priced.length === 1 ? '' : 's'} · ${units} unidad${units === 1 ? '' : 'es'}`;
  $('t-sum').textContent = money(sum);
}

$('list').addEventListener('click', (ev) => {
  const t = ev.target.closest('button'); if (!t) return;
  if (t.dataset.inc) { list[+t.dataset.inc].qty++; }
  else if (t.dataset.dec) { const e = list[+t.dataset.dec]; if (e.qty > 1) e.qty--; else list.splice(+t.dataset.dec, 1); }
  else if (t.dataset.del) { list.splice(+t.dataset.del, 1); }
  else if (t.dataset.pick) {
    const [i, k] = t.dataset.pick.split(':').map(Number);
    const { code, options } = list[i];
    list.splice(i, 1);
    addItem(code, options[k]);
  } else return;
  save(); render();
});
$('t-clear').onclick = () => { if (list.length && confirm('¿Vaciar la lista?')) { list = []; save(); render(); setMsg(''); } };

function addItem(code, item) {
  const key = item.variantId;
  const found = list.find((e) => e.key === key);
  if (found) { found.qty++; list.splice(list.indexOf(found), 1); list.unshift(found); }
  else list.unshift({ key, code, item, qty: 1 });
  save(); render();
}

function setMsg(text, kind = '') { const m = $('msg'); m.textContent = text; m.className = `msg ${kind}`; }

const cache = new Map();
async function lookup(code) {
  code = String(code || '').trim();
  if (!code) return;
  setMsg(`Buscando ${code}…`);
  try {
    const r = cache.get(code) || await api(`/api/price-check/${encodeURIComponent(code)}`);
    cache.set(code, r);
    if (!r.items.length) {
      if (!list.some((e) => !e.item && !e.options && e.code === code)) list.unshift({ key: `x:${code}`, code, item: null, qty: 1 });
      save(); render(); setMsg(`No se encontró el código ${code}`, 'bad'); beep(false);
      return;
    }
    if (r.items.length > 1) {
      list.unshift({ key: `c:${code}:${Date.now()}`, code, item: null, options: r.items, qty: 1 });
      save(); render(); setMsg('Elegí la variante', ''); beep(true);
      return;
    }
    addItem(code, r.items[0]);
    setMsg(`${r.items[0].name} · ${money(r.items[0].price)}`, 'ok'); beep(true);
  } catch (e) {
    if (e instanceof AuthError) { showLogin('Tu sesión venció: volvé a ingresar.'); return; }
    setMsg('No se pudo consultar. Revisá la conexión.', 'bad');
  }
}

$('manual').addEventListener('submit', (ev) => { ev.preventDefault(); const c = $('m-code').value; $('m-code').value = ''; $('m-code').blur(); lookup(c); });

// ---------- Sonido / vibración al leer ----------
let audio = null;
function unlockAudio() { try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume(); } catch {} }
function beep(ok) {
  try { navigator.vibrate?.(ok ? 60 : [40, 60, 40]); } catch {}
  if (!audio) return;
  try {
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = ok ? 1250 : 380; g.gain.value = 0.08;
    o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + (ok ? 0.09 : 0.25));
  } catch {}
}

// ---------- Cámara / lector ----------
let stream = null, zx = null, loopTimer = null, lastCode = '', lastAt = 0;
const video = $('video');

function onCode(code) {
  const now = Date.now();
  if (code === lastCode && now - lastAt < SAME_CODE_MS) { lastAt = now; return; }
  lastCode = code; lastAt = now;
  const cam = $('cam'); cam.classList.add('flash'); setTimeout(() => cam.classList.remove('flash'), 250);
  lookup(code);
}

async function startCamera() {
  unlockAudio();
  setMsg('');
  if (!navigator.mediaDevices?.getUserMedia) { setMsg('Este navegador no permite usar la cámara. Escribí el código abajo.', 'bad'); return; }
  const constraints = { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false };
  try {
    // Lector nativo (Android/Chrome): más rápido. Si no está (iPhone), se usa ZXing.
    let native = null;
    if ('BarcodeDetector' in window) {
      try {
        const want = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'];
        const have = await window.BarcodeDetector.getSupportedFormats();
        const formats = want.filter((f) => have.includes(f));
        if (formats.length) native = new window.BarcodeDetector({ formats });
      } catch { native = null; }
    }
    if (native) {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      video.srcObject = stream; await video.play();
      const tick = async () => {
        if (!stream) return;
        try { const found = await native.detect(video); if (found[0]?.rawValue) onCode(found[0].rawValue); } catch {}
        loopTimer = setTimeout(tick, 120);
      };
      tick();
    } else {
      if (!window.ZXing) { setMsg('No se pudo cargar el lector. Revisá la conexión.', 'bad'); return; }
      const hints = new Map();
      const F = window.ZXing.BarcodeFormat;
      hints.set(window.ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.CODE_39, F.ITF]);
      hints.set(window.ZXing.DecodeHintType.TRY_HARDER, true);
      zx = new window.ZXing.BrowserMultiFormatReader(hints, 150);
      await zx.decodeFromConstraints(constraints, video, (result) => { if (result) onCode(result.getText()); });
      stream = video.srcObject;
    }
    $('cam-off').classList.add('hidden'); $('cam-stop').classList.remove('hidden');
  } catch (e) {
    stopCamera();
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    setMsg(denied ? 'No hay permiso para la cámara. Habilitalo en los ajustes del navegador y volvé a tocar Escanear.' : 'No se pudo abrir la cámara.', 'bad');
  }
}
function stopCamera() {
  clearTimeout(loopTimer); loopTimer = null;
  try { zx?.reset(); } catch {}
  zx = null;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  try { video.srcObject = null; } catch {}
  $('cam-off')?.classList.remove('hidden'); $('cam-stop')?.classList.add('hidden');
}
$('cam-start').onclick = startCamera;
$('cam-stop').onclick = stopCamera;
// Al salir de la app (otra pestaña / bloquear el celular) se apaga la cámara.
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera(); });

// ---------- Arranque ----------
$('l-branch').addEventListener('change', () => loadUsers().catch(() => {}));
$('l-go').onclick = doLogin;
$('l-pin').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
if (localStorage.getItem(TOKEN_KEY)) showApp(); else showLogin();
