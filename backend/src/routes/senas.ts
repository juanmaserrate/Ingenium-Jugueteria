import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { listSenas, createSena, getSenaByNumber, cancelSena, deleteCancelledSena, previewSenaRelease } from '../services/senas.js';
import { requireRole } from '../auth/jwt.js';

const createSchema = z.object({
  customerId: z.string(),
  amount: z.number().positive(),
  branchId: z.string(),
  methodId: z.string().nullable().optional(),
  methodName: z.string().nullable().optional(),
  affectsCash: z.boolean().optional(),
  note: z.string().nullable().optional(),
  items: z.array(z.object({ variantId: z.string(), qty: z.number().int().positive(), fromBranchId: z.string().nullable().optional() })).max(100).optional(),
});

export async function senasRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.get('/senas', async (req) => {
    const q = req.query as { customerId?: string; status?: string; branchId?: string };
    return listSenas({ customerId: q.customerId, status: q.status, branchId: q.branchId });
  });

  app.get('/senas/by-number/:number', async (req) => {
    const { number } = req.params as { number: string };
    return (await getSenaByNumber(Number(number))) ?? null;
  });

  app.post('/senas', async (req) => {
    const body = createSchema.parse(req.body);
    return createSena({ ...body, userId: req.user.userId });
  });

  // Antes de confirmar una venta con seña: qué productos apartados no se llevan (vuelven al stock).
  app.post('/senas/preview-release', async (req) => {
    const body = z.object({
      senaIds: z.array(z.string()).max(20),
      branchId: z.string(),
      items: z.array(z.object({ variantId: z.string(), qty: z.number() })).max(500),
    }).parse(req.body);
    return previewSenaRelease(body.senaIds, body.branchId, body.items);
  });

  // Eliminar el registro de una seña cancelada (solo administrador).
  app.delete('/senas/:id', { preHandler: requireRole('admin') }, async (req) => {
    const { id } = req.params as { id: string };
    return deleteCancelledSena(id, req.user.userId);
  });

  app.post('/senas/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    // Cómo se le devuelve la plata al cliente (efectivo → sale de la caja de esa sucursal).
    const refund = z.object({
      methodId: z.string().nullable().optional(),
      methodName: z.string().nullable().optional(),
      affectsCash: z.boolean().optional(),
      branchId: z.string().optional(),
    }).nullable().optional().parse((req.body as any)?.refund ?? null);
    const sena = await cancelSena(id, req.user.userId, refund);
    return reply.send({ ok: true, sena });
  });
}
