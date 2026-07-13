import { join } from "node:path";

import {
  INSTALL_REGISTRY_SCHEMA,
  applyManagedPlan,
  fingerprintPath,
  inspectManagedArtifacts,
  inspectManagedTarget,
  lexicalPath,
  planManagedArtifacts,
  safeRealpath,
} from "./managed-artifacts.mjs";

export { INSTALL_REGISTRY_SCHEMA, fingerprintPath };
export const inspectTarget = inspectManagedTarget;

function engineOptions(options) {
  const registryFile = join(options.stateRoot, "registry.json");
  return {
    profile: "machine-install",
    registryFile,
    owner: { repo: options.repoRoot, version: options.sourceVersion },
    repairManaged: options.repairManaged,
    replaceModifiedManaged: options.conflict === "replace-managed",
    artifacts: [
      {
        id: "skill",
        kind: "skill-link",
        source: options.skillSource,
        destination: join(options.skillsTarget, "paperflow"),
        expectedTarget: safeRealpath(options.skillSource) ?? lexicalPath(options.skillSource),
      },
      {
        id: "archetype-yaml",
        kind: "archetype-file",
        source: options.archetypeYamlSource,
        destination: join(options.archetypesTarget, "paperflow.yaml"),
        fingerprint: fingerprintPath(options.archetypeYamlSource),
      },
      {
        id: "archetype-tree",
        kind: "archetype-tree",
        source: options.archetypeTreeSource,
        destination: join(options.archetypesTarget, "paperflow"),
        fingerprint: fingerprintPath(options.archetypeTreeSource),
      },
    ],
  };
}

/** Compatibility facade for the public machine installer. */
export function planInstall(options) {
  const plan = planManagedArtifacts(engineOptions(options));
  return {
    ...plan,
    registryFile: plan.registryFile,
    registry: plan.registry,
    artifacts: plan.artifacts,
  };
}

/** Compatibility facade for the public machine installer. */
export function applyInstall(plan, options) {
  return applyManagedPlan(plan, options);
}

/** Read-only install diagnostics used by doctor and tests. */
export function inspectInstall(options) {
  return inspectManagedArtifacts(engineOptions(options));
}
