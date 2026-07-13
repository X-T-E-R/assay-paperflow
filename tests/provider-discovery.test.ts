import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  discoverProviders,
  findExecutable,
  hostSnapshotFingerprint,
} from "../src/runtime/discovery.js";
import type {
  HostCapabilitySnapshot,
  PackProviderPlan,
  RequirementEvidence,
  RuntimeToken,
} from "../src/runtime/types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function host(adapters: HostCapabilitySnapshot["adapters"]): HostCapabilitySnapshot {
  const available = (id: string): RequirementEvidence => ({ id, state: "available", source: "test", detail: {} });
  const value = {
    schemaVersion: 1 as const,
    hostId: "test-host",
    profileId: "test-v1",
    adapters,
    agentDirect: available("agent-direct") as RequirementEvidence<"agent-direct">,
    dispatchModeEvidence: [available("worker") as HostCapabilitySnapshot["dispatchModeEvidence"][number]],
    runtimeEvidence: [available("runtime.filesystem") as RequirementEvidence<RuntimeToken>],
  };
  return { ...value, fingerprint: hostSnapshotFingerprint(value) };
}

function plan(providerId = "fake-provider"): PackProviderPlan {
  return {
    normalizedSchemaVersion: 1,
    pack: {
      id: "fixture",
      version: "1.0.0",
      fingerprint: "sha256:pack",
      descriptorSchema: "ai4s.workflow-pack/v1",
      providerRegistrySchemaVersion: 4,
      paperflowPackApi: { min: 1, max: 1 },
    },
    requirements: [
      {
        slotId: "fixture-slot",
        slotScope: "S0",
        capabilityId: "fixture.capability",
        declarationStatus: "bound",
        providers: { preferred: [providerId], alternatives: [] },
        fallback: "block",
        dispatch: {
          order: 1,
          requirement: "required",
          when: { id: "always", description: "fixture only" },
          mode: { id: "worker", requirement: "required" },
          runtime: { required: ["runtime.filesystem"], preferred: [] },
        },
      },
    ],
  };
}

async function skillRoot(name: string, version?: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "paperflow-skills-"));
  roots.push(root);
  const skill = path.join(root, name);
  await mkdir(skill);
  await writeFile(
    path.join(skill, "SKILL.md"),
    `---\nname: ${name}${version ? `\nversion: ${version}` : ""}\n---\nScientific prose is not runtime evidence.\n`,
    "utf8",
  );
  return root;
}

describe("Agent Skill discovery", () => {
  it("rejects duplicate host advertisements instead of depending on their enumeration order", async () => {
    const duplicate = { providerId: "fake-provider", adapter: "agent-skill" as const };
    await expect(
      discoverProviders(plan(), {
        host: host(["agent-skill"]),
        skillRoots: [],
        advertisements: [duplicate, duplicate],
        pathValue: "",
      }),
    ).rejects.toMatchObject({ code: "HOST_SNAPSHOT_INVALID" });
  });

  it("discovers frontmatter identity and deduplicates the same target/root", async () => {
    const root = await skillRoot("fake-provider", "1.2.3");
    const evidence = await discoverProviders(plan(), {
      host: host(["agent-skill"]),
      skillRoots: [
        { path: root, source: "one" },
        { path: root, source: "alias" },
      ],
      pathValue: "",
    });
    const skill = evidence.find((item) => item.adapter === "agent-skill");
    expect(skill).toMatchObject({
      providerId: "fake-provider",
      availability: "available",
      version: "1.2.3",
    });
    expect(skill?.fingerprint).toMatch(/^sha256:/u);
  });

  it("blocks distinct installations claiming one identity", async () => {
    const first = await skillRoot("fake-provider");
    const second = await skillRoot("fake-provider");
    await writeFile(path.join(second, "fake-provider", "system.yaml"), "version: 2.0.0\n", "utf8");
    const evidence = await discoverProviders(plan(), {
      host: host(["agent-skill"]),
      skillRoots: [
        { path: first, source: "one" },
        { path: second, source: "two" },
      ],
      pathValue: "",
    });
    expect(evidence.find((item) => item.adapter === "agent-skill")).toMatchObject({
      availability: "ambiguous",
      reasonCode: "PROVIDER_IDENTITY_AMBIGUOUS",
    });
  });

  it("does not infer host invocability from SKILL.md prose", async () => {
    const root = await skillRoot("fake-provider");
    const evidence = await discoverProviders(plan(), {
      host: host(["cli"]),
      skillRoots: [{ path: root, source: "fixture" }],
      pathValue: "",
    });
    expect(evidence.find((item) => item.adapter === "agent-skill")).toMatchObject({
      availability: "unknown",
      reasonCode: "PROVIDER_AVAILABILITY_UNKNOWN",
    });
  });

  it("distinguishes malformed and mismatched metadata", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-skills-"));
    roots.push(root);
    await mkdir(path.join(root, "fake-provider"));
    await writeFile(
      path.join(root, "fake-provider", "SKILL.md"),
      "---\nname: another-provider\n---\n",
      "utf8",
    );
    const mismatched = await discoverProviders(plan(), {
      host: host(["agent-skill"]),
      skillRoots: [{ path: root, source: "fixture" }],
      pathValue: "",
    });
    expect(mismatched.find((item) => item.adapter === "agent-skill")).toMatchObject({
      reasonCode: "PROVIDER_IDENTITY_MISMATCH",
    });
    await writeFile(path.join(root, "fake-provider", "SKILL.md"), "not frontmatter\n", "utf8");
    const malformed = await discoverProviders(plan(), {
      host: host(["agent-skill"]),
      skillRoots: [{ path: root, source: "fixture" }],
      pathValue: "",
    });
    expect(malformed.find((item) => item.adapter === "agent-skill")).toMatchObject({
      reasonCode: "PROVIDER_METADATA_INVALID",
    });
  });

  it("reports a disposable broken junction/symlink without repairing it", async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-skills-"));
    roots.push(root);
    const target = path.join(root, "target");
    const link = path.join(root, "fake-provider");
    await mkdir(target);
    try {
      await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      context.skip();
      return;
    }
    await rm(target, { recursive: true });
    const evidence = await discoverProviders(plan(), {
      host: host(["agent-skill"]),
      skillRoots: [{ path: root, source: "fixture" }],
      pathValue: "",
    });
    expect(evidence.find((item) => item.adapter === "agent-skill")).toMatchObject({
      reasonCode: "PROVIDER_LINK_BROKEN",
    });
  });
});

