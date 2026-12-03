import * as k8s from "@kubernetes/client-node";
import { Writable } from "node:stream";
import { kubeConfigForProvider } from "./cloud-init.js";

const scripts = {
  sha256: "process.stdout.write(require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex'))",
  statistics: "const a=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify({count:a.length,minimum:Math.min(...a),maximum:Math.max(...a),mean:a.reduce((acc,n)=>acc+n,0)/a.length}))",
};

export function computerWorkload(body: { operation?: unknown; input?: unknown }) {
  if (body.operation === "sha256" && typeof body.input === "string" &&
      body.input.trim() && Buffer.byteLength(body.input, "utf8") <= 1500) {
    return { command: ["node", "-e", scripts.sha256, "--", body.input], operation: body.operation };
  }
  if (body.operation !== "statistics" || !Array.isArray(body.input) ||
      body.input.length < 2 || body.input.length > 100 ||
      body.input.some((value) => typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e8)) {
    return null;
  }
  return { command: ["node", "-e", scripts.statistics, "--", JSON.stringify(body.input)], operation: body.operation };
}

export async function runComputerWorkload(runtime: {
  provider: "aws" | "gcp";
  region?: string | null;
  namespace: string;
  podName: string;
}, command: string[]) {
  const started = Date.now();
  const config = await kubeConfigForProvider(runtime.provider, runtime.region);
  const exec = new k8s.Exec(config);
  let stdout = "";
  const sink = new Writable({
    write(chunk, _, done) {
      stdout = (stdout + String(chunk)).slice(0, 4096);
      done();
    },
  });
  const stderr = new Writable({ write(_chunk, _encoding, done) { done(); } });
  await new Promise<void>((resolve, reject) => {
    let socket: Awaited<ReturnType<k8s.Exec["exec"]>> | undefined;
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket?.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("Workload timed out.")), 12_000);
    exec.exec(runtime.namespace, runtime.podName, "agent", command, sink, stderr, null, false, status => {
      finish(status.status === "Success" ? undefined : new Error("Workload execution failed."));
    }).then(connection => {
      if (finished) {
        connection.close();
        return;
      }
      socket = connection;
      socket.on("error", () => finish(new Error("Runtime connection failed.")));
      socket.on("close", () => finish(new Error("Runtime connection closed.")));
    }).catch(() => finish(new Error("Runtime could not start the workload.")));
  });
  return { stdout, elapsedMs: Date.now() - started };
}

