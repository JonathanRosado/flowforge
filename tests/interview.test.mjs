import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendEvent, readEvents } from "../scripts/lib/state-log.mjs";
import {
  runInterview,
  interviewStatus,
  foldDraftPhases,
  countConfirmedProbes,
  nextQuestionId,
  renderPhaseSection,
  DEFAULT_MIN_CONFIDENCE,
  INTERVIEW_PHASE,
  INTERVIEW_OWNER,
} from "../scripts/interview.mjs";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INTERVIEW_SCRIPT = join(PLUGIN_ROOT, "scripts", "interview.mjs");

function uniqueTmp(prefix) {
  return mkdtempSync(join(tmpdir(), `${prefix}-${randomBytes(6).toString("hex")}-`));
}

function makeEnv(ws) {
  return { ...process.env, FLOWFORGE_STATE_DIR: ws, NO_COLOR: "1" };
}

function runCLI(args, env, { expectZero = true } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [INTERVIEW_SCRIPT, ...args], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    if (expectZero) {
      throw new Error(
        `interview.mjs ${args.join(" ")} exited ${err.status}\n` +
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

// ---------- pure helpers -------------------------------------------

test("INTERVIEW_PHASE + INTERVIEW_OWNER constants are stable identifiers", () => {
  assert.equal(INTERVIEW_PHASE, "_interview");
  assert.equal(INTERVIEW_OWNER, "interviewer");
});

test("DEFAULT_MIN_CONFIDENCE is the advertised 0.75 threshold", () => {
  assert.equal(DEFAULT_MIN_CONFIDENCE, 0.75);
});

test("nextQuestionId: empty log → q-0001", () => {
  assert.equal(nextQuestionId([]), "q-0001");
});

test("nextQuestionId: increments past largest seen id, ignoring malformed", () => {
  const events = [
    { extra: { question_id: "q-0003" } },
    { extra: { question_id: "not-a-qid" } },
    { extra: { question_id: "q-0009" } },
    { extra: { question_id: "q-0002" } },
  ];
  assert.equal(nextQuestionId(events), "q-0010");
});

test("interviewStatus: not_started when no interview events", () => {
  assert.equal(interviewStatus([]).state, "not_started");
  assert.equal(
    interviewStatus([{ phase: "other", event_type: "x" }]).state,
    "not_started",
  );
});

test("interviewStatus: in_progress after started, complete after complete", () => {
  const started = [{ phase: "_interview", event_type: "interview_started" }];
  assert.equal(interviewStatus(started).state, "in_progress");
  const done = [
    ...started,
    { phase: "_interview", event_type: "interview_complete" },
  ];
  assert.equal(interviewStatus(done).state, "complete");
});

test("interviewStatus: abandoned and skipped carry their reason", () => {
  const ab = [
    { phase: "_interview", event_type: "interview_started" },
    {
      phase: "_interview",
      event_type: "interview_abandoned",
      extra: { reason: "exploratory" },
    },
  ];
  const st = interviewStatus(ab);
  assert.equal(st.state, "abandoned");
  assert.equal(st.reason, "exploratory");

  const sk = [
    {
      phase: "_interview",
      event_type: "interview_skipped",
      extra: { reason: "hand-authored" },
    },
  ];
  assert.equal(interviewStatus(sk).state, "skipped");
});

test("foldDraftPhases: latest draft per phase_id wins", () => {
  const events = [
    {
      phase: "_interview",
      event_type: "interview_draft_phase",
      timestamp: "2026-04-21T01:00:00.000Z",
      extra: { phase_id: "phase-a", name: "first", gate: "g1", confidence: 0.5 },
    },
    {
      phase: "_interview",
      event_type: "interview_draft_phase",
      timestamp: "2026-04-21T02:00:00.000Z",
      extra: { phase_id: "phase-a", name: "second", gate: "g2", confidence: 0.9 },
    },
    {
      phase: "_interview",
      event_type: "interview_draft_phase",
      timestamp: "2026-04-21T03:00:00.000Z",
      extra: { phase_id: "phase-b", name: "only", gate: "g3", confidence: 0.8 },
    },
  ];
  const map = foldDraftPhases(events);
  assert.equal(map.size, 2);
  assert.equal(map.get("phase-a").name, "second");
  assert.equal(map.get("phase-a").confidence, 0.9);
  assert.equal(map.get("phase-b").name, "only");
});

test("foldDraftPhases: rejects malformed phase_id", () => {
  const events = [
    {
      phase: "_interview",
      event_type: "interview_draft_phase",
      extra: { phase_id: "PHASE-BAD", name: "x", gate: "x", confidence: 1 },
    },
  ];
  assert.equal(foldDraftPhases(events).size, 0);
});

test("countConfirmedProbes: only confirmed probes for the phase count", () => {
  const events = [
    {
      phase: "_interview",
      event_type: "interview_probe",
      extra: { phase_id: "phase-a", user_confirmed: true },
    },
    {
      phase: "_interview",
      event_type: "interview_probe",
      extra: { phase_id: "phase-a", user_confirmed: false },
    },
    {
      phase: "_interview",
      event_type: "interview_probe",
      extra: { phase_id: "phase-b", user_confirmed: true },
    },
  ];
  assert.equal(countConfirmedProbes(events, "phase-a"), 1);
  assert.equal(countConfirmedProbes(events, "phase-b"), 1);
  assert.equal(countConfirmedProbes(events, "phase-c"), 0);
});

test("renderPhaseSection produces a plan-graph-parseable block", () => {
  const draft = {
    phase_id: "phase-a",
    name: "core",
    gate: "tests pass",
    confidence: 0.9,
    description: "short description",
    deliverables_inline: [
      { name: "lib", files: "lib.mjs", ralph_able: true, verifier: "tests/lib.test.mjs" },
    ],
  };
  const md = renderPhaseSection(draft, 0, { stateDir: "/tmp/x" });
  assert.match(md, /^## Phase A — core\n/);
  assert.match(md, /\*\*Gate:\*\* tests pass/);
  assert.match(md, /\| lib \| lib\.mjs \| yes \| tests\/lib\.test\.mjs \|/);
  assert.match(md, /Interview confidence: 0\.90/);
});

// ---------- CLI lifecycle ------------------------------------------

test("start → question → answer → draft → complete writes PLAN.md and emits interview_complete", () => {
  const ws = uniqueTmp("ff-int-happy");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "ship a calculator"], env);

    const q = runCLI(
      ["question", "--workspace", ws, "--topic", "scope", "--text", "what is done?"],
      env,
    );
    const qid = q.stdout.trim();
    assert.match(qid, /^q-0001$/);

    runCLI(
      ["answer", "--workspace", ws, "--question-id", qid, "--text", "tests pass", "--mode", "direct"],
      env,
    );

    runCLI(
      [
        "draft-phase",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--name", "Core add",
        "--gate", "npm test exits 0",
        "--confidence", "0.9",
        "--description", "simple sum",
        "--deliverables",
        '[{"name":"sum","files":"sum.mjs","ralph_able":true,"verifier":"tests/sum.test.mjs"}]',
      ],
      env,
    );

    const c = runCLI(["complete", "--workspace", ws], env);
    assert.match(c.stdout, /interview complete/);

    const planPath = join(ws, "PLAN.md");
    assert.ok(existsSync(planPath), "PLAN.md should be written");
    const plan = readFileSync(planPath, "utf8");
    assert.match(plan, /goal:.*calculator/);
    assert.match(plan, /## Phase A — Core add/);
    assert.match(plan, /\*\*Gate:\*\* npm test exits 0/);

    const events = readEvents(join(ws, "STATE.jsonl"));
    const types = events.filter((e) => e.phase === "_interview").map((e) => e.event_type);
    assert.deepEqual(types, [
      "interview_started",
      "interview_question",
      "interview_answer",
      "interview_draft_phase",
      "interview_complete",
    ]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("complete refuses when a phase has confidence < threshold and no confirmed probes", () => {
  const ws = uniqueTmp("ff-int-lowconf");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    runCLI(
      [
        "draft-phase",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--name", "fuzzy",
        "--gate", "maybe works",
        "--confidence", "0.5",
        "--deliverables",
        '[{"name":"x","files":"x.mjs","ralph_able":true,"verifier":"tests/x.test.mjs"}]',
      ],
      env,
    );
    const c = runCLI(["complete", "--workspace", ws], env, { expectZero: false });
    assert.equal(c.code, 3);
    assert.match(c.stderr, /below threshold/);
    assert.match(c.stderr, /no confirmed probes/);
    // PLAN.md should NOT exist.
    assert.ok(!existsSync(join(ws, "PLAN.md")), "PLAN.md should not be written on validation fail");
    // No interview_complete on the log.
    const events = readEvents(join(ws, "STATE.jsonl"));
    assert.ok(!events.some((e) => e.event_type === "interview_complete"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("complete accepts low-confidence phase after a confirmed probe", () => {
  const ws = uniqueTmp("ff-int-probed");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    runCLI(
      [
        "draft-phase",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--name", "probed",
        "--gate", "exit 0 from tests/x.test.mjs",
        "--confidence", "0.5",
        "--deliverables",
        '[{"name":"x","files":"x.mjs","ralph_able":true,"verifier":"tests/x.test.mjs"}]',
      ],
      env,
    );
    runCLI(
      [
        "probe",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--probe-text", "empty x.mjs would fail the test because X",
        "--confirmed", "true",
      ],
      env,
    );
    const c = runCLI(["complete", "--workspace", ws], env);
    assert.match(c.stdout, /interview complete/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("draft-phase rejects ralph_able deliverable without verifier", () => {
  const ws = uniqueTmp("ff-int-noverif");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    const r = runCLI(
      [
        "draft-phase",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--name", "n",
        "--gate", "g",
        "--confidence", "0.9",
        "--deliverables", '[{"name":"x","files":"x.mjs","ralph_able":true}]',
      ],
      env,
      { expectZero: false },
    );
    assert.equal(r.code, 2);
    assert.match(r.stderr, /no verifier/i);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("abandon logs abandoned and blocks subsequent complete", () => {
  const ws = uniqueTmp("ff-int-abandon");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    runCLI(
      ["abandon", "--workspace", ws, "--reason", "exploratory", "--suggested-tool", "plain claude"],
      env,
    );
    const c = runCLI(["complete", "--workspace", ws], env, { expectZero: false });
    assert.equal(c.code, 1);
    assert.match(c.stderr, /abandoned/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("skip logs interview_skipped on fresh workspace (no start required)", () => {
  const ws = uniqueTmp("ff-int-skip");
  const env = makeEnv(ws);
  try {
    runCLI(
      ["skip", "--workspace", ws, "--reason", "hand-authored"],
      env,
    );
    const events = readEvents(join(ws, "STATE.jsonl"));
    const skipped = events.find((e) => e.event_type === "interview_skipped");
    assert.ok(skipped);
    assert.equal(skipped.extra.plan_md_source, "hand-authored");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("resume reports in_progress with answered/pending counts", () => {
  const ws = uniqueTmp("ff-int-resume");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    const q1 = runCLI(
      ["question", "--workspace", ws, "--topic", "scope", "--text", "q1"],
      env,
    );
    runCLI(
      ["question", "--workspace", ws, "--topic", "scope", "--text", "q2"],
      env,
    );
    runCLI(
      ["answer", "--workspace", ws, "--question-id", q1.stdout.trim(), "--text", "a1"],
      env,
    );
    const r = runCLI(["resume", "--workspace", ws], env);
    const snap = JSON.parse(r.stdout);
    assert.equal(snap.status, "in_progress");
    assert.equal(snap.questions_answered, 1);
    assert.equal(snap.questions_pending, 1);
    assert.equal(snap.pending_questions.length, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("start refuses to restart an in-progress interview", () => {
  const ws = uniqueTmp("ff-int-double");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    const r = runCLI(
      ["start", "--workspace", ws, "--goal", "y"],
      env,
      { expectZero: false },
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already in progress/i);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("complete refuses when PLAN.md exists and --force-overwrite is not passed", () => {
  const ws = uniqueTmp("ff-int-planexists");
  const env = makeEnv(ws);
  try {
    writeFileSync(join(ws, "PLAN.md"), "# existing\n");
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    runCLI(
      [
        "draft-phase",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--name", "n",
        "--gate", "g",
        "--confidence", "0.9",
        "--deliverables",
        '[{"name":"x","files":"x.mjs","ralph_able":false,"verifier":"manual"}]',
      ],
      env,
    );
    const r = runCLI(["complete", "--workspace", ws], env, { expectZero: false });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already exists/);

    const r2 = runCLI(["complete", "--workspace", ws, "--force-overwrite"], env);
    assert.match(r2.stdout, /interview complete/);
    // PLAN.md replaced.
    const plan = readFileSync(join(ws, "PLAN.md"), "utf8");
    assert.match(plan, /## Phase A — n/);
    assert.doesNotMatch(plan, /# existing/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ---------- deliverables artifact spill ----------------------------

test("draft-phase spills deliverables to artifact file when inline would exceed cap", () => {
  const ws = uniqueTmp("ff-int-spill");
  const env = makeEnv(ws);
  try {
    runCLI(["start", "--workspace", ws, "--goal", "x"], env);
    // Build a bulky deliverables array that exceeds 2000 bytes serialized.
    const deliverables = [];
    for (let i = 0; i < 20; i++) {
      deliverables.push({
        name: `deliverable ${i} — with a rather lengthy descriptive name to eat bytes`,
        files: `src/dir-${i}/file-${i}-with-a-long-name.mjs`,
        ralph_able: true,
        verifier: `tests/deliverable-${i}-with-descriptive-suffix.test.mjs`,
      });
    }
    runCLI(
      [
        "draft-phase",
        "--workspace", ws,
        "--phase-id", "phase-a",
        "--name", "bulk",
        "--gate", "all tests pass",
        "--confidence", "0.9",
        "--deliverables", JSON.stringify(deliverables),
      ],
      env,
    );
    const events = readEvents(join(ws, "STATE.jsonl"));
    const draft = events.find((e) => e.event_type === "interview_draft_phase");
    assert.ok(draft);
    // Should NOT be inlined.
    assert.equal(draft.extra.deliverables_inline, undefined);
    // Should have a ref.
    assert.ok(typeof draft.extra.deliverables_ref === "string");
    assert.ok(existsSync(draft.extra.deliverables_ref));
    assert.equal(draft.extra.deliverables_count, 20);
    // Event entry stays under the ledger-line ceiling (4000 bytes).
    const line = JSON.stringify(draft);
    assert.ok(Buffer.byteLength(line, "utf8") <= 4000, `event is ${line.length} bytes, exceeds cap`);
    // complete still reads deliverables via the ref.
    const c = runCLI(["complete", "--workspace", ws], env);
    assert.match(c.stdout, /interview complete/);
    const plan = readFileSync(join(ws, "PLAN.md"), "utf8");
    assert.match(plan, /\| deliverable 0 — with a rather/);
    assert.match(plan, /\| deliverable 19 — with a rather/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ---------- advance.mjs interview gate -----------------------------

test("advance.mjs refuses FIRST phase_transition without interview_complete or interview_skipped", async () => {
  const { runAdvance } = await import("../scripts/advance.mjs");
  const { resolvePaths } = await import("../scripts/lib/paths.mjs");
  const ws = uniqueTmp("ff-adv-nointerview");
  try {
    const { stateFile } = resolvePaths(ws);
    // Seed a valid pass verdict (without interview_complete). Advance should
    // still block because interview gate fires BEFORE verdict validation.
    appendEvent(stateFile, {
      phase: "phase-a",
      event_type: "auditor_verdict",
      owner: "auditor",
      extra: {
        status: "pass",
        gate_name: "g",
        gate_exit_code: 0,
        codex_blocker_count: 0,
        codex_high_count: 0,
        codex_dispatch_id: "task-abc",
        cross_ref_id: "synth1-abcdef",
      },
    });
    let stderrBuf = "";
    const code = await runAdvance({
      fromPhase: "phase-a",
      toPhase: "phase-b",
      workspaceRoot: ws,
      stdoutWrite: () => {},
      stderrWrite: (s) => { stderrBuf += s; },
    });
    assert.equal(code, 1);
    assert.match(stderrBuf, /interview gate blocks first transition/);
    assert.match(stderrBuf, /\/flowforge:interview/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("advance.mjs unblocks when interview_skipped is on the log", async () => {
  const { runAdvance } = await import("../scripts/advance.mjs");
  const { resolvePaths } = await import("../scripts/lib/paths.mjs");
  const ws = uniqueTmp("ff-adv-skipped");
  try {
    const { stateFile } = resolvePaths(ws);
    appendEvent(stateFile, {
      phase: "_interview",
      event_type: "interview_skipped",
      owner: "interviewer",
      extra: { reason: "test", plan_md_source: "example" },
    });
    appendEvent(stateFile, {
      phase: "phase-a",
      event_type: "auditor_verdict",
      owner: "auditor",
      extra: {
        status: "pass",
        gate_name: "g",
        gate_exit_code: 0,
        codex_blocker_count: 0,
        codex_high_count: 0,
        codex_dispatch_id: "task-abc",
        cross_ref_id: "synth1-abcdef",
      },
    });
    let out = "";
    const code = await runAdvance({
      fromPhase: "phase-a",
      toPhase: "phase-b",
      workspaceRoot: ws,
      stdoutWrite: (s) => { out += s; },
      stderrWrite: () => {},
    });
    assert.equal(code, 0, `advance should succeed after skip; out=${out}`);
    assert.match(out, /advanced phase-a -> phase-b/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("advance.mjs surfaces abandonment reason instead of generic missing-interview error", async () => {
  const { runAdvance } = await import("../scripts/advance.mjs");
  const { resolvePaths } = await import("../scripts/lib/paths.mjs");
  const ws = uniqueTmp("ff-adv-abandoned");
  try {
    const { stateFile } = resolvePaths(ws);
    appendEvent(stateFile, {
      phase: "_interview",
      event_type: "interview_abandoned",
      owner: "interviewer",
      extra: { reason: "exploratory research" },
    });
    let stderrBuf = "";
    const code = await runAdvance({
      fromPhase: "phase-a",
      toPhase: "phase-b",
      workspaceRoot: ws,
      stdoutWrite: () => {},
      stderrWrite: (s) => { stderrBuf += s; },
    });
    assert.equal(code, 1);
    assert.match(stderrBuf, /interview_abandoned event on the log/);
    assert.match(stderrBuf, /exploratory research/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("advance.mjs gate applies only to the FIRST transition (idempotent for later advances)", async () => {
  const { runAdvance } = await import("../scripts/advance.mjs");
  const { resolvePaths } = await import("../scripts/lib/paths.mjs");
  const ws = uniqueTmp("ff-adv-subsequent");
  try {
    const { stateFile } = resolvePaths(ws);
    // A prior phase_transition already exists (legacy project or mid-run).
    // The interview gate must NOT re-fire — advance should depend only on
    // verdict semantics from here on.
    appendEvent(stateFile, {
      phase: "phase-b",
      event_type: "phase_transition",
      owner: "advancer",
      extra: { from_phase: "phase-a", to_phase: "phase-b", cross_ref_id: "x1-abcdef", codex_dispatch_id: "d1" },
    });
    appendEvent(stateFile, {
      phase: "phase-b",
      event_type: "auditor_verdict",
      owner: "auditor",
      extra: {
        status: "pass",
        gate_name: "g",
        gate_exit_code: 0,
        codex_blocker_count: 0,
        codex_high_count: 0,
        codex_dispatch_id: "task-abc",
        cross_ref_id: "synth2-abcdef",
      },
    });
    let out = "";
    const code = await runAdvance({
      fromPhase: "phase-b",
      toPhase: "phase-c",
      workspaceRoot: ws,
      stdoutWrite: (s) => { out += s; },
      stderrWrite: () => {},
    });
    assert.equal(code, 0, `subsequent advance must not re-check interview gate`);
    assert.match(out, /advanced phase-b -> phase-c/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ---------- programmatic API ---------------------------------------

test("runInterview programmatic entry: resume on a fresh workspace returns not_started", async () => {
  const ws = uniqueTmp("ff-int-prog");
  const env = makeEnv(ws);
  const prevEnv = { ...process.env };
  process.env.FLOWFORGE_STATE_DIR = ws;
  // Capture stdout via a temporary swap.
  const origWrite = process.stdout.write.bind(process.stdout);
  let buf = "";
  process.stdout.write = (chunk) => { buf += chunk; return true; };
  try {
    const code = await runInterview({ argv: ["resume", "--workspace", ws] });
    process.stdout.write = origWrite;
    assert.equal(code, 0);
    const snap = JSON.parse(buf);
    assert.equal(snap.status, "not_started");
  } finally {
    process.stdout.write = origWrite;
    Object.assign(process.env, prevEnv);
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    rmSync(ws, { recursive: true, force: true });
  }
});
