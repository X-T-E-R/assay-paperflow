import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
      "  evidence: evidence",
      "  claims_ledger: evidence/claims.jsonl",
      "  claims_view: evidence/claims.md",
      "  manuscript: manuscript",
      "  narrative_arc: notes/narrative-arc.md",
      "  design_review: evidence/design-review.md",
      "  plan_snapshot: evidence/experiment-plan.freeze.json",
      "  plan_amendments: evidence/plan-amendments.jsonl",
      "",
    ].join("\n"),
    "utf8",
  );
  await mkdir(path.join(root, "inbox", "ai-packages"), { recursive: true });
  await mkdir(path.join(root, "evidence"), { recursive: true });
  return root;
}
