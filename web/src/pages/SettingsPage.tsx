import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, enc } from '../lib/api'
import { useApp } from '../lib/state'
import { registry, type PluginInfo } from '../lib/plugins'
import { Modal, Spinner, fmtDateTime, relTime, useConfirm } from '../lib/ui'
import { tr } from '../lib/i18n'
import { nativeApp } from '../lib/native'
import { beginSso, ssoAvailable } from '../lib/sso'
import { Icon } from '../components/Icon'

export function SettingsPage() {
  const { isAdmin, features } = useApp()
  // Nach dem Speichern der LLM-Einstellungen den Systemstatus neu laden
  const [rev, setRev] = useState(0)
  useEffect(() => {
    document.title = tr('Einstellungen – BasaltNotes')
  }, [])
  return (
    <div className="page">
      <div className="page-header">
        <h1>{tr('Einstellungen')}</h1>
      </div>
      <div className="stack">
        {nativeApp && <AppCard />}
        <HealthCard key={rev} />
        {isAdmin && <FeaturesCard />}
        {isAdmin && (features.curator || features.chat) && <LlmCard onSaved={() => setRev((r) => r + 1)} />}
        {isAdmin && <PluginsCard />}
        {registry.settings
          .filter((c) => !c.adminOnly || isAdmin)
          .map((c) => (
            <c.component key={`${c.plugin}:${c.id}`} />
          ))}
        {isAdmin && <UsersCard />}
        {isAdmin && <VaultsCard />}
        {isAdmin && <TokensCard />}
        {isAdmin && <WebhooksCard />}
        <PasswordCard />
        <ApiCard />
      </div>
    </div>
  )
}

/** Nur in der Android-App: verbundener Server */
function AppCard() {
  return (
    <section className="card">
      <div className="card-title">{tr('Android-App')}</div>
      <div className="row">
        <span className="grow small muted">
          {nativeApp!.server()} · {tr('App-Version {version}', { version: nativeApp!.version() })}
        </span>
        {nativeApp!.checkUpdates && (
          <button className="btn" onClick={() => nativeApp!.checkUpdates!()}>
            {tr('Nach Updates suchen')}
          </button>
        )}
        <button className="btn" onClick={() => nativeApp!.changeServer()}>
          {tr('Server wechseln')}
        </button>
      </div>
    </section>
  )
}

function HealthCard() {
  const [h, setH] = useState<any | null>(null)
  const load = (refresh = false) =>
    api(`/health${refresh ? '?refresh=1' : ''}`)
      .then(setH)
      .catch(() => setH(null))
  useEffect(() => void load(), [])
  return (
    <section className="card">
      <div className="card-title">
        {tr('System & LLM')}
        <button className="btn small ghost" style={{ marginLeft: 'auto' }} onClick={() => load(true)}>
          {tr('Neu prüfen')}
        </button>
      </div>
      {!h ? (
        <Spinner />
      ) : (
        <div className="grid-2 small">
          <div className="stack" style={{ gap: 4 }}>
            <div>{tr('Version: {version}', { version: h.version })}</div>
            <div>
              {tr('Vaults: {x}', { x: h.index.vaults.map((v: any) => `${v.name} (${v.notes})`).join(', ') })}
            </div>
            <div>
              {tr('Warteschlange: {queued} wartend · {running} laufend · {failed} fehlgeschlagen', { queued: h.queue.queued, running: h.queue.running, failed: h.queue.failed })}
            </div>
          </div>
          {h.llm.enabled === false ? (
            <div className="small muted">{tr('KI-Funktionen sind aus – kein LLM nötig.')}</div>
          ) : (
          <div className="stack" style={{ gap: 4 }}>
            <div>
              LLM: <code>{h.llm.url}</code> <span className={`chip ${h.llm.reachable ? 'ok' : 'danger'}`}>{h.llm.reachable ? tr('erreichbar') : tr('nicht erreichbar')}</span>
            </div>
            <div>{tr('Aktives Modell: {x}', { x: h.llm.model ?? '–' })}</div>
            <div>
              {tr('Kontextgröße:')}{' '}{h.llm.context} {tr('Tokens')}{' '}<span className="faint">({{ config: tr('Konfiguration'), api_ps: '/api/ps', proxy_state: tr('Proxy /admin/state'), api_show: '/api/show', default: tr('Standard') }[h.llm.context_source as string] ?? h.llm.context_source})</span>
            </div>
            {h.llm.error && <div style={{ color: 'var(--danger)' }}>{h.llm.error}</div>}
          </div>
          )}
        </div>
      )}
    </section>
  )
}

interface User {
  id: string
  username: string
  display_name: string | null
  role: string
  vaults: string[] | '*'
  access: Grant[]
  campaign: string | null
  disabled: boolean
  last_login: string | null
  has_password: boolean
  sso_linked: boolean
}

type UserEdit = Partial<User> & { password?: string; isNew?: boolean; grants?: Grant[] }

