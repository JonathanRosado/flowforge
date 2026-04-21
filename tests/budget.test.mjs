import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeBudget,
  runBudgetFromFile,
  renderBudget,
  renderBudgetJson,
  resolveCoworkLedgerPath,
  BUDGET_SCHEMA_VERSION,
} from "../scripts/budget.mjs";

function ffEv(partial) {
  return {
    schema_version: 2,
    timestamp: partial.timestamp ?? "2026-04-20T00:00:00.000Z",
    owner: partial.owner ?? "test",
    phase: partial.phase ?? "A",
    event_type: partial.event_type,
    extra: partial.extra ?? {},
  };
}

function coworkDispatch({ jobId, timestamp, total, owner = "dispatcher" }) {
  return {
    schema_version: 1,
    timestamp,
    flow_id: "f1",
    phase: "codex_dispatch_complete",
    owner,
    extra: {
      job_id: jobId,
      used_model: "gpt-5.4",
      token_usage: { total, input: Math.floor(total * 0.3), output: Math.floor(total * 0.7) },
      status: "completed",
    },
  };
}

test("computeBudget: empty inputs → zero totals, caveat about cowork ledger", () => {
  const out = computeBudget({ flowforgeEvents: [], coworkEntries: [] });
  assert.equal(out.totals.phases, 0);
  assert.equal(out.totals.dispatches, 0);
  assert.equal(out.totals.codex_tokens, 0);
  assert.ok(out.caveats.some((c) => c.includes("cowork ledger missing")));
});

test("computeBudget: mint + attach + cowork dispatch → tokens attributed to mint phase", () => {
  const flowforgeEvents = [
    ffEv({
      event_type: "crossref_minted",
      phase: "A",
      extra: { flowforge_id: "f_A_1", target_event_type: "research", caller: "builder" },
      timestamp: "2026-04-20T00:00:00.000Z",
    }),
    ffEv({
      event_type: "crossref_attached",
      phase: "A",
      extra: { flowforge_id: "f_A_1", cowork_id: "job_A_1" },
      timestamp: "2026-04-20T00:01:00.000Z",
    }),
  ];
  const coworkEntries = [
    coworkDispatch({ jobId: "job_A_1", timestamp: "2026-04-20T00:02:00.000Z", total: 12_000 }),
  ];
  const out = computeBudget({ flowforgeEvents, coworkEntries });
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].phase, "A");
  assert.equal(out.rows[0].codex_tokens, 12_000);
  assert.equal(out.rows[0].dispatches, 1);
  assert.equal(out.totals.codex_tokens, 12_000);
});

test("computeBudget: multiple phases are bucketed independently + sorted alpha", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "B", extra: { flowforge_id: "f_B", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "B", extra: { flowforge_id: "f_B", cowork_id: "job_B" } }),
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_A", caller: "a" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_A", cowork_id: "job_A" } }),
  ];
  const coworkEntries = [
    coworkDispatch({ jobId: "job_A", timestamp: "2026-04-20T00:00:00.000Z", total: 1_000 }),
    coworkDispatch({ jobId: "job_B", timestamp: "2026-04-20T01:00:00.000Z", total: 5_000 }),
  ];
  const out = computeBudget({ flowforgeEvents, coworkEntries });
  assert.equal(out.rows.length, 2);
  assert.equal(out.rows[0].phase, "A");
  assert.equal(out.rows[0].codex_tokens, 1_000);
  assert.equal(out.rows[1].phase, "B");
  assert.equal(out.rows[1].codex_tokens, 5_000);
});

test("computeBudget: mint without attach → counted as orphan, 0 codex_tokens", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_A", caller: "b" } }),
  ];
  const out = computeBudget({ flowforgeEvents, coworkEntries: [] });
  assert.equal(out.rows[0].dispatches, 1);
  assert.equal(out.rows[0].cross_refs_orphan, 1);
  assert.equal(out.rows[0].codex_tokens, 0);
  assert.ok(out.caveats.some((c) => c.includes("orphan")) || out.totals.orphan_mints === 1);
});

