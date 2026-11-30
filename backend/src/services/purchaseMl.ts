import { prisma } from '../db.js';
import { randomId } from '../utils/crypto.js';
import { resolveMlCategoryInfo } from '../mercadolibre/publish.js';
import { startPublishChosen } from '../mercadolibre/massPublish.js';

// Publicación en Mercado Libre de los productos NUEVOS de una compra recién recibida que
// quedaron marcados "ML" (lo marca el asistente de IA o una persona en Compras).
//
// Solo se manda lo que tiene chances reales de quedar publicado: con foto, con precio de
// $5.000 o más y con una categoría específica de ML para su título (un título corto o
// ambiguo hace que ML dé de baja la publicación por "categoría incorrecta"). Lo demás se
// informa en la campana con el motivo, para publicarlo después desde Inventario.

const ML_MIN_PRICE = 5000;

async function bell(title: string, body: string) {
  try {
    const id = `ntf_${randomId()}`;
    await prisma.kvItem.create({
      data: { collection: 'notifications', key: id, value: { id, datetime: new Date().toISOString(), user_id: null, branch_id: null, type: 'info', title, body, link: '/mercadolibre', read_at: null } as any },
    });
  } catch (e: any) { console.warn('[purchaseMl] no se pudo avisar:', e?.message); }
}

export async function publishNewProductsToMl(purchaseNumber: number, items: Array<{ productId: string; name: string; title: string | null }>) {
  const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
  if (!integ?.mlUserId) {
    await bell(`Compra #${purchaseNumber}: no se publicó en Mercado Libre`, 'Mercado Libre no está conectado. Los productos nuevos quedaron cargados; se pueden publicar desde Inventario.');
    return;
  }
  const categoryByProduct: Record<string, string> = {};
  const titleByProduct: Record<string, string> = {};
  const skipped: string[] = [];
  for (const it of items) {
    const p = await prisma.product.findUnique({ where: { id: it.productId }, select: { price: true, _count: { select: { images: true } } } });
    if (!p) continue;
    if (p._count.images === 0) { skipped.push(`${it.name}: sin foto`); continue; }
    if (p.price < ML_MIN_PRICE) { skipped.push(`${it.name}: precio menor a $${ML_MIN_PRICE.toLocaleString('es-AR')}`); continue; }
    const title = (it.title || it.name).trim().slice(0, 60);
    let info: Awaited<ReturnType<typeof resolveMlCategoryInfo>> = null;
    try { info = await resolveMlCategoryInfo(it.productId, title); } catch { /* sin categoría */ }
    if (!info || info.generic) { skipped.push(`${it.name}: Mercado Libre no sugiere una categoría específica`); continue; }
    categoryByProduct[it.productId] = info.categoryId;
    if (title.length >= 5) titleByProduct[it.productId] = title;
  }

  const n = Object.keys(categoryByProduct).length;
  let launched = '';
  if (n) {
    const res = await startPublishChosen({ categoryByProduct, titleByProduct, minPrice: ML_MIN_PRICE });
    launched = res.started
      ? `Se mandaron a publicar ${n} producto(s) nuevo(s); el resultado se ve en Mercado Libre.`
      : `No se pudieron mandar a publicar ${n} producto(s): ${res.reason}. Se pueden publicar desde Inventario.`;
  }
  const pending = skipped.length ? `${launched ? ' ' : ''}Quedaron sin publicar ${skipped.length}: ${skipped.slice(0, 8).join('; ')}${skipped.length > 8 ? '…' : ''}.` : '';
  await bell(`Compra #${purchaseNumber}: productos nuevos en Mercado Libre`, `${launched}${pending}`.trim() || 'No había productos para publicar.');
}
