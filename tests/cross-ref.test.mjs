import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mintCrossRef,
  attachCoworkId,
  resolveCrossRef,
  appendMintEvent,
  validateVerdict,
  persistVerdict,
  VerdictValidationError,
} from "../scripts/lib/cross-ref.mjs";
import { appendEvent, readEvents } from "../scripts/lib/state-log.mjs";

// Test fixture: seed an interview_skipped event so advance.mjs's interview
// gate doesn't block on the FIRST phase_transition. These tests predate the
// interview phase and exercise verdict-shape semantics, not bootstrap flow.
function seedInterviewSkipped(stateFile) {
  appendEvent(stateFile, {
    phase: "_interview",
    event_type: "interview_skipped",
    owner: "test",
    extra: { reason: "cross-ref verdict test", plan_md_source: "example" },
  });
}

function validPassVerdict(overrides = {}) {
  const cr = mintCrossRef({ phase: "C", event_type: "auditor_dispatch", caller: "auditor" });
  return {
    verdict: "pass",
    phase: "C",
    gate_name: "phase-c",
    gate_exit_code: 0,
    codex_blocker_count: 0,
    codex_high_count: 0,
    codex_dispatch_id: "task-mo6jy8vz-abcdef",
    cross_ref_id: cr.flowforge_id,
    codex_artifact_path: ".flowforge/artifacts/run-42/auditor-review.md",
    deliverables_covered: ["cross-ref.mjs", "auditor skill"],
    deliverables_missing: [],
    remediation: null,
    ...overrides,
  };
}

function mkTmp() {
  return mkdtempSync(join(tmpdir(), "flowforge-cross-ref-"));
}

