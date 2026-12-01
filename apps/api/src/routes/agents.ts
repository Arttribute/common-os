import { randomBytes } from "crypto";
import { Hono } from "hono";
import { agents, fleets, messages } from "../db/mongo.js";
import { broadcastToFleet } from "../db/memory.js";
import {
	agentCommonsServiceToken,
	provisionAgent,
} from "../services/provisioner.js";
import { inspectAgentPodEks, normalizeWorkspaceReadPath, readAgentWorkspaceFile, terminateAgentPod, terminateAgentPodEks, WorkspaceReadError } from "../services/cloud-init.js";
import { removeAgentFromWorldState } from "../services/world.js";
import type { Env, MessageDoc } from "../types.js";
import { publicAgent } from "../utils/public-agent.js";
import { acceptsQueuedPeerMessages, fleetAgentPowerEnabled, hasPaidRuntimePlan, recordAgentWork, requestFleetAgentWake, resolveFleetAgentOwner, supportsFleetAgentPower } from "../services/agent-power.js";

const router = new Hono<Env>();

// POST /fleets/:id/agents — deploy agent (tenant only)
router.post("/:id/agents", async (c) => {
	if (c.get("authType") === "agent") {
		return c.json({ error: "tenant authorization required" }, 403);
	}

	const fleetId = c.req.param("id");
	const body = await c.req.json<{
		role: string;
		systemPrompt?: string;
		permissionTier?: "manager" | "worker";
		room?: string;
		integrationPath?: "native" | "openclaw" | "hermes" | "guest";
		keepAlive?: boolean;
		dockerImage?: string;
		nativeConfig?: {
			modelProvider?: string;
			modelId?: string;
			modelApiKey?: string;
		};
		openclawConfig?: {
			modelProvider?: string;
			modelId?: string;
			modelApiKey?: string;
			channels?: Record<string, Record<string, unknown>>;
			plugins?: string[];
			dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
		};
		hermesConfig?: {
			modelProvider?: string;
			modelId?: string;
			modelApiKey?: string;
			gatewayApiKey?: string;
		};
		agentCommonsId?: string;
	}>();
	if (!body.role) return c.json({ error: "role is required" }, 400);
	if (body.keepAlive !== undefined && typeof body.keepAlive !== "boolean") {
		return c.json({ error: "keepAlive must be a boolean" }, 400);
	}

	const fleet = await (await fleets()).findOne({
		_id: fleetId,
		tenantId: c.get("tenantId"),
	}).lean();
	if (!fleet) return c.json({ error: "fleet not found" }, 404);

	if (body.agentCommonsId) {
		const agcUrl = (process.env.AGC_API_URL ?? "https://api.agentcommons.io").replace(/\/$/, "");
		const serviceToken = await agentCommonsServiceToken();
		const trustedServiceCaller = c.get("authType") === "service";
		if (!serviceToken || (!trustedServiceCaller && !c.get("userId"))) {
			return c.json({ error: "Could not verify Agent Commons ownership" }, 503);
		}
		const verifyResponse = await fetch(
			`${agcUrl}/v1/agents/${encodeURIComponent(body.agentCommonsId)}`,
			{ headers: { Authorization: `Bearer ${serviceToken}` } },
		);
		if (!verifyResponse.ok) {
			return c.json(
				{ error: "Agent Commons agent was not found or is not owned by this Commons account" },
				verifyResponse.status === 404 ? 404 : 403,
			);
		}
		const rawAgent = (await verifyResponse.json()) as Record<string, unknown>;
		const agent = (rawAgent.data ?? rawAgent) as {
			ownerUserId?: string;
			workspaceId?: string;
		};
		if (
			!trustedServiceCaller &&
			(agent.ownerUserId !== c.get("userId") ||
				(c.get("workspaceId") &&
					agent.workspaceId &&
					agent.workspaceId !== c.get("workspaceId")))
		) {
			return c.json(
				{ error: "Agent Commons agent was not found or is not owned by this Commons account" },
				403,
			);
		}
	}

	try {
		const managed = fleetAgentPowerEnabled() && process.env.CLOUD_PROVIDER !== "gcp" &&
			(body.integrationPath ?? "native") === "native";
		if (body.keepAlive) {
			const owner = c.get("userId");
			if (!owner || !["identity", "gateway"].includes(c.get("authType"))) {
				return c.json({ error: "Sign in as the agent owner to configure Always on." }, 403);
			}
			if (!managed) {
				return c.json({ error: "This runtime does not support the power preference yet." }, 409);
			}
			if (!await hasPaidRuntimePlan(owner)) {
				return c.json({ error: "Always-on agents require an active paid plan.", code: "upgrade_required" }, 402);
			}
		}
		const agent = await provisionAgent({
			fleetId,
			tenantId: c.get("tenantId"),
			userId: c.get("userId"),
			workspaceId: c.get("workspaceId"),
			existingCommonsAgentId: body.agentCommonsId,
			fleet,
			role: body.role,
			systemPrompt: body.systemPrompt ?? `You are a ${body.role} agent.`,
			permissionTier: body.permissionTier ?? "worker",
			room: body.room ?? fleet.worldConfig.rooms[0]?.id ?? "dev-room",
			integrationPath: body.integrationPath ?? "native",
			powerPreference: managed ? { keepAlive: body.keepAlive === true } : undefined,
			dockerImage: body.dockerImage ?? null,
			nativeConfig: body.nativeConfig
				? {
						modelProvider: body.nativeConfig.modelProvider ?? "openai",
						modelId: body.nativeConfig.modelId ?? null,
						modelApiKey: body.nativeConfig.modelApiKey ?? null,
					}
				: null,
			openclawConfig: body.openclawConfig
				? {
						modelProvider: body.openclawConfig.modelProvider ?? null,
						modelId: body.openclawConfig.modelId ?? null,
						modelApiKey: body.openclawConfig.modelApiKey ?? null,
						channels: body.openclawConfig.channels ?? null,
						plugins: body.openclawConfig.plugins ?? null,
						dmPolicy: body.openclawConfig.dmPolicy ?? "pairing",
					}
				: null,
			hermesConfig: body.hermesConfig
				? {
						modelProvider: body.hermesConfig.modelProvider ?? null,
						modelId: body.hermesConfig.modelId ?? null,
						modelApiKey: body.hermesConfig.modelApiKey ?? null,
						gatewayApiKey: body.hermesConfig.gatewayApiKey ?? null,
					}
				: null,
		});
		return c.json(publicAgent(agent), 201);
	} catch (err) {
		return c.json(
			{ error: err instanceof Error ? err.message : "provisioning failed" },
			503,
		);
	}
});

