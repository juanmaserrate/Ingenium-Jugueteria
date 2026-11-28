// Logos de los medios de pago (POS, configuración).
//
// Cada medio puede tener:
//   - logo_img: una imagen subida por el usuario (data URL chica, ver resizeLogo). Es la que
//     manda: así se puede poner el logo OFICIAL del banco.
//   - logo: una clave del catálogo de abajo (insignias con los colores de cada banco/billetera
//     y logos genéricos para efectivo, transferencia, tarjetas, QR).
// Si no tiene ninguno se adivina por el nombre y el tipo (autoLogoKey).

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Genéricos: ícono de Material Symbols sobre un color.
// Marcas: texto (nombre corto) sobre el color de la marca; `short` para tamaños chicos.
export const PAY_LOGOS = {
  efectivo:      { label: 'Efectivo',          group: 'generic', icon: 'payments',          bg: '#16a34a', fg: '#fff' },
  transferencia: { label: 'Transferencia',     group: 'generic', icon: 'account_balance',   bg: '#2563eb', fg: '#fff' },
  debito:        { label: 'Débito',            group: 'generic', icon: 'credit_card',       bg: '#0d9488', fg: '#fff' },
  credito:       { label: 'Crédito',           group: 'generic', icon: 'credit_score',      bg: '#7c3aed', fg: '#fff' },
  qr:            { label: 'QR',                group: 'generic', icon: 'qr_code_2',         bg: '#241a0d', fg: '#fff' },
  billetera:     { label: 'Billetera virtual', group: 'generic', icon: 'account_balance_wallet', bg: '#ea580c', fg: '#fff' },
  cheque:        { label: 'Cheque',            group: 'generic', icon: 'receipt_long',      bg: '#64748b', fg: '#fff' },
  otro:          { label: 'Otro',              group: 'generic', icon: 'paid',              bg: '#7d6c5c', fg: '#fff' },

  mercadopago:   { label: 'Mercado Pago',      group: 'brand', text: 'mercado pago', short: 'MP',   bg: '#00b1ea', fg: '#fff' },
  modo:          { label: 'MODO',              group: 'brand', text: 'MODO',          short: 'MODO', bg: '#00c389', fg: '#fff' },
  cuentadni:     { label: 'Cuenta DNI',        group: 'brand', text: 'Cuenta DNI',    short: 'DNI',  bg: '#00a651', fg: '#fff' },
  provincia:     { label: 'Banco Provincia',   group: 'brand', text: 'Provincia',     short: 'BP',   bg: '#00843d', fg: '#fff' },
  bbva:          { label: 'BBVA',              group: 'brand', text: 'BBVA',          short: 'BBVA', bg: '#004481', fg: '#fff' },
  ciudad:        { label: 'Banco Ciudad',      group: 'brand', text: 'Ciudad',        short: 'BC',   bg: '#0072bc', fg: '#fff' },
  nacion:        { label: 'Banco Nación',      group: 'brand', text: 'Nación',        short: 'BN',   bg: '#005a9c', fg: '#fff' },
  galicia:       { label: 'Galicia',           group: 'brand', text: 'Galicia',       short: 'G',    bg: '#f26a21', fg: '#fff' },
  nave:          { label: 'Nave',              group: 'brand', text: 'nave',          short: 'nave', bg: '#3b1f8f', fg: '#fff' },
  santander:     { label: 'Santander',         group: 'brand', text: 'Santander',     short: 'S',    bg: '#ec0000', fg: '#fff' },
  macro:         { label: 'Macro',             group: 'brand', text: 'Macro',         short: 'M',    bg: '#0b3b7a', fg: '#fff' },
  icbc:          { label: 'ICBC',              group: 'brand', text: 'ICBC',          short: 'ICBC', bg: '#c4161c', fg: '#fff' },
  hsbc:          { label: 'HSBC',              group: 'brand', text: 'HSBC',          short: 'HSBC', bg: '#db0011', fg: '#fff' },
  credicoop:     { label: 'Credicoop',         group: 'brand', text: 'Credicoop',     short: 'CC',   bg: '#00964a', fg: '#fff' },
  supervielle:   { label: 'Supervielle',       group: 'brand', text: 'Supervielle',   short: 'SV',   bg: '#e4002b', fg: '#fff' },
  patagonia:     { label: 'Patagonia',         group: 'brand', text: 'Patagonia',     short: 'BP',   bg: '#0a3d8f', fg: '#fff' },
  naranjax:      { label: 'Naranja X',         group: 'brand', text: 'Naranja X',     short: 'NX',   bg: '#fe5000', fg: '#fff' },
  uala:          { label: 'Ualá',              group: 'brand', text: 'ualá',          short: 'U',    bg: '#2350f5', fg: '#fff' },
  brubank:       { label: 'Brubank',           group: 'brand', text: 'brubank',       short: 'B',    bg: '#6c2bd9', fg: '#fff' },
  personalpay:   { label: 'Personal Pay',      group: 'brand', text: 'Personal Pay',  short: 'PP',   bg: '#00a3e0', fg: '#fff' },
  visa:          { label: 'Visa',              group: 'brand', text: 'VISA',          short: 'VISA', bg: '#1a1f71', fg: '#fff', italic: true },
  mastercard:    { label: 'Mastercard',        group: 'brand', mc: true,                             bg: '#ffffff', fg: '#231f20' },
  amex:          { label: 'American Express',  group: 'brand', text: 'AMEX',          short: 'AX',   bg: '#2e77bc', fg: '#fff' },
  cabal:         { label: 'Cabal',             group: 'brand', text: 'Cabal',         short: 'CB',   bg: '#00487c', fg: '#fff' },
  getnet:        { label: 'Getnet',            group: 'brand', text: 'getnet',        short: 'GN',   bg: '#ec0000', fg: '#fff' },
  payway:        { label: 'Payway',            group: 'brand', text: 'payway',        short: 'PW',   bg: '#00b398', fg: '#fff' },
  tiendanube:    { label: 'Tienda Nube',       group: 'brand', text: 'Tienda Nube',   short: 'TN',   bg: '#2c3357', fg: '#fff' },
  mercadolibre:  { label: 'Mercado Libre',     group: 'brand', text: 'Mercado Libre', short: 'ML',   bg: '#ffe600', fg: '#2d3277' },
};

