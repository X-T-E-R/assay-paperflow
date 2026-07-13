let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const request = JSON.parse(raw);
const mode = process.argv[2] ?? "pass";
const checks = request.gate_id === "G0"
  ? ["g0.question-testable", "g0.novelty-search-record"]
  : [];
const result = {
  schema: "ai4s.gate-result/v1",
  validator: request.validator,
  provider: request.provider,
  bundle_digest: request.bundle.digest,
  consumed_inputs: request.bundle.members.map((member) => ({ identity: member.identity, sha256: member.sha256 })),
  checks: checks.map((id, index) => ({
    id,
    applicability: "applicable",
    result: mode === "fail" && index === 0 ? "fail" : "pass",
    reason_codes: mode === "fail" && index === 0 ? ["FIXTURE_FAILURE"] : [],
    evidence: [],
  })),
  aggregate: mode === "fail" ? "fail" : "pass",
  action: mode === "fail" ? { kind: "repair", repair_stage_id: "S0" } : { kind: "complete" },
};
if (mode === "forged") result.consumed_inputs[0].sha256 = "0".repeat(64);
process.stdout.write(JSON.stringify(result));
