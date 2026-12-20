import { prisma } from '../db.js';
import { getMlClient } from './client.js';
import { ValidationError } from '../utils/errors.js';

// Envíos Flex: cambiar las zonas de cobertura, apagar un día, y dejar un cambio PROGRAMADO
// (por ejemplo "mañana volvé las zonas a como estaban y apagá el domingo"). El cambio
// programado se guarda en kv_items y lo hace el servidor a la hora fijada, sin depender
// de que haya alguien con el sistema abierto. Cada paso es idempotente: si falla se reintenta.

const KV = { collection: 'ml_flex', plan: 'plan' };
const TICK_MS = 60_000;
const MAX_ATTEMPTS = 10;                    // un intento por minuto
const EXPIRE_MS = 48 * 3600 * 1000;         // si el servidor estuvo caído más que esto, no se hace
const DAYS = ['week', 'saturday', 'sunday'] as const;
export type FlexDayKey = (typeof DAYS)[number];

export type FlexPlan = {
  at: string;
  status: 'pending' | 'done' | 'error' | 'cancelled' | 'expired';
  zones?: string[];          // zonas que tienen que quedar habilitadas
  dayOff?: FlexDayKey;       // día que se apaga
  createdAt: string;
  finishedAt?: string;
  attempts?: number;
  note?: string;
  result?: unknown;
};

async function kvGet<T>(key: string): Promise<T | null> {
  const row = await prisma.kvItem.findUnique({ where: { collection_key: { collection: KV.collection, key } } }).catch(() => null);
  return (row?.value as T) ?? null;
}
async function kvSet(key: string, value: unknown) {
  await prisma.kvItem.upsert({
    where: { collection_key: { collection: KV.collection, key } },
    update: { value: value as any }, create: { collection: KV.collection, key, value: value as any },
  });
}

async function flexCtx() {
  const ml = await getMlClient();
  const integ = await prisma.integration.findUnique({ where: { provider: 'mercadolibre' } });
  if (!ml || !integ?.mlUserId) throw new ValidationError('Mercado Libre no está conectado');
  const subs: any = await ml.flexSubscriptions('MLA', integ.mlUserId);
  const svc = (Array.isArray(subs) ? subs : []).find((s: any) => s?.mode === 'FLEX' && s?.service_id != null);
  if (!svc) throw new ValidationError('La cuenta no tiene Envíos Flex activo');
  return { ml, userId: integ.mlUserId, serviceId: svc.service_id as string | number };
}

const zoneIds = (res: any): string[] => (Array.isArray(res?.zones) ? res.zones.map((z: any) => String(z?.id)).filter(Boolean) : []);
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

