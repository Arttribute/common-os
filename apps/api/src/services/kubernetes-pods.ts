import type { V1Pod } from "@kubernetes/client-node";
import { kubernetesStatusCode } from "./kubernetes-errors";

export function hasQueueOnlyFleetIngress(pod: V1Pod) {
  const containers = pod.spec?.containers ?? [];
  if (containers.length !== 1 || pod.metadata?.ownerReferences?.length) return false;
  const [container] = containers;
  const peerMode = container.env?.find((variable) => variable.name === "AXL_MODE")?.value;
  return container.name === "agent" && (peerMode === "off" || peerMode === "disabled");
}

type PodLike = {
  metadata?: {
    name?: string;
    deletionTimestamp?: unknown;
  };
};

type PodApi = {
  createNamespacedPod(args: {
    namespace: string;
    body: any;
  }): Promise<unknown>;
  readNamespacedPod(args: {
    namespace: string;
    name: string;
  }): Promise<any>;
};

type PodCreationOptions = {
  deletionTimeoutMs?: number;
  pollIntervalMs?: number;
};

function responsePod(response: unknown): PodLike {
  const candidate = response as { body?: PodLike } | PodLike;
  return "body" in candidate && candidate.body
    ? candidate.body
    : (candidate as PodLike);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create a stable-name pod idempotently without losing a restart to the
 * Kubernetes deletion grace period. A non-terminating conflict is a genuine
 * idempotent success; a terminating conflict must disappear before creation.
 */
export async function createKubernetesPodIdempotently<TPod extends PodLike>(
  coreApi: PodApi,
  namespace: string,
  body: TPod,
  options: PodCreationOptions = {},
): Promise<"created" | "existing"> {
  const name = body.metadata?.name;
  if (!name) throw new Error("Kubernetes pod metadata.name is required");

  const timeoutMs = options.deletionTimeoutMs ?? 180_000;
  const intervalMs = options.pollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      await coreApi.createNamespacedPod({ namespace, body });
      return "created";
    } catch (error) {
      if (kubernetesStatusCode(error) !== 409) throw error;
    }

    let current: PodLike;
    try {
      current = responsePod(
        await coreApi.readNamespacedPod({ namespace, name }),
      );
    } catch (error) {
      if (kubernetesStatusCode(error) !== 404) throw error;
      await wait(intervalMs);
      continue;
    }
    if (!current.metadata?.deletionTimestamp) return "existing";

    while (Date.now() < deadline) {
      await wait(intervalMs);
      try {
        current = responsePod(
          await coreApi.readNamespacedPod({ namespace, name }),
        );
        if (!current.metadata?.deletionTimestamp) return "existing";
      } catch (error) {
        if (kubernetesStatusCode(error) === 404) break;
        throw error;
      }
    }
  }

  throw new Error(
    `Timed out waiting for terminating pod ${namespace}/${name} to disappear`,
  );
}
