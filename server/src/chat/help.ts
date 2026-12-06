/**
 * Hilfe im Chat: Fragen zur Bedienung von BasaltNotes, beantwortet aus dem mitgelieferten Handbuch
 * (docs/handbuch.md bzw. docs/manual.md). Wie beim Chat mit den Notizen wird ohne LLM vorausgewählt, welche
 * Abschnitte passen; das Modell formuliert nur die Antwort.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { AppConfig } from '../config.js'
import type { LlmClient } from '../curator/llm.js'
import { ApiError } from '../lib/errors.js'
import type { ChatEvents, ChatTurn } from './chat.js'

export interface HelpSection {
  /** Überschriften-Pfad, z. B. „Single Sign-On (OIDC)“ unter „Benutzer und Rollen“ */
  title: string
  path: string[]
  /** Anker wie auf GitHub (für Links ins Handbuch) */
  anchor: string
  text: string
}

export interface HelpSource {
  title: string
  path: string[]
  anchor: string
  url: string
}

const FILES = { de: 'handbuch.md', en: 'manual.md' } as const
const DOC_URL = 'https://github.com/Poldion/BasaltNotes/blob/main/docs/'

const STOP = new Set(
  (
    'der die das den dem des ein eine einer eines einem einen und oder aber von vom zu zum zur im in ins an am auf aus bei mit nach über unter vor für ' +
    'ist sind war wird werden kann können soll muss gibt es er sie ich du wir mir mich dir dich was wer wie wo wann warum welche welcher welches ' +
    'nicht noch schon auch nur mal denn doch ja so dann da hier dort alle alles etwas mehr sehr bitte man mache machen geht gehen funktioniert ' +
    'the a an and or of to in on at for with from by is are was be can how what where when why which do does i my me you it this that there ' +
    'basaltnotes basalt'
  ).split(/\s+/),
)

/** GitHub-Anker einer Überschrift */
export function anchorOf(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-')
}

export function splitManual(md: string): HelpSection[] {
  const out: HelpSection[] = []
  const stack: string[] = []
  let current: { path: string[]; title: string; lines: string[] } | null = null
  let inCode = false
  const flush = () => {
    if (current) {
      const text = current.lines.join('\n').trim()
      if (text) out.push({ title: current.title, path: current.path, anchor: anchorOf(current.title), text })
    }
  }
  for (const line of md.split('\n')) {
    if (line.startsWith('```')) inCode = !inCode
    const m = !inCode && /^(#{1,4})\s+(.+?)\s*$/.exec(line)
    if (m) {
      flush()
      const level = m[1].length
      stack.length = Math.max(0, level - 1)
      stack[level - 1] = m[2]
      const p = stack.filter(Boolean).slice(1)
      current = { title: m[2], path: p.length ? p : [m[2]], lines: [] }
      continue
    }
    current?.lines.push(line)
  }
  flush()
  return out
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []).filter((w) => !STOP.has(w))
}

/** Grober Wortstamm: Beugungen und Zusammensetzungen finden sich so trotzdem (Kampagne/Kampagnen) */
const stem = (w: string) => (w.length > 6 ? w.slice(0, Math.max(5, w.length - 3)) : w)

const TECH_RE = /\b(api|endpunkt|endpoint|token|curl|webhook|sdk|json|http|rest|openapi|iframe|einbett|embed)/i

