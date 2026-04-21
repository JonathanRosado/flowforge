import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { persistVerdict, mintCrossRef } from "../scripts/lib/cross-ref.mjs";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HELLO_EXAMPLE = join(PLUGIN_ROOT, "examples", "hello-phases");

const INIT_SCRIPT = join(PLUGIN_ROOT, "scripts", "init.mjs");
const GATE_SCRIPT = join(PLUGIN_ROOT, "scripts", "gate.mjs");
const RALPH_SCRIPT = join(PLUGIN_ROOT, "scripts", "ralph.mjs");
const DISPATCH_SCRIPT = join(PLUGIN_ROOT, "scripts", "dispatch.mjs");
const ADVANCE_SCRIPT = join(PLUGIN_ROOT, "scripts", "advance.mjs");

function uniqueTmp(prefix) {
  const suffix = randomBytes(6).toString("hex");
  return mkdtempSync(join(tmpdir(), `${prefix}-${suffix}-`));
}

function runNode(script, args, { cwd, env }) {
  return execFileSync(process.execPath, [script, ...args], {
    cwd: cwd ?? process.cwd(),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readEvents(stateFile) {
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

// This test runs the exact sequence documented in
// examples/hello-phases/README.md and asserts that the event types land in
// the documented order. If docs and reality drift apart, this test fails.
test("hello-phases walkthrough matches the example README order", () => {
  const workspace = uniqueTmp("hello-phases-e2e");
  const env = { ...process.env, FLOWFORGE_STATE_DIR: workspace, NO_COLOR: "1" };
  const stateFile = join(workspace, "STATE.jsonl");

  try {
    // 1. init — project_initialized
    runNode(INIT_SCRIPT, [workspace], { env });

    // overlay hello-phases example on top of init scaffold (README step 1 tail)
    cpSync(join(HELLO_EXAMPLE, "PLAN.md"), join(workspace, "PLAN.md"));
    for (const f of ["setup.sh", "run.sh", "verify.sh"]) {
      cpSync(join(HELLO_EXAMPLE, "gates", f), join(workspace, "gates", f));
    }
    cpSync(
      join(HELLO_EXAMPLE, "verifiers", "without-groundtruth", "hello.mjs"),
      join(workspace, "verifiers", "without-groundtruth", "hello.mjs"),
    );

    // 2. skip the interview — this example ships a hand-authored PLAN.md,
    // so it bypasses the interview gate advance.mjs enforces on the first
    // phase_transition. The README documents this as the skip step.
    runNode(
      join(PLUGIN_ROOT, "scripts", "interview.mjs"),
      ["skip", "--workspace", workspace, "--reason", "hand-authored example", "--source", "example"],
      { env },
    );

    // 3. dispatch — specialist_dispatch (NOT phase_transition)
    runNode(DISPATCH_SCRIPT, ["Phase A — setup", "--workspace", workspace], { env });

    // 3. gate — gate_pass
    runNode(GATE_SCRIPT, ["setup", "--workspace", workspace], { env });

    // 4. ralph — ralph_start + ralph_iteration + ralph_complete
    runNode(
      RALPH_SCRIPT,
      [
        join(workspace, "verifiers", "without-groundtruth", "hello.mjs"),
        "--workspace", workspace,
        "--phase", "phase-b",
        "--max-iter", "3",
      ],
      { env },
    );

    // 5. synthesize auditor verdict (README calls persistVerdict directly)
    const ref = mintCrossRef({
      phase: "phase-a",
      event_type: "blind_review",
      caller: "auditor",
    });
    persistVerdict(stateFile, {
      verdict: "pass",
      phase: "phase-a",
      gate_name: "setup",
      gate_exit_code: 0,
      codex_blocker_count: 0,
      codex_high_count: 0,
      codex_dispatch_id: "demo-codex-task-id",
      cross_ref_id: ref.flowforge_id,
    });

    // 6. advance — phase_transition
    runNode(ADVANCE_SCRIPT, ["phase-a", "phase-b", "--workspace", workspace], { env });

    // Assert the README's documented event order.
    const events = readEvents(stateFile);
    const types = events.map((e) => e.event_type);

    const expectedOrder = [
      "project_initialized",
      "interview_skipped",
      "specialist_dispatch",
      "gate_pass",
      "ralph_start",
      "ralph_iteration",
      "ralph_complete",
      "auditor_verdict",
      "phase_transition",
    ];

    // Each expected event should appear in order. Other events (like
    // implementation details of ralph) may appear between them; we don't
    // require exact adjacency, only the README's sequence.
    let idx = -1;
    for (const want of expectedOrder) {
      const found = types.indexOf(want, idx + 1);
      assert.ok(
        found > idx,
        `example README sequence broken: expected '${want}' after index ${idx}, types seen: ${types.join(", ")}`,
      );
      idx = found;
    }

    // Spot-check the cross-vendor provenance invariant the README calls out.
    const transition = events.find((e) => e.event_type === "phase_transition");
    assert.equal(transition.extra.from_phase, "phase-a");
    assert.equal(transition.extra.to_phase, "phase-b");
    assert.equal(transition.extra.cross_ref_id, ref.flowforge_id);
    assert.equal(transition.extra.codex_dispatch_id, "demo-codex-task-id");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// Guards against the trace.jsonl docs-evidence file drifting from the README
// event sequence — the trace is screenshotted into the README, so bit-rot
// here means the README lies.
test("examples/hello-phases/trace.jsonl sequence matches the README's documented event order", () => {
  const trace = join(HELLO_EXAMPLE, "trace.jsonl");
  assert.ok(existsSync(trace), "examples/hello-phases/trace.jsonl must exist");

  const events = readFileSync(trace, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));

  // The README chunk starting "The event log at the end" lists these in this
  // order. If the README changes, update this array to match and re-capture
  // the trace.
  const documentedOrder = [
    "project_initialized",
    "interview_skipped",
    "specialist_dispatch",
    "gate_pass",
    "ralph_start",
    "ralph_iteration",
    "ralph_complete",
    "auditor_verdict",
    "phase_transition",
  ];
  const actual = events.map((e) => e.event_type);
  assert.deepEqual(
    actual,
    documentedOrder,
    "trace.jsonl must match the README's documented event sequence exactly — re-run the example walkthrough and overwrite trace.jsonl if you changed the README",
  );
});
