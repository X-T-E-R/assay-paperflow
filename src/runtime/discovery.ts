import { constants as fsConstants } from "node:fs";
import {
  access,
  lstat,
  readFile,
  readdir,
  realpath,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { parse } from "yaml";

import { sha256 } from "../util.js";
import { PaperflowError } from "../errors.js";
import { fingerprint, isPortableRelativePath, isRecord, pathInside } from "./internal.js";
import type {
  AdapterKind,
  DiscoveryContext,
  DiscoveryEvidence,
  DispatchModeId,
  HostCapabilitySnapshot,
  HostProviderAdvertisement,
  PackProviderPlan,
  ProviderId,
  RequirementEvidence,
  RuntimeToken,
} from "./types.js";

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_ROOT_ENTRIES = 1024;
const MAX_FINGERPRINT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PROBE_BYTES = 64 * 1024;
const MAX_PROBE_TIMEOUT_MS = 10_000;

function unknownEvidence<T extends string>(id: T, source: string): RequirementEvidence<T> {
  return { id, state: "unknown", source, detail: {} };
}

export function hostSnapshotFingerprint(
  snapshot: Omit<HostCapabilitySnapshot, "fingerprint">,
): string {
  return fingerprint(snapshot);
}

export function standaloneHostSnapshot(): HostCapabilitySnapshot {
  const value = {
    schemaVersion: 1 as const,
    hostId: "paperflow-standalone",
    profileId: "standalone-v1",
    adapters: ["cli"] as const,
    agentDirect: unknownEvidence("agent-direct", "standalone-host"),
    dispatchModeEvidence: [] as readonly RequirementEvidence<DispatchModeId>[],
    runtimeEvidence: [] as readonly RequirementEvidence<RuntimeToken>[],
  };
  return { ...value, fingerprint: hostSnapshotFingerprint(value) };
}

/** Conservative .agents/Codex host profile; runtime/mode facts remain explicit inputs. */
export function agentsCodexHostSnapshot(
  evidence: {
    readonly agentDirect?: RequirementEvidence<"agent-direct">;
    readonly dispatchModeEvidence?: readonly RequirementEvidence<DispatchModeId>[];
    readonly runtimeEvidence?: readonly RequirementEvidence<RuntimeToken>[];
  } = {},
): HostCapabilitySnapshot {
  const value = {
    schemaVersion: 1 as const,
    hostId: "agents-codex",
    profileId: "agents-codex-v1",
    adapters: ["agent-skill", "cli"] as const,
    agentDirect:
      evidence.agentDirect ?? unknownEvidence("agent-direct", "agents-codex-host"),
    dispatchModeEvidence: evidence.dispatchModeEvidence ?? [],
    runtimeEvidence: evidence.runtimeEvidence ?? [],
  };
  return { ...value, fingerprint: hostSnapshotFingerprint(value) };
}

export function validateHostSnapshot(snapshot: HostCapabilitySnapshot): void {
  if (!snapshot || snapshot.schemaVersion !== 1) {
    throw new PaperflowError("HOST_SNAPSHOT_UNSUPPORTED", "Unsupported host snapshot schema");
  }
  if (
    typeof snapshot.hostId !== "string" ||
    snapshot.hostId === "" ||
    typeof snapshot.profileId !== "string" ||
    snapshot.profileId === "" ||
    typeof snapshot.fingerprint !== "string"
  ) {
    throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Host snapshot identity is invalid");
  }
  if (
    !Array.isArray(snapshot.adapters) ||
    new Set(snapshot.adapters).size !== snapshot.adapters.length ||
    snapshot.adapters.some((adapter) => adapter !== "agent-skill" && adapter !== "cli")
  ) {
    throw new PaperflowError("HOST_SNAPSHOT_UNSUPPORTED", "Unsupported host adapter kind");
  }
  const evidenceValid = (entry: unknown): entry is RequirementEvidence =>
    isRecord(entry) &&
    typeof entry.id === "string" &&
    (entry.state === "available" || entry.state === "missing" || entry.state === "unknown") &&
    typeof entry.source === "string" &&
    isRecord(entry.detail);
  if (
    !evidenceValid(snapshot.agentDirect) ||
    snapshot.agentDirect.id !== "agent-direct" ||
    !Array.isArray(snapshot.dispatchModeEvidence) ||
    !snapshot.dispatchModeEvidence.every(evidenceValid) ||
    !Array.isArray(snapshot.runtimeEvidence) ||
    !snapshot.runtimeEvidence.every(evidenceValid)
  ) {
    throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Host snapshot evidence is invalid");
  }
  for (const [label, values] of [
    ["dispatch mode", snapshot.dispatchModeEvidence],
    ["runtime", snapshot.runtimeEvidence],
  ] as const) {
    const ids = values.map((entry) => entry.id);
    if (new Set(ids).size !== ids.length) {
      throw new PaperflowError(
        "HOST_SNAPSHOT_INVALID",
        `Host snapshot contains duplicate ${label} evidence`,
      );
    }
  }
  const { fingerprint: claimed, ...content } = snapshot;
  if (hostSnapshotFingerprint(content) !== claimed) {
    throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Host snapshot fingerprint mismatch");
  }
}

/** Production roots. Tests should always pass explicit disposable roots instead. */
export function standardSkillRoots(workspaceRoot: string): readonly { path: string; source: string }[] {
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME ?? path.join(home, ".codex");
  return [
    { path: path.join(workspaceRoot, ".agents", "skills"), source: "workspace-agents-skills" },
    { path: path.join(workspaceRoot, ".codex", "skills"), source: "workspace-codex-skills" },
    { path: path.join(home, ".agents", "skills"), source: "user-agents-skills" },
    { path: path.join(codexHome, "skills"), source: "user-codex-skills" },
  ];
}

function evidenceFor<T extends string>(
  id: T,
  values: readonly RequirementEvidence<T>[],
  source: string,
): RequirementEvidence<T> {
  return values.find((item) => item.id === id) ?? unknownEvidence(id, source);
}

function parseFrontmatter(raw: string): Record<string, unknown> | null {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) return null;
  const normalized = raw.replace(/\r\n/gu, "\n");
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) return null;
  const value = parse(normalized.slice(4, end)) as unknown;
  return isRecord(value) ? value : null;
}

