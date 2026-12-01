import { createHash, createHmac } from "node:crypto";
import { agents, fleets, humanMessages, tasks, tenants, worldStates } from "../db/mongo.js";
import type { AgentDoc } from "../types.js";
import { suspendableFleetPod, suspendFleetPod } from "./cloud-init.js";
import { agentCommonsServiceToken, launchCloudInstance } from "./provisioner.js";

const IDLE_MS = 15 * 60_000;
const TICK_MS = 15_000;
const WAKE_RETRY_MS = 60_000;

function canWakeFleetAgents() {
  return Boolean(process.env.COMMON_OS_SERVICE_TOKEN && process.env.EFS_FILE_SYSTEM_ID);
}

export function fleetAgentPowerEnabled() {
  return process.env.AGENT_IDLE_SLEEP_ENABLED === "true" && canWakeFleetAgents();
}

export function acceptsQueuedPeerMessages(agent: AgentDoc) {
  return agent.kind !== "computer" && agent.pod?.provider === "aws" &&
    agent.config?.integrationPath === "native" && agent.power?.managed === true &&
    !agent.axl?.peerId && !agent.axl?.multiaddr;
}

export async function supportsFleetAgentPower(agent: AgentDoc) {
  if (
    agent.kind === "computer" || agent.pod.provider !== "aws" ||
    agent.config.integrationPath !== "native" || !agent.pod.namespaceId ||
    agent.axl?.peerId || agent.axl?.multiaddr
  ) return false;
  return Boolean(agent.power?.state ||
    await suspendableFleetPod(agent.pod.namespaceId, agent._id));
}

export async function resolveFleetAgentOwner(agent: AgentDoc) {
  if (agent.commons.ownerUserId) return agent.commons.ownerUserId;
  const tenant = await (await tenants())
    .findOne({ _id: agent.tenantId }, { identityUserId: 1 }).lean();
  return tenant?.identityUserId ?? null;
}

