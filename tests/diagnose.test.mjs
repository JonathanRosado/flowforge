import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectPhaseStuck,
  detectGateRepeatedlyBlocked,
  detectGateFlapping,
  detectRalphExhausted,
  detectUnresolvedEscalations,
  detectBudgetExceeded,
  detectSchemaDrift,
  runDiagnoseHeuristics,
  runDiagnoseFromFile,
  renderFindings,
  renderFindingsJson,
  DIAGNOSE_SCHEMA_VERSION,
  SEVERITY_RANK,
} from "../scripts/diagnose.mjs";

// Keep test events small and deterministic. timestamp is the only time-sensitive field.
function ev(partial) {
  return {
    schema_version: 2,
    timestamp: partial.timestamp ?? "2026-04-20T00:00:00.000Z",
    owner: partial.owner ?? "test",
    phase: partial.phase ?? "A",
    event_type: partial.event_type,
    extra: partial.extra ?? {},
  };
}

test("detectPhaseStuck: no findings when phase_start is recent", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T10:00:00.000Z" })];
  assert.equal(detectPhaseStuck(events, { now }), null);
});

test("detectPhaseStuck: emits HIGH when phase_start >24h ago and no phase_complete", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-19T10:00:00.000Z" })];
  const f = detectPhaseStuck(events, { now });
  assert.ok(f);
  assert.equal(f.severity, "high");
  assert.equal(f.id, "phase_stuck");
  assert.equal(f.details.phases.length, 1);
  assert.equal(f.details.phases[0].phase, "A");
  assert.ok(f.details.phases[0].ageHours >= 24);
});

test("detectPhaseStuck: NOT stuck when phase_complete arrives after phase_start", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-18T10:00:00.000Z" }),
    ev({ event_type: "phase_complete", phase: "A", timestamp: "2026-04-19T10:00:00.000Z" }),
  ];
  assert.equal(detectPhaseStuck(events, { now }), null);
});

test("detectPhaseStuck: specialist_dispatch counts as a phase-start signal", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [
    ev({ event_type: "specialist_dispatch", phase: "A", timestamp: "2026-04-19T00:00:00.000Z" }),
  ];
  const f = detectPhaseStuck(events, { now });
  assert.ok(f, "specialist_dispatch at 36h must register as phase-start");
  assert.equal(f.details.phases[0].phase, "A");
});

test("detectPhaseStuck: phase_transition completes from_phase, starts to_phase", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [
    ev({ event_type: "specialist_dispatch", phase: "A", timestamp: "2026-04-18T00:00:00.000Z" }),
    ev({ event_type: "phase_transition", phase: "A", timestamp: "2026-04-19T00:00:00.000Z", extra: { from_phase: "A", to_phase: "B" } }),
    // B started 37h ago; no matching complete
  ];
  const f = detectPhaseStuck(events, { now });
  assert.ok(f);
  // A should NOT be in the stuck list (it was completed by the transition)
  const phases = f.details.phases.map((p) => p.phase);
  assert.ok(!phases.includes("A"), "A was completed via phase_transition");
  assert.ok(phases.includes("B"), "B is the new current phase and is stuck");
});

test("detectPhaseStuck: multiple phases each tracked independently", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-19T10:00:00.000Z" }), // 26h — stuck
    ev({ event_type: "phase_start", phase: "B", timestamp: "2026-04-20T11:00:00.000Z" }), // 1h — fine
    ev({ event_type: "phase_start", phase: "C", timestamp: "2026-04-17T10:00:00.000Z" }), // 74h
    ev({ event_type: "phase_complete", phase: "C", timestamp: "2026-04-18T10:00:00.000Z" }),
  ];
  const f = detectPhaseStuck(events, { now });
  assert.ok(f);
  assert.equal(f.details.phases.length, 1);
  assert.equal(f.details.phases[0].phase, "A");
});

test("detectGateRepeatedlyBlocked: 3 consecutive blocks → HIGH", () => {
  const events = [
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build", stderr_preview: "err" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build", stderr_preview: "err" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build", stderr_preview: "most recent err", remediation: "run make clean" } }),
  ];
  const f = detectGateRepeatedlyBlocked(events);
  assert.ok(f);
  assert.equal(f.severity, "high");
  assert.equal(f.details.offenders.length, 1);
  assert.equal(f.details.offenders[0].gate_name, "build");
  assert.equal(f.details.offenders[0].consecutive_blocks, 3);
  assert.match(f.details.offenders[0].last_stderr_preview, /most recent err/);
  assert.equal(f.details.offenders[0].remediation_hint, "run make clean");
});

test("detectGateRepeatedlyBlocked: intervening pass breaks the streak — no finding", () => {
  const events = [
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build" } }),
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "build" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build" } }),
  ];
  assert.equal(detectGateRepeatedlyBlocked(events), null);
});

test("detectGateRepeatedlyBlocked: different gates do not collapse", () => {
  const events = [
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "lint" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "build" } }),
  ];
  assert.equal(detectGateRepeatedlyBlocked(events), null);
});

