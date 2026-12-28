import type { FastifyInstance } from 'fastify';
import { getDashboard, getSeries, getBalance, getProfits, getContribution, getAudit } from '../services/metrics.js';
import { getStockSnapshot, listStockSnapshots } from '../services/stockSnapshot.js';
import { ValidationError } from '../utils/errors.js';
import { requireRole } from '../auth/jwt.js';

export async function metricsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);
  // Panel / Saldo / Ganancias / Contribución / Historial = datos del negocio: solo admin.
  app.addHook('preHandler', requireRole('admin'));

  // branchId ausente = consolidado (todas las sucursales). Para el no-admin forzamos SU
  // sucursal: no puede ver el consolidado ni otra sucursal.
  const scopedBranch = (req: any, q: { branchId?: string }) =>
    req.user.role === 'admin' ? (q.branchId || undefined) : req.user.branchId;

  app.get('/metrics/dashboard', async (req) => {
    const q = req.query as { branchId?: string; month?: string; today?: string };
    const today = q.today || new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    const month = q.month || today.slice(0, 7);
    return getDashboard({ branchId: scopedBranch(req, q), month, today });
  });

  // Series de ventas por día y por mes (para el historial de la app móvil).
  app.get('/metrics/series', async (req) => {
    const q = req.query as { branchId?: string; today?: string; days?: string; months?: string };
    const today = q.today || new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    return getSeries({
      branchId: scopedBranch(req, q),
      today,
      days: q.days ? Number(q.days) : undefined,
      months: q.months ? Number(q.months) : undefined,
    });
  });

  // Stock inicial (al comienzo del período) vs final (al cierre), por variante+sucursal.
  app.get('/reports/stock-snapshot', async (req) => {
    const q = req.query as { from?: string; to?: string; branchId?: string };
    if (!q.from || !q.to) throw new ValidationError('from y to requeridos (YYYY-MM-DD)');
    // Día completo en hora de Argentina (sin zona el servidor lo corría 3 horas).
    return getStockSnapshot({ from: q.from + 'T00:00:00.000-03:00', to: q.to + 'T23:59:59.999-03:00', branchId: scopedBranch(req, q) });
  });

  // Qué meses de foto de stock hay guardados.
  app.get('/reports/stock-snapshots', async () => listStockSnapshots());

  app.get('/metrics/balance', async (req) => {
    const q = req.query as { branchId?: string; from?: string; to?: string };
    if (!q.from || !q.to) throw new ValidationError('from y to requeridos (ISO)');
    return getBalance({ branchId: scopedBranch(req, q), from: q.from, to: q.to });
  });

  app.get('/metrics/profits', async (req) => {
    const q = req.query as { branchId?: string; month?: string };
    const month = q.month || new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 7);
    return getProfits({ branchId: scopedBranch(req, q), month });
  });

  app.get('/metrics/contribution', async (req) => {
    const q = req.query as { branchId?: string; month?: string; view?: string; topN?: string };
    const month = q.month || new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 7);
    return getContribution({
      branchId: scopedBranch(req, q),
      month,
      view: q.view || 'product',
      topN: q.topN ? Number(q.topN) : undefined,
    });
  });

  app.get('/audit', async (req) => {
    const q = req.query as any;
    return getAudit({ from: q.from, to: q.to, action: q.action, entity: q.entity, userId: q.userId, q: q.q });
  });
}