export async function hasPaidRuntimePlan(ownerId: string) {
  const token = await agentCommonsServiceToken();
  if (!token) throw new Error("Billing verification is unavailable");
  const origin = (process.env.AGC_API_URL ?? "https://api.agentcommons.io").replace(/\/$/, "");
  const response = await fetch(`${origin}/v1/billing/subscription`, {
    headers: { Authorization: `Bearer ${token}`, "x-owner-id": ownerId },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("Billing verification is unavailable");
  const { data } = await response.json() as { data?: { status?: string; planKey?: string } };
  if (!data?.status || !data.planKey) throw new Error("Billing verification is unavailable");
  return data.status === "active" && ["plus", "pro", "max"].includes(data.planKey);
}

function agentKey(agent: AgentDoc) {
  return { _id: agent._id, tenantId: agent.tenantId };
}

/** Fence a queued claim before handing it to the daemon. Idle polls do not count. */
export async function recordAgentWork(agentId: string) {
  if (!canWakeFleetAgents()) return true;
  const result = await (await agents()).updateOne(
    {
      _id: agentId,
      status: { $ne: "terminated" },
      "power.state": { $nin: ["suspending", "sleeping", "waking"] },
    },
    { $max: { "power.lastActivityAt": new Date() } },
  );
  return result.matchedCount === 1;
}

export async function requestFleetAgentWake(agent: AgentDoc) {
  await (await agents()).updateOne(
    { ...agentKey(agent), "power.state": { $in: ["sleeping", "suspending"] } },
    { $max: { "power.wakeRequestedAt": new Date() } },
  );
}

async function hasWork(agent: AgentDoc, includeInFlight: boolean) {
  const filter = { agentId: agent._id, tenantId: agent.tenantId };
  const [task, message] = await Promise.all([
    (await tasks()).exists({ ...filter, status: { $in: includeInFlight ? ["queued", "running"] : ["queued"] } }),
    (await humanMessages()).exists({
      ...filter,
      axlDirection: { $ne: "outbound" },
      status: { $in: includeInFlight ? ["pending", "processing"] : ["pending"] },
    }),
  ]);
  return Boolean(task || message);
}

async function publishPowerStatus(agent: AgentDoc, status: AgentDoc["status"]) {
  await (await worldStates()).updateOne(
    { fleetId: agent.fleetId, "agents.agentId": agent._id },
    { $set: { "agents.$.status": status, updatedAt: new Date() } },
  );
}

async function finishSuspension(agent: AgentDoc) {
  const namespace = agent.pod.namespaceId;
  const podUid = agent.power?.podUid;
  if (!namespace || !podUid) throw new Error("Missing suspended pod identity");
  const col = await agents();
  const claim = { ...agentKey(agent), "power.state": "suspending", "power.podUid": podUid, status: "stopping" };
  const current = await col.findOne(claim, { axl: 1 }).lean();
  if (!current) return;
  // A previous release allowed a stored preference to override the live
  // listener check. Verify the registry and the exact pod on every attempt.
  const suspended = !current.axl?.peerId && !current.axl?.multiaddr &&
    await suspendFleetPod(namespace, agent._id, podUid);
  const status = suspended ? "stopped" : "idle";
  const result = await col.updateOne(claim, {
    $set: {
      status,
      desiredState: suspended ? "stopped" : "running",
      "power.state": suspended ? "sleeping" : null,
      updatedAt: new Date(),
    },
  });
  if (result.modifiedCount) await publishPowerStatus(agent, status);
}

async function trySuspending(agent: AgentDoc, now: Date) {
  if (agent.axl?.peerId || agent.axl?.multiaddr) return;
  const col = await agents();
  const lastActivity = agent.power?.lastActivityAt;
  if (!lastActivity) {
    await col.updateOne(
      { ...agentKey(agent), "power.lastActivityAt": null },
      { $set: { "power.lastActivityAt": now } },
    );
    return;
  }
  if (now.getTime() - lastActivity.getTime() < IDLE_MS || await hasWork(agent, true)) return;
  const namespace = agent.pod.namespaceId;
  if (!namespace) return;
  const podUid = await suspendableFleetPod(namespace, agent._id);
  if (!podUid) return;
  if (agent.power?.keepAlive) {
    const ownerId = await resolveFleetAgentOwner(agent);
    if (ownerId && await hasPaidRuntimePlan(ownerId)) return;
  }
  const claimed = await col.findOneAndUpdate(
    {
      ...agentKey(agent),
      desiredState: { $nin: ["stopped", "terminated"] },
      status: agent.status,
      "axl.peerId": null,
      "axl.multiaddr": null,
      "power.state": null,
      "power.lastActivityAt": lastActivity,
      "power.keepAlive": agent.power?.keepAlive ?? { $ne: true },
    },
    { $set: {
      desiredState: "stopped",
      status: "stopping",
      "power.keepAlive": false,
      "power.state": "suspending",
      "power.podUid": podUid,
      updatedAt: now,
    } },
    { returnDocument: "after" },
  ).lean();
  if (claimed) await finishSuspension(claimed);
}

function wakeToken(agentId: string, generation: number) {
  return "cos_agent_" + createHmac("sha256", process.env.COMMON_OS_SERVICE_TOKEN!)
    .update(`fleet-agent-wake\0${agentId}\0${generation}`).digest("hex");
}

async function tryWaking(agent: AgentDoc, now: Date) {
  const col = await agents();
  const isRetry = agent.power?.state === "waking";
  const wakeRequestedAt = agent.power?.wakeRequestedAt;
  const workspaceRequested = wakeRequestedAt && now.getTime() - wakeRequestedAt.getTime() < IDLE_MS;
  if (!isRetry && !workspaceRequested && !await hasWork(agent, false)) {
    if (!agent.power?.keepAlive) return;
    const ownerId = await resolveFleetAgentOwner(agent);
    if (!ownerId || !await hasPaidRuntimePlan(ownerId)) {
      await col.updateOne(
        { ...agentKey(agent), "power.state": "sleeping", "power.keepAlive": true },
        { $set: { "power.keepAlive": false } },
      );
      return;
    }
  }
  const fleet = await (await fleets()).findOne({ _id: agent.fleetId, tenantId: agent.tenantId }).lean();
  if (!fleet) return;
  const generation = (agent.resourceGeneration ?? 1) + (isRetry ? 0 : 1);
  const agentToken = wakeToken(agent._id, generation);
  const hash = createHash("sha256").update(agentToken).digest("hex");
  if (isRetry && hash !== agent.agentTokenHash) {
    throw new Error("The runtime credential changed during wake");
  }
  const claimed = await col.findOneAndUpdate(
    {
      ...agentKey(agent),
      status: isRetry ? "provisioning" : "stopped",
      "power.state": isRetry ? "waking" : "sleeping",
      "power.retryAt": agent.power?.retryAt ?? null,
    },
    { $set: {
      kind: "agent",
      status: "provisioning",
      desiredState: "running",
      agentTokenHash: hash,
      resourceGeneration: generation,
      "power.state": "waking",
      "power.retryAt": new Date(now.getTime() + WAKE_RETRY_MS),
      "power.lastActivityAt": now,
      lastHeartbeatAt: null,
      updatedAt: now,
    } },
    { returnDocument: "after" },
  ).lean();
  if (!claimed) return;
  await publishPowerStatus(claimed, "provisioning");
  await launchCloudInstance(claimed, {
    kind: "agent",
    fleet,
    fleetId: claimed.fleetId,
    tenantId: claimed.tenantId,
    role: claimed.config.role,
    systemPrompt: claimed.config.systemPrompt,
    permissionTier: claimed.permissionTier,
    room: claimed.world.room,
    integrationPath: "native",
    dockerImage: claimed.config.dockerImage,
    nativeConfig: claimed.config.nativeConfig,
    openclawConfig: null,
    hermesConfig: null,
    resourceSpec: claimed.resourceSpec,
  }, agentToken, null);
}

export async function reconcileFleetAgentPower(now = new Date()) {
  if (!canWakeFleetAgents()) return;
  const col = await agents();
  const base = {
    kind: { $ne: "computer" },
    "pod.provider": "aws",
    "config.integrationPath": "native",
    desiredState: { $ne: "terminated" },
  };
  const [transitioning, idle] = await Promise.all([
    col.find({
      ...base,
      $or: [
        { "power.state": { $in: ["sleeping", "suspending"] } },
        { "power.state": "waking", "power.retryAt": { $lte: now } },
      ],
    }).limit(200).lean(),
    fleetAgentPowerEnabled() ? col.find({
      ...base,
      status: { $in: ["idle", "running"] },
      "axl.peerId": null,
      "axl.multiaddr": null,
      "power.state": null,
      $or: [
        { "power.lastActivityAt": null },
        { "power.lastActivityAt": { $lte: new Date(now.getTime() - IDLE_MS) } },
      ],
    }).limit(200).lean() : Promise.resolve([]),
  ]);
  for (const agent of [...transitioning, ...idle]) {
    try {
      if (agent.power?.state === "suspending") await finishSuspension(agent);
      else if (agent.power?.state) await tryWaking(agent, now);
      else await trySuspending(agent, now);
    } catch (error) {
      console.warn("[agent-power] reconciliation failed", agent._id,
        error instanceof Error ? error.name : "unknown error");
    }
  }
}

export function startFleetAgentPowerReconciler() {
  if (!canWakeFleetAgents()) return;
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    void reconcileFleetAgentPower().catch((error: unknown) => {
      console.warn("[agent-power] reconciliation scan failed", error instanceof Error ? error.name : "");
    }).finally(() => { running = false; });
  }, TICK_MS).unref();
}
