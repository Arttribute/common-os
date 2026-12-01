'use client'
import { useState, useEffect, useCallback, useRef } from 'react'
import type { CSSProperties } from 'react'
import { useAgentStore } from '@/store/agentStore'
import type { AgentCommonsIdentity } from '@/store/agentStore'
import { getCommonOsApiUrl } from '@/lib/api-url'
import { useWorldStore } from '@/store/worldStore'
import { useAuthStore } from '@/store/authStore'
import { useAuth } from '@/hooks/useAuth'
import { useSearchParams } from 'next/navigation'

// ─── Types ─────────────────────────────────────────────────────────────────

interface SessionEntry {
  kind: 'task' | 'message'
  id: string
  createdAt: string
  // task fields
  description?: string
  status?: string
  output?: string | null
  error?: string | null
  assignedBy?: string
  startedAt?: string | null
  completedAt?: string | null
  // message fields
  content?: string
  response?: string | null
  respondedAt?: string | null
  failedAt?: string | null
  updatedAt?: string | null
  runtimeStatus?: string | null
  source?: 'human' | 'axl'
  axlDirection?: 'inbound' | 'outbound' | null
  fromAgentId?: string | null
  toAgentId?: string | null
  axlPeerId?: string | null
  axlMessageId?: string | null
}

interface AgentSession {
  _id: string
  title: string
  source?: 'human' | 'axl'
  participantAgentId?: string | null
  participantPeerId?: string | null
  isDefault: boolean
  messageCount: number
  lastMessageAt: string | null
  createdAt: string
  agcSessionId: string | null
}

interface FsNode {
  name: string
  isDir: boolean
  children: FsNode[]
  depth: number
}

interface WalletBalance {
  chainId: number
  symbol: string
  balanceWei: string | null
  formatted: string | null
  rpcConfigured: boolean
  error?: string
}

interface WalletTransaction {
  _id: string
  direction: 'inbound' | 'outbound'
  status: string
  chainId: number
  txHash: string | null
  toAddress: string
  toAgentId: string | null
  valueWei: string
  error: string | null
  createdAt: string
}

interface WalletInfo {
  address: string
  provider: 'privy' | 'dev'
  signerRef: string
  chainIds: number[]
  chains: Array<{ chainId: number; name: string }>
  balances: WalletBalance[]
  transactions: WalletTransaction[]
  policy: {
    dailyLimitWei: string
    requireApprovalAboveWei: string
    allowedContracts: string[]
  } | null
}

interface BrowserInfo {
  status: 'off' | 'starting' | 'on' | 'error'
  url?: string | null
  title?: string | null
  screenshot?: string | null
  lastAction?: string | null
  error?: string | null
  updatedAt?: string | null
}

// ─── Filesystem snapshot parser ────────────────────────────────────────────

function parseSnapshot(snapshot: string): FsNode[] {
  const lines = snapshot.split('\n').filter(Boolean)
  const root: FsNode[] = []
  const stack: Array<{ node: FsNode; indent: number }> = []

  for (let i = 1; i < lines.length; i++) {  // skip first line (root dir)
    const line = lines[i]
    const indent = line.length - line.trimStart().length
    const name = line.trim().replace('... (truncated)', '…')
    if (!name) continue

    const isDir = name.endsWith('/')
    const node: FsNode = { name: isDir ? name.slice(0, -1) : name, isDir, children: [], depth: indent }

    // Pop stack until we find the correct parent
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop()
    }

    if (stack.length === 0) {
      root.push(node)
    } else {
      stack[stack.length - 1].node.children.push(node)
    }

    stack.push({ node, indent })
  }

  return root
}

// ─── File icon ─────────────────────────────────────────────────────────────

function fileIcon(name: string, isDir: boolean): string {
  if (isDir) return '📁'
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    py: '🐍', ts: '📘', tsx: '📘', js: '📒', jsx: '📒',
    json: '⚙️', yaml: 'yml'.includes(ext) ? '⚙️' : '⚙️', yml: '⚙️',
    md: '📝', txt: '📄', sh: '⚡', env: '🔒',
    png: '🖼️', jpg: '🖼️', jpeg: '🖼️', svg: '🖼️', gif: '🖼️',
    html: '🌐', css: '🎨', sql: '🗄️', csv: '📊',
    lock: '🔒', toml: '⚙️', rs: '🦀', go: '🐹',
  }
  return map[ext] ?? '📄'
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const diff = Date.now() - new Date(iso).getTime()
  const s = Math.floor(diff / 1000)
  if (s < 60)  return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

function statusColor(status: string): string {
  const map: Record<string, string> = {
    completed: '#10b981', failed: '#ef4444', running: '#f59e0b',
    queued: '#6366f1', cancelled: '#4b5563',
    pending: '#6366f1', processing: '#f59e0b', responded: '#10b981',
  }
  return map[status] ?? '#64748b'
}

function shortId(value: string | null | undefined, head = 10, tail = 4): string {
  if (!value) return 'missing'
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

function errorText(data: unknown, fallback: string): string {
  if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
    return data.error
  }
  return fallback
}

function isWalletAddress(value: string | null | undefined): boolean {
  return Boolean(value && /^0x[a-fA-F0-9]{40}$/.test(value))
}

function formatWeiEth(value: string | null | undefined): string {
  if (!value) return '0'
  try {
    const wei = BigInt(value)
    const base = 10n ** 18n
    const whole = wei / base
    const frac = (wei % base).toString().padStart(18, '0').replace(/0+$/, '').slice(0, 6)
    return frac ? `${whole}.${frac}` : whole.toString()
  } catch {
    return value
  }
}

// ─── Sessions view ──────────────────────────────────────────────────────────

function SessionsView({
  sessions,
  allMessages,
  loading,
  activeSessionId,
  sessionMessages,
  messagesLoading,
  error,
  onSelectSession,
  onBack,
  onNewSession,
  creating,
}: {
  sessions: AgentSession[]
  allMessages: SessionEntry[]
  loading: boolean
  activeSessionId: string | null
  sessionMessages: SessionEntry[]
  messagesLoading: boolean
  error: string | null
  onSelectSession: (id: string) => void
  onBack: () => void
  onNewSession: () => void
  creating: boolean
}) {
  if (activeSessionId) {
    // Show messages within the selected session
    const session = sessions.find(s => s._id === activeSessionId)
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {/* Back button + session title */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '8px 16px',
          borderBottom: '1px solid rgba(255,255,255,0.04)',
          flexShrink: 0,
        }}>
          <button onClick={onBack} style={{
            background: 'none', border: 'none', cursor: 'pointer',
            color: '#475569', fontSize: 10, fontFamily: 'monospace', padding: '2px 6px',
          }}>← back</button>
          <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace', flex: 1 }}>
            {session?.title ?? 'Session'}
          </span>
          {session?.agcSessionId && (
            <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }} title={session.agcSessionId}>
              agc {shortId(session.agcSessionId, 12, 6)}
            </span>
          )}
          {session && !session.agcSessionId && (
            <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
              local session
            </span>
          )}
        </div>
        {error && (
          <div style={{
            margin: '8px 16px 0',
            padding: '7px 9px',
            border: '1px solid rgba(239,68,68,0.25)',
            background: 'rgba(239,68,68,0.08)',
            borderRadius: 4,
            color: '#fca5a5',
            fontSize: 11,
            fontFamily: 'monospace',
            lineHeight: 1.5,
            flexShrink: 0,
          }}>
            {error}
          </div>
        )}
        {messagesLoading ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>loading…</div>
          </div>
        ) : sessionMessages.length === 0 ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>no messages yet</div>
          </div>
        ) : (
          <div style={{ flex: 1, overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            {sessionMessages.map(entry => <SessionCard key={entry.id} entry={entry} />)}
          </div>
        )}
      </div>

    )
  }

  // Show sessions list
  if (loading) {
    return (
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>loading sessions…</div>
      </div>
    )
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Toolbar */}
      <div style={{
        padding: '8px 16px',
        borderBottom: '1px solid rgba(255,255,255,0.04)',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        flexShrink: 0,
      }}>
        <span style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace' }}>
          {sessions.length} session{sessions.length !== 1 ? 's' : ''}
        </span>
        <button
          onClick={onNewSession}
          disabled={creating}
          style={{
            background: 'rgba(59,130,246,0.1)', border: '1px solid rgba(59,130,246,0.2)',
            borderRadius: 4, color: '#93c5fd', cursor: 'pointer',
            fontSize: 11, fontFamily: 'monospace', padding: '3px 10px',
            opacity: creating ? 0.5 : 1,
          }}
        >
          {creating ? '…' : '+ new session'}
        </button>
      </div>

      {sessions.length === 0 && allMessages.length > 0 ? (
        // No sessions yet but messages exist — show flat list
        <div style={{ flex: 1, overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {allMessages.map(entry => <SessionCard key={entry.id} entry={entry} />)}
        </div>
      ) : sessions.length === 0 ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          <div style={{ fontSize: 20 }}>📭</div>
          <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>no messages yet</div>
          <div style={{ fontSize: 11, color: '#475569', fontFamily: 'monospace' }}>send a message to start chatting</div>
        </div>
      ) : (
        <div style={{ flex: 1, overflowY: 'auto', padding: '8px 0' }}>
          {sessions.map(sess => (
            <SessionRow key={sess._id} session={sess} onClick={() => onSelectSession(sess._id)} />
          ))}
        </div>
      )}
    </div>
  )
}

