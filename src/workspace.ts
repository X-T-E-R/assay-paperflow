import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { PaperflowError } from "./errors.js";
import { isPortableRelativePath, pathInside } from "./runtime/internal.js";

export const CONFIG_FILE = "paperflow.yaml";

export interface PaperflowConfig {
  readonly project: string;
  readonly roles: Readonly<Record<string, string>>;
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Walk up from `start` looking for a `paperflow.yaml` workspace marker. */
export async function findWorkspaceRoot(start: string): Promise<string | null> {
  let current = path.resolve(start);
  for (;;) {
    if (await exists(path.join(current, CONFIG_FILE))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export async function requireWorkspaceRoot(start: string): Promise<string> {
  const root = await findWorkspaceRoot(start);
  if (!root) {
    throw new PaperflowError(
      "NOT_FOUND",
      `No ${CONFIG_FILE} found from ${path.resolve(start)} upward. Run inside a Paperflow workspace (assay init --archetype paperflow).`,
    );
  }
  return root;
}

export async function loadConfig(root: string): Promise<PaperflowConfig> {
  const file = path.join(root, CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    throw new PaperflowError("NOT_FOUND", `Cannot read ${file}`, { cause: String(error) });
  }
  const value = parse(raw) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PaperflowError("INVALID_CONFIG", `${CONFIG_FILE} must be a YAML object`, { file });
  }
  const record = value as Record<string, unknown>;
  const project = typeof record.project === "string" ? record.project : path.basename(root);
  const rolesValue = record.roles;
  const roles: Record<string, string> = {};
  if (rolesValue && typeof rolesValue === "object" && !Array.isArray(rolesValue)) {
    for (const [key, entry] of Object.entries(rolesValue as Record<string, unknown>)) {
      if (typeof entry !== "string" || entry.trim() === "") {
        throw new PaperflowError("INVALID_CONFIG", `role '${key}' must be a non-empty string`, {
          file,
        });
      }
      roles[key] = entry;
    }
  }
  return { project, roles };
}

/** Resolve a role to an absolute path. Roles are workspace-relative. */
export async function resolveRole(root: string, role: string): Promise<string> {
  const config = await loadConfig(root);
  const value = config.roles[role];
  if (!value) {
    throw new PaperflowError(
      "NOT_FOUND",
      `role not found: ${role}. Known roles: ${Object.keys(config.roles).sort().join(", ") || "none"}`,
    );
  }
  if (!isPortableRelativePath(value)) {
    throw new PaperflowError(
      "INVALID_CONFIG",
      `role '${role}' must be a normalized workspace-relative POSIX path`,
      { file: path.join(root, CONFIG_FILE), role, value },
    );
  }
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...value.split("/"));
  if (!pathInside(resolvedRoot, target)) {
    throw new PaperflowError("INVALID_CONFIG", `role '${role}' escapes the workspace`, {
      file: path.join(root, CONFIG_FILE),
      role,
      value,
    });
  }
  return target;
}
