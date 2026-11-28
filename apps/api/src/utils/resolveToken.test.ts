jest.mock('@privy-io/server-auth', () => ({ PrivyClient: jest.fn() }))
jest.mock('jose', () => ({
  createRemoteJWKSet: jest.fn(() => ({})),
  jwtVerify: jest.fn(),
}))
jest.mock('../db/mongo.js', () => ({
  tenants: jest.fn(),
  agents: jest.fn(),
}))

import { createHash } from 'crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { tenants, agents } from '../db/mongo.js'
import { resolveToken } from './resolveToken'

describe('token routing and revocation', () => {
  const originalEnvironment = { ...process.env }
  const originalFetch = global.fetch
  let tenantLookup: jest.Mock
  let agentLookup: jest.Mock
  let fetchMock: jest.Mock

  beforeEach(() => {
    jest.resetAllMocks()
    ;(createRemoteJWKSet as jest.Mock).mockReturnValue(jest.fn())
    process.env = {
      ...originalEnvironment,
      COMMONS_IDENTITY_ISSUER: 'https://identity.example/api/auth',
      COMMONS_GATEWAY_INTERNAL_SECRET: 'test-internal-secret',
    }
    delete process.env.COMMONS_IDENTITY_JWKS_URL
    delete process.env.COMMON_OS_SERVICE_TOKEN
    delete process.env.PRIVY_APP_ID
    delete process.env.PRIVY_APP_SECRET
    tenantLookup = jest.fn()
    agentLookup = jest.fn()
    ;(tenants as jest.Mock).mockResolvedValue({ findOne: tenantLookup })
    ;(agents as jest.Mock).mockResolvedValue({ findOne: agentLookup })
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ active: false }),
    })
    global.fetch = fetchMock
  })

  afterEach(() => {
    process.env = { ...originalEnvironment }
    global.fetch = originalFetch
  })

  it('validates agent credentials locally without a public introspection request', async () => {
    const token = 'cos_agent_test-credential'
    agentLookup.mockReturnValue({
      lean: async () => ({ _id: 'agent-a', tenantId: 'tenant-a' }),
    })
    expect(await resolveToken(token)).toEqual({
      tenantId: 'tenant-a', agentId: 'agent-a', authType: 'agent',
    })
    expect(agentLookup).toHaveBeenCalledWith({
      agentTokenHash: createHash('sha256').update(token).digest('hex'),
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('checks the database on every agent request so revocation remains immediate', async () => {
    const lean = jest.fn()
      .mockResolvedValueOnce({ _id: 'agent-a', tenantId: 'tenant-a' })
      .mockResolvedValueOnce(null)
    agentLookup.mockReturnValue({ lean })
    expect((await resolveToken('cos_agent_test'))?.authType).toBe('agent')
    expect(await resolveToken('cos_agent_test')).toBeNull()
    expect(lean).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('preserves tenant aliases when resolving local API keys', async () => {
    tenantLookup.mockReturnValue({
      lean: async () => ({ _id: 'old-tenant', mergedIntoTenantId: 'canonical-tenant' }),
    })
    expect(await resolveToken('cos_live_test')).toEqual({
      tenantId: 'canonical-tenant', authType: 'tenant',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an unknown local API key without falling through to external auth', async () => {
    tenantLookup.mockReturnValue({ lean: async () => null })
    expect(await resolveToken('cos_live_unknown')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('continues validating opaque identity tokens through the identity service', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({
      active: true, actorId: 'identity-user', actorType: 'user',
      workspaceId: 'workspace-a', scopes: ['compute:read'],
    }) })
    tenantLookup.mockReturnValue({ lean: async () => ({ _id: 'tenant-a' }) })
    expect(await resolveToken('opaque-identity-access-token')).toMatchObject({
      tenantId: 'tenant-a', userId: 'identity-user', authType: 'identity',
      workspaceId: 'workspace-a',
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://identity.example/api/platform/internal/oauth-tokens/introspect',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(agentLookup).not.toHaveBeenCalled()
  })

  it('rejects inactive opaque tokens and identity transport failures', async () => {
    expect(await resolveToken('inactive-opaque-token')).toBeNull()
    fetchMock.mockRejectedValueOnce(new Error('identity unavailable'))
    expect(await resolveToken('another-opaque-token')).toBeNull()
    expect(tenantLookup).not.toHaveBeenCalled()
    expect(agentLookup).not.toHaveBeenCalled()
  })

  it('continues verifying signed identity tokens before resolving their tenant', async () => {
    process.env.COMMONS_IDENTITY_JWKS_URL = 'https://identity.example/jwks'
    ;(jwtVerify as jest.Mock).mockResolvedValue({ payload: { sub: 'signed-user' } })
    tenantLookup.mockReturnValue({ lean: async () => ({ _id: 'tenant-a' }) })
    expect(await resolveToken('signed.identity.jwt')).toMatchObject({
      tenantId: 'tenant-a', userId: 'signed-user', authType: 'identity',
    })
    expect(jwtVerify).toHaveBeenCalledWith('signed.identity.jwt', expect.anything(),
      expect.objectContaining({ issuer: 'https://identity.example/api/auth', audience: 'commons-platform' }))
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
