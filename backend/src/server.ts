import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import staticPlugin from '@fastify/static';
import cookie from '@fastify/cookie';
import path from 'node:path';
import { env, corsOrigins } from './config.js';
import { registerJwt } from './auth/jwt.js';
import { authRoutes } from './auth/routes.js';
import { productsRoutes } from './routes/products.js';
import { variantsRoutes } from './routes/variants.js';
import { stockRoutes } from './routes/stock.js';
import { salesRoutes } from './routes/sales.js';
import { returnsRoutes } from './routes/returns.js';
import { cashRoutes } from './routes/cash.js';
import { customersRoutes } from './routes/customers.js';
import { senasRoutes } from './routes/senas.js';
import { integrationsRoutes } from './routes/integrations.js';
import { mlIntegrationsRoutes } from './routes/mlIntegrations.js';
import { pushRoutes } from './routes/push.js';
import { mlWebhooksRoutes } from './routes/mlWebhooks.js';
import { webhooksRoutes } from './routes/webhooks.js';
import { syncRoutes } from './routes/sync.js';
import { imagesRoutes } from './routes/images.js';
import { purchasesRoutes } from './routes/purchases.js';
import { catalogRoutes } from './routes/catalog.js';
import { metricsRoutes } from './routes/metrics.js';
import { salesGoalsRoutes } from './routes/salesGoals.js';
import { settingsRoutes } from './routes/settings.js';
import { employeesRoutes } from './routes/employees.js';
import { preciosRoutes } from './routes/precios.js';
import { transfersRoutes } from './routes/transfers.js';
import { kvRoutes } from './routes/kv.js';
import { aiChatRoutes } from './routes/aiChat.js';
import { branchesRoutes } from './routes/branches.js';
import { syncStateRoutes } from './routes/syncState.js';
import { AppError } from './utils/errors.js';
import { startSyncWorker } from './sync/worker.js';
import { runSeed } from './scripts/seed.js';
import { startMassScheduler } from './mercadolibre/massPublish.js';
import { startFlexPlanScheduler } from './mercadolibre/flexPlan.js';

