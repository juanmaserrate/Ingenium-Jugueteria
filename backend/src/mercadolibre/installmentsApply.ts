import { prisma } from '../db.js';
import { requireMlClient, type MlClient } from './client.js';
import { mlErrorText } from './repairPure.js';
import { getSetting, setSetting } from '../services/settings.js';
import { ValidationError } from '../utils/errors.js';
import { APPLY_TARGETS, campaignOf, nextTags, planInstallments, type ApplyTarget } from './installmentsPure.js';

// Cuotas en Mercado Libre: APLICA una opción de cuotas a las publicaciones vinculadas
// (tipo de publicación + etiqueta de campaña). Cambia la comisión que cobra ML por venta, así
// que solo corre cuando el vendedor lo pide. No toca precio, stock, fotos ni título.
// Es reversible (target 'sin' vuelve a "sin cuotas") y repetible: lo ya aplicado se saltea.

export type ApplyRow = {
  itemId: string; result: 'changed' | 'already' | 'skipped' | 'error'; detail: string | null;
  status: string | null; prevType: string | null; prevCampaign: string | null;
};
type ApplyState = {
  status: 'running' | 'done' | 'error' | 'stopped';
  target: ApplyTarget; scope: 'all' | 'selection';
  startedAt: string; finishedAt: string | null;
  total: number; done: number; changed: number; already: number; skipped: number; errors: number;
  message: string | null; rows: ApplyRow[];
};

const KV = { collection: 'ml_mass', key: 'installments_apply' };
const DEFAULT_KEY = 'ml_installments_default'; // 'x3' = las publicaciones nuevas también salen con 3 cuotas
const ITEM_FIELDS = 'id,status,listing_type_id,tags,category_id,condition';
let job: ApplyState | null = null;
let stopAsked = false;

async function save(j: ApplyState) {
  await prisma.kvItem.upsert({
    where: { collection_key: { collection: KV.collection, key: KV.key } },
    update: { value: j as any }, create: { collection: KV.collection, key: KV.key, value: j as any },
  }).catch(() => {});
}
async function load(): Promise<ApplyState | null> {
  if (job) return job;
  const row = await prisma.kvItem.findUnique({ where: { collection_key: { collection: KV.collection, key: KV.key } } }).catch(() => null);
  const v = (row?.value as ApplyState) ?? null;
  // Si el servidor se reinició a mitad, quedó incompleto: relanzarlo saltea lo ya aplicado.
  return v && v.status === 'running' ? { ...v, status: 'error', message: 'Se interrumpió: volvé a lanzarlo (lo ya aplicado se saltea).' } : v;
}

// ¿La categoría admite la campaña? Se guarda un rato: son pocas categorías para miles de publicaciones.
const catCache = new Map<string, { at: number; enabled: boolean | null }>();
const CAT_TTL_MS = 6 * 60 * 60 * 1000;
async function categoryEnabled(ml: MlClient, tag: string, categoryId: string): Promise<boolean | null> {
  const key = `${tag}|${categoryId}`;
  const hit = catCache.get(key);
  if (hit && Date.now() - hit.at < CAT_TTL_MS) return hit.enabled;
  let enabled: boolean | null = null;
  try { const r: any = await ml.campaignCategoryEnabled(tag, categoryId); enabled = typeof r?.enabled === 'boolean' ? r.enabled : null; }
  catch { enabled = null; }
  if (enabled != null) catCache.set(key, { at: Date.now(), enabled });
  return enabled;
}

const errText = (err: any) => `${err?.response?.status ?? ''} ${mlErrorText(err)}`.trim().slice(0, 220);

// ML pide mandar todas las etiquetas que ya tenía la publicación. Si rechaza alguna de las
// propias (las pone el sistema de ML), se manda solo la de la campaña.
async function putTags(ml: MlClient, itemId: string, tags: unknown, tag: string | null) {
  try { await ml.updateItem(itemId, { tags: nextTags(tags, tag) }); }
  catch (err: any) {
    const st = Number(err?.response?.status);
    if (!tag || !(st >= 400 && st < 500)) throw err;
    try { await ml.updateItem(itemId, { tags: [tag] }); }
    catch (e2: any) { throw Object.assign(e2, { _first: errText(err) }); }
  }
}