function SessionRow({ session, onClick }: { session: AgentSession; onClick: () => void }) {
  const [hovered, setHovered] = useState(false)
  const isAxl = session.source === 'axl'
  const participant = session.participantAgentId ?? session.participantPeerId ?? null
  return (
    <div
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        padding: '10px 16px',
        cursor: 'pointer',
        background: hovered ? 'rgba(59,130,246,0.06)' : 'transparent',
        borderLeft: session.isDefault ? '2px solid #3b82f6' : '2px solid transparent',
        display: 'flex', flexDirection: 'column', gap: 3,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: 10, color: session.isDefault ? '#93c5fd' : '#94a3b8', fontFamily: 'monospace', flex: 1 }}>
          {session.title}
        </span>
        {isAxl && (
          <span style={{ fontSize: 10, color: '#06b6d4', fontFamily: 'monospace', background: 'rgba(6,182,212,0.1)', padding: '1px 5px', borderRadius: 3 }}>
            AXL
          </span>
        )}
        {session.isDefault && (
          <span style={{ fontSize: 10, color: '#3b82f6', fontFamily: 'monospace', background: 'rgba(59,130,246,0.1)', padding: '1px 5px', borderRadius: 3 }}>
            active
          </span>
        )}
        <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
          {relativeTime(session.lastMessageAt ?? session.createdAt)}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>
          {session.messageCount} message{session.messageCount !== 1 ? 's' : ''}
        </span>
        {participant && (
          <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }} title={participant}>
            peer {shortId(participant, 10, 4)}
          </span>
        )}
        {session.agcSessionId && (
          <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }} title={session.agcSessionId}>
            agc {shortId(session.agcSessionId, 10, 4)}
          </span>
        )}
        {!session.agcSessionId && (
          <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
            local
          </span>
        )}
      </div>
    </div>
  )
}