async function boundedRead(file: string, max: number): Promise<Buffer> {
  const info = await stat(file);
  if (!info.isFile() || info.size > max) throw new Error(`File exceeds ${max} byte limit`);
  return readFile(file);
}

interface SkillCandidate {
  providerId: string;
  source: string;
  entry: string;
  realRoot?: string;
  version?: string;
  fingerprint?: string;
  reason: DiscoveryEvidence["reasonCode"];
  detail: Record<string, unknown>;
}

async function inspectSkillEntry(
  entry: string,
  source: string,
  requested: ReadonlySet<string>,
  advertisements: readonly HostProviderAdvertisement[],
): Promise<SkillCandidate | null> {
  let entryInfo;
  try {
    entryInfo = await lstat(entry);
  } catch {
    return null;
  }
  const basename = path.basename(entry);
  let root: string;
  try {
    root = await realpath(entry);
  } catch (error) {
    return requested.has(basename)
      ? {
          providerId: basename,
          source,
          entry,
          reason: "PROVIDER_LINK_BROKEN",
          detail: { entryKind: entryInfo.isSymbolicLink() ? "link" : "unknown", cause: String(error) },
        }
      : null;
  }
  let rootInfo;
  try {
    rootInfo = await stat(root);
  } catch {
    return null;
  }
  if (!rootInfo.isDirectory()) return null;
  const skillFile = path.join(root, "SKILL.md");
  let skillBytes: Buffer;
  try {
    skillBytes = await boundedRead(skillFile, MAX_SKILL_BYTES);
  } catch (error) {
    return requested.has(basename)
      ? {
          providerId: basename,
          source,
          entry,
          realRoot: root,
          reason: "PROVIDER_METADATA_INVALID",
          detail: { cause: String(error) },
        }
      : null;
  }
  let frontmatter: Record<string, unknown> | null;
  try {
    frontmatter = parseFrontmatter(skillBytes.toString("utf8"));
  } catch (error) {
    frontmatter = null;
  }
  const name = frontmatter?.name;
  if (typeof name !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(name)) {
    return requested.has(basename)
      ? {
          providerId: basename,
          source,
          entry,
          realRoot: root,
          reason: "PROVIDER_METADATA_INVALID",
          detail: { problem: "SKILL.md frontmatter requires a portable name" },
        }
      : null;
  }
  if (requested.has(basename) && name !== basename) {
    return {
      providerId: basename,
      source,
      entry,
      realRoot: root,
      reason: "PROVIDER_IDENTITY_MISMATCH",
      detail: { entryName: basename, declaredName: name },
    };
  }
  if (!requested.has(name)) return null;

  const chunks: Buffer[] = [Buffer.from("SKILL.md\0"), skillBytes];
  let version = frontmatter && typeof frontmatter.version === "string" ? frontmatter.version : undefined;
  const systemFile = path.join(root, "system.yaml");
  try {
    const bytes = await boundedRead(systemFile, MAX_SKILL_BYTES);
    chunks.push(Buffer.from("\0system.yaml\0"), bytes);
    if (!version) {
      const system = parse(bytes.toString("utf8")) as unknown;
      if (isRecord(system) && typeof system.version === "string") version = system.version;
    }
  } catch {
    // system.yaml is optional; absence does not weaken the activation-contract fingerprint.
  }

  const ads = advertisements.filter((ad) => ad.providerId === name && ad.adapter === "agent-skill");
  for (const file of [...new Set(ads.flatMap((ad) => [...(ad.fingerprintFiles ?? [])]))].sort()) {
    if (!isPortableRelativePath(file)) {
      return { providerId: name, source, entry, realRoot: root, reason: "PROVIDER_METADATA_INVALID", detail: { problem: "unsafe fingerprint file" } };
    }
    const candidate = path.resolve(root, file);
    try {
      const resolved = await realpath(candidate);
      if (!pathInside(root, resolved)) throw new Error("fingerprint file escapes provider root");
      const bytes = await boundedRead(resolved, MAX_FINGERPRINT_FILE_BYTES);
      chunks.push(Buffer.from(`\0${file}\0`), bytes);
    } catch (error) {
      return { providerId: name, source, entry, realRoot: root, reason: "PROVIDER_METADATA_INVALID", detail: { problem: String(error) } };
    }
  }
  return {
    providerId: name,
    source,
    entry,
    realRoot: root,
    ...(version === undefined ? {} : { version }),
    fingerprint: `sha256:${sha256(Buffer.concat(chunks))}`,
    reason: basename === name ? "PROVIDER_AVAILABLE" : "PROVIDER_IDENTITY_MISMATCH",
    detail: { entryName: basename, link: entryInfo.isSymbolicLink() },
  };
}

