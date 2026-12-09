import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assemble, splitUnits } from '../src/chat/reorder.js'
import { FakeLlm, makeApp } from './helpers.js'

const A = '/api/v1'
const BODY = [
  '# Sir Dietmar Dringlich',
  '',
  '## Hintergrund',
  '',
  '## Aus den Sessions',
  '<!-- basalt:block key="bogen" source="[[Dietmar_Charakterbogen]]" -->',
  '- Paladin Stufe 1 (Mensch), Leibwächter.',
  '- Er spricht Gemeinsam, Goblinisch und Elfisch.',
  '- Er hat RK 18 und 14 TP.',
  '<!-- /basalt:block -->',
  '<!-- basalt:block key="s1" source="[[Session 1]]" visibility="dm" -->',
  '- Er hat RK 18 und 14 TP.',
  '- Die SL soll Gegner zuerst auf ihn zielen lassen.',
  '<!-- /basalt:block -->',
  '',
  '## Beziehungen',
  '',
  '- führt mit: [[Der Deckel]]',
  '',
].join('\n')

describe('Neu ordnen: Bausteine', () => {
  it('zerlegt Text und Kurator-Bereiche, DM bleibt markiert', () => {
    const { titleLine, units } = splitUnits(BODY, 'Sir Dietmar Dringlich')
    expect(titleLine).toBe('# Sir Dietmar Dringlich')
    expect(units.map((u) => u.text)).toEqual([
      '- Paladin Stufe 1 (Mensch), Leibwächter.',
      '- Er spricht Gemeinsam, Goblinisch und Elfisch.',
      '- Er hat RK 18 und 14 TP.',
      '- Er hat RK 18 und 14 TP.',
      '- Die SL soll Gegner zuerst auf ihn zielen lassen.',
      '- führt mit: [[Der Deckel]]',
    ])
    expect(units.map((u) => u.dm)).toEqual([false, false, false, true, true, false])
  })

  it('setzt nach Gliederung zusammen; Vergessenes landet unter „Weiteres“, DM in DM-Bereichen', () => {
    const { titleLine, units } = splitUnits(BODY, 'Sir Dietmar Dringlich')
    const r = assemble(titleLine, units, { sections: [{ heading: 'Werte', items: [3, 5, 3, 99] }, { heading: 'Überblick', items: [1] }], duplicates: [4] })
    expect(r.dropped).toBe(1)
    expect(r.body).toContain('## Werte\n\n- Er hat RK 18 und 14 TP.\n\n<!-- basalt:block key="geordnet-dm-werte" visibility="dm" -->\n- Die SL soll Gegner zuerst auf ihn zielen lassen.\n<!-- /basalt:block -->')
    expect(r.body).toContain('## Weiteres\n\n- Er spricht Gemeinsam, Goblinisch und Elfisch.\n- führt mit: [[Der Deckel]]')
    expect(r.body.startsWith('# Sir Dietmar Dringlich\n\n## Werte')).toBe(true)
    // Jeder Text (außer der verworfenen Doppelung) kommt genau einmal vor
    expect(r.body.match(/RK 18/g)).toHaveLength(1)
  })

  it('verwirft eine „Doppelung“ nur, wenn ihr Inhalt wirklich schon dasteht', () => {
    const { titleLine, units } = splitUnits('- Er spricht Gemeinsam, Goblinisch und Elfisch.\n- Er spricht Gemein, Goblinisch und Elfisch und ist mit +3 im Kartenspiel geübt.\n- Er hat RK 18.\n', 'X')
    const r = assemble(titleLine, units, { sections: [{ heading: 'Sprachen', items: [1] }, { heading: 'Werte', items: [3] }], duplicates: [2] })
    expect(r.dropped).toBe(0)
    expect(r.body).toContain('## Sprachen\n\n- Er spricht Gemeinsam, Goblinisch und Elfisch.\n- Er spricht Gemein, Goblinisch und Elfisch und ist mit +3 im Kartenspiel geübt.')
  })
})