function SessionCard({ entry }: { entry: SessionEntry }) {
  const [expanded, setExpanded] = useState(false)
  const waitingLabel = entry.runtimeStatus === 'waiting_for_openclaw'
    ? 'waiting for OpenClaw…'
    : entry.runtimeStatus === 'waiting_for_hermes'
      ? 'waiting for Hermes…'
    : entry.runtimeStatus === 'waiting_for_openclaw_cli'
      ? 'waiting for OpenClaw CLI…'
      : entry.runtimeStatus?.startsWith('tool:')
        ? entry.runtimeStatus.replace(/^tool:/, '')
        : entry.status === 'pending'
          ? 'queued for agent…'
          : 'waiting for agent…'

  if (entry.kind === 'message') {
    const isAxl = entry.source === 'axl'
    const outbound = entry.axlDirection === 'outbound'
    const requestLabel = isAxl
      ? outbound
        ? `AGT → ${shortId(entry.toAgentId ?? entry.axlPeerId, 8, 4)}`
        : `AXL ${shortId(entry.fromAgentId ?? entry.axlPeerId, 8, 4)}`
      : 'YOU'
    const responseLabel = isAxl && outbound
      ? `AXL ${shortId(entry.toAgentId ?? entry.axlPeerId, 8, 4)}`
      : 'AGT'
    return (
      <div style={{ borderLeft: '2px solid #1e3a5f', paddingLeft: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
        {/* Human message */}
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <span
            title={isAxl ? (outbound ? entry.toAgentId ?? entry.axlPeerId ?? undefined : entry.fromAgentId ?? entry.axlPeerId ?? undefined) : undefined}
            style={{ fontSize: 11, color: isAxl ? '#06b6d4' : '#3b82f6', fontFamily: 'monospace', fontWeight: 700, flexShrink: 0, marginTop: 1 }}
          >
            {requestLabel}
          </span>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 10, color: '#cbd5e1', fontFamily: 'monospace', lineHeight: 1.6, wordBreak: 'break-word' }}>
              {entry.content}
            </div>
            <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', marginTop: 2 }}>
              {relativeTime(entry.createdAt)}
            </div>
          </div>
        </div>

        {/* Agent response */}
        {entry.response ? (
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <span style={{ fontSize: 11, color: outbound ? '#06b6d4' : '#10b981', fontFamily: 'monospace', fontWeight: 700, flexShrink: 0, marginTop: 1 }}>
              {responseLabel}
            </span>
            <div style={{ flex: 1 }}>
              <div
                style={{
                  fontSize: 10,
                  color: '#94a3b8',
                  fontFamily: 'monospace',
                  lineHeight: 1.6,
                  wordBreak: 'break-word',
                  maxHeight: expanded ? 'none' : 80,
                  overflow: expanded ? 'visible' : 'hidden',
                }}
              >
                {entry.response}
              </div>
              {entry.response.length > 200 && (
                <button
                  onClick={() => setExpanded(!expanded)}
                  style={{
                    background: 'none', border: 'none', cursor: 'pointer',
                    fontSize: 10, color: '#3b82f6', fontFamily: 'monospace',
                    padding: '2px 0', marginTop: 2,
                  }}
                >
                  {expanded ? '▲ collapse' : '▼ expand'}
                </button>
              )}
              <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', marginTop: 2 }}>
                {entry.status === 'processing' ? waitingLabel : relativeTime(entry.respondedAt)}
              </div>
            </div>
          </div>
        ) : entry.status === 'processing' || entry.status === 'pending' ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 28 }}>
            <span style={{ fontSize: 11, color: '#f59e0b', fontFamily: 'monospace' }}>{waitingLabel}</span>
          </div>
        ) : entry.status === 'failed' ? (
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: 28 }}>
            <span style={{ fontSize: 11, color: '#ef4444', fontFamily: 'monospace' }}>failed</span>
            {entry.error && (
              <span style={{ fontSize: 10, color: '#fca5a5', fontFamily: 'monospace', lineHeight: 1.5, wordBreak: 'break-word' }}>
                {entry.error}
              </span>
            )}
          </div>
        ) : null}
      </div>
    )
  }

  // Task entry
  const color = statusColor(entry.status ?? 'queued')
  return (
    <div style={{ borderLeft: `2px solid ${color}44`, paddingLeft: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: 11, fontFamily: 'monospace', color: '#f59e0b', fontWeight: 700 }}>TASK</span>
        <span
          style={{
            fontSize: 10, fontFamily: 'monospace', color,
            background: `${color}18`, border: `1px solid ${color}44`,
            padding: '1px 5px', borderRadius: 3, textTransform: 'uppercase', letterSpacing: 0.5,
          }}
        >
          {entry.status}
        </span>
        <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', marginLeft: 'auto' }}>
          {relativeTime(entry.createdAt)}
        </span>
      </div>
      <div style={{ fontSize: 10, color: '#cbd5e1', fontFamily: 'monospace', lineHeight: 1.5, wordBreak: 'break-word' }}>
        {entry.description}
      </div>
      {(entry.output || entry.error) && (
        <div style={{ marginTop: 2 }}>
          <button
            onClick={() => setExpanded(!expanded)}
            style={{
              background: 'none', border: 'none', cursor: 'pointer',
              fontSize: 10, color: '#475569', fontFamily: 'monospace', padding: 0,
            }}
          >
            {expanded ? '▲ hide output' : '▼ show output'}
          </button>
          {expanded && (
            <div style={{
              marginTop: 4,
              fontSize: 11,
              color: entry.error ? '#ef4444' : '#64748b',
              fontFamily: 'monospace',
              background: 'rgba(0,0,0,0.3)',
              padding: '6px 8px',
              borderRadius: 4,
              lineHeight: 1.6,
              wordBreak: 'break-word',
              maxHeight: 160,
              overflowY: 'auto',
            }}>
              {entry.error ?? entry.output}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Computer / filesystem view ─────────────────────────────────────────────

interface ComputerViewProps {
  agentRole: string
  pod?: { provider: string; region: string; namespaceId?: string | null }
  snapshot: string | null
  loading: boolean
  error: string | null
  apiUrl?: string
  fleetId?: string | null
  agentId?: string
  resolveToken?: () => Promise<string | null>
}

function ComputerView({ agentRole, pod, snapshot, loading, error, apiUrl, fleetId, agentId, resolveToken }: ComputerViewProps) {
  const [path, setPath] = useState<string[]>([])
  const [history, setHistory] = useState<string[][]>([[]])
  const [histIdx, setHistIdx] = useState(0)
  const [openFilePath, setOpenFilePath] = useState<string | null>(null)
  const [fileContent, setFileContent] = useState<string | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState<string | null>(null)
  const fileRequest = useRef<AbortController | null>(null)

  useEffect(() => () => fileRequest.current?.abort(), [agentId])

  const tree = snapshot ? parseSnapshot(snapshot) : null

  // Navigate to a child directory
  function navigateTo(newPath: string[]) {
    const trimmed = history.slice(0, histIdx + 1)
    setHistory([...trimmed, newPath])
    setHistIdx(trimmed.length)
    setPath(newPath)
    setOpenFilePath(null)
    setFileContent(null)
    setFileError(null)
  }

  function navBack() {
    if (openFilePath) {
      setOpenFilePath(null)
      setFileContent(null)
      setFileError(null)
      return
    }
    if (histIdx === 0) return
    const prev = history[histIdx - 1]
    setHistIdx(histIdx - 1)
    setPath(prev)
  }

  function navUp() {
    if (openFilePath) {
      fileRequest.current?.abort()
      setOpenFilePath(null)
      setFileContent(null)
      setFileError(null)
      setFileLoading(false)
      return
    }
    if (path.length === 0) return
    navigateTo(path.slice(0, -1))
  }

  async function openFile(fileName: string) {
    const fullPath = '/' + [...path, fileName].join('/')
    setOpenFilePath(fullPath)
    setFileContent(null)
    setFileError(null)

    if (!apiUrl || !fleetId || !agentId || !resolveToken) {
      setFileError('File preview is only available in live mode.')
      return
    }

    fileRequest.current?.abort()
    const controller = new AbortController()
    fileRequest.current = controller
    setFileLoading(true)
    try {
      const token = await resolveToken()
      const url = `${apiUrl}/fleets/${fleetId}/agents/${agentId}/workspace/read?path=${encodeURIComponent(fullPath)}`
      const readFile = () => fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: controller.signal,
      })
      let res = await readFile()
      for (let attempt = 0; res.status === 202 && attempt < 45 && !controller.signal.aborted; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 4_000))
        res = await readFile()
      }
      if (res.status === 202) {
        setFileError('The agent is still starting. Open the file again in a moment.')
        return
      }
      if (res.ok) {
        const data = await res.json() as { content?: string } | string
        const content = typeof data === 'string' ? data : (data as { content?: string }).content ?? ''
        setFileContent(content)
      } else {
        const data = await res.json().catch(() => null)
        setFileError(errorText(data, `Could not read file (${res.status})`))
      }
    } catch {
      if (!controller.signal.aborted) setFileError('Could not connect to workspace API')
    } finally {
      if (!controller.signal.aborted) setFileLoading(false)
    }
  }

  // Resolve current directory nodes
  function currentNodes(): FsNode[] {
    if (!tree) return []
    let nodes = tree
    for (const segment of path) {
      const dir = nodes.find((n) => n.isDir && n.name === segment)
      if (!dir) return []
      nodes = dir.children
    }
    return nodes
  }

  const nodes = currentNodes()
  const sortedNodes = [
    ...nodes.filter((n) => n.isDir).sort((a, b) => a.name.localeCompare(b.name)),
    ...nodes.filter((n) => !n.isDir).sort((a, b) => a.name.localeCompare(b.name)),
  ]

  const pathStr = openFilePath ?? (path.length === 0 ? '/' : '/' + path.join('/'))

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: '#080c14' }}>
      {/* Window chrome — retro toolbar */}
      <div style={{
        background: 'linear-gradient(180deg, #1a2540 0%, #111827 100%)',
        borderBottom: '1px solid rgba(255,255,255,0.06)',
        padding: '6px 10px',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
      }}>
        {/* Back / Up buttons */}
        <NavButton disabled={histIdx === 0 && !openFilePath} onClick={navBack} title="Back">◀</NavButton>
        <NavButton disabled={path.length === 0 && !openFilePath} onClick={navUp} title="Up">▲</NavButton>

        {/* Address bar */}
        <div style={{
          flex: 1,
          background: '#0a0e1a',
          border: '1px solid rgba(255,255,255,0.1)',
          borderRadius: 3,
          padding: '3px 8px',
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          fontSize: 11,
          fontFamily: 'monospace',
          color: '#64748b',
          overflow: 'hidden',
        }}>
          <span style={{ color: '#64748b', flexShrink: 0 }}>📂</span>
          <span style={{ color: '#475569', flexShrink: 0 }}>workspace</span>
          {path.map((seg, i) => (
            <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
              <span style={{ color: '#475569' }}> › </span>
              <span
                style={{ color: i === path.length - 1 ? '#94a3b8' : '#475569', cursor: 'pointer' }}
                onClick={() => navigateTo(path.slice(0, i + 1))}
              >
                {seg}
              </span>
            </span>
          ))}
        </div>

        <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>{pathStr}</span>
      </div>

      {/* Main content area */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
        {/* Left sidebar — "drives" */}
        <div style={{
          width: 120,
          background: '#0a0e18',
          borderRight: '1px solid rgba(255,255,255,0.04)',
          padding: '8px 0',
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 1,
        }}>
          <div style={{ padding: '4px 10px 8px', fontSize: 10, color: '#475569', fontFamily: 'monospace', textTransform: 'uppercase', letterSpacing: 1 }}>
            Devices
          </div>
          <SidebarItem
            icon="💾"
            label="workspace"
            active={true}
            onClick={() => navigateTo([])}
          />
          <div style={{ marginTop: 12, padding: '4px 10px 6px', fontSize: 10, color: '#475569', fontFamily: 'monospace', textTransform: 'uppercase', letterSpacing: 1 }}>
            Pod Info
          </div>
          {pod && (
            <>
              <div style={{ padding: '3px 10px', fontSize: 10, color: '#64748b', fontFamily: 'monospace', lineHeight: 1.8 }}>
                <div>☁️ {pod.provider}</div>
                <div>📍 {pod.region}</div>
                {pod.namespaceId && (
                  <div style={{ color: '#475569', fontSize: 10, wordBreak: 'break-all', marginTop: 2 }}>
                    {pod.namespaceId.slice(0, 16)}…
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* File area */}
        <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          {loading ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>loading workspace…</div>
            </div>
          ) : openFilePath ? (
            <FileContentView
              path={openFilePath}
              content={fileContent}
              loading={fileLoading}
              error={fileError}
              onClose={() => { setOpenFilePath(null); setFileContent(null); setFileError(null) }}
            />
          ) : !snapshot ? (
            <NoSnapshot agentRole={agentRole} pod={pod} error={error} />
          ) : sortedNodes.length === 0 ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 16 }}>📂</div>
              <div style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace' }}>empty folder</div>
            </div>
          ) : (
            <div style={{
              flex: 1,
              overflowY: 'auto',
              padding: 8,
              display: 'flex',
              flexWrap: 'wrap',
              gap: 2,
              alignContent: 'flex-start',
            }}>
              {sortedNodes.map((node) => (
                <FileItem
                  key={node.name}
                  node={node}
                  onOpen={() => {
                    if (node.isDir) navigateTo([...path, node.name])
                    else void openFile(node.name)
                  }}
                />
              ))}
            </div>
          )}

          {/* Status bar */}
          <div style={{
            height: 22,
            borderTop: '1px solid rgba(255,255,255,0.04)',
            background: '#0a0e18',
            display: 'flex',
            alignItems: 'center',
            padding: '0 10px',
            gap: 16,
            flexShrink: 0,
          }}>
            <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
              {sortedNodes.filter((n) => n.isDir).length} folder(s)
            </span>
            <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
              {sortedNodes.filter((n) => !n.isDir).length} file(s)
            </span>
            {snapshot && (
              <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', marginLeft: 'auto' }}>
                workspace snapshot
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Browser view ───────────────────────────────────────────────────────────

function browserStatusColor(status: BrowserInfo['status'] | undefined): string {
  switch (status) {
    case 'on': return '#22c55e'
    case 'starting': return '#f59e0b'
    case 'error': return '#ef4444'
    default: return '#64748b'
  }
}

interface BrowserViewProps {
  browser: BrowserInfo | null
  loading: boolean
  error: string | null
}

function BrowserView({ browser, loading, error }: BrowserViewProps) {
  const status = browser?.status ?? 'off'
  const color = browserStatusColor(status)
  const isLive = status === 'on' || status === 'starting'

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: '#080c14' }}>
      {/* Toolbar — status + url */}
      <div style={{
        background: 'linear-gradient(180deg, #1a2540 0%, #111827 100%)',
        borderBottom: '1px solid rgba(255,255,255,0.06)',
        padding: '6px 10px',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        flexShrink: 0,
      }}>
        <span style={{ width: 7, height: 7, borderRadius: 999, background: color, boxShadow: `0 0 8px ${color}`, flexShrink: 0 }} />
        <span style={{ fontSize: 10, color, fontFamily: 'monospace', textTransform: 'uppercase', flexShrink: 0 }}>{status}</span>
        <div style={{
          flex: 1,
          background: '#0a0e1a',
          border: '1px solid rgba(255,255,255,0.1)',
          borderRadius: 3,
          padding: '3px 8px',
          fontSize: 11,
          fontFamily: 'monospace',
          color: browser?.url ? '#94a3b8' : '#475569',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {browser?.url ?? 'no page open'}
        </div>
        {browser?.updatedAt && (
          <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', flexShrink: 0 }}>{relativeTime(browser.updatedAt)}</span>
        )}
      </div>

      {/* Viewport */}
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {loading && !browser ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>loading browser…</div>
          </div>
        ) : error && !browser ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 16 }}>⚠️</div>
            <div style={{ fontSize: 11, color: '#fca5a5', fontFamily: 'monospace' }}>{error}</div>
          </div>
        ) : browser?.screenshot ? (
          <div style={{ flex: 1, overflow: 'auto', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: 12, background: '#020617' }}>
            <img
              src={browser.screenshot}
              alt="Agent browser viewport"
              style={{
                maxWidth: '100%',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: 4,
                boxShadow: isLive ? `0 0 0 1px ${color}33` : undefined,
                display: 'block',
              }}
            />
          </div>
        ) : (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 16 }}>🌐</div>
            <div style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace' }}>
              {status === 'starting' ? 'browser is launching…' : 'agent browser is off'}
            </div>
            <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
              it will appear here when the agent opens a page
            </div>
          </div>
        )}
      </div>

      {/* Status bar — what the agent is doing */}
      <div style={{
        minHeight: 22,
        borderTop: '1px solid rgba(255,255,255,0.04)',
        background: '#0a0e18',
        display: 'flex',
        alignItems: 'center',
        padding: '4px 10px',
        gap: 10,
        flexShrink: 0,
      }}>
        <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', flexShrink: 0 }}>doing:</span>
        <span style={{
          fontSize: 10,
          color: browser?.error ? '#ef4444' : '#94a3b8',
          fontFamily: 'monospace',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {browser?.error ?? browser?.lastAction ?? browser?.title ?? '—'}
        </span>
      </div>
    </div>
  )
}

