/**
 * Host half of the e2e canary plugin.
 *
 * The canary stands in for a stock third-party package: it declares no
 * dependency on `@deepseek-ai/*`, imports nothing from the running
 * installation, and reaches the host only through official extension points —
 * the `tools` registry, the `sessions` store, and the `webServer` route API.
 * Installing it from a packed tarball through Plugin Manager therefore proves
 * the whole install → compose → HMR → live-plugin path end to end.
 *
 * It contributes:
 * - `canary_echo`, a tool registered as a plain `ToolDefinition` object;
 * - `GET /canary/stats`, an authenticated JSON route built from the live
 *   session store, which the client half calls from its sidebar panel.
 * @module @dsh-instant/plugin-e2e-canary
 */

export const name = 'plugin-e2e-canary'

/**
 * The services this plugin needs. Listing them keeps the plugin dormant until
 * the host provides all three; each is a stable public service, not an
 * internal import.
 */
export const inject = ['tools', 'sessions', 'webServer']

/** Route the client half calls; exact match, authenticated like any other UI route. */
const STATS_PATH = '/canary/stats'

/** Subset of the public Session shape read here. */
interface CanarySession {
  readonly id: string
  readonly header: { readonly createdAt?: number }
}

/** The subset of `ctx.sessions` used by this plugin. */
interface CanarySessions {
  list(): readonly CanarySession[]
}

/** The subset of `ctx.tools` used by this plugin. */
interface CanaryTools {
  register(definition: unknown): unknown
}

/** The subset of `ctx.webServer` used by this plugin. */
interface CanaryWebServer {
  register(route: unknown): () => void
}

/** Minimal request/response faces of a Node HTTP handler. */
interface CanaryRequest {
  readonly method?: string
}

interface CanaryResponse {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body?: string): void
}

/** Subset of the `ctx.android` capability seam (task 08) used by this example. */
interface CanaryAndroid {
  readonly notifications: {
    post(request: { title: string; body?: string; sessionId?: string }):
      Promise<{ posted: boolean; notificationId?: number; suppressedBy?: string }>
  }
  readonly haptics: { impact(style: 'light' | 'medium' | 'heavy'): Promise<void> }
  readonly camera: {
    scanQr(options?: { prompt?: string; timeoutMs?: number }):
      Promise<{ text: string; format: string }>
  }
  readonly files: {
    pickDocument(options?: { mimeTypes?: readonly string[]; maxBytes?: number }):
      Promise<{ name: string; mimeType: string; size: number; path: string }>
  }
  readonly device: { info(): Promise<Record<string, unknown>> }
}

/** The context handed to an `android`-injected scope. */
type CanaryAndroidContext = CanaryContext & {
  readonly android: CanaryAndroid & {
    readonly share?: { onIncoming(handler: (payload: unknown) => void): () => void }
  }
}

/** Capability events observed by the host half, kept small and content-free. */
const capabilityEvents: { shares: unknown[]; clicks: unknown[] } = { shares: [], clicks: [] }

/** Keep at most `limit` entries of an observed event log. */
function pushBounded(log: unknown[], value: unknown, limit = 5): void {
  log.push(value)
  if (log.length > limit) log.shift()
}