// Adivina el logo por nombre/id y tipo del medio. El orden importa (lo más específico primero).
const GUESS = [
  [/cuenta\s*dni|\bdni\b/i, 'cuentadni'],
  [/openpay|bbva|franc[eé]s/i, 'bbva'],
  [/\bmodo\b/i, 'modo'],
  [/mercado\s*pago|\bmp\b/i, 'mercadopago'],
  [/mercado\s*libre/i, 'mercadolibre'],
  [/provincia/i, 'provincia'],
  [/ciudad|bepp/i, 'ciudad'],
  [/naci[oó]n/i, 'nacion'],
  [/\bnave\b/i, 'nave'],
  [/galicia/i, 'galicia'],
  [/santander/i, 'santander'],
  [/macro/i, 'macro'],
  [/icbc/i, 'icbc'],
  [/hsbc/i, 'hsbc'],
  [/credicoop/i, 'credicoop'],
  [/supervielle/i, 'supervielle'],
  [/patagonia/i, 'patagonia'],
  [/naranja/i, 'naranjax'],
  [/ual[aá]/i, 'uala'],
  [/brubank/i, 'brubank'],
  [/personal\s*pay/i, 'personalpay'],
  [/\bvisa\b/i, 'visa'],
  [/master/i, 'mastercard'],
  [/amex|american/i, 'amex'],
  [/cabal/i, 'cabal'],
  [/getnet/i, 'getnet'],
  [/payway/i, 'payway'],
  [/tienda\s*nube/i, 'tiendanube'],
  [/efectivo|cash/i, 'efectivo'],
  [/transf/i, 'transferencia'],
  [/d[eé]bito/i, 'debito'],
  [/cr[eé]dito/i, 'credito'],
  [/\bqr\b/i, 'qr'],
  [/cheque/i, 'cheque'],
];
const BY_TYPE = { efectivo: 'efectivo', transferencia: 'transferencia', debito: 'debito', credito: 'credito', qr: 'qr', otro: 'otro' };

