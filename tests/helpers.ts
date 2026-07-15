import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { RunAuthorityAdapter } from "../src/runtime/run-evaluator.js";

export interface ProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Invoke the built Paperflow CLI through a fresh, shell-free Node process. */
export function runBuiltCli(
  cli: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, ...env },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Explicit fixture seam; production boundaries never manufacture this view. */
export const historicalOnlyAuthorityAdapter: RunAuthorityAdapter = {
  async loadRunAuthority() { return {}; },
  async loadWorkStartAuthority() { return { status: "not-started" }; },
};

/** Build a minimal stored (method 0) zip for tests. */
export function createStoredZip(entries: { content: string; name: string }[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.content, "utf8");
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(0, 10);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(data.byteLength, 18);
    localHeader.writeUInt32LE(data.byteLength, 22);
    localHeader.writeUInt16LE(name.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);
    localChunks.push(localHeader, name, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(0, 12);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(data.byteLength, 20);
    centralHeader.writeUInt32LE(data.byteLength, 24);
    centralHeader.writeUInt16LE(name.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralChunks.push(centralHeader, name);

    offset += localHeader.byteLength + name.byteLength + data.byteLength;
  }

  const centralDirectory = Buffer.concat(centralChunks);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirectory, end]);
}

/** Create a minimal Paperflow workspace root in a temp dir. */
export async function createWorkspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "paperflow-test-"));
  await writeFile(
    path.join(root, "paperflow.yaml"),
    [
      "project: Test",
      "roles:",
      "  inbox: inbox",
      "  ai_packages: inbox/ai-packages",
      "  sources: sources",
      "  bibliography: sources/references.bib",
      "  literature: sources/literature",
      "  source_ledger: sources/literature/source-ledger.jsonl",
      "  search_runs: sources/search/runs",
      "  evidence: evidence",
      "  claims_ledger: evidence/claims.jsonl",
      "  claims_view: evidence/claims.md",
      "  manuscript: manuscript",
      "  narrative_arc: notes/narrative-arc.md",
      "  design_review: evidence/design-review.md",
      "  plan_snapshot: evidence/experiment-plan.freeze.json",
      "  plan_amendments: evidence/plan-amendments.jsonl",
      "  runtime: evidence/runtime",
      "  validator_receipts: evidence/validator-receipts",
      "",
    ].join("\n"),
    "utf8",
  );
  await mkdir(path.join(root, "inbox", "ai-packages"), { recursive: true });
  await mkdir(path.join(root, "evidence"), { recursive: true });
  await writeFile(
    path.join(root, "paper-search.toml"),
    'schemaVersion = 1\n[context]\nid = "test"\nkind = "paperflow"\n[runs]\nroot = "sources/search/runs"\nrecordByDefault = true\n',
    "utf8",
  );
  return root;
}

/** Execute against a disposable workspace and remove it even when the assertion fails. */
export async function withWorkspace<T>(operation: (root: string) => Promise<T>): Promise<T> {
  const root = await createWorkspace();
  try {
    return await operation(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
