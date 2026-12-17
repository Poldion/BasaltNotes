import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeLlm, makeApp } from './helpers.js'

let ctx: Awaited<ReturnType<typeof makeApp>>
let A: Record<string, string>
let B: Record<string, string>
let C: Record<string, string>

const call = async (method: string, url: string, headers: Record<string, string>, payload?: unknown) => {
  const r = await ctx.app.inject({ method: method as any, url: `/api/v1${url}`, headers, payload: payload as any })
  return { status: r.statusCode, json: r.json() as any }
}
const claim = (who: Record<string, string>, body: Record<string, unknown>) => call('POST', '/resources/claim', who, { holder: 'Agent', ...body })

beforeAll(async () => {
  ctx = await makeApp(new FakeLlm([]))
  const tok = (name: string) => ({ authorization: `Bearer ${ctx.services.auth.createToken({ name, vaults: '*', scopes: ['read', 'write'] }).token}` })
  A = tok('agent-a')
  B = tok('agent-b')
  C = tok('agent-c')
  const r = await ctx.app.inject({ method: 'PUT', url: '/api/v1/plugins/resources', headers: ctx.auth, payload: { enabled: true } })
  expect(r.statusCode).toBe(200)
})
afterAll(async () => ctx?.cleanup())

describe('Ressourcen belegen und sperren', () => {
  it('markiert „in Benutzung“ – mehrere gleichzeitig, mit Hinweis auf die anderen', async () => {
    const a = await claim(A, { resource: 'projekt:Alpha', purpose: 'Doku überarbeiten' })
    expect(a.status).toBe(200)
    expect(a.json.claim).toMatchObject({ resource: 'projekt:Alpha', mode: 'use', holder: 'Agent', purpose: 'Doku überarbeiten' })
    const b = await claim(B, { resource: 'projekt:Alpha', purpose: 'Tests laufen lassen' })
    expect(b.status).toBe(200)
    expect(b.json.others.map((c: any) => c.purpose)).toEqual(['Doku überarbeiten'])
    // Sperren geht nicht, solange andere dran sind
    const lock = await claim(C, { resource: 'projekt:Alpha', mode: 'lock', purpose: 'Release' })
    expect(lock.status).toBe(409)
    expect(lock.json.error.details.blockers).toHaveLength(2)
    for (const id of [a.json.claim.id]) expect((await call('POST', `/resources/claims/${id}/release`, A, {})).status).toBe(200)
    expect((await call('POST', `/resources/claims/${b.json.claim.id}/release`, B, {})).status).toBe(200)
  })

  it('eine Sperre ist exklusiv und gilt auch für Teile („projekt:Beta“ → „projekt:Beta/docs“)', async () => {
    const a = await claim(A, { resource: 'projekt:Beta', mode: 'lock', purpose: 'Release 1.0' })
    expect(a.status).toBe(200)
    const b = await claim(B, { resource: 'projekt:Beta/docs', purpose: 'Tippfehler' })
    expect(b.status).toBe(409)
    expect(b.json.error.message).toContain('projekt:Beta')
    expect(b.json.error.message).toContain('Release 1.0')
    // Ein anderes Projekt mit ähnlichem Namen ist frei
    expect((await claim(B, { resource: 'projekt:Betamax', purpose: 'x' })).status).toBe(200)
    const st = await call('GET', `/resources/status?resource=${encodeURIComponent('projekt:beta/docs')}`, C)
    expect(st.json).toMatchObject({ free: false, locked: true })
    // Erneut belegen mit demselben Halter = verlängern
    const again = await claim(A, { resource: 'projekt:Beta', mode: 'lock', purpose: 'Release 1.0, Teil 2' })
    expect(again.json).toMatchObject({ renewed: true, claim: { id: a.json.claim.id, purpose: 'Release 1.0, Teil 2' } })
  })

  it('fremde Belegungen: Agenten dürfen sie nicht aufheben, Admins mit force schon – steht im Verlauf', async () => {
    const id = (await call('GET', '/resources', C)).json.claims.find((c: any) => c.resource === 'projekt:Beta').id
    expect((await call('POST', `/resources/claims/${id}/release`, B, {})).status).toBe(403)
    expect((await call('POST', `/resources/claims/${id}/release`, B, { force: true })).status).toBe(403)
    expect((await call('POST', `/resources/claims/${id}/renew`, B, {})).status).toBe(403)
    expect((await call('POST', `/resources/claims/${id}/release`, ctx.auth, { force: true, note: 'hing fest' })).status).toBe(200)
    const h = (await call('GET', `/resources/history?resource=${encodeURIComponent('projekt:Beta')}`, C)).json.items
    expect(h[0]).toMatchObject({ action: 'force_release', resource: 'projekt:Beta' })
    expect(h[0].note).toContain('hing fest')
  })

  it('läuft von selbst ab', async () => {
    const a = await claim(A, { resource: 'host:testhost', mode: 'lock', purpose: 'Neustart', ttl_minutes: 5 })
    ctx.services.db.run("UPDATE plugin_resources_claims SET expires = '2000-01-01T00:00:00.000Z' WHERE id = ?", a.json.claim.id)
    expect((await claim(B, { resource: 'host:testhost', mode: 'lock', purpose: 'Update' })).status).toBe(200)
    const h = (await call('GET', `/resources/history?resource=host:testhost`, C)).json.items.map((x: any) => x.action)
    expect(h).toContain('expire')
  })

  it('Warteschlange: wer wartet, kommt zuerst dran', async () => {
    const a = await claim(A, { resource: 'dienst:db', mode: 'lock', purpose: 'Migration' })
    // B wartet kurz, bekommt nichts, behält aber seinen Platz
    const b1 = await claim(B, { resource: 'dienst:db', mode: 'lock', purpose: 'Backup', wait_seconds: 1 })
    expect(b1.status).toBe(409)
    expect(b1.json.error.details.queue_position).toBe(1)
    await call('POST', `/resources/claims/${a.json.claim.id}/release`, A, {})
    // C kommt nach der Freigabe, darf sich aber nicht vordrängeln
    const c = await claim(C, { resource: 'dienst:db', mode: 'lock', purpose: 'Abfrage' })
    expect(c.status).toBe(409)
    const b2 = await claim(B, { resource: 'dienst:db', mode: 'lock', purpose: 'Backup' })
    expect(b2.status).toBe(200)
    await call('POST', `/resources/claims/${b2.json.claim.id}/release`, B, {})
  })

  it('wartet, bis frei wird', async () => {
    const a = await claim(A, { resource: 'dienst:cache', mode: 'lock', purpose: 'Leeren' })
    const waiting = claim(B, { resource: 'dienst:cache', mode: 'lock', purpose: 'Füllen', wait_seconds: 5 })
    await new Promise((r) => setTimeout(r, 300))
    await call('POST', `/resources/claims/${a.json.claim.id}/release`, A, {})
    const b = await waiting
    expect(b.status).toBe(200)
    expect(b.json.claim.purpose).toBe('Füllen')
  })

  it('meldet Konflikte auf Englisch, wenn gewünscht', async () => {
    const a = await claim(A, { resource: 'dienst:mail', mode: 'lock', purpose: 'Umzug' })
    const b = await call('POST', '/resources/claim', { ...B, 'accept-language': 'en' }, { resource: 'dienst:mail', purpose: 'Lesen', holder: 'B' })
    expect(b.json.error.message).toMatch(/^Resource taken: “dienst:mail” is locked by Agent \(Umzug\) until /)
    await call('POST', `/resources/claims/${a.json.claim.id}/release`, A, {})
  })

  it('prüft Eingaben', async () => {
    expect((await claim(A, { resource: '', purpose: 'x' })).status).toBe(400)
    expect((await claim(A, { resource: 'a', purpose: 'x', ttl_minutes: 99999 })).status).toBe(400)
    expect((await call('POST', '/resources/claim', A, { resource: 'a' })).status).toBe(400)
  })
})