async function discoverAgentSkills(
  providers: readonly ProviderId[],
  context: DiscoveryContext,
): Promise<DiscoveryEvidence[]> {
  const requested = new Set(providers);
  const candidates: SkillCandidate[] = [];
  for (const root of [...context.skillRoots].sort((a, b) => a.source.localeCompare(b.source) || a.path.localeCompare(b.path))) {
    let entries;
    try {
      entries = await readdir(root.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_ROOT_ENTRIES)) {
      const candidate = await inspectSkillEntry(
        path.join(root.path, entry.name),
        root.source,
        requested,
        context.advertisements ?? [],
      );
      if (candidate) candidates.push(candidate);
    }
  }

  const result: DiscoveryEvidence[] = [];
  for (const providerId of providers) {
    const matches = candidates.filter((item) => item.providerId === providerId);
    const valid = matches.filter((item) => item.fingerprint && item.realRoot);
    const distinct = new Map<string, SkillCandidate>();
    for (const item of valid) distinct.set(`${item.realRoot}\0${item.fingerprint}`, item);
    const advertisement = (context.advertisements ?? []).find(
      (ad) => ad.providerId === providerId && ad.adapter === "agent-skill",
    );
    const common = {
      providerId,
      adapter: "agent-skill" as const,
      dispatchModeEvidence: context.host.dispatchModeEvidence,
      runtimeEvidence: context.host.runtimeEvidence,
    };
    if (distinct.size > 1) {
      result.push({
        ...common,
        availability: "ambiguous",
        source: "skill-roots",
        reasonCode: "PROVIDER_IDENTITY_AMBIGUOUS",
        detail: { installations: [...distinct.values()].map((item) => ({ source: item.source, root: item.realRoot })) },
      });
      continue;
    }
    const selected = [...distinct.values()][0];
    if (selected?.realRoot && selected.fingerprint) {
      const callable = context.host.adapters.includes("agent-skill");
      result.push({
        ...common,
        availability: callable ? "available" : "unknown",
        source: selected.source,
        locator: { kind: "realpath", value: selected.realRoot },
        ...(selected.version === undefined ? {} : { version: selected.version }),
        fingerprint: selected.fingerprint,
        reasonCode: callable ? "PROVIDER_AVAILABLE" : "PROVIDER_AVAILABILITY_UNKNOWN",
        detail: {
          aliases: valid.map((item) => ({ entry: item.entry, source: item.source })),
          ...(advertisement?.capabilityIds === undefined ? {} : { capabilityIds: advertisement.capabilityIds }),
        },
      });
      continue;
    }
    const failure = matches.sort((a, b) => a.source.localeCompare(b.source))[0];
    result.push({
      ...common,
      availability: "missing",
      source: failure?.source ?? "skill-roots",
      reasonCode: failure?.reason ?? "PROVIDER_NOT_FOUND",
      detail: failure?.detail ?? {},
    });
  }
  return result;
}

