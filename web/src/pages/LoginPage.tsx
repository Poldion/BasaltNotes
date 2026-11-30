import { useEffect, useState } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { api, type Me } from '../lib/api'
import { useApp } from '../lib/state'
import { lang, LANGS, setLang, tr } from '../lib/i18n'
import { appSsoParams, beginSso, finishAppSso, safePath, ssoAvailable, ssoElsewhere } from '../lib/sso'

interface SsoInfo {
  enabled: boolean
  name: string | null
  password_login: 'on' | 'hidden'
  base_url?: string | null
}


export function LoginPage() {
  const { setMe, refreshVaults } = useApp()
  const [username, setUsername] = useState(() => {
    try {
      return localStorage.getItem('basalt:lastUser') ?? ''
    } catch {
      return ''
    }
  })
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()
  const [sso, setSso] = useState<SsoInfo | null>(null)
  const [showPassword, setShowPassword] = useState(() => new URLSearchParams(location.search).has('local'))

  // SSO verfügbar? Fehler vom Rücksprung anzeigen und aus der Adresse nehmen
  useEffect(() => {
    const params0 = new URLSearchParams(location.search)
    // Von einer anderen Adresse hierher gewechselt (ssoElsewhere): Anmeldung gleich weiterführen
    const autoStart = params0.get('sso') === 'start'
    if (ssoAvailable)
      api<SsoInfo>('/auth/oidc')
        .then((info) => {
          setSso(info)
          if (autoStart && info.enabled) void startSso(safePath(params0.get('return_to')) ?? '/', info)
        })
        .catch(() => setSso(null))
    // Rücksprung in die Android-App: Code einlösen
    const fromApp = appSsoParams()
    if (fromApp) {
      history.replaceState(history.state, '', '/login')
      if (fromApp.error) setError(fromApp.error)
      else if (fromApp.code) {
        setBusy(true)
        finishAppSso(fromApp.code)
          .then((r) => signedIn(r.return_to))
          .catch((err) => setError((err as Error).message))
          .finally(() => setBusy(false))
      }
      return
    }
    const params = new URLSearchParams(location.search)
    const ssoError = params.get('sso_error')
    if (ssoError) {
      setError(ssoError)
      params.delete('sso_error')
      const rest = params.toString()
      history.replaceState(history.state, '', `${location.pathname}${rest ? `?${rest}` : ''}`)
    }
  }, [])

  const from = () => {
    const f = (location.state as any)?.from ?? `${location.pathname}${location.search}`
    if (f?.startsWith('/login')) return safePath(new URLSearchParams(location.search).get('return_to')) ?? '/'
    return f && !f.startsWith('/sso') ? f : '/'
  }

  const signedIn = async (target: string) => {
    const me = await api<Me>('/auth/me')
    setMe(me)
    await refreshVaults()
    navigate(target, { replace: true })
  }

  const startSso = async (target = from(), info = sso) => {
    // Falsche Adresse: erst zur Adresse des Servers, dort geht es automatisch weiter
    const elsewhere = ssoElsewhere(info?.base_url, target)
    if (elsewhere) {
      window.location.assign(elsewhere)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await beginSso(target)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      // In der App bleibt die Seite stehen, während der Browser offen ist
      setBusy(false)
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api('/auth/login', { body: { username, password } })
      try {
        localStorage.setItem('basalt:lastUser', username)
      } catch {
        // ignorieren
      }
      // Direkt aufgerufene Seite (z. B. Teilen aus einer anderen App) nach der Anmeldung wieder öffnen
      await signedIn(from())
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const ssoOn = !!sso?.enabled
  // Passwortformular: immer ohne SSO; bei „hidden“ nur auf Wunsch (Notfall-Zugang, auch über /login?local=1)
  const passwordForm = !ssoOn || sso!.password_login !== 'hidden' || showPassword

  return (
    <div className="login">
      <form className="card stack" onSubmit={submit}>
        <div className="row" style={{ gap: 12 }}>
          <img src="/icon.svg" alt="" width={40} height={40} />
          <div>
            <h1 style={{ margin: 0, fontSize: 22 }}>BasaltNotes</h1>
            <div className="small muted">{tr('Notizen · Wiki · KI-Kurator')}</div>
          </div>
        </div>
        {error && <div className="banner danger">{error}</div>}
        {ssoOn && (
          <button type="button" className={`btn${passwordForm ? '' : ' primary'}`} disabled={busy} onClick={() => void startSso()}>
            {tr('Anmelden mit {name}', { name: sso!.name })}
          </button>
        )}
        {ssoOn && passwordForm && <div className="login-or small faint">{tr('oder mit Passwort')}</div>}
        {passwordForm && (
          <>
        <label className="field">
          <span>{tr('Benutzername')}</span>
          <input className="input" autoComplete="username" autoFocus={!username} value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label className="field">
          <span>{tr('Passwort')}</span>
          <input className="input" type="password" autoComplete="current-password" autoFocus={!!username} value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button className="btn primary" disabled={busy || !password || !username}>
          {busy ? tr('Anmelden …') : tr('Anmelden')}
        </button>
        {!ssoOn && (
          <p className="small faint" style={{ margin: 0 }}>
            {tr('Erster Start: Benutzer')}{' '}<code>admin</code>{tr(', Passwort aus')}{' '}<code>ADMIN_PASSWORD</code> {tr('oder aus dem Container-Log. Weitere Konten legt ein Admin unter Einstellungen → Benutzer an.')}
          </p>
        )}
          </>
        )}
        {!passwordForm && (
          <button type="button" className="btn small ghost" style={{ alignSelf: 'center' }} onClick={() => setShowPassword(true)}>
            {tr('Mit Passwort anmelden')}
          </button>
        )}
        <div className="row small" style={{ justifyContent: 'flex-end', gap: 8 }}>
          {LANGS.map((l) => (
            <button key={l.id} type="button" className={`btn small ghost${l.id === lang ? ' primary' : ''}`} onClick={() => l.id !== lang && setLang(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
      </form>
    </div>
  )
}

/** Rücksprung in die App, während man angemeldet ist (z. B. „Mit … verbinden“ in den Einstellungen) */
export function SsoReturn() {
  const { setMe, refreshVaults } = useApp()
  const navigate = useNavigate()
  useEffect(() => {
    const p = appSsoParams()
    if (!p?.code) {
      navigate(p?.error ? `/settings?sso_error=${encodeURIComponent(p.error)}` : '/', { replace: true })
      return
    }
    finishAppSso(p.code)
      .then(async (r) => {
        setMe(await api<Me>('/auth/me'))
        await refreshVaults()
        navigate(r.linked ? `${r.return_to}${r.return_to.includes('?') ? '&' : '?'}sso=linked` : r.return_to, { replace: true })
      })
      .catch((err) => navigate(`/settings?sso_error=${encodeURIComponent((err as Error).message)}`, { replace: true }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return null
}

/** /login, während man schon angemeldet ist (z. B. nach dem Adresswechsel für SSO): zum gewünschten Ziel */
export function LoggedInLogin() {
  const target = safePath(new URLSearchParams(location.search).get('return_to')) ?? '/'
  return <Navigate to={target} replace />
}