function NavButton({ children, disabled, onClick, title }: {
  children: React.ReactNode
  disabled: boolean
  onClick: () => void
  title: string
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      style={{
        background: disabled ? 'transparent' : 'rgba(255,255,255,0.05)',
        border: '1px solid rgba(255,255,255,0.08)',
        borderRadius: 3,
        color: disabled ? '#475569' : '#475569',
        cursor: disabled ? 'default' : 'pointer',
        fontSize: 11,
        fontFamily: 'monospace',
        width: 22,
        height: 22,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {children}
    </button>
  )
}

function SidebarItem({ icon, label, active, onClick }: {
  icon: string; label: string; active: boolean; onClick: () => void
}) {
  return (
    <div
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '5px 10px',
        cursor: 'pointer',
        background: active ? 'rgba(59, 130, 246, 0.12)' : 'transparent',
        borderLeft: active ? '2px solid #3b82f6' : '2px solid transparent',
      }}
    >
      <span style={{ fontSize: 11 }}>{icon}</span>
      <span style={{ fontSize: 11, color: active ? '#93c5fd' : '#475569', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </span>
    </div>
  )
}

function FileItem({ node, onOpen }: { node: FsNode; onOpen: () => void }) {
  const [hovered, setHovered] = useState(false)
  return (
    <div
      onClick={onOpen}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        width: 88,
        padding: '8px 4px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 4,
        borderRadius: 4,
        cursor: 'pointer',
        background: hovered ? 'rgba(59, 130, 246, 0.1)' : 'transparent',
        border: hovered ? '1px solid rgba(59, 130, 246, 0.2)' : '1px solid transparent',
        transition: 'background 0.1s, border 0.1s',
        userSelect: 'none',
      }}
    >
      <span style={{ fontSize: 22, lineHeight: 1 }}>{fileIcon(node.name, node.isDir)}</span>
      <span style={{
        fontSize: 10,
        color: node.isDir ? '#e8b44a' : '#8ab4d4',
        fontFamily: 'monospace',
        textAlign: 'center',
        lineHeight: 1.3,
        wordBreak: 'break-all',
        maxWidth: 80,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        maxHeight: 28,
      }}>
        {node.name}
      </span>
    </div>
  )
}

