import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { env } from '../config.js';
import { buildAuthorizeUrl, exchangeCodeForToken, saveMlIntegration, disconnect } from '../mercadolibre/oauth.js';
import { requireRole } from '../auth/jwt.js';
import { enqueueSync } from '../sync/queue.js';
import { computeMlStockForVariant } from '../services/stock.js';
import { confirmSale } from '../services/sales.js';
import { buildCostMetaForMl } from '../services/paymentCost.js';
import { maybeReconcileMl } from '../mercadolibre/webhooks.js';
import { convertCancelReturns } from '../services/webCancel.js';
import { predictCategory, publishProduct } from '../mercadolibre/publish.js';
import { buildSyncPlan, applyLinks, ensureProductMapping, unlinkProduct, productMlStatus } from '../mercadolibre/syncExisting.js';
import { ValidationError } from '../utils/errors.js';
import { applyStoreTermsToItem, linkedItemIds } from '../mercadolibre/terms.js';
import { listCategoryMap, suggestForCategory, setCategoryMap, suggestFromListings, requiredListAttrs, setCategoryDefaultAttrs } from '../mercadolibre/categoryMap.js';
import { isHistoricalOrder } from '../services/pendingMath.js';
import { listQuestions, countUnanswered, answerQuestion, deleteQuestions } from '../mercadolibre/questions.js';
import { flexSchedule } from '../mercadolibre/questionsPure.js';
import { massStatus, massList, massStop, startAnalysis, startPublish, startPublishChosen, setSchedule, cancelSchedule, pricePreview } from '../mercadolibre/massPublish.js';
import { profitSample } from '../mercadolibre/profit.js';
import { startAudit, auditStatus, auditRows, unlinkFinalized } from '../mercadolibre/audit.js';
import { startRepair, repairStatus, repairStop } from '../mercadolibre/repair.js';
import { resolveOrderItem } from '../mercadolibre/orderItems.js';
import { startCatalogScan, startCatalogOptin, startCatalogMatch, startCatalogMove, catalogStatus, catalogRows, catalogStop, gtinPhotos } from '../mercadolibre/catalog.js';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Rutas de la integración con Mercado Libre. Todo queda DORMIDO mientras ML_CLIENT_ID esté
// vacío (sin credenciales no se puede conectar). Espeja el patrón de Tienda Nube.
export async function mlIntegrationsRoutes(app: FastifyInstance) {
  // Estado público (sin auth) para el ping del frontend.
  app.get('/integrations/ml/status', async () => {
    const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
    return {
      configured: !!env.ML_CLIENT_ID,
      connected: !!integ?.active,
      mlUserId: integ?.mlUserId ?? null,
      connectedAt: integ?.connectedAt ?? null,
      lastSyncAt: integ?.lastSyncAt ?? null,
      tokenExpiresAt: integ?.tokenExpiresAt ?? null,
    };
  });

  // --- OAuth ---
  app.get('/integrations/ml/authorize', async (_req, reply) => {
    if (!env.ML_CLIENT_ID) return reply.status(500).send({ error: 'ML_CLIENT_ID no configurado' });
    return reply.redirect(buildAuthorizeUrl());
  });

  app.get('/integrations/ml/callback', async (req, reply) => {
    const code = (req.query as any).code as string | undefined;
    const error = (req.query as any).error as string | undefined;
    const base = env.PUBLIC_BASE_URL || env.CORS_ORIGINS.split(',')[0] || '';
    if (error) return reply.redirect(`${base}/app.html#/mercadolibre?error=${encodeURIComponent(error)}`);
    if (!code) return reply.status(400).send({ error: 'Missing code' });
    try {
      const token = await exchangeCodeForToken(code);
      await saveMlIntegration({
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        expiresIn: token.expires_in,
        scope: token.scope,
        mlUserId: String(token.user_id),
      });
      return reply.redirect(`${base}/app.html#/mercadolibre?connected=1`);
    } catch (err: any) {
      app.log.error({ err: err?.response?.data ?? err?.message }, 'ML OAuth callback failed');
      return reply.redirect(`${base}/app.html#/mercadolibre?error=oauth`);
    }
  });

  // --- Autenticadas (admin) ---
  app.register(async (r) => {
    r.addHook('preHandler', app.authenticate);
    const adminOnly = { preHandler: requireRole('admin') };

    r.post('/integrations/ml/disconnect', adminOnly, async (req) => {
      await disconnect((req as any).user?.sub);
      return { ok: true };
    });

    // Prueba de conexión: trae los datos del vendedor (verifica token + refresh).
    r.get('/integrations/ml/me', adminOnly, async (_req, reply) => {
      const { getMlClient } = await import('../mercadolibre/client.js');
      const ml = await getMlClient();
      if (!ml) return reply.status(409).send({ error: 'Mercado Libre no está conectado' });
      try {
        const me = await ml.getMe();
        return { ok: true, id: me?.id, nickname: me?.nickname, site_id: me?.site_id };
      } catch (err: any) {
        return reply.status(502).send({ error: 'No se pudo consultar ML', details: err?.response?.data ?? err?.message });
      }
    });

    // --- Vinculación de publicaciones (Fase 1: stock) ---
    // Lista los mapeos actuales con nombre de producto/variante + stock publicado.
    r.get('/integrations/ml/mappings', adminOnly, async () => {
      // Tope: tras sincronizar puede haber cientos; el detalle por producto está en Inventario.
      const maps = await prisma.variantMeliMapping.findMany({ orderBy: { createdAt: 'desc' }, take: 150 });
      const out = [];
      for (const m of maps) {
        const v = await prisma.variant.findUnique({ where: { id: m.variantId }, include: { product: true } });
        out.push({
          variantId: m.variantId,
          mlItemId: m.mlItemId,
          mlVariationId: m.mlVariationId,
          productName: v?.product?.name ?? '(?)',
          variantName: v?.name ?? '',
          barcode: v?.barcode ?? null,
          stock: await computeMlStockForVariant(m.variantId),
          lastPushAt: m.lastPushAt,
        });
      }
      return out;
    });

    // Vincula una variante (por id o por barcode) a una publicación de ML y empuja el stock.
    r.post('/integrations/ml/link', adminOnly, async (req, reply) => {
      const b = (req.body ?? {}) as { variantId?: string; barcode?: string; mlItemId?: string; mlVariationId?: string };
      const mlItemId = String(b.mlItemId ?? '').trim();
      if (!mlItemId) return reply.status(400).send({ error: 'Falta mlItemId' });
      let variantId = b.variantId;
      if (!variantId && b.barcode) {
        const v = await prisma.variant.findFirst({ where: { OR: [{ barcode: b.barcode }, { code: b.barcode }] } });
        if (!v) return reply.status(404).send({ error: 'No se encontró una variante con ese código/barcode' });
        variantId = v.id;
      }
      if (!variantId) return reply.status(400).send({ error: 'Falta variantId o barcode' });
      const variant = await prisma.variant.findUnique({ where: { id: variantId } });
      if (!variant) return reply.status(404).send({ error: 'Variante inexistente' });
      await prisma.variantMeliMapping.upsert({
        where: { variantId },
        update: { mlItemId, mlVariationId: b.mlVariationId ?? null },
        create: { variantId, mlItemId, mlVariationId: b.mlVariationId ?? null },
      });
      await ensureProductMapping(variant.productId, mlItemId);
      await enqueueSync('ml_push_stock', { variantId }); // empuja el stock ya mismo
      return { ok: true, variantId, mlItemId };
    });

    r.post('/integrations/ml/unlink', adminOnly, async (req, reply) => {
      const b = (req.body ?? {}) as { variantId?: string };
      if (!b.variantId) return reply.status(400).send({ error: 'Falta variantId' });
      const variant = await prisma.variant.findUnique({ where: { id: b.variantId }, select: { productId: true } });
      await prisma.variantMeliMapping.deleteMany({ where: { variantId: b.variantId } });
      if (variant) {
        const sibs = await prisma.variant.findMany({ where: { productId: variant.productId }, select: { id: true } });
        const left = await prisma.variantMeliMapping.count({ where: { variantId: { in: sibs.map((v) => v.id) } } });
        if (left === 0) await unlinkProduct(variant.productId);
      }
      return { ok: true };
    });

    // --- Publicar en ML (Fase 3) ---
    r.get('/integrations/ml/predict-category', adminOnly, async (req, reply) => {
      const title = String((req.query as any).title ?? '').trim();
      if (!title) return reply.status(400).send({ error: 'Falta title' });
      try { return await predictCategory(title); }
      catch (err: any) { return reply.status(502).send({ error: 'No se pudo predecir', details: err?.response?.data ?? err?.message }); }
    });

    // Despublicar: cierra TODAS las publicaciones del producto en ML (fan-out = varios items) y
    // limpia los mapeos + el flag. Deshace un publish, sea simple, con variaciones o fan-out.
    r.post('/integrations/ml/unpublish', adminOnly, async (req) => {
      const b = (req.body ?? {}) as { productId?: string; itemId?: string };
      let productId = b.productId;

      // Resolver el producto desde el item si no vino el productId (para limpiar todo su fan-out).
      if (!productId && b.itemId) {
        const vm = await prisma.variantMeliMapping.findFirst({ where: { mlItemId: b.itemId }, include: { variant: true } });
        productId = vm?.variant?.productId ?? undefined;
      }

      // Reunir todos los items a cerrar: el del body + el de ProductMeliMapping + los de cada variante.
      const itemIds = new Set<string>();
      if (b.itemId) itemIds.add(b.itemId);
      if (productId) {
        const pm = await prisma.productMeliMapping.findUnique({ where: { productId } });
        if (pm?.mlItemId) itemIds.add(pm.mlItemId);
        const variants = await prisma.variant.findMany({ where: { productId }, select: { id: true } });
        const vmaps = await prisma.variantMeliMapping.findMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
        for (const m of vmaps) if (m.mlItemId) itemIds.add(m.mlItemId);
      }

      const results: Array<{ itemId: string; closed: boolean; deleted: boolean }> = [];
      if (itemIds.size) {
        const { getMlClient } = await import('../mercadolibre/client.js');
        const ml = await getMlClient();
        for (const id of itemIds) {
          let closed = false, deleted = false;
          if (ml) {
            try {
              await ml.updateItem(id, { status: 'closed' }); closed = true;
              try { await ml.updateItem(id, { deleted: true }); deleted = true; } catch { /* cerrar alcanza */ }
            } catch { /* seguimos con la limpieza local igual */ }
          }
          results.push({ itemId: id, closed, deleted });
        }
      }

      if (productId) {
        const variants = await prisma.variant.findMany({ where: { productId }, select: { id: true } });
        await prisma.variantMeliMapping.deleteMany({ where: { variantId: { in: variants.map((v) => v.id) } } });
        await prisma.productMeliMapping.deleteMany({ where: { productId } });
        await prisma.product.update({ where: { id: productId }, data: { publishedMeli: false } }).catch(() => {});
      } else {
        for (const id of itemIds) {
          await prisma.variantMeliMapping.deleteMany({ where: { mlItemId: id } });
          await prisma.productMeliMapping.deleteMany({ where: { mlItemId: id } });
        }
      }
      return { ok: true, items: results, closed: results.filter((r2) => r2.closed).length, total: results.length };
    });

    // --- Sincronizar las publicaciones que YA existen en ML con el inventario ---
    // Plan (no escribe nada): trae las publicaciones vigentes y propone el emparejamiento.
    r.post('/integrations/ml/sync-plan', adminOnly, async (_req, reply) => {
      try {
        return await buildSyncPlan();
      } catch (err: any) {
        return reply.status(502).send({ error: 'No se pudo leer Mercado Libre', details: err?.response?.data ?? err?.message });
      }
    });

    // Aplica los vínculos confirmados (variante ↔ publicación/variación) y empuja el stock.
    r.post('/integrations/ml/sync-apply', adminOnly, async (req) => {
      const b = z.object({
        links: z.array(z.object({
          variantId: z.string(),
          mlItemId: z.string(),
          mlVariationId: z.string().nullable().optional(),
          push: z.boolean().optional(),
        })).max(2000),
      }).parse(req.body);
      return applyLinks(b.links);
    });

    // Desvincula un producto de ML sin cerrar la publicación (deja de sincronizar stock).
    r.post('/integrations/ml/unlink-product', adminOnly, async (req, reply) => {
      const b = (req.body ?? {}) as { productId?: string };
      if (!b.productId) return reply.status(400).send({ error: 'Falta productId' });
      return unlinkProduct(b.productId);
    });

    // Estado en vivo de las publicaciones de un producto (stock sistema vs stock real en ML).
    r.get('/integrations/ml/product-status/:productId', adminOnly, async (req, reply) => {
      const { productId } = req.params as { productId: string };
      try {
        return await productMlStatus(productId);
      } catch (err: any) {
        return reply.status(502).send({ error: 'No se pudo consultar ML', details: err?.response?.data ?? err?.message });
      }
    });

    // --- Condiciones de la tienda: garantía de 30 días + retiro en persona ---
    // Publicaciones vinculadas al inventario (para aplicarles las condiciones de a tandas).
    r.get('/integrations/ml/linked-items', adminOnly, async () => ({ itemIds: await linkedItemIds() }));

    // Aplica garantía + retiro en persona a una tanda de publicaciones (máx 15 por llamada).
    r.post('/integrations/ml/apply-terms', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string()).min(1).max(15) }).parse(req.body);
      const results = [];
      for (const id of b.itemIds) results.push(await applyStoreTermsToItem(id));
      return { results };
    });

    // --- Mapeo de categorías del sistema → categorías de Mercado Libre ---
    r.get('/integrations/ml/category-map', adminOnly, async () => listCategoryMap());

    r.post('/integrations/ml/category-map/:id/suggest', adminOnly, async (req, reply) => {
      const { id } = req.params as { id: string };
      try { return await suggestForCategory(id); }
      catch (err: any) {
        if (err instanceof ValidationError) throw err;
        return reply.status(502).send({ error: 'No se pudo consultar Mercado Libre', details: err?.response?.data ?? err?.message });
      }
    });

    // Sugerencias a partir de las publicaciones que el vendedor ya tiene en ML (tarda ~30 s).
    r.post('/integrations/ml/category-map/from-listings', adminOnly, async (_req, reply) => {
      try { return await suggestFromListings(); }
      catch (err: any) {
        if (err instanceof ValidationError) throw err;
        return reply.status(502).send({ error: 'No se pudo leer Mercado Libre', details: err?.response?.data ?? err?.message });
      }
    });

    // Datos con lista de valores que ML exige en una categoría (para dejarlos fijos por categoría).
    r.get('/integrations/ml/category-required/:mlCategoryId', adminOnly, async (req, reply) => {
      const { mlCategoryId } = req.params as { mlCategoryId: string };
      try { return await requiredListAttrs(mlCategoryId); }
      catch (err: any) { return reply.status(502).send({ error: 'No se pudo consultar Mercado Libre', details: err?.response?.data ?? err?.message }); }
    });

    r.put('/integrations/ml/category-map/:id/attributes', adminOnly, async (req) => {
      const { id } = req.params as { id: string };
      const b = z.object({ attributes: z.array(z.object({ id: z.string(), name: z.string().optional(), value_name: z.string() })) }).parse(req.body);
      return setCategoryDefaultAttrs(id, b.attributes);
    });

    r.put('/integrations/ml/category-map/:id', adminOnly, async (req) => {
      const { id } = req.params as { id: string };
      const b = z.object({ mlCategoryId: z.string().nullable() }).parse(req.body);
      return setCategoryMap(id, b.mlCategoryId);
    });

    r.post('/integrations/ml/publish', adminOnly, async (req, reply) => {
      const b = z.object({
        productId: z.string().optional(),
        barcode: z.string().optional(),
        categoryId: z.string().optional(),
        listingTypeId: z.string(),
        price: z.number().optional(),
        quantity: z.number().optional(),
        title: z.string().optional(),
        condition: z.string().optional(),
        familyName: z.string().optional(),
        dryRun: z.boolean().optional(),
        pictures: z.array(z.string()).optional(),
        attributes: z.array(z.object({ id: z.string(), value_name: z.string() })).optional(),
      }).parse(req.body);
      if (!b.productId && !b.barcode) return reply.status(400).send({ error: 'Falta productId o barcode' });
      try {
        const res = await publishProduct(b);
        if ((res as any).error) return reply.status(422).send(res);
        return res;
      } catch (err: any) {
        return reply.status(502).send({ error: 'publish_failed', details: err?.response?.data ?? err?.message });
      }
    });

    // --- Órdenes de ML pendientes de asignar a sucursal (Fase 2) ---
    r.get('/ml-orders', async (req) => {
      maybeReconcileMl(); // respaldo: trae las que se hayan perdido por un webhook
      const status = (req.query as any).status ?? 'pending';
      const rows = await prisma.mlOrderPending.findMany({ where: { status }, orderBy: { receivedAt: 'desc' }, take: 300 });
      const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
      // Cada ítem trae el título de Mercado Libre (en libros es el del catálogo, distinto al
      // del sistema): se le agrega cómo se llama el producto EN EL SISTEMA, su código y el
      // stock por sucursal, para poder encontrarlo y elegir de dónde sale.
      const itemIds = [...new Set(rows.flatMap((o) => (o.items as any[] || []).map((i) => String(i?.mlItemId ?? ''))).filter(Boolean))];
      const maps = itemIds.length ? await prisma.variantMeliMapping.findMany({
        where: { mlItemId: { in: itemIds } },
        select: { mlItemId: true, mlVariationId: true, variant: { select: { id: true, name: true, product: { select: { name: true, code: true, _count: { select: { variants: true } } } }, stocks: { select: { branchId: true, qty: true } } } } },
      }) : [];
      const systemOf = (i: any) => {
        const list = maps.filter((m) => m.mlItemId === String(i?.mlItemId ?? ''));
        const v = i?.mlVariationId != null ? String(i.mlVariationId) : null;
        const hit = (v && list.find((m) => m.mlVariationId === v)) || list.find((m) => !m.mlVariationId) || list[0];
        if (!hit) return null;
        const p = hit.variant.product;
        return {
          variantId: hit.variant.id, // para mostrar la foto del producto (thumbs por variante)
          name: p.name, code: p.code,
          variant: p._count.variants > 1 ? hit.variant.name : null,
          stock: Object.fromEntries(hit.variant.stocks.map((s) => [s.branchId, s.qty])),
        };
      };
      // Sin rawPayload (pesado). orderDate = fecha real de la compra; historical = anterior a
      // la conexión de la cuenta. Las más nuevas primero.
      return rows
        .map(({ rawPayload, ...o }) => {
          const orderDate = (rawPayload as any)?.date_created ?? null;
          const items = (o.items as any[] || []).map((i) => ({ ...i, system: systemOf(i) }));
          return { ...o, items, orderDate, historical: isHistoricalOrder(orderDate, integ?.connectedAt) };
        })
        .sort((a, b) => String(b.orderDate ?? b.receivedAt).localeCompare(String(a.orderDate ?? a.receivedAt)));
    });

    // Descarta una orden pendiente (no es una venta a registrar: ya se cargó por otro lado,
    // es historial, etc.). No toca stock físico; libera la reserva si la tenía.
    r.post('/ml-orders/:id/dismiss', adminOnly, async (req) => {
      const { id } = req.params as { id: string };
      const pending = await prisma.mlOrderPending.findUnique({ where: { id } });
      if (!pending) throw new ValidationError('Orden no encontrada');
      const upd = await prisma.mlOrderPending.updateMany({ where: { id, status: 'pending' }, data: { status: 'dismissed' } });
      if (upd.count !== 1) throw new ValidationError('La orden ya fue procesada');
      try {
        const { repushStockForOrderItems } = await import('../services/pendingReserve.js');
        await repushStockForOrderItems('ml', pending.items);
      } catch { /* best-effort */ }
      return { ok: true };
    });

    // Descarta de una vez todo el HISTORIAL (compras anteriores a la conexión de la cuenta)
    // que el respaldo importó como pendiente.
    // Corrección: cancelaciones web registradas como devolución del día de la cancelación →
    // se borra esa devolución y se anula la venta original (ver services/webCancel.ts).
    r.post('/web-cancel/convert-returns', adminOnly, async (req) => {
      const body = z.object({ dryRun: z.boolean().optional() }).parse(req.body ?? {});
      return convertCancelReturns({ dryRun: body.dryRun, userId: (req as any).user?.userId });
    });

    r.post('/ml-orders/dismiss-historical', adminOnly, async () => {
      const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
      const rows = await prisma.mlOrderPending.findMany({ where: { status: 'pending' }, select: { id: true, rawPayload: true } });
      const ids = rows.filter((o) => isHistoricalOrder((o.rawPayload as any)?.date_created, integ?.connectedAt)).map((o) => o.id);
      if (!ids.length) return { ok: true, dismissed: 0 };
      const upd = await prisma.mlOrderPending.updateMany({ where: { id: { in: ids }, status: 'pending' }, data: { status: 'dismissed' } });
      return { ok: true, dismissed: upd.count };
    });

    // --- Publicación masiva del stock (la lanza el admin; corre en el servidor) ---
    const massOptionsSchema = z.object({
      limit: z.number().int().positive().nullable().optional(),
      pricing: z.enum(['target', 'factor']).optional(),  // target = ganar lo mismo que en el local
      markupPct: z.number().min(0).max(200).optional(),   // recargo fijo (solo con pricing 'factor')
      minPrice: z.number().min(0).optional(),             // no publicar sueltos los más baratos
      listingTypeId: z.enum(['gold_special', 'gold_pro', 'free']).optional(),
    });
    r.get('/ml-mass/status', adminOnly, async () => massStatus());
    r.post('/ml-mass/analyze', adminOnly, async () => startAnalysis());
    r.post('/ml-mass/publish', adminOnly, async (req) => {
      const b = massOptionsSchema.parse(req.body ?? {});
      return startPublish({ limit: b.limit ?? null, pricing: b.pricing, priceFactor: 1 + (b.markupPct ?? 0) / 100, minPrice: b.minPrice, listingTypeId: b.listingTypeId });
    });
    // Programar la publicación para una hora (la lanza sola el servidor).
    r.post('/ml-mass/schedule', adminOnly, async (req) => {
      const b = massOptionsSchema.extend({ at: z.string() }).parse(req.body ?? {});
      const at = new Date(b.at);
      if (!Number.isFinite(at.getTime())) throw new ValidationError('Fecha y hora inválidas');
      return setSchedule(at, { limit: b.limit ?? null, pricing: b.pricing, priceFactor: 1 + (b.markupPct ?? 0) / 100, minPrice: b.minPrice, listingTypeId: b.listingTypeId });
    });
    r.post('/ml-mass/schedule/cancel', adminOnly, async () => cancelSchedule());
    // A qué precio saldrían algunos productos con el precio objetivo (no publica nada).
    r.get('/ml-mass/price-preview', adminOnly, async (req, reply) => {
      const q = req.query as { n?: string; minPrice?: string };
      try { return await pricePreview(Math.min(20, Math.max(1, Number(q.n) || 10)), Math.max(0, Number(q.minPrice) || 0)); }
      catch (err: any) { return reply.status(502).send({ error: 'ml_preview_failed', details: { status: err?.response?.status ?? null, message: err?.response?.data?.message ?? err?.message } }); }
    });
    r.post('/ml-mass/stop', adminOnly, async () => massStop());
    // Auditoría: estado real en ML de las publicaciones vinculadas (solo lee).
    r.post('/ml-mass/audit', adminOnly, async (req) => {
      const b = z.object({ since: z.string().optional() }).parse(req.body ?? {});
      const since = b.since ? new Date(b.since) : null;
      return startAudit(since && Number.isFinite(since.getTime()) ? since : null);
    });
    r.get('/ml-mass/audit', adminOnly, async () => auditStatus());
    r.get('/ml-mass/audit/rows', adminOnly, async (req) => auditRows((req.query as any).filter));
    // Desvincula lo que ML dio de baja para poder publicarlo de nuevo bien categorizado.
    r.post('/ml-mass/unlink-finalized', adminOnly, async () => unlinkFinalized());
    // Arreglos sobre lo publicado (a partir de la última auditoría): reactivar las pausadas por
    // fotos, pasar a su categoría las que están en "Otros", republicar las dadas de baja.
    // dryRun = solo muestra qué haría.
    r.post('/ml-mass/repair', adminOnly, async (req) => {
      const b = z.object({
        action: z.enum(['reactivate', 'recategorize', 'republish']),
        dryRun: z.boolean().optional(),
        limit: z.number().int().positive().max(5000).nullable().optional(),
        itemIds: z.array(z.string().max(30)).max(2000).optional(),
        categoryByProduct: z.record(z.string().regex(/^MLA\d+$/)).optional(),
        titleByProduct: z.record(z.string().min(5).max(60)).optional(),
        categoryByItem: z.record(z.string().regex(/^MLA\d+$/), z.string().regex(/^MLA\d+$/)).optional(),
        titleByItem: z.record(z.string().regex(/^MLA\d+$/), z.string().min(5).max(60)).optional(),
        attrsByItem: z.record(z.string().regex(/^MLA\d+$/), z.array(z.object({ id: z.string().max(60), value_name: z.string().max(200) })).max(20)).optional(),
        attrsByProduct: z.record(z.array(z.object({ id: z.string().max(60), value_name: z.string().max(200) })).max(20)).optional(),
      }).parse(req.body ?? {});
      return startRepair(b);
    });
    // Diagnóstico: la publicación tal cual la devuelve Mercado Libre (solo lee).
    r.get('/integrations/ml/item/:id/raw', adminOnly, async (req, reply) => {
      const id = String((req.params as any).id || '').toUpperCase();
      if (!/^ML[A-Z]\d+$/.test(id)) return reply.status(400).send({ error: 'id inválido' });
      try { const { requireMlClient } = await import('../mercadolibre/client.js'); return await (await requireMlClient()).getItem(id); }
      catch (err: any) { return reply.status(502).send({ error: 'ml_error', status: err?.response?.status ?? null, details: err?.response?.data ?? err?.message }); }
    });
    // Diagnóstico: calidad de la publicación según Mercado Libre (puntaje y qué le falta). Solo lee.
    r.get('/integrations/ml/item/:id/quality', adminOnly, async (req, reply) => {
      const id = String((req.params as any).id || '').toUpperCase();
      if (!/^ML[A-Z]\d+$/.test(id)) return reply.status(400).send({ error: 'id inválido' });
      try { const { requireMlClient } = await import('../mercadolibre/client.js'); return await (await requireMlClient()).itemPerformance(id); }
      catch (err: any) { return reply.status(502).send({ error: 'ml_error', status: err?.response?.status ?? null, details: err?.response?.data ?? err?.message }); }
    });
    // Categorías candidatas de ML para una lista de productos (solo lee): para elegir a mano.
    r.post('/ml-mass/category-candidates', adminOnly, async (req) => {
      const b = z.object({ productIds: z.array(z.string().max(60)).min(1).max(80) }).parse(req.body ?? {});
      const { categoryCandidates } = await import('../mercadolibre/categoryPick.js');
      const prods = await prisma.product.findMany({ where: { id: { in: b.productIds } }, select: { id: true, name: true } });
      const out: Array<{ productId: string; name: string; candidates: Array<{ categoryId: string; path: string }> }> = [];
      for (const p of prods) out.push({ productId: p.id, name: p.name, candidates: await categoryCandidates(p.name, 4) });
      return out;
    });
    // Igual, con la categoría de ML que tiene asignada cada producto y si ML sugiere "Otros".
    r.post('/ml-mass/category-info', adminOnly, async (req) => {
      const b = z.object({ productIds: z.array(z.string().max(60)).min(1).max(80), candidates: z.boolean().optional() }).parse(req.body ?? {});
      const { categoryCandidatesInfo, categoryPath } = await import('../mercadolibre/categoryPick.js');
      const { mappedMlForProduct } = await import('../mercadolibre/categoryMap.js');
      const prods = await prisma.product.findMany({ where: { id: { in: b.productIds } }, select: { id: true, name: true, brand: { select: { name: true } } } });
      const out: any[] = [];
      for (const p of prods) {
        const mapped = await mappedMlForProduct(p.id).catch(() => null);
        const info = b.candidates === false ? { topGeneric: false, candidates: [] } : await categoryCandidatesInfo(p.name, 3);
        out.push({ productId: p.id, name: p.name, brand: p.brand?.name ?? null, mappedId: mapped?.categoryId ?? null, mapped: mapped ? await categoryPath(mapped.categoryId) : null, topGeneric: info.topGeneric, candidates: info.candidates });
      }
      return out;
    });
    // Publica una lista puntual de productos con la categoría elegida a mano y/o datos fijos.
    r.post('/ml-mass/publish-chosen', adminOnly, async (req) => {
      const attr = z.object({ id: z.string().max(60), value_name: z.string().max(200) });
      const b = z.object({
        categoryByProduct: z.record(z.string().regex(/^MLA\d+$/)).optional(),
        productIds: z.array(z.string().max(60)).max(3000).optional(),
        extraAttrs: z.record(z.array(attr).max(20)).optional(),
        extraAttrsByProduct: z.record(z.array(attr).max(20)).optional(),
        minPrice: z.number().min(0).optional(),
        titleByProduct: z.record(z.string().min(5).max(60)).optional(),
        catalogByProduct: z.record(z.string().regex(/^MLA\d+$/)).optional(),
      }).parse(req.body ?? {});
      return startPublishChosen(b);
    });
    // Catálogo de Mercado Libre: relevar cuáles ya compiten / se pueden sumar, y sumarlas.
    r.post('/ml-catalog/scan', adminOnly, async () => startCatalogScan());
    r.get('/ml-catalog', adminOnly, async (req) => catalogStatus(false, (req.query as any).results === 'all'));
    // Fotos de la ficha de catalogo por codigo de barras (solo lectura, hasta 25 por pedido).
    r.post('/ml-catalog/gtin-photos', adminOnly, async (req) => {
      const b = z.object({ gtins: z.array(z.string().max(20)).min(1).max(25) }).parse(req.body ?? {});
      return gtinPhotos(b.gtins);
    });
    // Pasar publicaciones al rubro de su ficha de catálogo (publicación → ficha, elegidas a mano).
    r.post('/ml-catalog/move', adminOnly, async (req) => {
      const b = z.object({ pairs: z.record(z.string().regex(/^ML[A-Z]\d+$/), z.string().regex(/^ML[A-Z]\d+$/)), dryRun: z.boolean().optional(), limit: z.number().int().positive().max(5000).nullable().optional() }).parse(req.body ?? {});
      return startCatalogMove(b);
    });
    r.get('/ml-catalog/rows', adminOnly, async (req) => catalogRows((req.query as any).state));
    // Completar las características de las que están en catálogo con los datos de su ficha.
    r.post('/ml-catalog/attrs', adminOnly, async (req) => {
      const b = z.object({ dryRun: z.boolean().optional(), limit: z.number().int().positive().max(5000).nullable().optional(), itemIds: z.array(z.string().regex(/^MLA\d+$/)).max(5000).optional() }).parse(req.body ?? {});
      const { startCatalogAttrs } = await import('../mercadolibre/catalog.js');
      return startCatalogAttrs(b);
    });
    r.post('/ml-catalog/optin', adminOnly, async (req) => {
      const b = z.object({ limit: z.number().int().positive().max(5000).nullable().optional(), itemIds: z.array(z.string().max(30)).max(5000).optional(), matched: z.boolean().optional(), pairs: z.record(z.string().regex(/^ML[A-Z]\d+$/), z.string().regex(/^ML[A-Z]\d+$/)).optional() }).parse(req.body ?? {});
      return startCatalogOptin(b);
    });
    // Buscar por código de barras la ficha de catálogo de las que ML no asoció (solo lee).
    r.post('/ml-catalog/match', adminOnly, async (req) => {
      const b = z.object({ limit: z.number().int().positive().max(5000).nullable().optional() }).parse(req.body ?? {});
      return startCatalogMatch(b);
    });
    r.post('/ml-catalog/stop', adminOnly, async () => catalogStop());
    // Nombre de varias fichas de catálogo (solo lee): para comprobar que la ficha a la que ML
    // asoció una publicación es el mismo producto.
    r.post('/ml-catalog/products-info', adminOnly, async (req) => {
      const b = z.object({ ids: z.array(z.string().regex(/^ML[A-Z]\d+$/)).min(1).max(60) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const ml = await requireMlClient();
      const out: Array<{ id: string; name?: string; status?: string; domainId?: string; error?: string }> = [];
      for (const id of b.ids) {
        try {
          const p: any = await ml.catalogProduct(id);
          out.push({ id, name: String(p?.name ?? '').slice(0, 160), status: p?.status ? String(p.status) : undefined, domainId: p?.domain_id ? String(p.domain_id) : undefined });
        } catch (err: any) { out.push({ id, error: String(err?.response?.data?.message ?? err?.message ?? 'error').slice(0, 120) }); }
      }
      return out;
    });
    // Diagnóstico: lo que responde ML sobre la elegibilidad de una publicación (solo lee).
    r.get('/integrations/ml/item/:id/catalog', adminOnly, async (req, reply) => {
      const id = String((req.params as any).id || '').toUpperCase();
      if (!/^ML[A-Z]\d+$/.test(id)) return reply.status(400).send({ error: 'id inválido' });
      try { const { requireMlClient } = await import('../mercadolibre/client.js'); return await (await requireMlClient()).catalogEligibility(id); }
      catch (err: any) { return reply.status(502).send({ error: 'ml_error', status: err?.response?.status ?? null, details: err?.response?.data ?? err?.message }); }
    });
    // Diagnóstico: fichas del catálogo de ML para un código de barras, o una ficha por id (solo lee).
    r.get('/integrations/ml/catalog-product', adminOnly, async (req, reply) => {
      const q = req.query as { gtin?: string; id?: string; q?: string };
      try {
        const ml = await (await import('../mercadolibre/client.js')).requireMlClient();
        if (q.id) {
          const id = String(q.id).toUpperCase();
          if (!/^ML[A-Z]\d+$/.test(id)) return reply.status(400).send({ error: 'id inválido' });
          return await ml.catalogProduct(id);
        }
        // Buscar fichas por nombre (solo lee): para elegir a mano a cuál asociar un producto.
        if (q.q) {
          const text = String(q.q).trim().slice(0, 120);
          if (text.length < 3) return reply.status(400).send({ error: 'texto muy corto' });
          const res: any = await ml.productSearch({ status: 'active', site_id: 'MLA', q: text, limit: 10 });
          return { results: (res?.results ?? []).map((p: any) => ({ id: p.id, name: p.name, status: p.status, domain_id: p.domain_id, picture: p.pictures?.[0]?.url ?? null })) };
        }
        const gtin = String(q.gtin ?? '').trim();
        if (!/^\d{8,14}$/.test(gtin)) return reply.status(400).send({ error: 'código inválido' });
        const res: any = await ml.productSearch({ status: 'active', site_id: 'MLA', product_identifier: gtin });
        return { results: (res?.results ?? []).map((p: any) => ({ id: p.id, name: p.name, status: p.status, domain_id: p.domain_id })) };
      } catch (err: any) { return reply.status(502).send({ error: 'ml_error', status: err?.response?.status ?? null, details: err?.response?.data ?? err?.message }); }
    });
    r.get('/ml-mass/repair', adminOnly, async (req) => repairStatus((req.query as any).rows === '1'));
    // Corregir publicaciones que Mercado Libre pausó "para corregir" (título que no coincide con
    // la foto, portada con textos, marca): título nuevo, otra foto de portada, sacar fotos y/o
    // datos. Solo publicaciones vinculadas a un producto del sistema. ML las vuelve a revisar sola.
    r.post('/ml-mass/patch-items', adminOnly, async (req) => {
      const b = z.object({ items: z.array(z.object({
        itemId: z.string().regex(/^MLA\d+$/),
        title: z.string().min(5).max(60).optional(),
        coverIndex: z.number().int().min(0).max(20).optional(),
        dropIndexes: z.array(z.number().int().min(0).max(20)).max(20).optional(),
        attributes: z.array(z.object({ id: z.string().max(60), value_name: z.string().max(200) })).max(20).optional(),
        description: z.string().min(10).max(5000).optional(),
        // Reemplazar TODAS las fotos por estas (solo fotos que ya están en Mercado Libre, p. ej.
        // las de la ficha de catálogo del mismo código de barras). La primera queda de portada.
        // Pasarla a otra categoría (cuando ML la frenó porque la foto "no se relaciona" con el rubro).
        categoryId: z.string().regex(/^MLA\d+$/).optional(),
        pictureUrls: z.array(z.string().regex(/^https:\/\/http2\.mlstatic\.com\/[\w\-./]+$/)).min(1).max(10).optional(),
      })).min(1).max(50) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const { mlErrorText } = await import('../mercadolibre/repairPure.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      for (const x of b.items) {
        const linked = await prisma.variantMeliMapping.count({ where: { mlItemId: x.itemId } });
        if (!linked) { out.push({ itemId: x.itemId, ok: false, detail: 'No está vinculada a un producto del sistema' }); continue; }
        try {
          const it: any = await ml.getItem(x.itemId);
          const body: any = {};
          // En las publicaciones con family_name (modelo nuevo de ML) el título sale de ahí.
          // (se cambia por su recurso propio; PUT /items lo rechaza).
          let famChanged = false;
          if (x.title && x.title !== it.title) { if (it.family_name) { if (x.title !== it.family_name) { await ml.setFamilyName(x.itemId, x.title); famChanged = true; } } else body.title = x.title; }
          const pics: any[] = Array.isArray(it.pictures) ? it.pictures : [];
          if (pics.length && (x.coverIndex != null || x.dropIndexes?.length)) {
            const drop = new Set(x.dropIndexes ?? []);
            let order = pics.map((p, i) => ({ p, i })).filter((o) => !drop.has(o.i));
            if (x.coverIndex != null) order = [...order.filter((o) => o.i === x.coverIndex), ...order.filter((o) => o.i !== x.coverIndex)];
            if (!order.length) throw new Error('No puede quedar sin fotos');
            body.pictures = order.map((o) => ({ id: o.p.id }));
          }
          if (x.categoryId && x.categoryId !== it.category_id) body.category_id = x.categoryId;
          if (x.pictureUrls?.length) body.pictures = x.pictureUrls.map((source) => ({ source }));
          if (x.attributes?.length) body.attributes = x.attributes;
          // Descripción propia para Mercado Libre (texto plano), distinta de la del sistema.
          let descChanged = false;
          if (x.description) {
            try { await ml.replaceItemDescription(x.itemId, x.description); }
            catch { await ml.setItemDescription(x.itemId, x.description); }
            descChanged = true;
          }
          if (!Object.keys(body).length && !famChanged) { out.push({ itemId: x.itemId, ok: true, detail: descChanged ? 'Cambiado: descripción' : 'Sin cambios' }); continue; }
          if (Object.keys(body).length) await ml.updateItem(x.itemId, body);
          const after: any = await ml.getItem(x.itemId).catch(() => null);
          out.push({ itemId: x.itemId, ok: true, detail: `Cambiado: ${[...(famChanged ? ['título'] : []), ...Object.keys(body)].join(', ')}`, status: after?.status ?? null, sub: after?.sub_status ?? null, title: after?.title ?? null });
        } catch (err: any) {
          out.push({ itemId: x.itemId, ok: false, detail: mlErrorText(err).slice(0, 300) });
        }
      }
      return out;
    });
    // Leer el estado de varias publicaciones (de a una: ML rechaza la lectura en lote para esta app).
    // Solo lectura: estado, stock, si es copia de catálogo, ficha y "user product" (las publicaciones
    // con el mismo user product comparten stock: la original y su copia de catálogo).
    r.post('/ml-mass/items-state', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(100) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      let next = 0;
      const worker = async () => {
        while (next < b.itemIds.length) {
          const id = b.itemIds[next++];
          try {
            const it: any = await ml.getItem(id);
            out.push({ itemId: id, status: it?.status ?? null, qty: Number(it?.available_quantity) || 0, sold: Number(it?.sold_quantity) || 0,
              title: it?.title ?? null, catalogListing: !!it?.catalog_listing, catalogProductId: it?.catalog_product_id ?? null,
              userProductId: it?.user_product_id ?? null, price: it?.price ?? null, dateCreated: it?.date_created ?? null, permalink: it?.permalink ?? null,
              gtin: (it?.attributes || []).find((a: any) => a.id === 'GTIN')?.value_name ?? null });
          } catch (err: any) { out.push({ itemId: id, error: String(err?.response?.data?.message ?? err?.message ?? 'error').slice(0, 200) }); }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      return out;
    });

    // Cerrar publicaciones SIN borrarlas del panel de ML y sin tocar vínculos de otras publicaciones.
    // Para publicaciones sueltas (no vinculadas) o copias de catálogo que el sistema no conoce.
    // Si la publicación está vinculada a un producto, se rechaza: para esas está "Cerrar publicación".
    r.post('/ml-mass/close-items', adminOnly, async (req) => {
      // pause: true = pausar (se puede reactivar) en vez de cerrar.
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(50), pause: z.boolean().optional() }).parse(req.body ?? {});
      const target = b.pause ? 'paused' : 'closed';
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      for (const id of b.itemIds) {
        const linked = await prisma.variantMeliMapping.count({ where: { mlItemId: id } });
        // Pausar una vinculada no rompe nada (el vínculo y el stock siguen; el envío de stock no la
        // reactiva). Cerrarla sí: eso va por "Cerrar publicación" desde Inventario.
        if (linked && !b.pause) { out.push({ itemId: id, ok: false, detail: 'Está vinculada a un producto: usar Cerrar publicación desde Inventario' }); continue; }
        try {
          await ml.updateItem(id, { status: target });
          const after: any = await ml.getItem(id).catch(() => null);
          out.push({ itemId: id, ok: after?.status === target, status: after?.status ?? null });
        } catch (err: any) { out.push({ itemId: id, ok: false, detail: String(err?.response?.data?.message ?? err?.message ?? 'error').slice(0, 300) }); }
      }
      return out;
    });

    // Eliminar del panel de ML publicaciones viejas que ML finalizó y que ya NO están vinculadas a
    // ningún producto del sistema (fueron reemplazadas por una publicación nueva). Solo toca las
    // que están 'closed'; nunca una activa, pausada, en revisión o vinculada. dryRun no borra.
    r.post('/ml-mass/delete-dead', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(40), dryRun: z.boolean().optional() }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const { mlErrorText } = await import('../mercadolibre/repairPure.js');
      const ml = await requireMlClient();
      const out: Array<{ itemId: string; result: 'deleted' | 'preview' | 'skipped' | 'failed'; detail: string; title?: string }> = [];
      for (const itemId of b.itemIds) {
        try {
          const linked = (await prisma.variantMeliMapping.count({ where: { mlItemId: itemId } })) + (await prisma.productMeliMapping.count({ where: { mlItemId: itemId } }));
          if (linked) { out.push({ itemId, result: 'skipped', detail: 'Está vinculada a un producto del sistema' }); continue; }
          const it: any = await ml.getItem(itemId);
          const title = String(it?.title ?? '');
          if (it?.deleted) { out.push({ itemId, result: 'skipped', detail: 'Ya estaba eliminada', title }); continue; }
          if (it?.status !== 'closed') { out.push({ itemId, result: 'skipped', detail: `Estado ${it?.status}: no se toca`, title }); continue; }
          if (b.dryRun) { out.push({ itemId, result: 'preview', detail: 'Se eliminaría', title }); continue; }
          await ml.updateItem(itemId, { deleted: true });
          out.push({ itemId, result: 'deleted', detail: 'Eliminada', title });
        } catch (err: any) {
          out.push({ itemId, result: 'failed', detail: mlErrorText(err).slice(0, 200) });
        }
      }
      return out;
    });
    // Qué categoría le asigna Mercado Libre a cada título (su clasificador). Sirve para probar un
    // título antes de publicar: si ML lo manda a otra categoría, la puede dar de baja. Solo lee.
    r.post('/ml-mass/predict-titles', adminOnly, async (req) => {
      const b = z.object({ titles: z.array(z.string().min(2).max(60)).min(1).max(60) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const { categoryPath } = await import('../mercadolibre/categoryPick.js');
      const ml = await requireMlClient();
      const out: Array<{ title: string; preds: Array<{ categoryId: string; domainId: string | null; path: string }> }> = [];
      for (const t of b.titles) {
        let preds: any[] = [];
        try { const res = await ml.predictCategory('MLA', t, 3); preds = Array.isArray(res) ? res : []; } catch { preds = []; }
        const list = [];
        for (const p of preds.slice(0, 3)) {
          const id = String(p?.category_id ?? '');
          if (id) list.push({ categoryId: id, domainId: p?.domain_id ? String(p.domain_id) : null, path: await categoryPath(id) });
        }
        out.push({ title: t, preds: list });
      }
      return out;
    });
    r.post('/ml-mass/repair/stop', adminOnly, async () => repairStop());
    // Simulador de ganancia: muestra de productos sin publicar con la comisión real de ML.
    r.get('/ml-mass/profit-sample', adminOnly, async (req, reply) => {
      const q = req.query as { n?: string; markupPct?: string; logistic?: string };
      try {
        return await profitSample({ n: q.n ? Number(q.n) : undefined, markupPct: q.markupPct ? Number(q.markupPct) : 0, logistic: q.logistic });
      } catch (err: any) {
        if (err instanceof ValidationError) throw err;
        return reply.status(502).send({ error: 'ml_profit_failed', details: { status: err?.response?.status ?? null, message: err?.response?.data?.message ?? err?.message } });
      }
    });
    r.get('/ml-mass/list/:name', adminOnly, async (req) => {
      const { name } = req.params as { name: string };
      if (!['ready', 'on_ml', 'no_picture', 'no_price', 'failed', 'partial', 'published', 'below_min'].includes(name)) throw new ValidationError('Listado desconocido');
      return massList(name);
    });

    // --- Envíos Flex: cómo está configurado en Mercado Libre (SOLO LECTURA) ---
    // Horario de corte y franja de entrega por día. No cambia nada en ML.
    r.get('/integrations/ml/flex', adminOnly, async (_req, reply) => {
      const { getMlClient } = await import('../mercadolibre/client.js');
      const ml = await getMlClient();
      const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
      if (!ml || !integ?.mlUserId) return reply.status(409).send({ error: 'Mercado Libre no está conectado' });
      const fail = (err: any) => ({ status: err?.response?.status ?? null, message: err?.response?.data?.message ?? err?.message ?? 'Error de Mercado Libre' });
      let subs: any[];
      try {
        const res = await ml.flexSubscriptions('MLA', integ.mlUserId);
        subs = Array.isArray(res) ? res : [];
      } catch (err: any) {
        // 404 = la cuenta no tiene Flex activado.
        if (err?.response?.status === 404) return { subscribed: false, services: [] };
        return reply.status(502).send({ error: 'ml_flex_failed', details: fail(err) });
      }
      const services = await Promise.all(subs.map(async (s) => {
        const set = s?.configuration?.set ?? {};
        const out: any = {
          serviceId: s?.service_id ?? null,
          mode: s?.mode ?? null,
          status: s?.status ?? null,
          origin: s?.origin ? { address: s.origin.address_line ?? null, city: s.origin.city?.name ?? null, zip: s.origin.zip_code ?? null } : null,
          deliveryRangesMode: set.delivery_ranges ?? null,
          cutoffByZone: !!set?.coverage?.capabilities?.cutoff_by_zone,
          coverageType: set?.coverage?.type ?? null,
          holidays: set.holidays ?? null,
        };
        if (s?.service_id == null) return out;
        try {
          const dr: any = await ml.flexDeliveryRanges('MLA', integ.mlUserId!, s.service_id);
          out.deliveryWindow = dr?.delivery_window ?? null;
          out.schedule = flexSchedule(dr?.delivery_ranges);
          out.isDowngraded = !!dr?.is_downgraded;
          out.hasExtendedRange = !!dr?.has_extended_range;
          out.cutoffLimits = dr?.availables?.cutoffs?.global ?? null;
          out.rawRanges = dr?.delivery_ranges ?? null;
        } catch (err: any) { out.rangesError = fail(err); }
        // Zonas de cobertura (cuáles tiene habilitadas el vendedor). Solo lectura.
        try { out.zones = await ml.flexZones('MLA', integ.mlUserId!, s.service_id); }
        catch (err: any) { out.zonesError = fail(err); }
        return out;
      }));
      return { subscribed: services.length > 0, services };
    });

    // Flex: prender o apagar UN día (franja de entrega, corte y cupo). Los otros días y las zonas
    // no se tocan: se relee la configuración de ML y se manda completa con ese día cambiado.
    r.post('/integrations/ml/flex/day', adminOnly, async (req, reply) => {
      const b = z.object({
        day: z.enum(['week', 'saturday', 'sunday']),
        off: z.boolean().optional(),
        from: z.number().int().min(0).max(23).optional(),
        to: z.number().int().min(1).max(24).optional(),
        cutoff: z.number().int().min(0).max(23).optional(),
        capacity: z.number().int().positive().max(5000).optional(),
        dryRun: z.boolean().optional(),
      }).parse(req.body ?? {});
      const { getMlClient } = await import('../mercadolibre/client.js');
      const ml = await getMlClient();
      const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
      if (!ml || !integ?.mlUserId) return reply.status(409).send({ error: 'Mercado Libre no está conectado' });
      const subs: any = await ml.flexSubscriptions('MLA', integ.mlUserId);
      const svc = (Array.isArray(subs) ? subs : []).find((s: any) => s?.mode === 'FLEX' && s?.service_id != null);
      if (!svc) throw new ValidationError('La cuenta no tiene Envíos Flex activo');
      const cur: any = await ml.flexDeliveryRanges('MLA', integ.mlUserId, svc.service_id);
      if (cur?.has_extended_range) throw new ValidationError('La cuenta tiene un rango extendido de entrega: Mercado Libre no deja cambiarlo desde acá');
      const byZone = !!svc?.configuration?.set?.coverage?.capabilities?.cutoff_by_zone;
      const ranges: Record<string, any[]> = {};
      for (const d of ['week', 'saturday', 'sunday']) if (Array.isArray(cur?.delivery_ranges?.[d]) && cur.delivery_ranges[d].length) ranges[d] = cur.delivery_ranges[d];
      if (b.off) delete ranges[b.day];
      else {
        if (b.from == null || b.to == null || b.capacity == null) throw new ValidationError('Faltan la franja (desde, hasta) o el cupo');
        if (b.to <= b.from) throw new ValidationError('La franja termina antes de empezar');
        if (!byZone && b.cutoff == null) throw new ValidationError('Falta el horario de corte');
        const r: any = { capacity: b.capacity, from: b.from, to: b.to };
        if (!byZone) r.cutoff = b.cutoff;
        ranges[b.day] = [r];
      }
      if (!Object.keys(ranges).length) throw new ValidationError('No puede quedar Flex sin ningún día');
      const body = { delivery_window: cur?.delivery_window ?? 'same_day', delivery_ranges: ranges };
      if (b.dryRun) return { dryRun: true, serviceId: svc.service_id, before: cur?.delivery_ranges ?? null, send: body, available: cur?.availables ?? null };
      try { await ml.flexSetDeliveryRanges('MLA', integ.mlUserId, svc.service_id, body); }
      catch (err: any) { return reply.status(502).send({ error: 'ml_flex_failed', status: err?.response?.status ?? null, details: err?.response?.data ?? err?.message ?? null, sent: body }); }
      const after: any = await ml.flexDeliveryRanges('MLA', integ.mlUserId, svc.service_id);
      return { ok: true, before: cur?.delivery_ranges ?? null, after: after?.delivery_ranges ?? null, schedule: flexSchedule(after?.delivery_ranges) };
    });

    // Flex: dejar habilitadas EXACTAMENTE estas zonas de cobertura (no toca días ni horarios).
    r.post('/integrations/ml/flex/zones', adminOnly, async (req, reply) => {
      const b = z.object({ zones: z.array(z.string().regex(/^[A-Za-z0-9_]+$/)).min(1).max(60), dryRun: z.boolean().optional() }).parse(req.body ?? {});
      const { setFlexZones } = await import('../mercadolibre/flexPlan.js');
      try { return await setFlexZones(b.zones, !!b.dryRun); }
      catch (err: any) {
        if (err instanceof ValidationError || !err?.response) throw err;
        return reply.status(502).send({ error: 'ml_flex_failed', status: err.response.status ?? null, details: err.response.data ?? null });
      }
    });
    // Flex: cambio PROGRAMADO (zonas que tienen que quedar y/o un día a apagar). Lo hace el
    // servidor a esa hora, aunque no haya nadie con el sistema abierto.
    r.get('/integrations/ml/flex/plan', adminOnly, async () => {
      const { getFlexPlan } = await import('../mercadolibre/flexPlan.js');
      return { plan: await getFlexPlan() };
    });
    r.post('/integrations/ml/flex/plan', adminOnly, async (req) => {
      const b = z.object({
        at: z.string().datetime({ offset: true }),
        zones: z.array(z.string().regex(/^[A-Za-z0-9_]+$/)).min(1).max(60).optional(),
        dayOff: z.enum(['week', 'saturday', 'sunday']).optional(),
      }).parse(req.body ?? {});
      const { setFlexPlan } = await import('../mercadolibre/flexPlan.js');
      return { ok: true, plan: await setFlexPlan(new Date(b.at), { zones: b.zones, dayOff: b.dayOff }) };
    });
    r.delete('/integrations/ml/flex/plan', adminOnly, async () => {
      const { cancelFlexPlan } = await import('../mercadolibre/flexPlan.js');
      return { ok: true, plan: await cancelFlexPlan() };
    });

    // Flex por publicación: consultar si lo ofrece o activarlo (de a 40). Lo pide el vendedor.
    r.post('/ml-mass/flex-items', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(40), action: z.enum(['status', 'on']) }).parse(req.body ?? {});
      const { flexItems } = await import('../mercadolibre/installments.js');
      return flexItems(b.itemIds, b.action);
    });
    // Título y foto de portada de publicaciones propias, para revisar a simple vista que cada
    // producto esté vinculado a la publicación correcta (SOLO LECTURA).
    r.post('/ml-mass/items-brief', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(200) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      for (let i = 0; i < b.itemIds.length; i += 20) {
        const chunk = b.itemIds.slice(i, i + 20);
        try {
          const res: any = await ml.getItemsMulti(chunk, 'id,title,thumbnail,secure_thumbnail,permalink,status,catalog_listing,catalog_product_id,attributes');
          for (const e of Array.isArray(res) ? res : []) {
            const it = e?.body;
            if (e?.code !== 200 || !it?.id) { out.push({ itemId: it?.id ?? null, error: String(e?.code ?? '') }); continue; }
            const attr = (id: string) => (Array.isArray(it.attributes) ? it.attributes : []).find((a: any) => a?.id === id)?.value_name ?? null;
            out.push({
              itemId: it.id, title: it.title ?? '', status: it.status ?? '', permalink: it.permalink ?? null,
              thumbnail: String(it.secure_thumbnail ?? it.thumbnail ?? '').replace(/^http:\/\//i, 'https://') || null,
              catalogListing: !!it.catalog_listing, catalogProductId: it.catalog_product_id ?? null,
              gtin: attr('GTIN'), brand: attr('BRAND'),
            });
          }
        } catch (err: any) {
          for (const id of chunk) out.push({ itemId: id, error: String(err?.response?.status ?? err?.message ?? '') });
        }
      }
      return out;
    });
    // Visitas de publicaciones propias en los últimos días (SOLO LECTURA).
    r.post('/ml-mass/visits', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(40), days: z.number().int().min(1).max(150).optional() }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      for (const itemId of b.itemIds) {
        try { const v: any = await ml.itemVisits(itemId, b.days ?? 30); out.push({ itemId, visits: Number(v?.total_visits) || 0 }); }
        catch (err: any) { out.push({ itemId, visits: null, error: String(err?.response?.status ?? err?.message ?? '') }); }
      }
      return out;
    });
    // Por qué Mercado Libre frenó una publicación y qué pide para reactivarla (SOLO LECTURA).
    r.post('/ml-mass/moderations', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(40) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const { mlErrorText } = await import('../mercadolibre/repairPure.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      for (const itemId of b.itemIds) {
        try {
          const res: any = await ml.lastModeration(itemId);
          const list: any[] = Array.isArray(res) ? res : res ? [res] : [];
          out.push({ itemId, moderations: list.map((m) => ({
            name: m?.name ?? null, date: m?.date_created ?? null,
            evidences: (m?.evidences ?? []).map((e: any) => ({ section: e?.section_name ?? null, text: e?.text_matched ?? null })),
            reason: (m?.wordings ?? []).filter((w: any) => w?.type === 'REASON').map((w: any) => String(w.value)).join(' '),
            remedy: (m?.wordings ?? []).filter((w: any) => w?.type === 'REMEDY').map((w: any) => String(w.value)).join(' '),
          })) });
        } catch (err: any) { out.push({ itemId, error: `${err?.response?.status ?? ''} ${mlErrorText(err)}`.trim().slice(0, 200) }); }
      }
      return out;
    });
    // Cuotas: cuánto cobra ML hoy y cuánto cobraría con cada opción de cuotas (SOLO LECTURA).
    r.post('/ml-mass/installments-quote', adminOnly, async (req) => {
      const b = z.object({ itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(25) }).parse(req.body ?? {});
      const { installmentsQuote } = await import('../mercadolibre/installments.js');
      return installmentsQuote(b.itemIds);
    });

    // Cuotas: APLICAR una opción a las publicaciones vinculadas (cambia la comisión por venta).
    // Sin itemIds = todas, y además fija cómo salen las publicaciones nuevas. Corre en el servidor.
    r.post('/ml-mass/installments-apply', adminOnly, async (req) => {
      const b = z.object({
        target: z.enum(['x3', 'sin']),
        itemIds: z.array(z.string().regex(/^MLA\d+$/)).min(1).max(200).optional(),
        limit: z.number().int().min(1).max(20000).optional(),
      }).parse(req.body ?? {});
      const { startInstallmentsApply } = await import('../mercadolibre/installmentsApply.js');
      return startInstallmentsApply(b);
    });
    r.get('/ml-mass/installments-apply', adminOnly, async (req) => {
      const { installmentsApplyStatus } = await import('../mercadolibre/installmentsApply.js');
      return installmentsApplyStatus((req.query as any).rows === '1');
    });
    r.post('/ml-mass/installments-apply/stop', adminOnly, async () => {
      const { stopInstallmentsApply } = await import('../mercadolibre/installmentsApply.js');
      return stopInstallmentsApply();
    });

    // --- Preguntas de compradores: se leen en vivo de ML y se responden desde el sistema ---
    const mlError = (err: any) => {
      const d = err?.response?.data;
      return { status: err?.response?.status ?? null, code: d?.error ?? null, message: d?.message ?? err?.message ?? 'Error de Mercado Libre' };
    };

    r.get('/ml-questions', async (req, reply) => {
      const status = String((req.query as any).status ?? 'UNANSWERED').toUpperCase() === 'ANSWERED' ? 'ANSWERED' : 'UNANSWERED';
      try {
        return await listQuestions(status);
      } catch (err: any) {
        if (err instanceof ValidationError) throw err;
        return reply.status(502).send({ error: 'ml_questions_failed', details: mlError(err) });
      }
    });

    r.get('/ml-questions/count', async () => {
      try { return { count: await countUnanswered() }; } catch { return { count: 0 }; }
    });

    r.post('/ml-questions/:id/answer', async (req, reply) => {
      const { id } = req.params as { id: string };
      const { text } = z.object({ text: z.string() }).parse(req.body);
      try {
        return await answerQuestion(id, text);
      } catch (err: any) {
        if (err instanceof ValidationError) throw err;
        return reply.status(502).send({ error: 'ml_answer_failed', details: mlError(err) });
      }
    });

    // Elimina en ML preguntas sin responder (una o todas las que se ven en pantalla). Se
    // mandan los ids que el operador tiene a la vista: no se borra nada que no haya visto.
    r.post('/ml-questions/delete', adminOnly, async (req, reply) => {
      const { ids } = z.object({ ids: z.array(z.string().regex(/^\d+$/)).min(1).max(50) }).parse(req.body ?? {});
      try {
        return await deleteQuestions(ids);
      } catch (err: any) {
        if (err instanceof ValidationError) throw err;
        return reply.status(502).send({ error: 'ml_question_delete_failed', details: mlError(err) });
      }
    });

    // "Ya las cobré: empezar desde ahora". Fija el corte en este momento y descarta TODO lo
    // pendiente: lo pagado antes del corte no vuelve a entrar (ni por aviso ni por el respaldo).
    // No registra ventas ni toca el stock físico; libera la reserva de esas unidades.
    r.post('/ml-orders/start-now', adminOnly, async () => {
      const now = new Date();
      await prisma.integration.update({ where: { provider: 'mercadolibre' }, data: { ordersFrom: now } });
      const rows = await prisma.mlOrderPending.findMany({ where: { status: 'pending' }, select: { id: true, items: true } });
      const upd = await prisma.mlOrderPending.updateMany({ where: { id: { in: rows.map((o) => o.id) }, status: 'pending' }, data: { status: 'dismissed' } });
      try {
        const { repushStockForOrderItems } = await import('../services/pendingReserve.js');
        await repushStockForOrderItems('ml', rows.flatMap((o) => (Array.isArray(o.items) ? (o.items as any[]) : [])));
      } catch { /* best-effort */ }
      return { ok: true, dismissed: upd.count, ordersFrom: now.toISOString() };
    });

    // --- Cancelaciones de ventas online a decidir: Mercado Libre y Tienda Nube (el stock no
    // vuelve solo). Las rutas se llaman "ml-cancels" porque nacieron solo para Mercado Libre. ---
    r.get('/ml-cancels', adminOnly, async (req) => {
      const { listCancelReviews } = await import('../services/mlCancelReview.js');
      return listCancelReviews((req.query as any).status === 'done' ? 'done' : 'pending');
    });
    r.get('/ml-cancels/count', adminOnly, async () => {
      const { countPendingCancelReviews } = await import('../services/mlCancelReview.js');
      return { count: await countPendingCancelReviews() };
    });
    r.post('/ml-cancels/:id/decide', adminOnly, async (req) => {
      const { id } = req.params as { id: string };
      // Solo se marca lo que VOLVIÓ al stock (restoreQty ≥ 1).
      const b = z.object({ lineId: z.string().max(30), restoreQty: z.number().int().min(1).max(100000) }).passthrough().parse(req.body ?? {});
      const { decideCancelLine } = await import('../services/mlCancelReview.js');
      const r2 = await decideCancelLine(id, b.lineId, { restoreQty: b.restoreQty }, { userId: (req as any).user?.userId });
      return { ok: true, applied: r2.applied, open: r2.open, status: r2.review.status };
    });

    // Costos REALES de ventas de Mercado Libre ya registradas (solo lee): comisión que figura
    // hoy en la orden (sale_fee por unidad × cantidad) y lo que el vendedor pagó de envío.
    // Hasta 30 órdenes por pedido (2 consultas a ML por orden).
    r.post('/ml-orders/costs', adminOnly, async (req) => {
      const b = z.object({ mlOrderIds: z.array(z.string().regex(/^\d+$/)).min(1).max(30) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const { fetchMlOrderCosts } = await import('../mercadolibre/saleCosts.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      let i = 0;
      const worker = async () => {
        while (i < b.mlOrderIds.length) {
          const id = b.mlOrderIds[i++];
          try { const c = await fetchMlOrderCosts(ml, id); out.push({ ...c, saleFee: c.commission }); }
          catch (e: any) { out.push({ mlOrderId: id, error: String(e?.response?.status ?? e?.message ?? 'error') }); }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      return out;
    });
    // Corrige el costo guardado en ventas de Mercado Libre ya registradas: lo relee de ML
    // (comisión + envío a cargo) y lo deja en el pago de la venta. No toca stock, caja ni total.
    r.post('/ml-orders/refresh-costs', adminOnly, async (req) => {
      const b = z.object({ mlOrderIds: z.array(z.string().regex(/^\d+$/)).min(1).max(30) }).parse(req.body ?? {});
      const { requireMlClient } = await import('../mercadolibre/client.js');
      const { refreshMlSaleCost } = await import('../mercadolibre/saleCosts.js');
      const ml = await requireMlClient();
      const out: any[] = [];
      let i = 0;
      const worker = async () => {
        while (i < b.mlOrderIds.length) {
          const id = b.mlOrderIds[i++];
          try { out.push(await refreshMlSaleCost(id, ml)); }
          catch (e: any) { out.push({ mlOrderId: id, error: String(e?.response?.status ?? e?.message ?? 'error') }); }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      return out;
    });

    r.get('/ml-orders/pending-count', async () => {
      maybeReconcileMl(); // respaldo: el poll del menú también recupera webhooks perdidos
      const count = await prisma.mlOrderPending.count({ where: { status: 'pending' } });
      return { count };
    });

    // Diagnóstico (solo lee): a qué producto del sistema corresponde cada ítem de la orden.
    r.get('/ml-orders/:id/check', async (req) => {
      const { id } = req.params as { id: string };
      const pending = await prisma.mlOrderPending.findUnique({ where: { id } });
      if (!pending) throw new ValidationError('Orden pendiente no encontrada');
      const out: any[] = [];
      for (const it of pending.items as any[]) {
        const hit = await resolveOrderItem(String(it.mlItemId), it.mlVariationId != null ? String(it.mlVariationId) : null);
        const v = hit ? await prisma.variant.findUnique({ where: { id: hit.variantId }, select: { name: true, product: { select: { name: true, code: true } } } }) : null;
        out.push({ title: it.title, mlItemId: it.mlItemId, resolved: !!hit, via: hit?.via ?? null, product: v?.product?.name ?? null, code: v?.product?.code ?? null });
      }
      return { items: out };
    });

    // Asigna una orden de ML a una sucursal = la confirma como venta (con el costo MP real).
    // Espejo de /tn-orders/:id/assign.
    r.post('/ml-orders/:id/assign', async (req) => {
      const { id } = req.params as { id: string };
      const body = z.object({ branchId: z.string(), allowNegative: z.boolean().optional() }).parse(req.body);
      const pending = await prisma.mlOrderPending.findUnique({ where: { id } });
      if (!pending) throw new ValidationError('Orden pendiente no encontrada');
      if (pending.status !== 'pending') throw new ValidationError('La orden ya fue procesada');

      // Mapear items ML → variantes locales
      const items = pending.items as any[];
      const saleItems: Array<{ variantId: string; qty: number; unitPrice: number }> = [];
      const missing: any[] = [];
      for (const it of items) {
        // Vinculada directo, o vendida por la publicación de catálogo sincronizada con la nuestra.
        const variantId = (await resolveOrderItem(String(it.mlItemId), it.mlVariationId != null ? String(it.mlVariationId) : null))?.variantId ?? null;
        if (!variantId) { missing.push(it); continue; }
        saleItems.push({ variantId, qty: Math.round(Number(it.qty)) || 0, unitPrice: Number(it.unitPrice) || 0 });
      }
      if (missing.length > 0) return { error: 'unmapped_items', missing };

      // La venta toma el subtotal de PRODUCTOS (no el total de la orden, que puede incluir envío).
      const saleAmount = round2(saleItems.reduce((s, it) => s + it.qty * it.unitPrice, 0));

      // Cliente por email si vino (ML rara vez lo expone).
      let customerId: string | null = null;
      if (pending.customerEmail) {
        const c = await prisma.customer.findFirst({ where: { email: pending.customerEmail } });
        customerId = c?.id ?? null;
      }

      // Claim atómico pending→assigning: si dos asignaciones llegan a la vez, solo una gana.
      const claim = await prisma.mlOrderPending.updateMany({ where: { id, status: 'pending' }, data: { status: 'assigning' } });
      if (claim.count !== 1) throw new ValidationError('La orden ya fue asignada o está en proceso');

      // Costo real de Mercado Libre (comisión + envío a cargo), leído AHORA de ML y guardado en
      // el pago. Si ML no responde, respaldo con la copia de la orden (solo comisión).
      const { mlCostMetaForOrder, scheduleMlCostRefresh } = await import('../mercadolibre/saleCosts.js');
      let mlCostMeta: any = await mlCostMetaForOrder(pending.mlOrderId, saleAmount, new Date());
      if (!mlCostMeta) { try { mlCostMeta = await buildCostMetaForMl(pending.rawPayload as any, saleAmount, new Date()); } catch { mlCostMeta = null; } }

      let sale;
      try {
        sale = await confirmSale(
          {
            branchId: body.branchId,
            customerId,
            items: saleItems,
            payments: [{ methodId: 'mercadolibre', methodName: 'Mercado Libre', amount: saleAmount, costMeta: mlCostMeta }],
            source: 'ml',
            offlineId: `ml_${pending.mlOrderId}`, // idempotencia: no duplica la venta
          },
          { userId: (req as any).user?.userId, allowNegative: body.allowNegative },
        );
      } catch (e) {
        await prisma.mlOrderPending.updateMany({ where: { id, status: 'assigning' }, data: { status: 'pending' } });
        throw e;
      }

      await prisma.mlOrderPending.update({
        where: { id },
        data: { status: 'assigned', assignedBranchId: body.branchId, assignedSaleId: sale.id, assignedAt: new Date() },
      });
      // La reserva de la pendiente se libera recién ahora: re-publicar el stock ya final.
      try {
        const { repushStockForOrderItems } = await import('../services/pendingReserve.js');
        await repushStockForOrderItems('ml', pending.items);
      } catch { /* best-effort */ }
      // Un día después se relee el costo, por si la comisión o el envío llegaron más tarde.
      await scheduleMlCostRefresh(pending.mlOrderId).catch(() => {});
      return { ok: true, saleId: sale.id };
    });
  });
}
