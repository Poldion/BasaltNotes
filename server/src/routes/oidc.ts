import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { publicUser, requireScope, setSessionCookie } from '../auth.js'
import { requestLang, translateMessage, type Lang } from '../i18n.js'
import { ApiError } from '../lib/errors.js'
import { APP_RETURN, OIDC_COOKIE, safeReturnTo, type OidcResult } from '../oidc.js'
import { Register, Services, T } from './common.js'

const COOKIE_PATH = '/api/v1/auth/oidc'

/** Anmeldung über OpenID Connect (SSO). Die Pfade unter /auth/oidc sind ohne Anmeldung erreichbar (siehe PUBLIC_API). */
export const registerOidc: Register = (app: FastifyInstance, s: Services) => {
  const oidc = s.oidc!

  app.get('/auth/oidc', { schema: { tags: T.system, summary: 'SSO-Einstellungen für die Anmeldeseite {enabled, name, password_login, base_url}' } }, async () => {
    const c = oidc.settings
    // base_url: SSO klappt nur unter dieser Adresse (Rücksprung und Cookie) – die Oberfläche wechselt bei Bedarf dorthin
    return c ? { enabled: true, name: c.name, password_login: c.passwordLogin, base_url: new URL(s.config.baseUrl).origin } : { enabled: false, name: null, password_login: 'on', base_url: null }
  })

  app.post(
    '/auth/oidc/start',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: T.system,
        summary: 'SSO-Anmeldung beginnen {return_to?, link?, app?} → {url, app_secret?}; link=true verbindet das angemeldete Konto, app=true für die Android-App',
        body: { type: ['object', 'null'], properties: { return_to: { type: 'string' }, link: { type: 'boolean' }, app: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const b = (req.body ?? {}) as { return_to?: string; link?: boolean; app?: boolean }
      let linkUserId: string | null = null
      if (b.link) {
        const p = req.principal
        if (p?.kind !== 'session' || !p.userId) throw new ApiError('unauthorized', 'Anmeldung erforderlich.')
        // Der Pfad ist öffentlich, daher prüft der allgemeine Hook hier kein CSRF-Token
        if (req.headers['x-csrf-token'] !== p.csrf) throw new ApiError('forbidden', 'CSRF-Token fehlt oder ist ungültig.')
        linkUserId = p.userId
      }
      const { url, browser } = await oidc.start({ returnTo: b.return_to, linkUserId, app: !!b.app })
      // Die App öffnet den Anbieter im Browser des Geräts; das Geheimnis behält sie und zeigt es beim Einlösen vor
      if (b.app) return { url, app_secret: browser }
      reply.setCookie(OIDC_COOKIE, browser, { path: COOKIE_PATH, httpOnly: true, sameSite: 'lax', secure: req.protocol === 'https', maxAge: 600 })
      return { url }
    },
  )

  /** Verbinden (link) oder anmelden – gemeinsam für Browser und App */
  const complete = (req: FastifyRequest, reply: FastifyReply, r: OidcResult): { linked: boolean } => {
    if (r.linkUserId) {
      // Verbinden nur für das Konto, das gerade noch angemeldet ist
      if (req.principal?.kind !== 'session' || req.principal.userId !== r.linkUserId) throw new ApiError('unauthorized', 'Anmeldung erforderlich.')
      s.auth.linkOidc(r.linkUserId, r.issuer, r.claims.sub)
      return { linked: true }
    }
    const u = oidc.resolveUser(r.claims, r.issuer)
    const sess = s.auth.createSession(u)
    setSessionCookie(reply, sess.id, sess.expires, req.protocol === 'https')
    return { linked: false }
  }

  app.get('/auth/oidc/callback', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags: T.system, summary: 'Rücksprung vom Anmeldedienst (leitet zur Oberfläche bzw. zur App weiter)', hide: true } as any }, async (req, reply) => {
    const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : ''
    const browser = req.cookies?.[OIDC_COOKIE]
    reply.clearCookie(OIDC_COOKIE, { path: COOKIE_PATH })
    const row = oidc.takeState(query)
    const lang = requestLang(req)
    let returnTo = '/'
    let linking = false
    try {
      const r = await oidc.callback(row, query, browser)
      returnTo = r.returnTo
      linking = !!r.linkUserId
      // App: Ergebnis ablegen, die App holt es mit Code und Geheimnis in ihren WebView
      if (row?.app) return appReturn(reply, lang, { code: oidc.createHandoff(row, r) })
      const done = complete(req, reply, r)
      return reply.redirect(done.linked ? withParam(returnTo, 'sso', 'linked') : safeReturnTo(returnTo))
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError('internal_error', 'Interner Fehler.')
      req.log.warn({ code: err.code, details: err.details, msg: err.message }, 'SSO sign-in failed')
      const message = translateMessage(err.message, lang)
      if (row?.app) return appReturn(reply, lang, { error: message })
      return reply.redirect(withParam(linking ? returnTo : '/login', 'sso_error', message))
    }
  })

  app.post(
    '/auth/oidc/app',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: T.system,
        summary: 'Android-App: Anmeldung aus dem Browser übernehmen {code, secret} → setzt das Sitzungs-Cookie, liefert {return_to, linked}',
        body: { type: 'object', properties: { code: { type: 'string' }, secret: { type: 'string' } }, required: ['code', 'secret'] },
      },
    },
    async (req, reply) => {
      const b = req.body as { code: string; secret: string }
      const r = oidc.redeemHandoff(b.code, b.secret)
      const done = complete(req, reply, r)
      return { return_to: safeReturnTo(r.returnTo), linked: done.linked }
    },
  )

  app.delete('/auth/oidc/link', { schema: { tags: T.system, summary: 'SSO-Verbindung des eigenen Kontos lösen (nur mit Passwort)' } }, async (req) => {
    const p = req.principal!
    if (!p.userId) throw new ApiError('forbidden', 'Nur für angemeldete Benutzer.')
    return s.auth.unlinkOidc(p.userId)
  })

  app.delete('/users/:id/sso', { schema: { tags: T.system, summary: 'SSO-Verbindung eines Benutzers lösen (admin)' } }, async (req) => {
    requireScope(req, 'admin')
    return s.auth.unlinkOidc((req.params as any).id, true)
  })

  app.get('/auth/account', { schema: { tags: T.system, summary: 'Eigenes Konto (Passwort gesetzt, SSO verbunden)' } }, async (req) => {
    const p = req.principal!
    if (!p.userId) throw new ApiError('forbidden', 'Nur für angemeldete Benutzer.')
    const u = publicUser(s.auth.getUser(p.userId))
    return { has_password: u.has_password, sso_linked: u.sso_linked, sso: oidc.settings ? { name: oidc.settings.name, base_url: new URL(s.config.baseUrl).origin } : null }
  })
}

