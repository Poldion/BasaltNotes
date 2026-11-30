import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeLlm, makeApp } from './helpers.js'

/** Kleiner OpenID-Anbieter für Tests: Discovery, Token (mit PKCE-Prüfung), UserInfo, JWKS */
class FakeIdp {
  server!: http.Server
  issuer = ''
  private key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  private codes = new Map<string, { nonce: string; challenge: string; user: Record<string, unknown> }>()
  /** Gruppen liefert dieser Anbieter nur über UserInfo */
  userinfo = new Map<string, Record<string, unknown>>()

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res))
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/o/test/`
  }

  stop() {
    this.server.close()
  }

  /** Was der Browser nach der Anmeldung beim Anbieter zurückbekäme */
  authorize(authUrl: string, user: Record<string, unknown>, groups: string[] = []): string {
    const u = new URL(authUrl)
    const code = crypto.randomBytes(12).toString('hex')
    this.codes.set(code, { nonce: u.searchParams.get('nonce')!, challenge: u.searchParams.get('code_challenge')!, user })
    this.userinfo.set(String(user.sub), { ...user, groups })
    return `code=${code}&state=${encodeURIComponent(u.searchParams.get('state')!)}&iss=${encodeURIComponent(this.issuer)}`
  }

  private sign(claims: Record<string, unknown>) {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64(claims)}`
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), this.key.privateKey).toString('base64url')}`
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url!, this.issuer)
    if (url.pathname === '/o/test/.well-known/openid-configuration')
      return send(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}authorize`,
        token_endpoint: `${this.issuer}token`,
        userinfo_endpoint: `${this.issuer}userinfo`,
        jwks_uri: `${this.issuer}jwks`,
        response_types_supported: ['code'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      })
    if (url.pathname === '/o/test/jwks') return send(200, { keys: [{ ...this.key.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] })
    if (url.pathname === '/o/test/userinfo') {
      const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '')
      return send(200, this.userinfo.get(token) ?? {})
    }
    if (url.pathname === '/o/test/token') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const p = new URLSearchParams(raw)
        const entry = this.codes.get(p.get('code') ?? '')
        this.codes.delete(p.get('code') ?? '')
        const challenge = crypto.createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url')
        if (!entry || challenge !== entry.challenge) return send(400, { error: 'invalid_grant' })
        const now = Math.floor(Date.now() / 1000)
        const id_token = this.sign({ iss: this.issuer, aud: 'basalt', iat: now, exp: now + 300, nonce: entry.nonce, ...entry.user })
        // Access-Token = sub, damit UserInfo den Nutzer findet
        send(200, { access_token: entry.user.sub, token_type: 'Bearer', expires_in: 300, id_token })
      })
      return
    }
    send(404, { error: 'not_found' })
  }
}

const idp = new FakeIdp()
let ctx: Awaited<ReturnType<typeof makeApp>>
const A = '/api/v1'

beforeAll(async () => {
  await idp.start()
  ctx = await makeApp(new FakeLlm([]), {
    config: {
      baseUrl: 'http://basalt.test',
      oidc: {
        issuer: idp.issuer,
        clientId: 'basalt',
        clientSecret: 'geheim',
        name: 'PoldLab',
        scopes: 'openid profile email',
        autoCreate: true,
        linkByUsername: false,
        usernameClaim: 'preferred_username',
        groupsClaim: 'groups',
        allowedGroups: ['notizen'],
        adminGroups: ['notizen-admin'],
        passwordLogin: 'on',
      },
    },
  })
})
afterAll(async () => {
  await ctx?.cleanup()
  idp.stop()
})

const cookieOf = (r: { cookies: { name: string; value: string }[] }, name: string) => r.cookies.find((c) => c.name === name)?.value

/** Ganzer Ablauf wie im Browser: start → Anbieter → callback. Liefert die Weiterleitung und das Sitzungs-Cookie. */
async function ssoLogin(user: Record<string, unknown>, groups: string[], opts: { headers?: Record<string, string>; link?: boolean; returnTo?: string } = {}) {
  const start = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: { return_to: opts.returnTo ?? '/v/notizen', link: opts.link }, headers: opts.headers })
  expect(start.statusCode).toBe(200)
  const { url } = start.json() as { url: string }
  expect(url.startsWith(`${idp.issuer}authorize?`)).toBe(true)
  expect(new URL(url).searchParams.get('redirect_uri')).toBe('http://basalt.test/api/v1/auth/oidc/callback')
  const query = idp.authorize(url, user, groups)
  const cookie = [`basalt_oidc=${cookieOf(start, 'basalt_oidc')}`, opts.headers?.cookie].filter(Boolean).join('; ')
  const cb = await ctx.app.inject({ method: 'GET', url: `${A}/auth/oidc/callback?${query}`, headers: { cookie } })
  expect(cb.statusCode).toBe(302)
  const session = cookieOf(cb, 'basalt_session')
  return { location: String(cb.headers.location), session, query, browser: cookieOf(start, 'basalt_oidc')! }
}

