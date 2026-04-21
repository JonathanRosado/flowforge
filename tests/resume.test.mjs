import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findCurrentPhase,
  findLastGatePass,
  findLastGateBlock,
  findStaleRalphRuns,
  findStaleGateRuns,
  findUnresolvedEscalations,
  selectNextAction,
  runResume,
  runResumeFromFile,
  renderResume,
  renderResumeJson,
  RESUME_SCHEMA_VERSION,
} from "../scripts/resume.mjs";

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

test("findCurrentPhase: no events → no_phase_started", () => {
  const r = findCurrentPhase([]);
  assert.equal(r.state, "no_phase_started");
  assert.equal(r.phase, null);
});

test("findCurrentPhase: phase_start without phase_complete → in_progress", () => {
  const events = [ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T01:00:00.000Z" })];
  const r = findCurrentPhase(events);
  assert.equal(r.state, "in_progress");
  assert.equal(r.phase, "A");
});

test("findCurrentPhase: phase_complete after phase_start → idle", () => {
  const events = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T01:00:00.000Z" }),
    ev({ event_type: "phase_complete", phase: "A", timestamp: "2026-04-20T02:00:00.000Z" }),
  ];
  const r = findCurrentPhase(events);
  assert.equal(r.state, "idle");
});

test("findCurrentPhase: new phase_start after a phase_complete → in_progress for new phase", () => {
  const events = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T01:00:00.000Z" }),
    ev({ event_type: "phase_complete", phase: "A", timestamp: "2026-04-20T02:00:00.000Z" }),
    ev({ event_type: "phase_start", phase: "B", timestamp: "2026-04-20T03:00:00.000Z" }),
  ];
  const r = findCurrentPhase(events);
  assert.equal(r.state, "in_progress");
  assert.equal(r.phase, "B");
});

test("findLastGatePass: returns most recent gate_pass", () => {
  const events = [
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "g1", run_id: "g_1" }, timestamp: "2026-04-20T01:00:00.000Z" }),
    ev({ event_type: "gate_block", phase: "A", extra: { gate_name: "g2" }, timestamp: "2026-04-20T02:00:00.000Z" }),
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "g2", run_id: "g_2" }, timestamp: "2026-04-20T03:00:00.000Z" }),
  ];
  const r = findLastGatePass(events);
  assert.equal(r.gate_name, "g2");
  assert.equal(r.run_id, "g_2");
});

test("findLastGatePass: no pass events → null", () => {
  const events = [ev({ event_type: "gate_block", extra: { gate_name: "g" } })];
  assert.equal(findLastGatePass(events), null);
});

test("findStaleRalphRuns: ralph_start without terminal → stale", () => {
  const events = [
    ev({ event_type: "ralph_start", phase: "A", extra: { run_id: "r_abc", verifier: "/w/v.sh", max_iter: 50 } }),
  ];
  const stale = findStaleRalphRuns(events, { stateDir: "/w/.flowforge" });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].run_id, "r_abc");
  assert.equal(stale[0].lockfile_hint, "/w/.flowforge/ralph.A.lock");
});

test("findStaleRalphRuns: ralph_complete for same run_id → NOT stale", () => {
  const events = [
    ev({ event_type: "ralph_start", phase: "A", extra: { run_id: "r_abc", verifier: "/w/v.sh" } }),
    ev({ event_type: "ralph_complete", phase: "A", extra: { run_id: "r_abc" } }),
  ];
  assert.equal(findStaleRalphRuns(events).length, 0);
});

test("findStaleRalphRuns: ralph_exhausted also counts as terminal", () => {
  const events = [
    ev({ event_type: "ralph_start", phase: "A", extra: { run_id: "r_1" } }),
    ev({ event_type: "ralph_exhausted", phase: "A", extra: { run_id: "r_1" } }),
  ];
  assert.equal(findStaleRalphRuns(events).length, 0);
});

test("findStaleGateRuns: gate_start without terminal → stale", () => {
  const events = [
    ev({ event_type: "gate_start", phase: "A", extra: { run_id: "g_1", gate_name: "build", script_path: "/w/gates/build.sh" } }),
  ];
  const stale = findStaleGateRuns(events);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].run_id, "g_1");
  assert.equal(stale[0].gate_name, "build");
});