function writeCoworkDispatchComplete(
  ledgerPath,
  { flow_id, job_id, owner = "codex", schema_version = 1 },
) {
  const entry = {
    schema_version,
    timestamp: new Date().toISOString(),
    flow_id,
    phase: "codex_dispatch_complete",
    owner,
    extra: { job_id, status: "ok" },
  };
  appendFileSync(ledgerPath, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

test("mintCrossRef returns the expected shape", () => {
  const cr = mintCrossRef({ phase: "C", event_type: "auditor_dispatch", caller: "orchestrator" });
  assert.equal(cr.cowork_id, null);
  assert.equal(typeof cr.flowforge_id, "string");
  assert.ok(cr.flowforge_id.length > 0);
  assert.match(cr.flowforge_id, /^[a-z0-9]+-[a-z0-9]{6}$/);
  assert.equal(cr.phase, "C");
  assert.equal(cr.event_type, "auditor_dispatch");
  assert.equal(cr.caller, "orchestrator");
});

test("mintCrossRef rejects missing required fields", () => {
  assert.throws(() => mintCrossRef({ event_type: "x", caller: "y" }), /phase/);
  assert.throws(() => mintCrossRef({ phase: "A", caller: "y" }), /event_type/);
  assert.throws(() => mintCrossRef({ phase: "A", event_type: "x" }), /caller/);
});

test("mintCrossRef produces 1000 unique IDs with no collisions", () => {
  const ids = new Set();
  for (let i = 0; i < 1000; i += 1) {
    const { flowforge_id } = mintCrossRef({
      phase: "C",
      event_type: "e",
      caller: "c",
    });
    assert.ok(!ids.has(flowforge_id), `collision at iteration ${i}: ${flowforge_id}`);
    ids.add(flowforge_id);
  }
  assert.equal(ids.size, 1000);
});

test("attachCoworkId rejects null/empty cowork_dispatch_id", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    // Need a mint event on file first so the attach-requires-mint check
    // isn't the one failing — we want the dispatch-id check to fire.
    const cr = mintCrossRef({ phase: "C", event_type: "e", caller: "o" });
    appendMintEvent(stateFile, cr);

    assert.throws(
      () => attachCoworkId(stateFile, cr.flowforge_id, null),
      /cowork_dispatch_id must be a non-empty string/,
    );
    assert.throws(
      () => attachCoworkId(stateFile, cr.flowforge_id, ""),
      /cowork_dispatch_id must be a non-empty string/,
    );
    assert.throws(
      () => attachCoworkId(stateFile, cr.flowforge_id, undefined),
      /cowork_dispatch_id must be a non-empty string/,
    );
    assert.throws(
      () => attachCoworkId(stateFile, cr.flowforge_id, 123),
      /cowork_dispatch_id must be a non-empty string/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachCoworkId rejects invalid flowforge_id and stateFile", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    assert.throws(() => attachCoworkId(null, "x", "y"), /stateFile path is required/);
    assert.throws(() => attachCoworkId(stateFile, "", "y"), /flowforge_id/);
    assert.throws(() => attachCoworkId(stateFile, null, "y"), /flowforge_id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachCoworkId REJECTS attach-before-mint (invariant 3)", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    // No mint event ever appended.
    assert.throws(
      () => attachCoworkId(stateFile, "never-minted-id", "cowork-dispatch-xyz"),
      /no crossref_minted event found/,
    );
    // And even with other unrelated events on the ledger, the absence of
    // a mint for THIS flowforge_id must still throw.
    appendEvent(stateFile, { phase: "A", event_type: "phase_start", owner: "o" });
    assert.throws(
      () => attachCoworkId(stateFile, "still-never-minted", "cowork-dispatch-xyz"),
      /no crossref_minted event found/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachCoworkId is append-only: original mint event bytes unchanged", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    const cr = mintCrossRef({
      phase: "C",
      event_type: "auditor_dispatch",
      caller: "orchestrator",
    });
    appendMintEvent(stateFile, cr);

    const rawBefore = readFileSync(stateFile, "utf8");
    const linesBefore = rawBefore.split("\n").filter((l) => l.length > 0);
    assert.equal(linesBefore.length, 1);

    attachCoworkId(stateFile, cr.flowforge_id, "cowork-dispatch-xyz");

    const rawAfter = readFileSync(stateFile, "utf8");
    const linesAfter = rawAfter.split("\n").filter((l) => l.length > 0);
    assert.equal(linesAfter.length, 2);
    // Byte-for-byte unchanged: the mint line is exactly what it was.
    assert.equal(linesAfter[0], linesBefore[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachCoworkId appends a crossref_attached event carrying both IDs", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    const cr = mintCrossRef({
      phase: "C",
      event_type: "auditor_dispatch",
      caller: "orchestrator",
    });
    appendMintEvent(stateFile, cr);
    const attached = attachCoworkId(stateFile, cr.flowforge_id, "cowork-dispatch-xyz");
    assert.equal(attached.event_type, "crossref_attached");
    assert.equal(attached.phase, "C");
    assert.equal(attached.extra.flowforge_id, cr.flowforge_id);
    assert.equal(attached.extra.cowork_id, "cowork-dispatch-xyz");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef on missing flowforge entry returns missing_flowforge", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    appendEvent(stateFile, {
      phase: "C",
      event_type: "phase_start",
      owner: "orchestrator",
    });
    writeCoworkDispatchComplete(coworkLedger, {
      flow_id: "flowforge-phase-c",
      job_id: "task-abc",
    });
    const result = resolveCrossRef(stateFile, coworkLedger, "does-not-exist-123");
    assert.deepEqual(result, { error: "missing_flowforge" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef on missing cowork entry returns missing_cowork (no throw)", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    const cr = mintCrossRef({ phase: "C", event_type: "auditor_dispatch", caller: "orchestrator" });
    appendMintEvent(stateFile, cr);
    // No attach event yet → cowork-side is absent.
    writeFileSync(coworkLedger, "", "utf8");
    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.deepEqual(result, { error: "missing_cowork" });

    // Even if we attach to a dispatch id that doesn't exist in cowork's
    // ledger, we still report missing_cowork rather than throwing.
    attachCoworkId(stateFile, cr.flowforge_id, "task-missing");
    const result2 = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.deepEqual(result2, { error: "missing_cowork" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef on missing cowork ledger file returns missing_cowork (no throw)", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "absent-ledger.jsonl");
  try {
    const cr = mintCrossRef({ phase: "C", event_type: "e", caller: "o" });
    appendMintEvent(stateFile, cr);
    attachCoworkId(stateFile, cr.flowforge_id, "task-xyz");
    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.deepEqual(result, { error: "missing_cowork" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef end-to-end: mint → append → cowork dispatch → attach → resolve", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    // 1. mint
    const cr = mintCrossRef({
      phase: "C",
      event_type: "auditor_dispatch",
      caller: "orchestrator",
    });
    // 2. append mint event to flowforge
    appendMintEvent(stateFile, cr);
    // 3. synthesize cowork-side codex_dispatch_complete (what the MCP tool writes)
    writeCoworkDispatchComplete(coworkLedger, {
      flow_id: "flowforge-phase-c",
      job_id: "task-mo6jy8vz-abcdef",
    });
    // 4. attach
    attachCoworkId(stateFile, cr.flowforge_id, "task-mo6jy8vz-abcdef");
    // 5. resolve
    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.ok(!("error" in result), `unexpected error: ${JSON.stringify(result)}`);
    assert.equal(result.flowforge_event.event_type, "crossref_minted");
    assert.equal(result.flowforge_event.extra.flowforge_id, cr.flowforge_id);
    assert.equal(result.cowork_event.phase, "codex_dispatch_complete");
    assert.equal(result.cowork_event.extra.job_id, "task-mo6jy8vz-abcdef");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef correctly pairs entries when cowork ledger has many unrelated rows", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    const cr = mintCrossRef({ phase: "C", event_type: "e", caller: "o" });
    appendMintEvent(stateFile, cr);

    for (let i = 0; i < 50; i += 1) {
      writeCoworkDispatchComplete(coworkLedger, {
        flow_id: "other-flow",
        job_id: `task-noise-${i}`,
      });
    }
    const target = "task-target-abc";
    writeCoworkDispatchComplete(coworkLedger, { flow_id: "other-flow", job_id: target });
    for (let i = 0; i < 50; i += 1) {
      writeCoworkDispatchComplete(coworkLedger, {
        flow_id: "other-flow",
        job_id: `task-noise-after-${i}`,
      });
    }
    attachCoworkId(stateFile, cr.flowforge_id, target);

    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.ok(!("error" in result));
    assert.equal(result.cowork_event.extra.job_id, target);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef tolerates malformed cowork ledger lines", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    const cr = mintCrossRef({ phase: "C", event_type: "e", caller: "o" });
    appendMintEvent(stateFile, cr);
    appendFileSync(coworkLedger, "not json at all\n", "utf8");
    appendFileSync(coworkLedger, "{half: broken\n", "utf8");
    writeCoworkDispatchComplete(coworkLedger, {
      flow_id: "flowforge-phase-c",
      job_id: "task-good",
    });
    appendFileSync(coworkLedger, "another garbage line\n", "utf8");
    attachCoworkId(stateFile, cr.flowforge_id, "task-good");

    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.ok(!("error" in result));
    assert.equal(result.cowork_event.extra.job_id, "task-good");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef surfaces unsupported cowork schema as a typed error", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    const cr = mintCrossRef({ phase: "C", event_type: "e", caller: "o" });
    appendMintEvent(stateFile, cr);
    // Simulate a future cowork schema version that we don't understand.
    writeCoworkDispatchComplete(coworkLedger, {
      flow_id: "flowforge-phase-c",
      job_id: "task-future",
      schema_version: 99,
    });
    attachCoworkId(stateFile, cr.flowforge_id, "task-future");

    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.deepEqual(result, { error: "unsupported_cowork_schema" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCrossRef input validation: all three args required", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    assert.throws(() => resolveCrossRef(null, coworkLedger, "id"), /stateFile/);
    assert.throws(() => resolveCrossRef(stateFile, null, "id"), /coworkLedgerPath/);
    assert.throws(() => resolveCrossRef(stateFile, coworkLedger, null), /crossref_id/);
    assert.throws(() => resolveCrossRef(stateFile, coworkLedger, ""), /crossref_id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachCoworkId latest-attach-wins when multiple attaches exist", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  const coworkLedger = join(dir, "cowork-ledger.jsonl");
  try {
    const cr = mintCrossRef({ phase: "C", event_type: "e", caller: "o" });
    appendMintEvent(stateFile, cr);

    attachCoworkId(stateFile, cr.flowforge_id, "task-first");
    attachCoworkId(stateFile, cr.flowforge_id, "task-second");

    writeCoworkDispatchComplete(coworkLedger, { flow_id: "f", job_id: "task-first" });
    writeCoworkDispatchComplete(coworkLedger, { flow_id: "f", job_id: "task-second" });

    const result = resolveCrossRef(stateFile, coworkLedger, cr.flowforge_id);
    assert.ok(!("error" in result));
    assert.equal(result.cowork_event.extra.job_id, "task-second");

    // Append-only confirmation: both attaches still present in STATE.jsonl.
    const events = readEvents(stateFile);
    const attaches = events.filter((e) => e.event_type === "crossref_attached");
    assert.equal(attaches.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- validateVerdict / persistVerdict ----

test("validateVerdict accepts a well-formed pass verdict", () => {
  const v = validPassVerdict();
  const result = validateVerdict(v);
  assert.equal(result, v);
});

test("validateVerdict rejects non-object verdicts", () => {
  assert.throws(() => validateVerdict(null), VerdictValidationError);
  assert.throws(() => validateVerdict(undefined), VerdictValidationError);
  assert.throws(() => validateVerdict("pass"), VerdictValidationError);
  assert.throws(() => validateVerdict([]), VerdictValidationError);
});

test("validateVerdict rejects bad verdict status", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ verdict: "maybe" })),
    (err) => err instanceof VerdictValidationError && err.field === "verdict",
  );
});

test("validateVerdict rejects missing phase", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ phase: "" })),
    (err) => err instanceof VerdictValidationError && err.field === "phase",
  );
});

test("validateVerdict rejects missing gate_name", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ gate_name: undefined })),
    (err) => err instanceof VerdictValidationError && err.field === "gate_name",
  );
});

