/**
 * Belegungen von Ressourcen durch KI-Agenten (und Menschen).
 *
 * Eine Ressource ist ein frei gewählter Name, üblich mit Art davor: „projekt:BasaltNote“, „host:truenas“,
 * „dienst:basalt-notes“, „notiz:PoldLabConfig/Adressplan“. Mit „/“ entsteht eine Hierarchie: Eine Sperre auf
 * „projekt:BasaltNote“ gilt auch für „projekt:BasaltNote/docs“ und umgekehrt.
 *
 * Zwei Arten:
 * - use  („in Benutzung“): nur ein Hinweis, mehrere gleichzeitig möglich.
 * - lock („gesperrt“): exklusiv – kein anderer darf die Ressource (oder einen Teil davon) belegen.
 *
 * Jede Belegung läuft nach ihrer Zeit ab (Standard 30 min), solange sie nicht verlängert wird. So bleibt nach einem
 * Absturz nichts dauerhaft gesperrt. Wer warten will, stellt sich an: Die Warteschlange ist fair (wer zuerst kam,
 * bekommt die Ressource zuerst), Plätze verfallen, wenn sich der Wartende nicht mehr meldet.
 *
 * Alles ist eine Absprache, keine technische Sperre: Agenten müssen nachfragen.
 */
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { DbApi } from '@basaltnotes/plugin-sdk'

export type Mode = 'use' | 'lock'

export interface Claim {
  id: string
  resource: string
  mode: Mode
  holder: string
  principal: string
  purpose: string
  created: string
  renewed: string
  expires: string
}

export interface Waiter {
  id: string
  resource: string
  mode: Mode
  holder: string
  principal: string
  purpose: string
  created: string
  expires: string
}

export interface HistoryEntry {
  id: number
  at: string
  resource: string
  action: 'claim' | 'renew' | 'release' | 'expire' | 'force_release' | 'denied' | 'wait'
  mode: Mode | null
  holder: string
  principal: string
  purpose: string | null
  note: string | null
}

export const DEFAULT_TTL_MIN = 30
export const MAX_TTL_MIN = 24 * 60
export const MAX_WAIT_S = 120
/** So lange bleibt ein Platz in der Warteschlange, nachdem sich der Wartende zuletzt gemeldet hat */
export const WAIT_GRACE_S = 90
const HISTORY_KEEP = 2000

const now = () => new Date()
const iso = (d: Date) => d.toISOString()

export function normResource(raw: unknown): string {
  const s = String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
  if (!s) throw new StoreError('validation_error', 'Ressource fehlt.')
  if (s.length > 200) throw new StoreError('validation_error', 'Name der Ressource ist zu lang (höchstens 200 Zeichen).')
  return s
}

/** Gleich oder eine liegt in der anderen („projekt:A“ und „projekt:A/docs“) – Groß-/Kleinschreibung egal */
export function overlaps(a: string, b: string): boolean {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)
}