test("findStaleGateRuns: gate_pass terminates the run", () => {
  const events = [
    ev({ event_type: "gate_start", extra: { run_id: "g_1", gate_name: "build" } }),
    ev({ event_type: "gate_pass", extra: { run_id: "g_1", gate_name: "build" } }),
  ];
  assert.equal(findStaleGateRuns(events).length, 0);
});

test("findUnresolvedEscalations: filter by escalation_id", () => {
  const events = [
    ev({ event_type: "escalate", extra: { escalation_id: "e1", to: "lead", reason: "blocked" } }),
    ev({ event_type: "escalate_resolved", extra: { escalation_id: "e1" } }),
    ev({ event_type: "escalate", extra: { escalation_id: "e2", to: "lead" } }),
  ];
  const open = findUnresolvedEscalations(events);
  assert.equal(open.length, 1);
  assert.equal(open[0].escalation_id, "e2");
});

test("selectNextAction: mid-ralph crash → recover_ralph", () => {
  const analysis = {
    currentPhase: { phase: "A", state: "in_progress" },
    lastGatePass: null,
    lastGateBlock: null,
    staleRalphRuns: [{ run_id: "r_1", phase: "A", verifier: "/w/v.sh", max_iter: 50, lockfile_hint: "/w/.flowforge/ralph.A.lock", missing_run_id: false }],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "recover_ralph");
  assert.match(action.message, /rm '\/w\/\.flowforge\/ralph\.A\.lock'/);
  assert.match(action.message, /ralph\.mjs '\/w\/v\.sh'/);
});

test("selectNextAction: mid-gate crash → recover_gate", () => {
  const analysis = {
    currentPhase: { phase: "A", state: "in_progress" },
    lastGatePass: null,
    lastGateBlock: null,
    staleRalphRuns: [],
    staleGateRuns: [{ run_id: "g_1", phase: "A", gate_name: "build", started_at: "2026-04-20T00:00:00.000Z", missing_run_id: false }],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "recover_gate");
  assert.match(action.message, /gate\.mjs 'build' --phase 'A'/);
});

test("selectNextAction: most recent gate_block → fix_and_retry_gate", () => {
  const analysis = {
    currentPhase: { phase: "A", state: "in_progress" },
    lastGatePass: { phase: "A", gate_name: "build", timestamp: "2026-04-20T01:00:00.000Z" },
    lastGateBlock: {
      phase: "A",
      gate_name: "test",
      timestamp: "2026-04-20T02:00:00.000Z",
      remediation: "fix flake",
      exit_code: 1,
    },
    staleRalphRuns: [],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "fix_and_retry_gate");
  assert.match(action.message, /fix flake/);
  assert.match(action.message, /gate\.mjs 'test' --phase 'A'/);
});

test("selectNextAction: phase idle → advance_phase", () => {
  const analysis = {
    currentPhase: { phase: "A", state: "idle" },
    lastGatePass: { phase: "A", gate_name: "build", timestamp: "2026-04-20T01:00:00.000Z" },
    lastGateBlock: null,
    staleRalphRuns: [],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "advance_phase");
  assert.match(action.message, /advance\.mjs 'A' <next-phase>/);
});

test("selectNextAction: phase in_progress with pass → continue_phase", () => {
  const analysis = {
    currentPhase: { phase: "A", state: "in_progress" },
    lastGatePass: { phase: "A", gate_name: "build", timestamp: "2026-04-20T01:00:00.000Z" },
    lastGateBlock: {
      phase: "A",
      gate_name: "build",
      timestamp: "2026-04-19T01:00:00.000Z", // older than pass
    },
    staleRalphRuns: [],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "continue_phase");
});

test("selectNextAction: no phase yet → bootstrap", () => {
  const analysis = {
    currentPhase: { phase: null, state: "no_phase_started" },
    lastGatePass: null,
    lastGateBlock: null,
    staleRalphRuns: [],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "bootstrap");
});

