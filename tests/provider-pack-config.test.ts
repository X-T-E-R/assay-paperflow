import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { PaperflowError } from "../src/errors.js";
import { decodeRuntimeConfig } from "../src/runtime/config.js";
import { loadExactWorkflowPack, loadPackProviderPlan } from "../src/runtime/pack.js";

const metaRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const realPack = path.join(metaRoot, "Writing", "systems", "ai4s-workflow");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("AI4S pack provider contract", () => {
  it("loads the frozen descriptor and preserves cross-stage slot scope", async () => {
    const exact = await loadExactWorkflowPack(realPack);
    const plan = exact.providerPlan;
    expect(plan.pack.descriptorSchema).toBe("ai4s.workflow-pack/v1");
    expect(plan.pack.providerRegistrySchemaVersion).toBe(4);
    expect(plan.pack.fingerprint).toBe(
      "e9c4d437f25f919a02885525226524826532a28110730269c45aa2d405807b63",
    );
    expect(plan.requirements.find((item) => item.slotId === "web-search")?.slotScope).toBe("cross");
    expect(plan.requirements.find((item) => item.slotId === "paper-search")?.capabilityId).toBe(
      "literature.search",
    );
    expect(plan.requirements.some((item) => item.providers.preferred.includes("agent-direct"))).toBe(
      false,
    );
    expect(exact.pinned.closure_fingerprint).toBe(plan.pack.fingerprint);
    expect(exact.closureManifest.map((item) => item.path)).toContain("references/gates.md");
    expect(Object.isFrozen(exact.descriptor)).toBe(true);
  });

  it("rejects an escaping registry path before reading it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-pack-"));
    roots.push(root);
    await cp(realPack, root, { recursive: true });
    const file = path.join(root, "workflow-pack.yaml");
    const descriptor = parse(await readFile(file, "utf8")) as Record<string, unknown>;
    const registries = descriptor.registries as { slots: { path: string } };
    registries.slots.path = "../skill-map.yaml";
    const { stringify } = await import("yaml");
    await writeFile(file, stringify(descriptor), "utf8");
    await expect(loadPackProviderPlan(root)).rejects.toMatchObject({
      code: "PACK_REFERENCE_UNSAFE",
    });
  });

  it("rejects descriptor topology with dangling cross-contract references", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-pack-"));
    roots.push(root);
    await cp(realPack, root, { recursive: true });
    const file = path.join(root, "workflow-pack.yaml");
    const descriptor = parse(await readFile(file, "utf8")) as {
      gates: Array<{ id: string }>;
    };
    descriptor.gates[0]!.id = "G8";
    const { stringify } = await import("yaml");
    await writeFile(file, stringify(descriptor), "utf8");
    await expect(loadExactWorkflowPack(root)).rejects.toMatchObject({
      code: "PACK_CONTRACT_INVALID",
    });
  });

  it("fingerprints raw bytes from non-provider descriptor references", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-pack-"));
    roots.push(root);
    await cp(realPack, root, { recursive: true });
    const before = await loadPackProviderPlan(root);
    const lifecycle = path.join(root, "references", "lifecycle.md");
    await writeFile(lifecycle, `${await readFile(lifecycle, "utf8")}\n`, "utf8");
    const after = await loadPackProviderPlan(root);
    expect(after.pack.fingerprint).not.toBe(before.pack.fingerprint);
  });
});

describe("portable ai4s.yaml", () => {
  it("accepts the exact closed identity-only shape", async () => {
    const plan = await loadPackProviderPlan(realPack);
    const config = decodeRuntimeConfig(
      {
        schema: 1,
        pack: { id: "ai4s-workflow", version: "1.0.0" },
        context_profile: "compact-v1",
        policy: { autonomy: "standard", evidence: "publication", observability: "compact" },
        bindings: {
          "literature.search": {
            prefer: "paper-search-cli",
            adapter: "agent-skill",
            alternatives: [],
            disable: [],
            on_unavailable: "inherit",
            agent_direct: "deny",
          },
        },
      },
      plan,
    );
    expect(config.bindings["literature.search"]?.prefer).toBe("paper-search-cli");
    expect(config.fingerprint).toMatch(/^sha256:/u);
  });

  it.each([
    { path: "C:\\skills\\provider" },
    { url: "file:///tmp/provider" },
    { command: "provider --version" },
    { probe: ["--version"] },
    { fingerprint: "sha256:abc" },
    { runtime_location: "/tmp/state" },
  ])("rejects machine/runtime injection field %#", async (injected) => {
    const plan = await loadPackProviderPlan(realPack);
    expect(() =>
      decodeRuntimeConfig(
        {
          schema: 1,
          pack: { id: "ai4s-workflow", version: "1.0.0" },
          policy: { autonomy: "standard", evidence: "publication", observability: "compact" },
          bindings: { "literature.search": { ...injected } },
        },
        plan,
      ),
    ).toThrow(PaperflowError);
  });

  it("rejects a provider that is not nominated for the capability", async () => {
    const plan = await loadPackProviderPlan(realPack);
    expect(() =>
      decodeRuntimeConfig(
        {
          schema: 1,
          pack: { id: "ai4s-workflow", version: "1.0.0" },
          policy: { autonomy: "standard", evidence: "publication", observability: "compact" },
          bindings: { "literature.search": { prefer: "literature-review" } },
        },
        plan,
      ),
    ).toThrow(/not declared/u);
  });
});
