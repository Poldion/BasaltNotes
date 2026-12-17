/** REST-API unter /api/v1/resources – für Agenten (Token) und die Oberfläche */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { PluginHelpers, ServerPluginContext } from '@basaltnotes/plugin-sdk'
import { DEFAULT_TTL_MIN, MAX_TTL_MIN, MAX_WAIT_S, ResourceStore, StoreError, type Mode } from './store.js'

const tags = ['Ressourcen (Plugin)']

/** Wer fragt: stabiler Schlüssel (für „gehört mir“) und lesbarer Name */
export function whoOf(req: FastifyRequest): { key: string; name: string; session: boolean; players: boolean } {
  const p = (req as any).principal as { kind: string; name: string; userId?: string; tokenId?: string; displayName?: string; visibility?: string | null } | undefined
  if (!p) return { key: 'anon', name: 'anon', session: false, players: false }
  const key = p.kind === 'token' ? `token:${p.name}${p.tokenId ? `#${String(p.tokenId).slice(-6)}` : ''}` : `user:${p.displayName || p.name}`
  return { key, name: p.displayName || p.name, session: p.kind === 'session', players: p.visibility === 'players' }
}

export function isAdmin(H: PluginHelpers, req: FastifyRequest): boolean {
  try {
    H.requireScope(req, 'admin')
    return true
  } catch {
    return false
  }
}

/** Spieler-Zugänge sehen die Belegungen nicht – sie verraten, woran die Spielleitung arbeitet */
export function allow(H: PluginHelpers, req: FastifyRequest, scope: 'read' | 'write') {
  H.requireScope(req, scope)
  if (whoOf(req).players) throw H.error('forbidden', 'Dieser Zugang darf Ressourcen nicht sehen.')
}

export function asApiError(H: PluginHelpers, e: unknown): unknown {
  return e instanceof StoreError ? H.error(e.code, e.message, e.details) : e
}

export function parseMode(v: unknown): Mode {
  if (v === undefined || v === null || v === '' || v === 'use') return 'use'
  if (v === 'lock') return 'lock'
  throw new StoreError('validation_error', '„mode“ muss „use“ (in Benutzung) oder „lock“ (gesperrt) sein.')
}

export function registerRoutes(app: FastifyInstance, ctx: ServerPluginContext, store: ResourceStore) {
  const H = ctx.helpers

  app.get('/resources', { schema: { tags, summary: 'Alle aktuellen Belegungen und Warteplätze' } }, async (req) => {
    allow(H, req, 'read')
    return { claims: store.claims(), waiters: store.waiters(), now: new Date().toISOString(), me: whoOf(req).key }
  })

  app.get('/resources/status', { schema: { tags, summary: 'Stand einer Ressource (?resource=projekt:BasaltNote): frei, gesperrt, wer sie benutzt, wer wartet' } }, async (req) => {
    allow(H, req, 'read')
    try {
      return store.status(String((req.query as any)?.resource ?? ''))
    } catch (e) {
      throw asApiError(H, e)
    }
  })

  app.get('/resources/history', { schema: { tags, summary: 'Verlauf (neueste zuerst; ?resource=…&limit=100)' } }, async (req) => {
    allow(H, req, 'read')
    const q = req.query as any
    try {
      return { items: store.history({ resource: q?.resource || undefined, limit: Number(q?.limit) || 100 }) }
    } catch (e) {
      throw asApiError(H, e)
    }
  })

  app.post(
    '/resources/claim',
    {
      schema: {
        tags,
        summary: `Ressource belegen {resource, mode: use|lock, purpose, holder?, ttl_minutes? (Standard ${DEFAULT_TTL_MIN}, höchstens ${MAX_TTL_MIN}), wait_seconds? (höchstens ${MAX_WAIT_S}: anstellen und warten)} → 200 {claim} oder 409 mit dem, was im Weg ist`,
        body: {
          type: 'object',
          required: ['resource', 'purpose'],
          properties: {
            resource: { type: 'string' },
            mode: { type: 'string', enum: ['use', 'lock'] },
            purpose: { type: 'string' },
            holder: { type: 'string' },
            ttl_minutes: { type: 'number' },
            wait_seconds: { type: 'number' },
          },
        },
      },
    },
    async (req) => {
      allow(H, req, 'write')
      const b = req.body as any
      const me = whoOf(req)
      const ctrl = new AbortController()
      req.raw.on('close', () => ctrl.abort())
      try {
        const r = await store.claimWaiting(
          { resource: b.resource, mode: parseMode(b.mode), purpose: b.purpose, holder: b.holder?.trim() || me.name, principal: me.key, ttlMin: b.ttl_minutes },
          Number(b.wait_seconds) || 0,
          ctrl.signal,
        )
        if (r.ok) return { claim: r.claim, renewed: r.renewed, others: r.others }
        const first = r.blockers[0]
        const msg = first
          ? `Ressource belegt: „${first.resource}“ ist ${first.mode === 'lock' ? 'gesperrt' : 'in Benutzung'} von ${first.holder} (${first.purpose}) bis ${first.expires.slice(0, 16).replace('T', ' ')} UTC.`
          : 'Ressource belegt: Andere warten schon darauf.'
        throw H.error('conflict', msg, { blockers: r.blockers, queue_position: r.queue_position, waiter_id: r.waiter_id })
      } catch (e) {
        throw asApiError(H, e)
      }
    },
  )

  app.post(
    '/resources/claims/:id/renew',
    { schema: { tags, summary: 'Belegung verlängern {ttl_minutes?, purpose?}', body: { type: ['object', 'null'], properties: { ttl_minutes: { type: 'number' }, purpose: { type: 'string' } } } } },
    async (req) => {
      allow(H, req, 'write')
      const b = (req.body ?? {}) as any
      try {
        return { claim: store.renew((req.params as any).id, { principal: whoOf(req).key, admin: isAdmin(H, req) }, b.ttl_minutes ?? DEFAULT_TTL_MIN, b.purpose) }
      } catch (e) {
        throw asApiError(H, e)
      }
    },
  )

  app.post(
    '/resources/claims/:id/release',
    {
      schema: {
        tags,
        summary: 'Freigeben {note?, force?}. Fremde Belegungen nur mit force (Admins und angemeldete Benutzer in der Oberfläche)',
        body: { type: ['object', 'null'], properties: { note: { type: 'string' }, force: { type: 'boolean' } } },
      },
    },
    async (req) => {
      allow(H, req, 'write')
      const b = (req.body ?? {}) as any
      const me = whoOf(req)
      try {
        return { released: store.release((req.params as any).id, { principal: me.key, by: me.name, force: !!b.force, canForce: me.session || isAdmin(H, req) }, b.note) }
      } catch (e) {
        throw asApiError(H, e)
      }
    },
  )

  app.delete('/resources/waiters/:id', { schema: { tags, summary: 'Warteplatz aufgeben' } }, async (req) => {
    allow(H, req, 'write')
    try {
      return { removed: store.leaveQueue((req.params as any).id, { principal: whoOf(req).key, admin: isAdmin(H, req) }) }
    } catch (e) {
      throw asApiError(H, e)
    }
  })
}