test("detectGateFlapping: spread blocks in window → MEDIUM, suppressed if consecutive rule fires", () => {
  const events = [
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "flaky" } }),
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "flaky" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "flaky" } }),
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "flaky" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "flaky" } }),
  ];
  const f = detectGateFlapping(events);
  assert.ok(f);
  assert.equal(f.severity, "medium");
  assert.equal(f.id, "gate_flapping");
  assert.equal(f.details.offenders[0].blocks_in_window, 3);
});

test("detectGateFlapping: suppressed when consecutive rule already owns signal", () => {
  const events = [
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "stuck" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "stuck" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "stuck" } }),
  ];
  assert.equal(detectGateFlapping(events), null);
});

test("detectRalphExhausted: dedupes by run_id", () => {
  const events = [
    ev({ event_type: "ralph_exhausted", phase: "A", extra: { run_id: "r_1", max_iter: 50 } }),
    ev({ event_type: "ralph_exhausted", phase: "A", extra: { run_id: "r_1", max_iter: 50 } }),
    ev({ event_type: "ralph_exhausted", phase: "B", extra: { run_id: "r_2", max_iter: 30 } }),
  ];
  const f = detectRalphExhausted(events);
  assert.ok(f);
  assert.equal(f.severity, "high");
  assert.equal(f.details.runs.length, 2);
});

test("detectRalphExhausted: no findings when no exhausted events", () => {
  const events = [
    ev({ event_type: "ralph_complete", phase: "A", extra: { run_id: "r_1" } }),
    ev({ event_type: "ralph_iteration", phase: "A", extra: { run_id: "r_1", iter_num: 1 } }),
  ];
  assert.equal(detectRalphExhausted(events), null);
});

test("detectUnresolvedEscalations: open escalate without resolved twin → HIGH", () => {
  const events = [
    ev({ event_type: "escalate", phase: "A", extra: { escalation_id: "e1", reason: "blocked", to: "lead" } }),
    ev({ event_type: "escalate", phase: "A", extra: { escalation_id: "e2", reason: "needs input" } }),
    ev({ event_type: "escalate_resolved", phase: "A", extra: { escalation_id: "e1" } }),
  ];
  const f = detectUnresolvedEscalations(events);
  assert.ok(f);
  assert.equal(f.details.open.length, 1);
  assert.equal(f.details.open[0].escalation_id, "e2");
});

test("detectBudgetExceeded: returns null when tokenBudget not set", () => {
  const events = [ev({ event_type: "codex_dispatch_complete", phase: "A", extra: { token_usage: { total: 100000 } } })];
  assert.equal(detectBudgetExceeded(events, {}), null);
});

test("detectBudgetExceeded: MEDIUM below 1.5x, HIGH at/above 1.5x", () => {
  const events = [
    ev({ event_type: "codex_dispatch_complete", phase: "A", extra: { token_usage: { total: 40_000 } } }),
    ev({ event_type: "codex_dispatch_complete", phase: "A", extra: { token_usage: { total: 80_000 } } }),
  ];
  const fMedium = detectBudgetExceeded(events, { tokenBudget: 100_000 });
  assert.equal(fMedium.severity, "medium");
  assert.equal(fMedium.details.total, 120_000);

  const events2 = [
    ev({ event_type: "codex_dispatch_complete", phase: "A", extra: { token_usage: { total: 160_000 } } }),
  ];
  const fHigh = detectBudgetExceeded(events2, { tokenBudget: 100_000 });
  assert.equal(fHigh.severity, "high");
});

test("detectBudgetExceeded: returns null when under budget", () => {
  const events = [ev({ event_type: "codex_dispatch_complete", phase: "A", extra: { token_usage: { total: 5_000 } } })];
  assert.equal(detectBudgetExceeded(events, { tokenBudget: 100_000 }), null);
});

test("detectSchemaDrift: newer schema_version → LOW finding", () => {
  const events = [
    { schema_version: 99, timestamp: "2026-04-20T00:00:00.000Z", owner: "writer", phase: "A", event_type: "phase_start" },
  ];
  const f = detectSchemaDrift(events);
  assert.ok(f);
  assert.equal(f.severity, "low");
  assert.equal(f.details.max_seen_version, 99);
});

test("detectSchemaDrift: no finding when all events at/below reader version", () => {
  const events = [ev({ event_type: "phase_start" })];
  assert.equal(detectSchemaDrift(events), null);
});

test("runDiagnoseHeuristics: empty window → empty_ledger finding", () => {
  const out = runDiagnoseHeuristics([]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "empty_ledger");
  assert.equal(out[0].severity, "info");
});

test("runDiagnoseHeuristics: healthy when window non-empty with no issues", () => {
  const out = runDiagnoseHeuristics([ev({ event_type: "phase_start" })], { now: Date.parse("2026-04-20T01:00:00.000Z") });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "healthy");
  assert.equal(out[0].severity, "info");
});

