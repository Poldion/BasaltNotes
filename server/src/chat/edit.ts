/**
 * Notizen über den Chat verbessern: Das LLM schlägt Änderungen an einzelnen Abschnitten vor, daraus wird ein
 * Vorschlag (Art „edit_note“) mit Vorher/Nachher. Gespeichert wird erst, wenn man ihn übernimmt – über dieselbe
 * Mechanik wie die Vorschläge des Kurators (Versionsgeschichte, rückgängig machbar).
 *
 * Für kleine lokale Modelle gebaut: Das Modell sieht die Notiz in nummerierten Abschnitten und gibt nur die
 * geänderten Abschnitte zurück. Zusammengesetzt wird ohne LLM, so geht nichts verloren, was es nicht anfassen soll.
 */
import { ulid } from 'ulid'
import type { AppConfig } from '../config.js'
import type { Curator } from '../curator/curator.js'
import type { LlmClient } from '../curator/llm.js'
import type { Operation } from '../curator/types.js'
import { mergePlan, proposalTitle } from '../curator/curator.js'
import { Db, json, nowIso } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, invalid, notFound } from '../lib/errors.js'
import { listBlocks, parseNote } from '../notes/markdown.js'
import type { Note } from '../notes/vault.js'
import type { VaultManager } from '../notes/vaults.js'

export interface BodySection {
  /** 1 = Text vor der ersten Überschrift */
  index: number
  /** Überschriftszeile samt #, null beim Anfang */
  heading: string | null
  text: string
  /** Von BasaltNotes verwaltete Bereiche (Kurator, Plugins) – das Modell darf sie nicht ändern */
  protected: boolean
}

interface LlmChange {
  section: number | string
  heading?: string
  text: string
}

interface LlmEdit {
  summary: string
  changes: LlmChange[]
}

export interface MergeInfo {
  other_id: string
  other_title: string
  /** Namen, unter denen die bleibende Notiz künftig auch gefunden wird */
  aliases: string[]
  /** So viele Notizen verlinken auf die aufgelöste – die Links werden umgestellt */
  links: number
  /** Eigenschaften, die übernommen werden */
  properties: string[]
  /** ai: Texte von der KI verbunden · plain: zu lang, Text der anderen Notiz wird angehängt */
  mode: 'ai' | 'plain'
}

export interface EditResult {
  summary: string
  proposal: { id: string; title: string; note_id: string; note_title: string; diff: string; reason: string; merge?: MergeInfo } | null
}

