import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { api, apiStream, enc } from '../lib/api'
import { useApp } from '../lib/state'
import { DiffView, Spinner, TypeDot } from '../lib/ui'
import { AnswerText } from '../lib/chatAnswer'
import { tr } from '../lib/i18n'

interface Source {
  id: string
  title: string
  type: string
  role: 'focus' | 'mention' | 'related' | 'list' | 'fulltext' | 'timeline'
  reason: string
  aliases?: string[]
  headings?: string[]
}

/** Notizen: Fragen an die Notizen · Hilfe: Fragen zu BasaltNotes (Handbuch) · Bearbeiten: Notiz verbessern lassen */
type Mode = 'notes' | 'help' | 'edit'

interface HelpSource {
  title: string
  path: string[]
  url: string
}

interface MergeInfo {
  other_id: string
  other_title: string
  aliases: string[]
  links: number
  properties: string[]
  mode: 'ai' | 'plain'
}

interface Proposal {
  merge?: MergeInfo
  fields?: { name: string; label: string; value: string }[]
  id: string
  title: string
  note_id: string
  note_title: string
  diff: string
}

interface Msg {
  role: 'user' | 'assistant'
  content: string
  sources?: Source[]
  helpSources?: HelpSource[]
  /** Bearbeiten: Vorschlag und was daraus wurde */
  proposal?: Proposal | null
  proposalState?: 'open' | 'accepted' | 'rejected' | 'superseded'
  focus?: string[]
  context?: string
  chars?: number
  /** searching → waiting (hinter dem Kurator) → reading (LLM liest ein) → streaming → done */
  state?: 'searching' | 'waiting' | 'reading' | 'thinking' | 'streaming' | 'done' | 'error' | 'stopped'
  /** Nachdenken des Modells (falls in den Einstellungen eingeschaltet) */
  thinking?: string
  llm?: boolean
}

const ROLE_LABEL: Record<Source['role'], string> = {
  focus: tr('Hauptthema'),
  mention: tr('Erwähnt in'),
  related: tr('Verknüpft'),
  list: tr('Übersicht'),
  fulltext: tr('Fundstelle'),
  timeline: tr('Verlauf'),
}

const EXAMPLES: Record<Mode, string[]> = {
  notes: [tr('Was weiß ich über …?'), tr('Welche Quests sind offen?'), tr('Was ist in der letzten Session passiert?'), tr('Wo wohnt …?')],
  help: [tr('Wie verlinke ich Notizen?'), tr('Was macht der KI-Kurator?'), tr('Wie teile ich eine Notiz?'), tr('Wie richte ich die Android-App ein?')],
  edit: [tr('Korrigiere Rechtschreibung und Grammatik'), tr('Formuliere verständlicher'), tr('Gliedere den Text mit Zwischenüberschriften'), tr('Ergänze eine kurze Zusammenfassung am Anfang')],
}

const MODES: { id: Mode; label: string }[] = [
  { id: 'notes', label: tr('Notizen') },
  { id: 'help', label: tr('Hilfe') },
  { id: 'edit', label: tr('Bearbeiten') },
]

const storeKey = (vault: string, mode: Mode) => (mode === 'notes' ? `basalt-chat:${vault}` : `basalt-chat:${vault}:${mode}`)

function loadMsgs(key: string): Msg[] {
  try {
    const raw = sessionStorage.getItem(key)
    return raw ? (JSON.parse(raw) as Msg[]).map((m) => (m.state && m.state !== 'done' && m.state !== 'error' ? { ...m, state: 'stopped' } : m)) : []
  } catch {
    return []
  }
}

