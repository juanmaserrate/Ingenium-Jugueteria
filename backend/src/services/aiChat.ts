import Anthropic from '@anthropic-ai/sdk';
import { prisma } from '../db.js';
import { env } from '../config.js';
import { AppError } from '../utils/errors.js';
import { randomId } from '../utils/crypto.js';
import { toolsFor, runAiTool, toolLabel, type ToolCtx } from './aiTools.js';
import { recordUsage, type CallUsage } from './aiUsage.js';

// Chat de IA del sistema ("Asistente"). Usa la API de Claude (Messages API) con su propia
// clave (ANTHROPIC_CHAT_API_KEY, distinta de la del escaneo de facturas) y herramientas de
// solo lectura sobre los datos del sistema (ver aiTools.ts).
//
// La conversación completa se guarda en el servidor (kv_items, colección "ai_chats") y cada
// turno se AGREGA al final sin tocar lo anterior: las respuestas del modelo se guardan tal
// cual llegan (incluidos sus bloques de razonamiento y de herramientas), que es lo que la
// API exige para poder continuar una conversación.

type Msg = Anthropic.Beta.BetaMessageParam;
type Conversation = {
  id: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
  messages: Msg[];
  usage: { input: number; output: number };
};

const KV = 'ai_chats';
const MAX_STEPS = 8;            // idas y vueltas de herramientas por pregunta
const MAX_MESSAGES = 120;       // tope de la conversación guardada
const CONTEXT_TAG = '<contexto>';
const ATTACH_TAG = '<adjunto>';

export type ChatAttachment = { purchaseId: string; documentId: string; filename: string };

export const aiChatEnabled = () => !!env.ANTHROPIC_CHAT_API_KEY;

async function loadConversation(id: string | undefined, userId: string): Promise<Conversation | null> {
  if (!id) return null;
  const row = await prisma.kvItem.findUnique({ where: { collection_key: { collection: KV, key: id } } });
  const conv = row?.value as unknown as Conversation | undefined;
  return conv && conv.userId === userId ? conv : null;
}

async function saveConversation(conv: Conversation) {
  await prisma.kvItem.upsert({
    where: { collection_key: { collection: KV, key: conv.id } },
    create: { collection: KV, key: conv.id, value: conv as any },
    update: { value: conv as any },
  });
}

// Lo que se muestra en pantalla: solo los textos del usuario y las respuestas del asistente
// (sin el contexto interno, el razonamiento ni las herramientas).
export async function conversationTranscript(id: string, userId: string) {
  const conv = await loadConversation(id, userId);
  if (!conv) return null;
  const out: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  for (const m of conv.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content as any[]);
    const text = blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string' && !b.text.startsWith(CONTEXT_TAG))
      .map((b) => (b.text.startsWith(ATTACH_TAG) ? `📎 ${(b.text.match(/factura "([^"]*)"/)?.[1]) ?? 'Factura adjunta'}` : b.text)).join('\n\n').trim();
    if (!text) continue;
    const last = out[out.length - 1];
    if (m.role === 'assistant' && last?.role === 'assistant') last.text += `\n\n${text}`;
    else out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', text });
  }
  return { id: conv.id, messages: out };
}

