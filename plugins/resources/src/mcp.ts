/**
 * MCP-Server (Model Context Protocol, „Streamable HTTP“ ohne Streaming) unter /mcp/resources.
 * Agenten binden ihn als Werkzeug-Server ein (MCP-Konfiguration: type "http", url https://<host>/mcp/resources,
 * Kopfzeile "Authorization: Bearer <token>").
 * Anmeldung mit einem API-Token von BasaltNotes (Recht „write“ in irgendeinem Vault).
 * Texte für das Modell sind englisch – Agenten verstehen das unabhängig von der Sprache der Oberfläche.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ServerPluginContext } from '@basaltnotes/plugin-sdk'
import { DEFAULT_TTL_MIN, MAX_TTL_MIN, MAX_WAIT_S, ResourceStore, StoreError, type Claim, type Waiter } from './store.js'
import { allow, isAdmin, parseMode, whoOf } from './routes.js'

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']

const INSTRUCTIONS = `Coordinates work between AI agents (and humans) on shared resources such as projects, hosts, services or notes.
Before larger work on something others might touch: check it with resource_status, then claim it with resource_claim
(mode "use" = I am working here, others may too; mode "lock" = exclusive). Renew long work before the claim expires,
and always release when done. A claim expires on its own after ttl_minutes, so crashed sessions do not block forever.
Name resources with a kind prefix, e.g. "project:BasaltNote", "host:truenas", "service:basalt-notes", "note:Vault/Title".
"/" builds a hierarchy: a lock on "project:A" also covers "project:A/docs". This is an agreement, not enforcement:
respect claims of others, and tell the user when something you need is taken.`

const TOOLS = [
  {
    name: 'resources_list',
    description: 'List all current claims (who uses or locks which resource, purpose, expiry) and the waiting queue.',
    inputSchema: { type: 'object', properties: { prefix: { type: 'string', description: 'Only resources starting with this text, e.g. "project:"' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'resource_status',
    description: 'Is a resource free? Shows claims on it (including parent and child resources) and who waits for it.',
    inputSchema: { type: 'object', properties: { resource: { type: 'string', description: 'e.g. "project:BasaltNote"' } }, required: ['resource'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'resource_claim',
    description: `Mark a resource as in use ("use", shared) or lock it exclusively ("lock"). Returns the claim id you need for renew/release. If it is taken, returns who holds it; with wait_seconds (max ${MAX_WAIT_S}) you queue up and wait. Claiming again with the same holder renews or upgrades your claim.`,
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string', description: 'Resource name with kind prefix, e.g. "project:BasaltNote", "host:truenas"' },
        mode: { type: 'string', enum: ['use', 'lock'], description: '"use" (default): shared marker; "lock": exclusive' },
        purpose: { type: 'string', description: 'What you are doing, e.g. "Release 0.35.0: build, push, deploy"' },
        holder: { type: 'string', description: 'Who you are: agent and session, e.g. "coding agent / devbox / BasaltNote session"' },
        ttl_minutes: { type: 'number', description: `Validity in minutes (default ${DEFAULT_TTL_MIN}, max ${MAX_TTL_MIN}); renew before it expires` },
        wait_seconds: { type: 'number', description: `Queue up and wait up to this many seconds if taken (default 0, max ${MAX_WAIT_S}); call again to keep your place` },
      },
      required: ['resource', 'purpose', 'holder'],
    },
  },
  {
    name: 'resource_renew',
    description: 'Extend your claim (long work). Optionally update the purpose.',
    inputSchema: {
      type: 'object',
      properties: { claim_id: { type: 'string' }, ttl_minutes: { type: 'number' }, purpose: { type: 'string' } },
      required: ['claim_id'],
    },
  },
  {
    name: 'resource_release',
    description: 'Release your claim when done. Optionally leave a note (e.g. what you changed).',
    inputSchema: { type: 'object', properties: { claim_id: { type: 'string' }, note: { type: 'string' } }, required: ['claim_id'] },
    annotations: { destructiveHint: false },
  },
]

// Meldungen des Speichers für Agenten auf Englisch
const EN: Record<string, string> = {
  'Ressource fehlt.': 'Resource is missing.',
  'Name der Ressource ist zu lang (höchstens 200 Zeichen).': 'Resource name is too long (at most 200 characters).',
  'Angabe „holder“ fehlt (wer belegt, z. B. Agent und Sitzung).': '"holder" is missing (who claims, e.g. agent and session).',
  'Angabe „purpose“ fehlt (wofür die Ressource gebraucht wird).': '"purpose" is missing (what the resource is needed for).',
  'Diese Belegung gibt es nicht (mehr) – vermutlich abgelaufen. Neu belegen.': 'This claim does not exist (any more) – probably expired. Claim again.',
  'Diese Belegung gehört einem anderen Zugang.': 'This claim belongs to another access.',
  'Diese Belegung gibt es nicht (mehr) – vermutlich schon abgelaufen oder freigegeben.': 'This claim does not exist (any more) – probably expired or released already.',
  '„mode“ muss „use“ (in Benutzung) oder „lock“ (gesperrt) sein.': '"mode" must be "use" or "lock".',
  'Dieser Zugang darf Ressourcen nicht sehen.': 'This access may not see resources.',
}
const en = (m: string) => EN[m] ?? (m.startsWith('Dauer muss') ? `Duration must be between 1 and ${MAX_TTL_MIN} minutes.` : m)

const line = (c: Claim) =>
  `- ${c.resource}: ${c.mode === 'lock' ? 'LOCKED' : 'in use'} by ${c.holder} – "${c.purpose}" (since ${c.created.slice(0, 16).replace('T', ' ')} UTC, expires ${c.expires.slice(0, 16).replace('T', ' ')} UTC, claim ${c.id})`
const wline = (w: Waiter, i: number) => `  ${i + 1}. ${w.holder} waits for ${w.mode} on ${w.resource} – "${w.purpose}"`

function result(text: string, data: unknown, isError = false) {
  return { content: [{ type: 'text', text }], structuredContent: data as Record<string, unknown>, isError }
}

async function callTool(store: ResourceStore, req: FastifyRequest, ctx: ServerPluginContext, name: string, args: any, signal: AbortSignal) {
  const H = ctx.helpers
  const me = whoOf(req)
  switch (name) {
    case 'resources_list': {
      allow(H, req, 'read')
      const prefix = String(args?.prefix ?? '').toLowerCase()
      const claims = store.claims().filter((c) => !prefix || c.resource.toLowerCase().startsWith(prefix))
      const waiters = store.waiters().filter((w) => !prefix || w.resource.toLowerCase().startsWith(prefix))
      const text = claims.length ? `${claims.length} claim(s):\n${claims.map(line).join('\n')}${waiters.length ? `\nQueue:\n${waiters.map(wline).join('\n')}` : ''}` : 'Nothing is claimed – all resources are free.'
      return result(text, { claims, waiters })
    }
    case 'resource_status': {
      allow(H, req, 'read')
      const s = store.status(args?.resource)
      const text = s.free
        ? `${s.resource} is free.${s.waiters.length ? `\nQueue:\n${s.waiters.map(wline).join('\n')}` : ''}`
        : `${s.resource} is ${s.locked ? 'LOCKED' : 'in use'}:\n${s.claims.map(line).join('\n')}${s.waiters.length ? `\nQueue:\n${s.waiters.map(wline).join('\n')}` : ''}`
      return result(text, s)
    }
    case 'resource_claim': {
      allow(H, req, 'write')
      const r = await store.claimWaiting(
        { resource: args?.resource, mode: parseMode(args?.mode), purpose: args?.purpose, holder: String(args?.holder ?? '').trim() || me.name, principal: me.key, ttlMin: args?.ttl_minutes },
        Number(args?.wait_seconds) || 0,
        signal,
      )
      if (r.ok) {
        const others = r.others.length ? `\nAlso working here (shared use):\n${r.others.map(line).join('\n')}` : ''
        return result(`${r.renewed ? 'Renewed' : 'Claimed'}: ${line(r.claim).slice(2)}\nRenew before it expires; release with resource_release when done.${others}`, { claim: r.claim, renewed: r.renewed, others: r.others })
      }
      const text = `NOT claimed – ${r.blockers.length ? `taken:\n${r.blockers.map(line).join('\n')}` : 'others are queued before you.'}${r.queue_position ? `\nYou are number ${r.queue_position} in the queue; call resource_claim again (with wait_seconds) to keep your place.` : '\nDo not work on it now: tell the user, wait (wait_seconds) or choose something else.'}`
      return result(text, { claimed: false, blockers: r.blockers, queue_position: r.queue_position, waiter_id: r.waiter_id }, true)
    }
    case 'resource_renew': {
      allow(H, req, 'write')
      const c = store.renew(String(args?.claim_id ?? ''), { principal: me.key, admin: isAdmin(H, req) }, args?.ttl_minutes ?? DEFAULT_TTL_MIN, args?.purpose)
      return result(`Renewed: ${line(c).slice(2)}`, { claim: c })
    }
    case 'resource_release': {
      allow(H, req, 'write')
      const c = store.release(String(args?.claim_id ?? ''), { principal: me.key, by: me.name, canForce: false }, args?.note)
      return result(`Released ${c.resource}.`, { released: c })
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 })
  }
}

async function handle(store: ResourceStore, req: FastifyRequest, ctx: ServerPluginContext, msg: any, signal: AbortSignal): Promise<any | null> {
  const id = msg?.id
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request')
  // Benachrichtigungen (ohne id) bekommen keine Antwort
  if (id === undefined || id === null) return null
  switch (msg.method) {
    case 'initialize': {
      const want = msg.params?.protocolVersion
      return reply({
        protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'basaltnotes-resources', title: 'BasaltNotes resources', version: ctx.manifest.version },
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: TOOLS })
    case 'tools/call': {
      try {
        return reply(await callTool(store, req, ctx, msg.params?.name, msg.params?.arguments ?? {}, signal))
      } catch (e: any) {
        if (e?.rpc) return fail(e.rpc, e.message)
        // Fehler der Werkzeuge als Ergebnis mit isError – so sieht das Modell die Meldung
        const message = e instanceof StoreError ? en(e.message) : en(String(e?.message ?? e))
        return reply(result(`Error: ${message}`, { error: message }, true))
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`)
  }
}

export function registerMcp(app: FastifyInstance, ctx: ServerPluginContext, store: ResourceStore) {
  const H = ctx.helpers
  const auth = (req: FastifyRequest): boolean => {
    const h = String(req.headers.authorization ?? '')
    const token = /^Bearer\s+(.+)$/i.exec(h)?.[1]?.trim()
    return !!token && H.authenticateToken(req, token)
  }
  const deny = (reply: FastifyReply) =>
    reply
      .code(401)
      .header('WWW-Authenticate', 'Bearer realm="BasaltNotes"')
      .send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: send "Authorization: Bearer <BasaltNotes API token>"' } })

  app.post('/mcp/resources', async (req, reply) => {
    if (!ctx.isEnabled()) return reply.code(404).send()
    if (!auth(req)) return deny(reply)
    const ctrl = new AbortController()
    req.raw.on('close', () => ctrl.abort())
    const body = req.body as any
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handle(store, req, ctx, m, ctrl.signal)))).filter(Boolean)
      return out.length ? reply.type('application/json').send(out) : reply.code(202).send()
    }
    const out = await handle(store, req, ctx, body, ctrl.signal)
    return out ? reply.type('application/json').send(out) : reply.code(202).send()
  })
  // Kein Server-Sent-Events-Kanal: Ereignisse vom Server gibt es nicht
  for (const method of ['GET', 'DELETE'] as const) {
    app.route({
      method,
      url: '/mcp/resources',
      handler: async (_req, reply) => reply.code(405).header('Allow', 'POST').send(),
    })
  }
}
