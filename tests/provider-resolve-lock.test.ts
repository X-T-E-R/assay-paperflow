import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { hostSnapshotFingerprint } from "../src/runtime/discovery.js";
import {
  createPostStartReboundRequest,
  readProviderLock,
  resolutionPlanFingerprint,
  validatePostStartReboundCandidate,
  validateProviderLock,
  writeProviderLockAtomic,
} from "../src/runtime/lock.js";
import {
  classifyProviderFailure,
  createAgentDirectUseHandoff,
  resolveProviders,
} from "../src/runtime/resolve.js";
import type {
  AdapterKind,
  DiscoveryEvidence,
  HostCapabilitySnapshot,
  PackProviderPlan,
  RequirementEvidence,
  RuntimeConfig,
  RuntimeToken,
} from "../src/runtime/types.js";
import { createWorkspace } from "./helpers.js";
import { fixturePath } from "./test-environment.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fact<T extends string>(id: T, state: RequirementEvidence<T>["state"] = "available"): RequirementEvidence<T> {
  return { id, state, source: "test", detail: {} };
}

function host(overrides: Partial<HostCapabilitySnapshot> = {}): HostCapabilitySnapshot {
  const value = {
    schemaVersion: 1 as const,
    hostId: "test-host",
    profileId: "test-v1",
    adapters: ["agent-skill", "cli"] as readonly AdapterKind[],
    agentDirect: fact("agent-direct"),
    dispatchModeEvidence: [fact("worker")],
    runtimeEvidence: [fact("runtime.filesystem" as RuntimeToken), fact("runtime.worker" as RuntimeToken)],
    ...overrides,
  };
  const { fingerprint: _ignored, ...content } = value as typeof value & { fingerprint?: string };
  return { ...content, fingerprint: hostSnapshotFingerprint(content) };
}

function plan(fallback: "block" | "agent-direct" = "agent-direct"): PackProviderPlan {
  return {
    normalizedSchemaVersion: 1,
    pack: {
      id: "fixture-pack",
      version: "1.0.0",
      fingerprint: `sha256:${"a".repeat(64)}`,
      descriptorSchema: "ai4s.workflow-pack/v1",
      providerRegistrySchemaVersion: 4,
      paperflowPackApi: { min: 1, max: 1 },
    },
    requirements: [
      {
        slotId: "test-slot",
        slotScope: "cross",
        capabilityId: "test.capability",
        declarationStatus: "bound",
        providers: { preferred: ["provider-one"], alternatives: ["provider-two"] },
        fallback,
        dispatch: {
          order: 1,
          requirement: "required",
          when: { id: "natural.language.is-not-evaluated", description: "must never be parsed" },
          mode: { id: "worker", requirement: "required" },
          runtime: { required: ["runtime.filesystem"], preferred: ["runtime.worker"] },
        },
      },
    ],
  };
}

function config(binding: Record<string, unknown> = {}): RuntimeConfig {
  return {
    schema: 1,
    pack: { id: "fixture-pack", version: "1.0.0" },
    policy: { autonomy: "standard", evidence: "publication", observability: "compact" },
    bindings: {
      "test.capability": {
        disable: [],
        onUnavailable: "inherit",
        agentDirect: "deny",
        ...binding,
      },
    },
    fingerprint: `sha256:${"c".repeat(64)}`,
  } as RuntimeConfig;
}

function evidence(
  providerId: string,
  adapter: AdapterKind,
  options: { available?: boolean; required?: RequirementEvidence<RuntimeToken>[] } = {},
): DiscoveryEvidence {
  return {
    providerId,
    adapter,
    availability: options.available === false ? "missing" : "available",
    source: "fixture",
    locator:
      adapter === "agent-skill"
        ? { kind: "realpath", value: path.resolve(providerId) }
        : { kind: "executable", executable: process.execPath, argvPrefix: [] },
    fingerprint: `sha256:${createHash("sha256").update(`${providerId}/${adapter}`).digest("hex")}`,
    dispatchModeEvidence: [fact("worker")],
    runtimeEvidence: options.required ?? [fact("runtime.filesystem"), fact("runtime.worker")],
    reasonCode: options.available === false ? "PROVIDER_NOT_FOUND" : "PROVIDER_AVAILABLE",
    detail: {},
  };
}

