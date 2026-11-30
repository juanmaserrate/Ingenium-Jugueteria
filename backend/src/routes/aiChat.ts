import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../config.js';
import { AppError } from '../utils/errors.js';
import { aiChatEnabled, aiErrorMessage, conversationTranscript, runChatTurn } from '../services/aiChat.js';
import { usageSummary } from '../services/aiUsage.js';
import { requireRole } from '../auth/jwt.js';

// Asistente de IA. La respuesta se transmite en vivo (Server-Sent Events) sobre el POST.
export async function aiChatRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.get('/ai/status', async () => ({ enabled: aiChatEnabled(), model: env.ANTHROPIC_CHAT_MODEL }));

  // Medidor de gasto (solo administrador).
  app.get('/ai/usage', { preHandler: requireRole('admin') }, async () => usageSummary());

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
    }).parse(req.body);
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