describe("CLI discovery", () => {
  it("uses deterministic PATHEXT lookup but refuses shell-only Windows wrappers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-cli-path-"));
    roots.push(root);
    await writeFile(path.join(root, "fake-provider.exe"), "fixture", "utf8");
    await writeFile(path.join(root, "wrapped-provider.cmd"), "@echo off", "utf8");
    await expect(
      findExecutable("fake-provider", {
        platform: "win32",
        pathValue: root,
        pathExt: ".CMD;.EXE",
      }),
    ).resolves.toBe(path.join(root, "fake-provider.exe"));
    const wrapped = await discoverProviders(plan("wrapped-provider"), {
      host: host(["cli"]),
      skillRoots: [],
      platform: "win32",
      pathValue: root,
      pathExt: ".CMD",
    });
    expect(wrapped.find((item) => item.adapter === "cli")).toMatchObject({
      availability: "missing",
      reasonCode: "PROVIDER_METADATA_INVALID",
    });
  });

  it("uses tokenized argv with shell disabled and parses only a trusted probe", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-cli-"));
    roots.push(root);
    const script = path.join(root, "probe.mjs");
    const sentinel = path.join(root, "sentinel.txt");
    await writeFile(script, "console.log('fake-provider 4.5.6', process.argv.slice(2).join('|'));\n", "utf8");
    const nodeName = path.basename(process.execPath, path.extname(process.execPath));
    const evidence = await discoverProviders(plan(), {
      host: host(["cli"]),
      skillRoots: [],
      advertisements: [
        {
          providerId: "fake-provider",
          adapter: "cli",
          command: nodeName,
          entrypoint: { root, relativePath: "probe.mjs" },
          probe: {
            args: [`;write-${sentinel}`],
            versionPattern: "fake-provider ([0-9.]+)",
          },
          capabilityIds: ["fixture.capability"],
        },
      ],
      pathValue: path.dirname(process.execPath),
      pathExt: path.extname(process.execPath),
      platform: process.platform,
    });
    expect(evidence.find((item) => item.adapter === "cli")).toMatchObject({
      availability: "available",
      version: "4.5.6",
    });
    await expect(import("node:fs/promises").then(({ access }) => access(sentinel))).rejects.toThrow();
  });

  it("classifies bounded probe timeout and output overflow", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-cli-"));
    roots.push(root);
    const script = path.join(root, "probe.mjs");
    const nodeName = path.basename(process.execPath, path.extname(process.execPath));
    await writeFile(script, "setTimeout(() => console.log('late'), 1000);\n", "utf8");
    const timedOut = await discoverProviders(plan(), {
      host: host(["cli"]),
      skillRoots: [],
      advertisements: [
        {
          providerId: "fake-provider",
          adapter: "cli",
          command: nodeName,
          entrypoint: { root, relativePath: "probe.mjs" },
          probe: { args: [], timeoutMs: 20 },
        },
      ],
      pathValue: path.dirname(process.execPath),
      pathExt: path.extname(process.execPath),
      platform: process.platform,
    });
    expect(timedOut.find((item) => item.adapter === "cli")?.reasonCode).toBe(
      "PROVIDER_PROBE_TIMEOUT",
    );
    await writeFile(script, "console.log('x'.repeat(70000));\n", "utf8");
    const overflow = await discoverProviders(plan(), {
      host: host(["cli"]),
      skillRoots: [],
      advertisements: [
        {
          providerId: "fake-provider",
          adapter: "cli",
          command: nodeName,
          entrypoint: { root, relativePath: "probe.mjs" },
          probe: { args: [] },
        },
      ],
      pathValue: path.dirname(process.execPath),
      pathExt: path.extname(process.execPath),
      platform: process.platform,
    });
    expect(overflow.find((item) => item.adapter === "cli")?.reasonCode).toBe(
      "PROVIDER_PROBE_OUTPUT_LIMIT",
    );
  });
});
