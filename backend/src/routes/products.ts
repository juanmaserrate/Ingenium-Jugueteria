import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth/jwt.js';
import {
  listProducts,
  listProductChanges,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
  findByBarcode,
  bulkCreateProducts,
  bulkAssignProducts,
  bulkRenameProducts,
  previewBulkCost,
  applyBulkCost,
} from '../services/products.js';

const variantSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  attributes: z.record(z.string()).optional(),
  code: z.string().nullable().optional(),
  barcode: z.string().nullable().optional(),
  priceOverride: z.number().nullable().optional(),
  costOverride: z.number().nullable().optional(),
  isDefault: z.boolean().optional(),
  stocks: z.array(z.object({ branchId: z.string(), qty: z.number().int() })).optional(),
});

const productSchema = z.object({
  id: z.string().optional(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  cost: z.number().optional(),
  marginPct: z.number().optional(),
  price: z.number().optional(),
  // Campos extendidos para Tienda Nube
  promotionalPrice: z.number().nullable().optional(),
  weight: z.number().nullable().optional(),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
  depth: z.number().nullable().optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  handle: z.string().nullable().optional(),
  videoUrl: z.string().nullable().optional(),
  tnCategoryIds: z.array(z.union([z.number(), z.string()])).optional(),
  categoryId: z.string().nullable().optional(),
  subcategoryId: z.string().nullable().optional(),
  brandId: z.string().nullable().optional(),
  supplierId: z.string().nullable().optional(),
  publishedTn: z.boolean().optional(),
  publishedMeli: z.boolean().optional(),
  active: z.boolean().optional(),
  variants: z.array(variantSchema).optional(),
});

export async function productsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.get('/products', async () => listProducts());

  // App "Precios" del celular: precio (el mismo del POS) y stock por sucursal de un código escaneado.
  app.get('/price-check/:code', async (req) => {
    const { code } = z.object({ code: z.string().min(1).max(64) }).parse(req.params);
    const { priceCheck } = await import('../services/priceCheck.js');
    return priceCheck(code);
  });

  // Listado incremental: todo (sin since) o solo lo que cambió desde la última vez.
  app.get('/products/changes', async (req) => {
    const q = z.object({ since: z.coerce.number().optional() }).parse(req.query ?? {});
    return listProductChanges(q.since);
  });

  // Miniaturas (1ra foto) de una tanda de productos: la grilla de Inventario las pide de a página.
  app.post('/products/thumbs', async (req) => {
    const b = z.object({ ids: z.array(z.string().max(60)).min(1).max(300) }).parse(req.body ?? {});
    const { thumbsFor } = await import('../services/thumbs.js');
    return thumbsFor(b.ids);
  });
  // Carga inicial de miniaturas desde Tienda Nube (una vez; después se mantienen solas).
  app.post('/products/thumbs/backfill', { preHandler: requireRole('admin') }, async () => {
    const { startThumbBackfill } = await import('../services/thumbs.js');
    return startThumbBackfill();
  });
  // Fotos por producto segun Tienda Nube, de a una pagina (para listar los que no tienen foto).
  app.get('/products/tn-photos', { preHandler: requireRole('admin') }, async (req) => {
    const q = z.object({ page: z.coerce.number().int().min(1).max(500).default(1) }).parse(req.query ?? {});
    const { tnPhotoPage } = await import('../services/thumbs.js');
    return tnPhotoPage(q.page);
  });
  app.get('/products/thumbs/backfill', { preHandler: requireRole('admin') }, async () => {
    const { thumbBackfillStatus } = await import('../services/thumbs.js');
    return thumbBackfillStatus();
  });

  app.get('/products/:id', async (req) => {
    const { id } = req.params as { id: string };
    return getProduct(id);
  });

  app.get('/products/barcode/:barcode', async (req) => {
    const { barcode } = req.params as { barcode: string };
    return findByBarcode(barcode) ?? null;
  });

  // Historial de movimientos de stock de un producto (ventas, compras, ajustes,
  // transferencias, devoluciones) con balance por sucursal.
  app.get('/products/:id/movements', async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { limit?: string };
    const { getProductMovements } = await import('../services/movements.js');
    return getProductMovements(id, { limit: q.limit ? Number(q.limit) : undefined });
  });

  app.post('/products', { preHandler: requireRole('admin') }, async (req) => {
    const body = productSchema.parse(req.body);
    return createProduct(body, req.user.userId);
  });

  // Alta masiva idempotente (importación del consolidado).
  app.post('/products/bulk', { preHandler: requireRole('admin') }, async (req) => {
    const body = z.array(z.object({
      code: z.string().min(1),
      name: z.string().optional(),
      cost: z.number().optional(),
      price: z.number().optional(),
      marginPct: z.number().optional(),
      stocks: z.record(z.number()).optional(),
    })).parse(req.body);
    return bulkCreateProducts(body, req.user.userId);
  });

  // Asignación masiva de categoría/proveedor/marca por grupos de códigos.
  app.post('/products/bulk-assign', { preHandler: requireRole('admin') }, async (req) => {
    const body = z.array(z.object({
      categoryId: z.string().nullable().optional(),
      supplierId: z.string().nullable().optional(),
      brandId: z.string().nullable().optional(),
      codes: z.array(z.string()).min(1),
    })).parse(req.body);
    return bulkAssignProducts(body);
  });

  // Actualización masiva de costos por Excel. preview = analiza (no escribe);
  // apply = aplica (actualiza costo, recalcula precio por margen y sincroniza a TN).
  const bulkCostSchema = z.object({ rows: z.array(z.object({ code: z.string(), cost: z.number() })) });
  app.post('/products/bulk-cost/preview', { preHandler: requireRole('admin') }, async (req) => {
    return previewBulkCost(bulkCostSchema.parse(req.body).rows);
  });
  app.post('/products/bulk-cost/apply', { preHandler: requireRole('admin') }, async (req) => {
    return applyBulkCost(bulkCostSchema.parse(req.body).rows, req.user.userId);
  });

  // Renombrado masivo por código (para traer los nombres completos de Tienda Nube).
  app.post('/products/bulk-rename', { preHandler: requireRole('admin') }, async (req) => {
    const body = z.array(z.object({ code: z.string().min(1), name: z.string().min(1) })).parse(req.body);
    return bulkRenameProducts(body);
  });

  app.put('/products/:id', { preHandler: requireRole('admin') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = productSchema.partial().parse(req.body);
    return updateProduct(id, body, req.user.userId);
  });

  // Borrar un producto es destructivo y puede impactar TN → solo admin.
  app.delete('/products/:id', { preHandler: requireRole('admin') }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { keepTn } = req.query as { keepTn?: string };
    await deleteProduct(id, req.user.userId, { keepTn: keepTn === '1' || keepTn === 'true' });
    return reply.status(204).send();
  });
}
