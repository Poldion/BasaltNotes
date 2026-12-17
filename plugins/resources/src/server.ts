import type { ServerPlugin, ServerPluginContext } from '@basaltnotes/plugin-sdk'
import { registerMcp } from './mcp.js'
import { registerRoutes } from './routes.js'
import { ResourceStore } from './store.js'

/** Ressourcen für Agenten – mitgeliefertes Plugin */
let store: ResourceStore | null = null
function storeOf(ctx: ServerPluginContext): ResourceStore {
  if (!store) {
    store = new ResourceStore(ctx.db)
    // Abgelaufene Belegungen regelmäßig aufräumen – Wartende erfahren so, dass etwas frei wurde
    setInterval(() => {
      try {
        store?.sweep()
      } catch (e) {
        ctx.log.warn(`Aufräumen fehlgeschlagen: ${(e as Error).message}`)
      }
    }, 30_000).unref()
  }
  return store
}

const plugin: ServerPlugin = {
  api(app, ctx) {
    registerRoutes(app, ctx, storeOf(ctx))
  },
  root(app, ctx) {
    registerMcp(app, ctx, storeOf(ctx))
  },
}

export default plugin