// GET /fleets/:id/agents
router.get("/:id/agents", async (c) => {
	try {
		const list = await (await agents())
			.find({ fleetId: c.req.param("id"), tenantId: c.get("tenantId") })
			.sort({ createdAt: -1 })
			.lean();
		return c.json(list.map(publicAgent));
	} catch {
		return c.json({ error: "database error" }, 503);
	}
});

// GET /fleets/:id/agents/:agentId
router.get("/:id/agents/:agentId", async (c) => {
	try {
		const agent = await (await agents()).findOne({
			_id: c.req.param("agentId"),
			fleetId: c.req.param("id"),
			tenantId: c.get("tenantId"),
		}).lean();
		if (!agent) return c.json({ error: "agent not found" }, 404);
		const userId = c.get("userId");
		const canConfigurePower = Boolean(
			fleetAgentPowerEnabled() &&
			userId && ["identity", "gateway"].includes(c.get("authType")) &&
			await resolveFleetAgentOwner(agent) === userId &&
			await supportsFleetAgentPower(agent).catch(() => false)
		);
		return c.json({
			...publicAgent(agent),
			powerPreference: canConfigurePower ? { keepAlive: agent.power?.keepAlive === true } : null,
		});
	} catch {
		return c.json({ error: "database error" }, 503);
	}
});

// GET /fleets/:id/agents/:agentId/runtime-status
router.get("/:id/agents/:agentId/runtime-status", async (c) => {
	try {
		const agent = await (await agents()).findOne({
			_id: c.req.param("agentId"),
			fleetId: c.req.param("id"),
			tenantId: c.get("tenantId"),
		}).lean();
		if (!agent) return c.json({ error: "agent not found" }, 404);
		if (agent.power?.state) {
			return c.json({
				powerState: agent.power.state,
				phase: agent.power.state === "sleeping" ? "Stopped" : "Pending",
				nodeName: null, podIp: null, conditions: [], containers: [], pvc: null,
			});
		}
		if (!agent.pod.namespaceId) {
			return c.json({ error: "agent pod is not ready" }, 409);
		}
		if (agent.pod.provider !== "aws") {
			return c.json({ error: "runtime diagnostics are available for AWS agents" }, 409);
		}

		return c.json(await inspectAgentPodEks(agent.pod.namespaceId, agent._id));
	} catch (err) {
		console.error("[agents] runtime diagnostics failed:", err);
		return c.json({ error: "could not inspect agent runtime" }, 502);
	}
});

