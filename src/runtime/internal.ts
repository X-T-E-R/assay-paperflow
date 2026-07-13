import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "../errors.js";
import { sha256 } from "../util.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  location: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${location} contains unknown fields`, {
      fields: unknown.sort(),
    });
  }
}

export function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
}

export function stableJson(value: unknown, pretty = false): string {
  return `${JSON.stringify(stableValue(value), null, pretty ? 2 : undefined)}${pretty ? "\n" : ""}`;
}

export function fingerprint(value: unknown): string {
  return `sha256:${sha256(stableJson(value))}`;
}

export function isPortableRelativePath(value: string): boolean {
  if (value === "" || value.includes("\\") || value.startsWith("/") || value.startsWith("~")) {
    return false;
  }
  if (/^[A-Za-z]:/u.test(value) || /^file:/iu.test(value) || /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    return false;
  }
  const parts = value.split("/");
  return !parts.some((part) => part === "" || part === "." || part === "..");
}

export function pathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function identity(value: unknown, location: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${location} must be a portable identity`);
  }
  return value;
}

export function capability(value: unknown, location: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(value)) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${location} must be a capability id`);
  }
  return value;
}

export function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  location: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new PaperflowError(
      "RUNTIME_CONFIG_INVALID",
      `${location} must be one of: ${allowed.join(", ")}`,
    );
  }
  return value as T;
}

export function uniqueStrings(value: unknown, location: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${location} must be an array of strings`);
  }
  const result = value as string[];
  if (new Set(result).size !== result.length) {
    throw new PaperflowError("RUNTIME_CONFIG_INVALID", `${location} must not contain duplicates`);
  }
  return result;
}

export function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type AtomicReplaceFaultPoint =
  | "after-open"
  | "after-write"
  | "after-sync"
  | "after-close"
  | "before-replace"
  | "after-replace";

export interface AtomicReplaceOptions {
  readonly mode?: number;
  readonly temporaryPrefix?: string;
  readonly faultInjection?: (point: AtomicReplaceFaultPoint) => void | Promise<void>;
}

/**
 * The sole temp+sync+close+rename primitive used by runtime journals, pointers,
 * projections and provider local state. It never unlinks or truncates target.
 */
export async function atomicReplaceFile(
  target: string,
  content: Uint8Array | string,
  options: AtomicReplaceOptions = {},
): Promise<void> {
  const absolute = path.resolve(target);
  if (process.platform === "win32" && absolute.startsWith("\\\\")) {
    throw new PaperflowError(
      "ATOMIC_REPLACE_UNSUPPORTED",
      "Atomic replacement is not supported for UNC/network paths",
    );
  }
  const directory = path.dirname(absolute);
  await mkdir(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `${options.temporaryPrefix ?? ".paperflow"}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle;
  let replaced = false;
  try {
    handle = await open(temporary, "wx", options.mode ?? 0o600);
    await options.faultInjection?.("after-open");
    await handle.writeFile(content);
    await options.faultInjection?.("after-write");
    await handle.sync();
    await options.faultInjection?.("after-sync");
    await handle.close();
    handle = undefined;
    await options.faultInjection?.("after-close");
    await options.faultInjection?.("before-replace");
    await rename(temporary, absolute);
    replaced = true;
    await options.faultInjection?.("after-replace");
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    if (!replaced) await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
