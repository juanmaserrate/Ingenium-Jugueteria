import { pbkdf2Sync, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../db.js';

// El sistema usa SIEMPRE los ids con prefijo br_ (los que genera el seed del frontend).
const BRANCHES = [
  { id: 'br_lomas',    name: 'Lomas',    address: 'Lomas de Zamora' },
  { id: 'br_banfield', name: 'Banfield', address: 'Banfield' },
];

// Sucursales legacy (sin prefijo) que un seed viejo creó duplicadas. Se limpian al arrancar.
const LEGACY_BRANCHES = [
  { id: 'lomas',    to: 'br_lomas' },
  { id: 'banfield', to: 'br_banfield' },
];

const DEFAULT_ADMIN = {
  id: 'admin',
  branchId: 'br_lomas',
  name: 'Admin',
  lastname: 'Ingenium',
  role: 'admin',
  email: 'admin@ingenium.local',
  pin: '1234',
  password: 'Ingenium2026!',
};

// Usuarios que matchean con el seed local del frontend (IndexedDB).
// Permiten que el login por PIN obtenga un JWT válido del backend.
const FRONTEND_USERS = [
  { id: 'u_lomas',    branchId: 'br_lomas',    name: 'Lomas',    lastname: '', role: 'manager', pin: '1111' },
  { id: 'u_banfield', branchId: 'br_banfield', name: 'Banfield', lastname: '', role: 'manager', pin: '2222' },
];

function hashPin(pin: string) {
  const saltBuf = randomBytes(16);
  const saltHex = saltBuf.toString('hex');
  const iters = 120_000;
  // salt se pasa como bytes (no como hex string) para matchear el frontend.
  const hash = pbkdf2Sync(pin, saltBuf, iters, 32, 'sha256').toString('hex');
  return { pinSalt: saltHex, pinIters: iters, pinHash: hash };
}

export async function runSeed() {
  // Migración idempotente: el schema de prod se sincroniza por fuera (db push).
  // Esto garantiza que la columna multi-sucursal de empleados exista sin depender
  // de ese paso y sin perder datos (ADD COLUMN IF NOT EXISTS es no-op si ya está).
  try {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "branch_ids" JSONB NOT NULL DEFAULT '[]'::jsonb`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar employees.branch_ids:', err);
  }
  // Señas: uso parcial + devolución (sobrante o cancelación). Categorías: mapeo a Mercado Libre.
  for (const ddl of [
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "used_amount" DOUBLE PRECISION`,
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "refund_amount" DOUBLE PRECISION`,
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "refund_method_id" TEXT`,
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "refund_method_name" TEXT`,
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "refund_affects_cash" BOOLEAN`,
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "refund_branch_id" TEXT`,
    `ALTER TABLE "senas" ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMP(3)`,
    // Señas con productos: unidades apartadas por sucursal + los productos de cada seña.
    `ALTER TABLE "stock" ADD COLUMN IF NOT EXISTS "senado_qty" INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS "sena_items" ("id" TEXT PRIMARY KEY, "sena_id" TEXT NOT NULL REFERENCES "senas"("id") ON DELETE CASCADE, "variant_id" TEXT NOT NULL, "name" TEXT, "qty" INTEGER NOT NULL, "branch_id" TEXT NOT NULL, "dest_branch_id" TEXT NOT NULL, "transfer_id" TEXT, "status" TEXT NOT NULL DEFAULT 'reserved', "sale_id" TEXT, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS "sena_items_sena_id_idx" ON "sena_items"("sena_id")`,
    `CREATE INDEX IF NOT EXISTS "sena_items_variant_id_idx" ON "sena_items"("variant_id")`,
    `CREATE INDEX IF NOT EXISTS "sena_items_status_idx" ON "sena_items"("status")`,
    `ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "ml_category_id" TEXT`,
    `ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "ml_category_name" TEXT`,
    `ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "ml_default_attrs" JSONB`,
    `ALTER TABLE "subcategories" ADD COLUMN IF NOT EXISTS "ml_category_id" TEXT`,
    `ALTER TABLE "subcategories" ADD COLUMN IF NOT EXISTS "ml_category_name" TEXT`,
    `ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "orders_from" TIMESTAMP(3)`,
    `ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "thumb_url" TEXT`,
    // Compras: publicar en Mercado Libre al recibir (productos nuevos) y su título para ML.
    `ALTER TABLE "purchase_items" ADD COLUMN IF NOT EXISTS "publish_ml" BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE "purchase_items" ADD COLUMN IF NOT EXISTS "ml_title" TEXT`,
  ]) {
    try { await prisma.$executeRawUnsafe(ddl); }
    catch (err) { console.warn('[seed] DDL no aplicado:', ddl, err); }
  }
  // Limpieza única de los datos de prueba de Señas (ver cleanupTestData.ts). Nunca frena el arranque.
  try {
    const { cleanupSenaTestData } = await import('./cleanupTestData.js');
    await cleanupSenaTestData();
  } catch (err) {
    console.warn('[seed] limpieza de datos de prueba fallida:', err);
  }
  // Snapshot del vendedor en la venta (el POS lo manda como nombre; ver sales.ts).
  try {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "seller_name" TEXT`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar sales.seller_name:', err);
  }
  // Snapshot de costos por pago (promo/comisión/financiero/neto). Ver módulo de promos.
  try {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "sale_payments" ADD COLUMN IF NOT EXISTS "cost_meta" JSONB`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar sale_payments.cost_meta:', err);
  }
  // Mercado Libre: columnas de refresh token / expiración / seller id en integrations
  // (el access token de ML expira y hay refresh token de un solo uso; TN no las usa).
  try {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "refresh_token_enc" TEXT`,
    );
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "token_expires_at" TIMESTAMP(3)`,
    );
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "ml_user_id" TEXT`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar columnas ML en integrations:', err);
  }
  // Mapeos producto/variante ↔ publicación de Mercado Libre (db push no los crea confiable).
  try {
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "product_meli_mapping" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "product_id" TEXT NOT NULL,
        "ml_item_id" TEXT NOT NULL,
        "last_push_at" TIMESTAMP(3),
        "last_pull_at" TIMESTAMP(3),
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "product_meli_mapping_product_id_key" ON "product_meli_mapping" ("product_id")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "product_meli_mapping_ml_item_id_key" ON "product_meli_mapping" ("ml_item_id")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "variant_meli_mapping" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "variant_id" TEXT NOT NULL,
        "ml_item_id" TEXT NOT NULL,
        "ml_variation_id" TEXT,
        "last_push_at" TIMESTAMP(3),
        "last_pull_at" TIMESTAMP(3),
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "variant_meli_mapping_variant_id_key" ON "variant_meli_mapping" ("variant_id")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "variant_meli_mapping_ml_item_id_idx" ON "variant_meli_mapping" ("ml_item_id")`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar mapeos ML:', err);
  }
  // Órdenes de Mercado Libre pendientes de asignar (espejo de tn_orders_pending).
  try {
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "ml_orders_pending" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "ml_order_id" TEXT NOT NULL,
        "number" TEXT,
        "customer_name" TEXT NOT NULL,
        "customer_email" TEXT,
        "customer_phone" TEXT,
        "items" JSONB NOT NULL,
        "total" DOUBLE PRECISION NOT NULL,
        "currency" TEXT NOT NULL DEFAULT 'ARS',
        "payment_status" TEXT NOT NULL,
        "raw_payload" JSONB NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "assigned_branch_id" TEXT,
        "assigned_sale_id" TEXT,
        "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "assigned_at" TIMESTAMP(3)
      )`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "ml_orders_pending_ml_order_id_key" ON "ml_orders_pending" ("ml_order_id")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "ml_orders_pending_status_idx" ON "ml_orders_pending" ("status")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "ml_orders_pending_received_at_idx" ON "ml_orders_pending" ("received_at")`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar ml_orders_pending:', err);
  }
  // Tabla de fotos mensuales de stock (db push no la crea de forma confiable acá;
  // la creamos idempotente al arrancar). Debe coincidir con el modelo StockSnapshot.
  try {
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "stock_snapshot" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "period_key" TEXT NOT NULL,
        "variant_id" TEXT NOT NULL,
        "branch_id" TEXT NOT NULL,
        "qty" INTEGER NOT NULL,
        "taken_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "stock_snapshot_period_key_variant_id_branch_id_key" ON "stock_snapshot" ("period_key","variant_id","branch_id")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "stock_snapshot_period_key_idx" ON "stock_snapshot" ("period_key")`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar stock_snapshot:', err);
  }
  // Tabla de tokens push de la app móvil (Expo). Idempotente; coincide con el modelo PushToken.
  try {
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "push_tokens" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "token" TEXT NOT NULL,
        "user_id" TEXT,
        "branch_id" TEXT,
        "platform" TEXT,
        "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "push_tokens_token_key" ON "push_tokens" ("token")`,
    );
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "push_tokens_branch_id_idx" ON "push_tokens" ("branch_id")`,
    );
  } catch (err) {
    console.warn('[seed] no se pudo asegurar push_tokens:', err);
  }

  for (const b of BRANCHES) {
    await prisma.branch.upsert({
      where:  { id: b.id },
      update: { name: b.name, address: b.address },
      create: b,
    });
  }

  const existingAdmin = await prisma.user.findUnique({ where: { id: DEFAULT_ADMIN.id } });
  if (!existingAdmin) {
    const pin = hashPin(DEFAULT_ADMIN.pin);
    const passwordHash = await bcrypt.hash(DEFAULT_ADMIN.password, 10);
    await prisma.user.create({
      data: {
        id: DEFAULT_ADMIN.id,
        branchId: DEFAULT_ADMIN.branchId,
        name: DEFAULT_ADMIN.name,
        lastname: DEFAULT_ADMIN.lastname,
        role: DEFAULT_ADMIN.role,
        email: DEFAULT_ADMIN.email,
        pinSalt: pin.pinSalt,
        pinHash: pin.pinHash,
        pinIters: pin.pinIters,
        passwordHash,
        active: true,
      },
    });
  }
  // Admin EXISTENTE: no se toca. Antes había un "rehash" que, si el PIN no coincidía
  // con el default '1234', lo reescribía al default — y eso pisaba en CADA arranque el PIN
  // que el usuario hubiera cambiado (bug: reseteaba 'genio' → '1234' en cada deploy).
  // La migración de algoritmo (salt-as-bytes) ya corrió hace tiempo; el seed solo crea
  // el admin si falta y nunca reescribe su PIN/rol/nombre.

  const frontendUsersCreated: string[] = [];
  const frontendUsersRehashed: string[] = [];
  for (const u of FRONTEND_USERS) {
    const existing = await prisma.user.findUnique({ where: { id: u.id } });
    if (!existing) {
      const pin = hashPin(u.pin);
      await prisma.user.create({
        data: {
          id: u.id,
          branchId: u.branchId,
          name: u.name,
          lastname: u.lastname,
          role: u.role,
          pinSalt: pin.pinSalt,
          pinHash: pin.pinHash,
          pinIters: pin.pinIters,
          active: true,
        },
      });
      frontendUsersCreated.push(u.id);
      continue;
    }
    // Usuario EXISTENTE (encargado): no se toca su PIN ni su rol. Antes se reescribía al
    // default (1111/2222) en cada arranque si no coincidía → pisaba PINs/roles cambiados.
  }

  const legacyCleaned = await cleanupLegacyBranches();

  return {
    branches: BRANCHES.map((b) => b.id),
    adminCreated: !existingAdmin,
    adminEmail: DEFAULT_ADMIN.email,
    adminPin: !existingAdmin ? DEFAULT_ADMIN.pin : '(ya existia)',
    adminPassword: !existingAdmin ? DEFAULT_ADMIN.password : '(ya existia)',
    frontendUsersCreated,
    frontendUsersRehashed,
    legacyCleaned,
  };
}

/**
 * Elimina las sucursales legacy duplicadas ('lomas'/'banfield') que un seed viejo
 * creó junto a las br_*. Idempotente: reasigna lo que dependa de ellas a la br_
 * correspondiente y luego borra. Si quedan dependencias raras (FK), no rompe el
 * arranque — registra el error y deja la branch para revisión manual.
 */
async function cleanupLegacyBranches(): Promise<string[]> {
  const cleaned: string[] = [];
  for (const { id, to } of LEGACY_BRANCHES) {
    const exists = await prisma.branch.findUnique({ where: { id } });
    if (!exists) continue;
    try {
      // Reasignar referencias conocidas a la sucursal br_ correcta.
      await prisma.user.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.sale.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.return.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.cashMovement.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.expense.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.purchase.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.employee.updateMany({ where: { branchId: id }, data: { branchId: to } });
      await prisma.notification.updateMany({ where: { branchId: id }, data: { branchId: to } });
      // Stock y transfers usan composite/relaciones más complejas: si hay, el delete fallará
      // y lo dejamos para revisión (no debería haber: el front siempre usó br_*).
      await prisma.branch.delete({ where: { id } });
      cleaned.push(id);
    } catch (err) {
      console.warn(`No se pudo limpiar la sucursal legacy '${id}':`, (err as Error).message);
    }
  }
  return cleaned;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runSeed()
    .then((r) => {
      console.log('Seed OK:', r);
      return prisma.$disconnect();
    })
    .catch((err) => {
      console.error('Seed error:', err);
      return prisma.$disconnect().finally(() => process.exit(1));
    });
}
