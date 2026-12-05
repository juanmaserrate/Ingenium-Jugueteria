// Transferencias entre sucursales (módulo propio). La tabla, el alta, aprobar/recibir y el
// remito viven en inventory.js (renderTransfers); acá solo se monta como pantalla aparte.
import { renderTransfers } from './inventory.js';

export async function mount(el) {
  el.innerHTML = `
    <div class="mb-6">
      <h1 class="text-3xl font-black text-[#241a0d]">Transferencias</h1>
      <p class="text-sm text-[#7d6c5c] mt-1">Envíos de stock entre sucursales, pedidos de señas y remitos</p>
    </div>
    <div id="tr-content"></div>`;
  await renderTransfers(el.querySelector('#tr-content'));
}
