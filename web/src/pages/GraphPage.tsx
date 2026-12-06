import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from 'd3-force'
import { api, enc, qs } from '../lib/api'
import { useTypes } from '../lib/state'
import { Spinner, typeColor } from '../lib/ui'
import { embedNavigate } from './NotePage'
import { tr } from '../lib/i18n'

interface GNode extends SimulationNodeDatum {
  id: string
  title: string
  type: string
  path?: string
  degree: number
  /** Farbgruppe (Typ oder Ordner) */
  group: string
}

type ColorMode = 'type' | 'folder'

/** Gut unterscheidbare Farben für Ordner (auf dunklem Grund) */
const PALETTE = ['#6aa9ff', '#ff8a5c', '#5fd39a', '#c98bff', '#ffd25e', '#ff6f9f', '#4fd6d6', '#b6e05a', '#f0a3ff', '#ffb38a', '#8fb7ff', '#9be7c4']
const OTHER = '__other__'

/**
 * Ordner-Gruppe einer Notiz: der erste Ordner unterhalb dessen, was alle Notizen gemeinsam haben
 * (liegt alles in „Regeln/…“, gruppiert nach „Regeln/Zauber“, „Regeln/Monster“ …).
 */
function folderGroups(paths: string[]): (p: string) => string {
  const dirs = paths.map((p) => p.split('/').slice(0, -1))
  let common = 0
  if (dirs.length) {
    const first = dirs[0]
    while (common < first.length && dirs.every((d) => d[common] === first[common])) common++
  }
  return (p: string) => p.split('/').slice(0, -1)[common] ?? tr('(oberste Ebene)')
}

const layoutKey = (vault: string, campaign: string, ids: string[]) => {
  let h = 0
  for (const id of ids) for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return `basalt-graph:${vault}:${campaign}:${ids.length}:${h}`
}

function loadLayout(key: string): Record<string, [number, number]> | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function saveLayout(key: string, nodes: GNode[]) {
  try {
    // Nur die neueste Anordnung je Notizbuch und Kampagne behalten
    const prefix = key.split(':').slice(0, 3).join(':') + ':'
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k && k.startsWith(prefix) && k !== key) localStorage.removeItem(k)
    }
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(nodes.map((n) => [n.id, [Math.round(n.x!), Math.round(n.y!)]]))))
  } catch {
    /* Speicher voll oder gesperrt – dann wird beim nächsten Mal neu angeordnet */
  }
}

interface Groups {
  of: (n: { type: string; path?: string }) => string
  color: (g: string) => string
  list: string[]
}