function FileContentView({
  path,
  content,
  loading,
  error,
  onClose,
}: {
  path: string
  content: string | null
  loading: boolean
  error: string | null
  onClose: () => void
}) {
  const fileName = path.split('/').pop() ?? path
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '6px 10px', background: '#0a0e18',
        borderBottom: '1px solid rgba(255,255,255,0.04)', flexShrink: 0,
      }}>
        <button
          onClick={onClose}
          style={{
            background: 'none', border: 'none', cursor: 'pointer',
            color: '#475569', fontSize: 10, fontFamily: 'monospace', padding: '2px 4px',
          }}
        >
          ← back
        </button>
        <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {path}
        </span>
        <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
          {fileIcon(fileName, false)}
        </span>
      </div>
      {loading ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <span style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>loading…</span>
        </div>
      ) : error ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <span style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'monospace', textAlign: 'center', lineHeight: 1.7 }}>
            {error}
          </span>
        </div>
      ) : (
        <pre style={{
          flex: 1, margin: 0, padding: '10px 14px',
          overflowY: 'auto', overflowX: 'auto',
          fontSize: 11, color: '#94a3b8', fontFamily: 'monospace',
          lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          background: '#060a12',
        }}>
          {content ?? ''}
        </pre>
      )}
    </div>
  )
}

