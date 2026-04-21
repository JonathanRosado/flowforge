import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { persistVerdict } from "../scripts/lib/cross-ref.mjs";
import { appendEvent } from "../scripts/lib/state-log.mjs";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INIT_SCRIPT = join(PLUGIN_ROOT, "scripts", "init.mjs");
const GATE_SCRIPT = join(PLUGIN_ROOT, "scripts", "gate.mjs");
const RALPH_SCRIPT = join(PLUGIN_ROOT, "scripts", "ralph.mjs");
const DISPATCH_SCRIPT = join(PLUGIN_ROOT, "scripts", "dispatch.mjs");
const ADVANCE_SCRIPT = join(PLUGIN_ROOT, "scripts", "advance.mjs");
const HELLO_EXAMPLE = join(PLUGIN_ROOT, "examples", "hello-phases");

function uniqueTmp(prefix) {
  const suffix = randomBytes(6).toString("hex");
  return mkdtempSync(join(tmpdir(), `${prefix}-${suffix}-`));
}

function readEvents(stateFile) {
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

function makeEnv(tempdir) {
  return {
    ...process.env,
    FLOWFORGE_STATE_DIR: tempdir,
    NO_COLOR: "1",
  };
}

function runNode(script, args, { cwd, env, expectZero = true }) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd: cwd ?? process.cwd(),
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout };
  } catch (err) {
    if (expectZero) {
      throw new Error(
        `${script} ${args.join(" ")} exited ${err.status ?? "(signal " + err.signal + ")"}\n` +
          `stdout: ${err.stdout?.toString?.() ?? ""}\n` +
          `stderr: ${err.stderr?.toString?.() ?? ""}`,
      );
    }
    return {
      code: err.status ?? -1,
      stdout: err.stdout?.toString?.() ?? "",
      stderr: err.stderr?.toString?.() ?? "",
    };
  }
}

