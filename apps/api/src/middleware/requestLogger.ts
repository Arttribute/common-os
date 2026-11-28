import type { MiddlewareHandler } from 'hono'
import { logger } from 'hono/logger'

const logRequest = logger((line) => console.log(line))
const agentPollPath = /^\/agents\/[^/]+\/(?:tasks|messages)\/next\/?$/

export const requestLogger: MiddlewareHandler = async (context, next) => {
  if (context.req.method !== 'GET' || !agentPollPath.test(context.req.path)) {
    return logRequest(context, next)
  }

  // Preserve the request and response logs for errors and for polls that
  // deliver work. The daemons make empty polls even when no work is queued.
  const lines: string[] = []
  try {
    await logger((line) => {
      lines.push(line)
    })(context, next)
  } finally {
    if (context.res.status !== 204) {
      for (const line of lines) console.log(line)
    }
  }
}