test("validateVerdict rejects pass verdict missing cross_ref_id", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ cross_ref_id: null })),
    (err) => err instanceof VerdictValidationError && err.field === "cross_ref_id",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ cross_ref_id: "" })),
    (err) => err instanceof VerdictValidationError && err.field === "cross_ref_id",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ cross_ref_id: undefined })),
    (err) => err instanceof VerdictValidationError && err.field === "cross_ref_id",
  );
});

test("validateVerdict rejects pass verdict with malformed cross_ref_id", () => {
  // must match mintCrossRef's ts-base36 + "-" + 6-char suffix shape
  assert.throws(
    () => validateVerdict(validPassVerdict({ cross_ref_id: "nope" })),
    (err) => err instanceof VerdictValidationError && err.field === "cross_ref_id",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ cross_ref_id: "12345" })),
    (err) => err instanceof VerdictValidationError && err.field === "cross_ref_id",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ cross_ref_id: "abc-XYZABC" })),
    // upper-case not produced by mintCrossRef
    (err) => err instanceof VerdictValidationError && err.field === "cross_ref_id",
  );
});

test("validateVerdict rejects pass verdict missing codex_dispatch_id", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_dispatch_id: null })),
    (err) => err instanceof VerdictValidationError && err.field === "codex_dispatch_id",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_dispatch_id: "" })),
    (err) => err instanceof VerdictValidationError && err.field === "codex_dispatch_id",
  );
});

