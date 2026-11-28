/**
 * Anmeldung über OpenID Connect (Authorization Code mit PKCE). Funktioniert mit jedem Anbieter, der Discovery
 * (`/.well-known/openid-configuration`) anbietet: Authentik, Keycloak, Authelia, Zitadel, Kanidm …
 *
 * Ablauf: start() legt state, nonce und PKCE-Verifier in `oidc_states` ab und bindet sie über ein Cookie an den
 * Browser. callback() prüft das, tauscht den Code, liest die Claims und meldet ein Konto an (oder verbindet es,
 * wenn ein angemeldeter Nutzer „Mit SSO verbinden“ gewählt hat).
 */
import * as client from 'openid-client'
import { USERNAME_RE, type Auth, type UserRow } from './auth.js'
import type { AppConfig, OidcConfig } from './config.js'
import type { Db } from './db.js'
import { ApiError } from './lib/errors.js'
import { randomToken, sha256 } from './lib/util.js'

export const OIDC_COOKIE = 'basalt_oidc'
/** So lange darf die Anmeldung beim Anbieter dauern */
const STATE_TTL_MS = 10 * 60_000

/** So lange gilt der Einmal-Code, mit dem die Android-App die Anmeldung aus dem Browser übernimmt */
const HANDOFF_TTL_MS = 2 * 60_000
/** Rücksprung in die Android-App (siehe android/app/src/main/AndroidManifest.xml) */
export const APP_RETURN = 'basaltnotes://sso'

export interface OidcState {
  state: string
  browser: string
  verifier: string
  nonce: string
  return_to: string
  link_user_id: string | null
  app: number
  created: string
}

export interface OidcResult {
  claims: OidcClaims
  issuer: string
  returnTo: string
  linkUserId: string | null
}

export interface OidcClaims {
  sub: string
  username: string | null
  displayName: string | null
  groups: string[]
}

export class Oidc {
  private discovered: Promise<client.Configuration> | null = null

  constructor(
    private db: Db,
    private auth: Auth,
    private config: AppConfig,
  ) {}

  get settings(): OidcConfig | undefined {
    return this.config.oidc
  }

  get enabled(): boolean {
    return !!this.config.oidc
  }

  /** Feste Rücksprung-Adresse; muss beim Anbieter genau so eingetragen sein */
  get redirectUri(): string {
    return `${this.config.baseUrl.replace(/\/+$/, '')}/api/v1/auth/oidc/callback`
  }

  private cfg(): OidcConfig {
    if (!this.config.oidc) throw new ApiError('not_found', 'SSO ist nicht eingerichtet.')
    return this.config.oidc
  }

  /** Discovery einmal laden; schlägt sie fehl, beim nächsten Versuch erneut */
  private configuration(): Promise<client.Configuration> {
    const c = this.cfg()
    if (!this.discovered) {
      const issuer = new URL(c.issuer)
      const auth = c.clientSecret ? client.ClientSecretPost(c.clientSecret) : client.None()
      this.discovered = client
        .discovery(issuer, c.clientId, undefined, auth, issuer.protocol === 'http:' ? { execute: [client.allowInsecureRequests] } : undefined)
        .catch((e) => {
          this.discovered = null
          throw new ApiError('internal_error', 'Der Anmeldedienst ist nicht erreichbar.', { cause: (e as Error).message })
        })
    }
    return this.discovered
  }