async function main() {
  const app = Fastify({
    logger: env.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : true,
    // Webhooks need raw body for HMAC verification
    bodyLimit: 10 * 1024 * 1024,
  });

  // CORS
  await app.register(cors, {
    origin: corsOrigins.length > 0 ? corsOrigins : true,
    credentials: true,
  });

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024 } });

  // Rate limiting: límite global amplio + límite estricto por ruta (login) vía
  // `config.rateLimit` en las rutas de auth. Protege contra fuerza bruta.
  // Rate-limit NO global: solo se aplica donde una ruta lo pide por config
  // (las de login). Así no throttlea la carga de assets ni el uso normal del POS.
  const rateLimit = (await import('@fastify/rate-limit')).default;
  await app.register(rateLimit, {
    global: false,
    timeWindow: '1 minute',
    keyGenerator: (req: any) => req.user?.userId || req.ip,
  });

  // Raw body for webhook signature validation
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      try {
        (req as any).rawBody = (body as Buffer).toString('utf8');
        const parsed = JSON.parse((body as Buffer).toString('utf8') || '{}');
        done(null, parsed);
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  await registerJwt(app);

  // Local image storage served at /images
  if (env.STORAGE_DRIVER === 'local') {
    const abs = path.resolve(env.STORAGE_LOCAL_PATH);
    await app.register(staticPlugin, {
      root: abs,
      prefix: '/images/',
      decorateReply: false,
    });
  }

  // Frontend estático: repo root contiene index.html, app.html, src/, assets/.
  // Sube un nivel si corre desde backend/, o usa cwd si el build copió el frontend al mismo nivel.
  const { existsSync } = await import('node:fs');
  const candidates = [
    path.resolve(process.cwd(), 'public'),
    path.resolve(process.cwd(), '..', 'public'),
    path.resolve(process.cwd(), '..'),
    process.cwd(),
  ];
  const frontendRoot = candidates.find((p) => existsSync(path.join(p, 'index.html')));
  if (frontendRoot) {
    app.log.info({ frontendRoot }, 'Serving static frontend');
    // Identificador de la versión desplegada. El navegador guarda los archivos del sistema
    // (JS/CSS) mientras este valor no cambie, y los vuelve a bajar todos cuando cambia: así
    // carga rápido sin mezclar archivos de versiones distintas.
    const buildId = String(process.env.RAILWAY_DEPLOYMENT_ID || process.env.RAILWAY_GIT_COMMIT_SHA || Date.now());
    // Lista de archivos del sistema, para que el navegador los guarde todos de una vez.
    const { readdirSync } = await import('node:fs');
    const assetFiles: string[] = [];
    const walk = (rel: string) => {
      let entries: import('node:fs').Dirent[] = [];
      try { entries = readdirSync(path.join(frontendRoot, rel), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const r = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(r);
        else if (/\.(js|css)$/.test(e.name)) assetFiles.push(r);
      }
    };
    walk('src'); walk('assets');
    app.get('/asset-manifest.json', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store').header('X-Ingenium-Build', buildId);
      return { build: buildId, files: assetFiles.map((f) => `/${f}`) };
    });
    await app.register(staticPlugin, {
      root: frontendRoot,
      prefix: '/',
      decorateReply: false,
      index: ['index.html'],
      setHeaders: (res, filePath) => {
        res.setHeader('X-Ingenium-Build', buildId);
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    });
  } else {
    app.log.warn({ cwd: process.cwd(), candidates }, 'No frontend root found — static files will NOT be served');
  }

  // Global error handler
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: error.message,
        code: error.code,
        details: error.details,
      });
    }
    if ((error as any).validation) {
      return reply.status(400).send({ error: 'Validation error', details: (error as any).validation });
    }
    // Errores conocidos de Prisma → mensaje legible (evita el 500 genérico que
    // dejaba al front sin saber qué pasó, p. ej. un SKU/código de barras repetido).
    const pcode = (error as any).code;
    if (pcode === 'P2002') {
      const target = (error as any).meta?.target;
      const fields: string[] = Array.isArray(target) ? target : target ? [String(target)] : [];
      const label = fields
        .map((f) => (f === 'code' ? 'código (SKU)' : f === 'barcode' ? 'código de barras' : f))
        .join(' y ') || 'un campo único';
      return reply.status(409).send({
        error: `Ya existe otro producto con el mismo ${label}. Cambialo o dejalo vacío (se genera uno automático).`,
        code: 'DUPLICATE',
        details: { fields },
      });
    }
    if (pcode === 'P2025') {
      return reply.status(404).send({ error: 'Registro no encontrado', code: 'NOT_FOUND' });
    }
    app.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  });

  // Health
  app.get('/health', async () => ({ status: 'ok', ts: Date.now() }));

  // Routes
  await app.register(authRoutes);
  await app.register(productsRoutes, { prefix: '/api' });
  await app.register(variantsRoutes, { prefix: '/api' });
  await app.register(stockRoutes, { prefix: '/api' });
  await app.register(salesRoutes, { prefix: '/api' });
  await app.register(returnsRoutes, { prefix: '/api' });
  await app.register(cashRoutes, { prefix: '/api' });
  await app.register(customersRoutes, { prefix: '/api' });
  await app.register(senasRoutes, { prefix: '/api' });
  await app.register(settingsRoutes, { prefix: '/api' });
  await app.register(employeesRoutes, { prefix: '/api' });
  await app.register(preciosRoutes, { prefix: '/api' });
  await app.register(transfersRoutes, { prefix: '/api' });
  await app.register(kvRoutes, { prefix: '/api' });
  await app.register(aiChatRoutes, { prefix: '/api' });
  await app.register(branchesRoutes, { prefix: '/api' });
  await app.register(syncStateRoutes, { prefix: '/api' });
  await app.register(integrationsRoutes, { prefix: '/api' });
  await app.register(mlIntegrationsRoutes, { prefix: '/api' });
  await app.register(imagesRoutes, { prefix: '/api' });
  await app.register(purchasesRoutes, { prefix: '/api' });
  await app.register(catalogRoutes, { prefix: '/api' });
  await app.register(metricsRoutes, { prefix: '/api' });
  await app.register(salesGoalsRoutes, { prefix: '/api' });
  await app.register(syncRoutes, { prefix: '/api' });
  await app.register(pushRoutes, { prefix: '/api' });
  // Webhooks SIN prefix /api porque TN/ML los consultan en URL p\u00fablica
  await app.register(webhooksRoutes);
  await app.register(mlWebhooksRoutes);

  // Idempotent seed on startup: ensures branches + default admin exist
  try {
    const seedResult = await runSeed();
    app.log.info({ seed: seedResult }, 'Startup seed complete');
  } catch (err) {
    app.log.error({ err }, 'Startup seed failed — continuing anyway');
  }

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`Ingenium backend listening on ${env.HOST}:${env.PORT}`);

  // Start background sync worker
  startSyncWorker(app.log);
  // Publicación masiva en Mercado Libre programada (arranca sola a la hora fijada)
  startMassScheduler();
  // Cambios programados de Envíos Flex (zonas / apagar un día a una hora fijada)
  startFlexPlanScheduler();
  // Miniaturas de Inventario: si muchos productos todavía no tienen la foto buscada, se cargan
  // solas desde Tienda Nube (una vez; después las mantiene el webhook de productos).
  setTimeout(async () => {
    try {
      const { prisma: db } = await import('./db.js');
      const pending = await db.product.count({ where: { active: true, thumbUrl: null, tnMapping: { isNot: null } } });
      if (pending > 200) {
        const { startThumbBackfill } = await import('./services/thumbs.js');
        startThumbBackfill();
        console.log(`[thumbs] carga inicial de miniaturas (${pending} sin buscar)`);
      }
    } catch (err) { console.warn('[thumbs] no se pudo lanzar la carga inicial:', err); }
  }, 20_000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