const SYSTEM = `Sos el asistente del sistema de ventas de Ingenium, una juguetería de Argentina. Tiene dos locales (sucursales) y además vende por internet en su Tienda Nube y en Mercado Libre. Hablás con una persona del equipo del negocio, dentro del propio sistema.

Para qué estás: responder preguntas sobre el negocio con los datos reales del sistema, y ayudar con dudas de uso del sistema o consultas generales del trabajo del local (redactar un mensaje para un cliente, hacer una cuenta, pensar una promoción).

Datos del sistema:
- Tenés herramientas para consultar ventas, productos vendidos, productos del inventario y stock. Cada vez que la respuesta dependa de un número del negocio, consultalo con una herramienta: nunca estimes ni inventes ventas, precios o stock. Si una herramienta no devuelve lo que hace falta, decí qué dato no pudiste obtener.
- Salvo armar el borrador de una compra a partir de una factura, solo podés leer. No podés cargar ventas, cambiar precios ni sumar o corregir stock; si te piden una acción así, explicá en qué pantalla del sistema se hace (POS, Ventas, Inventario, Compras, Caja, Señas, Clientes, Reportes, Configuración).
- Las fechas de las herramientas van en formato AAAA-MM-DD, en hora de Argentina. Cada mensaje del usuario trae la fecha y hora actual: usala para resolver "hoy", "ayer", "esta semana" o "este mes". La semana empieza el lunes.
- Facturas de proveedor (solo el administrador): cuando el mensaje trae un bloque <adjunto>, el usuario subió una factura. Leela con leer_factura y después guardala con guardar_compra, en ese orden y sin pedir permiso entre medio, salvo que la lectura tenga dudas serias (por ejemplo, la mitad de las líneas sin costo). Usá las cantidades y los costos tal como salen de la factura; no los corrijas por tu cuenta. Antes de guardar, para cada línea que leer_factura devuelve sin "en_sistema", fijate con buscar_productos si el local ya tiene ese producto cargado con otro código (buscá por las palabras principales del nombre y la marca); si lo encontrás sin dudas, pasá su codigo_sistema en esa línea para que no se cree duplicado, y si dudás, dejalo como nuevo y avisalo. Para cada producto nuevo escribí un nombre claro y un título para Mercado Libre. guardar_compra deja la compra como borrador en Compras: el stock no se suma hasta que una persona la reciba ahí. Al terminar contá cuántas líneas cargaste, cuántos productos ya estaban y cuántos son nuevos, el costo total, las líneas en las que tengas dudas (confianza baja, sin código de barras, costo raro frente al actual) y cuál es el paso siguiente. Si el usuario te pide cambios (otro margen, otro reparto, sacar una línea), volvé a llamar a guardar_compra con todas las líneas corregidas.
- Qué se publica lo decide el sistema con esta regla: un producto que ya está en el sistema no se publica (solo recibe stock); un producto nuevo queda marcado para publicarse en Tienda Nube y en Mercado Libre cuando se reciba la compra. Explicalo así si te preguntan.
- Si el usuario es encargado de una sucursal, las ventas que ves son solo las de su sucursal y no hay datos de costos ni de ganancias: si pregunta por eso, decile que esa información la ve el administrador.

Cómo responder:
- En español rioplatense, claro y directo, como un compañero de trabajo que conoce el negocio. Empezá por la respuesta; el detalle va después y solo si suma.
- Los importes van en pesos con el formato de Argentina, por ejemplo $ 1.250.300. Redondeá a pesos enteros salvo que te pidan centavos.
- La respuesta se muestra en un chat angosto: usá párrafos cortos y, para listar varios datos, una lista simple o una tabla chica de pocas columnas.
- Aclará siempre de qué período y de qué sucursal son los números que das.`;

function userBlock(name: string, ctx: ToolCtx) {
  const mine = ctx.branches.find((b) => b.id === ctx.branchId)?.name ?? ctx.branchId;
  const rol = ctx.role === 'admin' ? 'administrador (ve todas las sucursales, costos y ganancias)' : `encargado de la sucursal ${mine}`;
  return `Usuario: ${name || 'sin nombre'}, ${rol}.\nSucursales del negocio: ${ctx.branches.map((b) => b.name).join(' y ')}.`;
}

function nowContext() {
  const s = new Date().toLocaleString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const iso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return `${CONTEXT_TAG}Fecha y hora actual en Argentina: ${s} (${iso}).</contexto>`;
}

export type ChatEmit = (event: 'text' | 'tool' | 'done' | 'error', data: Record<string, unknown>) => void;

