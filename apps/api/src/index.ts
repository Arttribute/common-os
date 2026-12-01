import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { WebSocketServer } from 'ws'
import { authMiddleware } from './middleware/auth.js'
import { rateLimitMiddleware } from './middleware/ratelimit.js'
import { requestLogger } from './middleware/requestLogger.js'
import { resolveToken } from './utils/resolveToken.js'
import { authRouter } from './routes/auth.js'
import { fleetsRouter } from './routes/fleets.js'
import { agentsRouter } from './routes/agents.js'
import { tasksRouter } from './routes/tasks.js'
import { messagesRouter } from './routes/messages.js'
import { computersRouter } from './routes/computers.js'
import { eventsRouter } from './routes/events.js'
import { agentRuntimeRouter } from './routes/agentRuntime.js'
import { streamRouter } from './routes/stream.js'
import { sessionsRouter } from './routes/sessions.js'
import { walletsRouter } from './routes/wallets.js'
import { activityRouter } from './routes/activity.js'
import { worldStates, ensureIndexes } from './db/mongo.js'
import { subscribeToFleet, unsubscribeFromFleet } from './db/memory.js'
import type { Env } from './types.js'
import { startComputerReconciler } from './services/computer-reconciler.js'
import { fleetAgentPowerEnabled, startFleetAgentPowerReconciler } from './services/agent-power.js'

const app = new Hono<Env>()

app.use('*', requestLogger)
app.use('*', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type'] }))
app.use('*', rateLimitMiddleware)

// Health check — no auth
app.get('/health', (c) => c.json({
  status: 'ok',
  ts: new Date().toISOString(),
  agentIdleSleep: fleetAgentPowerEnabled() && process.env.CLOUD_PROVIDER !== 'gcp',
}))

// Auth endpoints — /auth/tenant is public; /auth/me uses authMiddleware internally
app.route('/auth', authRouter)

// All other routes require authentication
app.use('/fleets/*', authMiddleware)
app.use('/computers', authMiddleware)
app.use('/computers/*', authMiddleware)
app.use('/agents/*', authMiddleware)
app.use('/events', authMiddleware)
app.use('/activity/*', authMiddleware)

app.route('/fleets', fleetsRouter)
app.route('/fleets', agentsRouter)
app.route('/fleets', tasksRouter)
app.route('/fleets', messagesRouter)
app.route('/fleets', streamRouter)
app.route('/fleets', sessionsRouter)
app.route('/fleets', walletsRouter)
app.route('/computers', computersRouter)
app.route('/agents', agentRuntimeRouter)
app.route('/events', eventsRouter)
app.route('/activity', activityRouter)

const port = Number(process.env.PORT ?? 3001)
const server = serve({ fetch: app.fetch, port }, () => {
  console.log(`CommonOS API running on http://localhost:${port}`)
})

void ensureIndexes()
startComputerReconciler()
startFleetAgentPowerReconciler()

// WebSocket server attached to the same HTTP server
// GET /fleets/:id/stream?token=<api-key-or-agent-token>
const wss = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  const match = url.pathname.match(/^\/fleets\/([^/]+)\/stream$/)
  if (!match) {
    socket.destroy()
    return
  }

  const fleetId = match[1]!
  const token = url.searchParams.get('token') ?? ''

  wss.handleUpgrade(req, socket, head, (ws) => {
    void (async () => {
      // Auth: resolve tenantId from any supported token (cos_live_*, cos_agent_*, Privy JWT)
      let tenantId: string | null = null
      try {
        const resolved = await resolveToken(token)
        tenantId = resolved?.tenantId ?? null
      } catch { /* db not ready */ }

      if (!tenantId) {
        ws.close(4001, 'unauthorized')
        return
      }

      subscribeToFleet(fleetId, ws)

      // Send current world state snapshot on connect
      try {
        const state = await (await worldStates()).findOne({ fleetId, tenantId }).lean()
        if (state) ws.send(JSON.stringify({ type: 'snapshot', data: state }))
      } catch { /* db not configured — client will retry */ }

      ws.on('close', () => unsubscribeFromFleet(fleetId, ws))
    })()
  })
})

export default app
