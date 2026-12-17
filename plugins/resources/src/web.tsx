import type { WebPluginContext } from '@basaltnotes/plugin-sdk/web'
import { tr, useApp } from '@basaltnotes/plugin-sdk/web'
import { ResourcesPage } from './ResourcesPage.js'

/** Wie Agenten sich anbinden – Karte unter Einstellungen */
function AgentsCard() {
  const { toast } = useApp()
  const mcp = `${location.origin}/mcp/resources`
  const cmd = JSON.stringify({ 'basalt-resources': { type: 'http', url: mcp, headers: { Authorization: 'Bearer <TOKEN>' } } })
  const copy = (s: string) => void navigator.clipboard.writeText(s).then(() => toast(tr('Kopiert')))
  return (
    <section className="card stack">
      <div className="card-title" style={{ marginBottom: 0 }}>
        {tr('Ressourcen für Agenten')}
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        {tr('KI-Agenten melden hier, woran sie arbeiten, und sperren Projekte, Rechner oder Dienste, damit kein anderer Agent dazwischenfunkt. Übersicht unter „Ressourcen“ in der Seitenleiste.')}
      </p>
      <div className="small">{tr('MCP-Server (für jeden MCP-fähigen Agenten):')}</div>
      <div className="row">
        <input className="input mono grow" readOnly value={mcp} onFocus={(e) => e.target.select()} />
        <button className="btn small" onClick={() => copy(mcp)}>
          {tr('Kopieren')}
        </button>
      </div>
      <div className="row">
        <input className="input mono grow" readOnly value={cmd} onFocus={(e) => e.target.select()} />
        <button className="btn small" onClick={() => copy(cmd)}>
          {tr('Kopieren')}
        </button>
      </div>
      <p className="small faint" style={{ margin: 0 }}>
        {tr('Anmeldung mit einem API-Token, das in mindestens einem Vault schreiben darf. Ohne MCP geht alles auch über die API: POST /api/v1/resources/claim, …/claims/<id>/renew, …/claims/<id>/release, GET /api/v1/resources. Siehe Handbuch, Abschnitt „Ressourcen für Agenten“.')}
      </p>
    </section>
  )
}

export default function activate(ctx: WebPluginContext) {
  ctx.registerPage({ path: 'resources', scope: 'global', component: ResourcesPage })
  ctx.registerNav({ id: 'resources', label: tr('Ressourcen'), icon: 'lock', path: 'resources', scope: 'global', order: 60 })
  ctx.registerSettings({ id: 'resources-agents', component: AgentsCard })
}
