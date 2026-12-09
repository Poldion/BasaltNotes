import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeLlm, makeApp } from './helpers.js'

const V = '/api/v1/vaults/dnd'
const base = { events: [], quests: [], facts: [], relations: [] }

const SHEET_DOC = 'CHARAKTERBOGEN Lyra Sternwind, Elfe, Magierin Stufe 3, chaotisch gut. STÄ 8 GES 14. RK 12, TP 14. Mag Tee.'

let ctx: Awaited<ReturnType<typeof makeApp>>
const llm = new FakeLlm([
  // Steckbrief (zweiter Aufruf, „DOKUMENT:“ vorneweg)
  {
    match: /^DOKUMENT:/,
    result: {
      properties: { class: 'Magierin', level: '3', race: 'Elfe', alignment: 'chaotisch gut', background: 'Weise aus dem Turm' },
      sections: { Attribute: '| STÄ | GES |\n|---|---|\n| 8 (−1) | 14 (+2) |', Kampfwerte: '- RK 12\n- TP 14', Weiteres: 'Mag Tee.' },
    },
  },
  {
    match: /QUELLE-EINS/,
    result: {
      ...base,
      entities: [
        {
          name: 'Sir Dietmar',
          type: 'character',
          mentioned_as: [],
          summary: 'Menschlicher Paladin.',
          facts: [
            { text: 'Er hat RK 18 und 14 TP.', section: 'Kampfwerte' },
            { text: 'Er führt den Deckel als Schild.', section: 'ausrüstung' },
            { text: 'Er misstraut allem, was grün ist.', section: '' },
          ],
          properties: { class: 'Paladin' },
          visibility: 'players',
          confidence: 0.95,
        },
      ],
    },
  },
  {
    match: /QUELLE-ZWEI/,
    result: {
      ...base,
      entities: [
        {
          name: 'Sir Dietmar',
          type: 'character',
          mentioned_as: [],
          summary: '',
          facts: [
            { text: 'Er hat RK 18 und 14 TP.', section: 'Kampfwerte' },
            { text: 'Er spielt gern Karten.', section: 'Persönlichkeit' },
          ],
          properties: {},
          visibility: 'players',
          confidence: 0.95,
        },
      ],
    },
  },
  {
    match: /BOGEN-DIETMAR|BOGEN-KORVIN/,
    result: {
      ...base,
      sheet_of: null,
      entities: [
        {
          name: 'Sir Dietmar',
          type: 'character',
          mentioned_as: [],
          summary: '',
          facts: ['Er ist Magier der Stufe 3.'],
          properties: {},
          visibility: 'players',
          confidence: 0.95,
        },
      ],
    },
  },
  {
    match: /CHARAKTERBOGEN Lyra/,
    result: {
      ...base,
      sheet_of: 'Lyra Sternwind',
      entities: [
        {
          name: 'Lyra Sternwind',
          type: 'character',
          mentioned_as: [],
          summary: 'Elfische Magierin.',
          facts: ['Sie ist eine Elfe.', 'Sie ist Magierin der Stufe 3.', 'Sie hat RK 12.', 'Sie hat 14 TP.', 'Sie mag Tee.'],
          properties: {},
          visibility: 'players',
          confidence: 0.95,
        },
      ],
    },
  },
])

async function curate(text: string, extra: Record<string, unknown> = {}) {
  const r = await ctx.app.inject({ method: 'POST', url: `${V}/inbox`, headers: ctx.auth, payload: { text, campaign: 'Tests', curate: 'auto', ...extra } })
  expect(r.statusCode).toBe(202)
  await ctx.services.jobs.drain()
}
const note = async (title: string) => (await ctx.app.inject({ method: 'GET', url: `${V}/notes/by-title?title=${encodeURIComponent(title)}`, headers: ctx.auth })).json() as any

beforeAll(async () => {
  ctx = await makeApp(llm)
})
afterAll(async () => ctx?.cleanup())

