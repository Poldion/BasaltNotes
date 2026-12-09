/**
 * Text einer PDF-Seite in Lesereihenfolge – nach der Lage auf der Seite statt nach der Reihenfolge in der Datei.
 *
 * Formulare wie der offizielle D&D-Charakterbogen zeichnen erst alle Beschriftungen und danach alle eingetragenen
 * Werte. In Dateireihenfolge stünden die Werte ohne Bezug am Ende („Wert Wert Wert … 8 15 14“). Hier wird die Seite
 * rekursiv an Lücken geteilt (XY-Cut): zuerst in Spalten, sonst an der breitesten Zeilenlücke. So bleiben Kästen
 * zusammen, Beschriftung und Wert stehen nebeneinander. Bereiche, deren Einträge über mehrere Spalten auf derselben
 * Grundlinie stehen, gelten als Tabelle und werden zeilenweise mit „ | “ zwischen den Zellen ausgegeben.
 */

interface Box {
  s: string
  x0: number
  x1: number
  y0: number
  y1: number
  h: number
}

interface TextItemLike {
  str?: string
  transform?: number[]
  width?: number
  height?: number
}

type Groups = Box[][] & { widest?: number }

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)] ?? 8
}

/** Einträge nach einer Achse gruppieren; neue Gruppe, wo die Lücke größer als `minGap` ist */
function groupsBy(items: Box[], lo: (b: Box) => number, hi: (b: Box) => number, minGap: number): Groups {
  const groups: Groups = [[]]
  let end = -Infinity
  let widest = 0
  for (const b of [...items].sort((a, c) => lo(a) - lo(c))) {
    const last = groups[groups.length - 1]
    if (last.length && lo(b) - end > minGap) {
      widest = Math.max(widest, lo(b) - end)
      groups.push([])
    }
    groups[groups.length - 1].push(b)
    end = Math.max(end, hi(b))
  }
  groups.widest = widest
  return groups
}

function lineText(line: Box[], h: number): string {
  line.sort((a, b) => a.x0 - b.x0)
  let s = ''
  let prev: Box | null = null
  for (const b of line) {
    // Große Lücke = getrennte Felder nebeneinander („Wache | Paladin“ über „Hintergrund | Klasse“), kleine = Wortabstand,
    // keine = gleiches Wort (z. B. Kapitälchen „C“ + „HARAKTERNAME“)
    if (prev) {
      const gap = b.x0 - prev.x1
      s += gap > h * 1.2 ? ' | ' : gap > h * 0.12 ? ' ' : ''
    }
    s += b.s
    prev = b
  }
  return s.trim()
}

function lines(block: Box[]): string[] {
  const h = median(block.map((b) => b.h))
  return groupsBy(block, (b) => (b.y0 + b.y1) / 2, (b) => (b.y0 + b.y1) / 2, h * 0.45)
    .map((l) => lineText(l, h))
    .filter(Boolean)
}

/** Zeilen über mehrere Spalten, deren Einträge auf derselben Grundlinie stehen: eine Tabelle */
function isTable(rows: Box[][], cols: Box[][]): boolean {
  const colOf = new Map<Box, number>()
  cols.forEach((c, i) => c.forEach((b) => colOf.set(b, i)))
  let aligned = 0
  for (const r of rows) {
    const h = median(r.map((b) => b.h))
    const by = new Map<number, number[]>()
    for (const b of r) {
      const c = colOf.get(b)!
      if (!by.has(c)) by.set(c, [])
      by.get(c)!.push(b.y1)
    }
    if (by.size < 2) continue
    const [first, ...rest] = [...by.values()]
    if (rest.some((ys) => ys.some((y) => first.some((f) => Math.abs(f - y) < h * 0.35)))) aligned++
  }
  return aligned >= Math.max(2, rows.length * 0.6)
}

function asTable(rows: Box[][]): string {
  return rows
    .map((r) => {
      const h = median(r.map((b) => b.h))
      return groupsBy(r, (b) => b.x0, (b) => b.x1, h * 1.2)
        .map((c) => lines(c).join(' '))
        .join(' | ')
    })
    .join('\n')
}

function xyCut(items: Box[], out: string[], depth = 0): void {
  if (!items.length) return
  const h = median(items.map((b) => b.h))
  const rows = groupsBy(items, (b) => b.y0, (b) => b.y1, h * 0.5)
  const cols = groupsBy(items, (b) => b.x0, (b) => b.x1, h * 1.2)
  if (depth > 80 || (rows.length === 1 && cols.length === 1)) {
    out.push(lines(items).join('\n'))
    return
  }
  if (rows.length > 1 && cols.length > 1 && isTable(rows, cols)) {
    out.push(asTable(rows))
    return
  }
  if (cols.length > 1) {
    for (const c of cols) xyCut(c, out, depth + 1)
    return
  }
  // Keine Spalten: nur an der breitesten Lücke teilen – danach können sich in beiden Hälften Spalten zeigen
  let best = 1
  let widest = -Infinity
  for (let i = 1; i < rows.length; i++) {
    const gap = Math.min(...rows[i].map((b) => b.y0)) - Math.max(...rows[i - 1].map((b) => b.y1))
    if (gap > widest) {
      widest = gap
      best = i
    }
  }
  xyCut(rows.slice(0, best).flat(), out, depth + 1)
  xyCut(rows.slice(best).flat(), out, depth + 1)
}

/** Textinhalt einer Seite (pdf.js `getTextContent().items`) in Lesereihenfolge; `pageHeight` aus dem Viewport */
export function layoutPage(items: TextItemLike[], pageHeight: number): string {
  let boxes: Box[] = []
  for (const it of items) {
    const s = it.str ?? ''
    if (!s.trim() || !it.transform) continue
    const t = it.transform
    const h = Math.max(1, Math.hypot(t[2], t[3]) || it.height || 8)
    const x0 = t[4]
    const base = pageHeight - t[5]
    boxes.push({ s, x0, x1: x0 + Math.max(it.width ?? 0, 0.1), y0: base - h, y1: base, h })
  }
  // Vorgedruckte Kästchen-Buchstaben (z. B. K/R/M in jeder Zauberzeile) sind nur Rauschen
  const count = new Map<string, number>()
  for (const b of boxes) if (/^\p{L}$/u.test(b.s.trim())) count.set(b.s.trim(), (count.get(b.s.trim()) ?? 0) + 1)
  boxes = boxes.filter((b) => !((count.get(b.s.trim()) ?? 0) >= 8 && /^\p{L}$/u.test(b.s.trim())))
  const out: string[] = []
  xyCut(boxes, out)
  return out.filter(Boolean).join('\n\n')
}