  /**
   * Anmeldung beginnen: liefert die Adresse beim Anbieter und ein Geheimnis, das den Ablauf an den Anfang bindet –
   * im Browser als Cookie, bei der Android-App (app=true) behält es die App und zeigt es erst beim Einlösen vor.
   */
  async start(input: { returnTo?: string; linkUserId?: string | null; app?: boolean }): Promise<{ url: string; browser: string }> {
    const c = this.cfg()
    const conf = await this.configuration()
    const state = client.randomState()
    const nonce = client.randomNonce()
    const verifier = client.randomPKCECodeVerifier()
    const browser = randomToken(24)
    const now = new Date()
    this.db.run('DELETE FROM oidc_states WHERE created < ?', new Date(now.getTime() - STATE_TTL_MS).toISOString())
    this.db.run(
      'INSERT INTO oidc_states (state, browser, verifier, nonce, return_to, link_user_id, app, created) VALUES (?,?,?,?,?,?,?,?)',
      state,
      sha256(browser),
      verifier,
      nonce,
      safeReturnTo(input.returnTo),
      input.linkUserId ?? null,
      input.app ? 1 : 0,
      now.toISOString(),
    )
    const url = client.buildAuthorizationUrl(conf, {
      redirect_uri: this.redirectUri,
      scope: c.scopes,
      state,
      nonce,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
    })
    return { url: url.href, browser }
  }

  /** Begonnene Anmeldung zum Rücksprung holen; jeder state gilt nur einmal */
  takeState(query: string): OidcState | null {
    const row = this.db.get<OidcState>('SELECT * FROM oidc_states WHERE state = ?', new URLSearchParams(query).get('state') ?? '')
    if (row) this.db.run('DELETE FROM oidc_states WHERE state = ?', row.state)
    return row ?? null
  }

  /**
   * Rücksprung vom Anbieter auswerten. Wirft ApiError mit einer Meldung für die Anmeldeseite.
   * Bei der App kommt der Rücksprung im Browser an, nicht im WebView – dort prüft erst das Einlösen das Geheimnis.
   */
  async callback(row: OidcState | null, query: string, browser: string | undefined): Promise<OidcResult> {
    const params = new URLSearchParams(query)
    if (!row || (!row.app && (!browser || sha256(browser) !== row.browser)) || Date.parse(row.created) < Date.now() - STATE_TTL_MS)
      throw new ApiError('unauthorized', 'Die SSO-Anmeldung ist abgelaufen oder wurde in einem anderen Browser begonnen. Bitte erneut versuchen.')
    if (params.get('error')) throw new ApiError('forbidden', 'Der Anmeldedienst hat die Anmeldung abgelehnt.', { error: params.get('error'), description: params.get('error_description') })
    const conf = await this.configuration()
    let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>
    try {
      tokens = await client.authorizationCodeGrant(conf, new URL(`${this.redirectUri}?${query}`), {
        pkceCodeVerifier: row.verifier,
        expectedState: row.state,
        expectedNonce: row.nonce,
        idTokenExpected: true,
      })
    } catch (e) {
      throw new ApiError('unauthorized', 'Die Antwort des Anmeldedienstes konnte nicht geprüft werden.', { cause: (e as Error).message })
    }
    const idClaims = tokens.claims()
    if (!idClaims?.sub) throw new ApiError('unauthorized', 'Die Antwort des Anmeldedienstes konnte nicht geprüft werden.')
    let all: Record<string, unknown> = { ...idClaims }
    // Gruppen und Namen stehen bei manchen Anbietern nur im UserInfo-Endpunkt
    if (conf.serverMetadata().userinfo_endpoint && tokens.access_token) {
      try {
        const info = await client.fetchUserInfo(conf, tokens.access_token, idClaims.sub)
        all = { ...info, ...all }
      } catch {
        // Die Claims aus dem ID-Token reichen
      }
    }
    return { claims: this.readClaims(all, idClaims.sub), issuer: String(idClaims.iss), returnTo: row.return_to, linkUserId: row.link_user_id }
  }

  /** Ergebnis für die App ablegen; der Code geht über den Browser an die App */
  createHandoff(row: OidcState, result: OidcResult): string {
    const code = randomToken(24)
    this.db.run('DELETE FROM oidc_handoffs WHERE created < ?', new Date(Date.now() - HANDOFF_TTL_MS).toISOString())
    this.db.run('INSERT INTO oidc_handoffs (code, secret, result, created) VALUES (?,?,?,?)', sha256(code), row.browser, JSON.stringify(result), new Date().toISOString())
    return code
  }

