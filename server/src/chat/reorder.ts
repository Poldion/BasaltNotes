/**
 * Notiz neu ordnen: Der Text wird in Bausteine zerlegt (Absätze, Listenpunkte samt Unterpunkten, Tabellen, Code),
 * das LLM liefert nur eine Gliederung aus Baustein-Nummern, zusammengesetzt wird ohne LLM aus den Original-Bausteinen.
 * So bleibt der Wortlaut erhalten; nichts geht verloren (Vergessenes landet unter „Weiteres“).
 *
 * Inhalte aus Bereichen nur für die Spielleitung (verwaltete Bereiche mit visibility="dm", Abschnitte mit „(DM)“ in der
 * Überschrift) bleiben auch danach nur für die Spielleitung: Sie kommen je Abschnitt in einen eigenen DM-Bereich.
 */
import { listBlocks, renderBlock } from '../notes/markdown.js'

export interface Unit {
  id: number
  text: string
  /** Nur für die Spielleitung */
  dm: boolean
  /** Listenpunkt (wird ohne Leerzeile an andere Listenpunkte gereiht) */
  list: boolean
  /** Überschrift, unter der der Baustein stand (Hinweis für das LLM) */
  under: string | null
}

export interface Outline {
  sections: { heading: string; items: number[] }[]
  duplicates?: number[]
}

