import type { FastifyReply, FastifyRequest } from 'fastify'
import type { ChatRequest } from '../chat/chat.js'
import { ApiError, invalid, isCancelled } from '../lib/errors.js'
import { requestLang, translateMessage } from '../i18n.js'
import { T, accessOf, vaultFor, visibilityOf, type Register } from './common.js'

const bodySchema = {
  type: 'object',
  required: ['question'],
  properties: {
    question: { type: 'string', minLength: 1, maxLength: 2000 },
    history: { type: 'array', maxItems: 20, items: { type: 'object', properties: { role: { type: 'string', enum: ['user', 'assistant'] }, content: { type: 'string' } } } },
    previous: { type: 'array', maxItems: 10, items: { type: 'string' } },
    focus: { type: 'array', maxItems: 5, items: { type: 'string' } },
    campaign: { type: ['string', 'null'] },
    stream: { type: 'boolean' },
    include_context: { type: 'boolean' },
  },
}

function chatRequest(req: FastifyRequest): ChatRequest {
  const b = req.body as any
  if (!b?.question?.trim()) throw invalid('Frage fehlt.')
  return {
    question: String(b.question),
    history: b.history,
    previous: b.previous,
    focus: b.focus,
    // Spieler-Links sind auf ihre Kampagne beschränkt
    campaign: b.campaign ?? null,
    visibility: visibilityOf(req),
    restriction: accessOf(req, String((req.params as any).vault)),
  }
}

/**
 * Antwort als Server-Sent Events. Hält die Verbindung mit Pings offen, solange das LLM noch hinter dem Kurator
 * wartet, und bricht die Arbeit ab, wenn der Browser die Verbindung schließt.
 */
async function sse(
  req: FastifyRequest,
  reply: FastifyReply,
  corsOrigins: string[],
  run: (send: (event: string, data: unknown) => void, signal: AbortSignal) => Promise<void>,
) {
  const ctrl = new AbortController()
  req.raw.on('close', () => {
    if (!reply.raw.writableEnded) ctrl.abort()
  })
  reply.hijack()
  const res = reply.raw
  const headers: Record<string, string> = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  }
  const origin = req.headers.origin
  if (origin && corsOrigins.includes(origin)) {
    headers['access-control-allow-origin'] = origin
    headers['access-control-allow-credentials'] = 'true'
  }
  res.writeHead(200, headers)
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const ping = setInterval(() => !res.writableEnded && res.write(': ping\n\n'), 15_000)
  try {
    await run(send, ctrl.signal)
  } catch (e) {
    if (!isCancelled(e)) {
      const err = e instanceof ApiError ? e.toJSON().error : { code: 'internal_error', message: (e as Error).message }
      send('error', { ...err, message: translateMessage(err.message, requestLang(req)) })
    }
  } finally {
    clearInterval(ping)
    res.end()
  }
}