// Aplica el destino a UNA publicación ya leída de ML (campos de ITEM_FIELDS).
export async function applyInstallmentsToItem(ml: MlClient, it: any, target: ApplyTarget): Promise<ApplyRow> {
  const t = APPLY_TARGETS[target];
  const itemId = String(it?.id ?? '');
  const prevType = it?.listing_type_id ? String(it.listing_type_id) : null;
  const prevCampaign = campaignOf(it?.tags);
  const base = { itemId, status: it?.status ? String(it.status) : null, prevType, prevCampaign };
  const needsCheck = !!t.tag && !(prevType === t.listingType && prevCampaign === t.tag);
  const enabled = needsCheck && it?.category_id ? await categoryEnabled(ml, t.tag!, String(it.category_id)) : null;
  const plan = planInstallments(it, target, needsCheck ? enabled : true);
  if (plan.action === 'already') return { ...base, result: 'already', detail: null };
  if (plan.action === 'skip') return { ...base, result: 'skipped', detail: plan.reason };

  let typeChanged = false;
  let step = 'leer';
  try {
    let tags: unknown = it?.tags;
    // Una campaña de otro tipo de publicación no puede quedar puesta al cambiar el tipo.
    step = 'quitar la campaña anterior';
    if (prevCampaign && (plan.setType || !t.tag)) { await putTags(ml, itemId, tags, null); tags = nextTags(tags, null); }
    step = 'cambiar el tipo de publicación';
    if (plan.setType) { await ml.setListingType(itemId, plan.setType); typeChanged = true; }
    step = 'poner la campaña';
    if (t.tag && plan.setTags) await putTags(ml, itemId, tags, t.tag);
    // Se confirma leyendo de nuevo: tiene que haber quedado el tipo y la campaña pedidos.
    step = 'verificar';
    const after: any = await ml.getItem(itemId);
    const type = String(after?.listing_type_id ?? '');
    const campaign = campaignOf(after?.tags);
    if (type !== t.listingType || campaign !== t.tag) throw new Error(`No quedó aplicado (tipo ${type || '?'}, campaña ${campaign ?? 'ninguna'})`);
    return { ...base, result: 'changed', detail: null };
  } catch (err: any) {
    let detail = `Al ${step}: ${errText(err)}${err?._first ? ` (con todas las etiquetas: ${err._first})` : ''}`;
    // Nunca dejarla "con cuotas" sin la campaña (serían 6 cuotas, más caras): vuelve al tipo anterior.
    if (typeChanged && t.tag && prevType) {
      try { await ml.setListingType(itemId, prevType); detail += ' · volvió al tipo anterior'; }
      catch (e2: any) { detail += ` · ATENCIÓN: quedó con cuotas sin la campaña (${errText(e2)})`; }
    }
    return { ...base, result: 'error', detail };
  }
}

export async function installmentsApplyStatus(withRows = false) {
  const j = await load();
  if (!j) return null;
  const { rows, ...rest } = j;
  const def = await getSetting(DEFAULT_KEY).catch(() => null);
  return { ...rest, defaultForNew: def === 'x3' ? 'x3' : 'sin', ...(withRows ? { rows } : { issues: rows.filter((r) => r.result === 'error' || r.result === 'skipped').length }) };
}

export function stopInstallmentsApply() {
  if (job?.status !== 'running') return { stopped: false };
  stopAsked = true;
  return { stopped: true };
}