export class StoreError extends Error {
  constructor(
    public code: 'validation_error' | 'not_found' | 'conflict' | 'forbidden',
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

export interface ClaimInput {
  resource: string
  mode?: Mode
  holder: string
  principal: string
  purpose: string
  ttlMin?: number
}

export type ClaimResult =
  | { ok: true; claim: Claim; renewed: boolean; others: Claim[] }
  | { ok: false; blockers: Claim[]; queue_position: number | null; waiter_id: string | null }

export class ResourceStore {
  /** Meldet freigewordene Ressourcen an wartende Anfragen */
  readonly changes = new EventEmitter()

  constructor(private db: DbApi) {
    this.changes.setMaxListeners(200)
    db.run(`CREATE TABLE IF NOT EXISTS plugin_resources_claims (
      id TEXT PRIMARY KEY, resource TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, principal TEXT NOT NULL,
      purpose TEXT NOT NULL, created TEXT NOT NULL, renewed TEXT NOT NULL, expires TEXT NOT NULL)`)
    db.run(`CREATE TABLE IF NOT EXISTS plugin_resources_waiters (
      id TEXT PRIMARY KEY, resource TEXT NOT NULL, mode TEXT NOT NULL, holder TEXT NOT NULL, principal TEXT NOT NULL,
      purpose TEXT NOT NULL, created TEXT NOT NULL, expires TEXT NOT NULL)`)
    db.run(`CREATE TABLE IF NOT EXISTS plugin_resources_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, resource TEXT NOT NULL, action TEXT NOT NULL, mode TEXT,
      holder TEXT NOT NULL, principal TEXT NOT NULL, purpose TEXT, note TEXT)`)
  }

  private log(e: Omit<HistoryEntry, 'id' | 'at'>, at = iso(now())) {
    this.db.run(
      'INSERT INTO plugin_resources_history (at, resource, action, mode, holder, principal, purpose, note) VALUES (?,?,?,?,?,?,?,?)',
      at,
      e.resource,
      e.action,
      e.mode,
      e.holder,
      e.principal,
      e.purpose,
      e.note,
    )
  }

  /** Abgelaufene Belegungen und verwaiste Warteplätze entfernen */
  sweep(): void {
    const t = iso(now())
    const gone = this.db.all<Claim>('SELECT * FROM plugin_resources_claims WHERE expires <= ?', t)
    for (const c of gone) {
      this.db.run('DELETE FROM plugin_resources_claims WHERE id = ?', c.id)
      this.log({ resource: c.resource, action: 'expire', mode: c.mode, holder: c.holder, principal: c.principal, purpose: c.purpose, note: null }, c.expires)
    }
    this.db.run('DELETE FROM plugin_resources_waiters WHERE expires <= ?', t)
    const n = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM plugin_resources_history')?.n ?? 0
    if (n > HISTORY_KEEP + 200) this.db.run('DELETE FROM plugin_resources_history WHERE id <= (SELECT MAX(id) FROM plugin_resources_history) - ?', HISTORY_KEEP)
    if (gone.length) this.changes.emit('freed')
  }

  claims(): Claim[] {
    this.sweep()
    return this.db.all<Claim>('SELECT * FROM plugin_resources_claims ORDER BY resource COLLATE NOCASE, created')
  }

  waiters(): Waiter[] {
    this.sweep()
    return this.db.all<Waiter>('SELECT * FROM plugin_resources_waiters ORDER BY created, id')
  }

  history(opts: { resource?: string; limit?: number } = {}): HistoryEntry[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100))
    if (opts.resource) {
      const r = normResource(opts.resource)
      return this.db
        .all<HistoryEntry>('SELECT * FROM plugin_resources_history ORDER BY id DESC LIMIT 2000')
        .filter((h) => overlaps(h.resource, r))
        .slice(0, limit)
    }
    return this.db.all<HistoryEntry>('SELECT * FROM plugin_resources_history ORDER BY id DESC LIMIT ?', limit)
  }

  get(id: string): Claim | null {
    this.sweep()
    return this.db.get<Claim>('SELECT * FROM plugin_resources_claims WHERE id = ?', id) ?? null
  }

  /** Stand einer Ressource: Belegungen auf ihr, darüber oder darunter, und wer wartet */
  status(resource: string): { resource: string; free: boolean; locked: boolean; claims: Claim[]; waiters: Waiter[] } {
    const r = normResource(resource)
    const claims = this.claims().filter((c) => overlaps(c.resource, r))
    const waiters = this.waiters().filter((w) => overlaps(w.resource, r))
    return { resource: r, free: !claims.length, locked: claims.some((c) => c.mode === 'lock'), claims, waiters }
  }

  private static sameHolder(a: { holder: string; principal: string }, b: { holder: string; principal: string }) {
    return a.holder.toLowerCase() === b.holder.toLowerCase() && a.principal === b.principal
  }