describe("provider resolver", () => {
  it("rejects config/pack mismatch, invalid adapter order, and duplicate discovery evidence", () => {
    const currentHost = host();
    const duplicate = evidence("provider-one", "agent-skill");
    expect(() =>
      resolveProviders(plan(), { ...config(), pack: { id: "other-pack", version: "1.0.0" } }, [], {
        selectedSlots: ["test-slot"],
        host: currentHost,
      }),
    ).toThrow(/loaded pack/u);
    expect(() =>
      resolveProviders(plan(), config(), [], {
        selectedSlots: ["test-slot"],
        host: currentHost,
        adapterOrder: ["cli", "cli"],
      }),
    ).toThrow(/unique adapters/u);
    expect(() =>
      resolveProviders(plan(), config(), [duplicate, duplicate], {
        selectedSlots: ["test-slot"],
        host: currentHost,
      }),
    ).toThrow(/Duplicate discovery evidence/u);
  });

  it("preserves provider order, tries alternatives, and records stable reasons", () => {
    const currentHost = host();
    const result = resolveProviders(
      plan(),
      config(),
      [
        evidence("provider-one", "agent-skill", { available: false }),
        evidence("provider-one", "cli", { available: false }),
        evidence("provider-two", "agent-skill"),
      ],
      { selectedSlots: ["test-slot"], host: currentHost },
    );
    expect(result.requirements[0]).toMatchObject({
      slotScope: "cross",
      status: "resolved",
      selectionReason: "PACK_ALTERNATIVE",
      selected: { providerId: "provider-two", adapter: "agent-skill" },
    });
    expect(result.requirements[0]?.attempts.map((item) => item.reasonCode)).toEqual([
      "PROVIDER_NOT_FOUND",
      "PROVIDER_NOT_FOUND",
      "PROVIDER_AVAILABLE",
    ]);
  });

  it("supports project promotion/pin and degrades rather than score-reordering preferred facts", () => {
    const currentHost = host();
    const result = resolveProviders(
      plan(),
      config({ prefer: "provider-two", adapter: "cli", alternatives: [] }),
      [
        evidence("provider-two", "cli", {
          required: [fact("runtime.filesystem"), fact("runtime.worker", "unknown")],
        }),
        evidence("provider-one", "agent-skill"),
      ],
      { selectedCapabilities: ["test.capability"], host: currentHost },
    );
    expect(result.requirements[0]).toMatchObject({
      status: "degraded",
      selectionReason: "PROJECT_PREFERRED",
      selected: { providerId: "provider-two", adapter: "cli" },
    });
  });

  it("returns authorized agent-direct only as a fallback decision", () => {
    const currentHost = host();
    const result = resolveProviders(
      plan(),
      config({ disable: ["provider-one", "provider-two"], agentDirect: "allow" }),
      [],
      { selectedSlots: ["test-slot"], host: currentHost },
    );
    expect(result.requirements[0]).toMatchObject({
      status: "fallback-authorized",
      fallback: { kind: "agent-direct", status: "authorized" },
    });
    expect(result.requirements[0]?.selected).toBeUndefined();
    expect(
      createAgentDirectUseHandoff(result.requirements[0]!, "run-owner", "providers exhausted"),
    ).toEqual({
      kind: "agent-direct-use",
      slotId: "test-slot",
      capabilityId: "test.capability",
      authorizedBy: "run-owner",
      reason: "providers exhausted",
    });
  });

  it("keeps pack block monotone", () => {
    const currentHost = host();
    const result = resolveProviders(plan("block"), config(), [], {
      selectedSlots: ["test-slot"],
      host: currentHost,
    });
    expect(result.requirements[0]).toMatchObject({
      status: "blocked",
      blockingCode: "PROVIDER_BLOCKED",
    });
    expect(result.requirements[0]?.fallback).toBeUndefined();
  });

  it("rejects host-advertised capability mismatch and required unknown evidence", () => {
    const currentHost = host();
    const mismatched = {
      ...evidence("provider-one", "agent-skill"),
      detail: { capabilityIds: ["another.capability"] },
    };
    const unknownRuntime = evidence("provider-two", "agent-skill", {
      required: [fact("runtime.filesystem", "unknown"), fact("runtime.worker")],
    });
    const result = resolveProviders(plan("block"), config(), [mismatched, unknownRuntime], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["agent-skill"],
    });
    expect(result.requirements[0]?.attempts.map((item) => item.reasonCode)).toEqual([
      "PROVIDER_CAPABILITY_MISMATCH",
      "RUNTIME_REQUIRED_UNKNOWN",
    ]);
    expect(result.requirements[0]?.status).toBe("blocked");
  });

  it("separates pre-start, post-start, and gate failure boundaries", () => {
    expect(classifyProviderFailure("PROVIDER_START_FAILED")).toMatchObject({
      automaticAlternativeAllowed: true,
      eventEligible: "none",
    });
    expect(classifyProviderFailure("PROVIDER_EXECUTION_FAILED")).toMatchObject({
      automaticAlternativeAllowed: false,
      eventEligible: "post-start-rebound",
    });
    expect(classifyProviderFailure("GATE_FAILED")).toMatchObject({
      automaticAlternativeAllowed: false,
      agentDirectAllowed: false,
    });
  });
});

