import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "../errors.js";
import { assertRunId } from "./run-events.js";

interface RunLockOwner {
  readonly schema: "paperflow.run-lock/v1";
  readonly pid: number;
  readonly nonce: string;
  readonly acquired_at: string;
}

export interface RunLockOptions {
  readonly timeoutMs?: number;
  readonly retryMs?: number;
}

function lockPath(root: string, runId: string): string {
  assertRunId(runId);
  return path.join(root, ".paperflow", "local", "locks", `${runId}.lock`);
}

function decodeOwner(value: unknown): RunLockOwner | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const owner = value as Record<string, unknown>;
  if (
    Object.keys(owner).sort().join(",") !== "acquired_at,nonce,pid,schema" ||
    owner.schema !== "paperflow.run-lock/v1" ||
    !Number.isInteger(owner.pid) ||
    (owner.pid as number) < 1 ||
    typeof owner.nonce !== "string" ||
    typeof owner.acquired_at !== "string"
  ) return null;
  return owner as unknown as RunLockOwner;
}

function ownerProcessState(pid: number): "live" | "dead" | "unknown" {
  try {
    process.kill(pid, 0);
    return "live";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    return "unknown";
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Cooperative same-host per-run lock. Unknown ownership always fails closed. */
export async function withRunLock<T>(
  workspaceRoot: string,
  runId: string,
  operation: () => Promise<T>,
  options: RunLockOptions = {},
): Promise<T> {
  const target = lockPath(workspaceRoot, runId);
  const ownerFile = path.join(target, "owner.json");
  const deadline = Date.now() + (options.timeoutMs ?? 1500);
  const retryMs = options.retryMs ?? 25;
  const owner: RunLockOwner = {
    schema: "paperflow.run-lock/v1",
    pid: process.pid,
    nonce: randomUUID(),
    acquired_at: new Date().toISOString(),
  };
  await mkdir(path.dirname(target), { recursive: true });
  for (;;) {
    try {
      await mkdir(target);
      await writeFile(ownerFile, `${JSON.stringify(owner)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
        throw new PaperflowError("RUN_LOCKED", "Cannot acquire run lock", { run_id: runId, cause: String(error) });
      }
      let existing: RunLockOwner | null = null;
      try {
        existing = decodeOwner(JSON.parse(await readFile(ownerFile, "utf8")) as unknown);
      } catch {
        existing = null;
      }
      if (existing && ownerProcessState(existing.pid) === "dead") {
        await rm(target, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new PaperflowError("RUN_LOCKED", "Run is locked by a live or unverifiable owner", {
          run_id: runId,
          owner_pid: existing?.pid ?? null,
        });
      }
      await sleep(retryMs);
    }
  }
  try {
    return await operation();
  } finally {
    try {
      const current = decodeOwner(JSON.parse(await readFile(ownerFile, "utf8")) as unknown);
      if (current?.nonce === owner.nonce) await rm(target, { recursive: true, force: true });
    } catch {
      // Never delete a lock whose ownership can no longer be proven.
    }
  }
}