test("selectNextAction: unresolved escalation wins over everything else", () => {
  const analysis = {
    currentPhase: { phase: "A", state: "in_progress" },
    lastGatePass: { phase: "A", gate_name: "build", timestamp: "2026-04-20T01:00:00.000Z" },
    lastGateBlock: null,
    staleRalphRuns: [{ run_id: "r_1", phase: "A" }],
    staleGateRuns: [],
    unresolvedEscalations: [{ escalation_id: "e_9", phase: "A", reason: "blocker" }],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "resolve_escalation");
  assert.match(action.message, /e_9/);
});

test("runResume: full pipeline on three distinct crash states", () => {
  // Crash 1: mid-Ralph
  const eventsMidRalph = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T00:00:00.000Z" }),
    ev({ event_type: "ralph_start", phase: "A", extra: { run_id: "r_crash", verifier: "/w/v.sh", max_iter: 50 } }),
  ];
  const r1 = runResume({ events: eventsMidRalph, stateDir: "/w/.flowforge" });
  assert.equal(r1.nextAction.kind, "recover_ralph");
  assert.equal(r1.analysis.staleRalphRuns.length, 1);

  // Crash 2: mid-phase (phase_start no matching complete, no ralph, no gate)
  const eventsMidPhase = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T00:00:00.000Z" }),
  ];
  const r2 = runResume({ events: eventsMidPhase, stateDir: "/w/.flowforge" });
  assert.equal(r2.nextAction.kind, "continue_phase");

  // Crash 3: mid-gate
  const eventsMidGate = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T00:00:00.000Z" }),
    ev({ event_type: "gate_start", phase: "A", extra: { run_id: "g_crash", gate_name: "build" } }),
  ];
  const r3 = runResume({ events: eventsMidGate, stateDir: "/w/.flowforge" });
  assert.equal(r3.nextAction.kind, "recover_gate");
});

test("renderResume: text output includes phase, gates, next-action", () => {
  const result = runResume({
    events: [
      ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T00:00:00.000Z" }),
      ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "build", run_id: "g_1" }, timestamp: "2026-04-20T01:00:00.000Z" }),
    ],
    stateDir: "/tmp/x",
  });
  result.state_file = "/tmp/x/STATE.jsonl";
  result.events_read = 2;
  const text = renderResume(result);
  assert.match(text, /Current phase: A/);
  assert.match(text, /build/);
  assert.match(text, /Next recommended action/);
});

test("renderResumeJson: envelope with schema_version and nested analysis", () => {
  const result = runResume({ events: [], stateDir: "/tmp/x" });
  result.state_file = "/tmp/x/STATE.jsonl";
  result.events_read = 0;
  const payload = renderResumeJson(result);
  assert.equal(payload.schema_version, RESUME_SCHEMA_VERSION);
  assert.ok(payload.current_phase);
  assert.ok(payload.next_action);
});

test("runResumeFromFile: missing state file → bootstrap action", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-resume-"));
  const result = runResumeFromFile({ workspaceRoot: ws });
  assert.equal(result.events_read, 0);
  assert.equal(result.nextAction.kind, "bootstrap");
});

test("runResumeFromFile: reads real jsonl and lands on recover_ralph for stuck run", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-resume-"));
  mkdirSync(join(ws, ".flowforge"), { recursive: true });
  const events = [
    { schema_version: 2, timestamp: "2026-04-20T00:00:00.000Z", owner: "t", phase: "A", event_type: "phase_start" },
    { schema_version: 2, timestamp: "2026-04-20T01:00:00.000Z", owner: "ralph-runner", phase: "A", event_type: "ralph_start", extra: { run_id: "r_stuck", verifier: join(ws, "v.sh"), max_iter: 50 } },
  ];
  writeFileSync(join(ws, ".flowforge", "STATE.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const r = runResumeFromFile({ workspaceRoot: ws });
  assert.equal(r.nextAction.kind, "recover_ralph");
  assert.match(r.nextAction.message, /ralph\.A\.lock/);
});

test("findStaleRalphRuns: ralph_error is a terminal state", () => {
  const events = [
    ev({ event_type: "ralph_start", extra: { run_id: "r_e", verifier: "/v.sh" } }),
    ev({ event_type: "ralph_error", extra: { run_id: "r_e", reason: "verifier_setup_failure" } }),
  ];
  assert.equal(findStaleRalphRuns(events).length, 0);
});

test("findStaleRalphRuns: later run completes but older run without terminal is still stale", () => {
  const events = [
    ev({ event_type: "ralph_start", phase: "A", extra: { run_id: "r_old", verifier: "/v.sh" } }),
    ev({ event_type: "ralph_start", phase: "B", extra: { run_id: "r_new", verifier: "/v.sh" } }),
    ev({ event_type: "ralph_complete", phase: "B", extra: { run_id: "r_new" } }),
  ];
  const stale = findStaleRalphRuns(events);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].run_id, "r_old");
});

