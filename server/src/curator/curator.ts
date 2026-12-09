import { createTwoFilesPatch } from 'diff'
import { ulid } from 'ulid'
import { Db, json, nowIso } from '../db.js'
import { EventBus } from '../events.js'
import { ApiError, CancelledError, isCancelled, notFound } from '../lib/errors.js'
import { isNamePrefix, nameSimilarity } from '../lib/similarity.js'
import { norm, slugify } from '../lib/util.js'
import { composeNote, headings, listBlocks, mergeFrontmatterText, parseNote, removeBlock, setBlock, stringifyFrontmatter, stripBlockMarkers, type BlockInput } from '../notes/markdown.js'
import { Search } from '../notes/search.js'
import { stripLink, type Note, type Vault } from '../notes/vault.js'
import type { VaultManager } from '../notes/vaults.js'
import type { LlmClient } from './llm.js'
import { eventsFromText, normalizeDateValue, parseDate } from './dates.js'
import { findDuplicates } from './duplicates.js'
import { profileOf } from '../notes/profiles.js'
import { linkNoteBody } from './linker.js'
import { alreadyStated } from '../chat/reorder.js'
import { RELATION_KINDS, type BlockSpec, type ExEntity, type ExRelation, type Extraction, type Operation, type Resolution } from './types.js'

/** Typen, die keine „Dinge der Welt“ sind und nicht extrahiert werden. */
const NON_ENTITY_TYPES = new Set(['fact', 'note', 'meeting', 'quest'])
/** Eigenschaften, deren Änderung eher ein Widerspruch als ein Zustandswechsel ist. */
const IDENTITY_PROPS = new Set(['race', 'class', 'player', 'region', 'parent', 'origin', 'rarity', 'organization'])

export interface CurateInput {
  vault: string
  /** Quelle, z. B. whispernotes:job:ab12cd34 */
  sourceKey: string
  /** Notiz, aus der der Inhalt stammt (Session-Notiz) */
  sourceNoteId?: string | null
  /** Bezeichnung der Quelle, falls es keine Notiz gibt */
  sourceLabel?: string
  text: string
  /** Teil der Eingabe, den die Spielenden kennen (ohne DM-Lore). Standard: text */
  playersText?: string
  campaign?: string | null
  mode: 'auto' | 'review'
  /** Alles Erkannte als DM-Wissen behandeln (z. B. hochgeladene Abenteuer-Skripte) */
  forceDm?: boolean
  /** Als Steckbrief einlesen: Das Dokument beschreibt eine Sache, daraus wird ihre Notiz vollständig aufgebaut */
  sheet?: boolean
  dryRun?: boolean
  inboxId?: string | null
}

/** Fortschritt eines laufenden Kurator-Laufs (für „Kurator arbeitet …“ in der Oberfläche) */
export interface RunProgress {
  run_id: string
  vault: string
  inbox_id: string | null
  source_key: string
  title: string
  dry_run: boolean
  phase: 'Erkennen' | 'Steckbrief' | 'Abgleichen' | 'Anwenden'
  /** Der Lauf baut einen Steckbrief (zusätzliche Phase) */
  sheet?: boolean
  step: number
  steps: number
  /** Vom LLM im aktuellen Abschnitt erzeugte Tokens */
  tokens: number
  started: string
}

export interface RunResult {
  run_id: string
  status: string
  created: number
  updated: number
  proposals: number
  operations: Operation[]
  commit: string | null
  /** Notiz, in die ein Steckbrief geschrieben wurde, und der Name der beschriebenen Sache */
  sheet_note_id?: string | null
  sheet_title?: string | null
}

/**
 * Doppelte Teile zwischen Abschnitten eines Steckbriefs entfernen. Das Modell packt gern alles in einen Abschnitt
 * (z. B. Angriffe und Fertigkeiten zusätzlich unter „Kampfwerte“). Steht ein Teil (Absatz, Liste, Tabelle) fast
 * vollständig auch in einem anderen Abschnitt, bleibt er nur dort, wo er von der Überschrift her hingehört.
 */
export function dedupeSections(sections: Record<string, string>): Record<string, string> {
  // Wörter (gekürzt) und Zahlen – Zahlen zählen mit, sonst gälten Attributwerte und Rettungswürfe als dasselbe
  const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}]{3,}|[+\-−]?\d+[\p{L}\d+]*/gu) ?? []).map((w) => (/\d/.test(w) ? w : w.slice(0, 6))))
  const chunks = Object.entries(sections).flatMap(([sec, md], order) =>
    md
      .split(/\n\s*\n/)
      .map((c) => c.trim())
      .filter(Boolean)
      // Eine Zwischenüberschrift („**Angriffe:**“) gehört zum folgenden Teil
      .reduce<string[]>((acc, c) => {
        const prev = acc[acc.length - 1]
        if (prev !== undefined && !prev.includes('\n') && prev.length <= 60 && /(:\**|\*\*|^#{1,6} .*)$/.test(prev)) acc[acc.length - 1] = `${prev}\n\n${c}`
        else acc.push(c)
        return acc
      }, [])
      .map((c, idx) => ({ sec, order, idx, text: c, words: words(c), label: words(c.split('\n')[0]), drop: false })),
  )
  const cover = (a: Set<string>, b: Set<string>) => {
    if (a.size < 3) return 0
    let n = 0
    for (const w of a) if (b.has(w)) n++
    return n / a.size
  }
  // Passt die Überschrift zum Teil? (Wörter der Überschrift in der ersten Zeile beider Teile)
  const fit = (sec: string, label: Set<string>) => [...words(sec)].filter((w) => label.has(w)).length
  for (const a of chunks) {
    if (a.drop) continue
    for (const b of chunks) {
      // Nur gegen etwa gleich viel Inhalt – eine kurze Zusammenfassung (Überblick) ersetzt nie den ausführlichen Text
      if (b === a || b.drop || b.sec === a.sec || b.words.size < a.words.size * 0.7 || cover(a.words, b.words) < 0.75) continue
      const label = new Set([...a.label, ...b.label])
      const fa = fit(a.sec, label)
      const fb = fit(b.sec, label)
      // Passt die Überschrift nicht eindeutig: Was einen Abschnitt eröffnet, gehört dorthin; ein nachgeschobener Teil
      // ist die Wiederholung. Sonst bleibt der frühere Abschnitt.
      const bWins = fb > fa || (fb === fa && ((a.idx > 0 && b.idx === 0) || ((a.idx > 0) === (b.idx > 0) && b.order < a.order)))
      if (bWins) {
        a.drop = true
        break
      }
    }
  }
  const out: Record<string, string> = {}
  for (const c of chunks) if (!c.drop) out[c.sec] = out[c.sec] ? `${out[c.sec]}\n\n${c.text}` : c.text
  return out
}

/**
 * Bereiche, die ein erneut eingelesener Steckbrief ersetzt: alte Steckbriefe, vom Kurator einsortierte Angaben
 * (Schlüssel mit „@Abschnitt“) und der ausgelesene Rohtext eines hochgeladenen Dokuments.
 */
export function isSheetLeftover(key: string): boolean {
  return key.startsWith('steckbrief') || /@/.test(key) || /^upload:[^:]+:recap$/.test(key)
}

/** Leere Listen-Platzhalter aus Vorlagen entfernen */
export function withoutPlaceholders(body: string): string {
  return body.replace(/^[ \t]*([-*+]|\d+[.)])[ \t]*$\n?/gm, '').replace(/\n{3,}/g, '\n\n')
}

/** Gehört der Bereich dieser Quelle? (auch die Abschnitts-Bereiche „quelle@abschnitt“ und „quelle:dm@abschnitt“) */
export function isCuratorKey(sourceKey: string, key: string): boolean {
  return curatorKeys(sourceKey).includes(key) || key.startsWith(`${sourceKey}@`) || key.startsWith(`${sourceKey}:dm@`)
}

export function curatorKeys(sourceKey: string): string[] {
  return [
    sourceKey,
    `${sourceKey}:dm`,
    `${sourceKey}:links`,
    `${sourceKey}:links:dm`,
    `${sourceKey}:rel`,
    `${sourceKey}:rel:dm`,
    `${sourceKey}:rooms`,
    `${sourceKey}:rooms:dm`,
    `${sourceKey}:facts`,
    `${sourceKey}:facts:dm`,
    `${sourceKey}:progress`,
  ]
}