export function ChatPage() {
  const { vault = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const { me, toast, canWrite, isAreaLimited } = useApp()
  const canEdit = canWrite && !isAreaLimited && !me?.campaign
  const requested = params.get('mode')
  const [mode, setModeState] = useState<Mode>(requested === 'help' || (requested === 'edit' && canEdit) ? requested : 'notes')
  const key = storeKey(vault, mode)
  // Verlauf je Modus; key merkt sich, zu welchem Modus die Nachrichten gehören
  const [log, setLog] = useState<{ key: string; msgs: Msg[] }>(() => ({ key, msgs: loadMsgs(key) }))
  const msgs = log.key === key ? log.msgs : loadMsgs(key)
  const setMsgs = (fn: Msg[] | ((all: Msg[]) => Msg[])) =>
    setLog((l) => {
      const cur = l.key === key ? l.msgs : loadMsgs(key)
      return { key, msgs: typeof fn === 'function' ? fn(cur) : fn }
    })
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [campaigns, setCampaigns] = useState<string[]>([])
  const [campaign, setCampaign] = useState(params.get('campaign') ?? '')
  const [focus, setFocus] = useState<{ id: string; title: string; type: string } | null>(null)
  /** Bearbeiten: zweite Notiz, die in der ersten aufgeht */
  const [merge, setMerge] = useState<{ id: string; title: string; type: string } | null>(null)
  const [pickingMerge, setPickingMerge] = useState(false)
  const ctrl = useRef<AbortController | null>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  /** Mitscrollen nur, solange man unten ist – wer hochscrollt, wird nicht zurückgezogen */
  const follow = useRef(true)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setLog({ key, msgs: loadMsgs(key) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const setMode = (m: Mode) => {
    if (busy) return
    setModeState(m)
    if (m === 'notes') params.delete('mode')
    else params.set('mode', m)
    setParams(params, { replace: true })
    setTimeout(() => inputRef.current?.focus(), 0)
  }

  useEffect(() => {
    api<{ items: { title: string }[] }>(`/vaults/${enc(vault)}/campaigns`)
      .then((r) => setCampaigns(r.items.map((c) => c.title)))
      .catch(() => setCampaigns([]))
  }, [vault])

  // „Fragen zu dieser Notiz“ aus der Notizansicht
  useEffect(() => {
    const id = params.get('focus')
    if (!id) return
    api<{ id: string; title: string; type: string }>(`/vaults/${enc(vault)}/notes/${enc(id)}?fields=title,type`)
      .then((n) => setFocus({ id: n.id, title: n.title, type: n.type }))
      .catch(() => setFocus(null))
    inputRef.current?.focus()
  }, [vault, params])

  // „Mit KI neu ordnen“ aus dem Notizmenü: gleich loslegen, sobald die Notiz geladen ist
  const autoReorder = useRef(params.get('action') === 'reorder')
  useEffect(() => {
    if (!autoReorder.current || !focus || mode !== 'edit' || busy) return
    autoReorder.current = false
    params.delete('action')
    setParams(params, { replace: true })
    void ask('', 'reorder')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, mode])

  useEffect(() => {
    try {
      sessionStorage.setItem(log.key, JSON.stringify(log.msgs.slice(-40)))
    } catch {
      // Speicher voll oder gesperrt
    }
  }, [log])

  // Ende des Verlaufs liegt knapp über dem (klebenden) Eingabefeld, nicht dahinter
  const scrollToEnd = () => {
    const end = endRef.current
    const form = formRef.current
    if (!end) return
    end.style.scrollMarginBottom = `${(form?.offsetHeight ?? 0) + 16}px`
    end.scrollIntoView({ block: 'end' })
  }
  useEffect(() => {
    const end = endRef.current
    if (!end) return
    const container = end.closest('.main')
    const onScroll = () => {
      const formTop = formRef.current?.getBoundingClientRect().top ?? window.innerHeight
      follow.current = end.getBoundingClientRect().top - formTop < 140
    }
    container?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      container?.removeEventListener('scroll', onScroll)
      window.removeEventListener('scroll', onScroll)
    }
  }, [])
  useEffect(() => {
    if (follow.current) scrollToEnd()
  }, [msgs])

  const update = (fn: (m: Msg) => Msg) => setMsgs((all) => [...all.slice(0, -1), fn(all[all.length - 1])])

  // Offener Vorschlag: eine weitere Nachricht bessert ihn nach
  const openProposal = mode === 'edit' ? [...msgs].reverse().find((m) => m.proposal && m.proposalState === 'open')?.proposal ?? null : null

  /** action „reorder“: Notiz neu ordnen; der Text ist dann ein optionales Kriterium („chronologisch“) */
  const ask = async (question: string, action?: 'reorder') => {
    const q = question.trim()
    if ((!q && action !== 'reorder') || busy) return
    if (mode === 'edit' && !focus) return
    const history = msgs.filter((m) => m.content && (m.role === 'user' || m.state === 'done')).map((m) => ({ role: m.role, content: m.content }))
    const previous = [...msgs].reverse().find((m) => m.role === 'assistant' && m.focus?.length)?.focus
    follow.current = true
    const replaces = action ? null : (openProposal?.id ?? null)
    setMsgs((all) => [
      ...all.map((m) => (replaces && m.proposal?.id === replaces ? { ...m, proposalState: 'superseded' as const } : m)),
      { role: 'user', content: action === 'reorder' ? (q ? `${tr('Neu ordnen')}: ${q}` : tr('Neu ordnen')) : q },
      { role: 'assistant', content: '', state: mode === 'edit' ? 'waiting' : 'searching' },
    ])
    setInput('')
    setBusy(true)
    const ac = new AbortController()
    ctrl.current = ac
    const common = (event: string, data: any) => {
      if (event === 'start') update((m) => ({ ...m, state: mode === 'edit' ? 'waiting' : 'reading' }))
      else if (event === 'thinking') update((m) => ({ ...m, thinking: (m.thinking ?? '') + data.text, state: m.content ? m.state : 'thinking' }))
      else if (event === 'token') update((m) => ({ ...m, content: m.content + data.text, state: 'streaming' }))
      else if (event === 'error') update((m) => ({ ...m, content: data.message ?? tr('Fehler'), state: 'error' }))
    }
    try {
      if (mode === 'help') {
        await apiStream(
          '/help/chat',
          { question: q, history, stream: true },
          (event, data) => {
            if (event === 'sources') update((m) => ({ ...m, helpSources: data.sources, state: 'waiting' }))
            else if (event === 'done') update((m) => ({ ...m, content: data.answer || m.content, llm: data.llm, state: 'done' }))
            else common(event, data)
          },
          ac.signal,
        )
        return
      }
      if (mode === 'edit') {
        await apiStream(
          `/vaults/${enc(vault)}/chat/edit`,
          { note_id: focus!.id, merge_id: merge?.id ?? null, action: action ?? null, instruction: q, replaces: action ? null : replaces, stream: true },
          (event, data) => {
            if (event === 'done') update((m) => ({ ...m, content: data.summary, proposal: data.proposal, proposalState: data.proposal ? 'open' : undefined, state: 'done' }))
            else common(event, data)
          },
          ac.signal,
        )
        return
      }
      await apiStream(
        `/vaults/${enc(vault)}/chat`,
        { question: q, history, previous, focus: focus ? [focus.id] : undefined, campaign: campaign || null, stream: true, include_context: true },
        (event, data) => {
          if (event === 'context') update((m) => ({ ...m, sources: data.sources, focus: data.focus, context: data.context, chars: data.chars, state: 'waiting' }))
          else if (event === 'start') update((m) => ({ ...m, state: 'reading' }))
          else if (event === 'thinking') update((m) => ({ ...m, thinking: (m.thinking ?? '') + data.text, state: m.content ? m.state : 'thinking' }))
          else if (event === 'token') update((m) => ({ ...m, content: m.content + data.text, state: 'streaming' }))
          else if (event === 'done') update((m) => ({ ...m, content: data.answer || m.content, llm: data.llm, state: 'done' }))
          else if (event === 'error') update((m) => ({ ...m, content: data.message ?? tr('Fehler'), state: 'error' }))
        },
        ac.signal,
      )
    } catch (e) {
      if (ac.signal.aborted) update((m) => ({ ...m, state: 'stopped' }))
      else {
        update((m) => ({ ...m, content: (e as Error).message, state: 'error' }))
        toast((e as Error).message, 'error')
      }
    } finally {
      setBusy(false)
      ctrl.current = null
    }
  }

  const resolve = async (m: Msg, action: 'accept' | 'reject') => {
    if (!m.proposal) return
    try {
      await api(`/vaults/${enc(vault)}/chat/edit/${enc(m.proposal.id)}/${action}`, { method: 'POST' })
      setMsgs((all) => all.map((x) => (x.proposal?.id === m.proposal!.id ? { ...x, proposalState: action === 'accept' ? 'accepted' : 'rejected' } : x)))
      if (action === 'accept') toast(tr('Änderung gespeichert'), 'success')
      // Die aufgelöste Notiz gibt es danach nicht mehr
      if (action === 'accept' && m.proposal.merge && merge?.id === m.proposal.merge.other_id) setMerge(null)
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }

  // Notiz zum Bearbeiten auswählen
  const [pick, setPick] = useState('')
  const [notes, setNotes] = useState<{ id: string; title: string; type: string }[]>([])
  useEffect(() => {
    if (mode !== 'edit' || (focus && !pickingMerge)) return
    api<{ items: { id: string; title: string; type: string }[] }>(`/vaults/${enc(vault)}/notes?fields=title,type&limit=500&sort=-updated`)
      .then((r) => setNotes(r.items))
      .catch(() => setNotes([]))
  }, [mode, focus, vault, pickingMerge])
  const picks = useMemo(() => {
    const ql = pick.trim().toLowerCase()
    const pool = notes.filter((n) => n.id !== focus?.id)
    return (ql ? pool.filter((n) => n.title.toLowerCase().includes(ql)) : pool).slice(0, 8)
  }, [notes, pick, focus])

  const reset = () => {
    ctrl.current?.abort()
    setMsgs([])
    setFocus(null)
    setMerge(null)
    setPickingMerge(false)
    if (params.get('focus')) {
      params.delete('focus')
      setParams(params, { replace: true })
    }
  }

  const restricted = !!me?.campaign

  return (
    <div className="page chat-page">
      <div className="page-header">
        <h1>{mode === 'help' ? tr('Hilfe zu BasaltNotes') : mode === 'edit' ? tr('Notiz bearbeiten') : tr('Fragen an die Notizen')}</h1>
        <div className="tabs" role="tablist" aria-label={tr('Chat-Modus')}>
          {MODES.filter((m) => m.id !== 'edit' || canEdit).map((m) => (
            <button key={m.id} role="tab" aria-selected={mode === m.id} className={mode === m.id ? 'active' : ''} onClick={() => setMode(m.id)} disabled={busy && mode !== m.id}>
              {m.label}
            </button>
          ))}
        </div>
        {mode === 'notes' && !restricted && campaigns.length > 0 && (
          <select className="input" style={{ width: 'auto' }} value={campaign} onChange={(e) => setCampaign(e.target.value)} aria-label={tr('Kampagne')}>
            <option value="">{tr('Alle Kampagnen')}</option>
            {campaigns.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
        {msgs.length > 0 && (
          <button className="btn small" onClick={reset} disabled={busy}>
            {tr('Neuer Chat')}
          </button>
        )}
      </div>

      <div className="chat-log">
        {msgs.length === 0 && (
          <div className="empty stack" style={{ gap: 10 }}>
            <div>
              {mode === 'help'
                ? tr('Frag, wie etwas in BasaltNotes funktioniert. Die Antwort stützt sich auf das Handbuch; die passenden Abschnitte stehen darunter.')
                : mode === 'edit'
                  ? tr('Sag, was an der Notiz besser werden soll. Du bekommst zuerst einen Vorschlag mit allen Änderungen und entscheidest dann, ob er übernommen wird.')
                  : tr('Stell eine Frage zu deinen Notizen. Passende Einträge werden vorher ohne LLM herausgesucht, nur diese bekommt das Modell zu sehen.')}
            </div>
            <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
              {(mode === 'edit' && merge ? [tr('Führe die beiden zusammen, es ist dieselbe Person')] : EXAMPLES[mode]).map((e) => (
                <button key={e} className="btn small ghost" onClick={() => (setInput(e.replace(' …', ' ')), inputRef.current?.focus())}>
                  {e}
                </button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.role === 'user' ? (
            <div key={i} className="chat-msg user">
              {m.content}
            </div>
          ) : (
            <div key={i} className="chat-msg assistant card">
              {m.state === 'searching' && (
                <div className="row small muted">
                  <Spinner /> {tr('Suche passende Notizen …')}
                </div>
              )}
              {m.state === 'waiting' && (
                <div className="row small muted">
                  <Spinner /> {mode === 'edit' ? tr('Das LLM arbeitet den Vorschlag aus (läuft gerade der Kurator, kommt es danach dran) …') : tr('Warte auf das LLM (läuft gerade der Kurator, kommt die Frage danach dran) …')}
                </div>
              )}
              {m.state === 'reading' && (
                <div className="row small muted">
                  <Spinner /> {tr('Das LLM liest')}{' '}{m.chars ? tr('{x}k Zeichen', { x: Math.round(m.chars / 100) / 10 }) : tr('die Notizen')} {tr('ein …')}
                </div>
              )}
              {m.state === 'thinking' && (
                <div className="row small muted">
                  <Spinner /> {tr('Das LLM denkt nach … (')}{(m.thinking ?? '').length} {tr('Zeichen)')}
                </div>
              )}
              {!!m.thinking && (
                <details className="chat-thinking" open={m.state === 'thinking'}>
                  <summary className="small faint">{tr('Gedanken des Modells ({length} Zeichen)', { length: m.thinking.length })}</summary>
                  <div className="chat-thinking-text">{m.thinking}</div>
                </details>
              )}
              {m.content && <AnswerText text={m.content} sources={m.sources ?? []} vault={vault} />}
              {m.proposal && (
                <div className="stack" style={{ gap: 8, marginTop: 8 }}>
                  {!!m.proposal.fields?.length && (
                    <ul className="small merge-info">
                      <li>{tr('Eigenschaften ergänzt: {list}', { list: m.proposal.fields.map((f) => `${f.label} = ${f.value}`).join(', ') })}</li>
                    </ul>
                  )}
                  {m.proposal.merge && (
                    <ul className="small merge-info">
                      <li>{tr('„{other}“ geht in „{title}“ auf und kommt danach in den Papierkorb.', { other: m.proposal.merge.other_title, title: m.proposal.note_title })}</li>
                      {m.proposal.merge.aliases.length > 0 && <li>{tr('Neue Aliasse für „{title}“: {aliases} – alte Links finden die Notiz weiter.', { title: m.proposal.note_title, aliases: m.proposal.merge.aliases.join(', ') })}</li>}
                      {m.proposal.merge.links > 0 && <li>{tr('{n} Notiz(en) mit Links auf „{other}“ werden auf „{title}“ umgestellt.', { n: m.proposal.merge.links, other: m.proposal.merge.other_title, title: m.proposal.note_title })}</li>}
                      {m.proposal.merge.properties.length > 0 && <li>{tr('Übernommene Eigenschaften: {list}', { list: m.proposal.merge.properties.join(', ') })}</li>}
                      {m.proposal.merge.mode === 'plain' && <li>{tr('Ohne KI: Der Text wird als eigener Abschnitt angehängt.')}</li>}
                    </ul>
                  )}
                  <DiffView diff={m.proposal.diff} />
                  {m.proposalState === 'open' && (
                    <>
                      <div className="row">
                        <button className="btn primary small" onClick={() => void resolve(m, 'accept')}>
                          {tr('Übernehmen')}
                        </button>
                        <button className="btn small" onClick={() => void resolve(m, 'reject')}>
                          {tr('Verwerfen')}
                        </button>
                      </div>
                      <div className="small faint">{tr('Oder schreib unten, was anders sein soll – dann bessere ich den Vorschlag nach.')}</div>
                    </>
                  )}
                  {m.proposalState === 'accepted' && (
                    <div className="small" style={{ color: 'var(--success, var(--accent))' }}>
                      {tr('Übernommen.')}{' '}
                      <Link to={`/${vault}/note/${enc(m.proposal.note_id)}`}>{tr('Notiz öffnen')}</Link>
                    </div>
                  )}
                  {m.proposalState === 'rejected' && <div className="small faint">{tr('Verworfen.')}</div>}
                  {m.proposalState === 'superseded' && <div className="small faint">{tr('Ersetzt durch den nachgebesserten Vorschlag.')}</div>}
                </div>
              )}
              {!!m.helpSources?.length && (
                <details className="chat-sources">
                  <summary className="small muted">{tr('Im Handbuch')}</summary>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                    {m.helpSources.map((s) => (
                      <a key={s.url} href={s.url} target="_blank" rel="noreferrer" className="chip">
                        {s.path.join(' › ')}
                      </a>
                    ))}
                  </div>
                </details>
              )}
              {m.state === 'stopped' && <div className="small faint">{tr('Abgebrochen.')}</div>}
              {m.state === 'error' && <div className="small" style={{ color: 'var(--danger)' }}>{tr('Die Antwort konnte nicht erzeugt werden.')}</div>}
              {!!m.sources?.length && (
                <details className="chat-sources">
                  <summary className="small muted">
                    {m.sources.length} {m.sources.length === 1 ? tr('Quelle') : tr('Quellen')}
                    {m.llm === false ? tr(' · ohne LLM beantwortet') : ''}
                  </summary>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                    {m.sources.map((s) => (
                      <Link key={s.id} to={`/${vault}/note/${enc(s.id)}`} className="chip" title={`${ROLE_LABEL[s.role]}: ${s.reason}`}>
                        <TypeDot type={s.type} /> {s.title}
                        <span className="faint" style={{ marginLeft: 4 }}>
                          {s.role === 'focus' ? '★' : ROLE_LABEL[s.role]}
                        </span>
                      </Link>
                    ))}
                  </div>
                  {m.context && (
                    <details style={{ marginTop: 8 }}>
                      <summary className="small faint">{tr('Was das LLM bekommen hat ({length} Zeichen)', { length: m.context.length })}</summary>
                      <pre className="chat-context">{m.context}</pre>
                    </details>
                  )}
                </details>
              )}
            </div>
          ),
        )}
        <div ref={endRef} />
      </div>

      <form
        ref={formRef}
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault()
          void ask(input)
        }}
      >
        {mode === 'edit' && (!focus || pickingMerge) && (
          <div className="stack" style={{ gap: 6, marginBottom: 6 }}>
            <div className="row">
              <input
                className="input grow"
                placeholder={pickingMerge ? tr('Mit welcher Notiz zusammenführen? Titel eingeben …') : tr('Welche Notiz? Titel eingeben …')}
                value={pick}
                onChange={(e) => setPick(e.target.value)}
                aria-label={tr('Notiz auswählen')}
              />
              {pickingMerge && (
                <button type="button" className="btn small ghost" onClick={() => (setPickingMerge(false), setPick(''))}>
                  {tr('Abbrechen')}
                </button>
              )}
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {picks.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className="chip"
                  style={{ cursor: 'pointer' }}
                  onClick={() => (pickingMerge ? (setMerge(n), setPickingMerge(false)) : setFocus(n), setPick(''), inputRef.current?.focus())}
                >
                  <TypeDot type={n.type} /> {n.title}
                </button>
              ))}
            </div>
          </div>
        )}
        {focus && mode !== 'help' && (
          <div className="row small" style={{ marginBottom: 6 }}>
            <span className="muted">{mode === 'edit' ? tr('Bearbeiten:') : tr('Fragen zu')}</span>
            <span className="chip accent">
              <TypeDot type={focus.type} /> {focus.title}
              <button type="button" className="btn ghost small" style={{ padding: '0 4px', minHeight: 0 }} onClick={() => (setFocus(null), setMerge(null))} aria-label={tr('Fokus entfernen')}>
                ×
              </button>
            </span>
            {mode === 'edit' && !merge && !pickingMerge && (
              <button type="button" className="btn small ghost" onClick={() => setPickingMerge(true)}>
                {tr('+ Zusammenführen mit …')}
              </button>
            )}
            {mode === 'edit' && merge && (
              <>
                <button
                  type="button"
                  className="btn small ghost"
                  title={tr('Tauschen, welche Notiz bleibt')}
                  aria-label={tr('Tauschen, welche Notiz bleibt')}
                  onClick={() => (setFocus(merge), setMerge(focus))}
                >
                  ⇄
                </button>
                <span className="muted">{tr('nimmt auf:')}</span>
                <span className="chip">
                  <TypeDot type={merge.type} /> {merge.title}
                  <button type="button" className="btn ghost small" style={{ padding: '0 4px', minHeight: 0 }} onClick={() => setMerge(null)} aria-label={tr('Zusammenführen abbrechen')}>
                    ×
                  </button>
                </span>
              </>
            )}
          </div>
        )}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <textarea
            ref={inputRef}
            className="input grow"
            rows={2}
            value={input}
            disabled={mode === 'edit' && !focus}
            placeholder={
              mode === 'help'
                ? tr('Frage zu BasaltNotes …')
                : mode === 'edit'
                  ? focus
                    ? openProposal
                      ? tr('Was soll anders sein?')
                      : merge
                        ? tr('Wie sollen „{title}“ und „{other}“ zusammengeführt werden?', { title: focus.title, other: merge.title })
                      : tr('Was soll ich an {title} ändern?', { title: focus.title })
                    : tr('Zuerst oben eine Notiz auswählen')
                  : focus
                    ? tr('Frage zu {title} …', { title: focus.title })
                    : tr('Frage zu deinen Notizen …')
            }
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void ask(input)
              }
            }}
          />
          {busy ? (
            <button type="button" className="btn danger" onClick={() => ctrl.current?.abort()}>
              {tr('Stopp')}
            </button>
          ) : (
            <>
              {mode === 'edit' && focus && !merge && !openProposal && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void ask(input, 'reorder')}
                  title={tr('Ordnet die Notiz neu, ohne den Text zu ändern. Optional oben ein Kriterium eingeben, z. B. „chronologisch“.')}
                >
                  {tr('Neu ordnen')}
                </button>
              )}
              <button type="submit" className="btn primary" disabled={!input.trim() || (mode === 'edit' && !focus)}>
                {mode === 'edit' ? (openProposal ? tr('Nachbessern') : tr('Vorschlagen')) : tr('Fragen')}
              </button>
            </>
          )}
        </div>
        <div className="small faint" style={{ marginTop: 4 }}>
          {mode === 'edit'
            ? tr('Enter sendet. Gespeichert wird erst, wenn du einen Vorschlag übernimmst; jede Änderung lässt sich über die Versionen der Notiz zurückholen.')
            : mode === 'help'
              ? tr('Enter sendet, Umschalt+Enter für eine neue Zeile. Antworten stützen sich auf das Handbuch.')
              : tr('Enter sendet, Umschalt+Enter für eine neue Zeile. Antworten stützen sich nur auf die gefundenen Notizen.')}
        </div>
      </form>
    </div>
  )
}
