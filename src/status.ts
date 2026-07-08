import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { loadClaims } from "./claims.js";
import { resolveRole } from "./workspace.js";

export interface PaperflowStatus {
  readonly quarantinedPackages: readonly string[];
  readonly claims: {
    readonly total: number;
    readonly unverified: number;
    readonly verified: number;
    readonly rejected: number;
  };
}

export async function collectStatus(root: string): Promise<PaperflowStatus> {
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

  const claims = await loadClaims(root);
  return {
    quarantinedPackages: quarantined.sort(),
    claims: {
      total: claims.length,
      unverified: claims.filter((claim) => claim.status === "unverified").length,
      verified: claims.filter((claim) => claim.status === "verified").length,
      rejected: claims.filter((claim) => claim.status === "rejected").length,
    },
  };
}