  /**
   * Belegen. Gelingt sofort oder liefert, was im Weg ist. Mit `queue` stellt sich der Anfragende an (bzw. behält
   * seinen Platz); bekommen kann er die Ressource dann erst, wenn niemand vor ihm in der Schlange steht.
   */
  claim(input: ClaimInput, opts: { queue?: boolean; waitS?: number } = {}): ClaimResult {
    const resource = normResource(input.resource)
    const mode: Mode = input.mode === 'lock' ? 'lock' : 'use'
    const holder = String(input.holder ?? '').trim().slice(0, 120)
    const purpose = String(input.purpose ?? '').trim().slice(0, 500)
    if (!holder) throw new StoreError('validation_error', 'Angabe „holder“ fehlt (wer belegt, z. B. Agent und Sitzung).')
    if (!purpose) throw new StoreError('validation_error', 'Angabe „purpose“ fehlt (wofür die Ressource gebraucht wird).')
    const ttl = Math.round(Number(input.ttlMin ?? DEFAULT_TTL_MIN))
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > MAX_TTL_MIN) throw new StoreError('validation_error', `Dauer muss zwischen 1 und ${MAX_TTL_MIN} Minuten liegen.`)
    const me = { holder, principal: input.principal }
    this.sweep()
    const t = now()
    const all = this.db.all<Claim>('SELECT * FROM plugin_resources_claims')
    const touching = all.filter((c) => overlaps(c.resource, resource))
    const mine = touching.find((c) => ResourceStore.sameHolder(c, me) && c.resource.toLowerCase() === resource.toLowerCase())
    const others = touching.filter((c) => !ResourceStore.sameHolder(c, me))
    const blockers = others.filter((c) => c.mode === 'lock' || mode === 'lock')
    // Wer schon wartet, kommt zuerst dran: Vordrängeln nur, wenn keiner der Wartenden mit dieser Anfrage kollidiert
    const queue = this.db.all<Waiter>('SELECT * FROM plugin_resources_waiters ORDER BY created, id').filter((w) => overlaps(w.resource, resource))
    const myWait = queue.find((w) => ResourceStore.sameHolder(w, me))
    const ahead = (myWait ? queue.slice(0, queue.indexOf(myWait)) : queue).filter((w) => !ResourceStore.sameHolder(w, me) && (w.mode === 'lock' || mode === 'lock'))

    if (!blockers.length && !ahead.length) {
      const expires = iso(new Date(t.getTime() + ttl * 60_000))
      if (myWait) this.db.run('DELETE FROM plugin_resources_waiters WHERE id = ?', myWait.id)
      if (mine) {
        this.db.run('UPDATE plugin_resources_claims SET mode = ?, purpose = ?, renewed = ?, expires = ? WHERE id = ?', mode, purpose, iso(t), expires, mine.id)
        this.log({ resource, action: 'renew', mode, holder, principal: input.principal, purpose, note: mine.mode !== mode ? `${mine.mode} → ${mode}` : null })
        return { ok: true, claim: { ...mine, mode, purpose, renewed: iso(t), expires }, renewed: true, others }
      }
      const claim: Claim = { id: randomUUID(), resource, mode, holder, principal: input.principal, purpose, created: iso(t), renewed: iso(t), expires }
      this.db.run(
        'INSERT INTO plugin_resources_claims (id, resource, mode, holder, principal, purpose, created, renewed, expires) VALUES (?,?,?,?,?,?,?,?,?)',
        claim.id,
        claim.resource,
        claim.mode,
        claim.holder,
        claim.principal,
        claim.purpose,
        claim.created,
        claim.renewed,
        claim.expires,
      )
      this.log({ resource, action: 'claim', mode, holder, principal: input.principal, purpose, note: null })
      return { ok: true, claim, renewed: false, others }
    }