test("findStaleRalphRuns: ralph_start WITHOUT run_id still surfaces as stale with writer-bug note", () => {
  const events = [
    ev({ event_type: "ralph_start", phase: "A", extra: { verifier: "/v.sh" } }), // missing run_id
  ];
  const stale = findStaleRalphRuns(events);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].missing_run_id, true);
  assert.equal(stale[0].run_id, null);
});

test("findCurrentPhase: specialist_dispatch alone means in_progress for that phase", () => {
  const events = [
    ev({ event_type: "specialist_dispatch", phase: "B", timestamp: "2026-04-20T01:00:00.000Z" }),
  ];
  const r = findCurrentPhase(events);
  assert.equal(r.state, "in_progress");
  assert.equal(r.phase, "B");
});

test("findCurrentPhase: phase_transition shifts current phase to to_phase", () => {
  const events = [
    ev({ event_type: "specialist_dispatch", phase: "A", timestamp: "2026-04-20T00:00:00.000Z" }),
    ev({ event_type: "phase_transition", phase: "A", timestamp: "2026-04-20T01:00:00.000Z", extra: { from_phase: "A", to_phase: "B" } }),
  ];
  const r = findCurrentPhase(events);
  assert.equal(r.state, "in_progress");
  assert.equal(r.phase, "B");
  assert.equal(r.last_phase_complete, "A");
});

test("findCurrentPhase: phase_complete with no phase_start → completed_without_start", () => {
  const events = [
    ev({ event_type: "phase_complete", phase: "A", timestamp: "2026-04-20T01:00:00.000Z" }),
  ];
  const r = findCurrentPhase(events);
  assert.equal(r.state, "completed_without_start");
  assert.equal(r.phase, "A");
});

test("selectNextAction: completed_without_start → advance_phase with malformed note", () => {
  const analysis = {
    currentPhase: { phase: "X", state: "completed_without_start", last_phase_complete: "X" },
    lastGatePass: null,
    lastGateBlock: null,
    staleRalphRuns: [],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  assert.equal(action.kind, "advance_phase");
  assert.match(action.message, /malformed event stream/);
});

test("selectNextAction: shell-injection characters in paths are single-quoted, not executed", () => {
  const evilPath = "/tmp/evil'; rm -rf /";
  const analysis = {
    currentPhase: { phase: "A", state: "in_progress" },
    lastGatePass: null,
    lastGateBlock: null,
    staleRalphRuns: [{
      run_id: "r_1",
      phase: "A",
      verifier: evilPath,
      max_iter: 5,
      lockfile_hint: "/w/.flowforge/ralph.A.lock",
      missing_run_id: false,
    }],
    staleGateRuns: [],
    unresolvedEscalations: [],
  };
  const action = selectNextAction(analysis);
  // The quote escape pattern for a single-quote is '\''; we should see the path wrapped safely.
  assert.match(action.message, /'\/tmp\/evil'\\''; rm -rf \/'/);
});

test("runResume: is idempotent — two calls return equal analysis (modulo generated_at)", () => {
  const events = [
    ev({ event_type: "phase_start", phase: "A", timestamp: "2026-04-20T00:00:00.000Z" }),
    ev({ event_type: "gate_pass", phase: "A", extra: { gate_name: "build", run_id: "g_1" }, timestamp: "2026-04-20T01:00:00.000Z" }),
  ];
  const a = runResume({ events, stateDir: "/x" });
  const b = runResume({ events, stateDir: "/x" });
  assert.deepEqual(a.analysis, b.analysis);
  assert.deepEqual(a.nextAction, b.nextAction);
});