test("computeBudget: latest crossref_attached wins when multiple exist for same flowforge_id", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_A", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_A", cowork_id: "wrong" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_A", cowork_id: "right" } }),
  ];
  const coworkEntries = [
    coworkDispatch({ jobId: "right", timestamp: "2026-04-20T00:00:00.000Z", total: 777 }),
    coworkDispatch({ jobId: "wrong", timestamp: "2026-04-20T00:00:00.000Z", total: 999 }),
  ];
  const out = computeBudget({ flowforgeEvents, coworkEntries });
  assert.equal(out.rows[0].codex_tokens, 777);
});

test("computeBudget: sinceMs filter drops dispatches outside the window", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_A", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_A", cowork_id: "job_old" } }),
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_B", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_B", cowork_id: "job_new" } }),
  ];
  const coworkEntries = [
    coworkDispatch({ jobId: "job_old", timestamp: "2026-04-19T00:00:00.000Z", total: 1_000 }),
    coworkDispatch({ jobId: "job_new", timestamp: "2026-04-20T00:30:00.000Z", total: 2_000 }),
  ];
  const sinceMs = Date.parse("2026-04-20T00:00:00.000Z");
  const out = computeBudget({ flowforgeEvents, coworkEntries, sinceMs });
  assert.equal(out.rows[0].codex_tokens, 2_000);
});

test("computeBudget: duration_ms computed from earliest/latest cowork timestamps", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_1", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_1", cowork_id: "j1" } }),
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_2", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_2", cowork_id: "j2" } }),
  ];
  const coworkEntries = [
    coworkDispatch({ jobId: "j1", timestamp: "2026-04-20T00:00:00.000Z", total: 100 }),
    coworkDispatch({ jobId: "j2", timestamp: "2026-04-20T00:30:00.000Z", total: 100 }),
  ];
  const out = computeBudget({ flowforgeEvents, coworkEntries });
  assert.equal(out.rows[0].duration_ms, 30 * 60 * 1000);
});

test("renderBudget: text format shows phase rows and caveats", () => {
  const budget = {
    rows: [{ phase: "A", codex_tokens: 12345, claude_tokens: null, dispatches: 3, duration_ms: 60_000, cross_refs_attached: 3, cross_refs_orphan: 0 }],
    totals: { phases: 1, dispatches: 3, codex_tokens: 12345, claude_tokens: null, orphan_mints: 0 },
    caveats: ["test caveat"],
    state_file: "/w/.flowforge/STATE.jsonl",
    cowork_ledger: "/w/.cowork/ledger.jsonl",
    since_hours: null,
    phase_filter: null,
  };
  const text = renderBudget(budget);
  assert.match(text, /12,345/);
  assert.match(text, /N\/A/); // claude_tokens column
  assert.match(text, /test caveat/);
});

test("renderBudgetJson: envelope includes schema_version + totals + rows", () => {
  const budget = {
    rows: [],
    totals: { phases: 0, dispatches: 0, codex_tokens: 0, claude_tokens: null, orphan_mints: 0 },
    caveats: [],
    state_file: "/w/.flowforge/STATE.jsonl",
    cowork_ledger: "/w/.cowork/ledger.jsonl",
    since_hours: null,
    phase_filter: null,
  };
  const json = renderBudgetJson(budget);
  assert.equal(json.schema_version, BUDGET_SCHEMA_VERSION);
  assert.equal(json.totals.codex_tokens, 0);
});

test("resolveCoworkLedgerPath: respects COWORK_STATE_DIR env override", () => {
  const prev = process.env.COWORK_STATE_DIR;
  process.env.COWORK_STATE_DIR = "/custom/cowork-path";
  try {
    const p = resolveCoworkLedgerPath("/any/ws");
    assert.equal(p, "/custom/cowork-path/ledger.jsonl");
  } finally {
    if (prev === undefined) delete process.env.COWORK_STATE_DIR;
    else process.env.COWORK_STATE_DIR = prev;
  }
});