async function me(session: string) {
  return (await ctx.app.inject({ method: 'GET', url: `${A}/auth/me`, headers: { cookie: `basalt_session=${session}` } })).json() as any
}

describe('Anmeldung über OpenID Connect', () => {
  it('Anmeldeseite erfährt, ob SSO an ist', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `${A}/auth/oidc` })
    expect(r.json()).toEqual({ enabled: true, name: 'PoldLab', password_login: 'on', base_url: 'http://basalt.test' })
  })

  it('Neues Konto beim ersten Login, Gruppen aus UserInfo, Rücksprung zur Seite', async () => {
    const r = await ssoLogin({ sub: 'u-anna', preferred_username: 'anna', name: 'Anna A.' }, ['notizen'])
    expect(r.location).toBe('/v/notizen')
    expect(r.session).toBeTruthy()
    const m = await me(r.session!)
    expect(m.name).toBe('anna')
    expect(m.display_name).toBe('Anna A.')
    expect(m.role).toBe('member')
    expect(m.server_admin).toBe(false)
    // Zweite Anmeldung findet dasselbe Konto über sub, auch wenn sich der Name beim Anbieter ändert
    const again = await ssoLogin({ sub: 'u-anna', preferred_username: 'anna-neu' }, ['notizen'])
    expect((await me(again.session!)).user_id).toBe(m.user_id)
  })

  it('Admin-Gruppe macht zum Admin und nimmt die Rolle wieder', async () => {
    const r = await ssoLogin({ sub: 'u-bert', preferred_username: 'bert' }, ['notizen-admin'])
    expect((await me(r.session!)).server_admin).toBe(true)
    const r2 = await ssoLogin({ sub: 'u-bert', preferred_username: 'bert' }, ['notizen'])
    const m = await me(r2.session!)
    expect(m.role).toBe('member')
    expect(m.server_admin).toBe(false)
  })

  it('Ohne erlaubte Gruppe kein Zugang', async () => {
    const r = await ssoLogin({ sub: 'u-fremd', preferred_username: 'fremd' }, ['andere'])
    expect(r.session).toBeUndefined()
    expect(r.location).toMatch(/^\/login\?sso_error=/)
    expect(decodeURIComponent(r.location)).toContain('keinen Zugang')
  })

  it('Bestehender Name wird nicht still übernommen', async () => {
    const r = await ssoLogin({ sub: 'u-falsch', preferred_username: 'admin' }, ['notizen'])
    expect(r.session).toBeUndefined()
    expect(decodeURIComponent(r.location)).toContain('Es gibt schon ein Konto mit dem Namen „admin“')
  })

  it('state gilt nur einmal und nur im selben Browser', async () => {
    const start = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: {} })
    const query = idp.authorize((start.json() as any).url, { sub: 'u-anna', preferred_username: 'anna' }, ['notizen'])
    // Anderer Browser (kein oder falsches Cookie): abgelehnt
    const other = await ctx.app.inject({ method: 'GET', url: `${A}/auth/oidc/callback?${query}`, headers: { cookie: 'basalt_oidc=falsch' } })
    expect(cookieOf(other, 'basalt_session')).toBeUndefined()
    expect(String(other.headers.location)).toContain('sso_error=')
    // Danach ist der state verbraucht, auch mit richtigem Cookie
    const replay = await ctx.app.inject({ method: 'GET', url: `${A}/auth/oidc/callback?${query}`, headers: { cookie: `basalt_oidc=${cookieOf(start, 'basalt_oidc')}` } })
    expect(cookieOf(replay, 'basalt_session')).toBeUndefined()
  })

  it('Rücksprung nur auf eigene Seiten', async () => {
    const r = await ssoLogin({ sub: 'u-anna', preferred_username: 'anna' }, ['notizen'], { returnTo: '//boese.example/x' })
    expect(r.location).toBe('/')
  })

  it('Fehler vom Anbieter (z. B. Zugriff verweigert) landet auf der Anmeldeseite', async () => {
    const start = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: {} })
    const state = new URL((start.json() as any).url).searchParams.get('state')!
    const cb = await ctx.app.inject({
      method: 'GET',
      url: `${A}/auth/oidc/callback?error=access_denied&state=${encodeURIComponent(state)}`,
      headers: { cookie: `basalt_oidc=${cookieOf(start, 'basalt_oidc')}`, 'accept-language': 'en' },
    })
    expect(decodeURIComponent(String(cb.headers.location))).toContain('/login?sso_error=The sign-in service refused the sign-in.')
  })

  it('Angemeldetes Konto mit SSO verbinden und wieder lösen', async () => {
    const created = await ctx.app.inject({ method: 'POST', url: `${A}/users`, payload: { username: 'carla', password: 'geheim-12345', role: 'member', grants: [] }, headers: ctx.auth })
    expect(created.statusCode).toBe(201)
    const login = await ctx.app.inject({ method: 'POST', url: `${A}/auth/login`, payload: { username: 'carla', password: 'geheim-12345' } })
    const session = cookieOf(login, 'basalt_session')!
    const csrf = (login.json() as any).csrf
    // Ohne CSRF-Token kein Verbinden
    const noCsrf = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: { link: true }, headers: { cookie: `basalt_session=${session}` } })
    expect(noCsrf.statusCode).toBe(403)
    const r = await ssoLogin({ sub: 'u-carla', preferred_username: 'carla-sso' }, ['notizen'], { link: true, returnTo: '/settings', headers: { cookie: `basalt_session=${session}`, 'x-csrf-token': csrf } })
    expect(r.location).toBe('/settings?sso=linked')
    const account = await ctx.app.inject({ method: 'GET', url: `${A}/auth/account`, headers: { cookie: `basalt_session=${session}` } })
    expect(account.json()).toMatchObject({ has_password: true, sso_linked: true })
    // Jetzt meldet SSO genau dieses Konto an
    const sso = await ssoLogin({ sub: 'u-carla', preferred_username: 'carla-sso' }, ['notizen'])
    expect((await me(sso.session!)).name).toBe('carla')
    // Lösen
    const un = await ctx.app.inject({ method: 'DELETE', url: `${A}/auth/oidc/link`, headers: { cookie: `basalt_session=${session}`, 'x-csrf-token': csrf } })
    expect(un.statusCode).toBe(200)
    expect((un.json() as any).sso_linked).toBe(false)
  })

  it('Konto ohne Passwort kann die Verbindung nicht selbst lösen, ein Admin schon', async () => {
    const r = await ssoLogin({ sub: 'u-dora', preferred_username: 'dora' }, ['notizen'])
    const login = await me(r.session!)
    const un = await ctx.app.inject({ method: 'DELETE', url: `${A}/auth/oidc/link`, headers: { cookie: `basalt_session=${r.session}`, 'x-csrf-token': login.csrf } })
    expect(un.statusCode).toBe(409)
    const users = (await ctx.app.inject({ method: 'GET', url: `${A}/users`, headers: ctx.auth })).json() as any
    const dora = users.items.find((u: any) => u.username === 'dora')
    expect(dora).toMatchObject({ sso_linked: true, has_password: false })
    const admin = await ctx.app.inject({ method: 'DELETE', url: `${A}/users/${dora.id}/sso`, headers: ctx.auth })
    expect((admin.json() as any).sso_linked).toBe(false)
  })
})

