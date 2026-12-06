import { useEffect, useRef, useState } from 'react'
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
  degree: number
}

export function GraphPage({ embedded }: { embedded?: boolean } = {}) {
  const { vault = '' } = useParams()
  const params = new URLSearchParams(location.search)
  const navigate = useNavigate()
  const types = useTypes(vault)
  const [campaign, setCampaign] = useState(params.get('campaign') ?? '')
  const [hidden, setHidden] = useState<Set<string>>(new Set(['fact']))
  const [campaigns, setCampaigns] = useState<string[]>([])
  const [data, setData] = useState<{ nodes: GNode[]; edges: { source: string; target: string }[] } | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const wrap = useRef<HTMLDivElement>(null)

  useEffect(() => {
    api<{ items: { title: string }[] }>(`/vaults/${enc(vault)}/campaigns`)
      .then((r) => setCampaigns(r.items.map((c) => c.title)))
      .catch(() => undefined)
  }, [vault])

  useEffect(() => {
    setData(null)
    api<any>(`/vaults/${enc(vault)}/graph${qs({ campaign, visibility: params.get('visibility') ?? undefined })}`)
      .then(setData)
      .catch(() => setData({ nodes: [], edges: [] }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault, campaign])

  useEffect(() => {
    if (!data || !canvas.current || !wrap.current) return
    const c = canvas.current
    const ctx = c.getContext('2d')!
    const dpr = window.devicePixelRatio || 1
    let w = wrap.current.clientWidth
    let h = wrap.current.clientHeight
    const resize = () => {
      w = wrap.current!.clientWidth
      h = wrap.current!.clientHeight
      c.width = w * dpr
      c.height = h * dpr
      fit()
      draw(performance.now())
    }
    const nodes: GNode[] = data.nodes.filter((n) => !hidden.has(n.type)).map((n) => ({ ...n }))
    const ids = new Set(nodes.map((n) => n.id))
    const links: SimulationLinkDatum<GNode>[] = data.edges.filter((e) => ids.has(e.source) && ids.has(e.target)).map((e) => ({ source: e.source, target: e.target }))
    let transform = { x: 0, y: 0, k: 1 }
    let hover: GNode | null = null
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

    // ---- Aussehen: leuchtende Knoten in einem dunklen Raum, gebogene Bahnen, wandernde Impulse
    const isolated = (n: GNode) => n.degree === 0
    const radius = (n: GNode) => (isolated(n) ? 1.6 : 2.6 + Math.sqrt(n.degree) * 1.7)
    const rgbCache = new Map<string, [number, number, number]>()
    const probe = document.createElement('canvas').getContext('2d')!
    const rgbOf = (type: string): [number, number, number] => {
      const hit = rgbCache.get(type)
      if (hit) return hit
      probe.fillStyle = '#888'
      probe.fillStyle = typeColor(type)
      const v = String(probe.fillStyle)
      let rgb: [number, number, number] = [150, 150, 150]
      if (v.startsWith('#')) rgb = [parseInt(v.slice(1, 3), 16), parseInt(v.slice(3, 5), 16), parseInt(v.slice(5, 7), 16)]
      else {
        const m = v.match(/[\d.]+/g)
        if (m) rgb = [+m[0], +m[1], +m[2]]
      }
      // Etwas heller und satter, damit es auf dunklem Grund leuchtet
      const max = Math.max(...rgb)
      rgb = rgb.map((c) => Math.min(255, Math.round(c + (c - (255 - max) * 0.2) * 0.25 + 18))) as [number, number, number]
      rgbCache.set(type, rgb)
      return rgb
    }
    const rgba = (rgb: [number, number, number], a: number) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`
    // Leuchtpunkt je Farbe einmal vorzeichnen (schnell genug auch für große Graphen)
    const sprites = new Map<string, HTMLCanvasElement>()
    const SPRITE = 64
    const sprite = (type: string) => {
      let s = sprites.get(type)
      if (s) return s
      s = document.createElement('canvas')
      s.width = s.height = SPRITE
      const g = s.getContext('2d')!
      const rgb = rgbOf(type)
      const grad = g.createRadialGradient(SPRITE / 2, SPRITE / 2, 0, SPRITE / 2, SPRITE / 2, SPRITE / 2)
      grad.addColorStop(0, 'rgba(255,255,255,0.95)')
      grad.addColorStop(0.06, rgba(rgb, 1))
      grad.addColorStop(0.16, rgba(rgb, 0.6))
      grad.addColorStop(0.4, rgba(rgb, 0.15))
      grad.addColorStop(1, rgba(rgb, 0))
      g.fillStyle = grad
      g.fillRect(0, 0, SPRITE, SPRITE)
      sprites.set(type, s)
      return s
    }
    const label = '#e9edf5'
    let background: HTMLCanvasElement | null = null
    const paintBackground = () => {
      background = document.createElement('canvas')
      background.width = Math.max(1, Math.round(w * dpr))
      background.height = Math.max(1, Math.round(h * dpr))
      const g = background.getContext('2d')!
      const grad = g.createRadialGradient(background.width / 2, background.height * 0.45, 0, background.width / 2, background.height / 2, Math.hypot(background.width, background.height) * 0.6)
      grad.addColorStop(0, '#172033')
      grad.addColorStop(0.55, '#0c111c')
      grad.addColorStop(1, '#05070b')
      g.fillStyle = grad
      g.fillRect(0, 0, background.width, background.height)
    }

    // Wenige Notizen: mehr Abstand, damit sich die Beschriftungen nicht überlappen
    const spread = Math.max(1, Math.min(2.2, 40 / Math.max(nodes.length, 1)))
    const large = nodes.length > 150
    const huge = nodes.length > 900
    ctx.font = '11px system-ui, sans-serif'
    const labelHalf = new Map(nodes.map((n) => [n.id, Math.min(70, ctx.measureText(n.title).width / 2)]))
    // Beschriftet werden die wichtigsten Knoten, beim Hineinzoomen mehr
    const byDegree = [...nodes].sort((a, b) => b.degree - a.degree)
    const rank = new Map(byDegree.map((n, i) => [n.id, i]))
    const neighborsOf = new Map<string, Set<string>>()
    for (const l of links) {
      const s = String(l.source)
      const tg = String(l.target)
      if (!neighborsOf.has(s)) neighborsOf.set(s, new Set())
      if (!neighborsOf.has(tg)) neighborsOf.set(tg, new Set())
      neighborsOf.get(s)!.add(tg)
      neighborsOf.get(tg)!.add(s)
    }
    // Jede Bahn leicht gebogen, immer zur selben Seite (wirkt organisch statt technisch)
    const bend = links.map((l) => {
      let hsh = 0
      for (const ch of `${l.source}|${l.target}`) hsh = (hsh * 31 + ch.charCodeAt(0)) | 0
      return ((hsh & 1) * 2 - 1) * (0.1 + ((hsh >>> 1) % 100) / 1000)
    })
    const phase = new Map(nodes.map((n, i) => [n.id, (i * 2.399) % (Math.PI * 2)]))

    // Bis zur ersten eigenen Bewegung passt sich der Ausschnitt dem Graphen an (ohne die losen Punkte am Rand)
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
      const k = Math.min(2, Math.max(0.12, Math.min((w - pad * 2) / Math.max(x1 - x0, 1), (h - pad * 2) / Math.max(y1 - y0, 1))))
      const target = { k, x: -((x0 + x1) / 2) * k, y: -((y0 + y1) / 2) * k }
      // Weich nachführen statt springen – sonst zittert der Ausschnitt bei vielen Notizen mit jedem Schritt
      const f = instant ? 1 : 0.08
      transform = { k: transform.k + (target.k - transform.k) * f, x: transform.x + (target.x - transform.x) * f, y: transform.y + (target.y - transform.y) * f }
    }
    let instant = true

    // Layout: dichter Kern wie ein Nervengeflecht, leicht queroval; lose Notizen schweben als Sternenstaub außen herum
    const sim = forceSimulation(nodes)
      .force('link', forceLink<GNode, SimulationLinkDatum<GNode>>(links).id((d) => d.id).distance(34 * spread).strength(0.55))
      .force('charge', forceManyBody<GNode>().strength((d) => (isolated(d) ? -12 : -70 - Math.sqrt(d.degree) * 18) * spread).distanceMax(420 * spread))
      .force('center', forceCenter(0, 0))
      .force('collide', forceCollide<GNode>().radius((d) => radius(d) + (isolated(d) ? 2 : 5)).strength(0.7))
      // Die Form folgt dem Fenster: quer am Rechner, hoch am Handy
      .force('x', forceX(0).strength((d) => (isolated(d as GNode) ? 0.012 : 0.05) * Math.max(1, Math.min(2.2, h / Math.max(w, 1)))))
      .force('y', forceY(0).strength((d) => (isolated(d as GNode) ? 0.012 : 0.05) * Math.max(1, Math.min(2.2, (w / Math.max(h, 1)) * 1.4))))
      .velocityDecay(large ? 0.55 : 0.4)
      .stop()
    // Große Graphen vorab ordnen (höchstens ~350 ms), damit nicht hunderte Punkte sichtbar durcheinanderwirbeln
    if (large) {
      const t0 = performance.now()
      while (sim.alpha() > 0.05 && performance.now() - t0 < 350) sim.tick()
    }
    sim.on('tick', () => {
      fit()
      if (reduceMotion) draw(performance.now())
    })
    sim.restart()

    // ---- Impulse: kleine Lichtpunkte, die über die Bahnen laufen (bevorzugt an gut verbundenen Knoten)
    interface Pulse { link: number; t: number; speed: number; back: boolean }
    const pulseCount = reduceMotion || !links.length ? 0 : Math.round(Math.min(huge ? 60 : 110, Math.max(10, links.length * 0.18)))
    const linkWeight = links.map((l) => Math.sqrt(((l.source as GNode).degree ?? 1) + ((l.target as GNode).degree ?? 1)))
    const weightSum = linkWeight.reduce((a, b) => a + b, 0)
    const randomLink = () => {
      if (hover) {
        const own = links.map((l, i) => i).filter((i) => (links[i].source as GNode).id === hover!.id || (links[i].target as GNode).id === hover!.id)
        if (own.length && Math.random() < 0.7) return own[Math.floor(Math.random() * own.length)]
      }
      let r = Math.random() * weightSum
      for (let i = 0; i < links.length; i++) if ((r -= linkWeight[i]) <= 0) return i
      return links.length - 1
    }
    const newPulse = (): Pulse => ({ link: randomLink(), t: 0, speed: 0.25 + Math.random() * 0.45, back: Math.random() < 0.5 })
    const pulses: Pulse[] = Array.from({ length: pulseCount }, () => ({ ...newPulse(), t: Math.random() }))

    const curve = (i: number) => {
      const s = links[i].source as GNode
      const tg = links[i].target as GNode
      const mx = (s.x! + tg.x!) / 2
      const my = (s.y! + tg.y!) / 2
      const dx = tg.x! - s.x!
      const dy = tg.y! - s.y!
      return { s, tg, cx: mx - dy * bend[i], cy: my + dx * bend[i] }
    }
    const at = (i: number, t: number) => {
      const { s, tg, cx, cy } = curve(i)
      const u = 1 - t
      return { x: u * u * s.x! + 2 * u * t * cx + t * t * tg.x!, y: u * u * s.y! + 2 * u * t * cy + t * t * tg.y! }
    }

    let last = performance.now()
    function draw(now: number) {
      const dt = Math.min(0.1, (now - last) / 1000)
      last = now
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      if (!background || background.width !== Math.round(w * dpr) || background.height !== Math.round(h * dpr)) paintBackground()
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 1
      ctx.drawImage(background!, 0, 0)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.translate(w / 2 + transform.x, h / 2 + transform.y)
      ctx.scale(transform.k, transform.k)
      const near = hover ? (neighborsOf.get(hover.id) ?? new Set<string>()) : null
      const lit = (n: GNode) => !hover || n.id === hover.id || near!.has(n.id)

      // Bahnen: additiv, damit dichte Stellen von selbst aufleuchten
      ctx.globalCompositeOperation = 'lighter'
      ctx.lineWidth = (huge ? 0.7 : 1) / transform.k
      // Große Graphen ohne Hervorhebung: eine Linie je Farbe, gerade statt gebogen (viel schneller)
      if (huge && !hover) {
        const byType = new Map<string, number[]>()
        for (let i = 0; i < links.length; i++) {
          const ty = (links[i].source as GNode).type
          if (!byType.has(ty)) byType.set(ty, [])
          byType.get(ty)!.push(i)
        }
        for (const [ty, list] of byType) {
          ctx.strokeStyle = rgba(rgbOf(ty), 0.14)
          ctx.beginPath()
          for (const i of list) {
            const s = links[i].source as GNode
            const tg = links[i].target as GNode
            ctx.moveTo(s.x!, s.y!)
            ctx.lineTo(tg.x!, tg.y!)
          }
          ctx.stroke()
        }
      }
      for (let i = 0; i < (huge && !hover ? 0 : links.length); i++) {
        const { s, tg, cx, cy } = curve(i)
        const on = hover && (s.id === hover.id || tg.id === hover.id)
        const a = hover ? (on ? 0.8 : 0.04) : huge ? 0.14 : 0.3
        if (on) {
          const g = ctx.createLinearGradient(s.x!, s.y!, tg.x!, tg.y!)
          g.addColorStop(0, rgba(rgbOf(s.type), a))
          g.addColorStop(1, rgba(rgbOf(tg.type), a))
          ctx.strokeStyle = g
        } else ctx.strokeStyle = rgba(rgbOf(s.type), a)
        ctx.beginPath()
        ctx.moveTo(s.x!, s.y!)
        if (huge) ctx.lineTo(tg.x!, tg.y!)
        else ctx.quadraticCurveTo(cx, cy, tg.x!, tg.y!)
        ctx.stroke()
      }

      // Impulse
      for (const p of pulses) {
        p.t += dt * p.speed
        if (p.t >= 1 || p.link >= links.length) Object.assign(p, newPulse())
        const s = links[p.link].source as GNode
        const tg = links[p.link].target as GNode
        if (hover && !(s.id === hover.id || tg.id === hover.id)) continue
        const pt = at(p.link, p.back ? 1 - p.t : p.t)
        const fade = Math.sin(Math.PI * p.t)
        const size = (7 / transform.k) * (0.6 + 0.4 / Math.max(transform.k, 0.5))
        ctx.globalAlpha = 0.85 * fade
        ctx.drawImage(sprite(p.back ? s.type : tg.type), pt.x - size, pt.y - size, size * 2, size * 2)
      }

      // Knoten: Lichthof + heller Kern, große Knoten „atmen“ leicht
      for (const n of nodes) {
        const r = radius(n)
        const breathe = reduceMotion || isolated(n) ? 1 : 1 + 0.07 * Math.sin(now / 900 + phase.get(n.id)!) * Math.min(1, n.degree / 6)
        const glow = r * (isolated(n) ? 3 : huge ? 2.8 : 4.2) * breathe
        ctx.globalAlpha = lit(n) ? (isolated(n) ? 0.45 : 1) : 0.12
        ctx.drawImage(sprite(n.type), n.x! - glow, n.y! - glow, glow * 2, glow * 2)
      }

      // Beschriftungen: die wichtigsten immer, mit dem Zoom mehr; beim Zeigen die Nachbarn
      ctx.globalCompositeOperation = 'source-over'
      const showTop = Math.round(8 + Math.max(0, transform.k - 0.7) * 45)
      ctx.textAlign = 'center'
      // Wichtigere zuerst; eine Beschriftung, die eine schon gezeichnete überdecken würde, entfällt
      const placed: { x0: number; x1: number; y0: number; y1: number }[] = []
      const order = hover ? [hover, ...byDegree.filter((n) => n !== hover)] : byDegree
      for (const n of order) {
        const important = (rank.get(n.id) ?? 999) < showTop && n.degree > 1
        if (!(n === hover || (hover && near!.has(n.id)) || (!hover && (important || transform.k > 2.2)))) continue
        const sx = n.x! * transform.k + transform.x
        const sy = (n.y! + radius(n)) * transform.k + transform.y + 13
        const half = Math.min(90, (labelHalf.get(n.id) ?? 30) * (n === hover ? 1.2 : 1)) + 3
        const box = { x0: sx - half, x1: sx + half, y0: sy - 11, y1: sy + 3 }
        if (n !== hover && placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1)) continue
        placed.push(box)
        // Auf dem Bildschirm immer gleich groß lesbar, egal wie weit hineingezoomt ist
        const size = (n === hover ? 13 : 11) / transform.k
        ctx.font = `${n === hover ? 600 : 400} ${size}px system-ui, sans-serif`
        ctx.globalAlpha = hover ? 1 : Math.min(1, 0.6 + transform.k * 0.3)
        ctx.lineJoin = 'round'
        ctx.lineWidth = 2.5 / transform.k
        ctx.strokeStyle = 'rgba(5,7,11,0.85)'
        const y = n.y! + radius(n) + 13 / transform.k
        ctx.strokeText(n.title, n.x!, y)
        ctx.fillStyle = label
        ctx.fillText(n.title, n.x!, y)
      }
      ctx.globalAlpha = 1
    }

    // Zeichnen im Takt des Bildschirms; große Graphen etwas seltener, im Hintergrund gar nicht
    let raf = 0
    let lastFrame = 0
    const frameMs = huge ? 1000 / 24 : 1000 / 60
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop)
      if (document.hidden || now - lastFrame < frameMs - 1) return
      lastFrame = now
      fit()
      draw(now)
    }
    if (!reduceMotion) raf = requestAnimationFrame(loop)
    const redraw = () => reduceMotion && draw(performance.now())

    const toWorld = (ev: { clientX: number; clientY: number }) => {
      const r = c.getBoundingClientRect()
      return { x: (ev.clientX - r.left - w / 2 - transform.x) / transform.k, y: (ev.clientY - r.top - h / 2 - transform.y) / transform.k }
    }
    const pick = (ev: { clientX: number; clientY: number }) => {
      const p = toWorld(ev)
      let best: GNode | null = null
      let bd = Infinity
      for (const n of nodes) {
        const d = (n.x! - p.x) ** 2 + (n.y! - p.y) ** 2
        if (d < bd && d < (radius(n) + 5) ** 2) {
          bd = d
          best = n
        }
      }
      return best
    }
    let drag: { node: GNode | null; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null = null
    // Zwei Finger: Zoomen wie mit dem Mausrad
    const fingers = new Map<number, { x: number; y: number }>()
    let pinch: { dist: number; k: number } | null = null
    const fingerDist = () => {
      const [a, b] = [...fingers.values()]
      return Math.hypot(a.x - b.x, a.y - b.y)
    }
    const down = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch') {
        fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
        if (fingers.size === 2) {
          if (drag?.node) {
            drag.node.fx = null
            drag.node.fy = null
            sim.alphaTarget(0)
          }
          drag = null
          autoFit = false
          pinch = { dist: fingerDist(), k: transform.k }
          return
        }
      }
      const n = pick(ev)
      if (!n) autoFit = false
      drag = { node: n, sx: ev.clientX, sy: ev.clientY, ox: transform.x, oy: transform.y, moved: false }
      c.setPointerCapture(ev.pointerId)
      if (n) sim.alphaTarget(0.3).restart()
    }
    const move = (ev: PointerEvent) => {
      if (fingers.has(ev.pointerId)) fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY })
      if (pinch && fingers.size === 2) {
        transform = { ...transform, k: Math.min(6, Math.max(0.12, (pinch.k * fingerDist()) / pinch.dist)) }
        redraw()
        return
      }
      if (ev.pointerType === 'touch' && !drag) return
      if (drag) {
        if (Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy) > 3) drag.moved = true
        if (drag.node) {
          const p = toWorld(ev)
          drag.node.fx = p.x
          drag.node.fy = p.y
        } else {
          transform = { ...transform, x: drag.ox + ev.clientX - drag.sx, y: drag.oy + ev.clientY - drag.sy }
          redraw()
        }
        return
      }
      const n = pick(ev)
      if (n !== hover) {
        hover = n
        c.style.cursor = n ? 'pointer' : 'grab'
        redraw()
      }
    }
    const up = (ev: PointerEvent) => {
      fingers.delete(ev.pointerId)
      if (fingers.size < 2) pinch = null
      if (drag?.node) {
        const n = drag.node
        n.fx = null
        n.fy = null
        sim.alphaTarget(0)
        if (!drag.moved) {
          if (!embedNavigate(n.id, n.title, n.type)) navigate(embedded ? `/embed/${vault}/note/${enc(n.id)}${location.search}` : `/${vault}/note/${enc(n.id)}`)
        }
      }
      drag = null
    }
    const wheel = (ev: WheelEvent) => {
      ev.preventDefault()
      autoFit = false
      const k = Math.min(6, Math.max(0.12, transform.k * (ev.deltaY < 0 ? 1.12 : 0.89)))
      // Um den Mauszeiger zoomen
      const r = c.getBoundingClientRect()
      const px = ev.clientX - r.left - w / 2
      const py = ev.clientY - r.top - h / 2
      transform = { k, x: px - ((px - transform.x) * k) / transform.k, y: py - ((py - transform.y) * k) / transform.k }
      redraw()
    }
    c.addEventListener('pointerdown', down)
    c.addEventListener('pointermove', move)
    c.addEventListener('pointerup', up)
    c.addEventListener('pointercancel', up)
    c.addEventListener('wheel', wheel, { passive: false })
    c.style.touchAction = 'none'
    const ro = new ResizeObserver(resize)
    ro.observe(wrap.current)
    resize()
    instant = false
    return () => {
      cancelAnimationFrame(raf)
      sim.stop()
      ro.disconnect()
      c.removeEventListener('pointerdown', down)
      c.removeEventListener('pointermove', move)
      c.removeEventListener('pointerup', up)
      c.removeEventListener('pointercancel', up)
      c.removeEventListener('wheel', wheel)
    }
  }, [data, hidden, navigate, vault, embedded])

  const present = [...new Set((data?.nodes ?? []).map((n) => n.type))]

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
        <span className="small muted">{data ? tr('{length} Notizen · {length2} Verbindungen', { length: data.nodes.length, length2: data.edges.length }) : ''}</span>
      </div>
      <div className="graph-wrap" ref={wrap}>
        {!data && (
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>
            <Spinner />
          </div>
        )}
        <canvas ref={canvas} aria-label={tr('Graph der Notizen')} role="img" />
        <div className="graph-legend">
          {present.map((t) => (
            <button
              key={t}
              className="chip"
              style={{ cursor: 'pointer', opacity: hidden.has(t) ? 0.45 : 1 }}
              onClick={() =>
                setHidden((s) => {
                  const n = new Set(s)
                  if (n.has(t)) n.delete(t)
                  else n.add(t)
                  return n
                })
              }
              aria-pressed={!hidden.has(t)}
            >
              <span className="type-dot" style={{ background: typeColor(t) }} /> {types.find((x) => x.name === t)?.label ?? t}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
