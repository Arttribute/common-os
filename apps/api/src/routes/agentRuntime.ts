import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createHash, randomBytes } from "crypto";
import type { ClientSession } from "mongoose";
import {
  agents,
  tasks,
  humanMessages,
  agentSessions,
  worldStates,
  events,
} from "../db/mongo.js";
import {
  dequeueTask,
  dequeueHumanMessage,
  enqueueHumanMessage,
  broadcastToFleet,
} from "../db/memory.js";
import { acceptsQueuedPeerMessages, recordAgentWork } from "../services/agent-power.js";
import {
  agentCommonsServiceToken,
  registerWithAgentCommons,
} from "../services/provisioner.js";
import { persistNormalizedCommonsIdentity } from "../services/agentCommonsIdentity.js";
import { sendAgentTransaction } from "../services/agentWallet.js";
import type { AgentDoc, Env, HumanMessageDoc } from "../types.js";

const AGC_BASE_URL = (
  process.env.AGC_API_URL ?? "https://api.agentcommons.io"
).replace(/\/$/, "");
const AGC_INITIATOR =
  process.env.AGC_INITIATOR ?? process.env.AGENTCOMMONS_INITIATOR ?? null;

async function proxyAgentCommonsTools(
  agent: AgentDoc,
  suffix: "" | "/invoke",
  request?: { method: "POST"; body: unknown }
) {
  const commons = await persistNormalizedCommonsIdentity(agent);
  if (!commons.agentId) {
    return {
      status: 409,
      body: { error: "agent is not linked to Agent Commons" },
    };
  }
  const token = await agentCommonsServiceToken();
  if (!token) {
    return {
      status: 503,
      body: { error: "Agent Commons service authorization is unavailable" },
    };
  }
  const targetBaseUrl =
    agent.commons.apiUrl?.replace(/\/$/, "") || AGC_BASE_URL;
  const response = await fetch(
    `${targetBaseUrl}/v1/runtime/agents/${encodeURIComponent(
      commons.agentId
    )}/tools${suffix}`,
    {
      method: request?.method ?? "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "x-agent-commons-agent-id": commons.agentId,
      },
      ...(request ? { body: JSON.stringify(request.body) } : {}),
      signal: AbortSignal.timeout(suffix ? 120_000 : 30_000),
    }
  );
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Preserve a non-JSON upstream error without losing its status.
  }
  return { status: response.status, body };
}
// A replacement daemon must reclaim work promptly after kubelet restarts a
// wedged runtime. The active daemon processes one message at a time, so this
// only affects processing claims left behind by a dead container.
const MESSAGE_RECLAIM_MS = Number(process.env.MESSAGE_RECLAIM_MS ?? 60_000);
const AGC_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function agentCommonsSessionIdFromDoc(
  session: { _id?: unknown; agcSessionId?: unknown } | null | undefined
): string | null {
  if (!session) return null;
  if (typeof session.agcSessionId === "string" && session.agcSessionId.trim()) {
    return session.agcSessionId;
  }
  if (typeof session._id === "string" && AGC_SESSION_ID_RE.test(session._id)) {
    return session._id;
  }
  return null;
}