function executableCandidates(command: string, platform: NodeJS.Platform, pathExt: string): string[] {
  if (platform !== "win32") return [command];
  const hasExtension = path.extname(command) !== "";
  if (hasExtension) return [command];
  return pathExt
    .split(";")
    .filter(Boolean)
    .map((extension) => `${command}${extension.toLowerCase()}`);
}

export async function findExecutable(
  command: string,
  options: { pathValue?: string; pathExt?: string; platform?: NodeJS.Platform } = {},
): Promise<string | null> {
  if (!/^[A-Za-z0-9._-]+$/u.test(command)) return null;
  const platform = options.platform ?? process.platform;
  const separator = platform === "win32" ? ";" : path.delimiter;
  const directories = (options.pathValue ?? process.env.PATH ?? "").split(separator).filter(Boolean);
  const candidates = executableCandidates(
    command,
    platform,
    options.pathExt ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
  );
  for (const directory of directories) {
    for (const name of candidates) {
      const candidate = path.resolve(directory, name);
      try {
        await access(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        const info = await stat(candidate);
        if (info.isFile()) return candidate;
      } catch {
        // Try the next deterministic candidate.
      }
    }
  }
  return null;
}

async function executableFingerprint(file: string, argvPrefix: readonly string[]): Promise<string> {
  const info = await stat(file);
  const executableIdentity =
    info.size <= 16 * 1024 * 1024
      ? `sha256:${sha256(await readFile(file))}`
      : fingerprint({ path: await realpath(file), size: info.size, mtimeMs: info.mtimeMs });
  const entrypoints: Array<{ argument: string; fingerprint: string }> = [];
  for (const argument of argvPrefix) {
    if (!path.isAbsolute(argument)) continue;
    try {
      const bytes = await boundedRead(argument, MAX_FINGERPRINT_FILE_BYTES);
      entrypoints.push({ argument, fingerprint: `sha256:${sha256(bytes)}` });
    } catch {
      // Non-file argv values remain invocation metadata but are not content inputs.
    }
  }
  return fingerprint({ executable: executableIdentity, argvPrefix, entrypoints });
}

async function probeCommand(
  executable: string,
  argvPrefix: readonly string[],
  advertisement: HostProviderAdvertisement,
): Promise<{ reason: DiscoveryEvidence["reasonCode"]; version?: string; detail: Record<string, unknown> }> {
  const probe = advertisement.probe;
  if (!probe) return { reason: "PROVIDER_AVAILABLE", detail: {} };
  const timeoutMs = Math.min(Math.max(probe.timeoutMs ?? 2_000, 1), MAX_PROBE_TIMEOUT_MS);
  return new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let limited = false;
    let timedOut = false;
    const allowedEnvironment = [
      "PATH",
      "PATHEXT",
      "SystemRoot",
      "WINDIR",
      "HOME",
      "USERPROFILE",
      "TEMP",
      "TMP",
    ];
    const environment = Object.fromEntries(
      allowedEnvironment.flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key] as string]],
      ),
    );
    const child = spawn(executable, [...argvPrefix, ...probe.args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...environment, LANG: "C", LC_ALL: "C", NO_COLOR: "1" },
      windowsHide: true,
    });
    const append = (current: Buffer, chunk: Buffer): Buffer => {
      const remaining = MAX_PROBE_BYTES - current.length;
      if (remaining <= 0) {
        limited = true;
        return current;
      }
      if (chunk.length > remaining) limited = true;
      return Buffer.concat([current, chunk.subarray(0, remaining)]);
    };
    child.stdout?.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ reason: "PROVIDER_PROBE_FAILED", detail: { cause: error.message } });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ reason: "PROVIDER_PROBE_TIMEOUT", detail: { timeoutMs } });
      if (limited) return resolve({ reason: "PROVIDER_PROBE_OUTPUT_LIMIT", detail: { limit: MAX_PROBE_BYTES } });
      if (code !== 0) return resolve({ reason: "PROVIDER_PROBE_FAILED", detail: { exitCode: code } });
      const output = `${stdout.toString("utf8")}\n${stderr.toString("utf8")}`.trim();
      if (!probe.versionPattern) return resolve({ reason: "PROVIDER_AVAILABLE", detail: {} });
      try {
        const match = new RegExp(probe.versionPattern, "u").exec(output);
        if (!match) return resolve({ reason: "PROVIDER_VERSION_MISMATCH", detail: { problem: "version output did not match trusted parser" } });
        return resolve({ reason: "PROVIDER_AVAILABLE", ...(match[1] ? { version: match[1] } : {}), detail: {} });
      } catch {
        return resolve({ reason: "PROVIDER_PROBE_FAILED", detail: { problem: "invalid trusted version parser" } });
      }
    });
  });
}