/**
 * Seite im Browser des Handys nach der Anmeldung: springt in die App zurück (basaltnotes://sso).
 * Ohne Klick blockieren manche Browser den Wechsel in eine App, daher zusätzlich ein Knopf.
 */
function appReturn(reply: FastifyReply, lang: Lang, params: { code?: string; error?: string }) {
  const target = `${APP_RETURN}?${new URLSearchParams(params as Record<string, string>).toString()}`
  const de = lang === 'de'
  const title = params.error ? (de ? 'Anmeldung fehlgeschlagen' : 'Sign-in failed') : de ? 'Angemeldet' : 'Signed in'
  const text = params.error ?? (de ? 'Zurück zur BasaltNotes-App …' : 'Returning to the BasaltNotes app …')
  const button = de ? 'Zurück zur App' : 'Back to the app'
  const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f5f4f0;color:#222;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
@media (prefers-color-scheme:dark){body{background:#1a1c20;color:#eee}}main{max-width:360px;text-align:center}
a{display:inline-block;margin-top:16px;padding:12px 20px;border-radius:8px;background:#b5532a;color:#fff;text-decoration:none;font-weight:600}</style></head>
<body><main><h1 style="font-size:20px">${esc(title)}</h1><p>${esc(text)}</p><a href="${esc(target)}">${esc(button)}</a></main>
<script>location.replace(${JSON.stringify(target).replace(/</g, '\u003c')})</script></body></html>`
  return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(html)
}

function withParam(path: string, key: string, value: string): string {
  const safe = safeReturnTo(path)
  return `${safe}${safe.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`
}