test("runDiagnoseHeuristics: findings ordered HIGH → MEDIUM → LOW → INFO", () => {
  const now = Date.parse("2026-04-20T12:00:00.000Z");
  const events = [
    ev({ event_type: "phase_start", phase: "P", timestamp: "2026-04-19T00:00:00.000Z" }), // 36h old → phase_stuck HIGH
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "x" } }),              // contributes to flapping
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "x" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "x" } }),
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "x" } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "x" } }),              // 3rd in window → MEDIUM flapping
    { schema_version: 99, timestamp: "2026-04-20T00:00:00.000Z", owner: "w", phase: "A", event_type: "crossref_minted", extra: {} }, // LOW schema_drift (not a phase_start so doesn't reset phase_stuck)
  ];
  const out = runDiagnoseHeuristics(events, { now });
  const sevRanks = out.map((f) => SEVERITY_RANK[f.severity]);
  for (let i = 1; i < sevRanks.length; i++) assert.ok(sevRanks[i] >= sevRanks[i - 1]);
  const ids = out.map((f) => f.id);
  assert.ok(ids.includes("phase_stuck"));
  assert.ok(ids.includes("gate_flapping"));
  assert.ok(ids.includes("schema_drift"));
});

test("renderFindingsJson: envelope has schema_version, summary, findings", () => {
  const findings = [{ id: "phase_stuck", severity: "high", message: "m", remediation: "r" }];
  const payload = renderFindingsJson(findings, { entries_inspected: 10, entries_requested: 50 });
  assert.equal(payload.schema_version, DIAGNOSE_SCHEMA_VERSION);
  assert.equal(payload.summary.high, 1);
  assert.equal(payload.summary.medium, 0);
  assert.equal(payload.findings[0].id, "phase_stuck");
  assert.ok(typeof payload.generated_at === "string");
});

test("renderFindings: text format contains severity tags and messages", () => {
  const findings = [
    { id: "phase_stuck", severity: "high", message: "A stuck", remediation: "run X" },
    { id: "healthy", severity: "info", message: "fine", remediation: "" },
  ];
  const text = renderFindings(findings, { entries_inspected: 5, entries_requested: 50 });
  assert.match(text, /\[HIGH\] phase_stuck/);
  assert.match(text, /run X/);
  assert.match(text, /\[INFO\] healthy/);
});

test("runDiagnoseFromFile: missing state file → empty_ledger finding, no throw", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-diag-"));
  const out = runDiagnoseFromFile({ workspaceRoot: ws });
  assert.equal(out.findings[0].id, "empty_ledger");
  assert.equal(out.window.entries_inspected, 0);
});

test("detectGateRepeatedlyBlocked: non-string stderr_preview does not crash", () => {
  const events = [
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "x", stderr_preview: 42 } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "x", stderr_preview: null } }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "x", stderr_preview: { not: "string" } } }),
  ];
  const f = detectGateRepeatedlyBlocked(events);
  assert.ok(f);
  assert.equal(f.details.offenders[0].last_stderr_preview, null);
});

test("detectBudgetExceeded: only sums codex_dispatch_complete and auditor_verdict events", () => {
  const events = [
    ev({ event_type: "some_other_event", extra: { token_usage: { total: 999_999 } } }), // should be ignored
    ev({ event_type: "codex_dispatch_complete", extra: { token_usage: { total: 50_000 } } }),
    ev({ event_type: "auditor_verdict", extra: { token_usage: { total: 60_000 } } }),
  ];
  const f = detectBudgetExceeded(events, { tokenBudget: 100_000 });
  assert.ok(f);
  assert.equal(f.details.total, 110_000);
});

test("runDiagnoseFromFile: reads jsonl and applies heuristics", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-diag-"));
  mkdirSync(join(ws, ".flowforge"), { recursive: true });
  const stateFile = join(ws, ".flowforge", "STATE.jsonl");
  const events = [
    { schema_version: 2, timestamp: "2026-04-19T00:00:00.000Z", owner: "t", phase: "A", event_type: "phase_start" },
    { schema_version: 2, timestamp: "2026-04-19T01:00:00.000Z", owner: "t", phase: "A", event_type: "gate_block", extra: { gate_name: "g" } },
    { schema_version: 2, timestamp: "2026-04-19T01:01:00.000Z", owner: "t", phase: "A", event_type: "gate_block", extra: { gate_name: "g" } },
    { schema_version: 2, timestamp: "2026-04-19T01:02:00.000Z", owner: "t", phase: "A", event_type: "gate_block", extra: { gate_name: "g" } },
  ];
  writeFileSync(stateFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const out = runDiagnoseFromFile({
    workspaceRoot: ws,
    now: Date.parse("2026-04-20T12:00:00.000Z"),
  });
  const ids = out.findings.map((f) => f.id);
  assert.ok(ids.includes("gate_repeatedly_blocked"));
  // phase_stuck may or may not fire depending on now; main assertion is the gate rule trips.
});