export function rankSections(sections: HelpSection[], question: string): { section: HelpSection; score: number }[] {
  const terms = [...new Set(words(question).map(stem))]
  if (!terms.length) return []
  // Seltene Begriffe zählen mehr als solche, die überall vorkommen („Notiz“)
  const lower = sections.map((s) => `${s.path.join(' ')} ${s.text}`.toLowerCase())
  const idf = new Map(terms.map((t) => [t, Math.log(1 + sections.length / (1 + lower.filter((x) => x.includes(t)).length))]))
  // Die API-Referenz nur, wenn nach Technik gefragt wird
  const technical = TECH_RE.test(question)
  return sections
    .map((section) => {
      const head = section.path.join(' ').toLowerCase()
      const body = section.text.toLowerCase()
      let score = 0
      let hits = 0
      for (const t of terms) {
        const inHead = head.includes(t)
        let n = 0
        for (let i = body.indexOf(t); i >= 0 && n < 4; i = body.indexOf(t, i + t.length)) n++
        if (inHead || n) hits += idf.get(t)!
        score += ((inHead ? 6 : 0) + n) * idf.get(t)!
      }
      const weight = terms.reduce((sum, t) => sum + idf.get(t)!, 0)
      // Abschnitte, die mehrere Begriffe der Frage abdecken, zählen deutlich mehr
      score *= 1 + hits / weight
      if (!technical && /^(API|Entwicklung|Development)/.test(section.path[0] ?? '')) score *= 0.25
      // Lange Abschnitte nicht nur wegen ihrer Länge bevorzugen
      score /= 1 + Math.log10(1 + section.text.length / 1500)
      return { section, score }
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
}

export class HelpService {
  private cache = new Map<'de' | 'en', HelpSection[]>()

  constructor(
    private llm: LlmClient,
    private config: AppConfig,
    private docsDir: string | null,
  ) {}

  sections(lang: 'de' | 'en'): HelpSection[] {
    const hit = this.cache.get(lang)
    if (hit) return hit
    if (!this.docsDir) return []
    let md = ''
    try {
      md = fs.readFileSync(path.join(this.docsDir, FILES[lang]), 'utf8')
    } catch {
      return []
    }
    const list = splitManual(md)
    this.cache.set(lang, list)
    return list
  }

  /** Passende Abschnitte, zugeschnitten auf das Budget */
  context(question: string, lang: 'de' | 'en', budget: number): { text: string; sources: HelpSource[] } {
    const ranked = rankSections(this.sections(lang), question)
    const parts: string[] = []
    const sources: HelpSource[] = []
    let used = 0
    for (const { section } of ranked.slice(0, 8)) {
      const head = `## ${section.path.join(' › ')}`
      let text = section.text
      const room = budget - used - head.length - 4
      if (room < 300) break
      if (text.length > room) text = text.slice(0, room).replace(/\n[^\n]*$/, '') + '\n…'
      parts.push(`${head}\n${text}`)
      used += head.length + text.length + 4
      sources.push({ title: section.title, path: section.path, anchor: section.anchor, url: `${DOC_URL}${FILES[lang]}#${section.anchor}` })
    }
    return { text: parts.join('\n\n'), sources }
  }

  private systemPrompt(lang: 'de' | 'en'): string {
    return lang === 'de'
      ? 'Du bist die Hilfe von BasaltNotes, einer selbst gehosteten Notiz-App. Beantworte die Frage zur Bedienung nur anhand der HANDBUCH-Auszüge. ' +
          'Erkläre kurz und konkret, mit den Schritten in der Oberfläche (Menüs, Knöpfe) oder den nötigen Einstellungen. Erfinde keine Funktionen. ' +
          'Steht die Antwort nicht in den Auszügen, sag das ehrlich und nenne, wo im Handbuch man nachsehen kann. Antworte auf Deutsch, in Markdown.'
      : 'You are the help of BasaltNotes, a self-hosted notes app. Answer the question about using it only from the MANUAL excerpts. ' +
          'Explain briefly and concretely, with the steps in the interface (menus, buttons) or the settings needed. Do not invent features. ' +
          'If the answer is not in the excerpts, say so honestly and point to where in the manual to look. Answer in English, in Markdown.'
  }

  async ask(
    question: string,
    lang: 'de' | 'en',
    history: ChatTurn[] = [],
    ev: ChatEvents & { onSources?: (sources: HelpSource[]) => void } = {},
    signal?: AbortSignal,
  ): Promise<{ answer: string; sources: HelpSource[]; llm: boolean }> {
    if (!this.sections(lang).length) throw new ApiError('not_found', 'Das Handbuch ist in dieser Installation nicht vorhanden.')
    const system = this.systemPrompt(lang)
    const hist = history
      .filter((t) => (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' && t.content.trim())
      .slice(-4)
      .map((t) => ({ role: t.role, content: t.content.length > 500 ? t.content.slice(0, 500) + '…' : t.content }))
    const fixed = system.length + hist.reduce((n, t) => n + t.content.length, 0) + question.length + 40
    const cap = this.config.llm.chat_context_chars ?? 6000
    const budget = Math.max(1200, Math.min(cap, await this.llm.inputBudget(fixed, 700, 'chat')))
    // Rückfragen („und wie schalte ich das aus?“) brauchen das Thema der vorigen Frage
    const lastUser = [...hist].reverse().find((t) => t.role === 'user')?.content ?? ''
    const ctx = this.context(`${question} ${question.length < 60 ? lastUser : ''}`, lang, budget)
    ev.onSources?.(ctx.sources)
    if (!ctx.text) {
      const none =
        lang === 'de'
          ? 'Dazu habe ich im Handbuch nichts gefunden. Versuch es mit anderen Begriffen, z. B. dem Namen der Einstellung oder Funktion.'
          : 'I found nothing about that in the manual. Try other words, e.g. the name of the setting or feature.'
      ev.onText?.(none)
      return { answer: none, sources: [], llm: false }
    }
    const label = lang === 'de' ? 'HANDBUCH' : 'MANUAL'
    const qLabel = lang === 'de' ? 'FRAGE' : 'QUESTION'
    const answer = await this.llm.chatText({
      system,
      messages: [...hist, { role: 'user', content: `${label}:\n${ctx.text}\n\n${qLabel}: ${question}` }],
      reserveTokens: 700,
      signal,
      onStart: ev.onStart,
      onText: ev.onText,
      onThinking: ev.onThinking,
    })
    return { answer: answer.trim(), sources: ctx.sources, llm: true }
  }
}
