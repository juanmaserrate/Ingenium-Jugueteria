import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PUBLIC_BASE_URL: z.string().url(),

  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default('30d'),
  ENCRYPTION_KEY: z.string().length(64, 'ENCRYPTION_KEY must be 32 bytes in hex (64 chars)'),

  CORS_ORIGINS: z.string().default(''),

  TN_CLIENT_ID: z.string().default(''),
  TN_CLIENT_SECRET: z.string().default(''),
  TN_API_BASE: z.string().default('https://api.tiendanube.com/v1'),
  TN_AUTH_BASE: z.string().default('https://www.tiendanube.com/apps'),

  // Mercado Libre. Vacío → integración deshabilitada (dormida). El redirect por defecto
  // se arma desde PUBLIC_BASE_URL, pero se puede fijar explícito (debe coincidir EXACTO
  // con el registrado en el DevCenter de ML). ML_AUTH_BASE es el dominio por país.
  ML_CLIENT_ID: z.string().default(''),
  ML_CLIENT_SECRET: z.string().default(''),
  ML_API_BASE: z.string().default('https://api.mercadolibre.com'),
  ML_AUTH_BASE: z.string().default('https://auth.mercadolibre.com.ar'),
  ML_REDIRECT_URI: z.string().default(''),

  STORAGE_DRIVER: z.enum(['local', 'r2']).default('local'),
  STORAGE_LOCAL_PATH: z.string().default('./storage/images'),
  STORAGE_PUBLIC_URL: z.string().default('http://localhost:3000/images'),
  R2_ACCOUNT_ID: z.string().default(''),
  R2_ACCESS_KEY: z.string().default(''),
  R2_SECRET_KEY: z.string().default(''),
  R2_BUCKET: z.string().default(''),
  R2_PUBLIC_URL: z.string().default(''),

  SYNC_WORKER_INTERVAL_MS: z.coerce.number().default(5000),
  SYNC_MAX_RETRIES: z.coerce.number().default(5),
  // Lease de un job "running": si supera este tiempo sin terminar (típicamente por un
  // redeploy/crash de Railway que dejó el job huérfano), el reaper lo vuelve a 'queued'.
  SYNC_JOB_LEASE_MS: z.coerce.number().default(5 * 60 * 1000),
  // Retención: se borran los jobs 'done' y los logs 'success' más viejos que esto para
  // que las tablas de sync no crezcan sin límite (enlentecen la base en instancia chica).
  SYNC_DONE_RETENTION_MS: z.coerce.number().default(2 * 24 * 60 * 60 * 1000),
  // Cada cuánto corre la limpieza de retención (además de una vez al arrancar).
  SYNC_CLEANUP_INTERVAL_MS: z.coerce.number().default(60 * 60 * 1000),

  // Escaneo de facturas con Claude (módulo de compras). Vacío → scan deshabilitado (503 controlado).
  ANTHROPIC_API_KEY: z.string().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-4-5'),
  // Chat de IA del sistema (Asistente). Usa su PROPIA clave, distinta de la del escaneo.
  // Vacia -> el asistente responde 503 controlado.
  ANTHROPIC_CHAT_API_KEY: z.string().default(''),
  ANTHROPIC_CHAT_MODEL: z.string().default('claude-opus-5-5'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('\u274c Invalid environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

export const corsOrigins = env.CORS_ORIGINS
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