test("validateVerdict accepts block verdicts without cross_ref_id or codex_dispatch_id", () => {
  // Block verdicts don't advance, so the cross-vendor provenance is
  // optional. Missing cross_ref_id / codex_dispatch_id on block is legal.
  const blockWithNothing = {
    verdict: "block",
    phase: "C",
    gate_name: "phase-c",
    gate_exit_code: 2,
    codex_blocker_count: 1,
    codex_high_count: 0,
    codex_dispatch_id: null,
    cross_ref_id: null,
    codex_artifact_path: null,
    deliverables_covered: [],
    deliverables_missing: ["foo"],
    remediation: "see artifact",
  };
  const result = validateVerdict(blockWithNothing);
  assert.equal(result, blockWithNothing);
});

test("persistVerdict roundtrips a valid pass verdict", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    const v = validPassVerdict();
    const entry = persistVerdict(stateFile, v);
    assert.equal(entry.event_type, "auditor_verdict");
    assert.equal(entry.owner, "auditor");
    assert.equal(entry.phase, "C");
    assert.equal(entry.extra.gate_name, "phase-c");
    assert.equal(entry.extra.status, "pass");
    assert.equal(entry.extra.cross_ref_id, v.cross_ref_id);
    assert.equal(entry.extra.codex_dispatch_id, v.codex_dispatch_id);
    // review_full_text deliberately NOT persisted inline (see SKILL.md).
    assert.equal(entry.extra.review_full_text, undefined);

    const events = readEvents(stateFile);
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, "auditor_verdict");
    assert.equal(events[0].extra.cross_ref_id, v.cross_ref_id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistVerdict roundtrips a valid block verdict", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    const v = {
      verdict: "block",
      phase: "C",
      gate_name: "phase-c",
      gate_exit_code: 2,
      codex_blocker_count: 2,
      codex_high_count: 3,
      codex_dispatch_id: null,
      cross_ref_id: null,
      codex_artifact_path: null,
      deliverables_covered: [],
      deliverables_missing: ["cross-ref runtime"],
      remediation: "wire validateVerdict into advance.mjs",
    };
    const entry = persistVerdict(stateFile, v);
    assert.equal(entry.extra.status, "block");
    assert.equal(entry.extra.cross_ref_id, null);
    assert.equal(entry.extra.codex_dispatch_id, null);
    assert.deepEqual(entry.extra.deliverables_missing, ["cross-ref runtime"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistVerdict rejects invalid verdicts WITHOUT writing to STATE.jsonl", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    assert.throws(
      () => persistVerdict(stateFile, validPassVerdict({ cross_ref_id: "" })),
      VerdictValidationError,
    );
    // No file should have been created — appendEvent never fired.
    assert.throws(() => readFileSync(stateFile, "utf8"), /ENOENT/);

    assert.throws(
      () => persistVerdict(stateFile, validPassVerdict({ codex_dispatch_id: null })),
      VerdictValidationError,
    );
    assert.throws(() => readFileSync(stateFile, "utf8"), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistVerdict requires stateFile path", () => {
  assert.throws(() => persistVerdict(null, validPassVerdict()), /stateFile/);
  assert.throws(() => persistVerdict("", validPassVerdict()), /stateFile/);
});