export const registerChat: Register = (app, s) => {
  app.post(
    '/vaults/:vault/chat/context',
    { schema: { tags: T.search, summary: 'Chat: nur den Kontext bestimmen, der an das LLM gehen würde (ohne LLM)', body: bodySchema } },
    async (req) => {
      const v = vaultFor(req, s, 'read')
      return s.chat.buildContext(v.id, chatRequest(req))
    },
  )

  app.post(
    '/vaults/:vault/chat',
    {
      schema: {
        tags: T.search,
        summary: 'Mit den Notizen chatten. Passende Einträge werden ohne LLM vorausgewählt; mit "stream": true als Server-Sent Events (context, start, thinking, token, done, error)',
        body: bodySchema,
      },
    },
    async (req, reply) => {
      const v = vaultFor(req, s, 'read')
      const cr = chatRequest(req)
      const b = req.body as any
      const sourcesOf = (c: any) => ({ sources: c.sources, focus: c.focus, chars: c.chars, budget: c.budget, list_types: c.list_types })

      if (!b.stream) {
        const ctrl = new AbortController()
        req.raw.on('close', () => {
          if (!reply.raw.writableEnded) ctrl.abort()
        })
        const r = await s.chat.ask(v.id, cr, {}, ctrl.signal)
        return { answer: r.answer, llm: r.llm, ...sourcesOf(r.context), ...(b.include_context ? { context: r.context.text } : {}) }
      }

      await sse(req, reply, s.config.corsOrigins, async (send, signal) => {
        const r = await s.chat.ask(
          v.id,
          cr,
          {
            onContext: (c) => send('context', { ...sourcesOf(c), ...(b.include_context ? { context: c.text } : {}) }),
            onStart: () => send('start', {}),
            onText: (t) => send('token', { text: t }),
            onThinking: (t) => send('thinking', { text: t }),
          },
          signal,
        )
        send('done', { answer: r.answer, llm: r.llm })
      })
    },
  )

  // ------------------------------------------------------------ Hilfe zu BasaltNotes (aus dem Handbuch)

  app.post(
    '/help/chat',
    {
      schema: {
        tags: T.search,
        summary: 'Fragen zur Bedienung von BasaltNotes, beantwortet aus dem Handbuch {question, history?, stream?}; mit "stream": true als Server-Sent Events (sources, start, thinking, token, done, error)',
        body: { type: 'object', required: ['question'], properties: { question: bodySchema.properties.question, history: bodySchema.properties.history, stream: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      if (!req.principal) throw new ApiError('unauthorized', 'Anmeldung erforderlich.')
      const b = req.body as any
      const question = String(b.question ?? '').trim()
      if (!question) throw invalid('Frage fehlt.')
      const lang = requestLang(req)
      if (!b.stream) {
        const r = await s.help!.ask(question, lang, b.history)
        return r
      }
      await sse(req, reply, s.config.corsOrigins, async (send, signal) => {
        const r = await s.help!.ask(
          question,
          lang,
          b.history,
          {
            onSources: (sources) => send('sources', { sources }),
            onStart: () => send('start', {}),
            onText: (t) => send('token', { text: t }),
            onThinking: (t) => send('thinking', { text: t }),
          },
          signal,
        )
        send('done', { answer: r.answer, llm: r.llm })
      })
    },
  )

  // ------------------------------------------------------------ Notiz über den Chat verbessern

  app.post(
    '/vaults/:vault/chat/edit',
    {
      schema: {
        tags: T.search,
        summary: 'Verbesserung einer Notiz vorschlagen {note_id, instruction, merge_id?, action?: "reorder", replaces?} → Vorschlag mit Diff (noch nicht gespeichert); als Server-Sent Events (start, done, error). merge_id: zweite Notiz, die in note_id aufgeht; replaces: voriger Vorschlag, der nachgebessert wird',
        body: {
          type: 'object',
          required: ['note_id', 'instruction'],
          properties: { note_id: { type: 'string' }, merge_id: { type: ['string', 'null'] }, action: { type: ['string', 'null'], enum: ['reorder', null] }, instruction: { type: 'string', maxLength: 2000 }, replaces: { type: ['string', 'null'] }, stream: { type: 'boolean' } },
        },
      },
    },
    async (req, reply) => {
      const v = vaultFor(req, s, 'write')
      const b = req.body as any
      // Nur ganze Notizen, die dieser Zugang lesen darf (Spieler-Sicht hat hier nichts zu suchen)
      if (visibilityOf(req) === 'players') throw new ApiError('forbidden', 'Fehlende Berechtigung: write.')
      const input = { noteId: String(b.note_id), instruction: String(b.instruction), replaces: b.replaces ?? null, mergeId: b.merge_id ?? null, action: b.action === 'reorder' ? ('reorder' as const) : null, lang: requestLang(req) }
      if (b.stream === false) return s.edit!.propose(v.id, input)
      await sse(req, reply, s.config.corsOrigins, async (send, signal) => {
        send('start', {})
        const r = await s.edit!.propose(v.id, input, signal)
        send('done', r)
      })
    },
  )

  for (const action of ['accept', 'reject'] as const) {
    app.post(
      `/vaults/:vault/chat/edit/:id/${action}`,
      { schema: { tags: T.search, summary: action === 'accept' ? 'Vorschlag aus dem Chat übernehmen (speichert die Notiz)' : 'Vorschlag aus dem Chat verwerfen' } },
      async (req) => {
        const v = vaultFor(req, s, 'write')
        return s.edit!.resolve(v.id, (req.params as any).id, action)
      },
    )
  }
}