describe('Neu ordnen im Chat', () => {
  const llm = new FakeLlm([
    {
      match: /BAUSTEINE:/,
      result: {
        summary: 'Ich gliedere nach Überblick, Werte und Beziehungen.',
        sections: [
          { heading: 'Überblick', items: [1, 2] },
          { heading: 'Werte', items: [3, 5] },
          { heading: 'Beziehungen', items: [6] },
        ],
        duplicates: [4],
        properties: { class: 'Paladin', race: 'Mensch', player: '' },
      },
    },
  ])
  let ctx: Awaited<ReturnType<typeof makeApp>>
  let id = ''
  beforeAll(async () => {
    ctx = await makeApp(llm)
    const r = await ctx.app.inject({ method: 'POST', url: `${A}/vaults/dnd/notes`, payload: { type: 'character', title: 'Sir Dietmar Dringlich', body: BODY }, headers: ctx.auth })
    id = (r.json() as any).id
  })
  afterAll(async () => ctx?.cleanup())

  it('schlägt Gliederung und Eigenschaften vor, speichert erst beim Übernehmen', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: `${A}/vaults/dnd/chat/edit`, payload: { note_id: id, instruction: '', action: 'reorder', stream: false }, headers: ctx.auth })
    expect(r.statusCode).toBe(200)
    const p = (r.json() as any).proposal
    expect(p.title).toBe('Neu ordnen: Sir Dietmar Dringlich')
    expect(p.fields).toEqual([
      { name: 'class', label: 'Klasse', value: 'Paladin' },
      { name: 'race', label: 'Volk', value: 'Mensch' },
    ])
    expect((r.json() as any).summary).toContain('1 doppelte Angabe')
    expect((r.json() as any).summary).toContain('bleibt es')
    // Das Modell hat nur Nummern bekommen und zurückgegeben – der Text stammt aus dem Original
    expect(llm.calls.at(-1)!.user).toContain('[4] (nur DM) - Er hat RK 18 und 14 TP.')
    expect(llm.calls.at(-1)!.user).toContain('LEERE EIGENSCHAFTEN: player (Spieler:in), class (Klasse), level (Stufe), race (Volk), background (Hintergrund), alignment (Gesinnung)')
    const before = (await ctx.app.inject({ method: 'GET', url: `${A}/vaults/dnd/notes/${id}`, headers: ctx.auth })).json() as any
    expect(before.frontmatter.class).toBeUndefined()
    const ok = await ctx.app.inject({ method: 'POST', url: `${A}/vaults/dnd/chat/edit/${p.id}/accept`, headers: ctx.auth })
    expect(ok.statusCode).toBe(200)
    const after = (await ctx.app.inject({ method: 'GET', url: `${A}/vaults/dnd/notes/${id}`, headers: ctx.auth })).json() as any
    expect(after.frontmatter).toMatchObject({ class: 'Paladin', race: 'Mensch' })
    expect(after.body).toContain('## Überblick\n\n- Paladin Stufe 1 (Mensch), Leibwächter.')
    expect(after.body).toContain('visibility="dm"')
    // Spieler sehen den DM-Hinweis weiterhin nicht
    const player = ctx.services.auth.createToken({ name: 'spieler', vaults: ['dnd'], scopes: ['read'], visibility: 'players' })
    const html = await ctx.app.inject({ method: 'GET', url: `${A}/vaults/dnd/notes/${id}/html`, headers: { authorization: `Bearer ${player.token}` } })
    expect(html.body).not.toContain('Die SL soll')
  })

  it('der Kurator bekommt die Eigenschaften je Typ genannt', () => {
    const v = ctx.services.vaults.get('dnd')
    const prompt = ctx.services.curator.systemPrompt(v, null, '')
    expect(prompt).toContain('character: player = Spieler:in, class = Klasse, level = Stufe, race = Volk, background = Hintergrund, alignment = Gesinnung')
    expect(prompt).toContain('character: Überblick, Attribute, Kampfwerte')
  })
})