// Change the owner's availability preference. Tenant API keys and agent/service
// credentials do not represent the owner interacting with this setting.
router.put("/:id/agents/:agentId/power", async (c) => {
	const userId = c.get("userId");
	if (!userId || !["identity", "gateway"].includes(c.get("authType"))) {
		return c.json({ error: "Sign in as the agent owner to change its power preference." }, 403);
	}
	const input = await c.req.json<{ keepAlive?: unknown }>().catch(() => null);
	if (typeof input?.keepAlive !== "boolean") {
		return c.json({ error: "keepAlive must be a boolean" }, 400);
	}
	try {
		const col = await agents();
		const scope = { _id: c.req.param("agentId"), fleetId: c.req.param("id"), tenantId: c.get("tenantId") };
		const agent = await col.findOne({ ...scope, status: { $ne: "terminated" } }).lean();
		if (!agent) return c.json({ error: "agent not found" }, 404);
		if (await resolveFleetAgentOwner(agent) !== userId) {
			return c.json({ error: "Only the agent owner can change its power preference." }, 403);
		}
		if (!fleetAgentPowerEnabled() || !await supportsFleetAgentPower(agent)) {
			return c.json({ error: "This runtime does not support the power preference yet." }, 409);
		}
		if (input.keepAlive && !await hasPaidRuntimePlan(userId)) {
			return c.json({ error: "Always-on agents require an active paid plan.", code: "upgrade_required" }, 402);
		}
		const updated = await col.updateOne(
			{ ...scope, status: { $ne: "terminated" }, "commons.ownerUserId": agent.commons.ownerUserId ?? null },
			{ $set: { "power.keepAlive": input.keepAlive, updatedAt: new Date() } },
		);
		if (!updated.matchedCount) return c.json({ error: "Agent ownership or availability changed. Try again." }, 409);
		return c.json({ keepAlive: input.keepAlive });
	} catch {
		return c.json({ error: "Could not verify or save the power preference." }, 503);
	}
});

// GET /fleets/:id/agents/:agentId/workspace/read?path=/file.txt
router.get("/:id/agents/:agentId/workspace/read", async (c) => {
	try {
		const agent = await (await agents()).findOne({
			_id: c.req.param("agentId"),
			fleetId: c.req.param("id"),
			tenantId: c.get("tenantId"),
		}).lean();
		if (!agent || agent.status === "terminated") return c.json({ error: "agent not found" }, 404);
		const path = c.req.query("path") ?? "";
		normalizeWorkspaceReadPath(path);
		if (agent.power?.state || !await recordAgentWork(agent._id)) {
			await requestFleetAgentWake(agent);
			c.header("Retry-After", "4");
			return c.json({ code: "agent_waking" }, 202);
		}
		if ((agent.power?.managed || (agent.resourceGeneration ?? 1) > 1) &&
			["provisioning", "starting"].includes(agent.status)) {
			c.header("Retry-After", "4");
			return c.json({ code: "agent_waking" }, 202);
		}
		if (!agent.pod.namespaceId) {
			return c.json({ error: "agent pod is not ready" }, 409);
		}

		const content = await readAgentWorkspaceFile({
			agentId: agent._id,
			namespace: agent.pod.namespaceId,
			provider: agent.pod.provider,
			region: agent.pod.region,
			rootDir: agent.workspace?.rootDir,
			path,
		});

		return c.json({ content });
	} catch (err) {
		if (err instanceof WorkspaceReadError) {
			return c.json({ error: err.message }, err.status as 400 | 404 | 409 | 413 | 502);
		}
		console.error("[agents] workspace read failed:", err);
		return c.json({ error: "could not read workspace file" }, 502);
	}
});

