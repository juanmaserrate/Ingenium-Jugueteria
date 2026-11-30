import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../config.js';
import { AppError } from '../utils/errors.js';
import { aiChatEnabled, aiErrorMessage, conversationTranscript, runChatTurn } from '../services/aiChat.js';
import { usageSummary } from '../services/aiUsage.js';
import { requireRole } from '../auth/jwt.js';
import { prisma } from '../db.js';
import { createPurchase } from '../services/purchases.js';
import { savePurchaseDocument } from '../storage/documents.js';

// Asistente de IA. La respuesta se transmite en vivo (Server-Sent Events) sobre el POST.
export async function aiChatRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.get('/ai/status', async () => ({ enabled: aiChatEnabled(), model: env.ANTHROPIC_CHAT_MODEL }));

  // Medidor de gasto (solo administrador).
  app.get('/ai/usage', { preHandler: requireRole('admin') }, async () => usageSummary());

  // Adjuntar una factura al chat (solo administrador): crea una compra en BORRADOR con el
  // archivo guardado, para que el asistente la lea y la arme. No toca stock.
  app.post('/ai/attachments', { preHandler: requireRole('admin') }, async (req) => {
    const q = z.object({ branchId: z.string().max(60).optional() }).parse(req.query ?? {});
    const file = await (req as any).file();
    if (!file) throw new AppError(400, 'No se recibió ningún archivo', 'NO_FILE');
    const mime = String(file.mimetype || '');
    if (!(mime === 'application/pdf' || /^image\/(jpeg|png|webp)$/.test(mime))) {
      throw new AppError(400, 'La factura tiene que ser un PDF o una foto (JPG, PNG o WebP).', 'BAD_FILE');
    }
    const buf: Buffer = await file.toBuffer();
    const branch = q.branchId ? await prisma.branch.findUnique({ where: { id: q.branchId } }) : null;
    const purchase = await createPurchase({ branchId: branch?.id ?? req.user.branchId, notes: 'Creada desde el Asistente IA (factura adjunta).' }, req.user.userId);
    const doc = await savePurchaseDocument(purchase.id, buf, mime, file.filename ?? 'factura');
    return { purchaseId: purchase.id, purchaseNumber: purchase.number, documentId: doc.id, filename: doc.filename };
  });

  app.get('/ai/conversations/:id', async (req) => {
    const { id } = req.params as { id: string };
    const conv = await conversationTranscript(id, req.user.userId);
    if (!conv) throw new AppError(404, 'Conversación no encontrada', 'NOT_FOUND');
    return conv;
  });

  app.post('/ai/chat', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({
      conversationId: z.string().max(80).optional(),
      message: z.string().trim().min(1).max(4000),
      attachments: z.array(z.object({ purchaseId: z.string().max(80), documentId: z.string().max(80), filename: z.string().max(200) })).max(3).optional(),
    }).parse(req.body);
    // Los adjuntos son solo del administrador y tienen que existir (documento de esa compra).
    const attachments = body.attachments ?? [];
    if (attachments.length) {
      if (req.user.role !== 'admin') throw new AppError(403, 'Solo el administrador puede adjuntar facturas', 'FORBIDDEN');
      for (const a of attachments) {
        const doc = await prisma.purchaseDocument.findUnique({ where: { id: a.documentId }, select: { purchaseId: true } });
        if (!doc || doc.purchaseId !== a.purchaseId) throw new AppError(400, 'El archivo adjunto no existe', 'BAD_ATTACHMENT');
      }
    }
    if (!aiChatEnabled()) {
      throw new AppError(503, 'El asistente no está configurado: falta la clave ANTHROPIC_CHAT_API_KEY en el servidor.', 'AI_UNAVAILABLE');
    }

    // A partir de acá la respuesta la manejamos a mano (stream).
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      ...(reply.getHeaders() as Record<string, string>),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // Si el usuario cierra la pantalla o corta la respuesta, se corta también el pedido a Claude.
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    // Mantiene viva la conexión mientras el modelo piensa o consulta datos.
    const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);

    try {
      await runChatTurn({
        user: { userId: req.user.userId, role: req.user.role, branchId: req.user.branchId },
        conversationId: body.conversationId,
        message: body.message,
        attachments,
        emit: send,
        signal: abort.signal,
      });
    } catch (err) {
      if (!abort.signal.aborted) {
        req.log.error({ err }, 'ai chat failed');
        send('error', { message: aiErrorMessage(err) });
      }
    } finally {
      clearInterval(ping);
      if (!res.writableEnded) res.end();
    }
  });
}
