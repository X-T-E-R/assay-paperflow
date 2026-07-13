import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { hostSnapshotFingerprint } from "../src/runtime/discovery.js";
import { doctorExitCode, runDoctor } from "../src/runtime/doctor.js";
import type { HostCapabilitySnapshot, RequirementEvidence, RuntimeToken } from "../src/runtime/types.js";
import { createWorkspace } from "./helpers.js";

const metaRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const packRoot = path.join(metaRoot, "Writing", "systems", "ai4s-workflow");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fact<T extends string>(id: T): RequirementEvidence<T> {
  return { id, state: "available", source: "doctor-test", detail: {} };
}

function host(): HostCapabilitySnapshot {
  const value = {
    schemaVersion: 1 as const,
    hostId: "doctor-test",
    profileId: "doctor-test-v1",
    adapters: ["agent-skill"] as const,
    agentDirect: fact("agent-direct"),
    dispatchModeEvidence: [fact("worker")],
    runtimeEvidence: [
      fact("runtime.filesystem" as RuntimeToken),
      fact("runtime.academic-search" as RuntimeToken),
      fact("runtime.worker" as RuntimeToken),
    ],
  };
  return { ...value, fingerprint: hostSnapshotFingerprint(value) };
}

describe("provider doctor", () => {
  it("returns deterministic DoctorReportV1 and remains read-only", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await writeFile(
      path.join(root, "ai4s.yaml"),
      [
        "schema: 1",
        "pack:",
        "  id: ai4s-workflow",
        "  version: 1.0.0",
        "context_profile: compact-v1",
        "policy:",
        "  autonomy: standard",
        "  evidence: publication",
        "  observability: compact",
        "bindings: {}",
        "",
      ].join("\n"),
      "utf8",
    );
    const skillRoot = path.join(root, "fixture-skills");
    await mkdir(path.join(skillRoot, "research-ideation"), { recursive: true });
    await writeFile(
      path.join(skillRoot, "research-ideation", "SKILL.md"),
      "---\nname: research-ideation\n---\nNo runtime facts here.\n",
      "utf8",
    );
    await expect(access(path.join(root, ".paperflow"))).rejects.toThrow();
    const value = await runDoctor(root, {
      packRoot,
      discoveryContext: {
        host: host(),
        skillRoots: [{ path: skillRoot, source: "fixture" }],
        pathValue: "",
      },
      selectedSlots: ["ideation"],
    });
    expect(value.schema).toBe("paperflow.doctor/v1");
    expect(value.diagnostics.map((item) => `${item.scope}/${item.code}`)).toEqual(
      [...value.diagnostics]
        .sort(
          (a, b) =>
            a.scope.localeCompare(b.scope) ||
            a.code.localeCompare(b.code) ||
            (a.capabilityId ?? "").localeCompare(b.capabilityId ?? "") ||
            (a.providerId ?? "").localeCompare(b.providerId ?? "") ||
            (a.slotId ?? "").localeCompare(b.slotId ?? ""),
        )
        .map((item) => `${item.scope}/${item.code}`),
    );
    expect(value.diagnostics).toContainEqual(
      expect.objectContaining({ code: "PROVIDER_RESOLVED", severity: "info" }),
    );
    expect(doctorExitCode(value)).toBe(0);
    await expect(access(path.join(root, ".paperflow"))).rejects.toThrow();
  });

  it("reports selected required unknown evidence as an error", async () => {
    const root = await createWorkspace();
    roots.push(root);
    await writeFile(
      path.join(root, "ai4s.yaml"),
      "schema: 1\npack: {id: ai4s-workflow, version: 1.0.0}\npolicy: {autonomy: standard, evidence: publication, observability: compact}\nbindings: {}\n",
      "utf8",
    );
    const value = await runDoctor(root, {
      packRoot,
      discoveryContext: { host: host(), skillRoots: [], pathValue: "" },
      selectedSlots: ["ideation"],
    });
    expect(value.summary.error).toBeGreaterThan(0);
    expect(doctorExitCode(value)).toBe(1);
  });
});