/** Text ohne die von BasaltNotes verwalteten Bereiche (die übernimmt das Zusammenführen unverändert) */
function withoutBlocks(body: string): string {
  let out = body
  for (const b of [...listBlocks(body)].reverse()) out = out.slice(0, b.start) + out.slice(b.end)
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

const PROTECTED_RE = /<!--\s*\/?basalt:block\b/

/** Text in Abschnitte an den Überschriften teilen (Codeblöcke bleiben ganz) */
export function splitBody(body: string): BodySection[] {
  const out: BodySection[] = []
  let cur: { heading: string | null; lines: string[] } = { heading: null, lines: [] }
  let inCode = false
  const push = () => {
    const text = cur.lines.join('\n')
    if (cur.heading !== null || text.trim()) out.push({ index: out.length + 1, heading: cur.heading, text, protected: PROTECTED_RE.test(text) })
  }
  for (const line of body.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inCode = !inCode
    if (!inCode && /^#{1,6}\s+\S/.test(line)) {
      push()
      cur = { heading: line, lines: [] }
      continue
    }
    cur.lines.push(line)
  }
  push()
  return out
}

export function joinBody(sections: BodySection[]): string {
  return sections
    .map((s) => (s.heading === null ? s.text : `${s.heading}\n${s.text}`))
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
}

/** Änderungen des Modells anwenden. Ungültige (unbekannter oder geschützter Abschnitt) fallen weg. */
export function applyChanges(sections: BodySection[], changes: LlmChange[]): { sections: BodySection[]; applied: number } {
  const next = sections.map((s) => ({ ...s }))
  let applied = 0
  const tidy = (t: string) => `${t.replace(/^\n+/, '').replace(/\s+$/, '')}\n`
  for (const c of changes ?? []) {
    if (typeof c?.text !== 'string') continue
    const n = typeof c.section === 'number' ? c.section : /^\d+$/.test(String(c.section).trim()) ? Number(c.section) : NaN
    if (Number.isInteger(n)) {
      const s = next.find((x) => x.index === n)
      if (!s || s.protected) continue
      // Das Modell wiederholt gern die Überschrift im Text – nicht doppelt übernehmen
      let text = c.text
      if (s.heading && text.trimStart().startsWith(s.heading.trim())) text = text.trimStart().slice(s.heading.trim().length)
      const level = s.heading ? (/^#+/.exec(s.heading)?.[0] ?? '##') : null
      if (c.heading && s.heading && c.heading.replace(/^#+\s*/, '').trim()) s.heading = `${level} ${c.heading.replace(/^#+\s*/, '').trim()}`
      s.text = s.heading === null ? tidy(text) : `\n${tidy(text)}`
      applied++
    } else if (String(c.section).toLowerCase().startsWith('neu') || String(c.section).toLowerCase().startsWith('new')) {
      const title = (c.heading ?? '').replace(/^#+\s*/, '').trim()
      if (!title || !c.text.trim()) continue
      const last = next[next.length - 1]
      if (last && !last.text.endsWith('\n')) last.text += '\n'
      next.push({ index: next.length + 1, heading: `## ${title}`, text: `\n${tidy(c.text)}`, protected: false })
      applied++
    }
  }
  return { sections: next, applied }
}

export class EditService {
  constructor(
    private db: Db,
    private vaults: VaultManager,
    private llm: LlmClient,
    private curator: Curator,
    private events: EventBus,
    private config: AppConfig,
  ) {}

  private systemPrompt(lang: 'de' | 'en'): string {
    return [
      'Du hilfst, eine einzelne Notiz zu verbessern. Du bekommst die NOTIZ in nummerierten Abschnitten und einen AUFTRAG.',
      'Ändere nur, was der Auftrag verlangt. Alles andere bleibt wörtlich gleich: Fakten, Wiki-Links [[…]], Listen, Tabellen, Formatierung.',
      'Erfinde keine Fakten; neue Inhalte nur, wenn der Auftrag sie nennt.',
      'Abschnitte mit [geschützt] darfst du nicht ändern. Ausgelassene Abschnitte kennst du nicht – ändere sie nicht.',
      'Antworte nur mit JSON:',
      '{"summary": "1–2 Sätze: was du ändern willst", "changes": [{"section": <Nummer>, "text": "vollständiger neuer Text des Abschnitts, ohne Überschrift"}]}',
      'Für einen neuen Abschnitt: {"section": "neu", "heading": "Überschrift", "text": "…"}. Eine Überschrift umbenennen: "heading" bei der Nummer angeben.',
      'Nicht geänderte Abschnitte lässt du weg. Ist nichts zu ändern oder der Auftrag unklar: "changes": [] und in summary erklären, warum oder was fehlt.',
      lang === 'de' ? 'Schreibe summary auf Deutsch.' : 'Write summary in English.',
      'Der neue Text bleibt in der Sprache der Notiz.',
    ].join('\n')
  }

  private mergePrompt(lang: 'de' | 'en'): string {
    return [
      'Zwei Notizen beschreiben dasselbe und werden zusammengeführt. Du bekommst die NOTIZ, die bleibt (in nummerierten Abschnitten), und die ZWEITE NOTIZ, die in ihr aufgeht.',
      'Übernimm alle Informationen der zweiten Notiz in passende Abschnitte der ersten: bestehende Abschnitte ergänzen oder neu fassen, wo nötig neue Abschnitte anlegen.',
      'Nichts aus beiden Notizen darf verloren gehen; Doppeltes nur einmal. Wiki-Links [[…]], Listen und Fakten bleiben erhalten. Beachte den AUFTRAG.',
      'Abschnitte mit [geschützt] darfst du nicht ändern. Ausgelassene Abschnitte kennst du nicht – ändere sie nicht.',
      'Antworte nur mit JSON:',
      '{"summary": "1–2 Sätze: wie du die Notizen verbindest", "changes": [{"section": <Nummer>, "text": "vollständiger neuer Text des Abschnitts, ohne Überschrift"}]}',
      'Neuer Abschnitt: {"section": "neu", "heading": "Überschrift", "text": "…"}. Überschrift umbenennen: "heading" bei der Nummer angeben.',
      lang === 'de' ? 'Schreibe summary auf Deutsch.' : 'Write summary in English.',
      'Der neue Text bleibt in der Sprache der Notizen.',
    ].join('\n')
  }

  private mergeInfo(v: ReturnType<VaultManager['get']>, keep: Note, other: Note, mode: 'ai' | 'plain'): MergeInfo {
    const plan = mergePlan(keep, other)
    const sources = new Set(v.backlinks(other.id).map((b: { source_id: string }) => b.source_id))
    sources.delete(keep.id)
    return {
      other_id: other.id,
      other_title: other.title,
      aliases: [other.title, ...other.aliases].filter((a) => a && a.toLowerCase() !== keep.title.toLowerCase() && !keep.aliases.some((k) => k.toLowerCase() === a.toLowerCase())),
      links: sources.size,
      properties: Object.keys(plan.frontmatter).filter((k) => k !== 'aliases'),
      mode,
    }
  }

  /** Notiz so zeigen, dass sie ins Budget passt: Abschnitte, die zum Auftrag passen, zuerst ganz */
  private present(sections: BodySection[], instruction: string, budget: number): string {
    const words = (instruction.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).map((w) => w.slice(0, 6))
    const score = (s: BodySection) => words.filter((w) => `${s.heading ?? ''} ${s.text}`.toLowerCase().includes(w)).length + (s.heading && words.some((w) => s.heading!.toLowerCase().includes(w)) ? 3 : 0)
    const order = [...sections].sort((a, b) => score(b) - score(a) || a.index - b.index)
    const shown = new Set<number>()
    let used = 0
    for (const s of order) {
      const len = s.text.length + (s.heading?.length ?? 0) + 20
      if (used + len > budget && shown.size) continue
      shown.add(s.index)
      used += len
    }
    return sections
      .map((s) => {
        const head = `[${s.index}]${s.protected ? ' [geschützt]' : ''} ${s.heading ?? '(Anfang, ohne Überschrift)'}`
        return shown.has(s.index) ? `${head}\n${s.text.trim()}` : `${head}\n[ausgelassen, ${s.text.length} Zeichen]`
      })
      .join('\n\n')
  }

  async propose(
    vaultId: string,
    input: { noteId: string; instruction: string; replaces?: string | null; mergeId?: string | null; lang: 'de' | 'en' },
    signal?: AbortSignal,
  ): Promise<EditResult> {
    const v = this.vaults.get(vaultId)
    const note = v.readNote(input.noteId)
    if (!note) throw notFound('Notiz')
    const instruction = input.instruction.trim()
    if (!instruction) throw invalid('Auftrag fehlt.')
    const parsed = parseNote(note.raw)
    let other: Note | null = null
    if (input.mergeId) {
      if (input.mergeId === note.id) throw invalid('Zum Zusammenführen zwei verschiedene Notizen auswählen.')
      other = v.readNote(input.mergeId)
      if (!other) throw notFound('Notiz')
    }

    // Nachbessern: auf dem vorigen Vorschlag weiterarbeiten, solange die Notiz unverändert ist
    let base = parsed.body
    let earlier: string | null = null
    if (input.replaces) {
      const row = this.db.get<any>("SELECT * FROM proposals WHERE vault = ? AND id = ? AND kind = 'edit_note'", v.id, input.replaces)
      const op = row ? json<Operation>(row.op, {} as Operation) : null
      if (row?.status === 'open' && op?.note_id === note.id && (op.other_id ?? null) === (other?.id ?? null)) {
        if (op.base_version === note.version && typeof op.body === 'string') base = op.body
        earlier = op.instruction ?? null
        this.db.run("UPDATE proposals SET status = 'superseded', resolved = ? WHERE id = ?", nowIso(), row.id)
      }
    }

    const sections = splitBody(base)
    const system = other ? this.mergePrompt(input.lang) : this.systemPrompt(input.lang)
    const cap = Math.max(this.config.llm.chat_context_chars ?? 6000, 6000)
    // Die Antwort enthält ganze Abschnitte – dafür Platz lassen
    const budget = Math.max(1500, Math.min(cap, await this.llm.inputBudget(system.length + instruction.length + 200, 2000, 'chat')))
    const task = earlier ? `${earlier}\nRÜCKMELDUNG ZUM ENTWURF: ${instruction}` : instruction
    const otherText = other ? withoutBlocks(parseNote(other.raw).body) : ''

    // Zusammen zu lang fürs Modell: ohne KI zusammenführen (Text der zweiten Notiz als eigener Abschnitt), statt etwas abzuschneiden
    if (other && base.length + otherText.length > budget) {
      const summary =
        input.lang === 'de'
          ? `Die beiden Notizen sind zusammen zu lang für das Modell. Ich führe sie ohne KI zusammen: Der Text von „${other.title}“ kommt als eigener Abschnitt dazu, nichts wird umgeschrieben.`
          : `Together the two notes are too long for the model. I merge them without AI: the text of “${other.title}” is added as a section of its own, nothing is rewritten.`
      return this.store(v, note, other, base, summary, task, 'plain')
    }

    const user = other
      ? `NOTIZ, DIE BLEIBT: „${note.title}“\n${this.present(sections, `${task} ${otherText}`, Math.max(800, budget - otherText.length))}\n\nZWEITE NOTIZ (geht darin auf): „${other.title}“${other.aliases.length ? ` (auch: ${other.aliases.join(', ')})` : ''}\n${otherText || '(kein eigener Text)'}\n\nAUFTRAG: ${task}`
      : `NOTIZ „${note.title}“:\n${this.present(sections, task, budget)}\n\nAUFTRAG: ${task}`
    const schema = {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        changes: {
          type: 'array',
          items: { type: 'object', properties: { section: { type: ['integer', 'string'] }, heading: { type: 'string' }, text: { type: 'string' } }, required: ['section', 'text'] },
        },
      },
      required: ['summary', 'changes'],
    }
    const out = await this.llm.chatJson<LlmEdit>({ system, user, schema, temperature: 0.2, reserveTokens: 2000, signal })
    const summary = String(out?.summary ?? '').trim()
    const { sections: next, applied } = applyChanges(sections, Array.isArray(out?.changes) ? out.changes : [])
    const body = joinBody(next)
    // Beim Zusammenführen gibt es immer etwas zu tun (Alias, Links, Papierkorb) – auch wenn der Text gleich bleibt
    if (!other && (!applied || body.trim() === parsed.body.trim())) return { summary: summary || (input.lang === 'de' ? 'Ich habe keine Änderung gefunden.' : 'I found nothing to change.'), proposal: null }
    return this.store(v, note, other, body, summary, task, 'ai')
  }

  /** Vorschlag ablegen und mit Vorher/Nachher zurückgeben */
  private store(v: ReturnType<VaultManager['get']>, note: Note, other: Note | null, body: string, summary: string, task: string, mode: 'ai' | 'plain'): EditResult {
    const op: Operation = {
      op: 'edit_note',
      confidence: 1,
      reason: summary,
      note_id: note.id,
      note_title: note.title,
      body,
      base_version: note.version,
      instruction: task,
      ...(other ? { other_id: other.id, other_title: other.title, other_version: other.version, merge_mode: mode } : {}),
    }
    const id = ulid()
    this.db.run(
      'INSERT INTO proposals (id, vault, run_id, campaign, note_id, op, kind, title, reason, confidence, status, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      id,
      v.id,
      null,
      note.campaign ?? null,
      note.id,
      JSON.stringify(op),
      'edit_note',
      proposalTitle(op),
      summary,
      1,
      'open',
      nowIso(),
    )
    this.events.emit('proposal.created', v.id, { proposal_id: id, kind: 'edit_note', title: proposalTitle(op), note_id: note.id })
    return {
      summary,
      proposal: { id, title: proposalTitle(op), note_id: note.id, note_title: note.title, reason: summary, diff: this.curator.diff(v, op), ...(other ? { merge: this.mergeInfo(v, note, other, mode) } : {}) },
    }
  }

  /** Nur Vorschläge aus dem Chat – die anderen bleiben bei der Vorschlagsliste mit Kurator-Recht */
  async resolve(vaultId: string, id: string, action: 'accept' | 'reject') {
    const row = this.db.get<any>('SELECT kind FROM proposals WHERE vault = ? AND id = ?', vaultId, id)
    if (!row) throw notFound('Vorschlag')
    if (row.kind !== 'edit_note') throw new ApiError('forbidden', 'Nur Vorschläge aus dem Chat lassen sich hier übernehmen.')
    return this.curator.resolveProposal(vaultId, id, action)
  }
}
