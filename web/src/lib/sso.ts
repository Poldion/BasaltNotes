/**
 * Anmeldung über SSO (OpenID Connect). Im Browser geht es direkt zum Anbieter und zurück. In der Android-App öffnet
 * sich der Anbieter im Browser des Geräts; danach springt der Browser mit einem Einmal-Code zurück in die App
 * (basaltnotes://sso), und die App lädt /sso?code=… – dort tauscht finishAppSso den Code gegen die Sitzung.
 */
import { api } from './api'
import { nativeApp } from './native'

const SECRET_KEY = 'basalt:ssoSecret'

/** Im Browser immer; in der App erst ab der Version, die den Rücksprung kann */
export const ssoAvailable = !nativeApp || typeof nativeApp.openSso === 'function'

export async function beginSso(returnTo: string, link = false): Promise<void> {
  if (nativeApp?.openSso) {
    const r = await api<{ url: string; app_secret: string }>('/auth/oidc/start', { body: { return_to: returnTo, link, app: true } })
    try {
      localStorage.setItem(SECRET_KEY, r.app_secret)
    } catch {
      /* ohne Speicher klappt das Einlösen nicht – die Meldung kommt dann vom Server */
    }
    nativeApp.openSso(r.url)
    return
  }
  const r = await api<{ url: string }>('/auth/oidc/start', { body: { return_to: returnTo, link } })
  window.location.assign(r.url)
}

/** Code aus dem Rücksprung einlösen; setzt das Sitzungs-Cookie */
export async function finishAppSso(code: string): Promise<{ return_to: string; linked: boolean }> {
  let secret = ''
  try {
    secret = localStorage.getItem(SECRET_KEY) ?? ''
    localStorage.removeItem(SECRET_KEY)
  } catch {
    /* s. o. */
  }
  return api('/auth/oidc/app', { body: { code, secret } })
}

/** Parameter des Rücksprungs in die App (/sso?code=… bzw. ?error=…) */
export function appSsoParams(): { code: string | null; error: string | null } | null {
  if (location.pathname !== '/sso') return null
  const p = new URLSearchParams(location.search)
  return { code: p.get('code'), error: p.get('error')?.slice(0, 300) ?? null }
}
