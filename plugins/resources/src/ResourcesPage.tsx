import { useCallback, useEffect, useState } from 'react'
import { api, fmtDateTime, qs, relTime, Spinner, tr, useApp } from '@basaltnotes/plugin-sdk/web'

interface Claim {
  id: string
  resource: string
  mode: 'use' | 'lock'
  holder: string
  principal: string
  purpose: string
  created: string
  renewed: string
  expires: string
}
interface Waiter {
  id: string
  resource: string
  mode: 'use' | 'lock'
  holder: string
  principal: string
  purpose: string
  created: string
}
interface HistoryEntry {
  id: number
  at: string
  resource: string
  action: string
  mode: 'use' | 'lock' | null
  holder: string
  purpose: string | null
  note: string | null
}

const ACTIONS: Record<string, string> = {
  claim: 'belegt',
  renew: 'verlängert',
  release: 'freigegeben',
  expire: 'abgelaufen',
  force_release: 'aufgehoben',
  denied: 'abgewiesen',
  wait: 'wartet',
}

/** Restzeit bis zum Ablauf, grob */
function left(expires: string, now: number): string {
  const s = Math.max(0, Math.round((new Date(expires).getTime() - now) / 1000))
  if (s < 90) return tr('{n} s', { n: s })
  const m = Math.round(s / 60)
  if (m < 90) return tr('{n} min', { n: m })
  return tr('{n} h', { n: Math.round(m / 6) / 10 })
}

function ModeChip({ mode }: { mode: 'use' | 'lock' }) {
  return <span className={`chip res-mode ${mode}`}>{mode === 'lock' ? tr('Gesperrt') : tr('In Benutzung')}</span>
}