describe("machine-local provider lock", () => {
  it("retains compatible bindings when slots are resolved sequentially", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const base = plan("block");
    const secondRequirement = {
      ...base.requirements[0]!,
      slotId: "second-slot",
      capabilityId: "second.capability",
    };
    const multiPlan = { ...base, requirements: [...base.requirements, secondRequirement] };
    const multiConfig = {
      ...config(),
      bindings: {
        ...config().bindings,
        "second.capability": { disable: [], onUnavailable: "inherit" as const, agentDirect: "deny" as const },
      },
    };
    const currentHost = host();
    const discovered = [evidence("provider-one", "cli")];
    const first = resolveProviders(multiPlan, multiConfig, discovered, {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    const second = resolveProviders(multiPlan, multiConfig, discovered, {
      selectedSlots: ["second-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    await writeProviderLockAtomic(root, first, { mode: "pre-start" });
    await expect(writeProviderLockAtomic(root, second, { mode: "pre-start" })).resolves.toMatchObject({
      changed: true,
    });
    expect(Object.keys((await readProviderLock(root))?.slots ?? {})).toEqual([
      "second-slot",
      "test-slot",
    ]);
  });

  it("writes atomically, is byte/mtime stable on semantic no-op, and excludes agent-direct", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const resolution = resolveProviders(
      plan(),
      config({ disable: ["provider-one", "provider-two"], agentDirect: "allow" }),
      [],
      { selectedSlots: ["test-slot"], host: currentHost },
    );
    const first = await writeProviderLockAtomic(root, resolution, {
      mode: "pre-start",
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    const before = await stat(first.file);
    const bytes = await readFile(first.file, "utf8");
    expect(bytes).not.toContain("agent-direct");
    const second = await writeProviderLockAtomic(root, resolution, {
      mode: "pre-start",
      now: new Date("2027-01-01T00:00:00.000Z"),
    });
    const after = await stat(first.file);
    expect(second.changed).toBe(false);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect((await readProviderLock(root))?.slots["test-slot"]?.selected).toBeUndefined();
  });

  it("refuses post-start binding changes without a rebound authorization", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const one = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    await writeProviderLockAtomic(root, one, { mode: "pre-start" });
    const two = resolveProviders(
      plan(),
      config({ prefer: "provider-two", alternatives: [] }),
      [evidence("provider-two", "cli")],
      { selectedSlots: ["test-slot"], host: currentHost, adapterOrder: ["cli"] },
    );
    await expect(
      writeProviderLockAtomic(root, two, { mode: "post-start" }),
    ).rejects.toMatchObject({ code: "PROVIDER_REBOUND_REQUIRED" });
  });

  it("does not treat a missing rebuildable lock as post-start authority", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const proposed = resolveProviders(
      plan(),
      config({ prefer: "provider-two", alternatives: [] }),
      [evidence("provider-two", "cli")],
      { selectedSlots: ["test-slot"], host: currentHost, adapterOrder: ["cli"] },
    );
    await expect(
      writeProviderLockAtomic(root, proposed, { mode: "post-start" }),
    ).rejects.toMatchObject({ code: "PROVIDER_REBOUND_REQUIRED" });
    expect(await readProviderLock(root)).toBeNull();
  });

  it("explicit refresh atomically replaces an existing binding", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const one = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    await writeProviderLockAtomic(root, one, { mode: "pre-start" });
    const two = resolveProviders(
      plan(),
      config({ prefer: "provider-two", alternatives: [] }),
      [evidence("provider-two", "cli")],
      { selectedSlots: ["test-slot"], host: currentHost, adapterOrder: ["cli"] },
    );
    const refreshed = await writeProviderLockAtomic(root, two, { mode: "pre-start", refresh: true });
    expect(refreshed.changed).toBe(true);
    expect((await readProviderLock(root))?.slots["test-slot"]?.selected?.providerId).toBe(
      "provider-two",
    );
  });

  it("accepts only an exact typed post-start rebound handoff", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const one = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    await writeProviderLockAtomic(root, one, { mode: "pre-start" });
    const two = resolveProviders(
      plan(),
      config({ prefer: "provider-two", alternatives: [] }),
      [evidence("provider-two", "cli")],
      { selectedSlots: ["test-slot"], host: currentHost, adapterOrder: ["cli"] },
    );
    const handoff = {
      schema: "paperflow.provider-rebound-grant/v1" as const,
      run_id: "run-00000000-0000-4000-8000-000000000001",
      stage_id: "S0" as const,
      round: 1,
      capability_id: "test.capability",
      started_work_receipt: {
        path: "evidence/runtime/receipts/started-1.json",
        sha256: `sha256:${"a".repeat(64)}`,
      },
      old_provider_id: "provider-one",
      new_provider_id: "provider-two",
      candidate_resolution_fingerprint: resolutionPlanFingerprint(two),
      rebound_revision: { seq: 7, event_id: "evt-00000000-0000-4000-8000-000000000007" },
    };
    expect(createPostStartReboundRequest(two, "test.capability", "provider-one")).toEqual({
      kind: "post-start-rebound-request",
      slotId: "test-slot",
      capabilityId: "test.capability",
      oldProviderId: "provider-one",
      newProviderId: "provider-two",
      resolutionFingerprint: resolutionPlanFingerprint(two),
    });
    await expect(
      validatePostStartReboundCandidate(root, two, "test.capability", "provider-one"),
    ).resolves.toMatchObject({
      capabilityId: "test.capability",
      oldProviderId: "provider-one",
      newProviderId: "provider-two",
    });
    await expect(
      writeProviderLockAtomic(root, two, {
        mode: "post-start",
        refresh: true,
        reboundGrant: {
          ...handoff,
          candidate_resolution_fingerprint: `sha256:${"b".repeat(64)}`,
        },
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_REBOUND_GRANT_INVALID" });
    await expect(
      writeProviderLockAtomic(root, two, {
        mode: "post-start",
        refresh: true,
        reboundGrant: handoff,
      }),
    ).resolves.toMatchObject({ changed: true });
    await expect(
      writeProviderLockAtomic(root, two, {
        mode: "post-start",
        refresh: true,
        reboundGrant: handoff,
      }),
    ).resolves.toMatchObject({ changed: false });
    await expect(
      writeProviderLockAtomic(root, two, {
        mode: "post-start",
        refresh: true,
        reboundGrant: {
          ...handoff,
          candidate_resolution_fingerprint: `sha256:${"b".repeat(64)}`,
        },
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_REBOUND_GRANT_INVALID" });
  });

  it("rejects a rebound candidate that would remove a collateral binding", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const base = plan("block");
    const multiPlan = {
      ...base,
      requirements: [
        ...base.requirements,
        { ...base.requirements[0]!, slotId: "second-slot", capabilityId: "second.capability" },
      ],
    };
    const multiConfig = {
      ...config(),
      bindings: {
        ...config().bindings,
        "second.capability": { disable: [], onUnavailable: "inherit" as const, agentDirect: "deny" as const },
      },
    };
    const currentHost = host();
    const existing = resolveProviders(multiPlan, multiConfig, [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot", "second-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    await writeProviderLockAtomic(root, existing, { mode: "pre-start" });
    const candidate = resolveProviders(
      multiPlan,
      {
        ...multiConfig,
        fingerprint: `sha256:${"d".repeat(64)}`,
        bindings: {
          ...multiConfig.bindings,
          "test.capability": {
            disable: [],
            prefer: "provider-two",
            alternatives: [],
            onUnavailable: "inherit",
            agentDirect: "deny",
          },
        },
      },
      [evidence("provider-two", "cli")],
      { selectedSlots: ["test-slot"], host: currentHost, adapterOrder: ["cli"] },
    );
    const grant = {
      schema: "paperflow.provider-rebound-grant/v1" as const,
      run_id: "run-00000000-0000-4000-8000-000000000001",
      stage_id: "S0" as const,
      round: 1,
      capability_id: "test.capability",
      started_work_receipt: {
        path: "evidence/runtime/receipts/started-1.json",
        sha256: `sha256:${"a".repeat(64)}`,
      },
      old_provider_id: "provider-one",
      new_provider_id: "provider-two",
      candidate_resolution_fingerprint: resolutionPlanFingerprint(candidate),
      rebound_revision: { seq: 7, event_id: "evt-00000000-0000-4000-8000-000000000007" },
    };
    await expect(
      validatePostStartReboundCandidate(root, candidate, "test.capability", "provider-one"),
    ).rejects.toMatchObject({ code: "PROVIDER_SELECTION_INVALID" });
    await expect(
      writeProviderLockAtomic(root, candidate, {
        mode: "post-start",
        refresh: true,
        reboundGrant: grant,
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_REBOUND_GRANT_INVALID" });
    expect(Object.keys((await readProviderLock(root))?.slots ?? {})).toEqual([
      "second-slot",
      "test-slot",
    ]);
  });

  it("detects input, provider fingerprint, version, and locator drift", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const discovered = {
      ...evidence("provider-one", "cli"),
      locator: { kind: "executable" as const, executable: await realpath(process.execPath), argvPrefix: [] },
    };
    const resolution = resolveProviders(plan(), config({ alternatives: [] }), [discovered], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    const written = await writeProviderLockAtomic(root, resolution, { mode: "pre-start" });
    expect(
      await validateProviderLock(
        written.lock,
        resolution.inputFingerprints,
        ["test-slot"],
        [discovered],
      ),
    ).toEqual({ current: true, reasons: [] });
    const packDrift = await validateProviderLock(
      written.lock,
      { ...resolution.inputFingerprints, packFingerprint: "sha256:changed" },
      ["test-slot"],
      [discovered],
    );
    expect(packDrift.reasons).toContain("pack-fingerprint");
    const providerDrift = await validateProviderLock(
      written.lock,
      resolution.inputFingerprints,
      ["test-slot"],
      [
        {
          ...discovered,
          fingerprint: "sha256:changed",
          version: "9.9.9",
          locator: { kind: "executable", executable: await realpath(fixturePath("fake-validator.mjs")), argvPrefix: [] },
        },
      ],
    );
    expect(providerDrift.reasons).toEqual(
      expect.arrayContaining([
        "fingerprint:test-slot",
        "version:test-slot",
        "locator:test-slot",
      ]),
    );
  });

  it("rejects unknown lock fields instead of treating them as valid local authority", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const resolution = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    const written = await writeProviderLockAtomic(root, resolution, { mode: "pre-start" });
    const raw = JSON.parse(await readFile(written.file, "utf8")) as Record<string, unknown>;
    raw.unexpected = "must-not-be-ignored";
    await writeFile(written.file, JSON.stringify(raw), "utf8");
    await expect(readProviderLock(root)).rejects.toMatchObject({ code: "PROVIDER_LOCK_INVALID" });
  });

  it("does not persist raw host-evidence detail values", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const discovered = evidence("provider-one", "cli", {
      required: [
        fact("runtime.filesystem"),
        {
          ...fact("runtime.worker", "unknown"),
          detail: { token: "SECRET-SENTINEL-MUST-NOT-LEAK" },
        },
      ],
    });
    const resolution = resolveProviders(plan(), config({ alternatives: [] }), [discovered], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    const written = await writeProviderLockAtomic(root, resolution, { mode: "pre-start" });
    expect(await readFile(written.file, "utf8")).not.toContain("SECRET-SENTINEL-MUST-NOT-LEAK");
  });

  it("keeps the old or new valid lock at every injected atomic-write boundary", async () => {
    for (const point of ["after-open", "after-write", "after-sync", "after-rename"] as const) {
      const root = await createWorkspace();
      roots.push(root);
      await mkdir(path.join(root, ".paperflow"));
      const currentHost = host();
      const one = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
        selectedSlots: ["test-slot"],
        host: currentHost,
        adapterOrder: ["cli"],
      });
      await writeProviderLockAtomic(root, one, { mode: "pre-start" });
      const two = resolveProviders(
        plan(),
        { ...config({ prefer: "provider-two", alternatives: [] }), fingerprint: `sha256:${"d".repeat(64)}` },
        [evidence("provider-two", "cli")],
        { selectedSlots: ["test-slot"], host: currentHost, adapterOrder: ["cli"] },
      );
      await expect(
        writeProviderLockAtomic(root, two, {
          mode: "pre-start",
          refresh: true,
          faultInjection: (current) => {
            if (current === point) throw new Error(`fault:${point}`);
          },
        }),
      ).rejects.toMatchObject({ code: "PROVIDER_LOCK_WRITE_FAILED" });
      expect((await readProviderLock(root))?.slots["test-slot"]?.selected?.providerId).toBe(
        point === "after-rename" ? "provider-two" : "provider-one",
      );
      expect((await readdir(path.join(root, ".paperflow", "local"))).every((entry) => !entry.endsWith(".tmp"))).toBe(true);
    }
  });

  it("leaves valid JSON after concurrent same-input writers", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await mkdir(path.join(root, ".paperflow"));
    const currentHost = host();
    const resolution = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        writeProviderLockAtomic(root, resolution, {
          mode: "pre-start",
          now: new Date("2026-01-01T00:00:00.000Z"),
        }),
      ),
    );
    expect(results.some((item) => item.changed)).toBe(true);
    expect((await readProviderLock(root))?.slots["test-slot"]?.selected?.providerId).toBe("provider-one");
    expect((await readdir(path.join(root, ".paperflow", "local"))).every((entry) => !entry.endsWith(".tmp"))).toBe(true);
  });

  it("rejects a linked local-state directory without touching its target", async (context) => {
    const root = await createWorkspace();
    roots.push(root);
    const paperflow = path.join(root, ".paperflow");
    const target = path.join(root, "unexpected-target");
    await mkdir(paperflow);
    await mkdir(target);
    try {
      await symlink(target, path.join(paperflow, "local"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      context.skip();
      return;
    }
    const currentHost = host();
    const resolution = resolveProviders(plan(), config({ alternatives: [] }), [evidence("provider-one", "cli")], {
      selectedSlots: ["test-slot"],
      host: currentHost,
      adapterOrder: ["cli"],
    });
    await expect(
      writeProviderLockAtomic(root, resolution, { mode: "pre-start" }),
    ).rejects.toMatchObject({ code: "PROVIDER_LOCK_UNSAFE" });
    expect(await readdir(target)).toEqual([]);
  });
});