describe('MCP', () => {
  const rpc = async (body: unknown, headers: Record<string, string> = A) => {
    const r = await ctx.app.inject({ method: 'POST', url: '/mcp/resources', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: body as any })
    return { status: r.statusCode, json: r.body ? (r.json() as any) : null }
  }

  it('verlangt ein Token', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {})).status).toBe(401)
  })

  it('meldet sich an und listet die Werkzeuge', async () => {
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    expect(init.json.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'basaltnotes-resources' } })
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.json.result.tools.map((t: any) => t.name)).toEqual(['resources_list', 'resource_status', 'resource_claim', 'resource_renew', 'resource_release'])
  })

  it('belegt, meldet Konflikte als Werkzeugfehler und gibt frei', async () => {
    const tool = (name: string, args: unknown, h = A) => rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }, h)
    const a = await tool('resource_claim', { resource: 'projekt:Gamma', mode: 'lock', purpose: 'Umbau', holder: 'Agent X / Sitzung 1' })
    expect(a.json.result.isError).toBe(false)
    expect(a.json.result.content[0].text).toMatch(/^Claimed: projekt:Gamma: LOCKED by Agent X \/ Sitzung 1/)
    const id = a.json.result.structuredContent.claim.id
    const b = await tool('resource_claim', { resource: 'projekt:Gamma', purpose: 'Lesen', holder: 'Codex' }, B)
    expect(b.json.result.isError).toBe(true)
    expect(b.json.result.content[0].text).toContain('NOT claimed')
    expect(b.json.result.content[0].text).toContain('Umbau')
    const st = await tool('resource_status', { resource: 'projekt:Gamma' }, B)
    expect(st.json.result.content[0].text).toContain('LOCKED')
    expect((await tool('resource_release', { claim_id: id }, B)).json.result.isError).toBe(true)
    const r = await tool('resource_release', { claim_id: id })
    expect(r.json.result.content[0].text).toBe('Released projekt:Gamma.')
    const bad = await tool('resource_claim', { resource: 'x', holder: 'y' })
    expect(bad.json.result.content[0].text).toBe('Error: "purpose" is missing (what the resource is needed for).')
  })

  it('unbekannte Methoden und Werkzeuge', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 9, method: 'resources/list' })).json.error.code).toBe(-32601)
    expect((await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'nope' } })).json.error.code).toBe(-32602)
  })
})