async function discoverCli(
  providers: readonly ProviderId[],
  context: DiscoveryContext,
): Promise<DiscoveryEvidence[]> {
  const result: DiscoveryEvidence[] = [];
  for (const providerId of providers) {
    const advertisement = (context.advertisements ?? []).find(
      (ad) => ad.providerId === providerId && ad.adapter === "cli",
    );
    const command = advertisement?.command ?? providerId;
    let argvPrefix = advertisement?.argvPrefix ?? [];
    const common = {
      providerId,
      adapter: "cli" as const,
      dispatchModeEvidence: context.host.dispatchModeEvidence,
      runtimeEvidence: context.host.runtimeEvidence,
    };
    if (advertisement) {
      try {
        if (argvPrefix.some((argument) => path.isAbsolute(argument) || argument.includes("\0"))) {
          throw new Error("trusted argvPrefix must contain fixed non-path arguments");
        }
        if (advertisement.entrypoint) {
          if (!isPortableRelativePath(advertisement.entrypoint.relativePath)) {
            throw new Error("trusted entrypoint path is unsafe");
          }
          const entrypointRoot = await realpath(advertisement.entrypoint.root);
          const entrypoint = await realpath(
            path.resolve(entrypointRoot, advertisement.entrypoint.relativePath),
          );
          if (!pathInside(entrypointRoot, entrypoint)) {
            throw new Error("trusted entrypoint escapes its provider root");
          }
          await boundedRead(entrypoint, MAX_FINGERPRINT_FILE_BYTES);
          argvPrefix = [entrypoint, ...argvPrefix];
        }
      } catch (error) {
        result.push({
          ...common,
          availability: "missing",
          source: "host-advertisement",
          reasonCode: "PROVIDER_METADATA_INVALID",
          detail: { problem: String(error) },
        });
        continue;
      }
    }
    const executable = await findExecutable(command, {
      ...(context.pathValue === undefined ? {} : { pathValue: context.pathValue }),
      ...(context.pathExt === undefined ? {} : { pathExt: context.pathExt }),
      ...(context.platform === undefined ? {} : { platform: context.platform }),
    });
    if (!executable) {
      result.push({ ...common, availability: "missing", source: "path", reasonCode: "PROVIDER_NOT_FOUND", detail: { command } });
      continue;
    }
    const platform = context.platform ?? process.platform;
    if (platform === "win32" && [".bat", ".cmd"].includes(path.extname(executable).toLowerCase())) {
      result.push({
        ...common,
        availability: "missing",
        source: advertisement ? "host-advertisement" : "provider-identity-command",
        reasonCode: "PROVIDER_METADATA_INVALID",
        detail: { problem: "shell wrapper cannot be invoked with shell disabled" },
      });
      continue;
    }
    const probe = advertisement
      ? await probeCommand(executable, argvPrefix, advertisement)
      : { reason: "PROVIDER_AVAILABLE" as const, detail: {} };
    const callable = context.host.adapters.includes("cli");
    const available = probe.reason === "PROVIDER_AVAILABLE" && callable;
    result.push({
      ...common,
      availability: available ? "available" : probe.reason === "PROVIDER_AVAILABLE" ? "unknown" : "missing",
      source: advertisement ? "host-advertisement" : "provider-identity-command",
      locator: { kind: "executable", executable: await realpath(executable), argvPrefix: [...argvPrefix] },
      ...(probe.version === undefined ? {} : { version: probe.version }),
      fingerprint: await executableFingerprint(executable, argvPrefix),
      reasonCode: probe.reason === "PROVIDER_AVAILABLE" && !callable ? "PROVIDER_AVAILABILITY_UNKNOWN" : probe.reason,
      detail: {
        ...probe.detail,
        ...(advertisement?.capabilityIds === undefined ? {} : { capabilityIds: advertisement.capabilityIds }),
      },
    });
  }
  return result;
}

