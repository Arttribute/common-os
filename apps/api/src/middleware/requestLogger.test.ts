import { Hono } from 'hono'
import { requestLogger } from './requestLogger.js'

test('logs polls that return work or fail, while skipping empty polls', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {})
  const app = new Hono()
  app.use('*', requestLogger)
  app.get('/agents/idle/tasks/next', (c) => c.body(null, 204))
  app.get('/agents/busy/messages/next', (c) => c.json({ id: 'work' }))
  app.get('/agents/denied/tasks/next', (c) => c.json({ error: 'forbidden' }, 403))
  app.get('/unrelated', (c) => c.body(null, 204))
  try {
    expect((await app.request('/agents/idle/tasks/next')).status).toBe(204)
    expect(log).not.toHaveBeenCalled()

    expect((await app.request('/agents/busy/messages/next')).status).toBe(200)
    expect((await app.request('/agents/denied/tasks/next')).status).toBe(403)
    expect((await app.request('/unrelated')).status).toBe(204)
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining('<-- GET /agents/busy/messages/next'),
      expect.stringMatching(/--> GET \/agents\/busy\/messages\/next .*200/),
      expect.stringContaining('<-- GET /agents/denied/tasks/next'),
      expect.stringMatching(/--> GET \/agents\/denied\/tasks\/next .*403/),
      expect.stringContaining('<-- GET /unrelated'),
      expect.stringMatching(/--> GET \/unrelated .*204/),
    ])
  } finally {
    log.mockRestore()
  }
})