/** Write one JSON response. */
function sendJson(res: CanaryResponse, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

/**
 * Register the capability probes, each behind the host's own authentication so
 * only the logged-in UI can trigger them.
 */
function registerAndroidRoutes(ctx: CanaryAndroidContext): void {
  const routes: readonly [string, () => Promise<unknown>][] = [
    ['/canary/android/haptic', async () => {
      await ctx.android.haptics.impact('medium')
      return { ok: true }
    }],
    ['/canary/android/notify', async () => {
      const receipt = await ctx.android.notifications.post({
        title: 'E2E canary',
        body: 'Capability seam reached from a third-party plugin.',
      })
      return { ok: true, receipt }
    }],
    ['/canary/android/scan', async () => {
      const result = await ctx.android.camera.scanQr({ prompt: 'Scan a QR code for the canary', timeoutMs: 60_000 })
      return { ok: true, result }
    }],
    ['/canary/android/pick', async () => {
      const file = await ctx.android.files.pickDocument({
        mimeTypes: ['text/plain'],
        maxBytes: 32 * 1024 * 1024,
      })
      return { ok: true, file }
    }],
    ['/canary/android/info', async () => ({ ok: true, info: await ctx.android.device.info() })],
    ['/canary/android/events', async () => ({
      ok: true,
      shareCount: capabilityEvents.shares.length,
      clickCount: capabilityEvents.clicks.length,
      shares: capabilityEvents.shares,
      clicks: capabilityEvents.clicks,
    })],
  ]

  for (const [path, run] of routes) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      auth: 'required',
      handler: async (req: CanaryRequest, res: CanaryResponse): Promise<void> => {
        if ((req.method ?? 'GET') !== 'GET') {
          res.statusCode = 405
          res.setHeader('allow', 'GET')
          res.end()
          return
        }
        try {
          sendJson(res, 200, await run())
        } catch (error) {
          const record = error as { code?: unknown; message?: unknown }
          sendJson(res, 200, {
            ok: false,
            code: typeof record.code === 'string' ? record.code : 'UNAVAILABLE',
            message: typeof record.message === 'string' ? record.message : String(error),
          })
        }
      },
    }))
  }
}

/** The context surface the canary reads. */
interface CanaryContext {
  readonly tools: CanaryTools
  readonly sessions: CanarySessions
  readonly webServer: CanaryWebServer
  on?(event: string, listener: (payload: unknown) => void): () => void
  effect(callback: () => () => void): void
}

/** Snapshot the live session store into the JSON the panel renders. */
function collectStats(ctx: CanaryContext): {
  plugin: string
  generatedAt: number
  sessionCount: number
  sessions: { id: string; createdAt: number | null }[]
} {
  const sessions = ctx.sessions.list().map((session) => ({
    id: session.id,
    createdAt: session.header.createdAt ?? null,
  }))
  return {
    plugin: name,
    generatedAt: Date.now(),
    sessionCount: sessions.length,
    sessions,
  }
}

/**
 * Register the canary's tool, route, and nothing else.
 * @param ctx - the plugin context with tools, sessions, and webServer.
 */
export function apply(ctx: CanaryContext): void {
  ctx.tools.register({
    name: 'canary_echo',
    description:
      'Echo text back and report how many sessions the host currently holds. '
      + 'Installed by the plugin-e2e-canary example to prove a third-party tool can be loaded at runtime.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to echo back verbatim.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          echo: { type: 'string' },
          sessionCount: { type: 'number' },
        },
        required: ['echo', 'sessionCount'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): { type: 'text'; text: string }[] => {
        const record = value as { echo?: unknown; sessionCount?: unknown }
        return [{
          type: 'text',
          text: `${String(record.echo ?? '')} (sessions: ${String(record.sessionCount ?? 0)})`,
        }]
      },
    },
    // The registry hands over frozen, schema-validated arguments.
    async execute(args: unknown): Promise<{ echo: string; sessionCount: number }> {
      const text = typeof (args as { text?: unknown }).text === 'string'
        ? (args as { text: string }).text
        : ''
      return { echo: text, sessionCount: ctx.sessions.list().length }
    },
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATS_PATH,
    // `required` is the default and keeps the route behind the host's own
    // authentication: only the logged-in UI (or a client holding its cookie)
    // can read it. The canary never widens admission.
    auth: 'required',
    handler: async (req: CanaryRequest, res: CanaryResponse): Promise<void> => {
      if ((req.method ?? 'GET') !== 'GET') {
        res.statusCode = 405
        res.setHeader('allow', 'GET')
        res.end()
        return
      }
      const body = JSON.stringify(collectStats(ctx))
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(body)
    },
  }))

  // The capability seam is optional: on hosts without `android` the plugin
  // still loads, and these probes simply never appear.
  ctx.on?.('android/notification-clicked', (payload) => pushBounded(capabilityEvents.clicks, payload))
  const inject = (ctx as unknown as {
    inject?: (deps: string[], callback: (scope: unknown) => void) => void
  }).inject
  inject?.call(ctx, ['android'], (scope) => {
    const androidScope = scope as CanaryAndroidContext
    androidScope.android.share?.onIncoming((payload) => pushBounded(capabilityEvents.shares, payload))
    registerAndroidRoutes(androidScope)
  })
}
