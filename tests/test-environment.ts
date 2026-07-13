import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface PaperflowExternalTestEnvironment {
  readonly assayCli: string;
  readonly dogfoodRoot: string;
  readonly integrityAuditRoot: string;
  readonly locatorSchemaPath: string;
  readonly workflowPackRoot: string;
}

export interface TestEnvironmentOptions {
  readonly anchorUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
}

type ExternalDependency = Exclude<keyof PaperflowExternalTestEnvironment, "locatorSchemaPath">;

interface DependencySpec {
  readonly env: string;
  readonly expectedType: "directory" | "file";
  readonly targetName: string;
  readonly validate: (candidate: string) => string | undefined;
}

const IGNORED_SEARCH_DIRECTORIES = new Set([
  ".git",
  ".pnpm",
  "$Recycle.Bin",
  "node_modules",
  "Program Files",
  "Program Files (x86)",
  "ProgramData",
  "System Volume Information",
  "Users",
  "Windows",
]);
const MAX_DISCOVERY_DEPTH = 12;
const DEFAULT_ANCHOR_URL = import.meta.url;

function isFile(value: string): boolean {
  try { return statSync(value).isFile(); } catch { return false; }
}

function isDirectory(value: string): boolean {
  try { return statSync(value).isDirectory(); } catch { return false; }
}

function readPackageName(file: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown };
    return typeof value.name === "string" ? value.name : undefined;
  } catch {
    return undefined;
  }
}

function validateWorkflowPack(root: string): string | undefined {
  if (!isDirectory(root)) return "expected a directory";
  const descriptor = path.join(root, "workflow-pack.yaml");
  const locatorSchema = path.join(root, "schemas", "locator-v1.schema.json");
  if (!isFile(descriptor)) return "missing workflow-pack.yaml";
  if (!isFile(locatorSchema)) return "missing schemas/locator-v1.schema.json";
  if (!/^[ \t]*id:[ \t]*ai4s-workflow[ \t]*$/mu.test(readFileSync(descriptor, "utf8"))) {
    return "workflow-pack.yaml does not identify ai4s-workflow";
  }
  return undefined;
}

function validateIntegrityAudit(root: string): string | undefined {
  if (!isDirectory(root)) return "expected a directory";
  for (const sentinel of ["locator_validator.py", "g6_validator.py", "SKILL.md"]) {
    if (!isFile(path.join(root, sentinel))) return `missing ${sentinel}`;
  }
  return undefined;
}

function findOwningAssayRoot(launcher: string): string | undefined {
  for (let current = path.dirname(launcher); ; current = path.dirname(current)) {
    if (readPackageName(path.join(current, "package.json")) === "assay") return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
  }
}

function validateAssayCli(launcher: string): string | undefined {
  if (!isFile(launcher)) return "expected a file";
  const assayRoot = findOwningAssayRoot(launcher);
  if (!assayRoot) return "launcher is not owned by an Assay package root";
  if (readPackageName(path.join(assayRoot, "packages", "assay-cli", "package.json")) !== "assay-cli") {
    return "owning Assay root lacks packages/assay-cli/package.json";
  }
  if (!isFile(path.join(assayRoot, "packages", "assay-cli", "dist", "cli.js"))) {
    return "Assay public CLI is not built at packages/assay-cli/dist/cli.js";
  }
  return undefined;
}

function validateDogfood(root: string): string | undefined {
  if (!isDirectory(root)) return "expected a directory";
  for (const sentinel of [
    "paperflow.yaml",
    "run-manifest.md",
    ".assay/manifest.json",
    "evidence/gate-tests/wrong-row-block.json",
    "evidence/validator-receipts/S3-G3.json",
  ]) {
    if (!isFile(path.join(root, ...sentinel.split("/")))) return `missing ${sentinel}`;
  }
  return undefined;
}

const DEPENDENCIES: Record<ExternalDependency, DependencySpec> = {
  workflowPackRoot: {
    env: "PAPERFLOW_TEST_WORKFLOW_PACK_ROOT",
    expectedType: "directory",
    targetName: "workflow-pack.yaml",
    validate: validateWorkflowPack,
  },
  integrityAuditRoot: {
    env: "PAPERFLOW_TEST_INTEGRITY_AUDIT_ROOT",
    expectedType: "directory",
    targetName: "locator_validator.py",
    validate: validateIntegrityAudit,
  },
  assayCli: {
    env: "PAPERFLOW_TEST_ASSAY_CLI",
    expectedType: "file",
    targetName: "assay.mjs",
    validate: validateAssayCli,
  },
  dogfoodRoot: {
    env: "PAPERFLOW_TEST_DOGFOOD_ROOT",
    expectedType: "directory",
    targetName: "run-manifest.md",
    validate: validateDogfood,
  },
};

