import { Hono } from "hono";
import { agents, agentSessions, fleets, humanMessages, tasks, worldStates } from "../db/mongo.js";
import { agentRuntimeRouter } from "../routes/agentRuntime.js";
import { agentsRouter } from "../routes/agents.js";
import type { AgentDoc, Env, HumanMessageDoc } from "../types.js";
import { hasPaidRuntimePlan, reconcileFleetAgentPower } from "./agent-power.js";
import { suspendableFleetPod, suspendFleetPod } from "./cloud-init.js";
import { agentCommonsServiceToken, launchCloudInstance, provisionAgent } from "./provisioner.js";

jest.mock("../db/mongo.js", () => ({
  agents: jest.fn(), agentSessions: jest.fn(), fleets: jest.fn(), humanMessages: jest.fn(),
  messages: jest.fn(), tasks: jest.fn(), tenants: jest.fn(), worldStates: jest.fn(),
}));
jest.mock("./cloud-init.js", () => ({
  suspendableFleetPod: jest.fn(), suspendFleetPod: jest.fn(),
  normalizeWorkspaceReadPath: jest.fn(),
}));
jest.mock("./provisioner.js", () => ({
  agentCommonsServiceToken: jest.fn(), launchCloudInstance: jest.fn(), provisionAgent: jest.fn(),
}));
jest.mock("./agentWallet.js", () => ({ sendAgentTransaction: jest.fn() }));

const now = new Date("2026-12-01T04:00:00Z");
const agent = {
  _id: "agt_example",
  tenantId: "tenant-example",
  fleetId: "fleet-example",
  status: "idle",
  pod: { provider: "aws", region: "eu-west-1", namespaceId: "agent-agt-example" },
  commons: { ownerUserId: "usr_owner" },
  config: { integrationPath: "native" },
  world: { room: "lobby" },
  power: { lastActivityAt: new Date(now.getTime() - 30 * 60_000) },
} as unknown as AgentDoc;

const list = (docs: AgentDoc[]) => ({ limit: () => ({ lean: async () => docs }) });
const updateOne = jest.fn();
const findOneAndUpdate = jest.fn();
const findOne = jest.fn();
const taskExists = jest.fn();
const messageExists = jest.fn();
const environment = process.env;

function inventory({ idle = [], transitioning = [] }: { idle?: AgentDoc[]; transitioning?: AgentDoc[] }) {
  const find = jest.fn((query: { status?: unknown }) => list(query.status ? idle : transitioning));
  jest.mocked(agents).mockResolvedValue({ find, updateOne, findOneAndUpdate, findOne } as never);
  return find;
}

beforeEach(() => {
  process.env = {
    ...environment,
    AGENT_IDLE_SLEEP_ENABLED: "true",
    COMMON_OS_SERVICE_TOKEN: "synthetic-test-key",
    EFS_FILE_SYSTEM_ID: "fs-test",
    CLOUD_PROVIDER: "aws",
  };
  jest.resetAllMocks();
  inventory({});
  jest.mocked(fleets).mockResolvedValue({
    findOne: () => ({ lean: async () => ({ _id: agent.fleetId, worldConfig: { rooms: [] } }) }),
  } as never);
  jest.mocked(worldStates).mockResolvedValue({ updateOne: jest.fn() } as never);
  jest.mocked(tasks).mockResolvedValue({ exists: taskExists } as never);
  jest.mocked(humanMessages).mockResolvedValue({ exists: messageExists } as never);
  jest.mocked(agentCommonsServiceToken).mockResolvedValue("service-token");
  jest.mocked(suspendableFleetPod).mockResolvedValue("pod-original");
  jest.mocked(suspendFleetPod).mockResolvedValue(true);
  findOne.mockReturnValue({ lean: async () => agent });
  findOneAndUpdate.mockReturnValue({ lean: async () => null });
  updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
});

afterEach(() => {
  process.env = environment;
  jest.restoreAllMocks();
});

function billing(planKey: string, status: string) {
  return jest.spyOn(global, "fetch").mockResolvedValue(Response.json({ data: { planKey, status } }));
}

function fleetApi(userId: string, authType: Env["Variables"]["authType"] = "identity") {
  const app = new Hono<Env>();
  app.use("*", async (context, next) => {
    context.set("tenantId", agent.tenantId);
    context.set("userId", userId);
    context.set("authType", authType);
    await next();
  });
  app.route("/fleets", agentsRouter);
  return app;
}

function requestPreference(userId: string, keepAlive: boolean, authType?: Env["Variables"]["authType"]) {
  return fleetApi(userId, authType).request(`/fleets/${agent.fleetId}/agents/${agent._id}/power`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keepAlive }),
  });
}

test.each([
  ["free", "active", false],
  ["plus", "trialing", false],
  ["pro", "past_due", false],
  ["max", "active", true],
])("checks the account's %s plan in %s status", async (plan, status, expected) => {
  const fetch = billing(plan, status);
  await expect(hasPaidRuntimePlan("usr_owner")).resolves.toBe(expected);
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/v1\/billing\/subscription$/),
    expect.objectContaining({ headers: expect.objectContaining({ "x-owner-id": "usr_owner" }) }));
});