function UsersCard() {
  const { me, vaults, toast } = useApp()
  // Rollen zur Auswahl (Plugins können welche mitbringen); die älteren „Bearbeiten“ und „Lesen“ sind jetzt Stufen je Notizbuch
  const [accountRoles, setAccountRoles] = useState<string[]>(['admin', 'member'])
  useEffect(() => {
    api<{ roles: { name: string }[] }>('/users')
      .then((r) => setAccountRoles(r.roles.map((x) => x.name).filter((n) => n !== 'editor' && n !== 'viewer')))
      .catch(() => undefined)
  }, [])
  const [items, setItems] = useState<User[] | null>(null)
  const [roles, setRoles] = useState<{ name: string; label: string; scopes: string[] }[]>([])
  const [edit, setEdit] = useState<UserEdit | null>(null)
  const { confirm, el } = useConfirm()
  const load = useCallback(() => {
    api<{ items: User[]; roles: { name: string; label: string; scopes: string[] }[] }>('/users')
      .then((r) => {
        setItems(r.items)
        setRoles(r.roles.map((x) => ({ ...x, label: tr(x.label) })))
      })
      .catch(() => setItems([]))
  }, [])
  useEffect(load, [load])
  const roleLabel = (r: string) => roles.find((x) => x.name === r)?.label ?? r
  const vaultName = (id: string) => (id === '*' ? tr('Alle Notizbücher') : (vaults.find((v) => v.id === id)?.name ?? id))

  const save = async () => {
    if (!edit) return
    const body: Record<string, unknown> = {
      username: edit.username,
      display_name: edit.display_name || null,
      role: edit.role,
      ...(edit.role === 'member' ? { grants: edit.grants ?? [] } : { vaults: edit.vaults ?? '*', campaign: edit.role === 'player' ? edit.campaign || null : null }),
    }
    if (edit.password) body.password = edit.password
    try {
      if (edit.isNew) await api('/users', { body })
      else await api(`/users/${enc(edit.id!)}`, { method: 'PATCH', body })
      toast(edit.isNew ? tr('Benutzer angelegt') : tr('Gespeichert'), 'success')
      setEdit(null)
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const toggle = async (u: User) => {
    try {
      await api(`/users/${enc(u.id)}`, { method: 'PATCH', body: { disabled: !u.disabled } })
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const remove = async (u: User) => {
    if (!(await confirm(<>{tr('Benutzer „{username}“ löschen?', { username: u.username })}</>, { yes: tr('Löschen'), danger: true }))) return
    try {
      await api(`/users/${enc(u.id)}`, { method: 'DELETE' })
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const unlinkSso = async () => {
    if (!edit?.id) return
    const warn = edit.has_password ? null : <p className="small">{tr('Das Konto hat kein Passwort. Setze vorher eins, sonst kann es sich nicht mehr anmelden.')}</p>
    if (!(await confirm(<>{tr('SSO-Verbindung von „{username}“ lösen?', { username: edit.username })}{warn}</>, { yes: tr('Lösen'), danger: true }))) return
    try {
      const u = await api<User>(`/users/${enc(edit.id)}/sso`, { method: 'DELETE' })
      setEdit({ ...edit, sso_linked: u.sso_linked })
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const allVaults = !edit || edit.vaults === '*' || edit.vaults === undefined
  const pwOk = edit ? (edit.isNew ? (edit.password ?? '').length >= 8 : !edit.password || edit.password.length >= 8) : false

  return (
    <section className="card stack" id="users">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Benutzer')}
        <button className="btn small primary" style={{ marginLeft: 'auto' }} onClick={() => setEdit({ isNew: true, role: 'member', grants: [], vaults: '*', username: '', password: '' })}>
          {tr('+ Benutzer')}
        </button>
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        <strong>{tr('Administration')}</strong> {tr('darf alles inkl. Benutzer und Tokens.')}{' '}<strong>{tr('Mitglied')}</strong> {tr('bekommt je Notizbuch eine Rechte-Stufe wie ein Token.')}{accountRoles.includes('player') && (
          <>
            {' '}<strong>{tr('Spieler')}</strong> {tr('sieht nur Inhalte mit')}{' '}<code>{tr('visibility: players')}</code>{tr(', optional nur eine Kampagne.')}
          </>
        )}
      </p>
      {items === null ? (
        <Spinner />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('Benutzer')}</th>
                <th>{tr('Rolle')}</th>
                <th>{tr('Rechte')}</th>
                <th>{tr('Zuletzt angemeldet')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((u) => (
                <tr key={u.id} style={{ opacity: u.disabled ? 0.55 : 1 }}>
                  <td>
                    <strong>{u.display_name || u.username}</strong>
                    <div className="small faint">
                      {u.username}
                      {u.id === me?.user_id && ` ${tr('(du)')}`}
                      {u.sso_linked && (
                        <>
                          {' '}
                          <span className="chip" title={tr('Mit SSO verbunden')}>
                            SSO
                          </span>
                        </>
                      )}
                    </div>
                  </td>
                  <td className="small">
                    <span className={`chip ${u.role === 'admin' ? 'accent' : u.role === 'player' ? 'dm' : ''}`}>{roleLabel(u.role)}</span>
                    {u.disabled && (
                      <div>
                        <span className="chip danger">{tr('gesperrt')}</span>
                      </div>
                    )}
                  </td>
                  <td className="small">
                    {u.access.length ? u.access.map((g) => <div key={g.vault}>{grantSummary(g, vaultName)}</div>) : <span className="faint">{tr('keine')}</span>}
                  </td>
                  <td className="small faint">{u.last_login ? relTime(u.last_login) : tr('nie')}</td>
                  <td>
                    <div className="row" style={{ flexWrap: 'nowrap' }}>
                      <button className="btn small" onClick={() => setEdit({ ...u, password: '', role: u.role === 'editor' || u.role === 'viewer' ? 'member' : u.role, grants: u.access })}>
                        {tr('Bearbeiten')}
                      </button>
                      {u.id !== me?.user_id && (
                        <>
                          <button className="btn small ghost" onClick={() => toggle(u)}>
                            {u.disabled ? tr('Entsperren') : tr('Sperren')}
                          </button>
                          <button className="btn small ghost" onClick={() => remove(u)} aria-label={tr('{username} löschen', { username: u.username })}>
                            <Icon name="trash" />
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <Modal
          title={edit.isNew ? tr('Neuer Benutzer') : tr('Benutzer: {username}', { username: edit.username })}
          onClose={() => setEdit(null)}
          footer={
            <>
              <button className="btn" onClick={() => setEdit(null)}>
                {tr('Abbrechen')}
              </button>
              <button className="btn primary" onClick={save} disabled={!edit.username || !pwOk}>
                {tr('Speichern')}
              </button>
            </>
          }
        >
          <div className="modal-body stack">
            <div className="row" style={{ flexWrap: 'nowrap' }}>
              <label className="field grow">
                <span>{tr('Benutzername')}</span>
                <input className="input" autoComplete="off" value={edit.username ?? ''} onChange={(e) => setEdit({ ...edit, username: e.target.value.trim() })} />
              </label>
              <label className="field grow">
                <span>{tr('Anzeigename')}</span>
                <input className="input" value={edit.display_name ?? ''} onChange={(e) => setEdit({ ...edit, display_name: e.target.value })} />
              </label>
            </div>
            <label className="field">
              <span>{edit.isNew ? tr('Passwort (min. 8 Zeichen)') : tr('Neues Passwort (leer lassen = unverändert)')}</span>
              <input className="input" type="password" autoComplete="new-password" value={edit.password ?? ''} onChange={(e) => setEdit({ ...edit, password: e.target.value })} />
            </label>
            {edit.sso_linked && (
              <div className="row small">
                <span className="chip">SSO</span>
                <span className="muted">{edit.has_password ? tr('Mit SSO verbunden, Passwort ist zusätzlich gesetzt.') : tr('Meldet sich nur über SSO an (kein Passwort).')}</span>
                <button type="button" className="btn small ghost" style={{ marginLeft: 'auto' }} onClick={unlinkSso}>
                  {tr('Verbindung lösen')}
                </button>
              </div>
            )}
            <label className="field">
              <span>{tr('Rolle')}</span>
              <select className="input" value={edit.role} disabled={edit.id === me?.user_id} onChange={(e) => setEdit({ ...edit, role: e.target.value })}>
                {roles.filter((r) => accountRoles.includes(r.name)).map((r) => (
                  <option key={r.name} value={r.name}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>
            {edit.role === 'member' ? (
              <div className="field">
                <span>{tr('Rechte')}</span>
                <GrantEditor value={edit.grants ?? []} onChange={(g) => setEdit({ ...edit, grants: g })} />
              </div>
            ) : (
              <div className="field">
                <span>{tr('Vaults')}</span>
                <div className="row small">
                  <label className="row" style={{ gap: 4 }}>
                    <input type="checkbox" checked={allVaults} onChange={(e) => setEdit({ ...edit, vaults: e.target.checked ? '*' : [] })} /> {tr('alle')}
                  </label>
                  {!allVaults &&
                    vaults.map((v) => {
                      const list = (edit.vaults as string[]) ?? []
                      return (
                        <label key={v.id} className="row" style={{ gap: 4 }}>
                          <input type="checkbox" checked={list.includes(v.id)} onChange={(e) => setEdit({ ...edit, vaults: e.target.checked ? [...list, v.id] : list.filter((x) => x !== v.id) })} /> {v.name}
                        </label>
                      )
                    })}
                </div>
              </div>
            )}
            {edit.role === 'player' && (
              <label className="field">
                <span>{tr('Nur Kampagne (optional)')}</span>
                <input className="input" placeholder={tr('z. B. Fluch des Strahd')} value={edit.campaign ?? ''} onChange={(e) => setEdit({ ...edit, campaign: e.target.value })} />
              </label>
            )}
          </div>
        </Modal>
      )}
      {el}
    </section>
  )
}

interface PresetInfo {
  id: string
  label: string
  description: string | null
  example: { name: string; description: string | null } | null
}

function VaultsCard() {
  const { vaults, refreshVaults, toast } = useApp()
  const [name, setName] = useState('')
  const [preset, setPreset] = useState('notes')
  const [presets, setPresets] = useState<PresetInfo[]>([])
  useEffect(() => {
    api<{ items: PresetInfo[] }>('/presets').then((r) => setPresets(r.items)).catch(() => undefined)
  }, [])
  const presetLabel = (id: string) => {
    const label = presets.find((p) => p.id === id)?.label
    return label ? tr(label) : id
  }
  const navigate = useNavigate()
  useEffect(() => {
    if (location.hash === '#vaults') document.getElementById('vaults')?.scrollIntoView()
  }, [])
  const create = async () => {
    try {
      const v = await api<{ id: string }>('/vaults', { body: { name, preset } })
      await refreshVaults()
      navigate(`/${v.id}`)
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const createExample = async () => {
    try {
      const v = await api<{ id: string }>('/vaults/example', { method: 'POST' })
      await refreshVaults()
      navigate(`/${v.id}`)
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  return (
    <section className="card stack" id="vaults">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Vaults')}
      </div>
      <div className="list">
        {vaults.map((v) => (
          <div key={v.id} className="list-item">
            <strong>{v.name}</strong>
            <span className="chip">{presetLabel(v.preset)}</span>
            <span className="grow small faint">
              {v.note_count} {tr('Notizen · Ordner')}{' '}<code>vaults/{v.id}</code>
            </span>
            <button className="btn small" onClick={() => navigate(`/${v.id}/settings`)}>
              {tr('Einstellungen')}
            </button>
          </div>
        ))}
      </div>
      <div className="row">
        <input className="input" style={{ maxWidth: 260 }} placeholder={tr('Name des neuen Vaults')} value={name} onChange={(e) => setName(e.target.value)} />
        <select className="input" style={{ width: 'auto' }} value={preset} onChange={(e) => setPreset(e.target.value)}>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {tr(p.label)}
              {p.description ? ` – ${tr(p.description)}` : ''}
            </option>
          ))}
        </select>
        <button className="btn primary" disabled={!name.trim()} onClick={create}>
          {tr('Vault anlegen')}
        </button>
        <span className="grow" />
        {presets.some((p) => p.example) && (
          <button className="btn small" onClick={createExample}>
            {tr('Beispiel-Vault anlegen')}
          </button>
        )}
      </div>
    </section>
  )
}

function TokensCard() {
  const { vaults, toast } = useApp()
  const [items, setItems] = useState<any[] | null>(null)
  const [name, setName] = useState('')
  const [expires, setExpires] = useState('')
  const [created, setCreated] = useState<string | null>(null)
  const [grantsCreate, setGrantsCreate] = useState(false)
  const [grants, setGrants] = useState<Grant[]>([])
  const [editing, setEditing] = useState<{ id: string; name: string; grants: Grant[]; create_vault: boolean; expires: string } | null>(null)
  const { confirm, el } = useConfirm()
  const vaultName = (id: string) => (id === '*' ? tr('Alle Notizbücher') : (vaults.find((v) => v.id === id)?.name ?? id))
  const load = useCallback(() => {
    api<{ items: any[] }>('/tokens')
      .then((r) => setItems(r.items))
      .catch(() => setItems([]))
  }, [])
  useEffect(load, [load])
  const create = async () => {
    try {
      const exp = expires ? new Date(expires).toISOString() : null
      const r = await api<{ token: string }>('/tokens', {
        body: { name, grants, scopes: grantsCreate ? ['create_vault'] : [], expires: exp },
      })
      setCreated(r.token)
      setName('')
      setGrants([])
      setGrantsCreate(false)
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const saveGrants = async () => {
    if (!editing) return
    try {
      await api(`/tokens/${enc(editing.id)}`, { method: 'PATCH', body: { name: editing.name, grants: editing.grants, create_vault: editing.create_vault, expires: editing.expires ? new Date(editing.expires).toISOString() : null } })
      toast(tr('Rechte gespeichert'), 'success')
      setEditing(null)
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const revoke = async (t: any) => {
    if (!(await confirm(<>{tr('Token „{name}“ widerrufen? Apps mit diesem Token verlieren sofort den Zugriff.', { name: t.name })}</>, { yes: tr('Widerrufen'), danger: true }))) return
    await api(`/tokens/${enc(t.id)}`, { method: 'DELETE' })
    load()
  }
  return (
    <section className="card stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('API-Tokens')}
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        {tr('Für andere Apps:')}{' '}<code>{tr('Authorization: Bearer <token>')}</code>{tr('. Ein Token bekommt je Notizbuch eine Rechte-Stufe, optional nur für eine Kampagne, bestimmte Typen oder Ordner. Die Rechte lassen sich jederzeit ändern, der Token-Wert bleibt gleich.')}
      </p>
      {items === null ? (
        <Spinner />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{tr('Name')}</th>
                <th>{tr('Rechte')}</th>
                <th>{tr('Zuletzt benutzt')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((t) => (
                <tr key={t.id}>
                  <td>
                    {t.name}
                    {t.kind !== 'api' && <span className="chip" style={{ marginLeft: 6 }}>{t.kind}</span>}
                    {t.visibility === 'players' && <span className="chip dm" style={{ marginLeft: 6 }}>{tr('Spieler-Sicht')}</span>}
                    {t.expires && <div className="small faint">{tr('läuft ab {x}', { x: fmtDateTime(t.expires) })}</div>}
                  </td>
                  <td className="small">
                    {t.access.map((g: Grant) => <div key={g.vault}>{grantSummary(g, vaultName)}</div>)}
                    {t.create_vault && <div>{tr('Darf eigene Vaults anlegen')}</div>}
                    {t.owned_vaults?.length > 0 && <div>{tr('Eigene Vaults: {list}', { list: t.owned_vaults.map(vaultName).join(', ') })}</div>}
                  </td>
                  <td className="small faint">{t.last_used ? relTime(t.last_used) : tr('nie')}</td>
                  <td>
                    <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                      {t.kind === 'api' && (
                        <button className="btn small" onClick={() => setEditing({ id: t.id, name: t.name, grants: t.access, create_vault: t.create_vault, expires: t.expires ? t.expires.slice(0, 10) : '' })}>
                          {tr('Rechte')}
                        </button>
                      )}
                      <button className="btn small danger" onClick={() => revoke(t)}>
                        {tr('Widerrufen')}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="stack" style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
        <div className="row">
          <input className="input" style={{ maxWidth: 260 }} placeholder={tr('Name, z. B. WhisperNotes')} value={name} onChange={(e) => setName(e.target.value)} />
          <label className="row small">
            {tr('Läuft ab')}{' '}<input className="input" type="date" style={{ width: 'auto' }} value={expires} onChange={(e) => setExpires(e.target.value)} />
          </label>
        </div>
        <GrantEditor value={grants} onChange={setGrants} />
        <label className="row small" style={{ gap: 4 }}>
          <input type="checkbox" checked={grantsCreate} onChange={(e) => setGrantsCreate(e.target.checked)} /> {tr('Darf eigene Vaults anlegen')}
        </label>
        <div>
          <button className="btn primary" disabled={!name.trim() || (!grants.length && !grantsCreate)} onClick={create}>
            {tr('Token erstellen')}
          </button>
        </div>
      </div>
      {editing && (
        <Modal
          title={tr('Rechte: {name}', { name: editing.name })}
          onClose={() => setEditing(null)}
          footer={
            <>
              <button className="btn" onClick={() => setEditing(null)}>
                {tr('Abbrechen')}
              </button>
              <button className="btn primary" disabled={!editing.name.trim() || (!editing.grants.length && !editing.create_vault)} onClick={saveGrants}>
                {tr('Speichern')}
              </button>
            </>
          }
        >
          <div className="modal-body stack">
            <div className="small muted">{tr('Der Token-Wert bleibt gleich – die App muss nicht neu eingerichtet werden.')}</div>
            <div className="row">
              <input className="input" style={{ maxWidth: 260 }} aria-label={tr('Name')} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
              <label className="row small">
                {tr('Läuft ab')}{' '}<input className="input" type="date" style={{ width: 'auto' }} value={editing.expires} onChange={(e) => setEditing({ ...editing, expires: e.target.value })} />
              </label>
            </div>
            <GrantEditor value={editing.grants} onChange={(g) => setEditing({ ...editing, grants: g })} />
            <label className="row small" style={{ gap: 4 }}>
              <input type="checkbox" checked={editing.create_vault} onChange={(e) => setEditing({ ...editing, create_vault: e.target.checked })} /> {tr('Darf eigene Vaults anlegen')}
            </label>
          </div>
        </Modal>
      )}
      {created && (
        <Modal title={tr('Neues Token')} onClose={() => setCreated(null)} footer={<button className="btn primary" onClick={() => void navigator.clipboard.writeText(created).then(() => toast(tr('Kopiert')))}>{tr('Kopieren')}</button>}>
          <div className="modal-body stack">
            <div className="banner">{tr('Das Token wird nur jetzt angezeigt. Bitte sicher aufbewahren.')}</div>
            <input className="input mono" readOnly value={created} onFocus={(e) => e.target.select()} />
          </div>
        </Modal>
      )}
      {el}
    </section>
  )
}

function WebhooksCard() {
  const { vaults, toast } = useApp()
  const [items, setItems] = useState<any[] | null>(null)
  const [events, setEvents] = useState<string[]>([])
  const [url, setUrl] = useState('')
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [vaultSel, setVaultSel] = useState('')
  const [secret, setSecret] = useState<string | null>(null)
  const load = useCallback(() => {
    api<{ items: any[]; events: string[] }>('/webhooks')
      .then((r) => {
        setItems(r.items)
        setEvents(r.events)
      })
      .catch(() => setItems([]))
  }, [])
  useEffect(load, [load])
  const create = async () => {
    try {
      const r = await api<{ secret: string }>('/webhooks', { body: { url, events: sel.size ? [...sel] : ['*'], vaults: vaultSel ? [vaultSel] : ['*'] } })
      setSecret(r.secret)
      setUrl('')
      load()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  return (
    <section className="card stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Webhooks')}
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        {tr('Signiert mit')}{' '}<code>{tr('X-Basalt-Signature: sha256=HMAC(secret, body)')}</code>{tr('. Fehlgeschlagene Zustellungen werden mit Backoff wiederholt.')}
      </p>
      {items?.map((w) => (
        <details key={w.id} className="card" style={{ padding: 10 }}>
          <summary className="row" style={{ cursor: 'pointer' }}>
            <code className="grow">{w.url}</code>
            <span className="small faint">{w.events.join(', ')}</span>
            <button
              className="btn small danger"
              onClick={async (e) => {
                e.preventDefault()
                await api(`/webhooks/${enc(w.id)}`, { method: 'DELETE' })
                load()
              }}
            >
              {tr('Löschen')}
            </button>
          </summary>
          <table className="table small" style={{ marginTop: 8 }}>
            <tbody>
              {w.deliveries.map((d: any) => (
                <tr key={d.id}>
                  <td>{d.event}</td>
                  <td>
                    <span className={`chip ${d.status === 'delivered' ? 'ok' : d.status === 'failed' ? 'danger' : 'warn'}`}>{d.status}</span>
                  </td>
                  <td>{d.response_code ?? '–'}</td>
                  <td>{d.attempts} {tr('Versuch(e)')}</td>
                  <td className="faint">{d.error ?? ''}</td>
                  <td className="faint">{relTime(d.created)}</td>
                </tr>
              ))}
              {!w.deliveries.length && (
                <tr>
                  <td className="faint">{tr('Noch keine Zustellungen.')}</td>
                </tr>
              )}
            </tbody>
          </table>
        </details>
      ))}
      <div className="row">
        <input className="input" style={{ maxWidth: 360 }} placeholder="https://panel.home/api/basalt-hook" value={url} onChange={(e) => setUrl(e.target.value)} />
        <select className="input" style={{ width: 'auto' }} value={vaultSel} onChange={(e) => setVaultSel(e.target.value)}>
          <option value="">{tr('Alle Vaults')}</option>
          {vaults.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
        <button className="btn primary" disabled={!url} onClick={create}>
          {tr('Webhook anlegen')}
        </button>
      </div>
      <div className="row small">
        <span className="muted">{tr('Ereignisse (leer = alle):')}</span>
        {events.map((e) => (
          <label key={e} className="row" style={{ gap: 4 }}>
            <input
              type="checkbox"
              checked={sel.has(e)}
              onChange={() =>
                setSel((s) => {
                  const n = new Set(s)
                  if (n.has(e)) n.delete(e)
                  else n.add(e)
                  return n
                })
              }
            />
            {e}
          </label>
        ))}
      </div>
      {secret && (
        <Modal title="Webhook-Secret" onClose={() => setSecret(null)}>
          <div className="modal-body stack">
            <div className="banner">{tr('Das Secret wird nur jetzt angezeigt.')}</div>
            <input className="input mono" readOnly value={secret} onFocus={(e) => e.target.select()} />
          </div>
        </Modal>
      )}
    </section>
  )
}

interface Account {
  has_password: boolean
  sso_linked: boolean
  sso: { name: string; base_url?: string } | null
}

/** Eigenes Konto: SSO verbinden/lösen und Passwort ändern */
function PasswordCard() {
  const { me, toast } = useApp()
  const [cur, setCur] = useState('')
  const [next, setNext] = useState('')
  const [account, setAccount] = useState<Account | null>(null)
  const { confirm, el } = useConfirm()
  const userId = me?.user_id
  useEffect(() => {
    if (!userId) return
    api<Account>('/auth/account').then(setAccount).catch(() => setAccount(null))
    // Rücksprung vom Verbinden
    const params = new URLSearchParams(location.search)
    const done = params.get('sso') === 'linked'
    const err = params.get('sso_error')
    if (done) toast(tr('Mit SSO verbunden'), 'success')
    if (err) toast(err, 'error')
    if (done || err) {
      params.delete('sso')
      params.delete('sso_error')
      const rest = params.toString()
      history.replaceState(history.state, '', `${location.pathname}${rest ? `?${rest}` : ''}`)
    }
  }, [userId])
  if (!userId) return null
  const link = async () => {
    // Verbinden geht nur unter der Adresse des Servers (dort muss man angemeldet sein)
    if (!nativeApp && account?.sso?.base_url && account.sso.base_url !== location.origin) {
      window.location.assign(`${account.sso.base_url}/settings`)
      return
    }
    try {
      await beginSso('/settings', true)
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const unlink = async () => {
    if (!account?.sso || !(await confirm(<>{tr('Verbindung mit {name} lösen? Danach meldest du dich nur noch mit Passwort an.', { name: account.sso.name })}</>, { yes: tr('Lösen'), danger: true }))) return
    try {
      const r = await api<{ sso_linked: boolean }>('/auth/oidc/link', { method: 'DELETE' })
      setAccount({ ...account, sso_linked: r.sso_linked })
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const save = async () => {
    try {
      await api('/auth/password', { body: { current: cur, new: next } })
      toast(tr('Passwort geändert'), 'success')
      setCur('')
      setNext('')
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const ssoCard = account?.sso && ssoAvailable && (
    <section className="card stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Anmeldung über {name}', { name: account.sso.name })}
      </div>
      <div className="row">
        <span className="small muted grow">
          {account.sso_linked
            ? account.has_password
              ? tr('Dein Konto ist verbunden. Du kannst dich mit {name} oder mit Passwort anmelden.', { name: account.sso.name })
              : tr('Dein Konto meldet sich nur über {name} an.', { name: account.sso.name })
            : tr('Verbinde dein Konto, um dich künftig mit {name} anzumelden.', { name: account.sso.name })}
        </span>
        {account.sso_linked ? (
          account.has_password && (
            <button className="btn small ghost" onClick={unlink}>
              {tr('Verbindung lösen')}
            </button>
          )
        ) : (
          <button className="btn small primary" onClick={link}>
            {tr('Mit {name} verbinden', { name: account.sso.name })}
          </button>
        )}
      </div>
      {el}
    </section>
  )
  // Konten ohne Passwort (nur SSO) haben nichts zu ändern
  if (account && !account.has_password) return ssoCard || null
  return (
    <>
    {ssoCard}
    <section className="card stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Passwort ändern')}
      </div>
      <div className="row">
        <input className="input" style={{ maxWidth: 220 }} type="password" placeholder={tr('Aktuelles Passwort')} autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
        <input className="input" style={{ maxWidth: 220 }} type="password" placeholder={tr('Neues Passwort (min. 8)')} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        <button className="btn primary" disabled={!cur || next.length < 8} onClick={save}>
          {tr('Ändern')}
        </button>
      </div>
    </section>
    </>
  )
}

function ApiCard() {
  return (
    <section className="card small stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Schnittstellen')}
      </div>
      <div>
        REST-API: <code>/api/v1</code> {tr('· OpenAPI:')}{' '}<a href="/api/v1/openapi.json">/api/v1/openapi.json</a> {tr('· Live-Ereignisse:')}{' '}<code>/api/v1/events?vault=…</code>
      </div>
      <div>
        {tr('Einbettungen:')}{' '}<code>/embed/&lt;vault&gt;/note/&lt;id&gt;?mode=view|edit</code>, <code>/embed/&lt;vault&gt;/campaign/&lt;kampagne&gt;</code>, <code>/embed/&lt;vault&gt;/search</code>, <code>/embed/&lt;vault&gt;/proposals</code>, <code>/embed/&lt;vault&gt;/graph</code> {tr('– Parameter')}{' '}<code>{tr('theme')}</code>, <code>{tr('visibility')}</code>, <code>links=parent</code>.
      </div>
      <div>
        {tr('Tastenkürzel:')}{' '}<kbd>{tr('Strg')}</kbd>+<kbd>O</kbd> {tr('Schnellöffner ·')}{' '}<kbd>{tr('Strg')}</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> {tr('Suche ·')}{' '}<kbd>{tr('Alt')}</kbd>+<kbd>N</kbd> {tr('neue Notiz ·')}{' '}<kbd>{tr('Strg')}</kbd>+<kbd>S</kbd> {tr('speichern ·')}{' '}<kbd>{tr('Strg')}</kbd>{tr('+Klick auf Link öffnen ·')}{' '}<kbd>{tr('Strg')}</kbd>+<kbd>K</kbd> {tr('Wiki-Link')}
      </div>
    </section>
  )
}

interface LlmModel {
  name: string
  size: number | null
  parameter_size: string | null
  quantization: string | null
  loaded: boolean
}

type ThinkMode = 'off' | 'on' | 'low' | 'medium' | 'high' | 'unlimited'

const THINK_OPTIONS: [ThinkMode, string][] = [
  ['off', tr('Aus (schnell)')],
  ['on', tr('An')],
  ['low', tr('Niedrig')],
  ['medium', tr('Mittel')],
  ['high', tr('Hoch (langsam)')],
  ['unlimited', tr('Unbegrenzt (nur Zeitlimit)')],
]

interface LlmSettings {
  url: string
  model: string | null
  num_ctx: number | null
  think_chat: ThinkMode
  think_curator: ThinkMode
  think_limit_min: number
  override: { url?: string; model?: string; num_ctx?: number } | null
  env: { url: string | null; model: string | null; num_ctx: number | null; think_chat: string | null; think_curator: string | null }
}

/** LLM-Server und Modell wählen – gilt sofort, ohne Neustart */
export function LlmCard({ onSaved }: { onSaved: () => void }) {
  const { toast } = useApp()
  const { confirm, el } = useConfirm()
  const [cfg, setCfg] = useState<LlmSettings | null>(null)
  const [url, setUrl] = useState('')
  const [model, setModel] = useState('')
  const [ctx, setCtx] = useState('')
  const [thinkChat, setThinkChat] = useState<ThinkMode>('off')
  const [thinkCurator, setThinkCurator] = useState<ThinkMode>('off')
  const [thinkLimit, setThinkLimit] = useState('15')
  const [models, setModels] = useState<LlmModel[] | null>(null)
  const [testing, setTesting] = useState(false)
  const [testError, setTestError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const apply = (c: LlmSettings) => {
    setCfg(c)
    setUrl(c.url)
    setModel(c.model ?? '')
    setCtx(c.num_ctx ? String(c.num_ctx) : '')
    setThinkChat(c.think_chat ?? 'off')
    setThinkCurator(c.think_curator ?? 'off')
    setThinkLimit(String(c.think_limit_min ?? 15))
  }

  const test = async (u = url) => {
    setTesting(true)
    setTestError(null)
    try {
      const r = await api<{ models: LlmModel[] }>(`/system/llm/models?url=${enc(u.trim())}`)
      setModels(r.models)
    } catch (e) {
      setModels(null)
      setTestError((e as Error).message)
    } finally {
      setTesting(false)
    }
  }

  useEffect(() => {
    api<LlmSettings>('/system/llm')
      .then((c) => {
        apply(c)
        void test(c.url)
      })
      .catch(() => setCfg(null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async () => {
    setSaving(true)
    try {
      const r = await api<LlmSettings & { info: any }>('/system/llm', { method: 'PUT', body: { url: url.trim(), model: model || '', num_ctx: ctx ? Number(ctx) : 0, think_chat: thinkChat, think_curator: thinkCurator, think_limit_min: Number(thinkLimit) || 0 } })
      apply(r)
      toast(r.info?.reachable ? tr('Gespeichert – {x} erreichbar', { x: r.info.model ?? tr('Modell') }) : tr('Gespeichert, aber der Server antwortet nicht'), r.info?.reachable ? 'success' : 'error')
      onSaved()
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const reset = async () => {
    if (!(await confirm(<>{tr('Eigene LLM-Einstellungen entfernen? Danach gelten wieder die Werte aus der Compose-Datei bzw. die Standardwerte.')}</>, { yes: tr('Zurücksetzen') }))) return
    try {
      const r = await api<LlmSettings>('/system/llm', { method: 'PUT', body: { reset: true } })
      apply(r)
      void test(r.url)
      toast(tr('Zurückgesetzt'), 'success')
      onSaved()
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }

  if (!cfg) return null
  const gb = (n: number | null) => (n ? `${(n / 1e9).toFixed(1)} GB` : '')
  const dirty = url.trim().replace(/\/+$/, '') !== cfg.url || (model || null) !== (cfg.model ?? null) || (ctx ? Number(ctx) : null) !== (cfg.num_ctx ?? null) ||
    thinkChat !== cfg.think_chat ||
    thinkCurator !== cfg.think_curator ||
    (Number(thinkLimit) || 0) !== cfg.think_limit_min
  const modelKnown = !model || !models || models.some((m) => m.name === model)

  return (
    <section className="card">
      <div className="card-title">{tr('LLM-Server und Modell')}</div>
      <div className="stack">
        <label className="field">
          <span>{tr('Adresse des Ollama-Servers (bzw. Proxys)')}</span>
          <div className="row">
            <input className="input grow" value={url} placeholder="http://localhost:11434" onChange={(e) => setUrl(e.target.value)} onBlur={() => url.trim() && void test()} />
            <button className="btn" onClick={() => void test()} disabled={testing || !url.trim()}>
              {testing ? <Spinner /> : tr('Verbindung testen')}
            </button>
          </div>
        </label>
        {testError && <div className="small" style={{ color: 'var(--danger)' }}>{testError}</div>}
        {models && !testError && <div className="small muted">{tr('Erreichbar – {length} Modell{x} installiert.', { length: models.length, x: models.length === 1 ? '' : 'e' })}</div>}

        <label className="field">
          <span>{tr('Modell')}</span>
          <select className="input" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">{tr('Automatisch (das gerade geladene Modell)')}</option>
            {!modelKnown && <option value={model}>{tr('{model} (auf diesem Server nicht gefunden)', { model: model })}</option>}
            {(models ?? []).map((m) => (
              <option key={m.name} value={m.name}>
                {m.name}
                {[m.parameter_size, m.quantization, gb(m.size)].filter(Boolean).length ? ` – ${[m.parameter_size, m.quantization, gb(m.size)].filter(Boolean).join(', ')}` : ''}
                {m.loaded ? tr(' · geladen') : ''}
              </option>
            ))}
          </select>
          <span className="small faint">{tr('Ein anderes als das geladene Modell lädt Ollama bei der nächsten Anfrage – das dauert beim ersten Mal etwas.')}</span>
        </label>

        <label className="field">
          <span>{tr('Kontextgröße in Tokens')}</span>
          <input className="input" type="number" min={0} step={1024} value={ctx} placeholder={tr('leer = automatisch erkennen')} onChange={(e) => setCtx(e.target.value)} />
        </label>

        <div className="field">
          <span>{tr('Nachdenken (Thinking)')}</span>
          <div className="grid-2">
            <label className="field">
              <span className="small muted">{tr('im Chat')}</span>
              <select className="input" value={thinkChat} onChange={(e) => setThinkChat(e.target.value as ThinkMode)}>
                {THINK_OPTIONS.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="small muted">{tr('beim Kurator')}</span>
              <select className="input" value={thinkCurator} onChange={(e) => setThinkCurator(e.target.value as ThinkMode)}>
                {THINK_OPTIONS.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            <span className="small muted">{tr('Zeitlimit fürs Nachdenken in Minuten (0 = keins)')}</span>
            <input className="input" style={{ maxWidth: 160 }} type="number" min={0} max={1440} value={thinkLimit} onChange={(e) => setThinkLimit(e.target.value)} />
            <span className="small faint">{tr('Ist das Limit erreicht oder reichen die Tokens nicht, antwortet das Modell einmal ohne Nachdenken. Die Antwort selbst wird dadurch nicht abgebrochen.')}</span>
          </label>
          <span className="small faint">
            {tr('Nur bei Modellen, die nachdenken können (z. B. qwen3, deepseek-r1, gpt-oss). Die Stufen Niedrig/Mittel/Hoch versteht nur gpt-oss, andere Modelle behandeln sie wie „An“. Kann ein Modell nicht nachdenken, wird es automatisch ausgeschaltet. Das Nachdenken erzeugt zusätzliche Tokens – bei langsamen Modellen dauert eine Antwort dann deutlich länger.')}
          </span>
        </div>

        {(cfg.env.url || cfg.env.model) && (
          <div className="small faint">
            {tr('Aus der Compose-Datei:')}{' '}{cfg.env.url ? <code>LLM_URL={cfg.env.url}</code> : null} {cfg.env.model ? <code>LLM_MODEL={cfg.env.model}</code> : null}
            {cfg.override ? tr(' – wird durch die Einstellungen hier überschrieben.') : ''}
          </div>
        )}

        <div className="row">
          <button className="btn primary" onClick={save} disabled={saving || !dirty || !url.trim()}>
            {saving ? <Spinner /> : tr('Speichern')}
          </button>
          {cfg.override && (
            <button className="btn ghost" onClick={reset}>
              {tr('Auf Compose-Werte zurücksetzen')}
            </button>
          )}
          <span className="small faint grow" style={{ textAlign: 'right' }}>
            {tr('Gilt sofort für Kurator und Chat, ohne Neustart.')}
          </span>
        </div>
      </div>
      {el}
    </section>
  )
}

// ------------------------------------------------------------ Freigaben je Notizbuch (API-Zugänge)

/** Rechte-Stufen, gleiche Namen wie auf dem Server */
const ACCESS_LABELS: Record<string, string> = {
  read: tr('nur lesen'),
  inbox: tr('Nur Eingang'),
  read_inbox: tr('Lesen + Eingang'),
  curate: tr('Lesen + Kurator'),
  write: tr('lesen + schreiben'),
  write_curate: tr('Schreiben + Kurator'),
  admin: tr('Verwalten'),
}

interface Grant {
  vault: string
  access: string
  campaign?: string | null
  shared?: boolean
  folders?: string[]
  types?: string[]
}

/** Kurzbeschreibung einer Freigabe für Tabellen */
function grantSummary(g: Grant, vaultName: (id: string) => string): string {
  const area = [g.campaign ? tr('Kampagne {campaign}{x}', { campaign: g.campaign, x: g.shared === false ? '' : tr(' (+ ohne Kampagne)') }) : '', g.types?.length ? g.types.join(', ') : '', g.folders?.length ? tr('Ordner {x}', { x: g.folders.join(', ') }) : '']
    .filter(Boolean)
    .join(' · ')
  return `${vaultName(g.vault)}: ${ACCESS_LABELS[g.access] ?? g.access}${area ? ` – ${area}` : ''}`
}

/** Editor: welche Notizbücher, lesen/schreiben, optional Bereich (Kampagne, Typen, Ordner) */
function GrantEditor({ value, onChange }: { value: Grant[]; onChange: (g: Grant[]) => void }) {
  const { vaults } = useApp()
  const [types, setTypes] = useState<Record<string, { name: string; label: string }[]>>({})
  const [campaigns, setCampaigns] = useState<Record<string, string[]>>({})

  useEffect(() => {
    for (const g of value) {
      if (g.vault === '*') continue
      if (!types[g.vault])
        api<{ items: { name: string; label: string }[] }>(`/vaults/${enc(g.vault)}/types`)
          .then((r) => setTypes((t) => ({ ...t, [g.vault]: r.items })))
          .catch(() => undefined)
      if (!campaigns[g.vault])
        api<{ items: { title: string }[] }>(`/vaults/${enc(g.vault)}/campaigns`)
          .then((r) => setCampaigns((c) => ({ ...c, [g.vault]: r.items.map((x) => x.title) })))
          .catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.map((g) => g.vault).join(',')])

  const set = (vault: string, patch: Partial<Grant> | null) => {
    const has = value.some((g) => g.vault === vault)
    if (patch === null) return onChange(value.filter((g) => g.vault !== vault))
    if (!has) return onChange([...value, { vault, access: 'read', ...patch }])
    onChange(value.map((g) => (g.vault === vault ? { ...g, ...patch } : g)))
  }

  return (
    <div className="stack" style={{ gap: 8 }}>
      {[{ id: '*', name: tr('Alle Notizbücher') }, ...vaults].map((v) => {
        const g = value.find((x) => x.vault === v.id)
        const restricted = !!g && (!!g.campaign || !!g.types?.length || !!g.folders?.length)
        return (
          <div key={v.id} className="grant-row">
            <div className="row">
              <label className="row" style={{ gap: 6, minWidth: 160 }}>
                <input type="checkbox" checked={!!g} onChange={(e) => set(v.id, e.target.checked ? {} : null)} />
                <strong>{v.name}</strong>
              </label>
              {g && (
                <select className="input" style={{ width: 'auto' }} aria-label={tr('Rechte')} value={g.access} onChange={(e) => set(v.id, { access: e.target.value })}>
                  {Object.entries(ACCESS_LABELS).map(([k, label]) => (
                    <option key={k} value={k} disabled={restricted && (k === 'curate' || k === 'write_curate' || k === 'admin')}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
              {g && !restricted && v.id !== '*' && <span className="small faint">{tr('ganzes Notizbuch')}</span>}
            </div>
            {g && v.id !== '*' && !['curate', 'write_curate', 'admin'].includes(g.access) && (
              <div className="grant-area">
                {(campaigns[v.id]?.length ?? 0) > 0 && (
                  <label className="row small" style={{ gap: 6 }}>
                    <span className="muted" style={{ minWidth: 80 }}>{tr('Kampagne')}</span>
                    <select className="input" style={{ width: 'auto' }} value={g.campaign ?? ''} onChange={(e) => set(v.id, { campaign: e.target.value || null })}>
                      <option value="">{tr('alle')}</option>
                      {campaigns[v.id].map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                    {g.campaign && (
                      <label className="row" style={{ gap: 4 }}>
                        <input type="checkbox" checked={g.shared !== false} onChange={(e) => set(v.id, { shared: e.target.checked })} /> {tr('auch Einträge ohne Kampagne')}
                      </label>
                    )}
                  </label>
                )}
                <div className="row small" style={{ gap: 6, alignItems: 'flex-start' }}>
                  <span className="muted" style={{ minWidth: 80, paddingTop: 2 }}>{tr('Typen')}</span>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
                    {(types[v.id] ?? []).map((t) => {
                      const on = !!g.types?.includes(t.name)
                      return (
                        <button
                          key={t.name}
                          type="button"
                          className={`chip ${on ? 'accent' : ''}`}
                          onClick={() => set(v.id, { types: on ? (g.types ?? []).filter((x) => x !== t.name) : [...(g.types ?? []), t.name] })}
                        >
                          {t.label}
                        </button>
                      )
                    })}
                    <span className="faint">{g.types?.length ? '' : '(alle)'}</span>
                  </div>
                </div>
                <label className="row small" style={{ gap: 6 }}>
                  <span className="muted" style={{ minWidth: 80 }}>{tr('Ordner')}</span>
                  <input
                    className="input"
                    style={{ maxWidth: 320 }}
                    placeholder={tr('alle – oder z. B. Rezepte, Tagebuch')}
                    defaultValue={(g.folders ?? []).join(', ')}
                    onBlur={(e) =>
                      set(v.id, {
                        folders: e.target.value
                          .split(',')
                          .map((x) => x.trim().replace(/^\/+|\/+$/g, ''))
                          .filter(Boolean),
                      })
                    }
                  />
                </label>
              </div>
            )}
          </div>
        )
      })}
      <div className="small faint">
        {tr('Mit Bereichs-Einschränkung sieht der Zugang nur passende Einträge (Liste, Suche, Chat, Links) und kann neue nur dort anlegen. Verlauf, Papierkorb, Export, Eingang und Kurator sind dann gesperrt.')}
      </div>
    </div>
  )
}


/** KI-Funktionen ein-/ausschalten – Menüpunkte erscheinen erst, wenn sie an sind */
function FeaturesCard() {
  const { features, refreshMe, toast } = useApp()
  const [busy, setBusy] = useState<string | null>(null)
  const toggle = async (key: 'curator' | 'chat', on: boolean) => {
    setBusy(key)
    try {
      await api('/system/features', { method: 'PUT', body: { [key]: on } })
      await refreshMe()
      toast(`${key === 'curator' ? 'KI-Kurator' : 'KI-Chat'} ${on ? 'eingeschaltet' : 'ausgeschaltet'}`, 'success')
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }
  return (
    <section className="card stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Funktionen')}
      </div>
      <label className="feature-toggle">
        <input type="checkbox" checked={features.curator} disabled={busy === 'curator'} onChange={(e) => void toggle('curator', e.target.checked)} />
        <div>
          <strong>{tr('KI-Kurator')}</strong>
          <div className="small muted">
            {tr('Sortiert Eingänge (Transkripte, Dokumente) automatisch ein, findet Duplikate, macht Vorschläge. Ausgeschaltet nimmt der Eingang weiter an und legt die Notizen nur ab. Menü: Eingang, Vorschläge, Kurator-Protokoll.')}
          </div>
        </div>
      </label>
      <label className="feature-toggle">
        <input type="checkbox" checked={features.chat} disabled={busy === 'chat'} onChange={(e) => void toggle('chat', e.target.checked)} />
        <div>
          <strong>{tr('KI-Chat')}</strong>
          <div className="small muted">{tr('Fragen an die Notizen stellen. Menü: Fragen.')}</div>
        </div>
      </label>
      <div className="small faint">{tr('Beide brauchen einen LLM-Server (Ollama); die Einstellungen dafür erscheinen, sobald eine KI-Funktion an ist.')}</div>
    </section>
  )
}

interface CatalogItem {
  id: string
  name: string
  version: string
  description: string | null
  author: string | null
  repo: string
  official: boolean
  builtin: boolean
  installed: string | null
  update: boolean
  compatible: boolean
  min_app: string | null
}

interface CatalogView {
  repos: { repo: string; official: boolean; error: string | null; count: number }[]
  restart_required: string[]
  items: CatalogItem[]
}

/** Plugins: installierte verwalten, aus Repos installieren und aktualisieren (wie HACS) */
function PluginsCard() {
  const { toast } = useApp()
  const [tab, setTab] = useState<'installed' | 'catalog' | 'repos'>('installed')
  const [items, setItems] = useState<PluginInfo[] | null>(null)
  const [catalog, setCatalog] = useState<CatalogView | null>(null)
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<CatalogItem | null>(null)
  const [repoUrl, setRepoUrl] = useState('')
  const [filter, setFilter] = useState('')

  const loadCatalog = useCallback(async (refresh = false) => {
    setLoadingCatalog(true)
    try {
      setCatalog(await api<CatalogView>(`/plugins/catalog${refresh ? '?refresh=1' : ''}`))
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setLoadingCatalog(false)
    }
  }, [toast])

  useEffect(() => {
    api<{ items: PluginInfo[] }>('/plugins')
      .then((r) => setItems(r.items))
      .catch(() => setItems([]))
    void loadCatalog()
  }, [loadCatalog])

  // Oberflächen-Module lassen sich nicht im laufenden Betrieb laden oder entladen
  const reloadSoon = () => setTimeout(() => window.location.reload(), 800)

  const toggle = async (p: PluginInfo, enabled: boolean) => {
    setBusy(p.id)
    try {
      const r = await api<{ items: PluginInfo[] }>(`/plugins/${enc(p.id)}`, { method: 'PUT', body: { enabled } })
      setItems(r.items)
      toast(tr('„{name}“ {x} – Seite wird neu geladen', { name: p.name, x: enabled ? tr('eingeschaltet') : tr('ausgeschaltet') }), 'success')
      reloadSoon()
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const install = async (c: CatalogItem) => {
    setConfirm(null)
    setBusy(c.id)
    try {
      const r = await api<{ version: string; restart_required: boolean }>('/plugins/install', { body: { id: c.id } })
      if (r.restart_required) {
        toast(tr('„{name}“ {version} installiert. Wirksam nach einem Neustart des Servers.', { name: c.name, version: r.version }), 'success')
        await loadCatalog()
      } else {
        toast(tr('„{name}“ {version} installiert – Seite wird neu geladen', { name: c.name, version: r.version }), 'success')
        reloadSoon()
      }
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const remove = async (id: string, name: string) => {
    if (!window.confirm(tr('„{name}“ entfernen? Seine Einstellungen gehen verloren, deine Notizen bleiben.', { name }))) return
    setBusy(id)
    try {
      await api(`/plugins/${enc(id)}`, { method: 'DELETE' })
      toast(tr('„{name}“ entfernt – Seite wird neu geladen', { name }), 'success')
      reloadSoon()
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const addRepo = async () => {
    setBusy('repo')
    try {
      await api('/plugins/repos', { body: { url: repoUrl } })
      setRepoUrl('')
      await loadCatalog(true)
      toast(tr('Repo eingetragen'), 'success')
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const removeRepo = async (repo: string) => {
    setBusy('repo')
    try {
      await api('/plugins/repos', { method: 'DELETE', body: { url: repo } })
      await loadCatalog(true)
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const updates = catalog?.items.filter((c) => c.update) ?? []
  const shown = (catalog?.items ?? []).filter((c) => `${c.name} ${c.description ?? ''}`.toLowerCase().includes(filter.toLowerCase()))
  const catalogById = new Map((catalog?.items ?? []).map((c) => [c.id, c]))

  return (
    <section className="card stack">
      <div className="row">
        <div className="card-title" style={{ marginBottom: 0 }}>
          {tr('Plugins')}
        </div>
        <div className="tabs" role="tablist" aria-label={tr('Plugins')}>
          <button className={tab === 'installed' ? 'active' : ''} onClick={() => setTab('installed')}>
            {tr('Installiert')}
            {updates.length > 0 ? ` (${updates.length})` : ''}
          </button>
          <button className={tab === 'catalog' ? 'active' : ''} onClick={() => setTab('catalog')}>
            {tr('Katalog')}
          </button>
          <button className={tab === 'repos' ? 'active' : ''} onClick={() => setTab('repos')}>
            {tr('Repos')}
          </button>
        </div>
      </div>

      {!!catalog?.restart_required.length && (
        <div className="banner">{tr('Neustart des Servers nötig, damit diese Plugins wirksam werden: {x}', { x: catalog.restart_required.join(', ') })}</div>
      )}

      {tab === 'installed' &&
        (items === null ? (
          <Spinner />
        ) : items.length === 0 ? (
          <div className="small faint">{tr('Keine Plugins installiert.')}</div>
        ) : (
          items.map((p) => {
            const update = catalogById.get(p.id)
            return (
              <div key={p.id} className="row" style={{ alignItems: 'flex-start' }}>
                <label className="feature-toggle grow">
                  <input type="checkbox" checked={p.enabled} disabled={busy === p.id || !!p.error} onChange={(e) => void toggle(p, e.target.checked)} />
                  <div>
                    <strong>{tr(p.name)}</strong>{' '}
                    <span className="small faint">
                      {p.version}
                      {p.builtin ? tr(' · mitgeliefert') : p.repo ? ` · ${p.repo}` : ''}
                    </span>
                    {p.description && <div className="small muted">{tr(p.description)}</div>}
                    {(p.error || registry.errors[p.id]) && <div className="small" style={{ color: 'var(--danger)' }}>{p.error ?? registry.errors[p.id]}</div>}
                  </div>
                </label>
                {update?.update && (
                  <button className="btn small primary" disabled={busy === p.id} onClick={() => void install(update)}>
                    {tr('Auf {version} aktualisieren', { version: update.version })}
                  </button>
                )}
                {!p.builtin && (
                  <button className="btn small" disabled={busy === p.id} onClick={() => void remove(p.id, p.name)}>
                    {tr('Entfernen')}
                  </button>
                )}
              </div>
            )
          })
        ))}

      {tab === 'catalog' && (
        <>
          <div className="row">
            <input className="input grow" placeholder={tr('Plugins suchen …')} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <button className="btn small" disabled={loadingCatalog} onClick={() => void loadCatalog(true)}>
              {tr('Neu prüfen')}
            </button>
          </div>
          {catalog === null ? (
            <Spinner />
          ) : shown.length === 0 ? (
            <div className="small faint">{tr('Keine Plugins gefunden.')}</div>
          ) : (
            shown.map((c) => (
              <div key={c.id} className="row" style={{ alignItems: 'flex-start' }}>
                <div className="grow">
                  <strong>{tr(c.name)}</strong>{' '}
                  <span className="small faint">
                    {c.version}
                    {c.author ? ` · ${c.author}` : ''} · {c.repo}
                  </span>{' '}
                  <span className={`chip ${c.official ? 'accent' : ''}`}>{c.official ? tr('Offiziell') : tr('Eigenes Repo')}</span>
                  {c.description && <div className="small muted">{tr(c.description)}</div>}
                  {!c.compatible && <div className="small" style={{ color: 'var(--danger)' }}>{tr('Braucht BasaltNotes {version} oder neuer.', { version: c.min_app })}</div>}
                </div>
                {c.builtin ? (
                  <span className="small faint">{tr('mitgeliefert')}</span>
                ) : c.installed && !c.update ? (
                  <span className="small faint">{tr('Installiert')}</span>
                ) : (
                  <button className="btn small primary" disabled={busy === c.id || !c.compatible} onClick={() => (c.update ? void install(c) : setConfirm(c))}>
                    {c.update ? tr('Auf {version} aktualisieren', { version: c.version }) : tr('Installieren')}
                  </button>
                )}
              </div>
            ))
          )}
        </>
      )}

      {tab === 'repos' && (
        <>
          <p className="small muted" style={{ margin: 0 }}>
            {tr('Eigene Repos: ein GitHub-Repo mit')}{' '}<code>catalog.json</code> {tr('oder')}{' '}<code>manifest.json</code> {tr('und einem Release mit .tar.gz-Paket.')}
          </p>
          {(catalog?.repos ?? []).map((r) => (
            <div key={r.repo} className="row">
              <span className="grow">
                <code>{r.repo}</code>{' '}
                {r.official && <span className="chip accent">{tr('Offiziell')}</span>}{' '}
                {r.error ? <span className="small" style={{ color: 'var(--danger)' }}>{r.error}</span> : <span className="small faint">{tr('{x} Plugins', { x: r.count })}</span>}
              </span>
              {!r.official && (
                <button className="btn small" disabled={busy === 'repo'} onClick={() => void removeRepo(r.repo)}>
                  {tr('Austragen')}
                </button>
              )}
            </div>
          ))}
          <div className="row">
            <input className="input grow" placeholder="https://github.com/name/repo" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} />
            <button className="btn small primary" disabled={!repoUrl.trim() || busy === 'repo'} onClick={() => void addRepo()}>
              {tr('Repo eintragen')}
            </button>
          </div>
        </>
      )}

      {confirm && (
        <Modal
          title={tr('„{name}“ installieren?', { name: confirm.name })}
          onClose={() => setConfirm(null)}
          footer={
            <button className="btn primary" onClick={() => void install(confirm)}>
              {tr('Installieren')}
            </button>
          }
        >
          <div className="modal-body stack">
            <div className="banner danger">{tr('Plugins laufen mit allen Rechten des Servers und können alle Notizen lesen und ändern. Pakete werden nicht geprüft oder signiert. Installiere nur, was du aus einer Quelle kennst, der du vertraust.')}</div>
            <div className="small muted">
              {tr('Quelle:')}{' '}<a href={`https://github.com/${confirm.repo}`} target="_blank" rel="noreferrer">github.com/{confirm.repo}</a> · {confirm.version}
            </div>
          </div>
        </Modal>
      )}
    </section>
  )
}
