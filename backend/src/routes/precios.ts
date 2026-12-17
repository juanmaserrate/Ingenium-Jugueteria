import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { getSetting } from '../services/settings.js';
import { priceCheck } from '../services/priceCheck.js';
import { UnauthorizedError } from '../utils/errors.js';

// App "Ingenium Precios" (celular): cada VENDEDOR entra con su nombre (los vendedores del POS,
// tabla employees) y la contraseña común de la app (setting `precios_password`, por defecto
// "a", pedido del dueño 2026-12-17). La sesión que da sirve SOLO para consultar precios:
// lleva scope 'precios' y el resto del sistema la rechaza (ver auth/jwt.ts).

const SCOPE = 'precios';
const DEFAULT_PASSWORD = 'a';

type PreciosToken = { scope: typeof SCOPE; employeeId: string; branchId: string | null };

const branchesOf = (e: { branchId: string | null; branchIds: unknown }): string[] =>
  Array.isArray(e.branchIds) && e.branchIds.length ? (e.branchIds as string[]) : (e.branchId ? [e.branchId] : []);

async function appPassword(): Promise<string> {
  const v = await getSetting('precios_password').catch(() => null);
  return typeof v === 'string' && v.length ? v : DEFAULT_PASSWORD;
}

export async function preciosRoutes(app: FastifyInstance) {
  // Vendedores activos de una sucursal (para la pantalla de ingreso; solo nombres).
  app.get('/precios/sellers', async (req) => {
    const { branchId } = z.object({ branchId: z.string().min(1).max(60) }).parse(req.query ?? {});
    const emps = await prisma.employee.findMany({ where: { active: true }, select: { id: true, name: true, lastname: true, branchId: true, branchIds: true }, orderBy: { name: 'asc' } });
    return emps.filter((e) => branchesOf(e).includes(branchId)).map((e) => ({ id: e.id, name: `${e.name} ${e.lastname || ''}`.trim() }));
  });

  app.post('/precios/login', { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } }, async (req) => {
    const b = z.object({ employeeId: z.string().min(1).max(60), password: z.string().max(100), branchId: z.string().max(60).optional() }).parse(req.body ?? {});
    const emp = await prisma.employee.findUnique({ where: { id: b.employeeId }, select: { id: true, name: true, lastname: true, active: true, branchId: true, branchIds: true } });
    if (!emp || !emp.active || b.password.trim().toLowerCase() !== (await appPassword()).toLowerCase()) {
      throw new UnauthorizedError('Vendedor o contraseña incorrectos');
    }
    const branchId = b.branchId && branchesOf(emp).includes(b.branchId) ? b.branchId : (branchesOf(emp)[0] ?? null);
    const payload: PreciosToken = { scope: SCOPE, employeeId: emp.id, branchId };
    const token = app.jwt.sign(payload as any, { expiresIn: '30d' });
    return { token, seller: { id: emp.id, name: `${emp.name} ${emp.lastname || ''}`.trim() } };
  });

  // Consulta de precio: con la sesión de la app (vendedor activo) o con la del sistema.
  const preciosAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    let p: any;
    try { p = await req.jwtVerify(); } catch { throw new UnauthorizedError('Sesión vencida'); }
    if (p?.scope === SCOPE) {
      const emp = await prisma.employee.findUnique({ where: { id: String(p.employeeId || '') }, select: { active: true } });
      if (!emp?.active) throw new UnauthorizedError('Vendedor dado de baja');
      return;
    }
    await app.authenticate(req, reply);
  };
  app.get('/price-check/:code', { preHandler: preciosAuth }, async (req) => {
    const { code } = z.object({ code: z.string().min(1).max(64) }).parse(req.params);
    return priceCheck(code);
  });
}
