import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "../scripts/dispatch.mjs";

function setupWorkspace() {
  return mkdtempSync(join(tmpdir(), "ff-dispatch-"));
}

function writePlan(ws, body) {
  writeFileSync(join(ws, "PLAN.md"), body);
}

function readEvents(stateDir) {
  const stateFile = join(stateDir, "STATE.jsonl");
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function capture() {
  const stdoutBuf = [];
  const stderrBuf = [];
  return {
    stdout: { write(s) { stdoutBuf.push(s); } },
    stderr: { write(s) { stderrBuf.push(s); } },
    out: () => stdoutBuf.join(""),
    err: () => stderrBuf.join(""),
  };
}

async function withStateDir(stateDir, fn) {
  const prev = process.env.FLOWFORGE_STATE_DIR;
  process.env.FLOWFORGE_STATE_DIR = stateDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.FLOWFORGE_STATE_DIR;
    else process.env.FLOWFORGE_STATE_DIR = prev;
  }
}

const THREE_PHASE_PLAN = `# Test Plan

## Phase Alpha — build stuff

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| thing | src/thing.mjs | no | tests/thing.test.mjs |

**Gate:** alpha-gate

## Phase Beta — ralph stuff

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| converge | tests/conv.mjs | yes | tests/conv.test.mjs |

**Gate:** beta-gate

**Verifier:** tests/conv.test.mjs

## Phase Gamma — audit only

**Gate:** gamma-gate
`;

const RALPHABLE_NO_VERIFIER_PLAN = `# Test Plan

## Phase Alpha — ralphable-no-verifier

**Ralph-able?:** yes

**Gate:** alpha-gate
`;

// --- Core routing tests ---

test("builder: non-ralphable phase with deliverables emits only specialist_dispatch", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0, `stderr: ${cap.err()}`);
    assert.match(cap.out(), /specialist: builder/);
    const events = readEvents(stateDir);
    // Blind-review fix: dispatch must NOT emit phase_transition. That's advance.mjs's job.
    const kinds = events.map((e) => e.event_type);
    assert.ok(!kinds.includes("phase_transition"), "dispatch.mjs must not emit phase_transition");
    assert.deepEqual(kinds, ["specialist_dispatch"]);
    const [evt] = events;
    assert.equal(evt.owner, "orchestrator");
    assert.equal(evt.extra.specialist, "builder");
    assert.match(evt.extra.dispatch_id, /^[0-9a-f]{8}$/);
    assert.equal(evt.phase, "Phase Alpha — build stuff");
  });
});

test("auditor: gate-only phase routes to auditor, emits only specialist_dispatch", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Gamma — audit only",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0, `stderr: ${cap.err()}`);
    assert.match(cap.out(), /specialist: auditor/);
    const events = readEvents(stateDir);
    assert.deepEqual(events.map((e) => e.event_type), ["specialist_dispatch"]);
    assert.equal(events[0].extra.specialist, "auditor");
  });
});

test("ambiguous: ralphable+verifier+deliverables escalates (exit 2, no dispatch)", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Beta — ralph stuff",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2, `stderr: ${cap.err()}`);
    assert.match(cap.err(), /ambiguous/i);
    const events = readEvents(stateDir);
    const kinds = events.map((e) => e.event_type);
    assert.ok(kinds.includes("orchestrator_escalation"));
    assert.ok(!kinds.includes("specialist_dispatch"));
    assert.ok(!kinds.includes("phase_transition"));
    const esc = events.find((e) => e.event_type === "orchestrator_escalation");
    assert.deepEqual(esc.extra.candidate_skills.sort(), ["builder", "ralph-runner"]);
  });
});

test("ralphable without verifier does NOT silently route to ralph-runner", async () => {
  const ws = setupWorkspace();
  writePlan(ws, RALPHABLE_NO_VERIFIER_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — ralphable-no-verifier",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2, `expected exit 2, got ${code}, stderr: ${cap.err()}`);
    assert.doesNotMatch(cap.out(), /specialist: ralph-runner/);
    const events = readEvents(stateDir);
    assert.ok(events.some((e) => e.event_type === "orchestrator_escalation"));
    assert.ok(!events.some((e) => e.event_type === "specialist_dispatch"));
  });
});

// --- --force tests ---

test("--force overrides selection; emits only specialist_dispatch", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Beta — ralph stuff",
      workspaceRoot: ws,
      force: "ralph-runner",
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0, `stderr: ${cap.err()}`);
    assert.match(cap.out(), /specialist: ralph-runner/);
    assert.match(cap.out(), /origin: --force override/);
    const events = readEvents(stateDir);
    assert.deepEqual(events.map((e) => e.event_type), ["specialist_dispatch"]);
    assert.equal(events[0].extra.specialist, "ralph-runner");
  });
});

test("--force ralph-runner refuses phase without verifier", async () => {
  const ws = setupWorkspace();
  writePlan(ws, RALPHABLE_NO_VERIFIER_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — ralphable-no-verifier",
      workspaceRoot: ws,
      force: "ralph-runner",
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 1);
    assert.match(cap.err(), /ralph-runner refused/);
    assert.match(cap.err(), /no verifier declared/);
    const events = readEvents(stateDir);
    assert.ok(!events.some((e) => e.event_type === "specialist_dispatch"));
  });
});

// --- Dry-run ---