async function createAgcSession(
  commonsAgentId: string,
  title: string
): Promise<string | null> {
  const apiKey = process.env.AGENTCOMMONS_API_KEY;
  if (!apiKey || !commonsAgentId) return null;

  const res = await fetch(`${AGC_BASE_URL}/v1/sessions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "x-api-key": apiKey,
      ...(AGC_INITIATOR ? { "x-initiator": AGC_INITIATOR } : {}),
    },
    body: JSON.stringify({
      agentId: commonsAgentId,
      title,
      source: "commonos-axl",
      ...(AGC_INITIATOR ? { initiator: AGC_INITIATOR } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;

  const raw = (await res.json()) as Record<string, unknown>;
  const data = (raw.data ?? raw) as Record<string, unknown>;
  const sessionId = data.sessionId ?? data.id ?? null;
  return typeof sessionId === "string" ? sessionId : null;
}

async function ensureAxlSession(
  agent: AgentDoc,
  participant: { agentId?: string | null; peerId?: string | null }
): Promise<string> {
  const participantAgentId = participant.agentId ?? null;
  const participantPeerId = participant.peerId ?? null;
  const col = await agentSessions();
  const query = participantAgentId
    ? { agentId: agent._id, source: "axl", participantAgentId }
    : { agentId: agent._id, source: "axl", participantPeerId };

  const existing = await col.findOne(query).lean();
  if (existing) return (existing.agcSessionId ?? existing._id) as string;

  const label =
    participantAgentId ??
    (participantPeerId ? participantPeerId.slice(0, 16) : "unknown peer");
  const title = `AXL chat with ${label}`;
  const commons = await persistNormalizedCommonsIdentity(agent);
  const agcSessionId = await createAgcSession(commons.agentId ?? "", title).catch(() => null);
  const sessionId =
    agcSessionId ??
    `axlsess_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
  const now = new Date();

  await col.create({
    _id: sessionId,
    agentId: agent._id,
    fleetId: agent.fleetId,
    tenantId: agent.tenantId,
    agcSessionId,
    title,
    source: "axl",
    participantAgentId,
    participantPeerId,
    isDefault: false,
    messageCount: 0,
    lastMessageAt: now,
    createdAt: now,
  } as never);

  return sessionId;
}

async function resolveAgcSessionId(
  agentId: string,
  sessionId: string | null | undefined
): Promise<string | null> {
  if (!sessionId) return null;

  try {
    const sess = await (await agentSessions())
      .findOne(
        { agentId, $or: [{ _id: sessionId }, { agcSessionId: sessionId }] },
        { _id: 1, agcSessionId: 1 }
      )
      .lean();
    return agentCommonsSessionIdFromDoc(sess);
  } catch {
    return null;
  }
}

async function buildMessageHistory(
  agentId: string,
  sessionId: string | null | undefined,
  currentMsgId: string,
  currentContent: string
): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  if (!sessionId) return [{ role: "user", content: currentContent }];

  try {
    const sess = await (await agentSessions())
      .findOne(
        { agentId, $or: [{ _id: sessionId }, { agcSessionId: sessionId }] },
        { _id: 1, agcSessionId: 1 }
      )
      .lean();
    const sessionIds = Array.from(
      new Set(
        [
          sessionId,
          sess?._id as string | undefined,
          sess?.agcSessionId ?? undefined,
        ].filter((id): id is string => Boolean(id))
      )
    );

    const recent = await (
      await humanMessages()
    )
      .find({
        agentId,
        sessionId: { $in: sessionIds },
        _id: { $ne: currentMsgId },
        status: "responded",
        response: { $ne: null },
      })
      .sort({ createdAt: -1 })
      .limit(12)
      .lean();

    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const msg of recent.reverse()) {
      history.push({ role: "user", content: msg.content });
      if (msg.response)
        history.push({ role: "assistant", content: msg.response });
    }
    history.push({ role: "user", content: currentContent });
    return history;
  } catch {
    return [{ role: "user", content: currentContent }];
  }
}

const router = new Hono<Env>();

// GET /agents/resolve/:name
// Resolves an agent by agentId or AXL peerId to their network address.
// No fleet scoping — any authenticated agent can discover cross-fleet peers.
// Supports: agentId (e.g. agt_abc123) and AXL peerId (Qm... / 12D3...).
// ENS resolution is a separate future feature and is not required for AXL.
router.get("/resolve/:name", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }

  const name = c.req.param("name");
  const col = await agents();

  try {
    // peerId format: legacy base58 multihash (Qm...) or newer base36 (12D3...)
    const looksLikePeerId =
      /^(?:[a-f0-9]{64}|Qm[1-9A-HJ-NP-Za-km-z]{40,}|12D3[a-zA-Z0-9]{40,})$/i.test(name);
    const fields = { axl: 1, config: 1, fleetId: 1, tenantId: 1, commons: 1, wallet: 1, kind: 1, pod: 1, power: 1 };

    let agent: Awaited<ReturnType<typeof col.findOne>> = null;

    if (looksLikePeerId) {
      agent = await col
        .findOne(
          { "axl.peerId": name },
          fields
        )
        .lean();
    } else {
      // agentId lookup (e.g. agt_abc123)
      agent = await col
        .findOne(
          { _id: name },
          fields
        )
        .lean();
    }

    if (!agent) return c.json({ error: "agent not found" }, 404);

    return c.json({
      agentId: agent._id,
      multiaddr: agent.axl?.multiaddr ?? null,
      peerId: agent.axl?.peerId ?? null,
      role: agent.config?.role ?? null,
      fleetId: agent.fleetId,
      walletAddress:
        agent.wallet?.address ?? agent.commons?.walletAddress ?? null,
      chainIds: agent.wallet?.chainIds ?? [84532],
      queuedPeerDelivery: agent.tenantId === c.get("tenantId") && acceptsQueuedPeerMessages(agent),
      source: "db",
    });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/wallet/send-transaction
router.post("/:agentId/wallet/send-transaction", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) return c.json({ error: "forbidden" }, 403);

  try {
    const agent = await (await agents()).findOne({ _id: agentId }).lean();
    if (!agent) return c.json({ error: "agent not found" }, 404);
    const tx = await sendAgentTransaction(
      agent,
      await c.req.json().catch(() => ({})),
      "agent"
    );
    return c.json(tx, tx.status === "failed" ? 422 : 200);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "transaction failed" },
      400
    );
  }
});