export function GraphPage({ embedded }: { embedded?: boolean } = {}) {
  const { vault = '' } = useParams()
  const params = new URLSearchParams(location.search)
  const navigate = useNavigate()
  const types = useTypes(vault)
  const [campaign, setCampaign] = useState(params.get('campaign') ?? '')
  // Schlüssel „type:<typ>“ bzw. „folder:<ordner>“; Fakten sind anfangs ausgeblendet
  const [hidden, setHidden] = useState<Set<string>>(new Set(['type:fact']))
  const [campaigns, setCampaigns] = useState<string[]>([])
  const [data, setData] = useState<{ nodes: Omit<GNode, 'group'>[]; edges: { source: string; target: string }[] } | null>(null)
  const [colorChoice, setColorChoice] = useState<ColorMode | null>(() => {
    try {
      const v = localStorage.getItem('basalt-graph-color')
      return v === 'type' || v === 'folder' ? v : null
    } catch {
      return null
    }
  })
  const [progress, setProgress] = useState<number | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const wrap = useRef<HTMLDivElement>(null)

  useEffect(() => {
    api<{ items: { title: string }[] }>(`/vaults/${enc(vault)}/campaigns`)
      .then((r) => setCampaigns(r.items.map((c) => c.title)))
      .catch(() => undefined)
  }, [vault])

  useEffect(() => {
    setData(null)
    setProgress(0)
    api<any>(`/vaults/${enc(vault)}/graph${qs({ campaign, visibility: params.get('visibility') ?? undefined })}`)
      .then(setData)
      .catch(() => setData({ nodes: [], edges: [] }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault, campaign])

  // Nur ein Typ (z. B. ein Regelwerk): Farben nach Ordner sind aussagekräftiger
  const presentTypes = useMemo(() => [...new Set((data?.nodes ?? []).map((n) => n.type))], [data])
  const colorMode: ColorMode = colorChoice ?? (presentTypes.length <= 1 ? 'folder' : 'type')
  const setColorMode = (m: ColorMode) => {
    setColorChoice(m)
    try {
      localStorage.setItem('basalt-graph-color', m)
    } catch {
      /* egal */
    }
  }

  // Gruppen und ihre Farben (bewusst ohne die Typ-Beschriftungen, sonst würde neu angeordnet, wenn sie nachladen)
  const groups = useMemo<Groups>(() => {
    const nodes = data?.nodes ?? []
    if (colorMode === 'type') return { of: (n) => n.type, color: (g) => typeColor(g), list: presentTypes }
    const folderOf = folderGroups(nodes.map((n) => n.path ?? ''))
    const counts = new Map<string, number>()
    for (const n of nodes) {
      const g = folderOf(n.path ?? '')
      counts.set(g, (counts.get(g) ?? 0) + 1)
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([g]) => g)
    const top = sorted.slice(0, PALETTE.length)
    const colors = new Map(top.map((g, i) => [g, PALETTE[i]]))
    return {
      of: (n) => {
        const g = folderOf(n.path ?? '')
        return colors.has(g) ? g : OTHER
      },
      color: (g) => colors.get(g) ?? '#8a93a6',
      list: sorted.length > top.length ? [...top, OTHER] : top,
    }
  }, [data, colorMode, presentTypes])
  const groupLabel = (g: string) => (g === OTHER ? tr('Weitere') : colorMode === 'type' ? (types.find((x) => x.name === g)?.label ?? g) : g)

  useEffect(() => {
    if (!data || !canvas.current || !wrap.current) return
    const c = canvas.current
    const ctx = c.getContext('2d')!
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    let w = wrap.current.clientWidth
    let h = wrap.current.clientHeight
    const nodes: GNode[] = data.nodes
      .map((n) => ({ ...n, group: groups.of(n) }))
      .filter((n) => !hidden.has(`${colorMode}:${n.group}`) && !(n.type === 'fact' && hidden.has('type:fact')))
    const ids = new Set(nodes.map((n) => n.id))
    const links: SimulationLinkDatum<GNode>[] = data.edges.filter((e) => ids.has(e.source) && ids.has(e.target)).map((e) => ({ source: e.source, target: e.target }))
    let transform = { x: 0, y: 0, k: 1 }
    let hover: GNode | null = null
    /** Am Handy: erster Tipp wählt aus, zweiter öffnet */
    let selected: GNode | null = null
    const touchOnly = window.matchMedia?.('(pointer: coarse)').matches ?? false
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const huge = nodes.length > 900

    // ---- Aussehen
    const isolated = (n: GNode) => n.degree === 0
    const radius = (n: GNode) => (isolated(n) ? 1.6 : (huge ? 2 : 2.6) + Math.sqrt(n.degree) * (huge ? 1.2 : 1.6))
    const probe = document.createElement('canvas').getContext('2d')!
    const rgbCache = new Map<string, [number, number, number]>()
    const rgbOf = (g: string): [number, number, number] => {
      const hit = rgbCache.get(g)
      if (hit) return hit
      probe.fillStyle = '#888'
      probe.fillStyle = groups.color(g)
      const v = String(probe.fillStyle)
      let rgb: [number, number, number] = [150, 150, 150]
      if (v.startsWith('#')) rgb = [parseInt(v.slice(1, 3), 16), parseInt(v.slice(3, 5), 16), parseInt(v.slice(5, 7), 16)]
      else {
        const m = v.match(/[\d.]+/g)
        if (m) rgb = [+m[0], +m[1], +m[2]]
      }
      rgbCache.set(g, rgb)
      return rgb
    }
    const rgba = (rgb: [number, number, number], a: number) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`
    // Knoten je Farbe einmal vorzeichnen: kräftiger Kern, schmaler Lichthof.
    // Normal (nicht additiv) gezeichnet, damit dichte Stellen nicht zu einem weißen Fleck verschmelzen.
    const sprites = new Map<string, HTMLCanvasElement>()
    const SPRITE = 48
    const sprite = (g: string) => {
      let s = sprites.get(g)
      if (s) return s
      s = document.createElement('canvas')
      s.width = s.height = SPRITE
      const sc = s.getContext('2d')!
      const rgb = rgbOf(g)
      const grad = sc.createRadialGradient(SPRITE / 2, SPRITE / 2, 0, SPRITE / 2, SPRITE / 2, SPRITE / 2)
      grad.addColorStop(0, rgba(rgb.map((x) => Math.min(255, x + 70)) as [number, number, number], 1))
      grad.addColorStop(0.3, rgba(rgb, 1))
      grad.addColorStop(0.42, rgba(rgb, 0.35))
      grad.addColorStop(1, rgba(rgb, 0))
      sc.fillStyle = grad
      sc.fillRect(0, 0, SPRITE, SPRITE)
      sprites.set(g, s)
      return s
    }
    let background: HTMLCanvasElement | null = null
    const paintBackground = () => {
      background = document.createElement('canvas')
      background.width = Math.max(1, Math.round(w * dpr))
      background.height = Math.max(1, Math.round(h * dpr))
      const g = background.getContext('2d')!
      const grad = g.createRadialGradient(background.width / 2, background.height * 0.45, 0, background.width / 2, background.height / 2, Math.hypot(background.width, background.height) * 0.6)
      grad.addColorStop(0, '#151c2b')
      grad.addColorStop(0.6, '#0c111c')
      grad.addColorStop(1, '#06080d')
      g.fillStyle = grad
      g.fillRect(0, 0, background.width, background.height)
    }

    ctx.font = '11px system-ui, sans-serif'
    const labelHalf = new Map(nodes.map((n) => [n.id, Math.min(80, ctx.measureText(n.title).width / 2)]))
    const byDegree = [...nodes].sort((a, b) => b.degree - a.degree)
    const rank = new Map(byDegree.map((n, i) => [n.id, i]))
    const neighborsOf = new Map<string, Set<string>>()
    for (const l of links) {
      const s = String(l.source)
      const t = String(l.target)
      if (!neighborsOf.has(s)) neighborsOf.set(s, new Set())
      if (!neighborsOf.has(t)) neighborsOf.set(t, new Set())
      neighborsOf.get(s)!.add(t)
      neighborsOf.get(t)!.add(s)
    }

    // ---- Anordnung: einmal fertig rechnen (oder die gemerkte nehmen), danach steht der Graph still
    const key = layoutKey(vault, `${campaign}|${colorMode}`, nodes.map((n) => n.id).sort())
    const saved = loadLayout(key)
    const known = saved ? nodes.filter((n) => saved[n.id]).length : 0
    // Gleiche Gruppen starten beieinander – das ordnet sich schneller und wirkt aufgeräumter
    const groupIndex = new Map(groups.list.map((g, i) => [g, i]))
    const groupCount = Math.max(1, groups.list.length)
    const ring = Math.sqrt(nodes.length) * 12
    nodes.forEach((n, i) => {
      const p = saved?.[n.id]
      if (p) {
        n.x = p[0]
        n.y = p[1]
        return
      }
      const a = ((groupIndex.get(n.group) ?? 0) / groupCount) * Math.PI * 2
      const r = 5 * Math.sqrt(i + 1)
      n.x = Math.cos(a) * ring + Math.cos(i * 2.399) * r
      n.y = Math.sin(a) * ring + Math.sin(i * 2.399) * r
    })
    const spread = Math.max(1, Math.min(2.2, 40 / Math.max(nodes.length, 1)))
    const anchorR = groupCount > 1 ? Math.sqrt(nodes.length) * 11 * spread : 0
    const anchor = (d: GNode) => {
      if (isolated(d) || !anchorR) return { x: 0, y: 0 }
      const a = ((groupIndex.get(d.group) ?? 0) / groupCount) * Math.PI * 2
      return { x: Math.cos(a) * anchorR, y: Math.sin(a) * anchorR }
    }
    // Die Form folgt dem Fenster: quer am Rechner, hoch am Handy
    const aspectX = Math.max(1, Math.min(2.2, h / Math.max(w, 1)))
    const aspectY = Math.max(1, Math.min(2.2, (w / Math.max(h, 1)) * 1.4))
    const sim = forceSimulation(nodes)
      .force('link', forceLink<GNode, SimulationLinkDatum<GNode>>(links).id((d) => d.id).distance(32 * spread).strength(0.5))
      .force('charge', forceManyBody<GNode>().strength((d) => (isolated(d) ? -10 : -60 - Math.sqrt(d.degree) * 14) * spread).distanceMax(380 * spread).theta(huge ? 1.2 : 0.9))
      .force('center', forceCenter(0, 0))
      .force('collide', forceCollide<GNode>().radius((d) => radius(d) + (isolated(d) ? 1.5 : 4)).strength(0.6).iterations(1))
      // Jede Gruppe bekommt ihre Region (wie Hirnareale) – so bilden die Farben zusammenhängende Bereiche
      .force('x', forceX<GNode>((d) => anchor(d).x).strength((d) => (isolated(d) ? 0.012 : groupCount > 1 ? 0.11 : 0.05) * aspectX))
      .force('y', forceY<GNode>((d) => anchor(d).y).strength((d) => (isolated(d) ? 0.012 : groupCount > 1 ? 0.11 : 0.05) * aspectY))
      .velocityDecay(0.5)
      .alphaDecay(huge ? 0.045 : 0.03)
      .stop()
    // Gemerkte Anordnung: gar nicht oder nur kurz nachordnen (für neu hinzugekommene Notizen)
    if (saved && known >= nodes.length * 0.9) sim.alpha(known === nodes.length ? 0 : 0.15)

    // ---- Ausschnitt
    let autoFit = true
    const fit = () => {
      if (!autoFit || !nodes.length) return
      const core = nodes.filter((n) => !isolated(n))
      const list = core.length >= 3 ? core : nodes
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
      for (const n of list) {
        x0 = Math.min(x0, n.x!)
        x1 = Math.max(x1, n.x!)
        y0 = Math.min(y0, n.y!)
        y1 = Math.max(y1, n.y!)
      }
      const pad = Math.min(60, Math.min(w, h) * 0.06)
      const k = Math.min(2, Math.max(0.05, Math.min((w - pad * 2) / Math.max(x1 - x0, 1), (h - pad * 2) / Math.max(y1 - y0, 1))))
      transform = { k, x: -((x0 + x1) / 2) * k, y: -((y0 + y1) / 2) * k }
    }

    // ---- Impulse: nur am Rechner bei überschaubaren Graphen; sonst wird nur bei Änderungen gezeichnet
    const animate = !reduceMotion && !touchOnly && nodes.length <= 400 && links.length > 0
    interface Pulse { link: number; t: number; speed: number; back: boolean }
    const randomLink = () => {
      const focus = hover ?? selected
      if (focus) {
        const own: number[] = []
        links.forEach((l, i) => ((l.source as GNode).id === focus.id || (l.target as GNode).id === focus.id) && own.push(i))
        if (own.length && Math.random() < 0.7) return own[Math.floor(Math.random() * own.length)]
      }
      return Math.floor(Math.random() * links.length)
    }
    const newPulse = (): Pulse => ({ link: randomLink(), t: 0, speed: 0.25 + Math.random() * 0.4, back: Math.random() < 0.5 })
    const pulses: Pulse[] = animate ? Array.from({ length: Math.round(Math.min(40, Math.max(6, links.length * 0.08))) }, () => ({ ...newPulse(), t: Math.random() })) : []
    // Leicht gebogene Bahnen, immer zur selben Seite
    const bend = links.map((l) => {
      let hsh = 0
      for (const ch of `${l.source}|${l.target}`) hsh = (hsh * 31 + ch.charCodeAt(0)) | 0
      return ((hsh & 1) * 2 - 1) * (0.05 + ((hsh >>> 1) % 60) / 1000)
    })
    const curve = (i: number) => {
      const s = links[i].source as GNode
      const t = links[i].target as GNode
      const dx = t.x! - s.x!
      const dy = t.y! - s.y!
      return { s, t, cx: (s.x! + t.x!) / 2 - dy * bend[i], cy: (s.y! + t.y!) / 2 + dx * bend[i] }
    }

    let laidOut = false
    let last = performance.now()
    function draw(now = performance.now()) {
      const dt = Math.min(0.1, (now - last) / 1000)
      last = now
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      if (!background || background.width !== Math.round(w * dpr) || background.height !== Math.round(h * dpr)) paintBackground()
      ctx.globalAlpha = 1
      ctx.drawImage(background!, 0, 0)
      if (!laidOut) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.translate(w / 2 + transform.x, h / 2 + transform.y)
      ctx.scale(transform.k, transform.k)
      const focus = hover ?? selected
      const near = focus ? (neighborsOf.get(focus.id) ?? new Set<string>()) : null
      const lit = (n: GNode) => !focus || n.id === focus.id || near!.has(n.id)

      // Verbindungen: zurückhaltend, eine Linie je Farbe; die des gewählten Punkts hervorgehoben
      ctx.lineWidth = (huge ? 0.6 : 0.9) / transform.k
      const byGroup = new Map<string, number[]>()
      const hot: number[] = []
      links.forEach((l, i) => {
        const s = l.source as GNode
        if (focus && (s.id === focus.id || (l.target as GNode).id === focus.id)) hot.push(i)
        else {
          if (!byGroup.has(s.group)) byGroup.set(s.group, [])
          byGroup.get(s.group)!.push(i)
        }
      })
      for (const [g, list] of byGroup) {
        ctx.strokeStyle = rgba(rgbOf(g), focus ? 0.04 : huge ? 0.09 : 0.16)
        ctx.beginPath()
        for (const i of list) {
          const { s, t, cx, cy } = curve(i)
          ctx.moveTo(s.x!, s.y!)
          if (huge) ctx.lineTo(t.x!, t.y!)
          else ctx.quadraticCurveTo(cx, cy, t.x!, t.y!)
        }
        ctx.stroke()
      }
      ctx.lineWidth = 1.3 / transform.k
      for (const i of hot) {
        const { s, t, cx, cy } = curve(i)
        const g = ctx.createLinearGradient(s.x!, s.y!, t.x!, t.y!)
        g.addColorStop(0, rgba(rgbOf(s.group), 0.9))
        g.addColorStop(1, rgba(rgbOf(t.group), 0.9))
        ctx.strokeStyle = g
        ctx.beginPath()
        ctx.moveTo(s.x!, s.y!)
        ctx.quadraticCurveTo(cx, cy, t.x!, t.y!)
        ctx.stroke()
      }

      // Impulse
      for (const p of pulses) {
        p.t += dt * p.speed
        if (p.t >= 1) Object.assign(p, newPulse())
        const { s, t, cx, cy } = curve(p.link)
        if (focus && !(s.id === focus.id || t.id === focus.id)) continue
        const u = p.back ? 1 - p.t : p.t
        const x = (1 - u) * (1 - u) * s.x! + 2 * (1 - u) * u * cx + u * u * t.x!
        const y = (1 - u) * (1 - u) * s.y! + 2 * (1 - u) * u * cy + u * u * t.y!
        const size = 4 / transform.k
        ctx.globalAlpha = 0.8 * Math.sin(Math.PI * p.t)
        ctx.drawImage(sprite(p.back ? s.group : t.group), x - size, y - size, size * 2, size * 2)
      }

      // Knoten
      for (const n of nodes) {
        const r = radius(n) * (isolated(n) ? 2.2 : 2.6)
        ctx.globalAlpha = lit(n) ? (isolated(n) ? 0.4 : 1) : 0.15
        ctx.drawImage(sprite(n.group), n.x! - r, n.y! - r, r * 2, r * 2)
      }

      // Beschriftungen: die wichtigsten, mit dem Zoom mehr; überdecken sich nie
      const showTop = Math.round((huge ? 12 : 8) + Math.max(0, transform.k - 0.7) * 45)
      ctx.textAlign = 'center'
      ctx.lineJoin = 'round'
      const placed: { x0: number; x1: number; y0: number; y1: number }[] = []
      const order = focus ? [focus, ...byDegree.filter((n) => n !== focus)] : byDegree
      for (const n of order) {
        const important = (rank.get(n.id) ?? 999) < showTop && n.degree > 1
        if (!(n === focus || (focus && near!.has(n.id)) || (!focus && (important || transform.k > 2.2)))) continue
        const sx = n.x! * transform.k + transform.x
        const sy = (n.y! + radius(n)) * transform.k + transform.y + 13
        const half = Math.min(90, (labelHalf.get(n.id) ?? 30) * (n === focus ? 1.2 : 1)) + 3
        const box = { x0: sx - half, x1: sx + half, y0: sy - 11, y1: sy + 3 }
        if (n !== focus && placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1)) continue
        placed.push(box)
        const size = (n === focus ? 13 : 11) / transform.k
        ctx.font = `${n === focus ? 600 : 400} ${size}px system-ui, sans-serif`
        ctx.globalAlpha = 1
        ctx.lineWidth = 3 / transform.k
        ctx.strokeStyle = 'rgba(6,8,13,0.9)'
        const y = n.y! + radius(n) + 13 / transform.k
        ctx.strokeText(n.title, n.x!, y)
        ctx.fillStyle = '#e9edf5'
        ctx.fillText(n.title, n.x!, y)
      }
      ctx.globalAlpha = 1
    }

    // Zeichnen nur bei Bedarf (oder im Takt, solange Impulse laufen)
    let raf = 0
    let alive = true
    const requestDraw = () => {
      if (raf || !alive) return
      raf = requestAnimationFrame((now) => {
        raf = 0
        draw(now)
        if (animate && laidOut && !document.hidden) requestDraw()
      })
    }
    const onVisible = () => !document.hidden && requestDraw()
    document.addEventListener('visibilitychange', onVisible)

    // Anordnung in Häppchen rechnen, damit die Seite bedienbar bleibt; gezeigt wird erst das Ergebnis
    let layoutTimer = 0
    const finish = () => {
      laidOut = true
      setProgress(null)
      fit()
      saveLayout(key, nodes)
      requestDraw()
    }
    setProgress(0)
    if (sim.alpha() < sim.alphaMin()) finish()
    else {
      const t0 = performance.now()
      const maxMs = huge ? 8000 : 4000
      const chunk = () => {
        if (!alive) return
        const start = performance.now()
        while (sim.alpha() >= sim.alphaMin() && performance.now() - start < 30) sim.tick()
        if (sim.alpha() < sim.alphaMin() || performance.now() - t0 > maxMs) return finish()
        // alpha fällt von 1 auf alphaMin – logarithmisch ergibt das einen gleichmäßigen Fortschritt
        setProgress(Math.min(99, Math.round((Math.log(sim.alpha()) / Math.log(sim.alphaMin())) * 100)))
        layoutTimer = window.setTimeout(chunk, 0)
      }
      layoutTimer = window.setTimeout(chunk, 0)
    }

    // Ziehen eines Punkts: die Nachbarn folgen kurz, danach steht wieder alles still
    sim.on('tick', () => requestDraw())
    sim.on('end', () => laidOut && saveLayout(key, nodes))

    const resize = () => {
      w = wrap.current!.clientWidth
      h = wrap.current!.clientHeight
      c.width = Math.round(w * dpr)
      c.height = Math.round(h * dpr)
      fit()
      requestDraw()
    }

    const toWorld = (ev: { clientX: number; clientY: number }) => {
      const r = c.getBoundingClientRect()
      return { x: (ev.clientX - r.left - w / 2 - transform.x) / transform.k, y: (ev.clientY - r.top - h / 2 - transform.y) / transform.k }
    }
    const pick = (ev: { clientX: number; clientY: number }, slop = 5) => {
      if (!laidOut) return null
      const p = toWorld(ev)
      let best: GNode | null = null
      let bd = Infinity
      // Mit dem Finger großzügiger treffen
      const extra = slop / transform.k
      for (const n of nodes) {
        const d = (n.x! - p.x) ** 2 + (n.y! - p.y) ** 2
        if (d < bd && d < (radius(n) * 1.5 + extra) ** 2) {
          bd = d
          best = n
        }
      }
      return best
    }
    const open = (n: GNode) => {
      if (!embedNavigate(n.id, n.title, n.type)) navigate(embedded ? `/embed/${vault}/note/${enc(n.id)}${location.search}` : `/${vault}/note/${enc(n.id)}`)
    }
    const zoomAt = (clientX: number, clientY: number, k: number) => {
      const r = c.getBoundingClientRect()
      const px = clientX - r.left - w / 2
      const py = clientY - r.top - h / 2
      transform = { k, x: px - ((px - transform.x) * k) / transform.k, y: py - ((py - transform.y) * k) / transform.k }
    }
    let drag: { node: GNode | null; sx: number; sy: number; ox: number; oy: number; moved: boolean; touch: boolean } | null = null
    const fingers = new Map<number, { x: number; y: number }>()
    let pinch: { dist: number; cx: number; cy: number } | null = null
    const fingerInfo = () => {
      const [a, b] = [...fingers.values()]
      return { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }
    }
    const down = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch') {
        fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
        if (fingers.size === 2) {
          if (drag?.node && drag.moved) {
            drag.node.fx = null
            drag.node.fy = null
            sim.alphaTarget(0)
          }
          drag = null
          autoFit = false
          pinch = fingerInfo()
          return
        }
      }
      const n = pick(ev, ev.pointerType === 'touch' ? 14 : 5)
      drag = { node: n, sx: ev.clientX, sy: ev.clientY, ox: transform.x, oy: transform.y, moved: false, touch: ev.pointerType === 'touch' }
      c.setPointerCapture(ev.pointerId)
    }
    const move = (ev: PointerEvent) => {
      if (fingers.has(ev.pointerId)) fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
      if (pinch && fingers.size === 2) {
        // Zwei Finger: verschieben und um die Mitte zwischen den Fingern zoomen
        const f = fingerInfo()
        transform = { ...transform, x: transform.x + f.cx - pinch.cx, y: transform.y + f.cy - pinch.cy }
        zoomAt(f.cx, f.cy, Math.min(8, Math.max(0.05, (transform.k * f.dist) / Math.max(pinch.dist, 1))))
        pinch = f
        requestDraw()
        return
      }
      if (ev.pointerType === 'touch' && !drag) return
      if (drag) {
        if (!drag.moved && Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy) > 6) {
          drag.moved = true
          autoFit = false
          if (drag.node) sim.alphaTarget(0.08).restart()
        }
        if (!drag.moved) return
        if (drag.node) {
          const p = toWorld(ev)
          drag.node.fx = p.x
          drag.node.fy = p.y
        } else {
          transform = { ...transform, x: drag.ox + ev.clientX - drag.sx, y: drag.oy + ev.clientY - drag.sy }
          requestDraw()
        }
        return
      }
      const n = pick(ev)
      if (n !== hover) {
        hover = n
        c.style.cursor = n ? 'pointer' : 'grab'
        requestDraw()
      }
    }
    const up = (ev: PointerEvent) => {
      fingers.delete(ev.pointerId)
      if (fingers.size < 2) pinch = null
      const d = drag
      drag = null
      if (!d) return
      if (d.moved) {
        if (d.node) {
          d.node.fx = null
          d.node.fy = null
          sim.alphaTarget(0)
        }
        return
      }
      // Antippen am Handy: erst hervorheben (mit Namen der Nachbarn), beim zweiten Mal öffnen
      if (d.touch) {
        if (d.node && selected === d.node) open(d.node)
        else selected = d.node
        requestDraw()
        return
      }
      if (d.node) open(d.node)
    }
    const leave = () => {
      if (hover) {
        hover = null
        requestDraw()
      }
    }
    const wheel = (ev: WheelEvent) => {
      ev.preventDefault()
      autoFit = false
      zoomAt(ev.clientX, ev.clientY, Math.min(8, Math.max(0.05, transform.k * (ev.deltaY < 0 ? 1.12 : 0.89))))
      requestDraw()
    }
    c.addEventListener('pointerdown', down)
    c.addEventListener('pointermove', move)
    c.addEventListener('pointerup', up)
    c.addEventListener('pointercancel', up)
    c.addEventListener('pointerleave', leave)
    c.addEventListener('wheel', wheel, { passive: false })
    c.style.touchAction = 'none'
    const ro = new ResizeObserver(resize)
    ro.observe(wrap.current)
    resize()
    return () => {
      alive = false
      cancelAnimationFrame(raf)
      clearTimeout(layoutTimer)
      sim.stop()
      ro.disconnect()
      document.removeEventListener('visibilitychange', onVisible)
      c.removeEventListener('pointerdown', down)
      c.removeEventListener('pointermove', move)
      c.removeEventListener('pointerup', up)
      c.removeEventListener('pointercancel', up)
      c.removeEventListener('pointerleave', leave)
      c.removeEventListener('wheel', wheel)
    }
  }, [data, hidden, navigate, vault, embedded, groups, colorMode, campaign])

  const toggle = (g: string) =>
    setHidden((s) => {
      const n = new Set(s)
      const k = `${colorMode}:${g}`
      if (n.has(k)) n.delete(k)
      else n.add(k)
      return n
    })

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', height: embedded ? '100vh' : '100%', maxWidth: 'none' }}>
      <div className="page-header">
        {!embedded && <h1>{tr('Graph')}</h1>}
        {campaigns.length > 0 && (
          <select className="input" style={{ width: 'auto' }} value={campaign} onChange={(e) => setCampaign(e.target.value)} aria-label={tr('Kampagne')}>
            <option value="">{tr('Alle Kampagnen')}</option>
            {campaigns.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
        <div className="tabs" role="tablist" aria-label={tr('Farbe nach')}>
          {(['type', 'folder'] as const).map((m) => (
            <button key={m} role="tab" aria-selected={colorMode === m} className={colorMode === m ? 'active' : ''} onClick={() => setColorMode(m)}>
              {m === 'type' ? tr('Farbe: Typ') : tr('Farbe: Ordner')}
            </button>
          ))}
        </div>
        <span className="small muted">{data ? tr('{length} Notizen · {length2} Verbindungen', { length: data.nodes.length, length2: data.edges.length }) : ''}</span>
      </div>
      <div className="graph-wrap" ref={wrap}>
        {(!data || progress !== null) && (
          <div className="graph-status">
            <Spinner /> {data && progress ? tr('Ordne an … {p} %', { p: progress }) : null}
          </div>
        )}
        <canvas ref={canvas} aria-label={tr('Graph der Notizen')} role="img" />
        <div className="graph-legend">
          {groups.list.map((g) => {
            const off = hidden.has(`${colorMode}:${g}`)
            return (
              <button key={g} className="chip" style={{ cursor: 'pointer', opacity: off ? 0.45 : 1 }} onClick={() => toggle(g)} aria-pressed={!off}>
                <span className="type-dot" style={{ background: groups.color(g) }} /> {groupLabel(g)}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