test("resolveCoworkLedgerPath: defaults to <workspace>/.cowork/ledger.jsonl", () => {
  const prev = process.env.COWORK_STATE_DIR;
  delete process.env.COWORK_STATE_DIR;
  try {
    const p = resolveCoworkLedgerPath("/ws");
    assert.equal(p, "/ws/.cowork/ledger.jsonl");
  } finally {
    if (prev !== undefined) process.env.COWORK_STATE_DIR = prev;
  }
});

test("runBudgetFromFile: reads real jsonl from disk and rolls up", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-budget-"));
  mkdirSync(join(ws, ".flowforge"), { recursive: true });
  mkdirSync(join(ws, ".cowork"), { recursive: true });
  const ffEvents = [
    { schema_version: 2, timestamp: "2026-04-20T00:00:00.000Z", owner: "b", phase: "A", event_type: "crossref_minted", extra: { flowforge_id: "fid1", caller: "b" } },
    { schema_version: 2, timestamp: "2026-04-20T00:01:00.000Z", owner: "b", phase: "A", event_type: "crossref_attached", extra: { flowforge_id: "fid1", cowork_id: "cid1" } },
  ];
  writeFileSync(join(ws, ".flowforge", "STATE.jsonl"), ffEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const cwEntries = [
    coworkDispatch({ jobId: "cid1", timestamp: "2026-04-20T00:02:00.000Z", total: 4_242 }),
  ];
  writeFileSync(join(ws, ".cowork", "ledger.jsonl"), cwEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const prev = process.env.COWORK_STATE_DIR;
  delete process.env.COWORK_STATE_DIR;
  try {
    const budget = runBudgetFromFile({ workspaceRoot: ws });
    assert.equal(budget.rows[0].phase, "A");
    assert.equal(budget.rows[0].codex_tokens, 4_242);
    assert.equal(budget.totals.codex_tokens, 4_242);
  } finally {
    if (prev !== undefined) process.env.COWORK_STATE_DIR = prev;
  }
});

test("runBudgetFromFile: --phase filter keeps only matching rows", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-budget-"));
  mkdirSync(join(ws, ".flowforge"), { recursive: true });
  mkdirSync(join(ws, ".cowork"), { recursive: true });
  const ffEvents = [
    { schema_version: 2, timestamp: "2026-04-20T00:00:00.000Z", owner: "b", phase: "A", event_type: "crossref_minted", extra: { flowforge_id: "fid1", caller: "b" } },
    { schema_version: 2, timestamp: "2026-04-20T00:01:00.000Z", owner: "b", phase: "A", event_type: "crossref_attached", extra: { flowforge_id: "fid1", cowork_id: "cid1" } },
    { schema_version: 2, timestamp: "2026-04-20T00:02:00.000Z", owner: "b", phase: "B", event_type: "crossref_minted", extra: { flowforge_id: "fid2", caller: "b" } },
    { schema_version: 2, timestamp: "2026-04-20T00:03:00.000Z", owner: "b", phase: "B", event_type: "crossref_attached", extra: { flowforge_id: "fid2", cowork_id: "cid2" } },
  ];
  writeFileSync(join(ws, ".flowforge", "STATE.jsonl"), ffEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const cwEntries = [
    coworkDispatch({ jobId: "cid1", timestamp: "2026-04-20T00:01:30.000Z", total: 100 }),
    coworkDispatch({ jobId: "cid2", timestamp: "2026-04-20T00:03:30.000Z", total: 200 }),
  ];
  writeFileSync(join(ws, ".cowork", "ledger.jsonl"), cwEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const prev = process.env.COWORK_STATE_DIR;
  delete process.env.COWORK_STATE_DIR;
  try {
    const budget = runBudgetFromFile({ workspaceRoot: ws, phaseFilter: "B" });
    assert.equal(budget.rows.length, 1);
    assert.equal(budget.rows[0].phase, "B");
    assert.equal(budget.rows[0].codex_tokens, 200);
  } finally {
    if (prev !== undefined) process.env.COWORK_STATE_DIR = prev;
  }
});

test("computeBudget: since-hours window ALSO filters dispatches, not just tokens", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_old", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_old", cowork_id: "j_old" } }),
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "f_new", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "f_new", cowork_id: "j_new" } }),
  ];
  const coworkEntries = [
    coworkDispatch({ jobId: "j_old", timestamp: "2026-04-19T00:00:00.000Z", total: 1_000 }),
    coworkDispatch({ jobId: "j_new", timestamp: "2026-04-20T00:30:00.000Z", total: 2_000 }),
  ];
  const sinceMs = Date.parse("2026-04-20T00:00:00.000Z");
  const out = computeBudget({ flowforgeEvents, coworkEntries, sinceMs });
  // Only ONE dispatch should be counted (the new one), not both.
  assert.equal(out.totals.dispatches, 1);
  assert.equal(out.totals.codex_tokens, 2_000);
});