// GET /agents/:agentId/tasks/next
router.get("/:agentId/tasks/next", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const taskId = dequeueTask(agentId);
  const available = { agentId, status: "queued", ...(taskId ? { _id: taskId } : {}) };
  try {
    const col = await tasks();
    if (!await col.exists(available) || !await recordAgentWork(agentId)) {
      return c.body(null, 204);
    }
    const task = await col
      .findOneAndUpdate(
        available,
        { $set: { status: "running", startedAt: new Date() } },
        { sort: { createdAt: 1 }, returnDocument: "after" }
      )
      .lean();
    if (!task) return c.body(null, 204);
    return c.json({ id: task._id, description: task.description });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/tasks/:taskId/complete
router.post("/:agentId/tasks/:taskId/complete", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body = (await c.req
    .json<{ output?: string; error?: string }>()
    .catch(() => ({}))) as {
    output?: string;
    error?: string;
  };
  const taskId = c.req.param("taskId");
  const now = new Date();
  const status = body.error ? "failed" : "completed";

  try {
    const task = await (await tasks()).findOne({ _id: taskId, agentId }).lean();
    if (!task) return c.json({ error: "task not found" }, 404);

    await (
      await tasks()
    ).updateOne(
      { _id: taskId },
      {
        $set: {
          status,
          output: body.output ?? null,
          error: body.error ?? null,
          completedAt: now,
        },
      }
    );

    broadcastToFleet(task.fleetId, {
      type: "task_complete",
      agentId,
      taskId,
      status,
      output: body.output,
      ts: now.toISOString(),
    });

    return c.json({ ok: true });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// GET /agents/:agentId/messages/next — daemon polls for next pending human message
router.get("/:agentId/messages/next", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  async function dispatchMessage(msg: HumanMessageDoc) {
    const agcSessionId = await resolveAgcSessionId(agentId, msg.sessionId);
    if (!agcSessionId) {
      console.warn(
        `[runtime] message ${msg._id} has no Agent Commons sessionId; daemon will use runtime-local session handling`
      );
    }
    // Peer messages carry sender context and must never be interpreted as a
    // first-party terminal or browser instruction by an older daemon.
    const content = msg.peerReplyMessageId
      ? `Message from fleet peer ${msg.fromAgentId}:\n\n${msg.content}`
      : msg.content;
    const messages = await buildMessageHistory(
      agentId,
      msg.sessionId,
      msg._id,
      content
    );
    console.log(
      `[runtime] dispatch message ${msg._id} agcSession=${
        agcSessionId ?? "none"
      } history=${messages.length}`
    );
    broadcastToFleet(msg.fleetId, {
      type: "message_status",
      agentId,
      msgId: msg._id,
      sessionId: msg.sessionId ?? null,
      status: "processing",
      ts: new Date().toISOString(),
    });
    return c.json({
      id: msg._id,
      content,
      messages,
      sessionId: msg.sessionId ?? null,
      agcSessionId,
      source: msg.source ?? "human",
      fromAgentId: msg.fromAgentId ?? null,
      axlPeerId: msg.axlPeerId ?? null,
      axlMessageId: msg.axlMessageId ?? null,
      axlTargetAgentId: msg.axlTargetAgentId ?? null,
      axlTargetPeerId: msg.axlTargetPeerId ?? null,
    });
  }

  try {
    const msgId = dequeueHumanMessage(agentId);
    const now = new Date();
    const staleBefore = new Date(now.getTime() - MESSAGE_RECLAIM_MS);
    const available = {
      agentId,
      axlDirection: { $ne: "outbound" },
      $or: [
        { status: "pending" },
        { status: "processing", processingStartedAt: { $lte: staleBefore } },
        { status: "processing", processingStartedAt: null, createdAt: { $lte: staleBefore } },
      ],
    };
    const col = await humanMessages();
    if (!await col.exists(available) || !await recordAgentWork(agentId)) {
      return c.body(null, 204);
    }

    if (msgId) {
      const msg = await col
        .findOneAndUpdate(
          { _id: msgId, agentId, status: "pending" },
          {
            $set: {
              status: "processing",
              processingStartedAt: now,
              updatedAt: now,
              error: null,
            },
          },
          { returnDocument: "after" }
        )
        .lean();
      if (msg) return await dispatchMessage(msg as HumanMessageDoc);
    }

    const claimed = await col
      .findOneAndUpdate(
        available,
        {
          $set: {
            status: "processing",
            processingStartedAt: now,
            updatedAt: now,
            error: null,
          },
        },
        { sort: { createdAt: 1 }, returnDocument: "after" }
      )
      .lean();
    if (!claimed) return c.body(null, 204);
    return await dispatchMessage(claimed as HumanMessageDoc);
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// The API acknowledges a fleet peer request only once it and its reply
// destination are durable. The recipient can be asleep during this write.
router.post("/:agentId/messages/peer", bodyLimit({ maxSize: 32_768 }), async (c) => {
  const fromAgentId = c.req.param("agentId");
  if (c.get("authType") !== "agent" || c.get("agentId") !== fromAgentId) {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const body = await c.req.json().catch(() => null);
  if (
    typeof body?.toAgentId !== "string" || !/^[\w-]{1,128}$/.test(body.toAgentId) ||
    body.toAgentId === fromAgentId ||
    typeof body.requestId !== "string" || !/^[\w-]{8,96}$/.test(body.requestId) ||
    typeof body.content !== "string" || !body.content.trim() || body.content.length > 16_000
  ) return c.json({ error: "Invalid peer message" }, 400);
  const { toAgentId, requestId, content } = body as { toAgentId: string; requestId: string; content: string };
  const tenantId = c.get("tenantId");
  const key = createHash("sha256").update(JSON.stringify([tenantId, fromAgentId, requestId])).digest("hex");
  const inboundId = `hmsg_peer_in_${key}`;
  const outboundId = `hmsg_peer_out_${key}`;
  const matchesRequest = (message: { toAgentId?: string | null; content: string }) =>
    message.toAgentId === toAgentId && message.content === content;
  try {
    const col = await humanMessages();
    const existing = await col.findById(inboundId, { toAgentId: 1, content: 1 }).lean();
    if (existing) {
      if (!matchesRequest(existing)) return c.json({ error: "Peer request ID already used" }, 409);
      return c.json({ id: inboundId, delivery: "queued" }, 202);
    }
    const agentCol = await agents();
    const sender = await agentCol.findOne({ _id: fromAgentId, tenantId, status: { $ne: "terminated" } }).lean();
    if (!sender) return c.json({ error: "agent not found" }, 404);
    const target = await agentCol.findOne({
      _id: toAgentId, tenantId, fleetId: sender.fleetId, status: { $ne: "terminated" },
    }).lean();
    if (!target || !acceptsQueuedPeerMessages(target)) {
      return c.json({ code: "direct_peer_required" }, 409);
    }
    const [inboundSessionId, outboundSessionId] = await Promise.all([
      ensureAxlSession(target, { agentId: fromAgentId }),
      ensureAxlSession(sender, { agentId: toAgentId }),
    ]);
    const now = new Date();
    const shared = {
      tenantId, fleetId: sender.fleetId, fromAgentId, toAgentId, content,
      source: "axl", axlMessageId: requestId, createdAt: now, updatedAt: now,
    };
    const inbound = {
      ...shared, _id: inboundId, agentId: toAgentId, sessionId: inboundSessionId,
      status: "pending", axlDirection: "inbound", peerReplyMessageId: outboundId,
    };
    const result = await col.db.transaction(async (session) => {
      const existing = await col.findById(inboundId, { toAgentId: 1, content: 1 }).session(session).lean();
      if (existing) return matchesRequest(existing) ? "duplicate" : "conflict";
      await col.insertMany([inbound, {
        ...shared, _id: outboundId, agentId: fromAgentId, sessionId: outboundSessionId,
        status: "processing", axlDirection: "outbound", processingStartedAt: now,
      }], { session });
      return "created";
    }, { writeConcern: { w: "majority" } });
    if (result === "conflict") return c.json({ error: "Peer request ID already used" }, 409);
    if (result === "created") {
      enqueueHumanMessage(toAgentId, inboundId);
      for (const [agentId, msgId, sessionId, axlDirection] of [
        [toAgentId, inboundId, inboundSessionId, "inbound"],
        [fromAgentId, outboundId, outboundSessionId, "outbound"],
      ]) {
        broadcastToFleet(sender.fleetId, {
          type: "human_message", agentId, msgId, sessionId, source: "axl",
          axlDirection, fromAgentId, toAgentId, content, ts: now.toISOString(),
        });
      }
    }
    return c.json({ id: inboundId, delivery: "queued" }, 202);
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      const existing = await humanMessages()
        .then((col) => col.findById(inboundId, { toAgentId: 1, content: 1 }).lean())
        .catch(() => null);
      if (existing) {
        if (!matchesRequest(existing)) return c.json({ error: "Peer request ID already used" }, 409);
        return c.json({ id: inboundId, delivery: "queued" }, 202);
      }
    }
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/messages/axl — daemon records an inbound AXL request.
// This mirrors the UI human-message flow: persist pending message, enqueue it,
// and broadcast so the UI can show that another agent contacted this one.
router.post("/:agentId/messages/axl", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body: {
    content: string;
    fromAgentId?: string | null;
    axlPeerId?: string | null;
    axlMessageId?: string | null;
  } = await c.req
    .json<{
      content: string;
      fromAgentId?: string | null;
      axlPeerId?: string | null;
      axlMessageId?: string | null;
    }>()
    .catch(() => ({ content: "" }));
  if (!body.content) return c.json({ error: "content is required" }, 400);

  try {
    const agent = await (await agents()).findOne({ _id: agentId }).lean();
    if (!agent) return c.json({ error: "agent not found" }, 404);
    const sessionId = await ensureAxlSession(agent, {
      agentId: body.fromAgentId ?? null,
      peerId: body.axlPeerId ?? null,
    });

    const msgId = `hmsg_${Date.now().toString(36)}${randomBytes(4).toString(
      "hex"
    )}`;
    const now = new Date();
    const doc: HumanMessageDoc = {
      _id: msgId,
      agentId,
      fleetId: agent.fleetId,
      tenantId: agent.tenantId,
      sessionId,
      content: body.content,
      status: "pending",
      response: null,
      error: null,
      respondedAt: null,
      failedAt: null,
      processingStartedAt: null,
      updatedAt: now,
      source: "axl",
      axlDirection: "inbound",
      fromAgentId: body.fromAgentId ?? null,
      toAgentId: agentId,
      axlPeerId: body.axlPeerId ?? null,
      axlMessageId: body.axlMessageId ?? null,
      createdAt: now,
    };

    await (await humanMessages()).create(doc as never);
    await (await agentSessions())
      .updateOne(
        { agentId, $or: [{ _id: sessionId }, { agcSessionId: sessionId }] },
        { $set: { lastMessageAt: now } }
      )
      .catch(() => {});
    enqueueHumanMessage(agentId, msgId);
    broadcastToFleet(agent.fleetId, {
      type: "human_message",
      agentId,
      msgId,
      sessionId,
      source: "axl",
      fromAgentId: body.fromAgentId ?? null,
      content: body.content,
      ts: now.toISOString(),
    });

    return c.json(doc, 201);
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/messages/axl/outbound — daemon records an outbound AXL request.
router.post("/:agentId/messages/axl/outbound", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body = (await c.req
    .json<{
      content: string;
      toAgentId?: string | null;
      axlPeerId?: string | null;
      axlMessageId?: string | null;
    }>()
    .catch(() => ({ content: "" }))) as {
    content: string;
    toAgentId?: string | null;
    axlPeerId?: string | null;
    axlMessageId?: string | null;
  };
  if (!body.content) return c.json({ error: "content is required" }, 400);

  try {
    const agent = await (await agents()).findOne({ _id: agentId }).lean();
    if (!agent) return c.json({ error: "agent not found" }, 404);
    const sessionId = await ensureAxlSession(agent, {
      agentId: body.toAgentId ?? null,
      peerId: body.axlPeerId ?? null,
    });

    const msgId = `hmsg_${Date.now().toString(36)}${randomBytes(4).toString(
      "hex"
    )}`;
    const now = new Date();
    const doc: HumanMessageDoc = {
      _id: msgId,
      agentId,
      fleetId: agent.fleetId,
      tenantId: agent.tenantId,
      sessionId,
      content: body.content,
      status: "processing",
      response: null,
      error: null,
      respondedAt: null,
      failedAt: null,
      processingStartedAt: now,
      updatedAt: now,
      source: "axl",
      axlDirection: "outbound",
      fromAgentId: agentId,
      toAgentId: body.toAgentId ?? null,
      axlPeerId: body.axlPeerId ?? null,
      axlMessageId: body.axlMessageId ?? null,
      createdAt: now,
    };

    await (await humanMessages()).create(doc as never);
    await (await agentSessions())
      .updateOne(
        { agentId, $or: [{ _id: sessionId }, { agcSessionId: sessionId }] },
        { $inc: { messageCount: 1 }, $set: { lastMessageAt: now } }
      )
      .catch(() => {});

    broadcastToFleet(agent.fleetId, {
      type: "human_message",
      agentId,
      msgId,
      sessionId,
      source: "axl",
      toAgentId: body.toAgentId ?? null,
      content: body.content,
      ts: now.toISOString(),
    });

    return c.json(doc, 201);
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/messages/axl/response — daemon records an inbound AXL response.
router.post("/:agentId/messages/axl/response", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body = (await c.req
    .json<{
      content: string;
      fromAgentId?: string | null;
      axlPeerId?: string | null;
      axlMessageId?: string | null;
      inReplyTo?: string | null;
    }>()
    .catch(() => ({ content: "" }))) as {
    content: string;
    fromAgentId?: string | null;
    axlPeerId?: string | null;
    axlMessageId?: string | null;
    inReplyTo?: string | null;
  };
  if (!body.content) return c.json({ error: "content is required" }, 400);

  try {
    const agent = await (await agents()).findOne({ _id: agentId }).lean();
    if (!agent) return c.json({ error: "agent not found" }, 404);
    const now = new Date();
    const inReplyTo = body.inReplyTo ?? null;

    const existing = inReplyTo
      ? await (
          await humanMessages()
        )
          .findOneAndUpdate(
            {
              agentId,
              axlMessageId: inReplyTo,
              source: "axl",
              axlDirection: "outbound",
            },
            {
              $set: {
                status: "responded",
                response: body.content,
                error: null,
                respondedAt: now,
                updatedAt: now,
              },
            },
            { returnDocument: "after" }
          )
          .lean()
      : null;

    if (existing) {
      await (
        await agentSessions()
      )
        .updateOne(
          {
            agentId,
            $or: [
              { _id: existing.sessionId },
              { agcSessionId: existing.sessionId },
            ],
          },
          { $set: { lastMessageAt: now } }
        )
        .catch(() => {});
      broadcastToFleet(existing.fleetId, {
        type: "axl_response",
        agentId,
        msgId: existing._id,
        fromAgentId: body.fromAgentId ?? null,
        axlPeerId: body.axlPeerId ?? null,
        response: body.content,
        ts: now.toISOString(),
      });
      return c.json({ ok: true, matched: true });
    }

    const sessionId = await ensureAxlSession(agent, {
      agentId: body.fromAgentId ?? null,
      peerId: body.axlPeerId ?? null,
    });
    const msgId = `hmsg_${Date.now().toString(36)}${randomBytes(4).toString(
      "hex"
    )}`;
    const doc: HumanMessageDoc = {
      _id: msgId,
      agentId,
      fleetId: agent.fleetId,
      tenantId: agent.tenantId,
      sessionId,
      content: inReplyTo ? `AXL response to ${inReplyTo}` : "AXL response",
      status: "responded",
      response: body.content,
      error: null,
      respondedAt: now,
      failedAt: null,
      processingStartedAt: null,
      updatedAt: now,
      source: "axl",
      axlDirection: "inbound",
      fromAgentId: body.fromAgentId ?? null,
      toAgentId: agentId,
      axlPeerId: body.axlPeerId ?? null,
      axlMessageId: body.axlMessageId ?? null,
      createdAt: now,
    };

    await (await humanMessages()).create(doc as never);
    await (await agentSessions())
      .updateOne(
        { agentId, $or: [{ _id: sessionId }, { agcSessionId: sessionId }] },
        { $inc: { messageCount: 1 }, $set: { lastMessageAt: now } }
      )
      .catch(() => {});
    broadcastToFleet(agent.fleetId, {
      type: "axl_response",
      agentId,
      msgId,
      fromAgentId: body.fromAgentId ?? null,
      axlPeerId: body.axlPeerId ?? null,
      response: body.content,
      ts: now.toISOString(),
    });
    return c.json({ ok: true, matched: false, messageId: msgId }, 201);
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

async function settleRuntimeMessage(
  lookup: { _id: string; agentId: string },
  outcome: Partial<HumanMessageDoc> & { status: "responded" | "failed"; updatedAt: Date },
  peerReplyMessageId?: string | null,
) {
  const col = await humanMessages();
  async function persist(session?: ClientSession) {
    const msg = await col.findOneAndUpdate(
      outcome.status === "responded" || peerReplyMessageId
        ? { ...lookup, status: { $ne: "responded" } }
        : lookup,
      { $set: outcome },
      { returnDocument: "after", session },
    ).lean();
    if (!msg || !peerReplyMessageId) return { msg };
    const { status, response, error, respondedAt, failedAt, updatedAt } = outcome;
    const reply = await col.findOneAndUpdate(
      {
        _id: peerReplyMessageId, tenantId: msg.tenantId, agentId: msg.fromAgentId,
        toAgentId: msg.agentId, axlDirection: "outbound",
      },
      { $set: { status, response, error, respondedAt, failedAt, updatedAt } },
      { returnDocument: "after", session },
    ).lean();
    if (!reply) throw new Error("The peer reply record is missing");
    return { msg, reply };
  }
  const { msg, reply } = peerReplyMessageId
    ? await col.db.transaction(persist, { writeConcern: { w: "majority" } })
    : await persist();
  if (reply) {
    broadcastToFleet(reply.fleetId, {
      type: outcome.status === "responded" ? "agent_response" : "message_failed",
      agentId: reply.agentId, msgId: reply._id, sessionId: reply.sessionId,
      fromAgentId: lookup.agentId, response: outcome.response, error: outcome.error,
      ts: outcome.updatedAt.toISOString(),
    });
  }
  return msg;
}

// POST /agents/:agentId/messages/:msgId/respond — daemon posts agent's response
router.post("/:agentId/messages/:msgId/respond", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body: {
    response: string;
    agcSessionId?: string | null;
    usage?: HumanMessageDoc["usage"];
  } = await c.req
    .json<{
      response: string;
      agcSessionId?: string | null;
      usage?: HumanMessageDoc["usage"];
    }>()
    .catch(() => ({ response: "" }));
  const msgId = c.req.param("msgId");
  const now = new Date();

  try {
    const existing = await (await humanMessages())
      .findOne({ _id: msgId, agentId }, { sessionId: 1, status: 1, peerReplyMessageId: 1 })
      .lean();
    if (!existing) return c.json({ error: "message not found" }, 404);
    if (existing.status === "responded") {
      return c.json({ ok: true, duplicate: true });
    }
    const msg = await settleRuntimeMessage({ _id: msgId, agentId }, {
      status: "responded",
      response: body.response,
      usage: body.usage ?? null,
      error: null,
      respondedAt: now,
      updatedAt: now,
      ...(!existing.sessionId && body.agcSessionId ? { sessionId: body.agcSessionId } : {}),
    }, existing.peerReplyMessageId);
    if (!msg) {
      const current = await (await humanMessages())
        .findOne({ _id: msgId, agentId }, { status: 1 })
        .lean();
      if (current?.status === "responded") {
        return c.json({ ok: true, duplicate: true });
      }
      return c.json({ error: "message response conflict" }, 409);
    }

    broadcastToFleet(msg.fleetId, {
      type: "agent_response",
      agentId,
      msgId,
      sessionId: msg.sessionId ?? body.agcSessionId ?? null,
      response: body.response,
      ts: now.toISOString(),
    });

    // After updating message, update session stats
    const statsSessionId = msg.sessionId ?? body.agcSessionId;
    if (statsSessionId) {
      await (
        await agentSessions()
      )
        .updateOne(
          {
            agentId,
            $or: [{ _id: statsSessionId }, { agcSessionId: statsSessionId }],
          },
          { $inc: { messageCount: 1 }, $set: { lastMessageAt: now } }
        )
        .catch(() => {});
    }

    return c.json({ ok: true });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/messages/:msgId/event — daemon streams message lifecycle events
router.post("/:agentId/messages/:msgId/event", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body = await c.req
    .json<{
      type?: "message_status" | "message_delta" | "tool_call" | "tool_result";
      status?: string;
      delta?: string;
      tool?: string;
      label?: string;
    }>()
    .catch(
      () =>
        ({} as {
          type?:
            | "message_status"
            | "message_delta"
            | "tool_call"
            | "tool_result";
          status?: string;
          delta?: string;
          tool?: string;
          label?: string;
        })
    );
  const eventType = body.type ?? "message_status";
  if (
    !["message_status", "message_delta", "tool_call", "tool_result"].includes(
      eventType
    )
  ) {
    return c.json({ error: "unsupported message event type" }, 400);
  }

  try {
    const msg = await (await humanMessages())
      .findOne(
        { _id: c.req.param("msgId"), agentId },
        { fleetId: 1, sessionId: 1 }
      )
      .lean();
    if (!msg) return c.json({ error: "message not found" }, 404);

    const now = new Date();
    const runtimeEvent = {
      _id: `evt_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`,
      agentId,
      fleetId: msg.fleetId,
      tenantId: c.get("tenantId"),
      type: `runtime.${eventType}`,
      payload: {
        msgId: c.req.param("msgId"),
        sessionId: msg.sessionId ?? null,
        ...(body.status ? { status: body.status } : {}),
        ...(body.delta ? { delta: body.delta } : {}),
        ...(body.tool ? { tool: body.tool } : {}),
        ...(body.label ? { label: body.label } : {}),
      },
      createdAt: now,
    };

    // Streaming is latency-sensitive. Broadcast before persistence so a slow
    // database write cannot hold visible model output in the daemon.
    broadcastToFleet(msg.fleetId, {
      type: eventType,
      agentId,
      msgId: c.req.param("msgId"),
      sessionId: msg.sessionId ?? null,
      ...(body.status ? { status: body.status } : {}),
      ...(body.delta ? { delta: body.delta } : {}),
      ...(body.tool ? { tool: body.tool } : {}),
      ...(body.label ? { label: body.label } : {}),
      ts: now.toISOString(),
    });

    if (eventType === "message_delta") {
      void events()
        .then((collection) => collection.create(runtimeEvent as never))
        .catch((err) => {
          console.warn(
            `[runtime] message delta persistence failed: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        });
    } else {
      await (await events()).create(runtimeEvent as never);
    }
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/messages/:msgId/fail — daemon marks a message failed
router.post("/:agentId/messages/:msgId/fail", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  const body = await c.req
    .json<{ error?: string }>()
    .catch(() => ({ error: undefined }));
  const msgId = c.req.param("msgId");
  const now = new Date();
  const error = (body.error ?? "agent runtime failed").slice(0, 1000);

  try {
    const existing = await (await humanMessages())
      .findOne({ _id: msgId, agentId }, { status: 1, peerReplyMessageId: 1 })
      .lean();
    if (!existing) return c.json({ error: "message not found" }, 404);
    const msg = await settleRuntimeMessage({ _id: msgId, agentId }, {
      status: "failed", error, failedAt: now, updatedAt: now,
    }, existing.peerReplyMessageId);
    if (!msg && existing.peerReplyMessageId) return c.json({ ok: true, duplicate: true });
    if (!msg) return c.json({ error: "message not found" }, 404);

    broadcastToFleet(msg.fleetId, {
      type: "message_failed",
      agentId,
      msgId,
      sessionId: msg.sessionId ?? null,
      error,
      ts: now.toISOString(),
    });

    return c.json({ ok: true });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// GET /agents/:agentId/commons-tools — refreshable server-side bridge to the
// Agent Commons tool catalog. Runtime pods authenticate only to CommonOS;
// platform OAuth/service credentials never enter the pod.
router.get("/:agentId/commons-tools", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }
  const agent = await (await agents()).findOne({ _id: agentId }).lean();
  if (!agent) return c.json({ error: "agent not found" }, 404);
  try {
    const result = await proxyAgentCommonsTools(agent, "");
    return c.json(result.body as any, result.status as any);
  } catch (error) {
    return c.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Agent Commons tool discovery failed",
      },
      502
    );
  }
});

// POST /agents/:agentId/commons-tools/invoke — execute one explicitly assigned
// Agent Commons tool through the same refreshable service boundary.
router.post("/:agentId/commons-tools/invoke", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }
  const agent = await (await agents()).findOne({ _id: agentId }).lean();
  if (!agent) return c.json({ error: "agent not found" }, 404);
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body.name !== "string" || !body.name.trim()) {
    return c.json({ error: "tool name is required" }, 400);
  }
  try {
    const result = await proxyAgentCommonsTools(agent, "/invoke", {
      method: "POST",
      body,
    });
    return c.json(result.body as any, result.status as any);
  } catch (error) {
    return c.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Agent Commons tool execution failed",
      },
      502
    );
  }
});

// POST /agents/:agentId/bootstrap
// Called by the daemon on first boot to ensure Agent Commons credentials are set.
// Idempotent — if already registered, returns the existing credentials immediately.
router.post("/:agentId/bootstrap", async (c) => {
  if (c.get("authType") !== "agent") {
    return c.json({ error: "agent authorization required" }, 403);
  }
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) {
    return c.json({ error: "forbidden" }, 403);
  }

  try {
    const col = await agents();
    const agent = await col.findOne({ _id: agentId }).lean();
    if (!agent) return c.json({ error: "agent not found" }, 404);

    // The platform key is used by daemons to run agents (never stored in DB)
    const platformKey = process.env.AGENTCOMMONS_API_KEY ?? null;

    // Agent already registered in Agent Commons — normalize and return identity
    if (agent.commons.agentId || agent.commons.registryAgentId) {
      const commons = await persistNormalizedCommonsIdentity(agent);

      if (!commons.agentId) {
        return c.json(
          { error: "agent is missing Agent Commons identity" },
          409
        );
      }

      return c.json({
        commonsAgentId: commons.agentId,
        commonsApiKey: platformKey,
        walletAddress: commons.walletAddress,
        registryAgentId: commons.registryAgentId ?? null,
      });
    }

    // First boot — register with Agent Commons to get a commonsAgentId
    const commons = await registerWithAgentCommons(
      agentId,
      agent.config.role,
      agent.config.systemPrompt,
      agent.config.nativeConfig
    );

    if (commons.agentId) {
      await col.updateOne(
        { _id: agentId },
        {
          $set: {
            "commons.agentId": commons.agentId,
            "commons.walletAddress": commons.walletAddress,
            "commons.registryAgentId": commons.registryAgentId,
            updatedAt: new Date(),
          },
        }
      );
      await (
        await worldStates()
      )
        .updateOne(
          { fleetId: agent.fleetId, "agents.agentId": agentId },
          {
            $set: {
              "agents.$.commons": {
                agentId: commons.agentId,
                walletAddress: commons.walletAddress,
                registryAgentId: commons.registryAgentId ?? null,
              },
              updatedAt: new Date(),
            },
          }
        )
        .catch(() => {});
    }

    return c.json({
      commonsAgentId: commons.agentId,
      commonsApiKey: platformKey,
      walletAddress: commons.walletAddress,
      registryAgentId: commons.registryAgentId ?? null,
    });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// GET /agents/:agentId/session/current — daemon recovers its session on restart
router.get("/:agentId/session/current", async (c) => {
  if (c.get("authType") !== "agent")
    return c.json({ error: "agent authorization required" }, 403);
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) return c.json({ error: "forbidden" }, 403);

  try {
    const sess = await (await agentSessions())
      .findOne({ agentId, isDefault: true })
      .lean();
    return c.json({ agcSessionId: agentCommonsSessionIdFromDoc(sess) });
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

// POST /agents/:agentId/session — daemon registers its AGC session
router.post("/:agentId/session", async (c) => {
  if (c.get("authType") !== "agent")
    return c.json({ error: "agent authorization required" }, 403);
  const agentId = c.req.param("agentId");
  if (c.get("agentId") !== agentId) return c.json({ error: "forbidden" }, 403);

  const body = await c.req
    .json<{ agcSessionId: string; title?: string }>()
    .catch(() => ({ agcSessionId: "", title: undefined }));
  if (!body.agcSessionId)
    return c.json({ error: "agcSessionId is required" }, 400);

  try {
    const col = await agentSessions();
    const agent = await (await agents()).findOne({ _id: agentId }).lean();
    if (!agent) return c.json({ error: "agent not found" }, 404);

    // AGC session ID is the _id — idempotent upsert
    const existing = await col
      .findOne({
        agentId,
        $or: [{ _id: body.agcSessionId }, { agcSessionId: body.agcSessionId }],
      })
      .lean();
    if (existing) {
      await col.updateMany(
        { agentId, isDefault: true },
        { $set: { isDefault: false } }
      );
      await col.updateOne(
        { _id: existing._id },
        { $set: { agcSessionId: body.agcSessionId, isDefault: true } }
      );
      return c.json({
        sessionId: body.agcSessionId,
        agcSessionId: body.agcSessionId,
      });
    }

    await col.updateMany(
      { agentId, isDefault: true },
      { $set: { isDefault: false } }
    );
    const title =
      body.title ||
      `Session ${new Date().toLocaleString("en-US", {
        month: "short",
        day: "numeric",
      })}`;
    await col.create({
      _id: body.agcSessionId,
      agentId,
      fleetId: agent.fleetId,
      tenantId: agent.tenantId,
      agcSessionId: body.agcSessionId,
      title,
      isDefault: true,
      messageCount: 0,
      lastMessageAt: null,
      createdAt: new Date(),
    } as never);
    return c.json(
      { sessionId: body.agcSessionId, agcSessionId: body.agcSessionId },
      201
    );
  } catch {
    return c.json({ error: "database error" }, 503);
  }
});

export { router as agentRuntimeRouter };
