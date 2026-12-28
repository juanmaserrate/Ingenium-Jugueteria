import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { processReturn, listReturns, listCreditNotes, lookupCreditNote } from '../services/returns.js';
import { assertBranchAccess } from '../auth/jwt.js';

const itemSchema = z.object({
  variantId: z.string(),
  qty: z.number().int().positive(),
  unitPrice: z.number().nonnegative(),
  returnToTn: z.boolean().optional(), // sólo aplica a returnedItems
});

const schema = z.object({
  branchId: z.string(),
  originalSaleId: z.string().nullable().optional(),
  customerId: z.string().nullable().optional(),
  returnedItems: z.array(itemSchema),
  takenItems: z.array(itemSchema),
  refundPayments: z.array(z.object({
    methodId: z.string(),
    methodName: z.string(),
    amount: z.number(),
    affectsCash: z.boolean().optional(),
  })).optional(),
  emitCreditNote: z.boolean().optional(),
  reason: z.string().optional(),
});

export async function returnsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.get('/returns', async (req) => {
    const q = req.query as { branchId?: string; from?: string; to?: string; limit?: string };
    const branchId = req.user.role === 'admin' ? q.branchId : req.user.branchId;
    return listReturns({ branchId, from: q.from, to: q.to, limit: q.limit ? parseInt(q.limit) : undefined });
  });

  app.post('/returns', async (req) => {
    const body = schema.parse(req.body);
    assertBranchAccess(req.user, body.branchId);
    return processReturn({ ...body, userId: req.user.userId });
  });

  app.get('/credit-notes', async () => listCreditNotes());

  // Busca un vale por código y valida que se pueda usar (para el POS).
  app.get('/credit-notes/lookup', async (req) => {
    const { code } = z.object({ code: z.string().min(1) }).parse(req.query);
    return lookupCreditNote(code);
  });
}
