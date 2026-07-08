import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { PaperflowError } from "./errors.js";
import { relativePosix, sha256, slugify, today, toPosixPath } from "./util.js";
import { resolveRole } from "./workspace.js";
import {
  BINARY_POLICY,
  type ExtractedEntry,
  INTAKE_LIMITS,
  assertNoDeniedBinaryExtension,
  classifyEntry,
  safeExtractZip,
} from "./zip.js";

export interface IntakeManifest {
  readonly package_id: string;
  readonly original_source: string;
  readonly source_kind: "zip" | "directory";
  readonly sha256: string | null;
  readonly received_at: string;
  readonly status: "quarantined";
  readonly extracted_to: string;
  readonly file_count: number;
  readonly files: readonly ExtractedEntry[];
}

export interface IntakeOptions {
  readonly root: string;
  readonly source: string;
  readonly label?: string;
  readonly now?: Date;
}

export interface IntakeResult {
  readonly intakeDir: string;
  readonly manifest: IntakeManifest;
}

/**
 * Quarantine an AI-generated package (zip archive or directory) under the
 * `ai_packages` role. The quarantine boundary is the whole point: nothing in
 * the package counts as evidence until a human or agent verifies it.
 */
export async function intakePackage(options: IntakeOptions): Promise<IntakeResult> {
  const now = options.now ?? new Date();
  const source = path.resolve(options.source);
  let sourceStat: Awaited<ReturnType<typeof stat>>;
  try {
    sourceStat = await stat(source);
  } catch {
    throw new PaperflowError("NOT_FOUND", `Package not found: ${source}`);
  }

  const isZip = sourceStat.isFile() && source.toLowerCase().endsWith(".zip");
  if (!isZip && !sourceStat.isDirectory()) {
    throw new PaperflowError("NOT_FOUND", `Package must be a .zip file or a directory: ${source}`);
  }

  const packagesRoot = await resolveRole(options.root, "ai_packages");
  const label = slugify(options.label ?? path.basename(source, path.extname(source)), "ai-package");
  const intakeDir = await uniqueIntakeDir(packagesRoot, label, now);
  await mkdir(intakeDir, { recursive: true });

  const extractedDir = path.join(intakeDir, "extracted_readonly");
  let entries: ExtractedEntry[];
  let packageHash: string | null = null;

  if (isZip) {
    const copied = path.join(intakeDir, "source_package.zip");
    await copyFile(source, copied);
    packageHash = sha256(await readFile(copied));
    entries = await safeExtractZip(copied, extractedDir);
  } else {
    entries = await copyDirectoryQuarantined(source, extractedDir);
  }

  const manifest: IntakeManifest = {
    package_id: path.basename(intakeDir),
    original_source: path.basename(source),
    source_kind: isZip ? "zip" : "directory",
    sha256: packageHash,
    received_at: today(now),
    status: "quarantined",
    extracted_to: "extracted_readonly/",
    file_count: entries.length,
    files: entries,
  };

  await writeFile(
    path.join(intakeDir, "MANIFEST.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await writeFile(path.join(intakeDir, "claims_to_verify.md"), claimsToVerify(), "utf8");
  await writeFile(path.join(intakeDir, "intake_report.md"), intakeReport(manifest), "utf8");

  return { intakeDir: relativePosix(intakeDir, options.root), manifest };
}

async function copyDirectoryQuarantined(
  source: string,
  destination: string,
): Promise<ExtractedEntry[]> {
  const files = await collectFiles(source);
  if (files.length > INTAKE_LIMITS.maxEntries) {
    throw new PaperflowError(
      "INTAKE_LIMIT_EXCEEDED",
      `Package contains too many files: ${files.length} > ${INTAKE_LIMITS.maxEntries}`,
      { limit: INTAKE_LIMITS.maxEntries, totalFiles: files.length },
    );
  }

  const entries: ExtractedEntry[] = [];
  let totalBytes = 0;
  for (const file of files) {
    const rel = toPosixPath(path.relative(source, file));
    assertNoDeniedBinaryExtension(rel);
    const data = await readFile(file);
    if (data.byteLength > INTAKE_LIMITS.maxEntryBytes) {
      throw new PaperflowError(
        "INTAKE_LIMIT_EXCEEDED",
        `File exceeds maximum size of ${INTAKE_LIMITS.maxEntryBytes} bytes: ${rel}`,
        { limit: INTAKE_LIMITS.maxEntryBytes, path: rel, size: data.byteLength },
      );
    }
    totalBytes += data.byteLength;
    if (totalBytes > INTAKE_LIMITS.maxTotalBytes) {
      throw new PaperflowError(
        "INTAKE_LIMIT_EXCEEDED",
        `Package exceeds maximum total size of ${INTAKE_LIMITS.maxTotalBytes} bytes`,
        { limit: INTAKE_LIMITS.maxTotalBytes, totalBytes },
      );
    }
    const target = path.join(destination, ...rel.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(file, target);
    entries.push({
      ...classifyEntry(rel, data),
      path: rel,
      sha256: sha256(data),
      size: data.byteLength,
    });
  }
  return entries;
}

async function collectFiles(dir: string): Promise<string[]> {
  const result: string[] = [];
  const items = await readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      if (item.name === ".git" || item.name === "node_modules") continue;
      result.push(...(await collectFiles(full)));
    } else if (item.isFile()) {
      result.push(full);
    }
  }
  return result;
}

async function uniqueIntakeDir(parent: string, label: string, now: Date): Promise<string> {
  const baseName = `${today(now)}_${label}`;
  let candidate = path.join(parent, baseName);
  let index = 1;
  for (;;) {
    try {
      await stat(candidate);
    } catch {
      return candidate;
    }
    index += 1;
    candidate = path.join(parent, `${baseName}-${index}`);
  }
}

function claimsToVerify(): string {
  return `# Claims to verify

List every claim this package makes that would matter if false. Verify each
one before it leaves quarantine, then record accepted claims with
\`paperflow claim add "..." --source <path> --artifact <path>\`.

- [ ] (claim) — (where it appears) — (evidence needed)
`;
}

function intakeReport(manifest: IntakeManifest): string {
  const binaryCount = manifest.files.filter((file) => file.binary).length;
  const executableCount = manifest.files.filter((file) => file.executable).length;
  const reviewBinaryCount = manifest.files.filter(
    (file) => file.binary_policy === "review-binary",
  ).length;
  return `# Package Intake Report: ${manifest.package_id}

## Source

- Original: \`${manifest.original_source}\` (${manifest.source_kind})
${manifest.sha256 ? `- SHA256: \`${manifest.sha256}\`\n` : ""}- Files: ${manifest.file_count}
- Binary files: ${binaryCount} (${reviewBinaryCount} require manual review)
- Executable/script-like files: ${executableCount}

## Safety

- Paths are normalized; entries escaping the quarantine directory are rejected.
- Limits: ${INTAKE_LIMITS.maxEntries} files, ${INTAKE_LIMITS.maxEntryBytes} bytes/file, ${INTAKE_LIMITS.maxTotalBytes} bytes total.
- Denied native binaries: ${BINARY_POLICY.deniedBinaryExtensions.map((extension) => `\`${extension}\``).join(", ")}.
- Unknown binary signatures are marked \`review-binary\` in \`MANIFEST.json\`.

## Triage checklist

- [ ] Identify generated claims and list them in \`claims_to_verify.md\`.
- [ ] Review files marked \`binary_policy: "review-binary"\` or \`executable: true\`.
- [ ] Move only verified or explicitly accepted items into formal folders.
- [ ] Keep rejected items here for audit.

This directory is a quarantine area. Do not cite it as evidence without
verification.
`;
}