function packageRootFromAnchor(anchorUrl: string): string {
  let current = path.dirname(fileURLToPath(anchorUrl));
  for (;;) {
    if (readPackageName(path.join(current, "package.json")) === "paperflow") return current;
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Paperflow test environment: no paperflow package.json above ${fileURLToPath(anchorUrl)}`);
    }
    current = parent;
  }
}

function candidateFromTarget(spec: DependencySpec, target: string): string {
  return spec.expectedType === "file" ? target : path.dirname(target);
}

function searchFrontier(
  root: string,
  excludedBranch: string | undefined,
  spec: DependencySpec,
): string | undefined {
  const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    if (!current || current.depth > MAX_DISCOVERY_DEPTH) continue;
    let entries;
    try { entries = readdirSync(current.directory, { withFileTypes: true }); } catch { continue; }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(current.directory, entry.name);
      if (excludedBranch && path.resolve(absolute) === path.resolve(excludedBranch)) continue;
      if (entry.isFile() && entry.name === spec.targetName) {
        const candidate = candidateFromTarget(spec, absolute);
        if (spec.validate(candidate) === undefined) return candidate;
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_SEARCH_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(current.directory, entry.name);
      if (excludedBranch && path.resolve(absolute) === path.resolve(excludedBranch)) continue;
      queue.push({ directory: absolute, depth: current.depth + 1 });
    }
  }
  return undefined;
}

function discoverFromPackageAncestors(packageRoot: string, spec: DependencySpec): string | undefined {
  let child: string | undefined;
  for (let current = packageRoot; ; current = path.dirname(current)) {
    const found = searchFrontier(current, child, spec);
    if (found) return found;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    child = current;
  }
}

export function resolveTestDependency<K extends ExternalDependency>(
  dependency: K,
  options: TestEnvironmentOptions = {},
): PaperflowExternalTestEnvironment[K] {
  const spec = DEPENDENCIES[dependency];
  const env = options.env ?? process.env;
  const override = env[spec.env];
  if (override !== undefined) {
    if (override.trim() === "") throw new Error(`Paperflow test environment: ${spec.env} is empty`);
    if (!path.isAbsolute(override)) {
      throw new Error(`Paperflow test environment: ${spec.env} must be an absolute path, got ${JSON.stringify(override)}`);
    }
    const candidate = path.normalize(override);
    const problem = spec.validate(candidate);
    if (problem) {
      throw new Error(`Paperflow test environment: invalid ${spec.env}=${JSON.stringify(override)}: ${problem}`);
    }
    return candidate as PaperflowExternalTestEnvironment[K];
  }

  const packageRoot = packageRootFromAnchor(options.anchorUrl ?? DEFAULT_ANCHOR_URL);
  const discovered = discoverFromPackageAncestors(packageRoot, spec);
  if (discovered) return discovered as PaperflowExternalTestEnvironment[K];
  throw new Error(
    `Paperflow test environment: unable to locate ${dependency} from ${packageRoot}; `
    + `set ${spec.env} to an absolute ${spec.expectedType} with the required sentinels`,
  );
}

export function resolvePaperflowTestEnvironment(
  options: TestEnvironmentOptions = {},
): PaperflowExternalTestEnvironment {
  const workflowPackRoot = resolveTestDependency("workflowPackRoot", options);
  return {
    workflowPackRoot,
    locatorSchemaPath: path.join(workflowPackRoot, "schemas", "locator-v1.schema.json"),
    integrityAuditRoot: resolveTestDependency("integrityAuditRoot", options),
    assayCli: resolveTestDependency("assayCli", options),
    dogfoodRoot: resolveTestDependency("dogfoodRoot", options),
  };
}

export const testEnvironment = {
  workflowPackRoot: (): string => resolveTestDependency("workflowPackRoot"),
  integrityAuditRoot: (): string => resolveTestDependency("integrityAuditRoot"),
  assayCli: (): string => resolveTestDependency("assayCli"),
  dogfoodRoot: (): string => resolveTestDependency("dogfoodRoot"),
  locatorSchemaPath: (): string => path.join(resolveTestDependency("workflowPackRoot"), "schemas", "locator-v1.schema.json"),
};

export function fixturePath(...segments: readonly string[]): string {
  if (segments.length === 0) throw new Error("Paperflow fixture path requires at least one segment");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || path.isAbsolute(segment) || /[\\/]/u.test(segment)) {
      throw new Error(`Paperflow fixture path rejects unsafe segment ${JSON.stringify(segment)}`);
    }
  }
  const base = path.join(path.dirname(fileURLToPath(DEFAULT_ANCHOR_URL)), "fixtures");
  const resolved = path.resolve(base, ...segments);
  const relative = path.relative(base, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Paperflow fixture path escapes fixtures root: ${resolved}`);
  }
  if (!existsSync(resolved)) throw new Error(`Paperflow fixture does not exist: ${resolved}`);
  return resolved;
}
