import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { applyChanges, joinBody, splitBody } from '../src/chat/edit.js'
import { rankSections, splitManual } from '../src/chat/help.js'
import { FakeLlm, makeApp } from './helpers.js'

const A = '/api/v1'

describe('Abschnitte einer Notiz', () => {
  const body = '# Kefir\n\nEin Koboldmagier.\n\n## Geschichte\n\nAlt und lang.\n\n<!-- basalt:block key=x -->\nVom Kurator\n<!-- /basalt:block -->\n\n## Ort\n\nPhandalin\n'

  it('teilt an Überschriften und erkennt verwaltete Bereiche', () => {
    const s = splitBody(body)
    expect(s.map((x) => x.heading)).toEqual(['# Kefir', '## Geschichte', '## Ort'])
    expect(s[1].protected).toBe(true)
    expect(joinBody(s)).toBe(body)
  })

  it('übernimmt nur erlaubte Änderungen und hängt neue Abschnitte an', () => {
    const s = splitBody(body)
    const r = applyChanges(s, [
      { section: 3, text: '## Ort\nPhandalin, im Gasthaus Steinhügel.' },
      { section: 2, text: 'Darf nicht geändert werden' },
      { section: 9, text: 'Gibt es nicht' },
      { section: 'neu', heading: 'Verbündete', text: '- [[Sildar]]' },
    ])
    expect(r.applied).toBe(2)
    const out = joinBody(r.sections)
    expect(out).toContain('## Ort\n\nPhandalin, im Gasthaus Steinhügel.\n')
    expect(out).not.toContain('## Ort\n## Ort')
    expect(out).toContain('Vom Kurator')
    expect(out).toContain('## Verbündete\n\n- [[Sildar]]')
  })
})

describe('Handbuch als Hilfe', () => {
  const md = fs.readFileSync(path.resolve(__dirname, '..', '..', 'docs', 'handbuch.md'), 'utf8')
  const sections = splitManual(md)

  it('findet den passenden Abschnitt', () => {
    expect(sections.length).toBeGreaterThan(20)
    expect(rankSections(sections, 'Wie richte ich Single Sign-On mit Authentik ein?')[0].section.title).toContain('Single Sign-On')
    expect(rankSections(sections, 'Wie installiere ich die Android-App?')[0].section.path.join(' ')).toMatch(/Android/)
  })
})