// Deja habilitadas EXACTAMENTE estas zonas. No toca días, horarios ni cupos.
export async function setFlexZones(ids: string[], dryRun = false) {
  const want = [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
  if (!want.length) throw new ValidationError('Tiene que quedar al menos una zona');
  const { ml, userId, serviceId } = await flexCtx();
  const cur: any = await ml.flexZones('MLA', userId, serviceId, true);
  const before = zoneIds(cur);
  const available = zoneIds(cur?.availables);
  const unknown = want.filter((id) => available.length > 0 && !available.includes(id));
  if (unknown.length) throw new ValidationError(`Zonas que Mercado Libre no ofrece para esta cuenta: ${unknown.join(', ')}`);
  // Con horario de corte por zona, cada zona lleva su corte: acá no se inventa uno.
  if ((cur?.zones ?? []).some((z: any) => z?.cutoff)) throw new ValidationError('La cuenta tiene horario de corte por zona: las zonas se cambian desde Mercado Libre');
  const body = { zones: want.map((id) => ({ id })) };
  if (dryRun) return { dryRun: true, before, send: body, available };
  if (sameSet(before, want)) return { ok: true, changed: false, before, after: before };
  await ml.flexSetZones('MLA', userId, serviceId, body);
  const after = zoneIds(await ml.flexZones('MLA', userId, serviceId));
  if (!sameSet(after, want)) throw new Error(`Mercado Libre no dejó las zonas pedidas (quedaron: ${after.join(', ') || 'ninguna'})`);
  return { ok: true, changed: true, before, after };
}

// Apaga un día de Flex. Los otros días quedan como están (franja, corte y cupo).
export async function flexDayOff(day: FlexDayKey) {
  const { ml, userId, serviceId } = await flexCtx();
  const cur: any = await ml.flexDeliveryRanges('MLA', userId, serviceId);
  const ranges: Record<string, any[]> = {};
  for (const d of DAYS) if (Array.isArray(cur?.delivery_ranges?.[d]) && cur.delivery_ranges[d].length) ranges[d] = cur.delivery_ranges[d];
  if (!ranges[day]) return { ok: true, changed: false, before: cur?.delivery_ranges ?? null, after: cur?.delivery_ranges ?? null };
  delete ranges[day];
  if (!Object.keys(ranges).length) throw new ValidationError('No puede quedar Flex sin ningún día');
  await ml.flexSetDeliveryRanges('MLA', userId, serviceId, { delivery_window: cur?.delivery_window ?? 'same_day', delivery_ranges: ranges });
  const after: any = await ml.flexDeliveryRanges('MLA', userId, serviceId);
  if (Array.isArray(after?.delivery_ranges?.[day]) && after.delivery_ranges[day].length) throw new Error('Mercado Libre no apagó el día');
  return { ok: true, changed: true, before: cur?.delivery_ranges ?? null, after: after?.delivery_ranges ?? null };
}

export async function getFlexPlan() { return kvGet<FlexPlan>(KV.plan); }

export async function setFlexPlan(at: Date, what: { zones?: string[]; dayOff?: FlexDayKey }) {
  if (!(at.getTime() > Date.now() - 60_000)) throw new ValidationError('Esa hora ya pasó');
  if (!what.zones?.length && !what.dayOff) throw new ValidationError('Falta qué cambiar (zonas o día a apagar)');
  // Se valida ahora, para no enterarse del error a la hora programada.
  if (what.zones?.length) await setFlexZones(what.zones, true);
  const plan: FlexPlan = { at: at.toISOString(), status: 'pending', createdAt: new Date().toISOString(), attempts: 0 };
  if (what.zones?.length) plan.zones = [...new Set(what.zones)];
  if (what.dayOff) plan.dayOff = what.dayOff;
  await kvSet(KV.plan, plan);
  return plan;
}

export async function cancelFlexPlan() {
  const cur = await getFlexPlan();
  if (!cur || cur.status !== 'pending') throw new ValidationError('No hay un cambio de Flex programado');
  const next: FlexPlan = { ...cur, status: 'cancelled', finishedAt: new Date().toISOString() };
  await kvSet(KV.plan, next);
  return next;
}

const errText = (err: any) => {
  const d = err?.response?.data;
  return String(d?.message ?? d?.error ?? err?.message ?? 'error').slice(0, 300);
};

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const p = await getFlexPlan();
    if (!p || p.status !== 'pending') return;
    const late = Date.now() - new Date(p.at).getTime();
    if (late < 0) return;
    if (late > EXPIRE_MS) { await kvSet(KV.plan, { ...p, status: 'expired', finishedAt: new Date().toISOString(), note: 'El servidor no estaba disponible a esa hora' }); return; }
    try {
      const result: Record<string, unknown> = {};
      if (p.zones?.length) result.zones = await setFlexZones(p.zones);
      if (p.dayOff) result.day = await flexDayOff(p.dayOff);
      await kvSet(KV.plan, { ...p, status: 'done', finishedAt: new Date().toISOString(), attempts: (p.attempts ?? 0) + 1, result, note: undefined });
    } catch (err: any) {
      const attempts = (p.attempts ?? 0) + 1;
      const giveUp = attempts >= MAX_ATTEMPTS || err instanceof ValidationError;
      await kvSet(KV.plan, { ...p, attempts, note: errText(err), ...(giveUp ? { status: 'error', finishedAt: new Date().toISOString() } : {}) });
    }
  } catch { /* se reintenta en el próximo tick */ } finally { ticking = false; }
}

export function startFlexPlanScheduler() {
  setInterval(() => { void tick(); }, TICK_MS).unref?.();
}