export async function startInstallmentsApply(opts: { target: ApplyTarget; itemIds?: string[]; limit?: number | null }) {
  if (job?.status === 'running') return { started: false, reason: 'Ya hay un cambio de cuotas corriendo' };
  if (!APPLY_TARGETS[opts.target]) throw new ValidationError('Opción de cuotas inválida');
  const linked = [...new Set((await prisma.variantMeliMapping.findMany({ select: { mlItemId: true } })).map((m) => m.mlItemId))];
  let ids: string[];
  if (opts.itemIds?.length) {
    const set = new Set(linked);
    const foreign = opts.itemIds.filter((id) => !set.has(id));
    if (foreign.length) throw new ValidationError(`No están vinculadas a un producto del sistema: ${foreign.slice(0, 5).join(', ')}`);
    ids = [...new Set(opts.itemIds)];
  } else ids = linked;
  if (opts.limit && opts.limit > 0) ids = ids.slice(0, opts.limit);
  const scope: ApplyState['scope'] = opts.itemIds?.length || opts.limit ? 'selection' : 'all';
  // Aplicarlo a TODO también fija cómo salen las publicaciones nuevas de acá en más.
  if (scope === 'all') await setSetting(DEFAULT_KEY, opts.target);
  stopAsked = false;
  job = {
    status: 'running', target: opts.target, scope, startedAt: new Date().toISOString(), finishedAt: null,
    total: ids.length, done: 0, changed: 0, already: 0, skipped: 0, errors: 0, message: null, rows: [],
  };
  const mine = job;
  await save(mine);
  void run(mine, ids).catch(async (err) => {
    mine.status = 'error'; mine.finishedAt = new Date().toISOString(); mine.message = String(err?.message ?? 'error').slice(0, 300);
    await save(mine);
  });
  return { started: true, total: ids.length, scope };
}

async function run(j: ApplyState, ids: string[]) {
  const ml = await requireMlClient();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 20) chunks.push(ids.slice(i, i + 20));
  const push = (row: ApplyRow) => {
    j.rows.push(row); j.done++;
    if (row.result === 'changed') j.changed++; else if (row.result === 'already') j.already++;
    else if (row.result === 'skipped') j.skipped++; else j.errors++;
  };
  let next = 0;
  let sinceSave = 0;
  const worker = async () => {
    while (next < chunks.length && !stopAsked) {
      const chunk = chunks[next++];
      let bodies = new Map<string, any>();
      try {
        const res: any = await ml.getItemsMulti(chunk, ITEM_FIELDS);
        for (const e of Array.isArray(res) ? res : []) if (e?.code === 200 && e?.body?.id) bodies.set(String(e.body.id), e.body);
      } catch { bodies = new Map(); }
      for (const id of chunk) {
        if (stopAsked) break;
        const it = bodies.get(id);
        if (!it) { push({ itemId: id, result: 'error', detail: 'No se pudo leer de Mercado Libre', status: null, prevType: null, prevCampaign: null }); continue; }
        push(await applyInstallmentsToItem(ml, it, j.target));
      }
      if (++sinceSave >= 5) { sinceSave = 0; await save(j); }
    }
  };
  // De a 3 en paralelo: son dos o tres llamadas por publicación; sin pasarse del límite de ML.
  await Promise.all([worker(), worker(), worker()]);
  j.status = stopAsked ? 'stopped' : 'done';
  j.message = stopAsked ? 'Se frenó a pedido: relanzarlo sigue con lo que falta.' : null;
  j.finishedAt = new Date().toISOString();
  await save(j);
}

// Publicaciones NUEVAS: si el vendedor eligió 3 cuotas para todo, salen también con 3 cuotas.
// Nunca falla la publicación por esto (si no se puede, queda sin cuotas y el próximo repaso la toma).
export async function applyDefaultInstallments(itemId: string, ml: MlClient): Promise<void> {
  try {
    if ((await getSetting(DEFAULT_KEY)) !== 'x3') return;
    const res: any = await ml.getItemsMulti([itemId], ITEM_FIELDS);
    const it = (Array.isArray(res) ? res : [])[0]?.body;
    if (it?.id) await applyInstallmentsToItem(ml, it, 'x3');
  } catch { /* no fatal */ }
}
