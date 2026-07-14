import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { loadClaims } from "./claims.js";
import { evaluateRunState, loadInjectedRunAuthority, type RunAuthorityAdapter } from "./runtime/run-evaluator.js";
import {
  listRunIds,
  resolveRunSelection,
  summarizeHistoricalRun,
  summarizeRun,
  type RunSummary,
} from "./runtime/run-context.js";
import { loadRun } from "./runtime/run-state.js";
import { resolveRole } from "./workspace.js";
import { loadConfig } from "./workspace.js";
import { loadRuntimeConfig } from "./runtime/config.js";

export interface PaperflowStatus {
  readonly quarantinedPackages: readonly string[];
  readonly claims: {
    readonly total: number;
    readonly unverified: number;
    readonly verified: number;
    readonly rejected: number;
  };
  readonly runtime: {
    readonly selection: "explicit" | "pointer" | "none" | "invalid-pointer";
    readonly selected_run?: RunSummary;
    readonly runs: { readonly total: number; readonly resumable: number };
    readonly summaries?: readonly RunSummary[];
    readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  };
}

export interface CollectStatusOptions {
  readonly runId?: string;
  readonly all?: boolean;
}

export async function collectStatus(
  root: string,
  options: CollectStatusOptions = {},
  adapter?: RunAuthorityAdapter,
): Promise<PaperflowStatus> {
  const quarantined: string[] = [];
  try {
    const packagesRoot = await resolveRole(root, "ai_packages");
    for (const entry of await readdir(packagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const manifestRaw = await readFile(
          path.join(packagesRoot, entry.name, "MANIFEST.json"),
          "utf8",
        );
        const manifest = JSON.parse(manifestRaw) as { status?: string };
        if (manifest.status === "quarantined") {
          quarantined.push(entry.name);
        }
      } catch {
        // Not an intake directory; ignore.
      }
    }
  } catch {
    // Role missing or directory absent; report zero packages.
  }

  let claims: Awaited<ReturnType<typeof loadClaims>> = [];
  const diagnostics: { code: string; message: string }[] = [];
  try {
    claims = await loadClaims(root);
  } catch (error) {
    diagnostics.push({
      code: "CLAIMS_UNAVAILABLE",
      message: `Claims ledger is unavailable in this read-only status projection. ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  let selection: Awaited<ReturnType<typeof resolveRunSelection>>;
  try {
    selection = await resolveRunSelection(root, options.runId, false);
  } catch (error) {
    if (options.runId) throw error;
    selection = {
      selection: "invalid-pointer",
      diagnostics: [{ code: "RUNTIME_STATUS_FAILED", message: error instanceof Error ? error.message : String(error) }],
    };
  }
  let ids: readonly string[] = [];
  const summaries: RunSummary[] = [];
  diagnostics.push(...selection.diagnostics);
  try {
    const config = await loadConfig(root);
    if (!config.roles.runtime || !config.roles.validator_receipts) {
      diagnostics.push({
        code: "WORKSPACE_RUNTIME_UNSUPPORTED",
        message: "Current runtime roles are missing. This workspace is read-only; create a current-schema workspace at an absent destination with 'paperflow init'.",
      });
    } else {
      await loadRuntimeConfig(root);
    }
  } catch (error) {
    diagnostics.push({
      code: "WORKSPACE_RUNTIME_UNSUPPORTED",
      message: `Current AI4S runtime config is unavailable. This workspace is read-only; create a current-schema workspace at an absent destination with 'paperflow init'. ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  try {
    ids = await listRunIds(root);
    for (const id of ids) {
      try {
        const loaded = await loadRun(root, id);
        if (adapter) {
          const authority = await loadInjectedRunAuthority(adapter, {
            root,
            run_id: id,
            revision: loaded.history.revision,
            purpose: "status",
          });
          summaries.push(summarizeRun(evaluateRunState(loaded.history, loaded.pack, authority)));
        } else {
          summaries.push(summarizeHistoricalRun(loaded.history));
        }
      } catch (error) {
        diagnostics.push({ code: "RUN_UNAVAILABLE", message: `${id}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
  } catch (error) {
    diagnostics.push({ code: "RUNTIME_ROLE_UNAVAILABLE", message: error instanceof Error ? error.message : String(error) });
  }
  if (!adapter && ids.length > 0) {
    diagnostics.push({
      code: "RUN_AUTHORITY_UNAVAILABLE",
      message: "Run summaries are historical only because no evidence-owned authority adapter was injected",
    });
  }
  const selected = selection.run_id
    ? summaries.find((summary) => summary.run_id === selection.run_id)
    : undefined;
  return {
    quarantinedPackages: quarantined.sort(),
    claims: {
      total: claims.length,
      unverified: claims.filter((claim) => claim.status === "unverified").length,
      verified: claims.filter((claim) => claim.status === "verified").length,
      rejected: claims.filter((claim) => claim.status === "rejected").length,
    },
    runtime: {
      selection: selection.selection,
      ...(selected ? { selected_run: selected } : {}),
      runs: { total: ids.length, resumable: summaries.filter((summary) => summary.lifecycle === "active").length },
      ...(options.all ? { summaries: summaries.slice(0, 256) } : {}),
      diagnostics: diagnostics.slice(0, 64),
    },
  };
}