describe('Kurator sortiert nach Abschnitten', () => {
  it('legt Fakten in die Abschnitte der Vorlage, Rest in den Sammelabschnitt', async () => {
    await curate('QUELLE-EINS: Bericht über Sir Dietmar.')
    const n = await note('Sir Dietmar')
    expect(n.frontmatter.class).toBe('Paladin')
    const under = (heading: string, text: string) => new RegExp(`## ${heading}\\n<!-- basalt:block [^>]*-->\\n[^]*?${text}`).test(n.body)
    expect(under('Überblick', 'Menschlicher Paladin')).toBe(true)
    expect(under('Kampfwerte', 'RK 18 und 14 TP')).toBe(true)
    expect(under('Ausrüstung', 'Deckel als Schild')).toBe(true)
    expect(under('Aus den Sessions', 'misstraut allem')).toBe(true)
  })

  it('trägt nichts doppelt ein, was die Notiz schon sagt', async () => {
    await curate('QUELLE-ZWEI: Noch ein Bericht.')
    const n = await note('Sir Dietmar')
    expect(n.body.match(/RK 18 und 14 TP/g)).toHaveLength(1)
    expect(n.body).toMatch(/## Persönlichkeit\n<!-- basalt:block [^>]*-->\n- Er spielt gern Karten\./)
  })
})

describe('Steckbrief', () => {
  it('baut aus einem Charakterbogen die Notiz vollständig auf', async () => {
    await curate(SHEET_DOC)
    const n = await note('Lyra Sternwind')
    expect(n.frontmatter).toMatchObject({ class: 'Magierin', level: 3, race: 'Elfe', alignment: 'chaotisch gut' })
    // Nicht im Dokument → nicht übernommen (geraten)
    expect(n.frontmatter.background).toBeUndefined()
    expect(n.body).toMatch(/## Attribute\n<!-- basalt:block [^>]*-->\n\| STÄ \| GES \|/)
    expect(n.body).toMatch(/## Kampfwerte\n<!-- basalt:block [^>]*-->\n- RK 12\n- TP 14/)
    // Fakten, die der Steckbrief schon enthält, stehen nicht noch einmal da; der Rest bleibt erhalten
    expect(n.body.match(/RK 12/g)).toHaveLength(1)
    expect(n.body).toContain('Mag Tee.')
    const run = ctx.services.db.get<any>("SELECT extraction FROM runs WHERE input LIKE '%CHARAKTERBOGEN Lyra%'")
    expect(JSON.parse(run.extraction).entities[0].sheet).toBeTruthy()
  })

  it('ein nur vermuteter Steckbrief ersetzt den vorhandenen nicht', async () => {
    const before = (await note('Lyra Sternwind')).blocks.filter((b: any) => b.key.startsWith('steckbrief@')).map((b: any) => b.content)
    await curate(`${SHEET_DOC} (ohne Haken)`)
    const after = (await note('Lyra Sternwind')).blocks.filter((b: any) => b.key.startsWith('steckbrief@')).map((b: any) => b.content)
    expect(after).toEqual(before)
  })

  it('ein erneut eingelesener Bogen ersetzt den alten Steckbrief statt ihn zu verdoppeln', async () => {
    await curate(`${SHEET_DOC} (überarbeitet)`, { sheet: true })
    const n = await note('Lyra Sternwind')
    expect(n.body.match(/\| STÄ \| GES \|/g)).toHaveLength(1)
    expect(n.body.match(/RK 12/g)).toHaveLength(1)
    expect(n.blocks.filter((b: any) => b.key.startsWith('steckbrief@')).length).toBeGreaterThanOrEqual(2)
  })
})

describe('Steckbrief neu aufbauen', () => {
  it('ersetzt beim erneuten Einlesen, was der Kurator früher einsortiert hat; Sessions und Felder', async () => {
    const before = await note('Sir Dietmar')
    expect(before.body).toContain('RK 18 und 14 TP')
    await curate('BOGEN-DIETMAR Sir Dietmar, jetzt Magierin Stufe 3, Elfe, chaotisch gut. STÄ 8 GES 14. RK 12, TP 14. Mag Tee.', { sheet: true })
    const n = await note('Sir Dietmar')
    // Alte einsortierte Angaben weg, Session-Einträge bleiben
    expect(n.body).not.toContain('RK 18 und 14 TP')
    expect(n.body).not.toContain('Deckel als Schild')
    expect(n.body).toContain('misstraut allem')
    expect(n.body).toMatch(/## Kampfwerte\n<!-- basalt:block key="steckbrief@kampfwerte"[^>]*-->\n- RK 12/)
    // Felder aus dem Bogen direkt gesetzt, auch wenn vorher etwas anderes dastand
    expect(n.frontmatter).toMatchObject({ class: 'Magierin', level: 3, race: 'Elfe' })
    const open = ctx.services.db.all<any>("SELECT kind FROM proposals WHERE status = 'open' AND note_id = ?", n.id)
    expect(open.filter((p: any) => ['update_property', 'contradiction'].includes(p.kind))).toHaveLength(0)
  })

  it('entfernt doppelte Teile zwischen Abschnitten und lässt sie, wo sie hingehören', async () => {
    const { dedupeSections } = await import('../src/curator/curator.js')
    const angriffe = '| Name | Bonus | Schaden |\n|---|---|---|\n| Langschwert | +5 | 1W8+3 Hieb |\n| Dolch | +4 | 1W4+2 Stich |'
    const out = dedupeSections({
      Kampfwerte: `| RK | TP |\n|---|---|\n| 13 | 10 |\n\n**Angriffe:**\n\n${angriffe}`,
      'Angriffe & Zauber': angriffe,
    })
    expect(out.Kampfwerte).toBe('| RK | TP |\n|---|---|\n| 13 | 10 |')
    expect(out['Angriffe & Zauber']).toBe(angriffe)
  })

  it('ein hochgeladener Bogen wird zur Notiz der Figur, ohne eigene Notiz mit dem Rohtext', async () => {
    const boundary = '----basalt-sheet'
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="sheet"\r\n\r\ntrue\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="campaign"\r\n\r\nTests\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="dietmar-bogen.txt"\r\nContent-Type: text/plain\r\n\r\n`),
      Buffer.from('BOGEN-KORVIN Sir Dietmar, Magierin Stufe 3, Elfe, chaotisch gut. STÄ 8 GES 14. RK 12, TP 14. Mag Tee.'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const r = await ctx.app.inject({ method: 'POST', url: `${V}/inbox/upload`, payload: body, headers: { ...ctx.auth, 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(r.statusCode).toBe(202)
    expect(r.json().note_id).toBeNull()
    await ctx.services.jobs.drain()
    expect((await ctx.app.inject({ method: 'GET', url: `${V}/notes/by-title?title=dietmar-bogen`, headers: ctx.auth })).statusCode).toBe(404)
    const n = await note('Sir Dietmar')
    expect(n.body.trimEnd()).toMatch(/## Originaldatei\n<!-- basalt:block [^>]*-->\n!\[\[dietmar-bogen\.txt\]\]\n<!-- \/basalt:block -->$/)
    expect(n.body.match(/\| STÄ \| GES \|/g)).toHaveLength(1)
    const inbox = ctx.services.db.get<any>("SELECT note_id FROM inbox WHERE id = ?", r.json().inbox_id)
    expect(inbox.note_id).toBe(n.id)
  })
})

describe('Vorlagen älterer Vaults', () => {
  it('ersetzt nur unveränderte alte Standardvorlagen', async () => {
    const v = ctx.services.vaults.get('dnd')
    const dir = path.join(v.dir, '.basalt')
    fs.writeFileSync(path.join(dir, 'templates', 'character.md'), '# {{title}}\n\n## Hintergrund\n\n## Aus den Sessions\n')
    fs.writeFileSync(path.join(dir, 'templates', 'npc.md'), '# {{title}}\n\n## Eigene Gliederung\n')
    const file = path.join(dir, 'vault.yaml')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^preset_revision:.*$/m, 'preset_revision: 4'))
    v.loadConfig()
    expect(fs.readFileSync(path.join(dir, 'templates', 'character.md'), 'utf8')).toContain('## Kampfwerte')
    expect(fs.readFileSync(path.join(dir, 'templates', 'npc.md'), 'utf8')).toBe('# {{title}}\n\n## Eigene Gliederung\n')
  })

  it('entfernt leere Platzhalter aus Vorlagen bei neu angelegten Notizen', async () => {
    const { withoutPlaceholders } = await import('../src/curator/curator.js')
    expect(withoutPlaceholders('# R\n\n## Zutaten\n\n- \n\n## Zubereitung\n\n1. \n\n## Notizen\n')).toBe('# R\n\n## Zutaten\n\n## Zubereitung\n\n## Notizen\n')
  })
})