test("persistVerdict does not leak partial state when validation throws mid-process", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    // Seed with a benign event so the file exists.
    appendEvent(stateFile, { phase: "C", event_type: "phase_start", owner: "orchestrator" });
    const sizeBefore = readFileSync(stateFile, "utf8").length;

    assert.throws(
      () => persistVerdict(stateFile, validPassVerdict({ verdict: "unknown" })),
      VerdictValidationError,
    );

    // The ledger file exists from the seed, but the invalid verdict
    // must not have appended anything — size unchanged.
    const sizeAfter = readFileSync(stateFile, "utf8").length;
    assert.equal(sizeAfter, sizeBefore);
    const events = readEvents(stateFile);
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, "phase_start");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VerdictValidationError carries a typed error code for orchestrator routing", () => {
  try {
    validateVerdict(validPassVerdict({ cross_ref_id: null }));
    assert.fail("should have thrown");
  } catch (err) {
    assert.ok(err instanceof VerdictValidationError);
    assert.equal(err.name, "VerdictValidationError");
    assert.equal(err.code, "verdict_invalid");
    assert.equal(err.field, "cross_ref_id");
  }
});

test("validateVerdict rejects pass verdict with non-zero gate_exit_code", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ gate_exit_code: 2 })),
    (err) => err instanceof VerdictValidationError && err.field === "gate_exit_code",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ gate_exit_code: 1 })),
    (err) => err instanceof VerdictValidationError && err.field === "gate_exit_code",
  );
});