export function autoLogoKey(m) {
  const txt = `${m?.name || ''} ${m?.id || ''}`;
  for (const [re, key] of GUESS) if (re.test(txt)) return key;
  return BY_TYPE[m?.card_type] || 'otro';
}

export function logoKeyOf(m) {
  return (m?.logo && PAY_LOGOS[m.logo]) ? m.logo : autoLogoKey(m);
}

// Dibuja el logo de un catálogo. size en px (alto); w = ancho (por defecto cuadrado).
export function logoTileHtml(key, { size = 36, w = null, rounded = 10 } = {}) {
  const L = PAY_LOGOS[key] || PAY_LOGOS.otro;
  const W = w || size;
  const base = `display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:${W}px;height:${size}px;border-radius:${rounded}px;background:${L.bg};color:${L.fg};overflow:hidden;`;
  if (L.mc) {
    const r = Math.round(size * 0.27);
    return `<span title="${esc(L.label)}" style="${base}border:1px solid #e5ded6"><svg width="${r * 3.4}" height="${r * 2}" viewBox="0 0 34 20" aria-hidden="true"><circle cx="12" cy="10" r="9" fill="#eb001b"/><circle cx="22" cy="10" r="9" fill="#f79e1b"/><path d="M17 2.5a9 9 0 0 1 0 15a9 9 0 0 1 0-15z" fill="#ff5f00"/></svg></span>`;
  }
  if (L.icon) {
    return `<span title="${esc(L.label)}" style="${base}"><span class="material-symbols-outlined" style="font-size:${Math.round(size * 0.6)}px;line-height:1">${L.icon}</span></span>`;
  }
  // Marca: texto. Con poco ancho se usa la versión corta.
  const txt = W < 56 ? (L.short || L.text) : L.text;
  // Nombres de dos palabras largos ("mercado pago", "Cuenta DNI") van en dos líneas si hay alto.
  const wrap = /\s/.test(txt) && txt.length > 8 && size >= 30;
  const longest = wrap ? Math.max(...txt.split(/\s+/).map((s) => s.length)) : txt.length;
  const fs = Math.max(8, Math.min(Math.round(size * (wrap ? 0.34 : 0.36)), Math.floor((W * (wrap ? 1.7 : 1.55)) / Math.max(3, longest))));
  return `<span title="${esc(L.label)}" style="${base}padding:0 3px"><span style="font-weight:900;font-size:${fs}px;line-height:1;letter-spacing:-0.02em;text-align:center;white-space:${wrap ? 'normal' : 'nowrap'};${L.italic ? 'font-style:italic;' : ''}">${esc(txt)}</span></span>`;
}

// Logo de un medio de pago: imagen subida si la tiene, si no el del catálogo.
export function payLogoHtml(m, opts = {}) {
  const size = opts.size || 36;
  const W = opts.w || size;
  if (m?.logo_img) {
    return `<span title="${esc(m.name || '')}" style="display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:${W}px;height:${size}px;border-radius:${opts.rounded ?? 10}px;background:#fff;border:1px solid #efe6dc;overflow:hidden"><img src="${esc(m.logo_img)}" alt="" style="max-width:100%;max-height:100%;object-fit:contain" /></span>`;
  }
  return logoTileHtml(logoKeyOf(m), opts);
}

// Achica una imagen subida (logo) a un PNG/WebP chico para guardarlo en la configuración.
export function resizeLogo(file, max = 160) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type)) { reject(new Error('El archivo no es una imagen')); return; }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la imagen'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('No se pudo abrir la imagen'));
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * k));
        c.height = Math.max(1, Math.round(img.height * k));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        let url = c.toDataURL('image/webp', 0.9);
        if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/png');
        resolve(url);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}