/** Discover only provider identities nominated by the normalized pack. */
export async function discoverProviders(
  plan: PackProviderPlan,
  context: DiscoveryContext,
): Promise<readonly DiscoveryEvidence[]> {
  validateHostSnapshot(context.host);
  validateDiscoveryContext(context);
  const providers = [...new Set(plan.requirements.flatMap((requirement) => [
    ...requirement.providers.preferred,
    ...requirement.providers.alternatives,
  ]))].sort();
  const evidence = [
    ...(await discoverAgentSkills(providers, context)),
    ...(await discoverCli(providers, context)),
  ];
  return evidence.sort(
    (a, b) => a.providerId.localeCompare(b.providerId) || a.adapter.localeCompare(b.adapter),
  );
}

function validateDiscoveryContext(context: DiscoveryContext): void {
  const advertisements = context.advertisements ?? [];
  const keys = new Set<string>();
  for (const root of context.skillRoots) {
    if (typeof root.path !== "string" || root.path === "" || typeof root.source !== "string" || root.source === "") {
      throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Skill root advertisements require path and source");
    }
  }
  for (const advertisement of advertisements) {
    if (
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(advertisement.providerId) ||
      (advertisement.adapter !== "agent-skill" && advertisement.adapter !== "cli")
    ) {
      throw new PaperflowError("HOST_SNAPSHOT_UNSUPPORTED", "Host provider advertisement is invalid");
    }
    const key = `${advertisement.providerId}\0${advertisement.adapter}`;
    if (keys.has(key)) {
      throw new PaperflowError(
        "HOST_SNAPSHOT_INVALID",
        `Duplicate host provider advertisement: ${advertisement.providerId}/${advertisement.adapter}`,
      );
    }
    keys.add(key);
    if (
      advertisement.capabilityIds !== undefined &&
      (new Set(advertisement.capabilityIds).size !== advertisement.capabilityIds.length ||
        advertisement.capabilityIds.some(
          (id) => !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/u.test(id),
        ))
    ) {
      throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Host capability advertisements are invalid");
    }
    if (advertisement.command !== undefined && !/^[A-Za-z0-9._-]+$/u.test(advertisement.command)) {
      throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Advertised CLI command must be a bare name");
    }
    for (const values of [
      advertisement.argvPrefix,
      advertisement.probe?.args,
      advertisement.fingerprintFiles,
    ]) {
      if (values !== undefined && values.some((value) => typeof value !== "string" || value.includes("\0"))) {
        throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Host provider argv/path metadata is invalid");
      }
    }
    if (
      advertisement.probe?.timeoutMs !== undefined &&
      (!Number.isFinite(advertisement.probe.timeoutMs) || advertisement.probe.timeoutMs <= 0)
    ) {
      throw new PaperflowError("HOST_SNAPSHOT_INVALID", "Host provider probe timeout is invalid");
    }
  }
}

export function discoveryEvidenceForRequirement(
  evidence: DiscoveryEvidence,
  capabilityId: string,
): DiscoveryEvidence {
  const capabilityIds = evidence.detail.capabilityIds;
  if (Array.isArray(capabilityIds) && !capabilityIds.includes(capabilityId)) {
    return {
      ...evidence,
      availability: "missing",
      reasonCode: "PROVIDER_CAPABILITY_MISMATCH",
      detail: { ...evidence.detail, requestedCapability: capabilityId },
    };
  }
  return evidence;
}

export function lookupModeEvidence(
  host: HostCapabilitySnapshot,
  id: DispatchModeId,
): RequirementEvidence<DispatchModeId> {
  return evidenceFor(id, host.dispatchModeEvidence, `host:${host.profileId}`);
}

export function lookupRuntimeEvidence(
  host: HostCapabilitySnapshot,
  id: RuntimeToken,
): RequirementEvidence<RuntimeToken> {
  return evidenceFor(id, host.runtimeEvidence, `host:${host.profileId}`);
}