const LIST_RE = /^\s*([-*+]|\d+[.)])\s+/
const HEADING_RE = /^(#{1,6})\s+(.*)$/
const isDmHeading = (h: string) => /\((DM|SL)\)/i.test(h) || /nur (für )?(den |die )?(DM|SL|Spielleitung)/i.test(h)

/** Text (ohne verwaltete Bereiche) in Bausteine zerlegen */
function splitPlain(text: string, dm: boolean, under: string | null, out: Omit<Unit, 'id'>[]): string | null {
  let heading = under
  let headingDm = false
  const lines = text.split('\n')
  let i = 0
  const push = (t: string, list: boolean) => {
    const s = t.replace(/\s+$/, '')
    if (s.trim()) out.push({ text: s, dm: dm || headingDm, list, under: heading })
  }
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    const h = HEADING_RE.exec(line)
    if (h) {
      heading = h[2].trim()
      headingDm = isDmHeading(heading)
      i++
      continue
    }
    // Codeblock als Ganzes
    if (/^\s*(```|~~~)/.test(line)) {
      const fence = line.trim().slice(0, 3)
      let j = i + 1
      while (j < lines.length && !lines[j].trim().startsWith(fence)) j++
      push(lines.slice(i, Math.min(j + 1, lines.length)).join('\n'), false)
      i = j + 1
      continue
    }
    // Tabelle als Ganzes
    if (line.trim().startsWith('|')) {
      let j = i
      while (j < lines.length && lines[j].trim().startsWith('|')) j++
      push(lines.slice(i, j).join('\n'), false)
      i = j
      continue
    }
    // Listenpunkt mit eingerückten Fortsetzungen/Unterpunkten
    if (LIST_RE.test(line) && !/^\s{2,}/.test(line)) {
      let j = i + 1
      while (j < lines.length && lines[j].trim() && /^\s{2,}\S/.test(lines[j])) j++
      push(lines.slice(i, j).join('\n'), true)
      i = j
      continue
    }
    // Absatz bis zur nächsten Leerzeile, Überschrift oder Liste
    let j = i + 1
    while (j < lines.length && lines[j].trim() && !HEADING_RE.test(lines[j]) && !(LIST_RE.test(lines[j]) && !/^\s{2,}/.test(lines[j]))) j++
    push(lines.slice(i, j).join('\n'), false)
    i = j
  }
  return heading
}

/**
 * Text einer Notiz in Bausteine zerlegen. Die Titelzeile („# Titel“) bleibt außen vor und steht danach wieder oben.
 */
export function splitUnits(body: string, title: string): { titleLine: string | null; units: Unit[] } {
  let rest = body
  let titleLine: string | null = null
  const m = /^\s*#\s+(.+?)\s*(\n|$)/.exec(rest)
  if (m && m[1].trim().toLowerCase() === title.trim().toLowerCase()) {
    titleLine = `# ${m[1].trim()}`
    rest = rest.slice(m[0].length)
  }
  const raw: Omit<Unit, 'id'>[] = []
  let pos = 0
  let under: string | null = null
  for (const b of listBlocks(rest)) {
    under = splitPlain(rest.slice(pos, b.start), false, under, raw)
    const dm = b.attrs.visibility === 'dm'
    splitPlain(b.content, dm, under, raw)
    pos = b.end
  }
  splitPlain(rest.slice(pos), false, under, raw)
  return { titleLine, units: raw.map((u, i) => ({ ...u, id: i + 1 })) }
}

/** Bausteine für das LLM: Nummer, Herkunft, gekürzter Text */
export function presentUnits(units: Unit[], budget: number): string {
  const per = Math.max(80, Math.min(400, Math.floor(budget / Math.max(units.length, 1)) - 30))
  let lastUnder: string | null | undefined
  const out: string[] = []
  for (const u of units) {
    if (u.under !== lastUnder) {
      out.push(`(bisher unter: ${u.under ?? 'Anfang'})`)
      lastUnder = u.under
    }
    const t = u.text.replace(/\s+/g, ' ').trim()
    out.push(`[${u.id}]${u.dm ? ' (nur DM)' : ''} ${t.length > per ? `${t.slice(0, per)}…` : t}`)
  }
  return out.join('\n')
}

/** Inhaltswörter eines Bausteins (ohne Satzzeichen, Markdown und kurze Füllwörter) */
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}+]{2,}/gu) ?? []).filter((w) => !FILLER.has(w)))
}
const FILLER = new Set(['er', 'es', 'sie', 'im', 'in', 'zu', 'an', 'ob', 'he', 'it', 'is', 'of', 'to', 'der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'einen', 'mit', 'von', 'den', 'dem', 'des', 'hat', 'sein', 'seine', 'seinen', 'als', 'auf', 'für', 'nicht', 'the', 'and', 'with'])

/**
 * Steht der Inhalt von `text` schon (fast) vollständig in einer der Zeilen? Für den Kurator: keine Angaben doppelt
 * eintragen, die eine Notiz schon hat. Schwelle 0,85 wie beim Neuordnen.
 */
export function alreadyStated(text: string, lines: string[], threshold = 0.85): boolean {
  const mine = words(text)
  if (!mine.size) return false
  const u: Unit = { id: 0, text, dm: false, list: false, under: null }
  const best = mostSimilar(u, lines.map((l, i) => ({ id: i + 1, text: l, dm: false, list: false, under: null })))
  return !!best && best.coverage >= threshold && mine.size >= 2
}

/** Wie viel vom Inhalt eines Bausteins steckt in einem anderen? (Anteil seiner Wörter) */
function mostSimilar(u: Unit, others: Unit[]): { unit: Unit; coverage: number } | null {
  const mine = words(u.text)
  if (!mine.size) return null
  let best: { unit: Unit; coverage: number } | null = null
  for (const o of others) {
    const theirs = words(o.text)
    let hit = 0
    for (const w of mine) if (theirs.has(w) || [...theirs].some((x) => x.length > 4 && w.length > 4 && (x.startsWith(w.slice(0, 5)) || w.startsWith(x.slice(0, 5))))) hit++
    const coverage = hit / mine.size
    if (!best || coverage > best.coverage) best = { unit: o, coverage }
  }
  return best
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'abschnitt'

/** Bausteine nach der Gliederung zusammensetzen. Gibt den neuen Text und die Zahl verworfener Doppelungen zurück. */
export function assemble(titleLine: string | null, units: Unit[], outline: Outline, leftoverHeading = 'Weiteres'): { body: string; dropped: number; placed: number } {
  const byId = new Map(units.map((u) => [u.id, u]))
  const used = new Set<number>()
  const sections: { heading: string; units: Unit[] }[] = []
  for (const s of outline.sections ?? []) {
    const heading = String(s?.heading ?? '')
      .replace(/^#+\s*/, '')
      .trim()
    const list: Unit[] = []
    for (const raw of Array.isArray(s?.items) ? s.items : []) {
      const id = Number(raw)
      const u = byId.get(id)
      if (!u || used.has(id)) continue
      used.add(id)
      list.push(u)
    }
    if (list.length) sections.push({ heading: heading || leftoverHeading, units: list })
  }
  // Doppelungen nur verwerfen, wenn ihr Inhalt fast vollständig in einem anderen Baustein steht – sonst ginge etwas
  // verloren (das Modell hält gern „ähnlich“ für „gleich“). Solche kommen neben den ähnlichsten Baustein.
  let dropped = 0
  for (const raw of outline.duplicates ?? []) {
    const id = Number(raw)
    const u = byId.get(id)
    if (!u || used.has(id)) continue
    const best = mostSimilar(u, units.filter((x) => x.id !== id && !(outline.duplicates ?? []).map(Number).includes(x.id)))
    // Ein öffentlicher Baustein fällt nie zugunsten eines DM-Bausteins weg – sonst fehlte den Spielern etwas
    if (best && best.coverage >= 0.85 && (u.dm || !best.unit.dm)) {
      used.add(id)
      dropped++
      continue
    }
    const home = best ? sections.find((s) => s.units.some((x) => x.id === best.unit.id)) : null
    if (home) {
      used.add(id)
      home.units.splice(home.units.findIndex((x) => x.id === best!.unit.id) + 1, 0, u)
    }
  }
  const leftovers = units.filter((u) => !used.has(u.id))
  if (leftovers.length) {
    const same = sections.find((s) => s.heading.toLowerCase() === leftoverHeading.toLowerCase())
    if (same) same.units.push(...leftovers)
    else sections.push({ heading: leftoverHeading, units: leftovers })
  }

  const join = (list: Unit[]) => {
    let out = ''
    list.forEach((u, i) => {
      if (i > 0) out += list[i - 1].list && u.list ? '\n' : '\n\n'
      out += u.text
    })
    return out
  }
  const parts: string[] = []
  const keys = new Set<string>()
  const keyOf = (heading: string) => {
    let k = `geordnet-dm-${slug(heading)}`
    for (let n = 2; keys.has(k); n++) k = `geordnet-dm-${slug(heading)}-${n}`
    keys.add(k)
    return k
  }
  if (titleLine) parts.push(titleLine)
  for (const s of sections) {
    const open = s.units.filter((u) => !u.dm)
    const dm = s.units.filter((u) => u.dm)
    const chunk: string[] = [`## ${s.heading}`]
    if (open.length) chunk.push(join(open))
    if (dm.length) chunk.push(renderBlock({ key: keyOf(s.heading), content: join(dm), visibility: 'dm' }))
    parts.push(chunk.join('\n\n'))
  }
  return { body: `${parts.join('\n\n')}\n`, dropped, placed: units.length - dropped }
}