describe('Android-App: Anmeldung im Browser, Übernahme im WebView', () => {
  /** Start in der App, Anmeldung im Browser (ohne Cookies der App), Rücksprung-Seite mit basaltnotes://sso */
  async function appFlow(user: Record<string, unknown>, groups: string[], opts: { headers?: Record<string, string>; link?: boolean } = {}) {
    const start = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: { app: true, return_to: '/v/notizen', link: opts.link }, headers: opts.headers })
    expect(start.statusCode).toBe(200)
    const { url, app_secret } = start.json() as { url: string; app_secret: string }
    expect(app_secret).toBeTruthy()
    expect(cookieOf(start, 'basalt_oidc')).toBeUndefined()
    const query = idp.authorize(url, user, groups)
    // Der Browser hat weder das Cookie noch die Sitzung der App
    const cb = await ctx.app.inject({ method: 'GET', url: `${A}/auth/oidc/callback?${query}` })
    expect(cb.statusCode).toBe(200)
    expect(cb.headers['content-type']).toContain('text/html')
    expect(cookieOf(cb, 'basalt_session')).toBeUndefined()
    const target = /location\.replace\("([^"]+)"\)/.exec(cb.body)?.[1] ?? ''
    expect(target.startsWith('basaltnotes://sso?')).toBe(true)
    return { params: new URLSearchParams(target.slice(target.indexOf('?') + 1)), secret: app_secret }
  }

  it('Code + Geheimnis ergeben eine Sitzung im WebView, nur einmal', async () => {
    const { params, secret } = await appFlow({ sub: 'u-emil', preferred_username: 'emil' }, ['notizen'])
    const code = params.get('code')!
    // Fremder (z. B. eine andere App mit demselben Schema) ohne Geheimnis: abgelehnt, Code danach verbraucht
    const wrong = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code, secret: 'falsch' } })
    expect(wrong.statusCode).toBe(401)
    const again = await appFlow({ sub: 'u-emil', preferred_username: 'emil' }, ['notizen'])
    const ok = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code: again.params.get('code'), secret: again.secret } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ return_to: '/v/notizen', linked: false })
    const session = cookieOf(ok, 'basalt_session')!
    expect((await me(session)).name).toBe('emil')
    const replay = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code: again.params.get('code'), secret: again.secret } })
    expect(replay.statusCode).toBe(401)
  })

  it('Fehler gehen als error an die App', async () => {
    // Zugangsprüfung beim Einlösen: die App zeigt die Meldung auf der Anmeldeseite
    const { params, secret } = await appFlow({ sub: 'u-fremd2', preferred_username: 'fremd2' }, ['andere'])
    const r = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code: params.get('code'), secret } })
    expect(r.statusCode).toBe(403)
    expect((r.json() as any).error.message).toBe('Dein SSO-Konto hat keinen Zugang zu BasaltNotes.')
    // Fehler des Anbieters (z. B. abgelehnt) kommen direkt als error über basaltnotes://sso
    const start = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: { app: true } })
    const state = new URL((start.json() as any).url).searchParams.get('state')!
    const cb = await ctx.app.inject({ method: 'GET', url: `${A}/auth/oidc/callback?error=access_denied&state=${encodeURIComponent(state)}`, headers: { 'accept-language': 'en' } })
    const target = /location\.replace\("([^"]+)"\)/.exec(cb.body)?.[1] ?? ''
    expect(new URLSearchParams(target.split('?')[1]).get('error')).toBe('The sign-in service refused the sign-in.')
    expect(cb.body).toContain('Back to the app')
  })

  it('Verbinden aus der App', async () => {
    await ctx.app.inject({ method: 'POST', url: `${A}/users`, payload: { username: 'fritz', password: 'geheim-12345', role: 'member', grants: [] }, headers: ctx.auth })
    const login = await ctx.app.inject({ method: 'POST', url: `${A}/auth/login`, payload: { username: 'fritz', password: 'geheim-12345' } })
    const h = { cookie: `basalt_session=${cookieOf(login, 'basalt_session')}`, 'x-csrf-token': (login.json() as any).csrf }
    const { params, secret } = await appFlow({ sub: 'u-fritz', preferred_username: 'fritz-sso' }, ['notizen'], { link: true, headers: h })
    // Ohne die Sitzung des Kontos (anderer WebView) wird nicht verbunden
    const foreign = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code: params.get('code'), secret } })
    expect(foreign.statusCode).toBe(401)
    const again = await appFlow({ sub: 'u-fritz', preferred_username: 'fritz-sso' }, ['notizen'], { link: true, headers: h })
    const ok = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code: again.params.get('code'), secret: again.secret }, headers: h })
    expect(ok.json()).toMatchObject({ linked: true })
    const sso = await appFlow({ sub: 'u-fritz', preferred_username: 'fritz-sso' }, ['notizen'])
    const s2 = await ctx.app.inject({ method: 'POST', url: `${A}/auth/oidc/app`, payload: { code: sso.params.get('code'), secret: sso.secret } })
    expect((await me(cookieOf(s2, 'basalt_session')!)).name).toBe('fritz')
  })
})

describe('Ohne SSO', () => {
  it('meldet enabled=false und lehnt den Start ab', async () => {
    const plain = await makeApp(new FakeLlm([]))
    try {
      expect((await plain.app.inject({ method: 'GET', url: `${A}/auth/oidc` })).json()).toMatchObject({ enabled: false })
      expect((await plain.app.inject({ method: 'POST', url: `${A}/auth/oidc/start`, payload: {} })).statusCode).toBe(404)
    } finally {
      await plain.cleanup()
    }
  })
})