function NoSnapshot({ agentRole, pod, error }: {
  agentRole: string
  pod?: { provider: string; region: string; namespaceId?: string | null }
  error?: string | null
}) {
  return (
    <div style={{
      flex: 1,
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 10,
      padding: 24,
    }}>
      <div style={{ fontSize: 32 }}>🖥️</div>
      <div style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace', textAlign: 'center', lineHeight: 1.8 }}>
        {agentRole} pod is online<br />
        <span style={{ fontSize: 11, color: '#475569' }}>
          Workspace snapshot will appear once the agent processes its first task.
        </span>
      </div>
      {error && (
        <div style={{
          maxWidth: 320,
          padding: '7px 9px',
          border: '1px solid rgba(239,68,68,0.25)',
          background: 'rgba(239,68,68,0.08)',
          borderRadius: 4,
          color: '#fca5a5',
          fontSize: 11,
          fontFamily: 'monospace',
          lineHeight: 1.5,
          textAlign: 'center',
        }}>
          {error}
        </div>
      )}
      {pod && (
        <div style={{
          marginTop: 8,
          padding: '8px 14px',
          background: 'rgba(255,255,255,0.02)',
          border: '1px solid rgba(255,255,255,0.05)',
          borderRadius: 6,
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
          alignItems: 'center',
        }}>
          <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>☁️ {pod.provider} · 📍 {pod.region}</div>
          {pod.namespaceId && (
            <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>{pod.namespaceId}</div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Wallet view ────────────────────────────────────────────────────────────

function WalletView({
  wallet,
  loading,
  error,
  onRefresh,
}: {
  wallet: WalletInfo | null
  loading: boolean
  error: string | null
  onRefresh: () => void
}) {
  return (
    <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', background: '#080c14' }}>
      <div style={{
        height: 38,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '0 14px',
        borderBottom: '1px solid rgba(255,255,255,0.04)',
        background: '#0a0e1a',
        flexShrink: 0,
      }}>
        <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace', textTransform: 'uppercase', letterSpacing: 1 }}>
          Wallet
        </span>
        <span style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>
          Base Sepolia
        </span>
        <button onClick={onRefresh} style={{
          marginLeft: 'auto',
          background: 'rgba(255,255,255,0.04)',
          border: '1px solid rgba(255,255,255,0.08)',
          color: '#94a3b8',
          fontSize: 10,
          fontFamily: 'monospace',
          borderRadius: 4,
          padding: '4px 8px',
          cursor: 'pointer',
        }}>
          refresh
        </button>
      </div>

      {error && (
        <div style={{
          margin: 12,
          padding: '8px 10px',
          border: '1px solid rgba(239,68,68,0.25)',
          background: 'rgba(239,68,68,0.08)',
          color: '#fca5a5',
          borderRadius: 4,
          fontSize: 11,
          fontFamily: 'monospace',
        }}>
          {error}
        </div>
      )}

      {loading ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>loading wallet…</div>
        </div>
      ) : !wallet ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace' }}>wallet not provisioned</div>
        </div>
      ) : (
        <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{
            display: 'grid',
            gridTemplateColumns: '1.4fr 0.8fr 0.8fr',
            gap: 10,
          }}>
            <WalletMetric label="address" value={wallet.address} title={wallet.address} mono />
            <WalletMetric label="provider" value={wallet.provider} mono />
            <WalletMetric label="signer" value={shortId(wallet.signerRef, 12, 6)} title={wallet.signerRef} mono />
          </div>

          <div>
            <SectionLabel label="balances" />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {wallet.balances.map((balance) => {
                const chain = wallet.chains.find(c => c.chainId === balance.chainId)
                const amount = balance.formatted ?? 'unavailable'
                return (
                  <div key={balance.chainId} style={walletRowStyle}>
                    <div style={{ minWidth: 130 }}>
                      <div style={{ fontSize: 11, color: '#cbd5e1', fontFamily: 'monospace' }}>{chain?.name ?? `Chain ${balance.chainId}`}</div>
                      <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>eip155:{balance.chainId}</div>
                    </div>
                    <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
                      <div style={{ fontSize: 13, color: balance.error ? '#fca5a5' : '#86efac', fontFamily: 'monospace' }}>
                        {amount} {balance.symbol}
                      </div>
                      <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
                        {balance.error ?? (balance.rpcConfigured ? `${shortId(balance.balanceWei, 12, 4)} wei` : 'RPC not configured')}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div>
            <SectionLabel label="policy" />
            <div style={walletRowStyle}>
              <WalletPolicyField label="daily limit" value={`${formatWeiEth(wallet.policy?.dailyLimitWei)} ETH`} />
              <WalletPolicyField label="approval above" value={`${formatWeiEth(wallet.policy?.requireApprovalAboveWei)} ETH`} />
              <WalletPolicyField label="allowlist" value={wallet.policy?.allowedContracts.length ? `${wallet.policy.allowedContracts.length} contracts` : 'open'} />
            </div>
          </div>

          <div>
            <SectionLabel label="transactions" />
            {wallet.transactions.length === 0 ? (
              <div style={{ fontSize: 11, color: '#64748b', fontFamily: 'monospace', padding: '8px 2px' }}>no transactions yet</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {wallet.transactions.map((tx) => (
                  <div key={tx._id} style={walletRowStyle}>
                    <div style={{ minWidth: 86 }}>
                      <div style={{ fontSize: 11, color: statusColor(tx.status), fontFamily: 'monospace' }}>{tx.status}</div>
                      <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>{relativeTime(tx.createdAt)}</div>
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, color: '#cbd5e1', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {formatWeiEth(tx.valueWei)} ETH → {tx.toAgentId ?? shortId(tx.toAddress, 12, 6)}
                      </div>
                      <div style={{ fontSize: 10, color: tx.error ? '#fca5a5' : '#475569', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {tx.error ?? (tx.txHash ? shortId(tx.txHash, 16, 8) : tx._id)}
                      </div>
                    </div>
                    <span style={{ fontSize: 10, color: '#64748b', fontFamily: 'monospace' }}>{tx.chainId}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

const walletRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  padding: '8px 10px',
  background: 'rgba(255,255,255,0.03)',
  border: '1px solid rgba(255,255,255,0.05)',
  borderRadius: 6,
}

function SectionLabel({ label }: { label: string }) {
  return (
    <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 6 }}>
      {label}
    </div>
  )
}

function WalletMetric({ label, value, title, mono }: { label: string; value: string; title?: string; mono?: boolean }) {
  return (
    <div style={{
      padding: '9px 10px',
      background: 'rgba(255,255,255,0.03)',
      border: '1px solid rgba(255,255,255,0.05)',
      borderRadius: 6,
      minWidth: 0,
    }}>
      <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', marginBottom: 4 }}>{label}</div>
      <div title={title} style={{
        fontSize: 12,
        color: '#cbd5e1',
        fontFamily: mono ? 'monospace' : undefined,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}>
        {value}
      </div>
    </div>
  )
}

function WalletPolicyField({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ flex: 1, minWidth: 0 }}>
      <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>{label}</div>
      <div style={{ fontSize: 12, color: '#cbd5e1', fontFamily: 'monospace', marginTop: 2 }}>{value}</div>
    </div>
  )
}

// ─── Main modal ─────────────────────────────────────────────────────────────

export function AgentDetailModal() {
  const isOpen       = useAgentStore((s) => s.detailModalOpen)
  const closeModal   = useAgentStore((s) => s.closeDetailModal)
  const selectedId   = useAgentStore((s) => s.selectedAgentId)
  const agents       = useAgentStore((s) => s.agents)
  const storeFleetId = useWorldStore((s) => s.fleetId)
  const storedApiKey = useAuthStore((s) => s.apiKey)
  const searchParams = useSearchParams()
  const { getAccessToken, authenticated } = useAuth()

  const [tab, setTab] = useState<'sessions' | 'computer' | 'browser' | 'wallet'>('sessions')
  const [sessions, setSessions]   = useState<AgentSession[]>([])
  const [snapshot, setSnapshot]   = useState<string | null>(null)
  const [browser, setBrowser] = useState<BrowserInfo | null>(null)
  const [sessLoading, setSessLoading] = useState(false)
  const [snapLoading, setSnapLoading] = useState(false)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [sessionMessages, setSessionMessages] = useState<SessionEntry[]>([])
  const [msgsLoading, setMsgsLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [allMessages, setAllMessages] = useState<SessionEntry[]>([])
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [powerPreference, setPowerPreference] = useState<{ agentId: string; keepAlive: boolean } | null>(null)
  const [powerSaving, setPowerSaving] = useState(false)
  const [powerError, setPowerError] = useState<string | null>(null)
  const [walletInfo, setWalletInfo] = useState<WalletInfo | null>(null)
  const [walletLoading, setWalletLoading] = useState(false)
  const [walletError, setWalletError] = useState<string | null>(null)

  const agent = selectedId ? agents[selectedId] : null
  const setActiveSession = useAgentStore((s) => s.setActiveSession)
  const urlFleet = searchParams.get('fleet')
  const fleetId = urlFleet ?? storeFleetId
  const apiUrl = getCommonOsApiUrl()

  const isLive = Boolean(apiUrl && fleetId && (storedApiKey || process.env.NEXT_PUBLIC_API_KEY || authenticated))

  async function resolveToken(): Promise<string | null> {
    if (authenticated) {
      try {
        const token = await getAccessToken()
        if (token) return token
      } catch { /* use authenticated session or fail closed */ }
      return null
    }
    if (process.env.NEXT_PUBLIC_API_KEY) return process.env.NEXT_PUBLIC_API_KEY
    if (storedApiKey) return storedApiKey
    return null
  }

  const fetchSessions = useCallback(async () => {
    if (!isLive || !selectedId || !fleetId) return
    setSessLoading(true)
    setSessionError(null)
    try {
      const token = await resolveToken()
      const [sessRes, msgsRes] = await Promise.all([
        fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}/sessions`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}/human-messages`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ])
      if (sessRes.ok) {
        setSessions(await sessRes.json() as AgentSession[])
      } else {
        const data = await sessRes.json().catch(() => null)
        setSessionError(errorText(data, `could not load sessions (${sessRes.status})`))
      }
      if (msgsRes.ok) {
        const raw = await msgsRes.json() as Array<Record<string, unknown>>
        setAllMessages(raw.map(m => ({
          ...m,
          id: (m._id ?? m.id) as string,
          kind: 'message' as const,
        }) as SessionEntry))
      }
    } catch {
      setSessionError('could not connect to sessions API')
    }
    finally { setSessLoading(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, selectedId, fleetId])

  const fetchSessionMessages = useCallback(async (sessionId: string) => {
    if (!isLive || !selectedId || !fleetId) return
    setMsgsLoading(true)
    setSessionError(null)
    try {
      const token = await resolveToken()
      const res = await fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}/sessions/${sessionId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.ok) {
        const data = await res.json() as { messages?: Array<Record<string, unknown>> }
        setSessionMessages((data.messages ?? []).map(m => ({
          ...m,
          id: (m._id ?? m.id) as string,
          kind: (m.kind ?? 'message') as SessionEntry['kind'],
        }) as SessionEntry))
      } else {
        const data = await res.json().catch(() => null)
        setSessionError(errorText(data, `could not load session messages (${res.status})`))
      }
    } catch {
      setSessionError('could not connect to session messages API')
    }
    finally { setMsgsLoading(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, selectedId, fleetId])

  const createSession = useCallback(async () => {
    if (!isLive || !selectedId || !fleetId) return
    setCreating(true)
    setSessionError(null)
    try {
      const token = await resolveToken()
      const res = await fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}/sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        setSessionError(errorText(data, `could not create Agent Commons session (${res.status})`))
        return
      }
      const created = await res.json() as { _id?: string; agcSessionId?: string | null }
      const newSessionId = created.agcSessionId ?? created._id ?? null
      if (newSessionId) {
        setActiveSessionId(newSessionId)
        setActiveSession(selectedId, newSessionId)
        void fetchSessionMessages(newSessionId)
      }
      await fetchSessions()
    } catch {
      setSessionError('could not connect to create an Agent Commons session')
    }
    finally { setCreating(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, selectedId, fleetId, fetchSessions, fetchSessionMessages, setActiveSession])

  const fetchWorkspace = useCallback(async () => {
    if (!isLive || !selectedId || !fleetId) return
    setSnapLoading(true)
    setWorkspaceError(null)
    try {
      const token = await resolveToken()
      const res = await fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.ok) {
        const data = await res.json() as {
          workspace?: { snapshot?: string } | null
          browser?: BrowserInfo | null
          powerPreference?: { keepAlive: boolean } | null
        }
        setSnapshot(data.workspace?.snapshot ?? null)
        setBrowser(data.browser ?? null)
        setPowerPreference(data.powerPreference
          ? { agentId: selectedId, keepAlive: data.powerPreference.keepAlive }
          : null)
      } else {
        const data = await res.json().catch(() => null)
        setWorkspaceError(errorText(data, `could not load workspace snapshot (${res.status})`))
      }
    } catch {
      setWorkspaceError('could not connect to workspace API')
    }
    finally { setSnapLoading(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, selectedId, fleetId])

  async function changePowerPreference(keepAlive: boolean) {
    if (!fleetId || !selectedId) return
    setPowerSaving(true)
    setPowerError(null)
    try {
      const token = await resolveToken()
      const res = await fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}/power`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepAlive }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error(errorText(data, 'Could not save the power preference.'))
      setPowerPreference((preference) => preference?.agentId === selectedId
        ? { agentId: selectedId, keepAlive: data.keepAlive === true }
        : preference)
    } catch (error) {
      setPowerError(error instanceof Error ? error.message : 'Could not save the power preference.')
    } finally {
      setPowerSaving(false)
    }
  }

  const fetchWallet = useCallback(async () => {
    if (!isLive || !selectedId || !fleetId) return
    setWalletLoading(true)
    setWalletError(null)
    try {
      const token = await resolveToken()
      const res = await fetch(`${apiUrl}/fleets/${fleetId}/agents/${selectedId}/wallet`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.ok) {
        setWalletInfo(await res.json() as WalletInfo)
      } else {
        const data = await res.json().catch(() => null)
        setWalletError(errorText(data, `could not load wallet (${res.status})`))
      }
    } catch {
      setWalletError('could not connect to wallet API')
    } finally {
      setWalletLoading(false)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, selectedId, fleetId])

  useEffect(() => {
    if (!isOpen || !selectedId) return
    setSessions([])
    setAllMessages([])
    setSessionError(null)
    setWorkspaceError(null)
    setWalletError(null)
    setSnapshot(null)
    setBrowser(null)
    setWalletInfo(null)
    setTab('sessions')
    setActiveSessionId(null)
    setSessionMessages([])
    void fetchSessions()
  }, [isOpen, selectedId, fetchSessions])

  // Auto-refresh sessions list or session messages every 5 s while the sessions tab is active
  useEffect(() => {
    if (!isOpen || tab !== 'sessions') return
    if (activeSessionId) {
      const id = setInterval(() => { void fetchSessionMessages(activeSessionId) }, 5_000)
      return () => clearInterval(id)
    }
    const id = setInterval(() => { void fetchSessions() }, 5_000)
    return () => clearInterval(id)
  }, [isOpen, tab, activeSessionId, fetchSessions, fetchSessionMessages])

  useEffect(() => {
    if (isOpen && (tab === 'computer' || tab === 'browser')) void fetchWorkspace()
  }, [isOpen, tab, fetchWorkspace])

  useEffect(() => {
    if (isOpen && tab === 'wallet') void fetchWallet()
  }, [isOpen, tab, fetchWallet])

  // Auto-refresh workspace/browser snapshot every 10 s while those tabs are active
  // (browser_status events also stream in live via SSE regardless of active tab)
  useEffect(() => {
    if (!isOpen || (tab !== 'computer' && tab !== 'browser')) return
    const id = setInterval(() => { void fetchWorkspace() }, 10_000)
    return () => clearInterval(id)
  }, [isOpen, tab, fetchWorkspace])

  useEffect(() => {
    if (!isOpen || tab !== 'wallet') return
    const id = setInterval(() => { void fetchWallet() }, 15_000)
    return () => clearInterval(id)
  }, [isOpen, tab, fetchWallet])

  useEffect(() => {
    if (!isOpen || !selectedId) return

    function patchMessage(msgId: string, patch: Partial<SessionEntry>) {
      const update = (entry: SessionEntry): SessionEntry => (
        entry.kind === 'message' && entry.id === msgId ? { ...entry, ...patch } : entry
      )
      const placeholder: SessionEntry = {
        kind: 'message',
        id: msgId,
        createdAt: typeof patch.updatedAt === 'string' ? patch.updatedAt : new Date().toISOString(),
        content: '',
        status: 'processing',
        response: null,
        respondedAt: null,
        source: 'human',
        axlDirection: null,
        ...patch,
      }
      const apply = (items: SessionEntry[]): SessionEntry[] => (
        items.some((entry) => entry.kind === 'message' && entry.id === msgId)
          ? items.map(update)
          : [...items, placeholder]
      )
      setAllMessages(apply)
      setSessionMessages(apply)
    }

    function upsertMessage(entry: SessionEntry, sessionId?: string | null) {
      const insert = (items: SessionEntry[]): SessionEntry[] => (
        items.some((item) => item.kind === 'message' && item.id === entry.id)
          ? items.map((item) => item.kind === 'message' && item.id === entry.id ? { ...item, ...entry } : item)
          : [...items, entry]
      )
      setAllMessages(insert)
      if (!activeSessionId || sessionId === activeSessionId) setSessionMessages(insert)
      if (sessionId) {
        setSessions((items) => items.map((session) => (
          session._id === sessionId || session.agcSessionId === sessionId
            ? {
                ...session,
                lastMessageAt: entry.createdAt,
              }
            : session
        )))
      }
    }

    function onFleetEvent(event: Event) {
      const data = (event as CustomEvent<Record<string, unknown>>).detail
      if (!data || data.agentId !== selectedId) return
      if (data.type === 'agent_event') {
        const event = data.event as { type?: unknown; payload?: Record<string, unknown> } | undefined
        if (event?.type === 'browser_status') {
          setBrowser({ ...((event.payload ?? {}) as unknown as BrowserInfo), updatedAt: typeof data.ts === 'string' ? data.ts : new Date().toISOString() })
          return
        }
      }
      const msgId = typeof data.msgId === 'string' ? data.msgId : null
      if (!msgId) return
      const ts = typeof data.ts === 'string' ? data.ts : new Date().toISOString()
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : null

      if (data.type === 'human_message') {
        upsertMessage({
          kind: 'message',
          id: msgId,
          createdAt: ts,
          content: typeof data.content === 'string' ? data.content : '',
          status: 'pending',
          response: null,
          respondedAt: null,
          source: data.source === 'axl' ? 'axl' : 'human',
          axlDirection: data.axlDirection === 'outbound' ? 'outbound' : data.axlDirection === 'inbound' ? 'inbound' : null,
          fromAgentId: typeof data.fromAgentId === 'string' ? data.fromAgentId : null,
          toAgentId: typeof data.toAgentId === 'string' ? data.toAgentId : null,
          runtimeStatus: null,
        }, sessionId)
      } else if (data.type === 'message_status' && data.status === 'processing') {
        patchMessage(msgId, { status: 'processing', runtimeStatus: 'processing', updatedAt: ts })
      } else if (data.type === 'message_status' && typeof data.status === 'string') {
        patchMessage(msgId, { status: 'processing', runtimeStatus: data.status, updatedAt: ts })
      } else if (data.type === 'message_delta' && typeof data.delta === 'string') {
        const delta = data.delta
        const applyDelta = (items: SessionEntry[]): SessionEntry[] => (
          items.some((entry) => entry.kind === 'message' && entry.id === msgId)
            ? items.map((entry) => (
                entry.kind === 'message' && entry.id === msgId
                  ? { ...entry, status: 'processing', response: `${entry.response ?? ''}${delta}`, updatedAt: ts }
                  : entry
              ))
            : [...items, {
                kind: 'message',
                id: msgId,
                createdAt: ts,
                content: '',
                status: 'processing',
                response: delta,
                respondedAt: null,
                source: 'human',
                axlDirection: null,
                updatedAt: ts,
              }]
        )
        setAllMessages(applyDelta)
        setSessionMessages(applyDelta)
      } else if (data.type === 'tool_call') {
        const label = typeof data.label === 'string'
          ? data.label
          : typeof data.tool === 'string'
            ? `waiting on ${data.tool}`
            : 'waiting on tool'
        patchMessage(msgId, { status: 'processing', runtimeStatus: `tool:${label}`, updatedAt: ts })
      } else if (data.type === 'agent_response') {
        patchMessage(msgId, {
          status: 'responded',
          response: typeof data.response === 'string' ? data.response : '',
          runtimeStatus: null,
          respondedAt: ts,
          updatedAt: ts,
        })
      } else if (data.type === 'message_failed') {
        patchMessage(msgId, {
          status: 'failed',
          error: typeof data.error === 'string' ? data.error : 'agent runtime failed',
          runtimeStatus: null,
          failedAt: ts,
          updatedAt: ts,
        })
      }
    }

    window.addEventListener('commonos:fleet-event', onFleetEvent)
    return () => window.removeEventListener('commonos:fleet-event', onFleetEvent)
  }, [activeSessionId, isOpen, selectedId])

  // Close on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') closeModal()
    }
    if (isOpen) window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isOpen, closeModal])

  if (!isOpen || !agent) return null

  const shortRole = agent.role.replace(/-/g, ' ')
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.75)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
        pointerEvents: 'auto',
      }}
      onClick={(e) => { if (e.target === e.currentTarget) closeModal() }}
    >
      <div
        style={{
          width: 780,
          height: 560,
          background: '#080c14',
          border: '1px solid rgba(255,255,255,0.08)',
          borderRadius: 8,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 32px 80px rgba(0,0,0,0.8), 0 0 0 1px rgba(255,255,255,0.04)',
          animation: 'modalIn 0.15s ease-out',
        }}
      >
        {/* Title bar */}
        <div style={{
          background: 'linear-gradient(180deg, #141e30 0%, #0e1525 100%)',
          borderBottom: '1px solid rgba(255,255,255,0.06)',
          padding: '0 14px',
          height: 40,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexShrink: 0,
        }}>
          {/* macOS-style traffic lights */}
          <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
            <TrafficLight color="#ef4444" onClick={closeModal} />
            <TrafficLight color="#f59e0b" />
            <TrafficLight color="#22c55e" />
          </div>

          <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace', textTransform: 'capitalize' }}>
              {shortRole}
            </span>
            {agent.permissionTier === 'manager' && (
              <span style={{ fontSize: 10, color: '#f59e0b', fontFamily: 'monospace', background: 'rgba(245,158,11,0.1)', padding: '1px 5px', borderRadius: 3, border: '1px solid rgba(245,158,11,0.3)' }}>
                MGR
              </span>
            )}
            <StatusPill status={agent.status} />
          </div>

          {/* Pod info in title bar */}
          {agent.pod && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
                {agent.pod.provider} · {agent.pod.region}
              </span>
            </div>
          )}

          <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', marginLeft: 4 }} title={agent.agentId}>
            cos {shortId(agent.agentId, 12, 4)}
          </span>
        </div>

        <AgentIdentityStrip
          commonOsAgentId={agent.agentId}
          commons={agent.commons}
        />

        {tab === 'computer' && powerPreference && powerPreference.agentId === selectedId && (
          <div style={{ padding: '8px 14px', color: '#cbd5e1', fontSize: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={powerPreference.keepAlive}
                disabled={powerSaving}
                onChange={(event) => void changePowerPreference(event.target.checked)}
              />
              Always on
            </label>
            <span style={{ color: '#94a3b8' }}>
              Requires a paid plan. On-demand agents sleep after 15 minutes without work.
            </span>
            {powerError && <p role="alert">{powerError}</p>}
          </div>
        )}

        {/* Tab bar */}
        <div style={{
          background: '#0a0e1a',
          borderBottom: '1px solid rgba(255,255,255,0.04)',
          display: 'flex',
          padding: '0 14px',
          gap: 0,
          flexShrink: 0,
        }}>
          <TabButton active={tab === 'sessions'} onClick={() => setTab('sessions')}>
            💬 Sessions
          </TabButton>
          <TabButton active={tab === 'computer'} onClick={() => setTab('computer')}>
            🖥️ Computer
          </TabButton>
          <TabButton active={tab === 'browser'} onClick={() => setTab('browser')}>
            🌐 Browser
            <span style={{
              marginLeft: 6,
              width: 6,
              height: 6,
              borderRadius: 999,
              display: 'inline-block',
              background: browserStatusColor(browser?.status),
              boxShadow: browser?.status === 'on' ? `0 0 6px ${browserStatusColor(browser?.status)}` : undefined,
            }} />
          </TabButton>
          <TabButton active={tab === 'wallet'} onClick={() => setTab('wallet')}>
            ◇ Wallet
          </TabButton>
        </div>

        {/* Content */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {tab === 'sessions' ? (
            <SessionsView
              sessions={sessions}
              allMessages={allMessages}
              loading={sessLoading}
              activeSessionId={activeSessionId}
              sessionMessages={sessionMessages}
              messagesLoading={msgsLoading}
              error={sessionError}
              onSelectSession={(id) => {
                setActiveSessionId(id)
                if (selectedId) setActiveSession(selectedId, id)
                void fetchSessionMessages(id)
              }}
              onBack={() => { setActiveSessionId(null); setSessionMessages([]) }}
              onNewSession={() => void createSession()}
              creating={creating}
            />
          ) : tab === 'computer' ? (
            <ComputerView
              agentRole={shortRole}
              pod={agent.pod}
              snapshot={snapshot}
              loading={snapLoading}
              error={workspaceError}
              apiUrl={apiUrl}
              fleetId={fleetId}
              agentId={selectedId ?? undefined}
              resolveToken={resolveToken}
            />
          ) : tab === 'browser' ? (
            <BrowserView
              browser={browser}
              loading={snapLoading}
              error={workspaceError}
            />
          ) : (
            <WalletView
              wallet={walletInfo}
              loading={walletLoading}
              error={walletError}
              onRefresh={() => void fetchWallet()}
            />
          )}
        </div>
      </div>

      <style>{`
        @keyframes modalIn {
          from { opacity: 0; transform: scale(0.97) translateY(8px); }
          to   { opacity: 1; transform: scale(1) translateY(0); }
        }
      `}</style>
    </div>
  )
}

function AgentIdentityStrip({
  commonOsAgentId,
  commons,
}: {
  commonOsAgentId: string
  commons?: AgentCommonsIdentity
}) {
  const wallet = commons?.walletAddress ?? null
  const validWallet = isWalletAddress(wallet)

  return (
    <div style={{
      background: '#080d18',
      borderBottom: '1px solid rgba(255,255,255,0.04)',
      padding: '6px 14px',
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      flexShrink: 0,
      overflow: 'hidden',
    }}>
      <IdentityField label="commonos" value={commonOsAgentId} />
      <IdentityField label="agent commons" value={commons?.agentId ?? null} />
      <IdentityField
        label="wallet"
        value={wallet}
        color={validWallet ? '#86efac' : '#fca5a5'}
        badge={validWallet ? 'base sepolia' : 'not resolved'}
      />
      {commons?.registryAgentId && (
        <IdentityField label="registry" value={commons.registryAgentId} />
      )}
    </div>
  )
}

function IdentityField({
  label,
  value,
  color = '#64748b',
  badge,
}: {
  label: string
  value: string | null | undefined
  color?: string
  badge?: string
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
      <span style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace', textTransform: 'uppercase', flexShrink: 0 }}>
        {label}
      </span>
      <span
        title={value ?? 'missing'}
        style={{
          fontSize: 10,
          color,
          fontFamily: 'monospace',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          maxWidth: label === 'agent commons' ? 210 : 150,
        }}
      >
        {shortId(value, label === 'agent commons' ? 14 : 10, 6)}
      </span>
      {badge && (
        <span style={{
          fontSize: 10,
          color,
          fontFamily: 'monospace',
          border: `1px solid ${color}33`,
          background: `${color}10`,
          borderRadius: 3,
          padding: '1px 4px',
          flexShrink: 0,
        }}>
          {badge}
        </span>
      )}
    </div>
  )
}

function TrafficLight({ color, onClick }: { color: string; onClick?: () => void }) {
  return (
    <div
      onClick={onClick}
      style={{
        width: 11,
        height: 11,
        borderRadius: '50%',
        background: color,
        opacity: 0.7,
        cursor: onClick ? 'pointer' : 'default',
        flexShrink: 0,
      }}
    />
  )
}

function StatusPill({ status }: { status: string }) {
  const colors: Record<string, string> = {
    working: '#f59e0b', idle: '#10b981', online: '#10b981',
    error: '#ef4444', offline: '#4b5563', provisioning: '#6366f1',
  }
  const color = colors[status] ?? '#4b5563'
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 4,
      background: `${color}18`,
      border: `1px solid ${color}44`,
      borderRadius: 3,
      padding: '1px 6px',
    }}>
      <span style={{ width: 5, height: 5, borderRadius: '50%', background: color, display: 'inline-block', boxShadow: `0 0 4px ${color}` }} />
      <span style={{ fontSize: 10, color, fontFamily: 'monospace' }}>{status}</span>
    </div>
  )
}

function TabButton({ active, onClick, children }: {
  active: boolean; onClick: () => void; children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      style={{
        background: 'none',
        border: 'none',
        borderBottom: active ? '2px solid #3b82f6' : '2px solid transparent',
        color: active ? '#93c5fd' : '#64748b',
        cursor: 'pointer',
        fontSize: 10,
        fontFamily: 'monospace',
        padding: '8px 14px',
        transition: 'color 0.15s',
        display: 'flex',
        alignItems: 'center',
        gap: 5,
      }}
    >
      {children}
    </button>
  )
}