test("--dry-run prints plan, writes no events", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      dryRun: true,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0, `stderr: ${cap.err()}`);
    assert.match(cap.out(), /DRY RUN/);
    assert.match(cap.out(), /specialist: builder/);
    const stateFile = join(stateDir, "STATE.jsonl");
    const count = existsSync(stateFile)
      ? readFileSync(stateFile, "utf8").split("\n").filter(Boolean).length
      : 0;
    assert.equal(count, 0, "dry-run must not write any events");
  });
});

test("--dry-run on ambiguous phase writes no escalation event", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Beta — ralph stuff",
      workspaceRoot: ws,
      dryRun: true,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2);
    const stateFile = join(stateDir, "STATE.jsonl");
    assert.ok(
      !existsSync(stateFile) ||
        readFileSync(stateFile, "utf8").split("\n").filter(Boolean).length === 0,
      "dry-run must not write any events even on ambiguous path",
    );
  });
});

// --- Error paths ---

test("invalid phase name: exit 1 with stderr listing known phases", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Ω — does not exist",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 1);
    assert.match(cap.err(), /phase 'Phase Ω — does not exist' not found/);
    assert.match(cap.err(), /Known phases:/);
  });
});

test("missing phase argument: exit 1 with usage", async () => {
  const cap = capture();
  const code = await dispatch({
    phaseName: null,
    workspaceRoot: tmpdir(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 1);
  assert.match(cap.err(), /phase name is required/);
});

test("invalid --force value: exit 1", async () => {
  const cap = capture();
  const code = await dispatch({
    phaseName: "Phase Alpha — build stuff",
    force: "not-a-real-specialist",
    workspaceRoot: tmpdir(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 1);
  assert.match(cap.err(), /not a valid specialist/);
});

test("missing PLAN.md: exit 3 internal error", async () => {
  const ws = setupWorkspace();
  const cap = capture();
  const code = await dispatch({
    phaseName: "Phase Alpha",
    workspaceRoot: ws,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 3);
  assert.match(cap.err(), /cannot read PLAN\.md/);
});

// --- Blind-review regression: concurrency + lock ---

test("repeated dispatch on same phase: each gets one specialist_dispatch (serialized via lockfile)", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap1 = capture();
    const code1 = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: cap1.stdout,
      stderr: cap1.stderr,
    });
    assert.equal(code1, 0);
    const cap2 = capture();
    const code2 = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: cap2.stdout,
      stderr: cap2.stderr,
    });
    assert.equal(code2, 0);
    const events = readEvents(stateDir);
    assert.equal(events.length, 2);
    assert.ok(events.every((e) => e.event_type === "specialist_dispatch"));
    assert.ok(!events.some((e) => e.event_type === "phase_transition"));
    assert.notEqual(events[0].extra.dispatch_id, events[1].extra.dispatch_id);
  });
});

test("concurrent dispatch on same phase: second gets ELOCKED (exit 5), no duplicate events", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const lockDir = join(stateDir, "locks");
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, "dispatch-phase-alpha-build-stuff.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ dispatch_id: "deadbeef", phase: "Phase Alpha — build stuff", pid: 99999 }) + "\n",
    );
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 5);
    assert.match(cap.err(), /dispatch lock held/);
    assert.match(cap.err(), /deadbeef/);
    const events = readEvents(stateDir);
    assert.ok(!events.some((e) => e.event_type === "specialist_dispatch"));
  });
});

test("concurrent dispatch on DIFFERENT phases: no collision (different lockfiles)", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const lockDir = join(stateDir, "locks");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "dispatch-phase-alpha-build-stuff.lock"),
      JSON.stringify({ dispatch_id: "alpha-lock", phase: "Phase Alpha", pid: 99999 }) + "\n",
    );
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Gamma — audit only",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0, `stderr: ${cap.err()}`);
    const events = readEvents(stateDir);
    assert.equal(events.length, 1);
    assert.equal(events[0].extra.specialist, "auditor");
  });
});

test("lock is released after successful dispatch (lockfile gone)", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0);
    const lockPath = join(stateDir, "locks", "dispatch-phase-alpha-build-stuff.lock");
    assert.ok(!existsSync(lockPath), "lockfile must be removed after successful dispatch");
  });
});

// --- Env-override ---

test("FLOWFORGE_STATE_DIR override: events land outside workspace, no .flowforge/ created", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = mkdtempSync(join(tmpdir(), "ff-dispatch-state-"));
  await withStateDir(stateDir, async () => {
    const cap = capture();
    const code = await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0, `stderr: ${cap.err()}`);
    assert.ok(existsSync(join(stateDir, "STATE.jsonl")));
    assert.ok(!existsSync(join(ws, ".flowforge", "STATE.jsonl")));
  });
});

test("phase_transition is never emitted — dispatch only owns specialist_dispatch", async () => {
  const ws = setupWorkspace();
  writePlan(ws, THREE_PHASE_PLAN);
  const stateDir = join(ws, ".flowforge-state");
  await withStateDir(stateDir, async () => {
    await dispatch({
      phaseName: "Phase Alpha — build stuff",
      workspaceRoot: ws,
      stdout: capture().stdout,
      stderr: capture().stderr,
    });
    await dispatch({
      phaseName: "Phase Gamma — audit only",
      workspaceRoot: ws,
      force: "auditor",
      stdout: capture().stdout,
      stderr: capture().stderr,
    });
    const events = readEvents(stateDir);
    assert.ok(events.length >= 2);
    assert.ok(
      !events.some((e) => e.event_type === "phase_transition"),
      "phase_transition must never be emitted by dispatch.mjs",
    );
  });
});
