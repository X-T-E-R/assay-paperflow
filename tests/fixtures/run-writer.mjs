import { mutateRun } from "../../dist/index.js";

const [root, runId, expectedJson, blocker] = process.argv.slice(2);
try {
  const result = await mutateRun(root, runId, JSON.parse(expectedJson), {
    kind: "stage.blocked",
    actor: "runtime",
    data: { blocker_code: blocker },
  });
  process.stdout.write(JSON.stringify({ ok: true, revision: result.history.revision }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? "UNKNOWN" }));
  process.exitCode = 2;
}