test("validateVerdict rejects pass verdict with codex_blocker_count > 0", () => {
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_blocker_count: 1 })),
    (err) => err instanceof VerdictValidationError && err.field === "codex_blocker_count",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_blocker_count: 5 })),
    (err) => err instanceof VerdictValidationError && err.field === "codex_blocker_count",
  );
});

test("validateVerdict rejects pass verdict with codex_high_count > 0 when deferred is absent", () => {
  // After the Phase D carry-forward, a pass verdict with codex_high_count>0
  // is legal iff `deferred` carries each HIGH. Absence of `deferred` still
  // rejects — just under a different error field now.
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_high_count: 1 })),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
});

test("validateVerdict accepts pass verdict with null gate_exit_code/counts (edge path)", () => {
  // null/undefined pass-through: the orchestrator may not always populate
  // these on unusual code paths. The common path populates them all to 0.
  const v = validPassVerdict({
    gate_exit_code: null,
    codex_blocker_count: null,
    codex_high_count: null,
  });
  const result = validateVerdict(v);
  assert.equal(result, v);
});

test("validateVerdict on block verdict ignores gate_exit_code + blocker/high counts", () => {
  // A block verdict doesn't advance, so self-consistency with non-zero
  // counts is exactly what block verdicts express — they must not trip
  // the pass-only guards.
  const v = {
    verdict: "block",
    phase: "C",
    gate_name: "phase-c",
    gate_exit_code: 2,
    codex_blocker_count: 3,
    codex_high_count: 5,
    codex_dispatch_id: null,
    cross_ref_id: null,
    codex_artifact_path: null,
    deliverables_covered: [],
    deliverables_missing: ["something"],
    remediation: "fix blockers",
  };
  const result = validateVerdict(v);
  assert.equal(result, v);
});

// ---- Phase D carry-forward: `deferred` field on pass verdicts ----

test("validateVerdict accepts pass verdict with codex_high_count>0 when deferred carries each HIGH", () => {
  const v = validPassVerdict({
    codex_high_count: 2,
    deferred: [
      { finding_id: "H-01", severity: "HIGH", rationale: "tracked in Phase E: legacy auth rewrite" },
      { finding_id: "H-02", severity: "HIGH", rationale: "filed as issue #42, deferred per scope bound" },
    ],
  });
  const result = validateVerdict(v);
  assert.equal(result, v);
});

test("validateVerdict rejects pass verdict with codex_high_count>0 and no deferred array", () => {
  assert.throws(
    () =>
      validateVerdict(validPassVerdict({ codex_high_count: 1 })),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_high_count: 1, deferred: null })),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
  assert.throws(
    () => validateVerdict(validPassVerdict({ codex_high_count: 1, deferred: "not-an-array" })),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
});

test("validateVerdict rejects pass verdict when deferred.length !== codex_high_count", () => {
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 2,
          deferred: [{ finding_id: "H-1", severity: "HIGH", rationale: "x" }],
        }),
      ),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 1,
          deferred: [
            { finding_id: "H-1", severity: "HIGH", rationale: "x" },
            { finding_id: "H-2", severity: "HIGH", rationale: "y" },
          ],
        }),
      ),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
});

test("validateVerdict rejects deferred entries with missing finding_id / rationale", () => {
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 1,
          deferred: [{ severity: "HIGH", rationale: "x" }],
        }),
      ),
    (err) => err instanceof VerdictValidationError && err.field === "deferred[0].finding_id",
  );
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 1,
          deferred: [{ finding_id: "H-1", severity: "HIGH" }],
        }),
      ),
    (err) => err instanceof VerdictValidationError && err.field === "deferred[0].rationale",
  );
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 1,
          deferred: [{ finding_id: "H-1", severity: "HIGH", rationale: "" }],
        }),
      ),
    (err) => err instanceof VerdictValidationError && err.field === "deferred[0].rationale",
  );
});

