import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

describe("Paper Search workspace projection", () => {
  it("keeps Paperflow roles, directories, and Paper Search storage roots aligned", async () => {
    const [paperflowDocument, archetypeDocument, paperSearchConfig] = await Promise.all([
      readFile(path.join(repoRoot, "archetypes", "paperflow", "paperflow-config.yaml"), "utf8"),
      readFile(path.join(repoRoot, "archetypes", "paperflow.yaml"), "utf8"),
      readFile(path.join(repoRoot, "archetypes", "paperflow", "paper-search-config.toml"), "utf8"),
    ]);
    const paperflow = parse(paperflowDocument) as { roles: Record<string, string> };
    const archetype = parse(archetypeDocument) as { dirs: string[] };
    const expected = {
      paper_search_workspace: "sources/search/workspace",
      paper_artifacts: "sources/literature/artifacts",
      paper_extractions: "sources/literature/extractions",
      paper_exports: "sources/search/exports",
    };

    expect(paperflow.roles).toMatchObject(expected);
    for (const relativePath of Object.values(expected)) {
      expect(archetype.dirs).toContain(relativePath);
      expect(paperSearchConfig).toContain(`= "${relativePath}"`);
    }
    expect(paperSearchConfig).toContain('downloadDisposition = "selected"');
    expect(paperSearchConfig).toContain('[zoteroBinding]');
    expect(paperSearchConfig).toContain('mode = "inherit"');
  });
});
