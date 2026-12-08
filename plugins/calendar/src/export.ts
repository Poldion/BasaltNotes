/**
 * Termine als Kalenderdatei (.ics) exportieren – zum Importieren in jede Kalender-App.
 * Einzelner Termin oder alle Termine eines Zeitraums; wiederkehrende Termine als Serie (RRULE), nicht als Einzeltermine.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { NoteRecord as Note, ServerPluginContext, VaultApi as Vault } from '@basaltnotes/plugin-sdk'
import { calendarItems, checkDate } from './calendar.js'
import { eventOf, eventTypes } from './dav.js'
import { H } from './h.js'
import { calendar, eventLines, type IcalEvent } from './ical.js'

const tags = ['Kalender (Plugin)']

/** Notiztext als schlichter Text für die Beschreibung (ohne DM-Bereiche für Spieler, ohne Markdown-Zeichen) */
export function descriptionOf(body: string, players: boolean, title = ''): string | null {
  let text = players ? H.stripDmBlocks(body) : body
  text = dropEmptyHeadings(H.stripBlockMarkers(text))
    // Die Titelzeile steht schon im Termin
    .replace(new RegExp(`^\\s*#\\s+${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(\\n|$)`), '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!text) return null
  return text.length > 2000 ? `${text.slice(0, 1999).replace(/\s\S*$/, '')}…` : text
}

/** Überschriften ohne Inhalt entfernen (leere Abschnitte aus Vorlagen) */
function dropEmptyHeadings(text: string): string {
  const lines = text.split('\n')
  const level = (l: string) => /^(#{1,6})\s/.exec(l)?.[1].length ?? 0
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const lv = level(lines[i])
    if (lv) {
      let j = i + 1
      while (j < lines.length && !lines[j].trim()) j++
      if (j >= lines.length || (level(lines[j]) && level(lines[j]) <= lv)) continue
    }
    out.push(lines[i])
  }
  return out.join('\n')
}

function eventOfNote(v: Vault, note: Note, players: boolean): IcalEvent | null {
  const e = eventOf(v, { id: note.id, title: note.title, type: note.type, frontmatter: JSON.stringify(note.frontmatter), updated: note.updated })
  return e ? { ...e, description: descriptionOf(note.body, players, note.title) } : null
}

/** Dateiname ohne Zeichen, die Betriebssysteme nicht mögen */
function fileName(title: string): string {
  return `${title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Termin'}.ics`
}

function sendIcs(reply: FastifyReply, ics: string, name: string) {
  return reply
    .type('text/calendar; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    .send(ics)
}

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function registerExport(app: FastifyInstance, ctx: ServerPluginContext) {
  app.get(
    '/vaults/:vault/calendar/export/:id',
    { schema: { tags, summary: 'Einen Termin als Kalenderdatei (.ics) herunterladen' } },
    async (req, reply) => {
      const v = H.vaultFor(req, 'read')
      const note = H.noteFor(req, v, (req.params as any).id)
      if (!eventTypes(v).includes(note.type)) throw H.error('validation_error', 'Diese Notiz ist kein Termin.')
      const e = eventOfNote(v, note, H.visibilityOf(req) === 'players')
      if (!e) throw H.error('validation_error', 'Diese Notiz hat kein Datum.')
      return sendIcs(reply, calendar([eventLines(e)]), fileName(note.title))
    },
  )

  app.get(
    '/calendar/export',
    {
      schema: {
        tags,
        summary: 'Termine eines Zeitraums als eine Kalenderdatei (.ics) (?from=JJJJ-MM-TT&to=JJJJ-MM-TT, vaults=a,b; Standard: ab heute ein Jahr). Wiederkehrende Termine als Serie, Aufgaben nicht',
      },
    },
    async (req: FastifyRequest, reply) => {
      const q = req.query as any
      const today = new Date()
      const from = q.from ? checkDate(q.from, 'from') : iso(today)
      const to = q.to ? checkDate(q.to, 'to') : iso(new Date(today.getTime() + 365 * 86400000))
      const want = q.vaults ? String(q.vaults).split(',') : null
      const players = H.visibilityOf(req) === 'players'
      const events: string[][] = []
      for (const v of ctx.vaults.list()) {
        if (want && !want.includes(v.id)) continue
        try {
          H.requireScope(req, 'read', v.id)
        } catch {
          continue
        }
        const types = new Set(eventTypes(v))
        const ids = new Set<string>()
        for (const it of calendarItems(ctx.db, v, from, to, H.accessOf(req, v.id))) if (types.has(it.type) && it.type !== 'task') ids.add(it.note_id)
        for (const id of ids) {
          const note = v.readNote(id)
          if (!note) continue
          const e = eventOfNote(v, note, players)
          if (e) events.push(eventLines(e))
        }
      }
      return sendIcs(reply, calendar(events), `BasaltNotes ${from} – ${to}.ics`)
    },
  )

  ctx.allowArea('GET', '/vaults/:vault/calendar/export/:id', 'read')
  ctx.allowArea('GET', '/calendar/export', 'read')
}