test("validateVerdict rejects deferred entries with severity other than HIGH", () => {
  // MEDIUM/BLOCKER/LOW all rejected: the `deferred` array is strictly a HIGH
  // ledger. MEDIUMs belong in the blind-review artifact; BLOCKER cannot be
  // deferred on a pass at all.
  for (const bad of ["MEDIUM", "BLOCKER", "LOW", "high", "medium", ""]) {
    assert.throws(
      () =>
        validateVerdict(
          validPassVerdict({
            codex_high_count: 1,
            deferred: [{ finding_id: "X-1", severity: bad, rationale: "x" }],
          }),
        ),
      (err) => err instanceof VerdictValidationError && err.field === "deferred[0].severity",
    );
  }
});

test("validateVerdict rejects duplicate finding_id in deferred", () => {
  // Duplicate IDs under-report HIGH debt: length passes but only one real
  // HIGH is tracked. Reject at the validator boundary.
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 2,
          deferred: [
            { finding_id: "H-1", severity: "HIGH", rationale: "first" },
            { finding_id: "H-1", severity: "HIGH", rationale: "second-claim-same-id" },
          ],
        }),
      ),
    (err) =>
      err instanceof VerdictValidationError &&
      err.field === "deferred[1].finding_id" &&
      /duplicated/.test(err.message),
  );
});

test("validateVerdict rejects MEDIUM entry in any deferred position, even alongside required HIGHs", () => {
  // Previously, mixing MEDIUM entries was documented as allowed; the length
  // invariant silently rejected such shapes anyway. Doc + code now agree:
  // MEDIUM is strictly forbidden in `deferred`. Keep a test pinning the rule.
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 1,
          deferred: [
            { finding_id: "H-1", severity: "HIGH", rationale: "x" },
            { finding_id: "M-1", severity: "MEDIUM", rationale: "y" },
          ],
        }),
      ),
    (err) => err instanceof VerdictValidationError && /deferred/.test(err.field),
  );
});

test("validateVerdict: pass with codex_high_count=0 and deferred omitted still passes", () => {
  // Backwards-compat: the absence of `deferred` on a pass verdict that
  // had zero HIGH findings must remain legal — this is the Phase B default.
  const v = validPassVerdict({ codex_high_count: 0 });
  assert.equal("deferred" in v, false);
  const result = validateVerdict(v);
  assert.equal(result, v);
});

test("validateVerdict rejects pass with codex_high_count=0 and non-empty deferred", () => {
  // Blind-review MEDIUM: a deferred array must NOT manufacture HIGH debt
  // on a zero-HIGH verdict. `null`/`undefined` remain legal; `[]` is legal
  // (same semantic as null); a populated array is a protocol violation.
  assert.throws(
    () =>
      validateVerdict(
        validPassVerdict({
          codex_high_count: 0,
          deferred: [
            { finding_id: "H-phantom", severity: "HIGH", rationale: "x" },
          ],
        }),
      ),
    (err) => err instanceof VerdictValidationError && err.field === "deferred",
  );
  // But an EMPTY array must still be accepted (operationally equivalent to
  // null/omitted; preserves ergonomics for callers that always pass `[]`).
  const vEmpty = validPassVerdict({ codex_high_count: 0, deferred: [] });
  const result = validateVerdict(vEmpty);
  assert.equal(result, vEmpty);
});