  /** Code aus der App einlösen: nur zusammen mit dem Geheimnis vom Start, nur einmal, nur kurz */
  redeemHandoff(code: string, secret: string): OidcResult {
    const row = this.db.get<{ code: string; secret: string; result: string; created: string }>('SELECT * FROM oidc_handoffs WHERE code = ?', sha256(code ?? ''))
    if (row) this.db.run('DELETE FROM oidc_handoffs WHERE code = ?', row.code)
    if (!row || !secret || sha256(secret) !== row.secret || Date.parse(row.created) < Date.now() - HANDOFF_TTL_MS)
      throw new ApiError('unauthorized', 'Die SSO-Anmeldung ist abgelaufen oder wurde in einem anderen Browser begonnen. Bitte erneut versuchen.')
    return JSON.parse(row.result) as OidcResult
  }

  private readClaims(all: Record<string, unknown>, sub: string): OidcClaims {
    const c = this.cfg()
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
    const raw = all[c.groupsClaim]
    const groups = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[,\s]+/).filter(Boolean) : []
    return {
      sub,
      username: str(all[c.usernameClaim]) ?? str(all.preferred_username) ?? str(all.email),
      displayName: str(all.name) ?? str(all.given_name),
      groups,
    }
  }

  /**
   * Konto zum SSO-Login finden oder anlegen und die Admin-Rolle abgleichen.
   * Reihenfolge: verbundenes Konto → (optional) gleicher Benutzername → (optional) neues Konto.
   */
  resolveUser(claims: OidcClaims, issuer: string): UserRow {
    const c = this.cfg()
    const lower = (xs: string[]) => xs.map((x) => x.toLowerCase())
    const groups = lower(claims.groups)
    const isAdmin = c.adminGroups.length > 0 && lower(c.adminGroups).some((g) => groups.includes(g))
    if (c.allowedGroups.length && !isAdmin && !lower(c.allowedGroups).some((g) => groups.includes(g)))
      throw new ApiError('forbidden', 'Dein SSO-Konto hat keinen Zugang zu BasaltNotes.')

    let u = this.auth.userByOidc(issuer, claims.sub)
    if (!u && c.linkByUsername && claims.username) {
      const byName = this.auth.userByName(claims.username)
      if (byName && !byName.oidc_sub) {
        this.auth.linkOidc(byName.id, issuer, claims.sub)
        u = this.auth.userByOidc(issuer, claims.sub)
      }
    }
    if (!u) {
      if (!c.autoCreate) throw new ApiError('forbidden', 'Zu diesem SSO-Konto gibt es kein Konto. Melde dich einmal mit Passwort an und verbinde es in den Einstellungen, oder bitte einen Admin darum.')
      const username = claims.username && USERNAME_RE.test(claims.username) ? claims.username : null
      if (!username) throw new ApiError('forbidden', 'Der Anmeldedienst liefert keinen gültigen Benutzernamen.')
      if (this.auth.userByName(username)) throw new ApiError('conflict', `Es gibt schon ein Konto mit dem Namen „${username}“. Melde dich damit an und verbinde es in den Einstellungen mit SSO.`)
      u = this.auth.createSsoUser({ username, display_name: claims.displayName, role: isAdmin ? 'admin' : 'member', issuer, sub: claims.sub })
    }
    if (u.disabled) throw new ApiError('unauthorized', 'Dieses Konto ist deaktiviert.')
    if (c.adminGroups.length) u = this.auth.syncAdminRole(u, isAdmin)
    return u
  }
}

/** Nur Pfade dieser Seite – keine fremden Adressen (Open Redirect) */
export function safeReturnTo(value: string | undefined | null): string {
  const v = String(value ?? '').trim()
  if (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\') || v.startsWith('/api/') || /[\r\n]/.test(v)) return '/'
  return v
}