const cleanupDirs = [];
after(() => {
  for (const d of cleanupDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function tracked(dir) {
  cleanupDirs.push(dir);
  return dir;
}

// Synthesize a valid-shape cross_ref_id (lfy1h2a-abc123 etc.). The
// FLOWFORGE_ID_RE in cross-ref.mjs is /^[a-z0-9]+-[a-z0-9]{6}$/ — we mint
// test fixtures directly so the test is independent of mintCrossRef's
// timestamp-based implementation.
function synthCrossRefId(label) {
  // 6-char suffix of base36 random to match the regex; label is the ts slot.
  const rand = randomBytes(6).toString("hex").slice(0, 6);
  return `${label}-${rand}`;
}

function overlayHelloPhases(tempdir) {
  cpSync(join(HELLO_EXAMPLE, "PLAN.md"), join(tempdir, "PLAN.md"));
  for (const f of ["setup.sh", "run.sh", "verify.sh"]) {
    cpSync(join(HELLO_EXAMPLE, "gates", f), join(tempdir, "gates", f));
  }
  cpSync(
    join(HELLO_EXAMPLE, "verifiers", "without-groundtruth", "hello.mjs"),
    join(tempdir, "verifiers", "without-groundtruth", "hello.mjs"),
  );
  // The example ships a hand-authored PLAN.md, so it bypasses the interview
  // gate that advance.mjs enforces on the first phase_transition. The skip
  // event is part of the example's semantics, not a test hack.
  appendEvent(join(tempdir, "STATE.jsonl"), {
    phase: "_interview",
    event_type: "interview_skipped",
    owner: "test",
    extra: { reason: "hello-phases example uses hand-authored PLAN.md", plan_md_source: "example" },
  });
}

// Shapes a pass verdict for the named phase with valid cross-vendor
// provenance fields. Callers may override any field to exercise negative cases.
function makePassVerdict(phase, overrides = {}) {
  return {
    verdict: "pass",
    phase,
    gate_name: overrides.gate_name ?? phase,
    gate_exit_code: 0,
    codex_blocker_count: 0,
    codex_high_count: 0,
    codex_dispatch_id: overrides.codex_dispatch_id ?? "codex-task-" + randomBytes(6).toString("hex"),
    cross_ref_id: overrides.cross_ref_id ?? synthCrossRefId("synth"),
    codex_artifact_path: null,
    deliverables_covered: null,
    deliverables_missing: null,
    remediation: null,
    ...overrides,
  };
}

test("init + hello-phases + dispatch + auditor + advance end-to-end", async (t) => {
  const tempdir = tracked(uniqueTmp("ff-e2e"));
  const env = makeEnv(tempdir);
  const stateFile = join(tempdir, "STATE.jsonl");

  await t.test("1. init creates the expected layout + project_initialized event", () => {
    runNode(INIT_SCRIPT, [tempdir], { env });

    assert.ok(existsSync(join(tempdir, "PLAN.md")), "PLAN.md should exist");
    assert.ok(existsSync(stateFile), "STATE.jsonl should exist");
    assert.ok(statSync(stateFile).size > 0, "STATE.jsonl should contain the init event");
    assert.ok(existsSync(join(tempdir, "gates", "README.md")), "gates/README.md");
    for (const cat of ["training-time", "inference-time", "without-groundtruth"]) {
      assert.ok(
        existsSync(join(tempdir, "verifiers", cat, "README.md")),
        `verifiers/${cat}/README.md`,
      );
    }
    const events = readEvents(stateFile);
    const init = events.find((e) => e.event_type === "project_initialized");
    assert.ok(init, "expected project_initialized event");
    assert.equal(init.owner, "init");
    assert.equal(init.extra.target_dir, tempdir);
  });

  await t.test("2. hello-phases copy overlays cleanly", () => {
    overlayHelloPhases(tempdir);
    assert.ok(existsSync(join(tempdir, "gates", "setup.sh")));
    assert.ok(existsSync(join(tempdir, "verifiers", "without-groundtruth", "hello.mjs")));
  });

  await t.test("3. gate setup passes and appends gate_pass", () => {
    const { stdout } = runNode(GATE_SCRIPT, ["setup", "--workspace", tempdir], { env });
    assert.match(stdout, /gate 'setup' PASS/);
    const events = readEvents(stateFile);
    const gatePass = events.find(
      (e) => e.event_type === "gate_pass" && e.extra?.gate_name === "setup",
    );
    assert.ok(gatePass, "expected gate_pass for 'setup'");
    assert.equal(gatePass.owner, "gate-runner",
      "gate_pass should be emitted by gate-runner, not a stub");
  });

  await t.test("4. ralph runs and emits iteration + complete events", () => {
    const verifierPath = join(tempdir, "verifiers", "without-groundtruth", "hello.mjs");
    runNode(
      RALPH_SCRIPT,
      [
        verifierPath,
        "--workspace", tempdir,
        "--phase", "phase-b",
        "--max-iter", "3",
      ],
      { env },
    );
    const events = readEvents(stateFile);
    const start = events.find((e) => e.event_type === "ralph_start");
    const iterations = events.filter((e) => e.event_type === "ralph_iteration");
    const complete = events.find((e) => e.event_type === "ralph_complete");
    assert.ok(start, "expected ralph_start event");
    assert.ok(iterations.length >= 1, "expected at least one ralph_iteration");
    assert.ok(complete, "expected ralph_complete event");
    assert.equal(complete.phase, "phase-b");
    assert.equal(typeof start.extra?.run_id, "string");
    assert.equal(iterations[0].extra.run_id, start.extra.run_id);
    assert.equal(complete.extra.run_id, start.extra.run_id);
    assert.equal(iterations[0].extra.verifier_exit_code, 0,
      "hello verifier should self-seed and pass on iteration 1");
  });

  await t.test("5. dispatch phase-a emits specialist_dispatch ONLY (no phase_transition)", () => {
    const before = readEvents(stateFile);
    const beforeTransitions = before.filter((e) => e.event_type === "phase_transition").length;

    runNode(
      DISPATCH_SCRIPT,
      ["Phase A — setup", "--workspace", tempdir],
      { env },
    );
    const events = readEvents(stateFile);

    // New events from this dispatch only (diff against baseline).
    const added = events.slice(before.length);
    const addedTypes = added.map((e) => e.event_type);

    const sd = added.find((e) => e.event_type === "specialist_dispatch");
    assert.ok(sd, "expected specialist_dispatch event");
    assert.equal(sd.owner, "orchestrator");
    assert.equal(typeof sd.extra?.dispatch_id, "string");
    assert.match(sd.extra.dispatch_id, /^[0-9a-f]+$/, "dispatch_id should be a hex id");
    assert.equal(sd.extra.specialist, "builder");

    // Dispatch must NOT emit phase_transition anymore — that's advance.mjs's job.
    const addedTransitions = events.filter((e) => e.event_type === "phase_transition").length - beforeTransitions;
    assert.equal(addedTransitions, 0,
      `dispatch must not emit phase_transition (found ${addedTransitions} new), types added: ${addedTypes.join(", ")}`);
  });

  await t.test("5b. dispatch --dry-run writes NO events", () => {
    const before = readEvents(stateFile).length;
    const { stdout } = runNode(
      DISPATCH_SCRIPT,
      ["Phase A — setup", "--dry-run", "--workspace", tempdir],
      { env },
    );
    assert.match(stdout, /DRY RUN/, "dry-run banner expected");
    assert.match(stdout, /phase:\s*Phase A — setup/, "spawn plan should name the phase");
    assert.match(stdout, /specialist:\s*\w/, "spawn plan should name a specialist");
    assert.match(stdout, /team_name:\s*flowforge-/, "spawn plan should include team_name");
    const after = readEvents(stateFile).length;
    assert.equal(after, before, "dry-run must not append events");
  });

  // Retain the exact fields we persist so step 7 can assert identity
  // (not just presence) against the phase_transition that follows.
  let persistedVerdictEvent;
  await t.test("6. synthesize a pass auditor_verdict for phase-a via persistVerdict", () => {
    const verdict = makePassVerdict("phase-a", { gate_name: "setup" });
    persistVerdict(stateFile, verdict);
    const events = readEvents(stateFile);
    persistedVerdictEvent = events.find(
      (e) => e.event_type === "auditor_verdict" && e.phase === "phase-a",
    );
    assert.ok(persistedVerdictEvent, "expected auditor_verdict event for phase-a");
    assert.equal(persistedVerdictEvent.owner, "auditor");
    assert.equal(persistedVerdictEvent.extra.status, "pass");
    assert.equal(persistedVerdictEvent.extra.cross_ref_id, verdict.cross_ref_id);
    assert.equal(persistedVerdictEvent.extra.codex_dispatch_id, verdict.codex_dispatch_id);
    assert.ok(typeof persistedVerdictEvent.timestamp === "string" &&
      persistedVerdictEvent.timestamp.length > 0);
  });

  await t.test("7. advance phase-a phase-b emits phase_transition with verdict_ref", () => {
    const before = readEvents(stateFile).length;
    const { stdout } = runNode(
      ADVANCE_SCRIPT,
      ["phase-a", "phase-b", "--workspace", tempdir],
      { env },
    );
    assert.match(stdout, /advanced phase-a -> phase-b/);
    const events = readEvents(stateFile);
    const added = events.slice(before);
    const pt = added.find((e) => e.event_type === "phase_transition");
    assert.ok(pt, "expected phase_transition event after advance");
    assert.equal(pt.owner, "advancer", "phase_transition must be owned by advancer, not orchestrator");
    assert.equal(pt.phase, "phase-b");
    assert.equal(pt.extra.from_phase, "phase-a");
    assert.equal(pt.extra.to_phase, "phase-b");
    // Identity assertions (reviewer finding 1 — was "existence only"):
    // the phase_transition must point at THE specific auditor_verdict event
    // we persisted in step 6, not at some other verdict that happens to
    // share shape. This fails if advance.mjs accidentally forwards stale or
    // wrong-phase provenance.
    assert.equal(pt.extra.verdict_ref, persistedVerdictEvent.timestamp,
      "verdict_ref must equal the exact verdict event's timestamp");
    assert.equal(pt.extra.cross_ref_id, persistedVerdictEvent.extra.cross_ref_id,
      "phase_transition.cross_ref_id must match the verdict's cross_ref_id");
    assert.equal(pt.extra.codex_dispatch_id, persistedVerdictEvent.extra.codex_dispatch_id,
      "phase_transition.codex_dispatch_id must match the verdict's codex_dispatch_id");
  });

  await t.test("9. final event order matches the Phase C → D contract", () => {
    const events = readEvents(stateFile);
    const types = events.map((e) => e.event_type);
    const expected = [
      "project_initialized",
      "gate_pass",         // phase-a gate (setup)
      "ralph_start",
      "ralph_iteration",
      "ralph_complete",
      "specialist_dispatch",
      "auditor_verdict",
      "phase_transition",  // only from advance.mjs, after verdict
    ];
    let cursor = 0;
    for (const needle of expected) {
      const idx = types.indexOf(needle, cursor);
      assert.notEqual(idx, -1,
        `expected '${needle}' at or after position ${cursor}, got types: ${types.join(", ")}`);
      cursor = idx + 1;
    }
  });
});

test("8a. advance fails when no auditor_verdict exists for the from-phase", () => {
  const tempdir = tracked(uniqueTmp("ff-no-verdict"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);

  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-b", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 1, "expected exit 1 when no verdict exists");
  assert.match(res.stderr, /no auditor_verdict event yet/i);

  const events = readEvents(join(tempdir, "STATE.jsonl"));
  assert.ok(!events.some((e) => e.event_type === "phase_transition"),
    "must not emit phase_transition when blocked");
});

test("8b. advance fails when pass verdict is missing cross_ref_id", () => {
  // persistVerdict itself rejects this at validation time, so the bad
  // verdict row never lands — simulating a malformed row requires
  // bypassing persistVerdict and writing directly via appendEvent.
  // This is the "corrupt-ledger" scenario: someone hand-edited STATE.jsonl
  // or wrote via a buggy path. advance.mjs must still refuse.
  const tempdir = tracked(uniqueTmp("ff-bad-verdict"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);

  const stateFile = join(tempdir, "STATE.jsonl");
  appendEvent(stateFile, {
    phase: "phase-a",
    event_type: "auditor_verdict",
    owner: "auditor",
    extra: {
      status: "pass",
      gate_name: "setup",
      gate_exit_code: 0,
      codex_blocker_count: 0,
      codex_high_count: 0,
      codex_dispatch_id: "codex-task-abc",
      // cross_ref_id intentionally missing — simulates a corrupt verdict row.
      cross_ref_id: null,
    },
  });

  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-b", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 1, "expected exit 1 on malformed verdict");
  assert.match(res.stderr, /cross_ref_id/i);
  assert.match(res.stderr, /malformed|cross-vendor provenance/i);

  const events = readEvents(stateFile);
  assert.ok(!events.some((e) => e.event_type === "phase_transition"),
    "must not emit phase_transition when verdict is malformed");
});

test("8c. advance fails when pass verdict has bad-shape cross_ref_id", () => {
  // Shape-check: cross_ref_id "synth-xref" doesn't match the ts-rand6 regex.
  // persistVerdict rejects this; we bypass to simulate ledger corruption.
  const tempdir = tracked(uniqueTmp("ff-bad-shape"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);

  const stateFile = join(tempdir, "STATE.jsonl");
  appendEvent(stateFile, {
    phase: "phase-a",
    event_type: "auditor_verdict",
    owner: "auditor",
    extra: {
      status: "pass",
      gate_name: "setup",
      gate_exit_code: 0,
      codex_blocker_count: 0,
      codex_high_count: 0,
      codex_dispatch_id: "codex-task-abc",
      cross_ref_id: "NOT-A-VALID-SHAPE-!!",  // non-base36 chars + wrong length
    },
  });

  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-b", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 1, "expected exit 1 on bad-shape cross_ref_id");
  assert.match(res.stderr, /cross_ref_id|mintCrossRef/i);
});

test("8d. advance fails when verdict status is 'block'", () => {
  const tempdir = tracked(uniqueTmp("ff-block"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);

  const stateFile = join(tempdir, "STATE.jsonl");
  persistVerdict(stateFile, {
    verdict: "block",
    phase: "phase-a",
    gate_name: "setup",
    remediation: "fix the thing first",
  });

  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-b", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 1, "expected exit 1 when verdict is block");
  assert.match(res.stderr, /auditor verdict is "block"/);
  assert.match(res.stderr, /fix the thing first/, "remediation hint should surface");
});

test("8f. advance ignores verdicts for OTHER phases (phase filter correctness)", () => {
  const tempdir = tracked(uniqueTmp("ff-wrong-phase"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);
  const stateFile = join(tempdir, "STATE.jsonl");

  // Pass verdict but for phase-z, not phase-a. advance phase-a → phase-b
  // must refuse: no verdict for phase-a specifically.
  persistVerdict(stateFile, makePassVerdict("phase-z", { gate_name: "zeta" }));

  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-b", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 1, "expected exit 1 when verdict is for a different phase");
  assert.match(res.stderr, /no auditor_verdict event yet/i);
});

test("8g. advance refuses when latest verdict for from-phase is block (earlier pass doesn't rescue)", () => {
  const tempdir = tracked(uniqueTmp("ff-block-over-pass"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);
  const stateFile = join(tempdir, "STATE.jsonl");

  // First verdict passes, then a second audit blocks. advance must respect
  // the latest (block) — inverse of 8e. This guards the tail-first scan.
  persistVerdict(stateFile, makePassVerdict("phase-a", { gate_name: "setup" }));
  persistVerdict(stateFile, {
    verdict: "block",
    phase: "phase-a",
    gate_name: "setup",
    remediation: "re-audit found regression",
  });

  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-b", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 1, "expected exit 1 — latest (block) verdict wins");
  assert.match(res.stderr, /auditor verdict is "block"/);
  assert.match(res.stderr, /re-audit found regression/);

  const events = readEvents(stateFile);
  assert.ok(!events.some((e) => e.event_type === "phase_transition"),
    "must not emit phase_transition when latest verdict blocks");
});

test("8e. advance uses the LATEST verdict (re-audit replaces earlier)", () => {
  const tempdir = tracked(uniqueTmp("ff-relatest"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  overlayHelloPhases(tempdir);
  const stateFile = join(tempdir, "STATE.jsonl");

  // First verdict: block.
  persistVerdict(stateFile, {
    verdict: "block",
    phase: "phase-a",
    gate_name: "setup",
    remediation: "first round failed",
  });
  // Re-audit: pass.
  persistVerdict(stateFile, makePassVerdict("phase-a", { gate_name: "setup" }));

  runNode(ADVANCE_SCRIPT, ["phase-a", "phase-b", "--workspace", tempdir], { env });
  const events = readEvents(stateFile);
  const pt = events.find((e) => e.event_type === "phase_transition");
  assert.ok(pt, "expected phase_transition after re-audit pass");
});

test("init refuses when PLAN.md exists without --force", () => {
  const tempdir = tracked(uniqueTmp("ff-refuse"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  assert.ok(existsSync(join(tempdir, "PLAN.md")));

  const res = runNode(INIT_SCRIPT, [tempdir], { env, expectZero: false });
  assert.equal(res.code, 1, "expected exit 1 for refusal");
  assert.match(res.stderr, /refusing to overwrite/i);
});

test("init with --force overwrites PLAN.md but preserves other files", () => {
  const tempdir = tracked(uniqueTmp("ff-force"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });

  const keeper = join(tempdir, "my-user-file.txt");
  writeFileSync(keeper, "do not delete");

  runNode(INIT_SCRIPT, [tempdir, "--force"], { env });
  assert.ok(existsSync(keeper), "user file should survive --force");
  assert.equal(readFileSync(keeper, "utf8"), "do not delete");

  const events = readEvents(join(tempdir, "STATE.jsonl"));
  const inits = events.filter((e) => e.event_type === "project_initialized");
  assert.equal(inits.length, 2, "two init events (first + forced second)");
  assert.equal(inits[1].extra.force, true);
});

test("init rejects missing target-dir argument with exit 2", () => {
  const env = makeEnv(tmpdir());
  const res = runNode(INIT_SCRIPT, [], { env, expectZero: false });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /target-dir.*is required/i);
});

test("init --help prints usage and exits 0", () => {
  const env = makeEnv(tmpdir());
  const { code, stdout } = runNode(INIT_SCRIPT, ["--help"], { env });
  assert.equal(code, 0);
  assert.match(stdout, /Usage: init\.mjs/);
  assert.match(stdout, /--force/);
});

test("advance --help prints usage and exits 0", () => {
  const env = makeEnv(tmpdir());
  const { code, stdout } = runNode(ADVANCE_SCRIPT, ["--help"], { env });
  assert.equal(code, 0);
  assert.match(stdout, /Usage: advance\.mjs/);
  assert.match(stdout, /from-phase/);
});

test("advance rejects same-phase transition with exit 2", () => {
  const tempdir = tracked(uniqueTmp("ff-same"));
  const env = makeEnv(tempdir);
  runNode(INIT_SCRIPT, [tempdir], { env });
  const res = runNode(
    ADVANCE_SCRIPT,
    ["phase-a", "phase-a", "--workspace", tempdir],
    { env, expectZero: false },
  );
  assert.equal(res.code, 2);
  assert.match(res.stderr, /must differ/i);
});
