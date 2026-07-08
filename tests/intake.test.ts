import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PaperflowError } from "../src/errors.js";
import { intakePackage } from "../src/intake.js";
import { createStoredZip, createWorkspace } from "./helpers.js";

const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await createWorkspace();
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("intakePackage (zip)", () => {
  it("quarantines a zip with manifest, claims file, and report", async () => {
    const root = await workspace();
    const zipPath = path.join(root, "pkg.zip");
    await writeFile(
      zipPath,
      createStoredZip([
        { name: "README.md", content: "# hello\n" },
        { name: "analysis/run.py", content: "print('hi')\n" },
      ]),
    );

    const result = await intakePackage({ root, source: zipPath, label: "Demo Pack" });

    expect(result.intakeDir).toMatch(/^inbox\/ai-packages\/\d{4}-\d{2}-\d{2}_demo-pack$/);
    expect(result.manifest.status).toBe("quarantined");
    expect(result.manifest.file_count).toBe(2);
    expect(result.manifest.sha256).toMatch(/^[a-f0-9]{64}$/);

    const script = result.manifest.files.find((file) => file.path === "analysis/run.py");
    expect(script?.executable).toBe(true);
    expect(script?.binary).toBe(false);

    const manifestRaw = await readFile(path.join(root, result.intakeDir, "MANIFEST.json"), "utf8");
    expect(JSON.parse(manifestRaw).package_id).toBe(path.basename(result.intakeDir));
    const extracted = await readFile(
      path.join(root, result.intakeDir, "extracted_readonly", "README.md"),
      "utf8",
    );
    expect(extracted).toBe("# hello\n");
  });

  it("rejects zip entries that escape the quarantine directory", async () => {
    const root = await workspace();
    const zipPath = path.join(root, "evil.zip");
    await writeFile(zipPath, createStoredZip([{ name: "../escape.txt", content: "x" }]));

    await expect(intakePackage({ root, source: zipPath })).rejects.toThrow(PaperflowError);
    await expect(intakePackage({ root, source: zipPath })).rejects.toThrow(/Unsafe archive path/);
  });

  it("rejects denied native binaries", async () => {
    const root = await workspace();
    const zipPath = path.join(root, "bin.zip");
    await writeFile(zipPath, createStoredZip([{ name: "tool.exe", content: "MZ" }]));

    await expect(intakePackage({ root, source: zipPath })).rejects.toThrow(/Denied executable/);
  });
});

describe("intakePackage (directory)", () => {
  it("quarantines a directory and classifies files", async () => {
    const root = await workspace();
    const sourceDir = path.join(root, "drop");
    await mkdir(path.join(sourceDir, "sub"), { recursive: true });
    await writeFile(path.join(sourceDir, "notes.md"), "notes\n", "utf8");
    await writeFile(path.join(sourceDir, "sub", "helper.ps1"), "Write-Host hi\n", "utf8");

    const result = await intakePackage({ root, source: sourceDir });

    expect(result.manifest.source_kind).toBe("directory");
    expect(result.manifest.file_count).toBe(2);
    const script = result.manifest.files.find((file) => file.path === "sub/helper.ps1");
    expect(script?.executable).toBe(true);
    const copied = await readFile(
      path.join(root, result.intakeDir, "extracted_readonly", "notes.md"),
      "utf8",
    );
    expect(copied).toBe("notes\n");
  });

  it("creates unique intake directories for repeated labels", async () => {
    const root = await workspace();
    const sourceDir = path.join(root, "drop");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, "a.txt"), "a", "utf8");

    const first = await intakePackage({ root, source: sourceDir, label: "same" });
    const second = await intakePackage({ root, source: sourceDir, label: "same" });

    expect(first.intakeDir).not.toBe(second.intakeDir);
    expect(second.intakeDir).toMatch(/-2$/);
  });
});