test("persistVerdict round-trips the deferred field through the ledger", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    const v = validPassVerdict({
      codex_high_count: 1,
      deferred: [
        { finding_id: "H-deferred-sample", severity: "HIGH", rationale: "tracked in follow-up PR" },
      ],
    });
    const entry = persistVerdict(stateFile, v);
    assert.equal(entry.extra.status, "pass");
    assert.deepEqual(entry.extra.deferred, v.deferred);

    const events = readEvents(stateFile);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].extra.deferred, v.deferred);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistVerdict stores deferred=null when the verdict omits it", () => {
  const dir = mkTmp();
  const stateFile = join(dir, "STATE.jsonl");
  try {
    const v = validPassVerdict(); // no deferred, high_count=0
    const entry = persistVerdict(stateFile, v);
    assert.equal(entry.extra.deferred, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("advance.mjs reconstructs deferred from persisted event and validates it", async () => {
  // End-to-end happy path for Phase D carry-forward: a pass verdict with
  // deferred HIGHs persists via persistVerdict, then advance.mjs reads the
  // event back, reconstructs the validator input shape (including the
  // deferred array), and revalidates. Previously the `deferred` field was
  // silently dropped during reconstruction — advance.mjs would treat a
  // codex_high_count>0 pass as a malformed verdict and refuse to advance.
  // Adversarial review noted this happy path was untested end-to-end.
  const { runAdvance } = await import("../scripts/advance.mjs");
  const { resolvePaths } = await import("../scripts/lib/paths.mjs");

  const dir = mkTmp();
  const { stateFile } = resolvePaths(dir);
  try {
    seedInterviewSkipped(stateFile);
    const v = validPassVerdict({
      phase: "phase-d-carry",
      codex_high_count: 1,
      deferred: [
        { finding_id: "H-carry", severity: "HIGH", rationale: "defer to Phase E" },
      ],
    });
    persistVerdict(stateFile, v);

    let stdoutBuf = "";
    let stderrBuf = "";
    const code = await runAdvance({
      fromPhase: "phase-d-carry",
      toPhase: "phase-e-next",
      workspaceRoot: dir,
      stdoutWrite: (s) => { stdoutBuf += s; },
      stderrWrite: (s) => { stderrBuf += s; },
    });
    assert.equal(
      code,
      0,
      `advance must return 0 for a valid deferred-pass verdict (stderr=${stderrBuf})`,
    );
    assert.match(stdoutBuf, /advanced phase-d-carry -> phase-e-next/);

    // The phase_transition should carry the same cross_ref_id as the verdict.
    const events = readEvents(stateFile);
    const pt = events.find((e) => e.event_type === "phase_transition");
    assert.ok(pt);
    assert.equal(pt.extra.cross_ref_id, v.cross_ref_id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("advance.mjs refuses to advance when persisted deferred is missing from a HIGH>0 pass", async () => {
  // Negative variant of the above: if the persisted event somehow lacks the
  // `deferred` field (e.g. a legacy event from before the carry-forward
  // shipped) but still claims codex_high_count>0, advance must refuse. This
  // is the contract that keeps stale pre-carry-forward verdicts from
  // advancing silently after the validator tightens.
  const { runAdvance } = await import("../scripts/advance.mjs");
  const { resolvePaths } = await import("../scripts/lib/paths.mjs");
  const { mkdirSync } = await import("node:fs");
  const { dirname } = await import("node:path");

  const dir = mkTmp();
  const { stateFile } = resolvePaths(dir);
  mkdirSync(dirname(stateFile), { recursive: true });
  try {
    seedInterviewSkipped(stateFile);
    // Hand-craft a persisted verdict WITHOUT deferred but claiming a HIGH.
    // (persistVerdict would reject this; we're simulating a pre-migration
    // ledger row a fresh advance would encounter.)
    const legacyEvent = {
      schema_version: 2,
      timestamp: new Date().toISOString(),
      phase: "legacy-phase",
      event_type: "auditor_verdict",
      owner: "auditor",
      extra: {
        status: "pass",
        gate_name: "legacy",
        gate_exit_code: 0,
        codex_blocker_count: 0,
        codex_high_count: 1, // claims a HIGH
        codex_dispatch_id: "task-legacy-abc",
        cross_ref_id: "legacymint-abcdef",
        codex_artifact_path: null,
        deliverables_covered: [],
        deliverables_missing: [],
        remediation: null,
        // intentionally no `deferred` field
      },
    };
    appendFileSync(stateFile, JSON.stringify(legacyEvent) + "\n");

    let stderrBuf = "";
    const code = await runAdvance({
      fromPhase: "legacy-phase",
      toPhase: "next-phase",
      workspaceRoot: dir,
      stdoutWrite: () => {},
      stderrWrite: (s) => { stderrBuf += s; },
    });
    assert.notEqual(code, 0, "advance must refuse a stale HIGH-count pass lacking deferred");
    assert.match(stderrBuf, /deferred/, "error message should cite the missing deferred field");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