// PATCH /fleets/:id/agents/:agentId
router.patch("/:id/agents/:agentId", async (c) => {
	const body = await c.req.json<Record<string, unknown>>();
	const allowed = ["world", "axl.multiaddr", "axl.peerId", "status"];
	const update: Record<string, unknown> = { updatedAt: new Date() };
	for (const key of allowed) {
		if (body[key] !== undefined) update[key] = body[key];
	}

	try {
		await (await agents()).updateOne(
			{
				_id: c.req.param("agentId"),
				fleetId: c.req.param("id"),
				tenantId: c.get("tenantId"),
			},
			{ $set: update },
		);
		return c.json({ ok: true });
	} catch {
		return c.json({ error: "database error" }, 503);
	}
});

// DELETE /fleets/:id/agents/:agentId — terminate (tenant only)
router.delete("/:id/agents/:agentId", async (c) => {
	if (c.get("authType") === "agent") {
		return c.json({ error: "tenant authorization required" }, 403);
	}

	try {
		const col = await agents();
		const agent = await col.findOne({
			_id: c.req.param("agentId"),
			fleetId: c.req.param("id"),
			tenantId: c.get("tenantId"),
		}).lean();
		if (!agent) return c.json({ error: "agent not found" }, 404);

		await col.updateOne(
			{ _id: agent._id, tenantId: agent.tenantId },
			{ $set: { status: "terminated", desiredState: "terminated", "power.state": null, updatedAt: new Date() } },
		);
		if (agent.pod.namespaceId) {
			try {
				if (agent.pod.provider === "gcp") {
					await terminateAgentPod(agent.pod.namespaceId);
				} else {
					await terminateAgentPodEks(agent.pod.namespaceId);
				}
			} catch {
				// Don't block if cloud call fails
			}
		}

		await removeAgentFromWorldState(agent.fleetId, agent._id);

		return c.json({ ok: true });
	} catch {
		return c.json({ error: "database error" }, 503);
	}
});

// GET /fleets/:id/peers — AXL peer directory
router.get("/:id/peers", async (c) => {
	try {
		const list = await (await agents())
			.find(
				{ fleetId: c.req.param("id"), tenantId: c.get("tenantId") },
				{ _id: 1, permissionTier: 1, config: 1, axl: 1, commons: 1, wallet: 1, kind: 1, pod: 1, power: 1, status: 1 },
			)
			.lean();

		return c.json(
			list.map((a) => ({
				agentId: a._id,
				role: a.config?.role ?? null,
					permissionTier: a.permissionTier,
					peerId: a.axl.peerId,
					multiaddr: a.axl.multiaddr,
					queuedPeerDelivery: a.status !== "terminated" && acceptsQueuedPeerMessages(a),
					walletAddress: a.wallet?.address ?? a.commons?.walletAddress ?? null,
					chainIds: a.wallet?.chainIds ?? [84532],
				})),
		);
	} catch {
		return c.json({ error: "database error" }, 503);
	}
});

// POST /fleets/:id/agents/:agentId/message
router.post("/:id/agents/:agentId/message", async (c) => {
	const body = await c.req.json<{
		toAgentId?: string;
		fromAgentId?: string;
		content: string;
		axlMessageId?: string;
	}>().catch(() => ({ content: "" })) as {
		toAgentId?: string;
		fromAgentId?: string;
		content: string;
		axlMessageId?: string;
	};

	if (!body.content) return c.json({ error: "content is required" }, 400);

	const fleetId = c.req.param("id");
	const agentId = c.req.param("agentId");
	const now = new Date();
	const fromAgentId = body.fromAgentId ?? (c.get("agentId") ?? agentId);
	const toAgentId = body.toAgentId ?? agentId;

	try {
		const msgId = `msg_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
		const msg: MessageDoc = {
			_id: msgId,
			fromAgentId,
			toAgentId,
			fleetId,
			tenantId: c.get("tenantId"),
			content: body.content,
			axlMessageId: body.axlMessageId ?? null,
			deliveredAt: now,
			createdAt: now,
		};

		await (await messages()).create(msg as never);

		broadcastToFleet(fleetId, {
			type: "agent_message",
			fromAgentId,
			toAgentId,
			preview: body.content.slice(0, 100),
			ts: now.toISOString(),
		});

		const recipient = await (await agents()).findOne(
			{ _id: toAgentId, fleetId },
			{ axl: 1 },
		).lean();

		return c.json({
			messageId: msgId,
			axlMultiaddr: recipient?.axl.multiaddr ?? null,
		}, 201);
	} catch {
		return c.json({ error: "database error" }, 503);
	}
});

export { router as agentsRouter };