test("computeBudget: attach with cowork_id missing from cowork ledger → caveat surfaced", () => {
  const flowforgeEvents = [
    ffEv({ event_type: "crossref_minted", phase: "A", extra: { flowforge_id: "fid1", caller: "b" } }),
    ffEv({ event_type: "crossref_attached", phase: "A", extra: { flowforge_id: "fid1", cowork_id: "job_gone" } }),
  ];
  const coworkEntries = []; // Dispatch never persisted (or different ledger)
  const out = computeBudget({ flowforgeEvents, coworkEntries });
  const missingCaveat = out.caveats.find((c) => /attached cross-ref/.test(c) || /under-counted/.test(c));
  assert.ok(missingCaveat, "expected caveat about cowork_id with no matching dispatch");
});

test("runBudgetFromFile: --phase filter recomputes totals, stashes unfiltered", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-budget-"));
  mkdirSync(join(ws, ".flowforge"), { recursive: true });
  mkdirSync(join(ws, ".cowork"), { recursive: true });
  const ffEvents = [
    { schema_version: 2, timestamp: "2026-04-20T00:00:00.000Z", owner: "b", phase: "A", event_type: "crossref_minted", extra: { flowforge_id: "fid1", caller: "b" } },
    { schema_version: 2, timestamp: "2026-04-20T00:01:00.000Z", owner: "b", phase: "A", event_type: "crossref_attached", extra: { flowforge_id: "fid1", cowork_id: "cid1" } },
    { schema_version: 2, timestamp: "2026-04-20T00:02:00.000Z", owner: "b", phase: "B", event_type: "crossref_minted", extra: { flowforge_id: "fid2", caller: "b" } },
    { schema_version: 2, timestamp: "2026-04-20T00:03:00.000Z", owner: "b", phase: "B", event_type: "crossref_attached", extra: { flowforge_id: "fid2", cowork_id: "cid2" } },
  ];
  writeFileSync(join(ws, ".flowforge", "STATE.jsonl"), ffEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const cwEntries = [
    coworkDispatch({ jobId: "cid1", timestamp: "2026-04-20T00:01:30.000Z", total: 100 }),
    coworkDispatch({ jobId: "cid2", timestamp: "2026-04-20T00:03:30.000Z", total: 200 }),
  ];
  writeFileSync(join(ws, ".cowork", "ledger.jsonl"), cwEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const prev = process.env.COWORK_STATE_DIR;
  delete process.env.COWORK_STATE_DIR;
  try {
    const budget = runBudgetFromFile({ workspaceRoot: ws, phaseFilter: "B" });
    assert.equal(budget.totals.codex_tokens, 200, "filtered totals should match row-sum");
    assert.equal(budget.totals.dispatches, 1);
    assert.equal(budget.unfiltered_totals.codex_tokens, 300, "unfiltered total preserved for audit");
  } finally {
    if (prev !== undefined) process.env.COWORK_STATE_DIR = prev;
  }
});

test("runBudgetFromFile: missing flowforge state file → empty rollup, no crash", () => {
  const ws = mkdtempSync(join(tmpdir(), "ff-budget-"));
  const budget = runBudgetFromFile({ workspaceRoot: ws });
  assert.equal(budget.rows.length, 0);
  assert.equal(budget.totals.codex_tokens, 0);
});