export function ResourcesPage() {
  const { canWrite, toast } = useApp()
  const [data, setData] = useState<{ claims: Claim[]; waiters: Waiter[]; me: string } | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [now, setNow] = useState(Date.now())
  const [form, setForm] = useState({ resource: '', mode: 'use' as 'use' | 'lock', purpose: '', ttl: 60 })
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const [d, h] = await Promise.all([api<any>('/resources'), api<{ items: HistoryEntry[] }>(`/resources/history${qs({ limit: 50 })}`)])
      setData(d)
      setHistory(h.items)
      setNow(Date.now())
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }, [toast])

  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 10_000)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      clearInterval(t)
      clearInterval(tick)
    }
  }, [load])

  const release = async (c: Claim) => {
    const own = c.principal === data?.me
    if (!own && !confirm(tr('Belegung von {holder} auf „{resource}“ aufheben? Das steht danach im Verlauf.', { holder: c.holder, resource: c.resource }))) return
    try {
      await api(`/resources/claims/${encodeURIComponent(c.id)}/release`, { body: { force: !own } })
      toast(tr('Freigegeben'), 'success')
      void load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }

  const renew = async (c: Claim) => {
    try {
      await api(`/resources/claims/${encodeURIComponent(c.id)}/renew`, { body: { ttl_minutes: 60 } })
      void load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }

  const claim = async () => {
    setBusy(true)
    try {
      await api('/resources/claim', { body: { resource: form.resource, mode: form.mode, purpose: form.purpose, ttl_minutes: form.ttl } })
      toast(form.mode === 'lock' ? tr('Gesperrt') : tr('Als in Benutzung markiert'), 'success')
      setForm({ ...form, resource: '', purpose: '' })
      void load()
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page res-page">
      <div className="page-header">
        <h1>{tr('Ressourcen')}</h1>
      </div>
      <p className="muted small" style={{ marginTop: -8 }}>
        {tr('Woran KI-Agenten (und Menschen) gerade arbeiten. „In Benutzung“ ist ein Hinweis, „Gesperrt“ heißt: bitte nicht anfassen. Jede Belegung läuft von selbst ab, wenn sie nicht verlängert wird.')}
      </p>

      {data === null ? (
        <Spinner />
      ) : (
        <div className="stack" style={{ gap: 16 }}>
          <section className="card stack">
            <div className="card-title" style={{ marginBottom: 0 }}>
              {tr('Gerade belegt')}
            </div>
            {data.claims.length === 0 ? (
              <div className="empty">{tr('Nichts belegt – alles frei.')}</div>
            ) : (
              <div className="list">
                {data.claims.map((c) => (
                  <div key={c.id} className="list-item res-item">
                    <div className="grow stack" style={{ gap: 2, minWidth: 0 }}>
                      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        <span className="mono res-name">{c.resource}</span>
                        <ModeChip mode={c.mode} />
                      </div>
                      <div className="small">{c.purpose}</div>
                      <div className="small muted">
                        {tr('{holder} · seit {since} · läuft ab in {left}', { holder: c.holder, since: relTime(c.created), left: left(c.expires, now) })}
                      </div>
                    </div>
                    {canWrite && (
                      <div className="row" style={{ gap: 6 }}>
                        {c.principal === data.me && (
                          <button className="btn small" onClick={() => void renew(c)} title={tr('Um eine Stunde verlängern')}>
                            {tr('Verlängern')}
                          </button>
                        )}
                        <button className="btn small" onClick={() => void release(c)}>
                          {c.principal === data.me ? tr('Freigeben') : tr('Aufheben')}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {data.waiters.length > 0 && (
              <>
                <div className="card-title" style={{ margin: '8px 0 0' }}>
                  {tr('Warteschlange')}
                </div>
                <ol className="small res-queue">
                  {data.waiters.map((w) => (
                    <li key={w.id}>
                      <span className="mono">{w.resource}</span> – {w.holder} ({w.mode === 'lock' ? tr('will sperren') : tr('will benutzen')}): {w.purpose}
                    </li>
                  ))}
                </ol>
              </>
            )}
          </section>

          {canWrite && (
            <section className="card stack">
              <div className="card-title" style={{ marginBottom: 0 }}>
                {tr('Selbst belegen')}
              </div>
              <p className="small muted" style={{ margin: 0 }}>
                {tr('Damit Agenten wissen, dass du gerade selbst an etwas arbeitest.')}
              </p>
              <div className="res-form">
                <input
                  className="input mono"
                  placeholder={tr('z. B. projekt:BasaltNote oder host:truenas')}
                  value={form.resource}
                  onChange={(e) => setForm({ ...form, resource: e.target.value })}
                />
                <input className="input" placeholder={tr('Wofür?')} value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} />
                <select className="input" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as 'use' | 'lock' })}>
                  <option value="use">{tr('In Benutzung')}</option>
                  <option value="lock">{tr('Gesperrt')}</option>
                </select>
                <select className="input" value={form.ttl} onChange={(e) => setForm({ ...form, ttl: Number(e.target.value) })}>
                  {[30, 60, 120, 240, 480, 1440].map((m) => (
                    <option key={m} value={m}>
                      {m < 60 ? tr('{n} min', { n: m }) : tr('{n} h', { n: m / 60 })}
                    </option>
                  ))}
                </select>
                <button className="btn primary" disabled={busy || !form.resource.trim() || !form.purpose.trim()} onClick={() => void claim()}>
                  {tr('Belegen')}
                </button>
              </div>
            </section>
          )}

          <section className="card stack">
            <div className="card-title" style={{ marginBottom: 0 }}>
              {tr('Verlauf')}
            </div>
            {history.length === 0 ? (
              <div className="empty">{tr('Noch nichts passiert.')}</div>
            ) : (
              <div className="table-wrap">
                <table className="table small">
                  <tbody>
                    {history.map((h) => (
                      <tr key={h.id}>
                        <td className="muted" style={{ whiteSpace: 'nowrap' }} title={fmtDateTime(h.at)}>
                          {relTime(h.at)}
                        </td>
                        <td className="mono">{h.resource}</td>
                        <td>
                          {tr(ACTIONS[h.action] ?? h.action)}
                          {h.mode === 'lock' && h.action !== 'release' && h.action !== 'expire' ? ` (${tr('Sperre')})` : ''}
                        </td>
                        <td>{h.holder}</td>
                        <td className="muted">{[h.purpose, h.note].filter(Boolean).join(' – ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