test("only the signed-in, subscribed owner may enable Always on", async () => {
  billing("pro", "active");
  expect((await requestPreference("usr_other", true)).status).toBe(403);
  expect((await requestPreference("usr_owner", true, "service")).status).toBe(403);
  expect(updateOne).not.toHaveBeenCalled();
  expect((await requestPreference("usr_owner", true)).status).toBe(200);
  expect(updateOne).toHaveBeenCalledWith(expect.any(Object), {
    $set: { "power.keepAlive": true, updatedAt: expect.any(Date) },
  });
});

test("free owners may select on demand, and may not enable Always on", async () => {
  billing("free", "free");
  expect((await requestPreference("usr_owner", true)).status).toBe(402);
  expect(updateOne).not.toHaveBeenCalled();
  expect((await requestPreference("usr_owner", false)).status).toBe(200);
});

test("new native agents default to on demand and paid owners can opt in on creation", async () => {
  const app = fleetApi("usr_owner");
  const create = (keepAlive?: boolean) => app.request(`/fleets/${agent.fleetId}/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "worker", keepAlive }),
  });
  jest.mocked(provisionAgent).mockResolvedValue(agent as AgentDoc & { agentToken: string });
  const fetch = billing("free", "free");
  expect((await create(true)).status).toBe(402);
  expect(provisionAgent).not.toHaveBeenCalled();
  expect((await create()).status).toBe(201);
  expect(provisionAgent).toHaveBeenCalledWith(expect.objectContaining({ powerPreference: { keepAlive: false } }));
  fetch.mockResolvedValueOnce(Response.json({ data: { planKey: "pro", status: "active" } }));
  expect((await create(true)).status).toBe(201);
  expect(provisionAgent).toHaveBeenLastCalledWith(expect.objectContaining({ powerPreference: { keepAlive: true } }));
});

test("reading a sleeping agent's workspace persists a wake request", async () => {
  findOne.mockReturnValue({ lean: async () => ({ ...agent, status: "stopped", power: { state: "sleeping" } }) });
  const response = await fleetApi("usr_owner").request(
    `/fleets/${agent.fleetId}/agents/${agent._id}/workspace/read?path=/test.txt`,
  );
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ code: "agent_waking" });
  expect(updateOne).toHaveBeenCalledWith(
    expect.objectContaining({ _id: agent._id, tenantId: agent.tenantId }),
    { $max: { "power.wakeRequestedAt": expect.any(Date) } },
  );
});

test("does not interrupt work or suspend a pod without a compatible workspace", async () => {
  inventory({ idle: [agent] });
  taskExists.mockResolvedValueOnce({ _id: "running-task" });
  await reconcileFleetAgentPower(now);
  expect(suspendableFleetPod).not.toHaveBeenCalled();
  jest.mocked(suspendableFleetPod).mockResolvedValueOnce(null);
  await reconcileFleetAgentPower(now);
  expect(findOneAndUpdate).not.toHaveBeenCalled();
  expect(suspendFleetPod).not.toHaveBeenCalled();
});

test("suspends a legacy idle agent using the exact pod UID and preserves its workspace", async () => {
  const find = inventory({ idle: [agent] });
  findOneAndUpdate.mockReturnValue({
    lean: async () => ({ ...agent, power: { ...agent.power, state: "suspending", podUid: "pod-original" } }),
  });
  await reconcileFleetAgentPower(now);
  expect(find).toHaveBeenCalledWith(expect.objectContaining({ kind: { $ne: "computer" } }));
  expect(suspendFleetPod).toHaveBeenCalledWith("agent-agt-example", "agt_example", "pod-original");
  expect(updateOne).toHaveBeenCalledWith(expect.objectContaining({ "power.state": "suspending" }),
    expect.objectContaining({ $set: expect.objectContaining({ "power.state": "sleeping" }) }));
});

test("never opts a registered direct peer into sleep, even with a managed power record", async () => {
  inventory({ idle: [{
    ...agent,
    axl: { peerId: "registered-peer", multiaddr: null },
    power: { ...agent.power, managed: true },
  }] });
  await reconcileFleetAgentPower(now);
  expect(suspendableFleetPod).not.toHaveBeenCalled();
  expect(suspendFleetPod).not.toHaveBeenCalled();
  expect(findOneAndUpdate).not.toHaveBeenCalled();
});

test("cancels an existing sleep claim if it would remove a direct listener", async () => {
  inventory({ transitioning: [{
    ...agent, status: "stopping",
    power: { ...agent.power, managed: true, state: "suspending", podUid: "pod-original" },
  }] });
  jest.mocked(suspendFleetPod).mockResolvedValue(false);
  await reconcileFleetAgentPower(now);
  expect(updateOne).toHaveBeenCalledWith(
    expect.objectContaining({ "power.state": "suspending", "power.podUid": "pod-original" }),
    { $set: expect.objectContaining({ desiredState: "running", status: "idle", "power.state": null }) },
  );
});

test("honors a paid opt-in and revokes it after the plan expires", async () => {
  inventory({ idle: [{ ...agent, power: { ...agent.power, keepAlive: true } }] });
  const fetch = billing("plus", "active");
  await reconcileFleetAgentPower(now);
  expect(findOneAndUpdate).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(Response.json({ data: { planKey: "free", status: "canceled" } }));
  await reconcileFleetAgentPower(now);
  expect(findOneAndUpdate).toHaveBeenCalledWith(expect.objectContaining({ "power.keepAlive": true }),
    expect.objectContaining({ $set: expect.objectContaining({ "power.keepAlive": false }) }), expect.any(Object));
});

test("durable work wakes an agent once even if idle shutdown is disabled", async () => {
  process.env.AGENT_IDLE_SLEEP_ENABLED = "false";
  const sleeping = { ...agent, status: "stopped", power: { state: "sleeping" } } as AgentDoc;
  inventory({ transitioning: [sleeping] });
  await reconcileFleetAgentPower(now);
  expect(findOneAndUpdate).not.toHaveBeenCalled();
  taskExists.mockResolvedValue({ _id: "queued-task" });
  await reconcileFleetAgentPower(now);
  expect(launchCloudInstance).not.toHaveBeenCalled();
  findOneAndUpdate.mockImplementation((_filter, update) => ({
    lean: async () => ({ ...sleeping, ...update.$set, power: { state: "waking" } }),
  }));
  await reconcileFleetAgentPower(now);
  expect(launchCloudInstance).toHaveBeenCalledTimes(1);
  expect(launchCloudInstance).toHaveBeenCalledWith(expect.objectContaining({ _id: agent._id }),
    expect.objectContaining({ kind: "agent", integrationPath: "native" }), expect.stringMatching(/^cos_agent_/), null);
});

test("a peer request queues durably while the recipient is asleep and a retry wakes it once", async () => {
  const senderId = "agt_sender";
  const sleeping = {
    ...agent, status: "stopped", power: { state: "sleeping", managed: true },
  } as AgentDoc;
  inventory({ transitioning: [sleeping] });
  findOne.mockImplementation(({ _id }) => ({
    lean: async () => {
      if (_id === senderId) return { ...agent, _id: senderId };
      if (_id === sleeping._id) return sleeping;
      return null;
    },
  }));
  jest.mocked(agentSessions).mockResolvedValue({
    findOne: () => ({ lean: async () => ({ _id: "session-local" }) }),
  } as never);
  const messages = new Map<string, HumanMessageDoc>();
  const insertMany = jest.fn(async (docs: HumanMessageDoc[]) => {
    for (const doc of docs) messages.set(doc._id, doc);
  });
  const session = {};
  jest.mocked(humanMessages).mockResolvedValue({
    db: { transaction: async (write: (session: object) => unknown) => write(session) },
    findById: (id: string) => {
      const query = { lean: async () => messages.get(id), session: () => query };
      return query;
    },
    insertMany,
    exists: async (filter: { agentId: string }) => Array.from(messages.values())
      .some((message) => message.agentId === filter.agentId && message.status === "pending"),
  } as never);
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("authType", "agent");
    c.set("agentId", senderId);
    c.set("tenantId", agent.tenantId);
    await next();
  });
  app.route("/agents", agentRuntimeRouter);
  const send = (toAgentId: string, fromAgentId = senderId, content = "ping") =>
    app.request(`/agents/${fromAgentId}/messages/peer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toAgentId, requestId: "stable-request-id", content }),
    });
  expect((await send(agent._id, "agt_spoofed")).status).toBe(403);
  expect((await send("agt_external")).status).toBe(409);
  const accepted = await send(agent._id);
  expect(accepted.status).toBe(202);
  expect(await (await send(agent._id)).json()).toEqual(await accepted.json());
  expect((await send(agent._id, senderId, "different")).status).toBe(409);
  expect(insertMany).toHaveBeenCalledTimes(1);
  expect(insertMany).toHaveBeenCalledWith([
    expect.objectContaining({ agentId: agent._id, status: "pending", axlDirection: "inbound" }),
    expect.objectContaining({ agentId: senderId, axlDirection: "outbound" }),
  ], { session });
  expect(findOne).toHaveBeenCalledWith(expect.objectContaining({
    _id: agent._id, tenantId: agent.tenantId, fleetId: agent.fleetId,
  }));
  findOneAndUpdate.mockImplementation((_filter, update) => ({
    lean: async () => ({ ...sleeping, ...update.$set, power: { state: "waking" } }),
  }));
  await reconcileFleetAgentPower(now);
  expect(launchCloudInstance).toHaveBeenCalledTimes(1);
});