function uniq<T>(arr: T[], key: (x: T) => string = (x) => String(x)): T[] {
  const seen = new Set<string>()
  return arr.filter((x) => {
    const k = key(x)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Nur echte Schreibvarianten als Alias behalten: keine Beschreibungen („Karawanenführerin Cydia“),
 * keine gebeugten Formen („Alchemisten“), keine Spielernamen.
 */
export function cleanVariants(name: string, variants: string[], exclude: Set<string> = new Set()): string[] {
  const n = norm(name)
  const words = (s: string) => norm(s).split(/[\s-]+/).filter(Boolean)
  return uniq(
    variants.filter((v) => {
      const x = norm(v)
      if (!x || x === n || x.length < 2 || exclude.has(x)) return false
      if (x.startsWith(n) && x.length - n.length <= 3) return false // Deklination
      if (n.startsWith(x) && n.length - x.length <= 3 && x.length >= 4) return false
      const w = words(v)
      // Name + Beschreibung („Karawanenführerin Cydia“) – aber der volle Name („Fyrn Linstök“ zu „Fyrn“) bleibt
      if (w.length > 1 && w.some((p) => words(name).includes(p)) && !isNamePrefix(name, v)) return false
      if (w.length > words(name).length + 1 && !isNamePrefix(name, v)) return false
      // Keine Schreibvariante, sondern eine Beschreibung („Kerzenzieher“ für „Fyrn Linstök“)
      if (nameSimilarity(v, name) < 0.45) return false
      return true
    }),
    norm,
  )
}

/**
 * Beschreibungen, die das LLM als Schreibweise angegeben hat („Kerzenzieher“, „Koboldwache im Schuppen“):
 * kurz, nicht namensähnlich – taugen als Rolle.
 */
export function roleFromVariants(name: string, variants: string[]): string | null {
  for (const v of variants) {
    const t = v.trim()
    if (!t || norm(t) === norm(name)) continue
    if (t.split(/\s+/).length > 4 || t.length > 40) continue
    if (nameSimilarity(t, name) >= 0.45) continue
    if (norm(t).includes(norm(name)) || norm(name).includes(norm(t))) continue
    return t
  }
  return null
}

const ROOM_RE = /\b(raum|räume|kammer|halle|saal|zimmer|keller|gang|korridor|gruft|krypta|nische|room|hall|chamber|crypt)\b/i

/** Überschrift eines Raums (ohne Zeichen, die Wiki-Links stören) */
export function roomHeading(name: string): string {
  return name.replace(/[[\]#|^]/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Schlüssel, unter denen ein Raum gefunden wird: voller Name und Kurzform „Raum C“ */
function roomKeys(name: string): string[] {
  const keys = [norm(name), norm(roomHeading(name))]
  const m = /\b(?:raum|room)\s+([a-z0-9]{1,3})\b/i.exec(name) ?? /[-–]\s*([a-z0-9]{1,3})\s*$/i.exec(name)
  if (m) keys.push(`raum ${m[1].toLowerCase()}`)
  return uniq(keys, (k) => k)
}

/**
 * Sicherheitsnetz: Hat das LLM einen Raum doch als eigenen Ort geliefert und zugleich gesagt, in welchem Ort er liegt,
 * wird er als Raum dieses Ortes einsortiert.
 */
export function foldRooms(ex: Extraction): void {
  const locs = new Map(ex.entities.filter((e) => e.type === 'location').map((e) => [norm(e.name), e]))
  const fold = new Map<ExEntity, ExEntity>()
  for (const r of ex.relations ?? []) {
    if (r.kind !== 'parent' && r.kind !== 'location') continue
    const room = locs.get(norm(r.from))
    const parent = locs.get(norm(r.to))
    if (!room || !parent || room === parent || !ROOM_RE.test(room.name)) continue
    fold.set(room, parent)
  }
  if (!fold.size) return
  for (const [room, parent] of fold) {
    let target = parent
    while (fold.has(target)) target = fold.get(target)!
    target.rooms = uniq(
      [...(target.rooms ?? []), { name: room.name, description: [room.summary, ...room.facts, ...room.dm_facts].filter(Boolean).join(' ') }],
      (x) => norm(x.name),
    )
  }
  ex.entities = ex.entities.filter((e) => !fold.has(e))
  ex.relations = (ex.relations ?? []).filter((r) => {
    const room = [...fold.keys()].find((x) => norm(x.name) === norm(r.from))
    return !(room && norm(fold.get(room)!.name) === norm(r.to))
  })
}

/**
 * Was beim Zusammenführen von `other` in `keep` übernommen wird:
 * fehlende Eigenschaften, Aliasse (inkl. Titel von `other`), verwaltete Bereiche (als Bereiche, unter ihrer Überschrift)
 * und eigener Text ohne Titelzeile und leere Vorlagen-Überschriften.
 */
export function mergePlan(keep: Note, other: Note): { frontmatter: Record<string, any>; blocks: BlockInput[] } {
  const skip = new Set(['id', 'type', 'title', 'created', 'updated', 'aliases'])
  const frontmatter: Record<string, any> = {}
  for (const [k, val] of Object.entries(other.frontmatter)) {
    const cur = keep.frontmatter[k]
    if (!skip.has(k) && (cur === undefined || cur === null || cur === '') && val !== null && val !== '') frontmatter[k] = val
  }
  const aliases = uniq([...keep.aliases, other.title, ...other.aliases], norm).filter((a) => norm(a) !== norm(keep.title))
  if (aliases.length && JSON.stringify(aliases) !== JSON.stringify(keep.aliases)) frontmatter.aliases = aliases
  const keepKeys = new Set(listBlocks(keep.body).map((b) => b.key))
  const hs = headings(other.body)
  const blocks: BlockInput[] = []
  const otherBlocks = listBlocks(other.body)
  for (const b of otherBlocks) {
    if (keepKeys.has(b.key)) continue
    const h = [...hs].reverse().find((x) => x.index < b.start)
    blocks.push({ key: b.key, heading: h?.text ?? null, content: b.content, source: b.attrs.source ?? null, visibility: b.attrs.visibility ?? null, updated: b.attrs.updated })
  }
  let own = other.body
  for (const b of [...otherBlocks].reverse()) own = own.slice(0, b.start) + own.slice(b.end)
  own = dropEmptyHeadings(own.replace(/^\s*#\s+.*(\n|$)/, '')).trim()
  if (own) blocks.push({ key: `merge:${other.id}`, heading: `Zusammengeführt aus ${other.title}`, content: own, source: null, visibility: null })
  return { frontmatter, blocks }
}

/** Überschriften ohne Inhalt entfernen (z. B. leere Abschnitte aus Vorlagen) */
export function dropEmptyHeadings(text: string): string {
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
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}

/** Eigenschaften vom Typ „Link“ als Wiki-Link speichern ("Koboldbau" → "[[Koboldbau]]") */
function asLinkProp(v: Vault, type: string, field: string, value: string): any {
  const def = (v.typeDef(type).properties ?? []).find((p) => p.name === field)
  // Zahlenfelder als Zahl („Stufe 3“ → 3)
  if (def?.type === 'number') {
    const m = /-?\d+(?:[.,]\d+)?/.exec(String(value))
    return m ? Number(m[0].replace(',', '.')) : value
  }
  if (def?.type !== 'link' || !value || /^\[\[.*\]\]$/.test(value.trim())) return value
  return `[[${value.trim()}]]`
}

/** Zeile unter die Überschrift eines Raums einfügen (Ende des Raum-Abschnitts) */
function addUnderRoom(content: string, anchor: string, line: string): string {
  const parts = content.split(/\n(?=### )/)
  return parts
    .map((p) => (p.startsWith(`### ${anchor}\n`) ? `${p.replace(/\s+$/, '')}\n- ${line}` : p))
    .join('\n')
}

function bullet(lines: string[]): string {
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.startsWith('- ') ? l : `- ${l}`))
    .join('\n')
}

export class Curator {
  private search: Search
  /** Laufende Läufe mit Fortschritt */
  readonly progress = new Map<string, RunProgress>()

  constructor(
    private db: Db,
    private vaults: VaultManager,
    private llm: LlmClient,
    private events: EventBus,
  ) {
    this.search = new Search(db)
    // Läufe, die bei einem Neustart unterbrochen wurden, stehen sonst ewig auf „läuft“
    db.run("UPDATE runs SET status = 'interrupted', error = 'Durch Neustart unterbrochen.', finished = ? WHERE status = 'running'", nowIso())
  }

  // ============================================================ 1. Erkennen

  entityTypes(v: Vault): string[] {
    const extra = profileOf(v)?.nonEntityTypes ?? []
    return Object.keys(v.config.types).filter((t) => !NON_ENTITY_TYPES.has(t) && !extra.includes(t))
  }

  extractionSchema(v: Vault): object {
    const types = this.entityTypes(v)
    const propNames = uniq(types.flatMap((t) => (v.typeDef(t).properties ?? []).map((p) => p.name))).filter((p) => p !== 'campaign')
    const props: Record<string, any> = {}
    for (const p of propNames) props[p] = { type: 'string' }
    return {
      type: 'object',
      properties: {
        entities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              type: { type: 'string', enum: types.length ? types : ['person'] },
              mentioned_as: { type: 'array', items: { type: 'string' } },
              summary: { type: 'string' },
              // Jeder Fakt mit dem Abschnitt der Notiz, in den er gehört (Überschrift aus der Vorlage des Typs)
              facts: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, section: { type: 'string' } }, required: ['text'] } },
              properties: { type: 'object', properties: props },
              visibility: { type: 'string', enum: ['dm', 'players'] },
              confidence: { type: 'number' },
              rooms: {
                type: 'array',
                items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' } }, required: ['name', 'description'] },
              },
            },
            required: ['name', 'type', 'mentioned_as', 'summary', 'facts', 'visibility', 'confidence'],
          },
        },
        events: {
          type: 'array',
          items: { type: 'object', properties: { text: { type: 'string' }, entities: { type: 'array', items: { type: 'string' } } }, required: ['text', 'entities'] },
        },
        quests: {
          type: 'array',
          items: {
            type: 'object',
            properties: { title: { type: 'string' }, status: { type: 'string', enum: ['offen', 'erledigt', 'gescheitert'] }, giver: { type: ['string', 'null'] }, summary: { type: 'string' } },
            required: ['title', 'status'],
          },
        },
        facts: {
          type: 'array',
          items: { type: 'object', properties: { text: { type: 'string' }, visibility: { type: 'string', enum: ['dm', 'players'] } }, required: ['text', 'visibility'] },
        },
        relations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string' },
              to: { type: 'string' },
              kind: { type: 'string', enum: [...RELATION_KINDS] },
              label: { type: 'string' },
              inverse: { type: 'string' },
              visibility: { type: 'string', enum: ['dm', 'players'] },
            },
            required: ['from', 'to', 'kind', 'label', 'inverse'],
          },
        },
        sheet_of: { type: 'string' },
      },
      required: ['entities', 'events', 'quests', 'facts', 'relations'],
    }
  }

  knownNamesText(v: Vault, campaign: string | null | undefined, maxChars: number): string {
    const names = this.search.names(v.id, { campaign: campaign ?? undefined, types: this.entityTypes(v).concat('quest') })
    const lines: string[] = []
    let len = 0
    for (const n of names.items) {
      const s = `${n.name}${n.aliases.length ? ` [${n.aliases.join(', ')}]` : ''} (${n.type})`
      if (len + s.length + 2 > maxChars) break
      lines.push(s)
      len += s.length + 2
    }
    return lines.join(', ') || '(noch keine)'
  }

  systemPrompt(v: Vault, campaign: string | null | undefined, knownNames: string, hint = ''): string {
    const types = this.entityTypes(v)
      .map((t) => `${t} (${v.typeDef(t).label ?? t})`)
      .join(', ')
    const custom = profileOf(v)?.systemPrompt
    if (custom) {
      // Hinweise zu Feldern und Abschnitten vor die (lange) Namensliste, damit das Modell sie nicht übersieht
      const text = custom({ group: campaign, types, hasType: (t) => !!v.config.types[t], knownNames, hint })
      const extra = [this.propertyHint(v), this.sectionHint(v)].filter(Boolean).join('\n')
      const at = text.lastIndexOf('\nBekannte Namen:')
      return (at >= 0 ? `${text.slice(0, at)}\n${extra}${text.slice(at)}` : `${text}\n${extra}`).trim()
    }
    return [
      'Du sortierst Notizen und Besprechungsprotokolle in eine persönliche Wissensdatenbank ein. Gib NUR JSON nach dem Schema zurück.',
      `- Erkenne Entitäten der Typen: ${types}.`,
      '- Verwende für bekannte Entitäten exakt den Namen aus „Bekannte Namen“ und trage abweichende Schreibweisen in "mentioned_as" ein.',
      '- "facts": kurze Aussagen, was der Text über die Entität sagt (Aufgaben, Entscheidungen, Termine mit Datum).',
      '- "quests": offene Aufgaben/Vorhaben mit Status offen/erledigt. Erfinde nichts. "visibility" immer "players".',
      '- "relations": Beziehungen zwischen erkannten Personen, Projekten und Aufgaben (kind: member = arbeitet an/gehört zu, giver = Auftraggeber, other). "label" aus Sicht von "from", "inverse" aus Sicht von "to".',
      ...(v.config.types.event
        ? [`- Jeder konkrete Termin ist eine eigene Entität vom Typ event mit "properties.start" im Format JJJJ-MM-TT, mit Uhrzeit JJJJ-MM-TTTHH:mm. Heute ist der ${nowIso().slice(0, 10)}. Ohne erkennbares Datum keinen Termin anlegen.`]
        : []),
      this.propertyHint(v),
      this.sectionHint(v),
      ...(hint ? [hint] : []),
      `Bekannte Namen: ${knownNames}`,
    ]
      .filter(Boolean)
      .join('\n')
  }

  /**
   * Eigenschaften gegen Raten absichern: Zahlenfelder nur mit Zahl, Auswahlfelder nur mit einer der Optionen, den Status
   * nur, wenn er im Text vorkommt (sonst setzt das Modell z. B. „Status: lebendig“, ohne dass es dasteht).
   */
  cleanProperties(v: Vault, e: ExEntity, text: string) {
    const lower = text.toLowerCase()
    for (const p of v.typeDef(e.type).properties ?? []) {
      const val = e.properties[p.name]
      if (val === undefined) continue
      if (p.type === 'number') {
        const m = /-?\d+(?:[.,]\d+)?/.exec(String(val))
        if (m) e.properties[p.name] = m[0].replace(',', '.')
        else delete e.properties[p.name]
      } else if (p.type === 'select') {
        const hit = (p.options ?? []).find((o) => o.toLowerCase() === String(val).trim().toLowerCase())
        // Zustände („lebendig“, „erledigt“) müssen dastehen; Einschätzungen wie die Haltung darf das Modell folgern
        if (!hit || (p.name === 'status' && !new RegExp(`(^|[^\\p{L}])${hit.toLowerCase().slice(0, Math.max(Math.min(5, hit.length), hit.length - 2)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(lower))) delete e.properties[p.name]
        else e.properties[p.name] = hit
      }
    }
  }

  /**
   * Die Sache, um die es im ganzen Dokument geht – nur, wenn sie das Dokument klar beherrscht (oder der Steckbrief
   * ausdrücklich gewünscht ist) und ihr Typ eine Vorlage mit Abschnitten hat.
   */
  sheetEntity(ex: Extraction, forced: boolean): ExEntity | null {
    const all = ex.entities
    if (!all.length) return null
    const factsOf = (e: ExEntity) => e.facts.length + e.dm_facts.length
    const named = ex.sheet_of ? all.find((e) => norm(e.name) === norm(ex.sheet_of!) || e.mentioned_as.some((m) => norm(m) === norm(ex.sheet_of!))) : null
    const candidate = named ?? (forced ? [...all].sort((a, b) => factsOf(b) - factsOf(a))[0] : null)
    const total = all.reduce((n, e) => n + factsOf(e), 0)
    if (!candidate) {
      // Das Modell nennt sheet_of nicht immer. Ein Dokument, das fast nur eine Sache beschreibt und deren Angaben über
      // viele Abschnitte der Vorlage verteilt, ist trotzdem ein Steckbrief.
      const top = [...all].sort((a, b) => factsOf(b) - factsOf(a))[0]
      const spread = new Set(Object.values(top.sections ?? {}).filter(Boolean)).size
      return factsOf(top) >= 6 && factsOf(top) >= total * 0.7 && spread >= 4 ? top : null
    }
    if (forced) return candidate
    return factsOf(candidate) >= 4 && factsOf(candidate) >= total * 0.4 ? candidate : null
  }

  /** Steckbrief vom LLM: Eigenschaften und Inhalt je Abschnitt der Vorlage, aus dem ganzen Dokument */
  async buildSheet(
    v: Vault,
    e: ExEntity,
    text: string,
    signal?: AbortSignal,
    onToken?: (n: number) => void,
  ): Promise<{ properties: Record<string, string>; sections: Record<string, string> }> {
    const sections = this.typeSections(v, e.type)
    const rest = 'Weiteres'
    // Der Status (lebendig, tot …) steht auf einem Bogen fast nie ausdrücklich – das Modell würde raten
    const props = (v.typeDef(e.type).properties ?? []).filter((p) => !['campaign', 'visibility', 'status'].includes(p.name) && !['players', 'link', 'date', 'datetime', 'boolean'].includes(p.type))
    // In Portionen zu wenigen Abschnitten: Eine Antwort mit allem wäre so lang, dass sie abbricht (z. B. mitten in der
    // Hintergrundgeschichte). Die erste Portion liefert zusätzlich die Felder.
    const batches: string[][] = []
    const all = [...sections, rest]
    for (let i = 0; i < all.length; i += 4) batches.push(all.slice(i, i + 4))
    const intro = (batch: string[], withProps: boolean) =>
      [
        `Du erstellst aus einem Dokument den Steckbrief von „${e.name}“ (${v.typeDef(e.type).label ?? e.type}) für eine Wissensdatenbank. Gib NUR JSON zurück.`,
        '- Das Dokument kann ein ausgelesenes Formular sein (z. B. Charakterbogen): Die Beschriftung steht dann oft direkt über oder unter dem Wert, Tabellenzeilen haben „ | “ zwischen den Zellen. Eine Zeile ohne eigenen Namen (z. B. „+5 Rettungswurf“ unter „CHARISMA“) gehört zu der Überschrift darüber. Stehen Felder nebeneinander, gehören Wert und Beschriftung in dieselbe Spalte: „Wache | Paladin“ über „Hintergrund | Klasse“ heißt Hintergrund Wache, Klasse Paladin.',
        withProps
          ? '- "properties": jedes Feld einzeln prüfen und ausfüllen, wenn das Dokument es angibt (z. B. Klasse „Paladin“ und Stufe „1“ aus „Klasse & Stufe: Paladin 1“, Volk „Mensch“ aus „Volk: Mensch“); steht es nicht im Dokument, "" eintragen.'
          : '',
        `- "sections": NUR diese Abschnitte: ${batch.join(', ')}. Je Abschnitt der Inhalt aus dem Dokument als Markdown (ohne die Überschrift selbst). Zahlenwerte als Markdown-Tabelle (z. B. Attribute mit Wert und Modifikator), Aufzählbares als Liste, Erzählendes (Geschichte, Persönlichkeit) vollständig im Wortlaut des Dokuments.`,
        `- Die übrigen Abschnitte (${all.filter((s) => !batch.includes(s)).join(', ') || '–'}) entstehen getrennt: deren Inhalt hier nicht wiederholen.`,
        batch.some((s) => /überblick|beschreibung|overview|description/i.test(s))
          ? '- Überblick/Beschreibung: zwei, drei Sätze, wer oder was das ist – keine Werte, die in anderen Abschnitten stehen.'
          : '',
        batch.includes(rest) ? `- "${rest}": nur, was in keinen der Abschnitte ${sections.join(', ')} passt.` : '',
        '- Vollständig, aber nichts erfinden: Ist ein Wert nicht eindeutig einer Beschriftung zuzuordnen, weglassen statt raten. Abschnitte ohne Angaben weglassen.',
        '- Sprache wie im Dokument.',
        withProps ? `Felder: ${props.map((p) => `${p.name} = ${p.label}${p.options?.length ? ` (${p.options.join('/')})` : ''}`).join(', ') || '(keine)'}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    const budget = Math.min(await this.llm.inputBudget(intro(batches[0], true).length, 6000), 14_000)
    // Deutsche Anführungszeichen („Zyra“) schließt das Modell gern mit einem geraden " – das beendet in JSON den Text
    // mitten im Satz. Für das Modell daher »…«, danach zurück.
    const quoted = text.replace(/„/g, '»').replace(/(\S)[“”]/g, '$1«').replace(/[“”]/g, '»')
    const unquote = (s: string) => s.replace(/»/g, '„').replace(/«/g, '“')
    const doc = quoted.length > budget ? quoted.slice(0, budget) : quoted
    let tokens = 0
    const raw: { properties?: Record<string, unknown>; sections: Record<string, unknown> } = { sections: {} }
    // Abschnitte, die das Modell ausgelassen hat, einmal gezielt nachfragen (es lässt in langen Antworten gern welche weg)
    const missing = () => sections.filter((s) => typeof raw.sections[s] !== 'string' || !String(raw.sections[s]).trim())
    let retried = false
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]
      if (i === batches.length - 1 && !retried) {
        retried = true
        const gaps = missing().filter((s) => !batch.includes(s))
        for (let j = 0; j < gaps.length; j += 4) batches.push(gaps.slice(j, j + 4))
      }
      const withProps = i === 0 && props.length > 0
      const schema = {
        type: 'object',
        properties: {
          // Alle Felder Pflicht: So muss das Modell jedes einzeln prüfen, statt Felder zu übergehen ("" = nicht angegeben)
          ...(withProps ? { properties: { type: 'object', properties: Object.fromEntries(props.map((p) => [p.name, { type: 'string' }])), required: props.map((p) => p.name) } } : {}),
          sections: { type: 'object', properties: Object.fromEntries(batch.map((s) => [s, { type: 'string' }])) },
        },
        required: withProps ? ['properties', 'sections'] : ['sections'],
      }
      const before = tokens
      const out = await this.llm.chatJson<{ properties?: Record<string, unknown>; sections?: Record<string, unknown> }>({
        system: intro(batch, withProps),
        user: `DOKUMENT:\n${doc}`,
        schema,
        temperature: 0.1,
        reserveTokens: 6000,
        signal,
        onToken: (n) => {
          tokens = before + n
          onToken?.(tokens)
        },
      })
      if (withProps) raw.properties = out?.properties ?? {}
      for (const [h, md] of Object.entries(out?.sections ?? {})) if (batch.includes(h)) raw.sections[h] = md
    }
    // Eigenschaften nur, wenn der Wert im Dokument vorkommt (sonst hat das Modell geraten); Auswahl nur aus den Optionen
    const lower = text.toLowerCase()
    const flat = lower.replace(/\s*\|\s*/g, ' ').replace(/\s+/g, ' ')
    const properties: Record<string, string> = {}
    for (const p of props) {
      const val0 = raw.properties?.[p.name]
      const val = typeof val0 === 'number' ? String(val0) : typeof val0 === 'string' ? val0.trim() : ''
      if (!val || val.length > 120 || !lower.includes(val.toLowerCase().slice(0, Math.min(5, val.length)))) continue
      // Freitext muss wörtlich im Dokument stehen – sonst hat das Modell Felder vermischt („Wache (Paladin)“)
      if (p.type !== 'select' && p.type !== 'number' && !flat.includes(val.toLowerCase().replace(/\s+/g, ' '))) continue
      if (p.type === 'select') {
        const hit = (p.options ?? []).find((o) => o.toLowerCase() === val.toLowerCase())
        if (hit) properties[p.name] = hit
      } else properties[p.name] = val
    }
    const cleaned: Record<string, string> = {}
    for (const [h, md] of Object.entries(raw.sections)) {
      const content =
        typeof md === 'string'
          ? unquote(md)
              .replace(/^\s*#{1,6}\s+.*\n?/, '')
              // Aufzählungszeichen aus PDFs als Markdown-Liste
              .replace(/^(\s*)[•▪●◦]\s*/gm, '$1- ')
              .trim()
          : ''
      if (content) cleaned[h] = content
    }
    const result: Record<string, string> = {}
    // Übriges in den Sammelabschnitt des Typs – außer der sammelt Session-Ereignisse („Aus den Sessions“)
    const fallback = v.typeDef(e.type).section ?? v.config.curator.section ?? rest
    for (const [h, content] of Object.entries(dedupeSections(cleaned))) result[h === rest && !/session/i.test(fallback) ? fallback : h] = content
    return { properties, sections: result }
  }

  /** Überschriften der Vorlage eines Typs – die Abschnitte, in die der Kurator einsortiert (ohne den Sammelabschnitt) */
  typeSections(v: Vault, type: string): string[] {
    const def = v.typeDef(type)
    if (!def.template) return []
    const body = v.templateBody(def.template, { title: '', date: '', campaign: '', type })
    const fallback = (def.section ?? v.config.curator.section ?? '').toLowerCase()
    return uniq(
      [...body.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].trim()).filter((h) => h && h.toLowerCase() !== fallback && !/^fortschritt$/i.test(h)),
      norm,
    )
  }

  /** Abschnitt einer Vorlage zu dem, was das Modell geliefert hat („werte“, „Motive“ → „Motive (DM)“) */
  matchSection(v: Vault, type: string, name: string | null | undefined): string | null {
    const want = norm(String(name ?? '').replace(/\((dm|sl)\)/gi, ''))
    if (!want) return null
    const list = this.typeSections(v, type)
    const plain = (h: string) => norm(h.replace(/\((dm|sl)\)/gi, ''))
    return list.find((h) => plain(h) === want) ?? list.find((h) => plain(h).startsWith(want) || want.startsWith(plain(h))) ?? null
  }

  /** Abschnitte je Typ für den Auftrag an das Modell */
  sectionHint(v: Vault): string {
    const lines = this.entityTypes(v)
      .map((t) => {
        const s = this.typeSections(v, t)
        return s.length ? `${t}: ${s.join(', ')}` : ''
      })
      .filter(Boolean)
    if (!lines.length) return ''
    return [
      '- Höchstens 12 knappe Fakten je Entität; Zusammengehöriges (z. B. alle Attributwerte) in EINEM Fakt.',
      '- Jeder Fakt kommt als {"text", "section"}: "section" ist die passende Überschrift der Notiz dieses Typs (Liste unten) für DAUERHAFTE Angaben, z. B. Werte zu „Kampfwerte“, Herkunft zu „Hintergrundgeschichte“. Was in diesem Text nur passiert (Ereignisse, Handlungen, Erlebnisse), bekommt "section" leer – es landet im Verlauf. Passt keine Überschrift, ebenfalls leer.',
      '- "sheet_of": Beschreibt der ganze Text im Kern eine einzige Sache (Charakterbogen, Steckbrief, Rezept, Datenblatt, Lebenslauf), deren Namen; sonst leer.',
      'Abschnitte je Typ:',
      ...lines.map((l) => `  ${l}`),
    ].join('\n')
  }

  /**
   * Welche Eigenschaften es je Typ gibt (Name, Bezeichnung, erlaubte Werte) – sonst füllt das Modell z. B. Volk und
   * Klasse eines Charakters nicht aus, weil es die Feldnamen (race, class) nicht kennt.
   */
  propertyHint(v: Vault): string {
    const SKIP = new Set(['campaign', 'visibility'])
    const lines = this.entityTypes(v)
      .map((t) => {
        const props = (v.typeDef(t).properties ?? []).filter((p) => !SKIP.has(p.name) && p.type !== 'players')
        if (!props.length) return ''
        return `${t}: ${props.map((p) => `${p.name} = ${p.label}${p.options?.length ? ` (${p.options.join('/')})` : ''}`).join(', ')}`
      })
      .filter(Boolean)
    if (!lines.length) return ''
    return ['Felder je Typ ("properties" – ausfüllen, wenn der Text es eindeutig sagt, z. B. Volk und Klasse aus „Paladin Stufe 1 (Mensch)“, sonst weglassen; bei Auswahlfeldern nur die genannten Werte):', ...lines.map((l) => `  ${l}`)].join('\n')
  }

  /** Text in Abschnitte ≤ budget zerlegen (an Überschriften/Absätzen). */
  chunk(text: string, budget: number): string[] {
    if (text.length <= budget) return [text]
    const parts = text.split(/\n(?=#{1,6}\s)|\n{2,}/)
    const chunks: string[] = []
    let cur = ''
    for (const p of parts) {
      if (p.length > budget) {
        if (cur) chunks.push(cur)
        cur = ''
        for (let i = 0; i < p.length; i += budget) chunks.push(p.slice(i, i + budget))
        continue
      }
      if (cur.length + p.length + 2 > budget) {
        chunks.push(cur)
        cur = p
      } else cur = cur ? `${cur}\n\n${p}` : p
    }
    if (cur) chunks.push(cur)
    return chunks
  }

  normalizeExtraction(raw: any, allowedTypes: string[]): Extraction {
    const str = (x: any) => (typeof x === 'string' ? x.trim() : x === null || x === undefined ? '' : String(x).trim())
    const arr = (x: any) => (Array.isArray(x) ? x : [])
    const entities: ExEntity[] = arr(raw?.entities)
      .map((e: any) => ({
        name: str(e?.name),
        type: str(e?.type).toLowerCase(),
        mentioned_as: arr(e?.mentioned_as).map(str).filter(Boolean),
        summary: str(e?.summary),
        facts: arr(e?.facts)
          .map((f: any) => (typeof f === 'string' ? f.trim() : str(f?.text)))
          .filter(Boolean),
        sections: Object.fromEntries(
          arr(e?.facts)
            .filter((f: any) => f && typeof f === 'object' && str(f.text) && str(f.section))
            .map((f: any) => [norm(str(f.text)), str(f.section)]),
        ),
        properties: Object.fromEntries(
          Object.entries(e?.properties && typeof e.properties === 'object' ? e.properties : {})
            .map(([k, v]) => [k, str(v)])
            .filter(([, v]) => v && !['null', 'unbekannt', 'unknown', 'none'].includes(String(v).toLowerCase())),
        ),
        visibility: (e?.visibility === 'dm' ? 'dm' : 'players') as ExEntity['visibility'],
        confidence: Math.max(0, Math.min(1, Number(e?.confidence ?? 0.7) || 0.7)),
        rooms: arr(e?.rooms)
          .map((r: any) => ({ name: str(r?.name), description: str(r?.description) }))
          .filter((r: { name: string }) => r.name),
      }))
      .map((e): ExEntity => (e.visibility === 'dm' ? { ...e, dm_facts: e.facts, facts: [] } : { ...e, dm_facts: [] }))
      .filter((e: ExEntity) => e.name && e.name.length <= 80 && allowedTypes.includes(e.type))
    return {
      entities,
      events: arr(raw?.events)
        .map((e: any) => ({ text: str(e?.text), entities: arr(e?.entities).map(str).filter(Boolean) }))
        .filter((e: any) => e.text),
      quests: arr(raw?.quests)
        .map((q: any) => ({ title: str(q?.title), status: ['offen', 'erledigt', 'gescheitert'].includes(str(q?.status)) ? str(q?.status) : 'offen', giver: str(q?.giver) || null, summary: str(q?.summary) }))
        .filter((q: any) => q.title),
      facts: arr(raw?.facts)
        .map((f: any) => (typeof f === 'string' ? { text: f.trim(), visibility: 'players' } : { text: str(f?.text), visibility: f?.visibility === 'dm' ? 'dm' : 'players' }))
        .filter((f: any) => f.text) as Extraction['facts'],
      sheet_of: str(raw?.sheet_of) || null,
      relations: arr(raw?.relations)
        .map(
          (r: any): ExRelation => ({
            from: str(r?.from),
            to: str(r?.to),
            kind: (RELATION_KINDS as readonly string[]).includes(str(r?.kind)) ? (str(r?.kind) as ExRelation['kind']) : 'other',
            label: str(r?.label) || 'Verknüpft mit',
            inverse: str(r?.inverse) || 'Verknüpft mit',
            visibility: r?.visibility === 'dm' ? 'dm' : 'players',
          }),
        )
        .filter((r: ExRelation) => r.from && r.to && norm(r.from) !== norm(r.to)),
    }
  }

  mergeExtractions(list: Extraction[], entityRank: string[] = ['person', 'location', 'item']): Extraction {
    const ents = new Map<string, ExEntity>()
    // Bei widersprüchlichen Typen für denselben Namen gewinnt der „lebendigere“ Typ
    const rank = (t: string) => {
      const i = entityRank.indexOf(t)
      return i < 0 ? 99 : i
    }
    for (const ex of list) {
      for (const e of ex.entities) {
        const k = norm(e.name)
        const cur = ents.get(k)
        if (cur && cur.type !== e.type && rank(e.type) < rank(cur.type)) cur.type = e.type
        if (!cur) {
          ents.set(k, { ...e, mentioned_as: [...e.mentioned_as], facts: [...e.facts], dm_facts: [...e.dm_facts], properties: { ...e.properties }, sections: { ...(e.sections ?? {}) } })
          continue
        }
        cur.mentioned_as = uniq([...cur.mentioned_as, ...e.mentioned_as], norm)
        cur.facts = uniq([...cur.facts, ...e.facts], norm)
        cur.dm_facts = uniq([...cur.dm_facts, ...e.dm_facts], norm)
        // Kurzbeschreibung bevorzugt aus dem Spieler-sichtbaren Teil
        cur.summary = cur.visibility === 'dm' && e.visibility === 'players' ? e.summary || cur.summary : cur.summary || e.summary
        cur.properties = { ...cur.properties, ...e.properties }
        cur.sections = { ...(e.sections ?? {}), ...(cur.sections ?? {}) }
        cur.confidence = Math.max(cur.confidence, e.confidence)
        cur.rooms = uniq([...(cur.rooms ?? []), ...(e.rooms ?? [])], (r) => norm(r.name))
        if (e.visibility === 'players') cur.visibility = 'players'
      }
    }
    // „Fyrn“ und „Fyrn Linstök“ im selben Text → eine Entität mit dem vollen Namen
    const all = [...ents.values()]
    for (const short of all) {
      const long = all.find((l) => l !== short && l.type === short.type && ents.has(norm(l.name)) && isNamePrefix(short.name, l.name))
      if (!long || !ents.has(norm(short.name))) continue
      long.mentioned_as = uniq([...long.mentioned_as, short.name, ...short.mentioned_as], norm)
      long.facts = uniq([...long.facts, ...short.facts], norm)
      long.dm_facts = uniq([...long.dm_facts, ...short.dm_facts], norm)
      long.summary = long.summary || short.summary
      long.properties = { ...short.properties, ...long.properties }
      long.sections = { ...(short.sections ?? {}), ...(long.sections ?? {}) }
      long.rooms = uniq([...(long.rooms ?? []), ...(short.rooms ?? [])], (r) => norm(r.name))
      if (short.visibility === 'players') long.visibility = 'players'
      ents.delete(norm(short.name))
      // Beziehungen auf den vollen Namen umbiegen
      for (const ex of list) for (const r of ex.relations ?? []) {
        if (norm(r.from) === norm(short.name)) r.from = long.name
        if (norm(r.to) === norm(short.name)) r.to = long.name
      }
    }
    return {
      entities: [...ents.values()],
      events: list.flatMap((x) => x.events),
      quests: uniq(
        list.flatMap((x) => x.quests),
        (q) => norm(q.title),
      ),
      facts: uniq(
        list.flatMap((x) => x.facts),
        (f) => norm(f.text),
      ),
      relations: uniq(
        list.flatMap((x) => x.relations ?? []),
        (r) => `${norm(r.from)}|${r.kind}|${norm(r.to)}`,
      ),
      sheet_of: list.find((x) => x.sheet_of)?.sheet_of ?? null,
    }
  }

  async extract(
    v: Vault,
    text: string,
    campaign: string | null | undefined,
    hint = '',
    signal?: AbortSignal,
    onChunk?: (i: number, n: number) => void,
    onToken?: (n: number) => void,
  ): Promise<{ extraction: Extraction; chunks: number; model: string | null; context: number; warnings: string[] }> {
    const info = await this.llm.info()
    // Namensliste höchstens ein Viertel des Kontexts
    const namesBudget = Math.max(400, Math.floor((info.context * 3) / 4))
    const known = this.knownNamesText(v, campaign, namesBudget)
    const system = this.systemPrompt(v, campaign, known, hint)
    // Kleine Abschnitte (~4 Seiten): kürzere Antworten, die sicher vollständig sind – auch bei langsamen Modellen
    const budget = Math.min(await this.llm.inputBudget(system.length, 4096), 12_000)
    const chunks = this.chunk(text, budget)
    const schema = this.extractionSchema(v)
    const results: Extraction[] = []
    const warnings: string[] = []
    const allowed = this.entityTypes(v)
    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) throw new CancelledError()
      onChunk?.(i + 1, chunks.length)
      try {
        const raw = await this.llm.chatJson({ system, user: chunks[i], schema, temperature: 0.1, reserveTokens: 4096, signal, onToken, onWarning: (w) => warnings.push(`Abschnitt ${i + 1}/${chunks.length}: ${w}`) })
        results.push(this.normalizeExtraction(raw, allowed))
      } catch (e) {
        if (isCancelled(e)) throw e
        // LLM nicht erreichbar oder der einzige Abschnitt scheitert → Lauf abbrechen.
        // Zeitüberschreitung/abgeschnittene Antwort in einem von mehreren Abschnitten → überspringen.
        const unreachable = e instanceof ApiError && e.code === 'llm_unavailable' && e.details?.reason === 'unreachable'
        if (chunks.length === 1 || unreachable) throw e
        warnings.push(`Abschnitt ${i + 1}/${chunks.length} übersprungen: ${(e as Error).message}`)
      }
    }
    if (!results.length)
      throw Object.assign(new ApiError('llm_unavailable', `Kein Abschnitt konnte ausgewertet werden. ${warnings[0] ?? ''}`, { reason: 'timeout' }), { noRetry: true })
    return { extraction: this.withCalendarDates(v, this.mergeExtractions(results, profileOf(v)?.entityRank), text), chunks: chunks.length, model: info.model, context: info.context, warnings }
  }

  /**
   * Der Kalender braucht ein Datum im festen Format. Das LLM liefert es nicht verlässlich:
   * Datumsfelder vereinheitlichen, fehlenden Beginn aus dem Text der Entität holen und
   * Termine aus einem Abschnitt „## Termine“ der Quelle ergänzen, die das LLM ausgelassen hat.
   */
  private withCalendarDates(v: Vault, ex: Extraction, text: string): Extraction {
    for (const e of ex.entities) {
      for (const p of v.typeDef(e.type).properties ?? []) {
        if ((p.type !== 'date' && p.type !== 'datetime') || !e.properties[p.name]) continue
        e.properties[p.name] = normalizeDateValue(e.properties[p.name], p.type)
      }
      if (e.type === 'event' && !e.properties.start) {
        const p = [e.name, e.summary, ...e.facts].map((s) => parseDate(s)).find(Boolean)
        if (p) e.properties.start = p.time ? `${p.date}T${p.time}` : p.date
      }
    }
    const start = (v.config.types.event ? v.typeDef('event').properties ?? [] : []).some((p) => p.name === 'start')
    if (!start || !this.entityTypes(v).includes('event')) return ex
    for (const t of eventsFromText(text)) {
      const day = t.start.slice(0, 10)
      if (ex.entities.some((e) => e.type === 'event' && String(e.properties.start ?? '').startsWith(day))) continue
      ex.entities.push({ name: t.title, type: 'event', mentioned_as: [], summary: t.line, facts: [], dm_facts: [], properties: { start: t.start }, visibility: 'players', confidence: 0.9, rooms: [] })
    }
    return ex
  }

  // ============================================================ 2. Abgleichen

  async resolveEntity(v: Vault, e: ExEntity, campaign: string | null | undefined, signal?: AbortSignal): Promise<Resolution> {
    const variants = uniq([e.name, ...e.mentioned_as], norm)
    // Termine an verschiedenen Tagen sind verschiedene Termine, auch bei gleichem oder ähnlichem Namen
    const day = e.type === 'event' ? String(e.properties.start ?? '').slice(0, 10) : ''
    const otherDay = (n: Note | null | undefined) => {
      if (!day || !n || n.type !== 'event') return false
      const cur = stripLink(n.frontmatter.start)
      return !!cur && String(cur).slice(0, 10) !== day
    }
    // 1. exakter Treffer (Titel/Alias, gleiche Kampagne, gleicher Typ – notfalls typunabhängig)
    for (const opt of [{ type: e.type }, {}] as { type?: string }[]) {
      for (const n of variants) {
        const id = v.resolveName(n, { ...opt, campaign: campaign ?? null })
        if (id) {
          const note = v.readNote(id)
          if (!note || otherDay(note)) continue
          if (!opt.type && NON_ENTITY_TYPES.has(note.type)) continue
          if (campaign && note.campaign && norm(note.campaign) !== norm(campaign)) continue
          const res: Resolution = { name: e.name, type: note.type, match: id, title: note.title, confidence: 1, method: 'exact', candidates: [{ id, title: note.title, score: 1 }] }
          // Gibt es eine zweite Notiz derselben Entität? → Zusammenführen vorschlagen
          const dup = this.candidates(v, variants, e.type, campaign).find((c) => c.id !== id && c.score >= 0.93)
          if (dup) res.duplicate_of = dup
          return res
        }
      }
    }
    // 2. Kandidaten über Ähnlichkeit + Volltext
    const cands = this.candidates(v, variants, e.type, campaign).filter((c) => !otherDay(v.readNote(c.id))).slice(0, 3)
    if (!cands.length || cands[0].score < 0.6) return { name: e.name, type: e.type, match: 'new', confidence: e.confidence, method: 'new', candidates: cands }
    const [top, second] = cands
    if (top.score >= 0.92 && (!second || second.score < top.score - 0.1)) {
      return { name: e.name, type: e.type, match: top.id, title: top.title, confidence: Math.min(e.confidence, top.score), method: 'similar', candidates: cands }
    }
    // 3. LLM entscheidet
    const list = cands
      .map((c, i) => {
        const n = v.readNote(c.id)
        return `${i + 1}. ${c.id} ${c.title} (${n?.type}) – ${v.summaryOf(c.id, 220)}${n?.aliases.length ? `; Aliasse: ${n.aliases.join(', ')}` : ''}`
      })
      .join('\n')
    const system =
      'Entscheide, ob die neue Erwähnung dieselbe Entität ist wie einer der Kandidaten. Achte auf Verhörer/Schreibvarianten aus Transkripten. ' +
      'Antworte NUR mit JSON {"match": "<id>|new", "confidence": 0..1, "reason": "…"}.'
    const user = `Neue Erwähnung: "${variants.join(' / ')}" (${e.type}) – ${[e.summary, ...e.facts].filter(Boolean).join('; ').slice(0, 600)}\nKandidaten:\n${list}`
    const schema = {
      type: 'object',
      properties: { match: { type: 'string', enum: [...cands.map((c) => c.id), 'new'] }, confidence: { type: 'number' }, reason: { type: 'string' } },
      required: ['match', 'confidence', 'reason'],
    }
    const r = await this.llm.chatJson<{ match: string; confidence: number; reason: string }>({ system, user, schema, temperature: 0.1, reserveTokens: 256, signal })
    const chosen = cands.find((c) => c.id === r.match)
    const conf = Math.max(0, Math.min(1, Number(r.confidence) || 0.5))
    if (!chosen) return { name: e.name, type: e.type, match: 'new', confidence: Math.min(e.confidence, conf), method: 'llm', candidates: cands, reason: r.reason }
    return { name: e.name, type: e.type, match: chosen.id, title: chosen.title, confidence: Math.min(e.confidence, conf), method: 'llm', candidates: cands, reason: r.reason }
  }

  private candidates(v: Vault, variants: string[], type: string, campaign: string | null | undefined) {
    const best = new Map<string, { id: string; title: string; score: number }>()
    for (const n of variants) {
      for (const c of this.search.resolve(v, n, { type, campaign: campaign ?? undefined, limit: 5 })) {
        const cur = best.get(c.id)
        if (!cur || c.score > cur.score) best.set(c.id, { id: c.id, title: c.title, score: c.score })
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score)
  }

  // ============================================================ 3. Planen

  plan(
    v: Vault,
    ex: Extraction,
    resolutions: Resolution[],
    ctx: { sourceKey: string; sourceLink: string | null; sourceNoteId?: string | null; campaign: string | null; mode: 'auto' | 'review'; exclude?: Set<string>; playersText?: string; forceDm?: boolean; sheetForced?: boolean },
  ): Operation[] {
    const cfg = v.config.curator
    const ops: Operation[] = []
    const section = cfg.section
    const titlesByType = new Map<string, string[]>()
    const dmTitlesByType = new Map<string, string[]>()
    const linkTitle = (type: string, title: string, dm = false) => {
      const map = dm || ctx.forceDm ? dmTitlesByType : titlesByType
      map.set(type, uniq([...(map.get(type) ?? []), title], norm))
    }

    /** Räume eines Ortes als Abschnitt „Räume“ mit einer Unterüberschrift je Raum */
    const roomsBlock = (e: ExEntity): BlockSpec[] => {
      if (!e.rooms?.length) return []
      const dm = !!ctx.forceDm || (e.visibility === 'dm' && !e.facts.length)
      const content = e.rooms.map((r) => `### ${roomHeading(r.name)}\n${r.description || '–'}`).join('\n\n')
      return [{ key: dm ? `${ctx.sourceKey}:rooms:dm` : `${ctx.sourceKey}:rooms`, heading: 'Räume', content, source: ctx.sourceLink, visibility: dm ? 'dm' : null }]
    }

    ex.entities.forEach((e, i) => {
      const r = resolutions[i]
      const playersNorm = ctx.playersText ? norm(ctx.playersText) : null
      const namedForPlayers = !!playersNorm && [e.name, ...e.mentioned_as].some((n) => n.length > 2 && playersNorm.includes(norm(n)))
      const playersVisible = e.visibility === 'players' || e.facts.length > 0 || namedForPlayers
      const fallback = (type: string) => v.typeDef(type).section ?? section
      // Kurzbeschreibung gehört in den Überblick, sofern der Typ so einen Abschnitt hat
      const overview = (type: string) => this.typeSections(v, type).find((h) => /überblick|beschreibung|zusammenfassung|steckbrief|overview|description|summary/i.test(h)) ?? null
      /**
       * Bereiche dieser Quelle je Abschnitt der Notiz: Fakten nach dem Abschnitt, den das Modell genannt hat
       * (sonst Sammelabschnitt), beim Steckbrief zuerst dessen Inhalt. Was die Notiz schon sagt, entfällt.
       */
      const sectionBlocks = (type: string, lines: string[], sheet: Record<string, string> | null, dm: boolean, existing: string[] | null): BlockSpec[] => {
        const groups = new Map<string, string[]>()
        const add = (sec: string, part: string) => {
          if (!groups.has(sec)) groups.set(sec, [])
          groups.get(sec)!.push(part)
        }
        const sheetLines: string[] = []
        // Steckbrief: ein fester Bereich je Abschnitt und Notiz – ein neu eingelesener Bogen ersetzt den alten
        const sheetBlocks: BlockSpec[] = []
        for (const [h, md] of Object.entries(sheet ?? {})) {
          const text = String(md ?? '').trim()
          if (!text) continue
          const sec = this.matchSection(v, type, h) ?? (h === 'Weiteres' ? h : fallback(type))
          sheetBlocks.push({ key: `${dm ? 'steckbrief:dm' : 'steckbrief'}@${slugify(sec)}`, heading: sec, content: text, source: ctx.sourceLink, visibility: dm ? 'dm' : null })
          sheetLines.push(...text.split('\n').map((l) => l.replace(/^\s*([-*+]|\d+[.)]|\|)\s*/, '').trim()).filter((l) => l.length > 3))
        }
        // Ein Stichpunkt kann mehrere Zeilen des Steckbriefs zusammenfassen (z. B. alle Attribute) – auch gegen das Ganze prüfen
        if (sheetLines.length) {
          // Die Felder des Steckbriefs zählen mit („Klasse Paladin, Volk Mensch“ steht dann schon da)
          const labels = new Map((v.typeDef(type).properties ?? []).map((p) => [p.name, p.label]))
          const props = Object.entries(e.properties).map(([k, val]) => `${labels.get(k) ?? k} ${val}`)
          sheetLines.push([...Object.values(sheet ?? {}), ...props, e.name].join('\n'))
        }
        const bullets = new Map<string, string[]>()
        for (const l of lines) {
          if (existing && alreadyStated(l, existing)) continue
          // Fakten und Steckbrief stammen aus demselben Dokument: Umformulierungen großzügiger als Doppelung werten
          if (sheetLines.length && alreadyStated(l, sheetLines, 0.6)) continue
          const sec = this.matchSection(v, type, e.sections?.[norm(l)]) ?? (l === e.summary ? overview(type) : null) ?? fallback(type)
          // Mit Steckbrief stehen dauerhafte Angaben schon dort (und vollständiger) – nur Ereignisse bleiben als Stichpunkt
          if (sheetLines.length && sec !== fallback(type)) continue
          if (!bullets.has(sec)) bullets.set(sec, [])
          bullets.get(sec)!.push(l)
        }
        for (const [sec, ls] of bullets) add(sec, bullet(ls))
        const base = dm ? `${ctx.sourceKey}:dm` : ctx.sourceKey
        return [
          ...sheetBlocks,
          ...[...groups].map(([sec, parts]) => ({
            key: sec === fallback(type) ? base : `${base}@${slugify(sec)}`,
            heading: sec,
            content: parts.join('\n\n'),
            source: ctx.sourceLink,
            visibility: (dm ? 'dm' : null) as BlockSpec['visibility'],
          })),
        ]
      }
      /** Zeilen der Notiz ohne die Bereiche dieser Quelle (die werden ohnehin neu geschrieben) */
      const existingLines = (note: Note): string[] => {
        let b = note.body
        const replaced = (key: string) =>
          isCuratorKey(ctx.sourceKey, key) || (!!e.sheet && (key.startsWith('steckbrief') || (!!ctx.sheetForced && isSheetLeftover(key))))
        for (const blk of [...listBlocks(b)].reverse()) if (replaced(blk.key)) b = b.slice(0, blk.start) + b.slice(blk.end)
        return stripBlockMarkers(b)
          .split('\n')
          .map((l) => l.replace(/^\s*([-*+]|\d+[.)])\s+/, '').trim())
          .filter((l) => l.length > 3 && !/^#/.test(l))
      }
      const reason = r.method !== 'exact' ? `Zugeordnet über ${r.method === 'llm' ? 'LLM' : 'Ähnlichkeit'}${r.reason ? `: ${r.reason}` : ''}` : undefined
      const key = ctx.sourceKey
      if (r.match === 'new') {
        const props: Record<string, any> = {}
        const allowed = new Set((v.typeDef(e.type).properties ?? []).map((p) => p.name))
        for (const [k, val] of Object.entries(e.properties)) if (allowed.has(k) && k !== 'campaign') props[k] = asLinkProp(v, e.type, k, val)
        const aliases = cleanVariants(e.name, e.mentioned_as, ctx.exclude)
        const fm: Record<string, any> = {}
        if (ctx.campaign && profileOf(v)?.scoped) fm.campaign = ctx.campaign
        // Beschreibung, die das LLM als Schreibweise geliefert hat, als Rolle übernehmen
        if (allowed.has('role') && !props.role) {
          const role = roleFromVariants(e.name, e.mentioned_as)
          if (role) props.role = role
        }
        Object.assign(fm, props)
        if (aliases.length) fm.aliases = aliases
        fm.visibility = playersVisible ? 'players' : 'dm'
        const heading = fallback(e.type)
        const blocks = [
          ...sectionBlocks(e.type, [...(playersVisible && e.summary ? [e.summary] : []), ...e.facts], playersVisible ? (e.sheet ?? null) : null, false, null),
          ...sectionBlocks(e.type, [...(!playersVisible && e.summary ? [e.summary] : []), ...e.dm_facts], playersVisible ? null : (e.sheet ?? null), true, null),
        ]
        const block = blocks[0] ?? { key, heading, content: bullet([`Erwähnt in ${ctx.sourceLink ?? 'einer Quelle'}`]), source: ctx.sourceLink, visibility: null }
        ops.push({
          op: 'create_entity',
          type: e.type,
          title: e.name,
          campaign: ctx.campaign,
          frontmatter: fm,
          block,
          extra_blocks: [...blocks.slice(1), ...roomsBlock(e)],
          confidence: r.confidence,
          reason: e.summary || undefined,
        })
        linkTitle(e.type, e.name, !playersVisible)
        return
      }
      const note = v.readNote(r.match)
      if (!note) return
      linkTitle(note.type, note.title, !playersVisible)
      for (const rb of roomsBlock(e))
        ops.push({ op: 'append_block', note_id: note.id, note_title: note.title, block: rb, confidence: r.confidence })
      // Ein nur vermuteter Steckbrief ersetzt nie einen vorhandenen – das darf nur ein ausdrücklich eingelesener Bogen
      if (e.sheet && !ctx.sheetForced && /<!--\s*basalt:block key="steckbrief/.test(note.body)) delete e.sheet
      const existing = existingLines(note)
      const blocks = [
        ...sectionBlocks(note.type, e.facts, playersVisible ? (e.sheet ?? null) : null, false, existing),
        ...sectionBlocks(note.type, e.dm_facts, playersVisible ? null : (e.sheet ?? null), true, existing),
      ]
      if (blocks.length) {
        ops.push({ op: 'append_block', note_id: note.id, note_title: note.title, block: blocks[0], extra_blocks: blocks.slice(1), confidence: r.confidence, reason })
      } else if (ctx.sourceLink) {
        ops.push({
          op: 'add_mention',
          note_id: note.id,
          note_title: note.title,
          block: { key, heading: fallback(note.type), content: `- Erwähnt in ${ctx.sourceLink}`, source: ctx.sourceLink, visibility: null },
          confidence: r.confidence,
        })
      }
      if (cfg.learn_aliases) {
        const known = new Set([note.title, ...note.aliases].map(norm))
        for (const a of [...cleanVariants(note.title, [e.name, ...e.mentioned_as], ctx.exclude)]) {
          if (known.has(norm(a))) continue
          known.add(norm(a))
          ops.push({ op: 'add_alias', note_id: note.id, note_title: note.title, alias: a, confidence: r.confidence, reason: `Schreibvariante „${a}“ für ${note.title}` })
        }
      }
      const allowed = new Set((v.typeDef(note.type).properties ?? []).map((p) => p.name))
      for (const [k, val] of Object.entries(e.properties)) {
        if (!allowed.has(k) || k === 'campaign') continue
        const cur = note.frontmatter[k]
        const curStr = stripLink(cur)
        if (curStr && norm(curStr) === norm(val)) continue
        // Ein ausdrücklich eingelesener Bogen ist maßgeblich (z. B. neue Stufe): Felder direkt setzen, ohne Vorschlag
        const fromSheet = !!ctx.sheetForced && !!e.sheet
        const kind = curStr && IDENTITY_PROPS.has(k) && !fromSheet ? 'contradiction' : 'update_property'
        ops.push({
          op: kind,
          ...(fromSheet ? { sheet: true } : {}),
          note_id: note.id,
          note_title: note.title,
          field: k,
          from: cur ?? null,
          to: asLinkProp(v, note.type, k, val),
          confidence: Math.min(r.confidence, e.confidence),
          reason: curStr ? `${ctx.sourceLink ?? 'Quelle'}: „${k}“ ist jetzt „${val}“ (bisher „${curStr}“)` : `${ctx.sourceLink ?? 'Quelle'} nennt ${k}: „${val}“`,
        })
      }
      if (r.duplicate_of) {
        ops.push({
          op: 'merge_entities',
          note_id: note.id,
          note_title: note.title,
          other_id: r.duplicate_of.id,
          other_title: r.duplicate_of.title,
          confidence: r.duplicate_of.score,
          reason: `„${r.duplicate_of.title}“ ist vermutlich dieselbe Entität wie „${note.title}“ (Ähnlichkeit ${Math.round(r.duplicate_of.score * 100)} %)`,
        })
      }
    })

    // Quests
    if (v.config.types.quest) {
      for (const q of ex.quests) {
        const id = v.resolveName(q.title, { type: 'quest', campaign: ctx.campaign })
        const similar = id ? null : this.candidates(v, [q.title], 'quest', ctx.campaign).find((c) => c.score >= 0.9)
        const qid = id ?? similar?.id ?? null
        const progress = bullet([q.summary || ''].filter(Boolean))
        if (!qid) {
          const fm: Record<string, any> = {}
          if (ctx.campaign) fm.campaign = ctx.campaign
          fm.status = q.status
          if (q.giver) fm.giver = `[[${q.giver}]]`
          fm.visibility = ctx.forceDm ? 'dm' : 'players'
          ops.push({
            op: 'create_entity',
            type: 'quest',
            title: q.title,
            campaign: ctx.campaign,
            frontmatter: fm,
            block: { key: `${ctx.sourceKey}:progress`, heading: 'Fortschritt', content: progress || bullet([`Aufgekommen in ${ctx.sourceLink ?? 'einer Quelle'}`]), source: ctx.sourceLink, visibility: null },
            confidence: 0.85,
          })
          linkTitle('quest', q.title)
          continue
        }
        const note = v.readNote(qid)
        if (!note) continue
        linkTitle('quest', note.title)
        if (progress)
          ops.push({
            op: 'append_block',
            note_id: note.id,
            note_title: note.title,
            block: { key: `${ctx.sourceKey}:progress`, heading: 'Fortschritt', content: progress, source: ctx.sourceLink, visibility: null },
            confidence: id ? 1 : similar!.score,
          })
        const curStatus = stripLink(note.frontmatter.status)
        if (q.status && norm(curStatus ?? '') !== norm(q.status)) {
          ops.push({
            op: 'update_quest',
            note_id: note.id,
            note_title: note.title,
            field: 'status',
            from: curStatus,
            to: q.status,
            confidence: 0.7,
            reason: `Quest laut ${ctx.sourceLink ?? 'Quelle'} „${q.status}“`,
          })
        }
      }
    }

    // Beziehungen zwischen den Einträgen (Questgeber, Ziel, Aufenthaltsort …)
    this.planRelations(v, ex, resolutions, ops, ctx)

    // Gesetzte Fakten (eine Sammelnotiz je Kampagne)
    const factType = v.config.types.fact
    if (factType && ex.facts.length) {
      const title = factType.single_note ?? 'Gesetzte Fakten'
      const id = v.resolveName(title, { type: 'fact', campaign: ctx.campaign })
      const groups = { players: ex.facts.filter((f) => f.visibility !== 'dm'), dm: ex.facts.filter((f) => f.visibility === 'dm') }
      let created = false
      for (const [vis, facts] of Object.entries(groups)) {
        if (!facts.length) continue
        const block: BlockSpec = {
          key: vis === 'dm' ? `${ctx.sourceKey}:facts:dm` : `${ctx.sourceKey}:facts`,
          heading: 'Fakten',
          content: bullet(facts.map((f) => f.text)),
          source: ctx.sourceLink,
          visibility: vis === 'dm' ? 'dm' : null,
        }
        if (!id && !created) {
          const fm: Record<string, any> = {}
          if (ctx.campaign) fm.campaign = ctx.campaign
          fm.visibility = 'players'
          ops.push({ op: 'create_entity', type: 'fact', title, campaign: ctx.campaign, frontmatter: fm, block, confidence: 1 })
          created = true
        } else {
          ops.push({ op: 'append_block', note_id: id ?? undefined, note_title: title, type: 'fact', campaign: ctx.campaign, block, confidence: 1 })
        }
      }
    }

    // Verknüpfungen in der Quellnotiz (macht Backlinks sichtbar); DM-Einträge in einem eigenen DM-Bereich
    const src = ctx.sourceNoteId ? v.readNote(ctx.sourceNoteId) : null
    if (src) {
      const lines = (m: Map<string, string[]>) =>
        [...m.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([type, titles]) => `- **${v.typeDef(type).label ?? type}:** ${titles.map((t) => `[[${t}]]`).join(', ')}`)
          .join('\n')
      for (const [map, key, vis] of [
        [titlesByType, `${ctx.sourceKey}:links`, null],
        [dmTitlesByType, `${ctx.sourceKey}:links:dm`, 'dm'],
      ] as const) {
        if (!map.size) continue
        ops.push({
          op: 'append_block',
          note_id: src.id,
          note_title: src.title,
          block: { key, heading: 'Verknüpfte Einträge', content: lines(map), source: null, visibility: vis },
          confidence: 1,
        })
      }
    }

    // Automatisch oder Vorschlag?
    for (const op of ops) {
      op.auto =
        ctx.mode === 'auto' &&
        ((cfg.auto_apply.includes(op.op) && !cfg.review.includes(op.op) && op.confidence >= cfg.min_confidence_auto) || (!!op.sheet && op.op === 'update_property'))
    }
    return ops
  }

  /**
   * Beziehungen als Abschnitt „Beziehungen“ in beide beteiligten Notizen schreiben und passende Eigenschaften
   * setzen (neue Einträge direkt, bestehende nur als Vorschlag und nur, wenn das Feld noch leer ist).
   */
  private planRelations(
    v: Vault,
    ex: Extraction,
    resolutions: Resolution[],
    ops: Operation[],
    ctx: { sourceKey: string; sourceLink: string | null; campaign: string | null; forceDm?: boolean },
  ) {
    if (!ex.relations?.length) return
    interface Target {
      title: string
      type: string
      id: string | null
      create: Operation | null
      dm: boolean
      frontmatter: Record<string, any>
      /** Raum innerhalb dieses Ortes (Überschrift im Abschnitt „Räume“) */
      anchor?: string
      /** Bei Räumen: der Ort, in dessen Notiz geschrieben wird */
      parent?: Target
    }
    const creates = new Map(ops.filter((o) => o.op === 'create_entity' && o.title).map((o) => [norm(o.title!), o]))
    const byName = new Map<string, Target>()
    ex.entities.forEach((e, i) => {
      const r = resolutions[i]
      const note = r.match !== 'new' ? v.readNote(r.match) : null
      const create = note ? null : (creates.get(norm(e.name)) ?? null)
      if (!note && !create) return
      const t: Target = {
        title: note?.title ?? e.name,
        type: note?.type ?? create?.type ?? e.type,
        id: note?.id ?? null,
        create,
        dm: !!ctx.forceDm || (e.visibility === 'dm' && !e.facts.length),
        frontmatter: note?.frontmatter ?? create?.frontmatter ?? {},
      }
      for (const n of [e.name, ...e.mentioned_as, t.title]) byName.set(norm(n), t)
      for (const room of e.rooms ?? []) {
        const rt: Target = { ...t, anchor: roomHeading(room.name), parent: t }
        for (const k of roomKeys(room.name)) if (!byName.has(k)) byName.set(k, rt)
      }
    })
    for (const q of ex.quests) {
      const id = v.resolveName(q.title, { type: 'quest', campaign: ctx.campaign })
      const note = id ? v.readNote(id) : null
      const create = note ? null : (creates.get(norm(q.title)) ?? null)
      if (!note && !create) continue
      byName.set(norm(q.title), {
        title: note?.title ?? q.title,
        type: 'quest',
        id: note?.id ?? null,
        create,
        dm: !!ctx.forceDm,
        frontmatter: note?.frontmatter ?? create?.frontmatter ?? {},
      })
    }
    const lookup = (name: string): Target | undefined => {
      const hit = byName.get(norm(name))
      if (hit) return hit
      // Bereits vorhandene Einträge, die in diesem Text nicht als Entität erkannt wurden
      const id = v.resolveName(name, { campaign: ctx.campaign })
      const n = id ? v.readNote(id) : null
      if (!n || NON_ENTITY_TYPES.has(n.type) && n.type !== 'quest') return undefined
      const t: Target = { title: n.title, type: n.type, id: n.id, create: null, dm: n.visibility === 'dm', frontmatter: n.frontmatter }
      byName.set(norm(name), t)
      return t
    }

    const FIELD: Partial<Record<ExRelation['kind'], string>> = { giver: 'giver', location: 'location', member: 'faction', owner: 'owner', parent: 'parent' }
    const lines = new Map<Target, { players: string[]; dm: string[] }>()
    const roomLines = new Map<Target, Map<string, { line: string; dm: boolean }[]>>()
    const add = (target: Target, line: string, dm: boolean) => {
      if (target.anchor && target.parent) {
        const rooms = roomLines.get(target.parent) ?? new Map<string, { line: string; dm: boolean }[]>()
        rooms.set(target.anchor, [...(rooms.get(target.anchor) ?? []), { line, dm }])
        roomLines.set(target.parent, rooms)
        return
      }
      const t = target.parent ?? target
      const l = lines.get(t) ?? { players: [], dm: [] }
      ;(dm ? l.dm : l.players).push(line)
      lines.set(t, l)
    }
    const ref = (t: Target) => (t.anchor ? `[[${t.title}#${t.anchor}]]` : `[[${t.title}]]`)
    for (const r of ex.relations) {
      const a = lookup(r.from)
      const b = lookup(r.to)
      if (!a || !b || a === b || (a.title === b.title && !a.anchor && !b.anchor)) continue
      // Raum ↔ eigener Ort ist schon durch den Abschnitt „Räume“ abgebildet
      if ((a.parent ?? a) === (b.parent ?? b)) continue
      const dm = a.dm || b.dm || r.visibility === 'dm'
      // Gegenstände „wohnen“ nicht irgendwo
      const itemPlace = r.kind === 'location' && a.type === 'item'
      add(a, `${itemPlace ? 'Fundort' : r.label}: ${ref(b)}`, dm)
      add(b, `${itemPlace ? 'Fundstück' : r.inverse}: ${ref(a)}`, dm)

      // Passende Eigenschaft (z. B. Quest → giver, Monster → location)
      const field = FIELD[r.kind]
      if (!field) continue
      for (const [side, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const def = (v.typeDef(side.type).properties ?? []).find((p) => p.name === field)
        if (!def || (def.link_types && !def.link_types.includes(other.type))) continue
        if (r.kind === 'parent' && side !== a) continue
        if (side.anchor) continue
        const value = ref(other)
        if (side.create) {
          side.create.frontmatter = { ...(side.create.frontmatter ?? {}) }
          if (!side.create.frontmatter[field]) side.create.frontmatter[field] = value
        } else if (side.id && !stripLink(side.frontmatter[field]) && !ops.some((o) => o.op === 'update_property' && o.note_id === side.id && o.field === field)) {
          ops.push({
            op: 'update_property',
            note_id: side.id,
            note_title: side.title,
            field,
            from: null,
            to: value,
            confidence: 0.85,
            reason: `${ctx.sourceLink ?? 'Quelle'}: ${r.label} von „${side.title}“ ist „${other.title}“`,
          })
        }
        break
      }
    }

    // Zeilen zu Räumen direkt unter die Überschrift des Raums im Abschnitt „Räume“
    for (const [parent, rooms] of roomLines) {
      const blocks = [
        ...(parent.create?.extra_blocks ?? []),
        ...ops.filter((o) => o.op === 'append_block' && o.note_id && o.note_id === parent.id).map((o) => o.block!),
      ].filter((b) => /:rooms(:dm)?$/.test(b.key))
      for (const [anchor, entries] of rooms) {
        for (const { line, dm } of entries) {
          const block = blocks.find((b) => (dm ? b.visibility === 'dm' : true) && b.content.includes(`### ${anchor}\n`))
          if (block) block.content = addUnderRoom(block.content, anchor, line)
          else {
            const l = lines.get(parent) ?? { players: [], dm: [] }
            ;(dm ? l.dm : l.players).push(`${anchor} – ${line}`)
            lines.set(parent, l)
          }
        }
      }
    }

    // Link-Eigenschaften auf die tatsächlichen Titel (bzw. Räume) zeigen lassen
    for (const op of ops) {
      if (op.op !== 'create_entity' || !op.frontmatter) continue
      for (const p of v.typeDef(op.type!).properties ?? []) {
        // Werte mit Anker (Raum) sind schon exakt
        if (p.type !== 'link' || p.name === 'campaign' || !op.frontmatter[p.name] || String(op.frontmatter[p.name]).includes('#')) continue
        const t = lookup(stripLink(op.frontmatter[p.name]) ?? '')
        if (t) op.frontmatter[p.name] = ref(t)
      }
    }

    for (const [t, l] of lines) {
      for (const [list, key, vis] of [
        [l.players, `${ctx.sourceKey}:rel`, null],
        [l.dm, `${ctx.sourceKey}:rel:dm`, 'dm'],
      ] as const) {
        if (!list.length) continue
        const block: BlockSpec = { key, heading: 'Beziehungen', content: bullet(uniq(list, norm)), source: ctx.sourceLink, visibility: vis }
        if (t.create) t.create.extra_blocks = [...(t.create.extra_blocks ?? []), block]
        else if (t.id) ops.push({ op: 'append_block', note_id: t.id, note_title: t.title, block, confidence: 0.9 })
      }
    }
  }

  // ============================================================ 4. Anwenden

  /** Vorschau einer Operation: Pfad + Inhalt vorher/nachher (für Diffs). */
  preview(v: Vault, op: Operation): { path: string; before: string; after: string } {
    if (op.op === 'create_entity') {
      const existing = v.resolveName(op.title!, { type: op.type, campaign: op.campaign ?? null }) ?? v.resolveName(op.title!, { type: op.type })
      if (existing) return this.preview(v, { ...op, op: 'append_block', note_id: existing })
      const fm = { type: op.type, title: op.title, ...(op.frontmatter ?? {}) }
      const folder = v.folderFor(op.type!, op.campaign ?? null, op.title!)
      let body = withoutPlaceholders(v.templateBody(v.typeDef(op.type!).template, { title: op.title!, date: nowIso().slice(0, 10), campaign: op.campaign ?? '', type: op.type! }))
      if (op.block) body = setBlock(body, { ...op.block, updated: nowIso().slice(0, 16) })
      for (const b of op.extra_blocks ?? []) body = setBlock(body, { ...b, updated: nowIso().slice(0, 16) })
      return { path: `${folder ? folder + '/' : ''}${op.title}.md`, before: '', after: composeNote(stringifyFrontmatter(fm), body) }
    }
    const id = op.note_id ?? (op.op === 'append_block' && op.note_title ? v.resolveName(op.note_title, { type: op.type, campaign: op.campaign ?? null }) : null)
    const note = id ? v.readNote(id) : null
    if (!note) {
      if (op.op === 'append_block' && op.type) return this.preview(v, { ...op, op: 'create_entity', title: op.note_title, frontmatter: { campaign: op.campaign ?? undefined } })
      throw notFound('Notiz')
    }
    const p = parseNote(note.raw)
    let after = note.raw
    switch (op.op) {
      case 'append_block':
      case 'add_mention': {
        let body = setBlock(p.body, { ...op.block!, updated: nowIso().slice(0, 16) })
        for (const b of op.extra_blocks ?? []) body = setBlock(body, { ...b, updated: nowIso().slice(0, 16) })
        after = composeNote(p.fmText, body)
        break
      }
      case 'add_alias':
        after = composeNote(mergeFrontmatterText(p.fmText, { aliases: uniq([...note.aliases, op.alias!], norm) }), p.body)
        break
      case 'update_property':
      case 'update_quest':
      case 'contradiction':
        after = op.field ? composeNote(mergeFrontmatterText(p.fmText, { [op.field]: op.to }), p.body) : note.raw
        break
      case 'merge_entities': {
        const other = v.readNote(op.other_id!)
        if (!other) throw notFound('Notiz')
        const m = mergePlan(note, other)
        let body = p.body
        for (const b of m.blocks) body = setBlock(body, b)
        after = composeNote(mergeFrontmatterText(p.fmText, m.frontmatter), body)
        break
      }
      case 'delete':
        after = ''
        break
      case 'link_mentions':
        after = composeNote(p.fmText, this.linkedBody(v, note.id, p.body, op.links ?? []).body)
        break
      case 'edit_note':
        after = op.other_id ? this.mergedRaw(v, note, op) : composeNote(op.frontmatter ? mergeFrontmatterText(p.fmText, op.frontmatter) : p.fmText, op.body ?? p.body)
        break
    }
    return { path: note.path, before: note.raw, after }
  }

  /**
   * Zusammenführung aus dem Chat: neuer Text der bleibenden Notiz, dazu Eigenschaften und Aliasse der anderen und deren
   * verwaltete Bereiche. Bei „plain“ (ohne KI) kommt auch ihr übriger Text als eigener Abschnitt dazu.
   */
  mergedRaw(v: Vault, keep: Note, op: Operation): string {
    const other = v.readNote(op.other_id!)
    const p = parseNote(keep.raw)
    if (!other) return composeNote(p.fmText, op.body ?? p.body)
    const plan = mergePlan(keep, other)
    let body = op.body ?? p.body
    for (const b of plan.blocks) if (op.merge_mode === 'plain' || b.key !== `merge:${other.id}`) body = setBlock(body, { ...b, updated: b.updated ?? nowIso().slice(0, 16) })
    return composeNote(Object.keys(plan.frontmatter).length ? mergeFrontmatterText(p.fmText, plan.frontmatter) : p.fmText, body)
  }

  diff(v: Vault, op: Operation): string {
    try {
      const pv = this.preview(v, op)
      return createTwoFilesPatch(pv.before ? `a/${pv.path}` : '/dev/null', `b/${pv.path}`, pv.before, pv.after, '', '', { context: 3 })
    } catch (e) {
      return `# Vorschau nicht möglich: ${(e as Error).message}`
    }
  }

  /** Eine Operation ausführen. Gibt zurück, ob etwas angelegt (created) oder geändert (updated) wurde. */
  async apply(v: Vault, op: Operation, wo: { silent: boolean; commitMessage?: string }): Promise<{ created?: string; updated?: string; skipped?: string }> {
    switch (op.op) {
      case 'create_entity': {
        const find = (t: string) => v.resolveName(t, { type: op.type, campaign: op.campaign ?? null }) ?? v.resolveName(t, { type: op.type })
        let title = op.title!
        let existing = find(title)
        // Gleichnamiger Termin an einem anderen Tag: eigene Notiz, Titel mit Datum bleibt eindeutig
        const day = op.type === 'event' ? String(op.frontmatter?.start ?? '').slice(0, 10) : ''
        const curStart = existing && day ? stripLink(v.readNote(existing)?.frontmatter.start) : null
        if (curStart && String(curStart).slice(0, 10) !== day) {
          title = `${title} (${day})`
          existing = find(title)
        }
        if (existing) {
          if (op.block) await v.putBlock(existing, op.block, wo)
          for (const b of op.extra_blocks ?? []) await v.putBlock(existing, b, wo)
          return { updated: existing }
        }
        // Vorlage ohne leere Platzhalter („- “, „1. “) – der Kurator füllt die Abschnitte selbst
        const tpl = v.typeDef(op.type ?? 'note').template
        const note = await v.createNote(
          { type: op.type, title, frontmatter: op.frontmatter, ...(tpl ? { body: withoutPlaceholders(v.templateBody(tpl, { title, date: nowIso().slice(0, 10), campaign: op.campaign ?? '', type: op.type ?? 'note' })) } : {}) },
          wo,
        )
        if (op.block) await v.putBlock(note.id, op.block, wo)
        for (const b of op.extra_blocks ?? []) await v.putBlock(note.id, b, wo)
        return { created: note.id }
      }
      case 'append_block':
      case 'add_mention': {
        let id = op.note_id ?? (op.note_title ? v.resolveName(op.note_title, { type: op.type, campaign: op.campaign ?? null }) : null)
        if (!id && op.type && op.note_title) {
          const n = await v.createNote({ type: op.type, title: op.note_title, frontmatter: op.campaign ? { campaign: op.campaign, visibility: 'players' } : {} }, wo)
          id = n.id
        }
        if (!id || !v.readNote(id)) return { skipped: 'Notiz nicht gefunden' }
        await v.putBlock(id, op.block!, wo)
        for (const b of op.extra_blocks ?? []) await v.putBlock(id, b, wo)
        return { updated: id }
      }
      case 'add_alias': {
        const note = v.readNote(op.note_id!)
        if (!note) return { skipped: 'Notiz nicht gefunden' }
        if (note.aliases.some((a) => norm(a) === norm(op.alias!)) || norm(note.title) === norm(op.alias!)) return { skipped: 'Alias vorhanden' }
        await v.patchNote(note.id, { frontmatter: { aliases: [...note.aliases, op.alias!] } }, undefined, wo)
        return { updated: note.id }
      }
      case 'update_property':
      case 'update_quest':
      case 'contradiction': {
        const note = v.readNote(op.note_id!)
        if (!note) return { skipped: 'Notiz nicht gefunden' }
        if (op.field) await v.patchNote(note.id, { frontmatter: { [op.field]: op.to } }, undefined, wo)
        return { updated: note.id }
      }
      case 'merge_entities': {
        const keep = v.readNote(op.note_id!)
        const other = v.readNote(op.other_id!)
        if (!keep || !other) return { skipped: 'Notiz nicht gefunden' }
        const m = mergePlan(keep, other)
        if (Object.keys(m.frontmatter).length) await v.patchNote(keep.id, { frontmatter: m.frontmatter }, undefined, wo)
        for (const b of m.blocks) await v.putBlock(keep.id, b, wo)
        await v.retargetLinks(other.id, keep.title, wo)
        await v.deleteNote(other.id, wo)
        return { updated: keep.id }
      }
      case 'delete': {
        if (!op.note_id || !v.readNote(op.note_id)) return { skipped: 'Notiz nicht gefunden' }
        await v.deleteNote(op.note_id, wo)
        return { updated: op.note_id }
      }
      case 'link_mentions': {
        const note = op.note_id ? v.readNote(op.note_id) : null
        if (!note) return { skipped: 'Notiz nicht gefunden' }
        const p = parseNote(note.raw)
        const r = this.linkedBody(v, note.id, p.body, op.links ?? [])
        if (!r.linked.length) return { skipped: 'nichts mehr zu verknüpfen' }
        await v.replaceNote(note.id, { raw: composeNote(p.fmText, r.body) }, note.version, wo)
        return { updated: note.id }
      }
      case 'edit_note': {
        const note = op.note_id ? v.readNote(op.note_id) : null
        if (!note) throw notFound('Notiz')
        // Wurde die Notiz seit dem Vorschlag geändert, würde das Übernehmen diese Änderungen überschreiben
        if (op.base_version && op.base_version !== note.version) throw new ApiError('conflict', 'Die Notiz wurde seit dem Vorschlag geändert. Bitte den Vorschlag neu erstellen lassen.')
        if (op.other_id) {
          const other = v.readNote(op.other_id)
          if (!other) throw new ApiError('conflict', 'Die zweite Notiz gibt es nicht mehr. Bitte den Vorschlag neu erstellen lassen.')
          if (op.other_version && op.other_version !== other.version) throw new ApiError('conflict', 'Die Notiz wurde seit dem Vorschlag geändert. Bitte den Vorschlag neu erstellen lassen.')
          // Erst die bleibende Notiz schreiben, dann Links umstellen, zuletzt die andere in den Papierkorb
          await v.replaceNote(note.id, { raw: this.mergedRaw(v, note, op) }, note.version, wo)
          const kept = v.readNote(note.id)!
          await v.retargetLinks(other.id, kept.title, wo)
          await v.deleteNote(other.id, wo)
          return { updated: note.id }
        }
        const p = parseNote(note.raw)
        await v.replaceNote(note.id, { raw: composeNote(op.frontmatter ? mergeFrontmatterText(p.fmText, op.frontmatter) : p.fmText, op.body ?? p.body) }, note.version, wo)
        return { updated: note.id }
      }
    }
    return { skipped: 'unbekannte Operation' }
  }

  // ============================================================ Lauf

  async run(input: CurateInput, signal?: AbortSignal): Promise<RunResult> {
    const v = this.vaults.get(input.vault)
    if (!v.config.curator.enabled && !input.dryRun) throw new ApiError('forbidden', 'Der Kurator ist für diesen Vault ausgeschaltet.')
    const runId = ulid()
    const created = nowIso()
    const src = input.sourceNoteId ? v.readNote(input.sourceNoteId) : null
    const sourceLink = src ? `[[${src.title}]]` : (input.sourceLabel ?? null)
    const campaign = input.campaign ?? src?.campaign ?? null
    this.db.run(
      'INSERT INTO runs (id, vault, source_key, inbox_id, note_id, campaign, mode, dry_run, status, input, created) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      runId,
      v.id,
      input.sourceKey,
      input.inboxId ?? null,
      src?.id ?? null,
      campaign,
      input.mode,
      input.dryRun ? 1 : 0,
      'running',
      input.text.slice(0, 200_000),
      created,
    )
    const progress: RunProgress = {
      run_id: runId,
      vault: v.id,
      inbox_id: input.inboxId ?? null,
      source_key: input.sourceKey,
      title: src?.title ?? input.sourceLabel ?? input.sourceKey,
      dry_run: !!input.dryRun,
      phase: 'Erkennen',
      step: 0,
      steps: 0,
      tokens: 0,
      started: created,
    }
    this.progress.set(runId, progress)
    const check = () => {
      if (signal?.aborted) throw new CancelledError()
    }
    try {
      check()
      // Menschliche Änderungen vorher separat sichern, damit „Lauf rückgängig“ nur den Kurator trifft
      if (!input.dryRun) await v.flushCommit()
      const linkOnly = v.config.curator.mode === 'link'
      let ops: Operation[]
      let sheetTitle: string | null = null
      if (linkOnly) {
        // Nur verknüpfen: kein LLM, nur die Quell-Notiz bekommt Links auf vorhandene Notizen
        const op = src ? this.linkOp(v, src.id, input.mode === 'auto') : null
        ops = op ? [op] : []
        this.db.run('UPDATE runs SET extraction = ?, plan = ?, llm = ? WHERE id = ?', JSON.stringify({ mode: 'link', links: op?.links ?? [] }), JSON.stringify(ops), JSON.stringify({ mode: 'link' }), runId)
      } else {
      // Das Profil kann für bestimmte Quellen eigene Regeln setzen
      const rules = src ? profileOf(v)?.sourceRules?.(src) : null
      // Steckbrief gewünscht: Die Erkennung soll die Hauptsache nur kurz fassen – der vollständige Steckbrief entsteht
      // danach in einem eigenen Schritt (sonst schreibt das Modell bei Bögen voller Werte über die Längengrenze hinaus)
      const sheetHint = input.sheet
        ? '- Der Text ist ein Steckbrief/Datenblatt einer einzigen Sache (Name in "sheet_of"). Für diese Hauptsache nur 3–5 zusammenfassende Fakten und die Felder; alle Einzelwerte übernimmt ein eigener Schritt. Andere erwähnte Dinge wie gewohnt.'
        : ''
      const hint = [rules?.hint ?? '', sheetHint].filter(Boolean).join('\n')
      const forceDm = input.forceDm || !!rules?.restricted
      const { extraction, chunks, model, context, warnings } = await this.extract(
        v,
        input.text,
        campaign,
        hint,
        signal,
        (i, n) => {
          progress.step = i
          progress.steps = n
          progress.tokens = 0
        },
        (t) => (progress.tokens = t),
      )
      if (forceDm) {
        for (const e of extraction.entities) {
          e.dm_facts = [...e.facts, ...e.dm_facts]
          e.facts = []
          e.visibility = 'dm'
        }
        for (const f of extraction.facts) f.visibility = 'dm'
        for (const r of extraction.relations) r.visibility = 'dm'
      }
      foldRooms(extraction)
      // Steckbrief: Geht es im ganzen Dokument um eine Sache, deren Notiz vollständig aufbauen statt nur Fakten anhängen
      const main = this.sheetEntity(extraction, !!input.sheet)
      if (main) {
        check()
        progress.phase = 'Steckbrief'
        progress.sheet = true
        progress.tokens = 0
        sheetTitle = main.name
        try {
          const sheet = await this.buildSheet(v, main, input.text, signal, (t) => (progress.tokens = t))
          if (Object.keys(sheet.sections).length) main.sheet = sheet.sections
          main.properties = { ...main.properties, ...sheet.properties }
          // Ein Bogen nennt keinen Status; was das Modell dazu gefunden hat („eine lebende Kreatur …“ aus einem Zauber)
          // gehört nicht zur Figur
          delete main.properties.status
        } catch (e) {
          if (isCancelled(e)) throw e
          warnings.push(`Steckbrief für „${main.name}“ nicht erstellt: ${(e as Error).message}`)
        }
      }
      for (const e of extraction.entities) this.cleanProperties(v, e, input.text)
      const resolutions: Resolution[] = []
      progress.phase = 'Abgleichen'
      progress.tokens = 0
      progress.steps = extraction.entities.length
      for (const [i, e] of extraction.entities.entries()) {
        check()
        progress.step = i + 1
        resolutions.push(await this.resolveEntity(v, e, campaign, signal))
      }
      // Letzte Gelegenheit zum Abbrechen – ab hier wird geschrieben (kurz und am Stück)
      check()
      progress.phase = 'Anwenden'
      progress.step = 0
      progress.steps = 0
      const exclude = new Set((profileOf(v)?.excludedNames?.({ v, db: this.db, slugify, frontmatter: src?.frontmatter, group: campaign }) ?? []).map(norm))
      ops = this.plan(v, extraction, resolutions, {
        sourceKey: input.sourceKey,
        sourceLink,
        sourceNoteId: src?.id,
        campaign,
        mode: input.mode,
        exclude,
        playersText: forceDm ? '' : (input.playersText ?? input.text),
        forceDm,
        sheetForced: !!input.sheet,
      })
      const llmInfo = JSON.stringify({ model, context, chunks, ...(warnings.length ? { warnings } : {}) })
      this.db.run('UPDATE runs SET extraction = ?, plan = ?, llm = ? WHERE id = ?', JSON.stringify({ ...extraction, resolutions }), JSON.stringify(ops), llmInfo, runId)
      }

      if (input.dryRun) {
        const withDiffs = ops.map((op) => ({ ...op, diff: this.diff(v, op) }))
        this.db.run("UPDATE runs SET status = 'planned', plan = ?, finished = ? WHERE id = ?", JSON.stringify(withDiffs), nowIso(), runId)
        return { run_id: runId, status: 'planned', created: 0, updated: 0, proposals: 0, operations: withDiffs, commit: null }
      }

      // Alte offene Vorschläge derselben Quelle sind überholt
      this.db.run(
        "UPDATE proposals SET status = 'superseded', resolved = ? WHERE vault = ? AND status = 'open' AND run_id IN (SELECT id FROM runs WHERE vault = ? AND source_key = ? AND id != ?)",
        nowIso(),
        v.id,
        v.id,
        input.sourceKey,
        runId,
      )

      const applied: any[] = []
      const touched = new Set<string>()
      let sheetNoteId: string | null = null
      let nCreated = 0
      let nUpdated = 0
      for (const op of ops.filter((o) => o.auto)) {
        try {
          const r = await this.apply(v, op, { silent: true })
          if (r.created) nCreated++
          if (r.updated) nUpdated++
          const nid = r.created ?? r.updated
          if (nid && op.block) touched.add(`${nid}|${op.block.key}`)
          for (const b of op.extra_blocks ?? []) if (nid) touched.add(`${nid}|${b.key}`)
          if (nid && [op.block, ...(op.extra_blocks ?? [])].some((b) => b?.key.startsWith('steckbrief'))) sheetNoteId = nid
          applied.push({ op: op.op, title: op.title ?? op.note_title, note_id: nid ?? null, result: r.skipped ? `übersprungen: ${r.skipped}` : r.created ? 'angelegt' : 'aktualisiert' })
        } catch (e) {
          applied.push({ op: op.op, title: op.title ?? op.note_title, error: (e as Error).message })
        }
      }
      // Beiträge derselben Quelle, die nicht mehr vorkommen, entfernen (nur bei automatischen Läufen)
      if (input.mode === 'auto' && !linkOnly) {
        const keys = curatorKeys(input.sourceKey)
        const like = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)
        const rows = this.db.all<{ note_id: string; key: string }>(
          `SELECT note_id, key FROM blocks WHERE vault = ? AND (key IN (${keys.map(() => '?').join(',')}) OR key LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\')`,
          v.id,
          ...keys,
          `${like(input.sourceKey)}@%`,
          `${like(input.sourceKey)}:dm@%`,
        )
        for (const r of rows) {
          if (touched.has(`${r.note_id}|${r.key}`)) continue
          // Blöcke, die per Vorschlag kommen würden, nicht entfernen
          if (ops.some((o) => !o.auto && o.block?.key === r.key && o.note_id === r.note_id)) continue
          if (await v.deleteBlock(r.note_id, r.key, { silent: true })) applied.push({ op: 'remove_block', note_id: r.note_id, key: r.key, result: 'entfernt (kommt nicht mehr vor)' })
        }
      }
      // Ausdrücklich eingelesener Bogen: Die Notiz wird von Grund auf neu aufgebaut. Was der Kurator früher dort
      // einsortiert hat (alte Steckbriefe, Angaben aus Bögen, Rohtext), fällt weg. Session-Einträge im Sammelabschnitt
      // und eigener Text bleiben.
      if (input.sheet && sheetNoteId && !linkOnly) {
        const note = v.readNote(sheetNoteId)
        if (note) {
          const keep = (v.typeDef(note.type).section ?? v.config.curator.section ?? '').toLowerCase()
          for (const b of listBlocks(note.body)) {
            if (touched.has(`${note.id}|${b.key}`) || !isSheetLeftover(b.key)) continue
            const heading = [...note.body.slice(0, b.start).matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].pop()?.[1] ?? ''
            if (!b.key.startsWith('steckbrief') && !b.key.endsWith(':recap') && heading.toLowerCase() === keep) continue
            if (await v.deleteBlock(note.id, b.key, { silent: true })) applied.push({ op: 'remove_block', note_id: note.id, key: b.key, result: 'entfernt (durch Steckbrief ersetzt)' })
          }
        }
      }
      // Neu angelegte, ähnlich benannte Entitäten → Zusammenführen vorschlagen
      ops.push(...this.similarNewEntities(v, applied.filter((a) => a.result === 'angelegt' && a.note_id).map((a) => a.note_id as string)))
      this.db.run('UPDATE runs SET plan = ? WHERE id = ?', JSON.stringify(ops), runId)
      const label = src?.title ?? input.sourceLabel ?? ''
      const commit = applied.length ? await v.git.commitAll(`Kurator: ${input.sourceKey}${label ? ` (${label})` : ''}`) : null

      // Vorschläge anlegen
      let nProposals = 0
      for (const op of ops.filter((o) => !o.auto)) {
        const pid = ulid()
        this.db.run(
          'INSERT INTO proposals (id, vault, run_id, campaign, note_id, op, kind, title, reason, confidence, status, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          pid,
          v.id,
          runId,
          campaign,
          op.note_id ?? null,
          JSON.stringify(op),
          op.op,
          proposalTitle(op),
          op.reason ?? null,
          op.confidence,
          'open',
          nowIso(),
        )
        nProposals++
        this.events.emit('proposal.created', v.id, { proposal_id: pid, run_id: runId, kind: op.op, title: proposalTitle(op), note_id: op.note_id ?? null })
      }
      // Ereignisse für geänderte Notizen
      for (const a of applied) if (a.note_id) this.events.emit(a.result === 'angelegt' ? 'note.created' : 'note.updated', v.id, { note_id: a.note_id, title: a.title, by: 'curator', run_id: runId })

      this.db.run("UPDATE runs SET status = 'done', applied = ?, commit_sha = ?, finished = ? WHERE id = ?", JSON.stringify(applied), commit, nowIso(), runId)
      return { run_id: runId, status: 'done', created: nCreated, updated: nUpdated, proposals: nProposals, operations: ops, commit, sheet_note_id: sheetNoteId, sheet_title: sheetTitle }
    } catch (e) {
      if (isCancelled(e)) {
        this.db.run("UPDATE runs SET status = 'cancelled', error = 'Vom Benutzer abgebrochen.', finished = ? WHERE id = ?", nowIso(), runId)
        throw e instanceof CancelledError ? e : new CancelledError()
      }
      this.db.run("UPDATE runs SET status = 'error', error = ?, finished = ? WHERE id = ?", (e as Error).message, nowIso(), runId)
      throw e
    } finally {
      this.progress.delete(runId)
    }
  }

  // ============================================================ Nur verknüpfen

  linkedBody(v: Vault, noteId: string, body: string, only?: string[]): { body: string; linked: string[] } {
    return linkNoteBody(this.db, v.id, noteId, body, only)
  }

  linkOp(v: Vault, noteId: string, auto: boolean): Operation | null {
    const note = v.readNote(noteId)
    if (!note) return null
    const r = this.linkedBody(v, note.id, parseNote(note.raw).body)
    if (!r.linked.length) return null
    return {
      op: 'link_mentions',
      auto,
      confidence: 1,
      note_id: note.id,
      note_title: note.title,
      links: r.linked,
      reason: `Erwähnt: ${r.linked.join(', ')}`,
    }
  }

  /**
   * Gerade angelegte Entitäten mit ähnlich klingenden Einträgen desselben Typs (neu oder bestehend, gleiche Kampagne)
   * → Zusammenführen als Vorschlag. Nie automatisch.
   */
  private similarNewEntities(v: Vault, ids: string[]): Operation[] {
    const created = ids.map((id) => v.readNote(id)).filter((n): n is NonNullable<typeof n> => !!n && !NON_ENTITY_TYPES.has(n.type))
    const ops: Operation[] = []
    const paired = new Set<string>()
    for (const a of created) {
      const others = this.db
        .all<{ id: string }>('SELECT id FROM notes WHERE vault = ? AND type = ? AND id != ? AND (campaign IS ? OR lower(campaign) = lower(?))', v.id, a.type, a.id, a.campaign, a.campaign ?? '')
        .map((r) => v.readNote(r.id))
        .filter((n): n is NonNullable<typeof n> => !!n)
      let best: { note: (typeof others)[number]; score: number } | null = null
      for (const b of others) {
        if (paired.has([a.id, b.id].sort().join('|'))) continue
        let sc = 0
        for (const x of [a.title, ...a.aliases]) for (const y of [b.title, ...b.aliases]) sc = Math.max(sc, nameSimilarity(x, y))
        if (sc >= 0.75 && (!best || sc > best.score)) best = { note: b, score: sc }
      }
      if (!best) continue
      const b = best.note
      paired.add([a.id, b.id].sort().join('|'))
      // Bestehende Notiz behalten, sonst die ausführlichere
      const [keep, other] = !ids.includes(b.id) ? [b, a] : a.body.length >= b.body.length ? [a, b] : [b, a]
      ops.push({
        op: 'merge_entities',
        auto: false,
        note_id: keep.id,
        note_title: keep.title,
        other_id: other.id,
        other_title: other.title,
        confidence: best.score,
        reason: `„${other.title}“ wurde neu angelegt und klingt wie „${keep.title}“ – vermutlich dieselbe Entität (Ähnlichkeit ${Math.round(best.score * 100)} %).`,
      })
    }
    return ops
  }

  // ============================================================ Duplikate (ohne LLM)

  /**
   * Vault nach Duplikaten durchsuchen und Zusammenführ-Vorschläge anlegen.
   * Paare, zu denen es schon einen Vorschlag gibt (auch abgelehnte), werden nicht erneut vorgeschlagen.
   */
  proposeDuplicates(vault: string, opts: { dryRun?: boolean; minScore?: number } = {}) {
    const v = this.vaults.get(vault)
    const pairs = findDuplicates(this.db, v.id, opts.minScore ?? 0.85)
    const pairKey = (a: string, b: string) => [a, b].sort().join('|')
    const known = new Set(
      this.db
        .all<{ op: string }>("SELECT op FROM proposals WHERE vault = ? AND kind = 'merge_entities'", v.id)
        .map((r) => json<Operation>(r.op, {} as Operation))
        .filter((o) => o.note_id && o.other_id)
        .map((o) => pairKey(o.note_id!, o.other_id!)),
    )
    const fresh = pairs.filter((p) => !known.has(pairKey(p.keep.id, p.other.id)))
    const out = fresh.map((p) => ({ keep: { id: p.keep.id, title: p.keep.title, type: p.keep.type }, other: { id: p.other.id, title: p.other.title, type: p.other.type }, score: p.score, reason: p.reason }))
    if (opts.dryRun) return { found: pairs.length, known: pairs.length - fresh.length, created: 0, pairs: out }
    for (const p of fresh) {
      const op: Operation = {
        op: 'merge_entities',
        auto: false,
        note_id: p.keep.id,
        note_title: p.keep.title,
        other_id: p.other.id,
        other_title: p.other.title,
        confidence: p.score,
        reason: `Duplikat-Suche: ${p.reason}`,
      }
      const pid = ulid()
      this.db.run(
        'INSERT INTO proposals (id, vault, run_id, campaign, note_id, op, kind, title, reason, confidence, status, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        pid,
        v.id,
        null,
        p.keep.campaign,
        p.keep.id,
        JSON.stringify(op),
        op.op,
        proposalTitle(op),
        op.reason ?? null,
        op.confidence,
        'open',
        nowIso(),
      )
      this.events.emit('proposal.created', v.id, { proposal_id: pid, kind: op.op, title: proposalTitle(op), note_id: p.keep.id })
    }
    return { found: pairs.length, known: pairs.length - fresh.length, created: fresh.length, pairs: out }
  }

  // ============================================================ Vorschläge

  getProposal(vault: string, id: string) {
    const row = this.db.get<any>('SELECT * FROM proposals WHERE vault = ? AND id = ?', vault, id)
    if (!row) throw notFound('Vorschlag')
    return row
  }

  proposalJson(v: Vault, row: any, withDiff: boolean) {
    const op = json<Operation>(row.op, {} as Operation)
    return {
      id: row.id,
      vault: row.vault,
      run_id: row.run_id,
      campaign: row.campaign,
      note_id: row.note_id,
      kind: row.kind,
      title: row.title,
      reason: row.reason,
      confidence: row.confidence,
      status: row.status,
      created: row.created,
      resolved: row.resolved,
      operation: op,
      ...(withDiff && row.status === 'open' ? { diff: this.diff(v, op) } : {}),
    }
  }

  editProposal(vault: string, id: string, changes: Partial<Operation>) {
    const row = this.getProposal(vault, id)
    if (row.status !== 'open') throw new ApiError('conflict', 'Vorschlag ist nicht mehr offen.')
    const op = json<Operation>(row.op, {} as Operation)
    const allowed: (keyof Operation)[] = ['to', 'title', 'alias', 'field', 'frontmatter', 'type', 'note_id', 'other_id', 'reason']
    for (const k of allowed) if (k in changes) (op as any)[k] = (changes as any)[k]
    if (changes.block && op.block) op.block = { ...op.block, ...changes.block }
    this.db.run('UPDATE proposals SET op = ?, title = ?, note_id = ? WHERE id = ?', JSON.stringify(op), proposalTitle(op), op.note_id ?? null, id)
    return this.getProposal(vault, id)
  }

  async resolveProposal(vault: string, id: string, action: 'accept' | 'reject') {
    const v = this.vaults.get(vault)
    const row = this.getProposal(vault, id)
    if (row.status !== 'open') throw new ApiError('conflict', 'Vorschlag ist nicht mehr offen.')
    const op = json<Operation>(row.op, {} as Operation)
    let result: any = null
    if (action === 'accept') {
      result = await this.apply(v, op, { silent: false, commitMessage: `Vorschlag angenommen: ${row.title}` })
      await v.flushCommit()
    }
    const status = action === 'accept' ? 'accepted' : 'rejected'
    this.db.run('UPDATE proposals SET status = ?, resolved = ? WHERE id = ?', status, nowIso(), id)
    this.events.emit('proposal.resolved', v.id, { proposal_id: id, status, kind: row.kind, note_id: result?.created ?? result?.updated ?? row.note_id })
    return { id, status, result }
  }

  // ============================================================ Lauf rückgängig

  async revertRun(vault: string, runId: string) {
    const v = this.vaults.get(vault)
    const run = this.db.get<any>('SELECT * FROM runs WHERE vault = ? AND id = ?', vault, runId)
    if (!run) throw notFound('Lauf')
    if (run.reverted) throw new ApiError('conflict', 'Lauf wurde bereits rückgängig gemacht.')
    let commit: string | null = null
    let method: 'git' | 'semantic' | null = null
    if (run.commit_sha) {
      await v.flushCommit()
      const message = `Kurator-Lauf rückgängig: ${run.source_key}`
      const files = await v.git.changedFiles(run.commit_sha)
      try {
        commit = await v.git.revert(run.commit_sha, message)
        method = 'git'
        for (const f of files) if (v.isNotePath(f)) await v.indexFile(f)
      } catch {
        // Notizen wurden seitdem bearbeitet → nur die Beiträge des Laufs zurücknehmen
        commit = await this.semanticRevert(v, run.commit_sha, message)
        method = 'semantic'
      }
    }
    const discarded = this.db.run("UPDATE proposals SET status = 'discarded', resolved = ? WHERE run_id = ? AND status = 'open'", nowIso(), runId).changes
    this.db.run('UPDATE runs SET reverted = ?, status = ? WHERE id = ?', nowIso(), 'reverted', runId)
    this.events.emit('run.reverted', v.id, { run_id: runId, commit, discarded_proposals: Number(discarded) })
    return { run_id: runId, revert_commit: commit, method, discarded_proposals: Number(discarded) }
  }

  /**
   * Nimmt die Änderungen eines Kurator-Commits zurück, ohne spätere menschliche Änderungen anzutasten:
   * angelegte Notizen → Papierkorb, Bereiche → alter Inhalt bzw. entfernt, Eigenschaften → alter Wert
   * (nur, wenn sie seitdem nicht von Hand geändert wurden), hinzugefügte Listeneinträge (Aliasse) → entfernt.
   */
  private async semanticRevert(v: Vault, sha: string, message: string): Promise<string | null> {
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
    for (const c of await v.git.changes(sha)) {
      if (!v.isNotePath(c.path)) continue
      const after = await v.git.fileAt(sha, c.path)
      if (after === null) continue
      const pa = parseNote(after)
      const id = pa.frontmatter.id ? String(pa.frontmatter.id) : v.idOfPath(c.path)
      const cur = id ? v.readNote(id) : null
      if (!cur) continue
      if (c.status === 'A') {
        await v.deleteNote(cur.id, { silent: true })
        continue
      }
      const before = await v.git.fileAt(`${sha}^`, c.path)
      if (before === null) continue
      const pb = parseNote(before)
      const pc = parseNote(cur.raw)
      let body = pc.body
      const oldBlocks = new Map(listBlocks(pb.body).map((b) => [b.key, b]))
      for (const b of listBlocks(pa.body)) {
        const old = oldBlocks.get(b.key)
        if (old && old.content === b.content) continue
        body = old
          ? setBlock(body, { key: b.key, content: old.content, source: old.attrs.source ?? null, visibility: old.attrs.visibility ?? null, updated: old.attrs.updated })
          : removeBlock(body, b.key).body
      }
      const fb = pb.frontmatter
      const fa = pa.frontmatter
      const fc = pc.frontmatter
      const changes: Record<string, any> = {}
      const remove: string[] = []
      for (const k of new Set([...Object.keys(fb), ...Object.keys(fa)])) {
        if (k === 'id' || k === 'updated' || same(fb[k], fa[k])) continue
        if (Array.isArray(fa[k]) && Array.isArray(fc[k]) && (fb[k] === undefined || Array.isArray(fb[k]))) {
          const added = fa[k].filter((x: unknown) => !(fb[k] ?? []).some((y: unknown) => same(x, y)))
          const next = fc[k].filter((x: unknown) => !added.some((y: unknown) => same(x, y)))
          if (next.length !== fc[k].length) {
            if (next.length) changes[k] = next
            else remove.push(k)
          }
          continue
        }
        if (!same(fc[k], fa[k])) continue
        if (fb[k] === undefined) remove.push(k)
        else changes[k] = fb[k]
      }
      const raw = composeNote(Object.keys(changes).length || remove.length ? mergeFrontmatterText(pc.fmText, changes, remove) : pc.fmText, body)
      if (raw !== cur.raw) await v.replaceNote(cur.id, { raw }, cur.version, { silent: true, touchUpdated: false })
    }
    return v.git.commitAll(`${message} (ohne spätere Änderungen)`)
  }
}

export function proposalTitle(op: Operation): string {
  const t = op.note_title ?? op.title ?? ''
  switch (op.op) {
    case 'create_entity':
      return `Neu anlegen: ${op.title} (${op.type})`
    case 'append_block':
      return `Beitrag ergänzen: ${t}`
    case 'add_mention':
      return `Erwähnung: ${t}`
    case 'add_alias':
      return `Alias „${op.alias}“ für ${t}`
    case 'update_property':
      return `${t}: ${op.field} → ${op.to}`
    case 'update_quest':
      return `Quest ${t}: ${op.field} → ${op.to}`
    case 'contradiction':
      return `Widerspruch bei ${t}${op.field ? `: ${op.field}` : ''}`
    case 'merge_entities':
      return `Zusammenführen: ${op.other_title} → ${t}`
    case 'delete':
      return `Löschen: ${t}`
    case 'link_mentions':
      return `Verknüpfen in ${t}: ${(op.links ?? []).join(', ')}`
    case 'edit_note':
      return op.other_id ? `Zusammenführen: ${op.other_title} → ${t}` : op.action === 'reorder' ? `Neu ordnen: ${t}` : `Bearbeiten: ${t}`
  }
  return t
}