describe('Chat: Hilfe und Bearbeiten', () => {
  const llm = new FakeLlm([
    { match: /RÜCKMELDUNG ZUM ENTWURF: kürzer/, result: { summary: 'Kürzer gefasst.', changes: [{ section: 2, text: 'Steinhügel, Phandalin.' }] } },
    { match: /AUFTRAG: Ergänze den Wohnort/, result: { summary: 'Ich ergänze den Wohnort im Abschnitt Ort.', changes: [{ section: 2, text: 'Phandalin, im Gasthaus Steinhügel.' }] } },
    { match: /AUFTRAG: Mach nichts/, result: { summary: 'Da ist nichts zu ändern.', changes: [] } },
    { match: /ZWEITE NOTIZ \(geht darin auf\): „Yoshi“/, result: { summary: 'Ich verbinde beide Beschreibungen.', changes: [{ section: 1, text: 'Josh ist Barde und spielt Laute. Früher nannte man ihn Yoshi.' }] } },
  ])
  let ctx: Awaited<ReturnType<typeof makeApp>>
  let noteId = ''
  const req = async (method: string, url: string, body?: any, headers: Record<string, string> = ctx.auth) => {
    const r = await ctx.app.inject({ method: method as any, url, payload: body, headers })
    return { status: r.statusCode, json: r.json() as any }
  }

  beforeAll(async () => {
    ctx = await makeApp(llm)
    const n = await req('POST', `${A}/vaults/notizen/notes`, { title: 'Kefir', body: 'Ein Koboldmagier.\n\n## Ort\n\nPhandalin\n' })
    noteId = n.json.id
  })
  afterAll(async () => ctx?.cleanup())

  const raw = async () => (await req('GET', `${A}/vaults/notizen/notes/${noteId}`)).json.raw as string

  it('Hilfe antwortet aus dem Handbuch und nennt die Abschnitte', async () => {
    llm.textAnswer = 'Unter Einstellungen → Benutzer.'
    const r = await req('POST', `${A}/help/chat`, { question: 'Wie lege ich einen neuen Benutzer an?' })
    expect(r.status).toBe(200)
    expect(r.json.answer).toBe('Unter Einstellungen → Benutzer.')
    expect(r.json.sources.length).toBeGreaterThan(0)
    expect(r.json.sources[0].url).toMatch(/^https:\/\/github\.com\/Poldion\/BasaltNotes\/blob\/main\/docs\/handbuch\.md#/)
    const prompt = llm.textCalls.at(-1)!.messages.at(-1)!.content
    expect(prompt).toContain('HANDBUCH:')
    // Englische Oberfläche: englisches Handbuch
    const en = await req('POST', `${A}/help/chat`, { question: 'How do I add a user?' }, { ...ctx.auth, 'x-basalt-lang': 'en' })
    expect(en.json.sources[0].url).toContain('manual.md')
  })

  it('Vorschlag zeigt die Änderung, speichert aber nichts', async () => {
    const before = await raw()
    const r = await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: noteId, instruction: 'Ergänze den Wohnort', stream: false })
    expect(r.status).toBe(200)
    expect(r.json.summary).toBe('Ich ergänze den Wohnort im Abschnitt Ort.')
    expect(r.json.proposal.diff).toContain('+Phandalin, im Gasthaus Steinhügel.')
    expect(await raw()).toBe(before)
    // Nachbessern: neuer Vorschlag auf Basis des Entwurfs, der alte gilt nicht mehr
    const r2 = await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: noteId, instruction: 'kürzer', replaces: r.json.proposal.id, stream: false })
    expect(r2.json.proposal.diff).toContain('+Steinhügel, Phandalin.')
    expect((await req('POST', `${A}/vaults/notizen/chat/edit/${r.json.proposal.id}/accept`)).status).toBe(409)
    // Übernehmen speichert
    const ok = await req('POST', `${A}/vaults/notizen/chat/edit/${r2.json.proposal.id}/accept`)
    expect(ok.status).toBe(200)
    expect(await raw()).toContain('## Ort\n\nSteinhügel, Phandalin.')
  })

  it('Nichts zu ändern: nur eine Erklärung, kein Vorschlag', async () => {
    const r = await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: noteId, instruction: 'Mach nichts', stream: false })
    expect(r.json).toEqual({ summary: 'Da ist nichts zu ändern.', proposal: null })
  })

  it('Inzwischen geänderte Notiz wird nicht überschrieben', async () => {
    const r = await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: noteId, instruction: 'Ergänze den Wohnort', stream: false })
    const cur = (await req('GET', `${A}/vaults/notizen/notes/${noteId}`)).json
    const put = await ctx.app.inject({ method: 'PUT', url: `${A}/vaults/notizen/notes/${noteId}`, payload: { raw: `${cur.raw}\nNoch etwas.\n` }, headers: { ...ctx.auth, 'if-match': cur.version } })
    expect(put.statusCode).toBe(200)
    const acc = await req('POST', `${A}/vaults/notizen/chat/edit/${r.json.proposal.id}/accept`)
    expect(acc.status).toBe(409)
    expect(await raw()).toContain('Noch etwas.')
  })

  it('Rechte und Schalter', async () => {
    const reader = ctx.services.auth.createToken({ name: 'leser', grants: [{ vault: 'notizen', access: 'read' }] })
    const h = { authorization: `Bearer ${reader.token}` }
    expect((await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: noteId, instruction: 'Ergänze den Wohnort', stream: false }, h)).status).toBe(403)
    expect((await req('POST', `${A}/help/chat`, { question: 'Wie lege ich einen Benutzer an?' }, h)).status).toBe(200)
    // Kurator-Vorschläge lassen sich hier nicht übernehmen
    ctx.services.db.run(
      "INSERT INTO proposals (id, vault, run_id, campaign, note_id, op, kind, title, reason, confidence, status, created) VALUES ('k1','notizen',NULL,NULL,?,'{\"op\":\"delete\"}','delete','Löschen','',1,'open','x')",
      noteId,
    )
    expect((await req('POST', `${A}/vaults/notizen/chat/edit/k1/accept`)).status).toBe(403)
    ctx.services.config.features!.chat = false
    expect((await req('POST', `${A}/help/chat`, { question: 'Hilfe' })).status).toBe(403)
    expect((await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: noteId, instruction: 'x', stream: false })).status).toBe(403)
    ctx.services.config.features!.chat = true
  })

  it('Zwei Notizen zusammenführen: Text, Alias, Links, Papierkorb', async () => {
    const josh = (await req('POST', `${A}/vaults/notizen/notes`, { title: 'Josh', body: 'Josh ist Barde.\n' })).json
    const yoshi = (await req('POST', `${A}/vaults/notizen/notes`, { title: 'Yoshi', body: 'Yoshi spielt Laute.\n', frontmatter: { ort: 'Phandalin' } })).json
    const links = (await req('POST', `${A}/vaults/notizen/notes`, { title: 'Abend', body: 'Wir trafen [[Yoshi]] im Gasthaus.\n' })).json
    expect((await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: josh.id, merge_id: josh.id, instruction: 'x', stream: false })).status).toBe(400)
    const r = await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: josh.id, merge_id: yoshi.id, instruction: 'Führe die beiden zusammen', stream: false })
    expect(r.status).toBe(200)
    expect(r.json.proposal.title).toBe('Zusammenführen: Yoshi → Josh')
    expect(r.json.proposal.merge).toMatchObject({ other_title: 'Yoshi', aliases: ['Yoshi'], links: 1, properties: ['ort'], mode: 'ai' })
    expect(r.json.proposal.diff).toContain('+Josh ist Barde und spielt Laute.')
    // Noch nichts geändert
    expect((await req('GET', `${A}/vaults/notizen/notes/${yoshi.id}`)).status).toBe(200)
    expect((await req('POST', `${A}/vaults/notizen/chat/edit/${r.json.proposal.id}/accept`)).status).toBe(200)
    const kept = (await req('GET', `${A}/vaults/notizen/notes/${josh.id}`)).json
    expect(kept.raw).toContain('Josh ist Barde und spielt Laute.')
    expect(kept.raw).toMatch(/aliases:[\s\S]*Yoshi/)
    expect(kept.raw).toContain('ort: Phandalin')
    expect((await req('GET', `${A}/vaults/notizen/notes/${yoshi.id}`)).status).toBe(404)
    expect((await req('GET', `${A}/vaults/notizen/notes/${links.id}`)).json.raw).toContain('[[Josh')
  })

  it('Zu lang fürs Modell: Zusammenführen ohne KI, nichts geht verloren', async () => {
    const a = (await req('POST', `${A}/vaults/notizen/notes`, { title: 'Lang A', body: 'Kurz.\n' })).json
    const long = 'Sehr langer Text. '.repeat(1200)
    const b = (await req('POST', `${A}/vaults/notizen/notes`, { title: 'Lang B', body: `${long}\n` })).json
    const calls = llm.calls.length
    const r = await req('POST', `${A}/vaults/notizen/chat/edit`, { note_id: a.id, merge_id: b.id, instruction: 'Zusammenführen', stream: false })
    expect(llm.calls.length).toBe(calls)
    expect(r.json.proposal.merge.mode).toBe('plain')
    expect(r.json.summary).toContain('ohne KI')
    expect((await req('POST', `${A}/vaults/notizen/chat/edit/${r.json.proposal.id}/accept`)).status).toBe(200)
    const kept = (await req('GET', `${A}/vaults/notizen/notes/${a.id}`)).json.raw
    expect(kept).toContain('Zusammengeführt aus Lang B')
    expect(kept).toContain(long.trim().slice(0, 200))
  })
})