    let waiterId: string | null = null
    let position: number | null = null
    if (opts.queue) {
      const expires = iso(new Date(t.getTime() + (Math.min(opts.waitS ?? 0, MAX_WAIT_S) + WAIT_GRACE_S) * 1000))
      if (myWait) {
        this.db.run('UPDATE plugin_resources_waiters SET mode = ?, purpose = ?, expires = ? WHERE id = ?', mode, purpose, expires, myWait.id)
        waiterId = myWait.id
      } else {
        waiterId = randomUUID()
        this.db.run(
          'INSERT INTO plugin_resources_waiters (id, resource, mode, holder, principal, purpose, created, expires) VALUES (?,?,?,?,?,?,?,?)',
          waiterId,
          resource,
          mode,
          holder,
          input.principal,
          purpose,
          iso(t),
          expires,
        )
        this.log({ resource, action: 'wait', mode, holder, principal: input.principal, purpose, note: null })
      }
      position = (myWait ? queue.indexOf(myWait) : queue.length) + 1
    } else {
      this.log({ resource, action: 'denied', mode, holder, principal: input.principal, purpose, note: blockers.map((b) => b.holder).join(', ') || null })
    }
    return { ok: false, blockers: blockers.length ? blockers : touching.filter((c) => !ResourceStore.sameHolder(c, me)), queue_position: position, waiter_id: waiterId }
  }

  /** Belegen und dabei bis zu `waitS` Sekunden warten, bis die Ressource frei wird */
  async claimWaiting(input: ClaimInput, waitS: number, signal?: AbortSignal): Promise<ClaimResult> {
    const wait = Math.max(0, Math.min(MAX_WAIT_S, Math.round(waitS)))
    const until = Date.now() + wait * 1000
    let r = this.claim(input, { queue: wait > 0, waitS: wait })
    while (!r.ok && Date.now() < until && !signal?.aborted) {
      const left = until - Date.now()
      // Nächster Ablauf einer Belegung im Weg: dann wieder nachsehen, sonst bei jeder Freigabe
      const nextExpiry = Math.min(...r.blockers.map((b) => new Date(b.expires).getTime() - Date.now()), left)
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          this.changes.off('freed', done)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, Math.max(50, Math.min(left, nextExpiry + 20)))
        this.changes.on('freed', done)
        signal?.addEventListener('abort', done)
      })
      r = this.claim(input, { queue: true, waitS: Math.max(1, Math.round((until - Date.now()) / 1000)) })
    }
    return r
  }

  renew(id: string, who: { principal: string; admin: boolean }, ttlMin = DEFAULT_TTL_MIN, purpose?: string): Claim {
    const c = this.get(id)
    if (!c) throw new StoreError('not_found', 'Diese Belegung gibt es nicht (mehr) – vermutlich abgelaufen. Neu belegen.')
    if (c.principal !== who.principal && !who.admin) throw new StoreError('forbidden', 'Diese Belegung gehört einem anderen Zugang.')
    const ttl = Math.round(Number(ttlMin))
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > MAX_TTL_MIN) throw new StoreError('validation_error', `Dauer muss zwischen 1 und ${MAX_TTL_MIN} Minuten liegen.`)
    const t = now()
    const expires = iso(new Date(t.getTime() + ttl * 60_000))
    const p = purpose?.trim() ? purpose.trim().slice(0, 500) : c.purpose
    this.db.run('UPDATE plugin_resources_claims SET renewed = ?, expires = ?, purpose = ? WHERE id = ?', iso(t), expires, p, id)
    this.log({ resource: c.resource, action: 'renew', mode: c.mode, holder: c.holder, principal: c.principal, purpose: p, note: null })
    return { ...c, renewed: iso(t), expires, purpose: p }
  }

  /**
   * Freigeben. Eigene Belegungen jederzeit; fremde nur mit `force` (Mensch in der Oberfläche oder Admin) – das steht
   * dann im Verlauf.
   */
  release(id: string, who: { principal: string; by: string; force?: boolean; canForce: boolean }, note?: string): Claim {
    const c = this.get(id)
    if (!c) throw new StoreError('not_found', 'Diese Belegung gibt es nicht (mehr) – vermutlich schon abgelaufen oder freigegeben.')
    const own = c.principal === who.principal
    if (!own && !who.force) throw new StoreError('forbidden', 'Diese Belegung gehört einem anderen Zugang. Zum Aufheben „force“ setzen (wird im Verlauf vermerkt).')
    if (!own && !who.canForce) throw new StoreError('forbidden', 'Fremde Belegungen dürfen nur Admins und angemeldete Benutzer in der Oberfläche aufheben.')
    this.db.run('DELETE FROM plugin_resources_claims WHERE id = ?', id)
    this.log({
      resource: c.resource,
      action: own ? 'release' : 'force_release',
      mode: c.mode,
      holder: c.holder,
      principal: c.principal,
      purpose: c.purpose,
      note: [own ? null : `aufgehoben von ${who.by}`, note?.trim().slice(0, 500) || null].filter(Boolean).join(' – ') || null,
    })
    this.changes.emit('freed')
    return c
  }

  /** Warteplatz aufgeben */
  leaveQueue(id: string, who: { principal: string; admin: boolean }): boolean {
    const w = this.db.get<Waiter>('SELECT * FROM plugin_resources_waiters WHERE id = ?', id)
    if (!w) return false
    if (w.principal !== who.principal && !who.admin) throw new StoreError('forbidden', 'Dieser Warteplatz gehört einem anderen Zugang.')
    this.db.run('DELETE FROM plugin_resources_waiters WHERE id = ?', id)
    this.changes.emit('freed')
    return true
  }
}
