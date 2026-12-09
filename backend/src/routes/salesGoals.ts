import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getGoals, saveGoals } from '../services/salesGoals.js';
import { requireRole } from '../auth/jwt.js';
import { ValidationError } from '../utils/errors.js';

// Objetivos de venta por día ("Objetivos festivos" del módulo Ventas).
export async function salesGoalsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  const arToday = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

  // Tabla por día + resumen. El encargado solo puede ver su sucursal.
  app.get('/sales-goals', async (req) => {
    const q = req.query as { branchId?: string; from?: string; to?: string };
    const branchId = req.user.role === 'admin' ? q.branchId : req.user.branchId;
    if (!branchId) throw new ValidationError('Falta la sucursal');
    return getGoals({ branchId, from: q.from || undefined, to: q.to || undefined, today: arToday() });
  });

  // Cargar / cambiar objetivos: solo el administrador. Monto nulo o 0 = quitar el del día.
  app.put('/sales-goals', { preHandler: requireRole('admin') }, async (req) => {
    const body = z.object({
      branchId: z.string().min(1),
      goals: z.record(z.string(), z.number().nullable()),
    }).parse(req.body);
    if (Object.keys(body.goals).length > 800) throw new ValidationError('Demasiados días en un solo guardado');
    return saveGoals(body.branchId, body.goals);
  });
}