export async function runChatTurn(opts: {
  user: { userId: string; role: string; branchId: string };
  conversationId?: string;
  message: string;
  attachments?: ChatAttachment[];
  emit: ChatEmit;
  signal: AbortSignal;
}): Promise<void> {
  if (!aiChatEnabled()) throw new AppError(503, 'El asistente no está configurado: falta la clave ANTHROPIC_CHAT_API_KEY en el servidor.', 'AI_UNAVAILABLE');
  const { user, emit, signal } = opts;

  const [branches, dbUser, existing] = await Promise.all([
    prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    prisma.user.findUnique({ where: { id: user.userId }, select: { name: true } }),
    loadConversation(opts.conversationId, user.userId),
  ]);
  const ctx: ToolCtx = { role: user.role, branchId: user.branchId, branches, userId: user.userId, userName: dbUser?.name ?? '' };
  const tools = toolsFor(ctx);
  // Facturas adjuntas: van como una nota con los identificadores (el archivo no entra en la
  // conversación; lo lee la herramienta leer_factura).
  const attachBlocks = (opts.attachments ?? []).map((a) => ({
    type: 'text' as const,
    text: `${ATTACH_TAG}El usuario adjuntó la factura "${a.filename.replace(/["<>]/g, '')}". compra_id="${a.purchaseId}" documento_id="${a.documentId}"</adjunto>`,
  }));
  const now = new Date().toISOString();
  const conv: Conversation = existing ?? { id: randomId(), userId: user.userId, createdAt: now, updatedAt: now, messages: [], usage: { input: 0, output: 0 } };
  if (conv.messages.length >= MAX_MESSAGES) {
    throw new AppError(400, 'Esta conversación ya es muy larga. Empezá una conversación nueva para seguir.', 'AI_CONVERSATION_FULL');
  }

  // El turno se arma sobre una copia: recién se guarda si termina bien (si se corta o falla,
  // la conversación queda como estaba y se puede volver a preguntar).
  const messages: Msg[] = [
    ...conv.messages,
    { role: 'user', content: [{ type: 'text', text: nowContext() }, ...attachBlocks, { type: 'text', text: opts.message }] },
  ];

  const client = new Anthropic({ apiKey: env.ANTHROPIC_CHAT_API_KEY });
  let usageIn = 0, usageOut = 0;
  const calls: CallUsage[] = [];   // uso de cada llamada a la API, para el medidor de gasto
  let wroteText = false;       // ya se mandó texto en este turno
  let needSep = false;         // separar el texto del paso siguiente
  let jsonRetries = 0;
  let finished = false;

  try {
  for (let step = 0; step < MAX_STEPS && !finished; step++) {
    const stream = client.beta.messages.stream({
      model: env.ANTHROPIC_CHAT_MODEL,
      max_tokens: 16000,
      // Si el modelo declina por sus filtros de seguridad, la API reintenta sola con el
      // modelo de respaldo que corresponda (en la misma llamada).
      betas: ['server-side-fallback-2026-07-01', 'thinking-binding-controls-2026-08-01'] as any,
      fallbacks: 'default' as any,
      // El razonamiento guardado de turnos anteriores queda atado a las instrucciones y a la
      // lista de herramientas de ese momento. Si cambian (una versión nueva del sistema, otro
      // rol del usuario), en vez de rechazar el pedido la API descarta ese razonamiento viejo
      // y la conversación sigue con el texto y los datos, que es lo que importa.
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } as any,
      output_config: { effort: 'medium' },
      cache_control: { type: 'ephemeral' },
      system: [{ type: 'text', text: SYSTEM }, { type: 'text', text: userBlock(dbUser?.name ?? '', ctx) }],
      tools: tools as any,
      messages,
    }, { signal });

    stream.on('text', (delta) => {
      if (!delta) return;
      if (needSep && wroteText) emit('text', { delta: '\n\n' });
      needSep = false; wroteText = true;
      emit('text', { delta });
    });

    let msg: Anthropic.Beta.BetaMessage;
    try {
      msg = await stream.finalMessage();
      jsonRetries = 0;
    } catch (err) {
      // Errores de la API o corte del usuario: se propagan. Lo demás (entrada de herramienta
      // imposible de leer, conexión caída a mitad) se reintenta un par de veces.
      if (err instanceof Anthropic.APIError || signal.aborted || jsonRetries++ >= 2) throw err;
      step--;
      continue;
    }
    calls.push({
      model: msg.model || env.ANTHROPIC_CHAT_MODEL,
      input: msg.usage?.input_tokens ?? 0,
      cacheRead: msg.usage?.cache_read_input_tokens ?? 0,
      cacheWrite: msg.usage?.cache_creation_input_tokens ?? 0,
      output: msg.usage?.output_tokens ?? 0,
    });
    usageIn += (msg.usage?.input_tokens ?? 0) + (msg.usage?.cache_read_input_tokens ?? 0) + (msg.usage?.cache_creation_input_tokens ?? 0);
    usageOut += msg.usage?.output_tokens ?? 0;

    // Declinado por seguridad (también por el modelo de respaldo): no se guarda el turno.
    if (msg.stop_reason === 'refusal') {
      emit('error', { message: 'No puedo responder a ese pedido. Probá preguntarlo de otra manera.' });
      return;
    }
    if (msg.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: msg.content as any });
      continue;
    }

    const toolUses = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (toolUses.length === 0) {
      messages.push({ role: 'assistant', content: msg.content as any });
      if (msg.stop_reason === 'max_tokens') emit('text', { delta: '\n\n(La respuesta quedó cortada por ser muy larga. Pedime que siga.)' });
      finished = true;
      break;
    }
    // Una entrada de herramienta cortada por el tope de tokens puede parecer válida: no se ejecuta.
    if (msg.stop_reason === 'max_tokens') throw new AppError(502, 'La respuesta se cortó antes de terminar. Probá de nuevo.', 'AI_TRUNCATED');

    messages.push({ role: 'assistant', content: msg.content as any });
    for (const t of toolUses) emit('tool', { label: toolLabel(t.name) });
    const results = await Promise.all(toolUses.map((t) => runAiTool(t.name, t.input, ctx)));
    // Todos los resultados van juntos en UN solo mensaje.
    messages.push({
      role: 'user',
      content: toolUses.map((t, i) => ({ type: 'tool_result' as const, tool_use_id: t.id, content: results[i].content, ...(results[i].isError ? { is_error: true } : {}) })),
    });
    needSep = true;
    // Después de consultar datos, la API entrega la respuesta toda junta al final (no letra
    // por letra): mientras tanto se avisa que ya tiene los datos y está redactando.
    emit('tool', { label: 'Ya tengo los datos, preparando la respuesta' });
  }

  if (!finished) {
    throw new AppError(502, 'La consulta necesitó demasiados pasos y no llegó a una respuesta. Probá con una pregunta más puntual.', 'AI_TOO_MANY_STEPS');
  }

  conv.messages = messages;
  conv.updatedAt = new Date().toISOString();
  conv.usage = { input: (conv.usage?.input ?? 0) + usageIn, output: (conv.usage?.output ?? 0) + usageOut };
  await saveConversation(conv);
  const cost = await recordUsage({ id: user.userId, name: dbUser?.name ?? '' }, calls.splice(0));
  // El costo de la respuesta solo se le muestra al administrador.
  emit('done', { conversationId: conv.id, ...(user.role === 'admin' ? { costUsd: cost } : {}) });
  } finally {
    // Si el turno se cortó o falló, lo que se llegó a gastar se registra igual.
    if (calls.length) await recordUsage({ id: user.userId, name: dbUser?.name ?? '' }, calls);
  }
}

// Mensaje para mostrarle al usuario cuando falla la llamada a Claude.
export function aiErrorMessage(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return 'La clave de Claude configurada en el servidor no es válida o no tiene permiso.';
  }
  if (err instanceof Anthropic.RateLimitError) return 'Se alcanzó el límite de uso de la clave de Claude. Esperá un momento y probá de nuevo.';
  if (err instanceof Anthropic.BadRequestError) return `Claude rechazó el pedido: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'No se pudo conectar con Claude. Probá de nuevo.';
  if (err instanceof Anthropic.APIError) return `Claude devolvió un error (${err.status ?? 's/d'}). Probá de nuevo en un momento.`;
  return 'No se pudo completar la respuesta. Probá de nuevo.';
}
