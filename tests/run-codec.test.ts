import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PaperflowError } from "../src/errors.js";
import {
  RUN_EVENT_KINDS,
  assertRunId,
  decodeRunEvent,
  encodeRunEvent,
  readRunJournal,
  type RunEventV1,
} from "../src/runtime/run-events.js";

function created(): RunEventV1<"run.created"> {
  return {
    schema: "paperflow.run-event/v1",
    run_id: `run-${randomUUID()}`,
    event_id: `evt-${randomUUID()}`,
    seq: 1,
    at: "2026-07-13T00:00:00.000Z",
    kind: "run.created",
    actor: "runtime",
    data: {
      goal: "goal",
      deliverable: "report",
      venue: null,
      language: "English",
      format: "Markdown",
      context_profile_id: "compact-v1",
      initial_stage_id: "S0",
      pack: { id: "ai4s-workflow", version: "1.0.0", closure_fingerprint: "0".repeat(64) },
    },
  };
}

describe("strict run event codec", () => {
  it("exposes exactly the closed nine-kind vocabulary", () => {
    expect(RUN_EVENT_KINDS).toEqual([
      "run.created", "run.closed", "stage.entered", "stage.skipped", "stage.blocked",
      "stage.completed", "fallback.authorized", "fallback.used", "provider.rebound",
    ]);
    for (const kind of ["decision.recorded", "provider.resolved", "gate.recorded", "state.stale", "resume"]) {
      expect(() => decodeRunEvent({ ...created(), kind })).toThrow(PaperflowError);
    }
  });

  it("round-trips canonical LF JSONL and rejects alternate byte languages", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paperflow-codec-"));
    const event = created();
    const canonical = encodeRunEvent(event);
    const good = path.join(root, "good.jsonl");
    await writeFile(good, canonical);
    expect(await readRunJournal(good, event.run_id)).toEqual([event]);

    const variants = [
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]),
      Buffer.from(canonical.toString("utf8").replace("\n", "\r\n")),
      Buffer.from(`${JSON.stringify(event, null, 2)}\n`),
      canonical.subarray(0, -1),
      Buffer.concat([canonical, Buffer.from("\n")]),
    ];
    for (const [index, bytes] of variants.entries()) {
      const file = path.join(root, `bad-${index}.jsonl`);
      await writeFile(file, bytes);
      await expect(readRunJournal(file)).rejects.toMatchObject({ code: "INVALID_RUN_EVENT" });
    }
  });

  it("rejects unknown run-created fields and unsupported prerelease identities", () => {
    expect(() => decodeRunEvent({ ...created(), extra: true })).toThrow(PaperflowError);
    const event = created();
    expect(() => decodeRunEvent({ ...event, data: { ...event.data, source: { path: "../outside", sha256: "a".repeat(64) } } })).toThrow(PaperflowError);
    expect(() => decodeRunEvent({ ...event, run_id: `legacy-${"a".repeat(24)}` })).toThrow(PaperflowError);
    expect(() => decodeRunEvent({ ...event, actor: "migration" })).toThrow(PaperflowError);
  });

  it("uses the stable run-id error outside event decoding", () => {
    expect(() => assertRunId("latest")).toThrowError(expect.objectContaining({ code: "INVALID_RUN_ID" }));
    expect(() => decodeRunEvent({ ...created(), run_id: "latest" })).toThrowError(
      expect.objectContaining({ code: "INVALID_RUN_EVENT" }),
    );
  });

  it("rejects empty repair check identity and agent-direct as a normal rebound provider", () => {
    const base = created();
    expect(() => decodeRunEvent({
      ...base,
      kind: "stage.entered",
      data: {
        stage_id: "S5",
        round: 1,
        capability_ids: [],
        route: {
          kind: "repair",
          blocked_event_id: `evt-${randomUUID()}`,
          receipt: { path: "evidence/receipt.json", sha256: "a".repeat(64) },
          failed_check_ids: [],
        },
      },
    })).toThrow(PaperflowError);
    expect(() => decodeRunEvent({
      ...base,
      kind: "provider.rebound",
      data: {
        stage_id: "S0",
        round: 1,
        capability_id: "research.ideation",
        started_work_receipt: { path: "evidence/work.json", sha256: "b".repeat(64) },
        old_provider_id: "agent-direct",
        new_provider_id: "codex",
        candidate_resolution_fingerprint: "c".repeat(64),
        authorized_by: "user",
        reason: "retry",
      },
    })).toThrow(PaperflowError);
  });

  it("rejects a schema-valid event whose canonical line exceeds the journal line limit", () => {
    const base = created();
    const failedCheckIds = Array.from(
      { length: 64 },
      (_, index) => `check.${String(index).padStart(2, "0")}.${"x".repeat(4050)}`,
    );
    expect(() => encodeRunEvent({
      ...base,
      kind: "stage.entered",
      data: {
        stage_id: "S5",
        round: 1,
        capability_ids: [],
        route: {
          kind: "repair",
          blocked_event_id: `evt-${randomUUID()}`,
          receipt: { path: "evidence/receipt.json", sha256: "a".repeat(64) },
          failed_check_ids: failedCheckIds,
        },
      },
    } as RunEventV1)).toThrowError(/line byte limit/u);
  });
});
