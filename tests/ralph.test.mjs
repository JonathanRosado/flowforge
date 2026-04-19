import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRalph } from "../scripts/ralph.mjs";

function setupWorkspace() {
  return mkdtempSync(join(tmpdir(), "ff-ralph-"));
}

function readEvents(ws) {
  const stateFile = join(ws, ".flowforge", "STATE.jsonl");
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    // Flatten extra.* up one level for easier assertions; keeps tests readable.
    .map((e) => ({ ...e, ...(e.extra ?? {}) }));
}

function writeVerifier(ws, name, body) {
  const p = join(ws, name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

function makeIO() {
  const chunks = { stdout: [], stderr: [] };
  return {
    chunks,
    stdoutWrite: (s) => chunks.stdout.push(s),
    stderrWrite: (s) => chunks.stderr.push(s),
  };
}

test("verifier passes on iter 1 → loop exits 0 with ralph_complete", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(ws, "ok.sh", "#!/usr/bin/env bash\nexit 0\n");
  const io = makeIO();
  const code = await runRalph({
    verifier: v,
    maxIter: 5,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  assert.equal(code, 0);
  const events = readEvents(ws);
  const types = events.map((e) => e.event_type);
  assert.deepEqual(types, ["ralph_start", "ralph_iteration", "ralph_complete"]);
  assert.equal(events[1].iter_num, 1);
  assert.equal(events[1].verifier_exit_code, 0);
  assert.equal(events[2].iter_num, 1);
});

test("fail-fail-pass: exits 0 on iteration 3 with 3 ralph_iteration events", async () => {
  const ws = setupWorkspace();
  const counter = join(ws, "count");
  writeFileSync(counter, "0");
  const v = writeVerifier(
    ws,
    "flaky.sh",
    `#!/usr/bin/env bash
set -euo pipefail
n=$(cat "${counter}")
n=$((n+1))
echo "$n" > "${counter}"
echo "attempt $n" >&2
if [ "$n" -lt 3 ]; then exit 1; fi
exit 0
`,
  );
  const io = makeIO();
  const code = await runRalph({
    verifier: v,
    maxIter: 10,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  assert.equal(code, 0);
  const events = readEvents(ws);
  const iterEvents = events.filter((e) => e.event_type === "ralph_iteration");
  assert.equal(iterEvents.length, 3);
  assert.deepEqual(iterEvents.map((e) => e.iter_num), [1, 2, 3]);
  assert.deepEqual(iterEvents.map((e) => e.verifier_exit_code), [1, 1, 0]);
  // Prompt should have been echoed twice (once per fail), with stderr tail content.
  const stdoutText = io.chunks.stdout.join("");
  assert.match(stdoutText, /attempt 1/);
  assert.match(stdoutText, /attempt 2/);
  assert.match(stdoutText, /Ralph iteration 1\/10/);
  assert.match(stdoutText, /Ralph iteration 2\/10/);
});

test("exhaustion: logs ralph_exhausted and exits 4 at max-iter", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(ws, "fail.sh", "#!/usr/bin/env bash\nexit 1\n");
  const io = makeIO();
  const code = await runRalph({
    verifier: v,
    maxIter: 3,
    phase: "B",
    workspaceRoot: ws,
    ...io,
  });
  assert.equal(code, 4);
  const events = readEvents(ws);
  const types = events.map((e) => e.event_type);
  assert.equal(types.filter((t) => t === "ralph_iteration").length, 3);
  assert.ok(types.includes("ralph_exhausted"));
  const exhausted = events.find((e) => e.event_type === "ralph_exhausted");
  assert.equal(exhausted.max_iter, 3);
  assert.match(io.chunks.stderr.join(""), /exhausted/);
  // Every event from this run should share a run_id
  const startEvent = events.find((e) => e.event_type === "ralph_start");
  assert.ok(startEvent.run_id);
  assert.equal(exhausted.run_id, startEvent.run_id);
});

test("exit 127 (command not found) → short-circuits, no retries", async () => {
  const ws = setupWorkspace();
  // Shell that exits with literal 127 to simulate "command not found".
  const v = writeVerifier(
    ws,
    "nocmd.sh",
    "#!/usr/bin/env bash\nexec nonexistent-binary-xyz-12345 >/dev/null 2>&1\n",
  );
  // Above might yield bash exit 127 via exec failure.
  const io = makeIO();
  const code = await runRalph({
    verifier: v,
    maxIter: 10,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  // Ralph's own exit code for setup failures is 6 — distinct from verifier's 127
  // so callers can distinguish "Ralph bailed out" from "verifier is still iterating".
  assert.equal(code, 6);
  const events = readEvents(ws);
  const iters = events.filter((e) => e.event_type === "ralph_iteration");
  assert.equal(iters.length, 1);
  assert.equal(iters[0].verifier_exit_code, 127);
  const err = events.find((e) => e.event_type === "ralph_error");
  assert.ok(err);
  assert.equal(err.reason, "verifier_setup_failure");
  assert.match(io.chunks.stderr.join(""), /setup failure/);
});

test("spawn ENOENT (verifier missing) → preflight catches it before iterating", async () => {
  const ws = setupWorkspace();
  const io = makeIO();
  const code = await runRalph({
    verifier: join(ws, "does-not-exist.sh"),
    maxIter: 10,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  assert.equal(code, 2);
  const events = readEvents(ws);
  // Should be exactly one error event; no ralph_start because preflight failed.
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, "ralph_error");
  assert.equal(events[0].reason, "preflight_failed");
});

test("non-executable verifier → preflight rejects", async () => {
  const ws = setupWorkspace();
  const p = join(ws, "not-exec.sh");
  writeFileSync(p, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(p, 0o644);
  const io = makeIO();
  const code = await runRalph({
    verifier: p,
    maxIter: 5,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  assert.equal(code, 2);
  const events = readEvents(ws);
  assert.equal(events[0].event_type, "ralph_error");
  assert.match(io.chunks.stderr.join(""), /executable/);
});

test("stderr tail is captured into event and fed back into next prompt", async () => {
  const ws = setupWorkspace();
  // Verifier emits 5 distinct stderr lines every run, then fails until told.
  const counter = join(ws, "count");
  writeFileSync(counter, "0");
  const v = writeVerifier(
    ws,
    "chatty.sh",
    `#!/usr/bin/env bash
set -euo pipefail
n=$(cat "${counter}")
n=$((n+1))
echo "$n" > "${counter}"
for i in 1 2 3 4 5; do echo "line-$n-$i" >&2; done
if [ "$n" -lt 2 ]; then exit 1; fi
exit 0
`,
  );
  const io = makeIO();
  await runRalph({
    verifier: v,
    maxIter: 5,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  const events = readEvents(ws);
  const iter1 = events.find((e) => e.event_type === "ralph_iteration" && e.iter_num === 1);
  assert.ok(iter1.stderr_tail_bytes > 0);
  // Prompt for iter 1 should contain the verifier's stderr lines.
  const prompt = io.chunks.stdout.join("");
  assert.match(prompt, /line-1-5/);
});

test("verifier that backgrounds a process does not stall ralph (regression)", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(
    ws,
    "bg.sh",
    `#!/usr/bin/env bash
# Fork a child that inherits the stderr fd and outlives its parent.
( sleep 10; echo late >&2 ) &
echo "direct-child-done" >&2
exit 0
`,
  );
  const io = makeIO();
  const start = Date.now();
  const code = await runRalph({
    verifier: v,
    maxIter: 1,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  const elapsed = Date.now() - start;
  assert.equal(code, 0);
  assert.ok(elapsed < 3000, `ralph stalled past direct-child exit: ${elapsed}ms`);
});

test("stderr artifact file is written and referenced in the event log", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(
    ws,
    "chatty.sh",
    "#!/usr/bin/env bash\necho 'line a' >&2\necho 'line b' >&2\nexit 1\n",
  );
  const io = makeIO();
  await runRalph({
    verifier: v,
    maxIter: 1,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  const events = readEvents(ws);
  const iter1 = events.find((e) => e.event_type === "ralph_iteration");
  assert.ok(iter1.stderr_artifact_path);
  assert.ok(iter1.stderr_artifact_path.endsWith("iter-001.stderr.txt"));
  const { readFileSync, existsSync } = await import("node:fs");
  assert.ok(existsSync(iter1.stderr_artifact_path));
  const contents = readFileSync(iter1.stderr_artifact_path, "utf8");
  assert.match(contents, /line a/);
  assert.match(contents, /line b/);
});

test("concurrent Ralph on same phase: second fails fast with ELOCKED", async () => {
  const ws = setupWorkspace();
  // A verifier that blocks long enough for a second Ralph to try to start.
  const v = writeVerifier(
    ws,
    "slow.sh",
    "#!/usr/bin/env bash\nsleep 0.5\nexit 0\n",
  );

  // Manually write a stale-looking lock so Ralph #2 immediately collides.
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(ws, ".flowforge"), { recursive: true });
  writeFileSync(
    join(ws, ".flowforge", "ralph.A.lock"),
    JSON.stringify({
      pid: 999999,
      run_id: "r_preexisting",
      phase: "A",
      started_at: new Date().toISOString(),
    }) + "\n",
  );

  const io = makeIO();
  const code = await runRalph({
    verifier: v,
    maxIter: 3,
    phase: "A",
    workspaceRoot: ws,
    ...io,
  });
  // Exit code 5 = lock contention.
  assert.equal(code, 5);
  assert.match(io.chunks.stderr.join(""), /Ralph lock held/);
  // A lock-contention ralph_error should be in the log with lock_path.
  const events = readEvents(ws);
  const err = events.find((e) => e.event_type === "ralph_error" && e.reason === "lock_contention");
  assert.ok(err);
  assert.match(err.lock_path, /ralph\.A\.lock$/);
});

test("different phases can run concurrently (lockfile is per-phase)", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(ws, "ok.sh", "#!/usr/bin/env bash\nexit 0\n");
  const io1 = makeIO();
  const io2 = makeIO();
  const [c1, c2] = await Promise.all([
    runRalph({ verifier: v, maxIter: 1, phase: "A", workspaceRoot: ws, ...io1 }),
    runRalph({ verifier: v, maxIter: 1, phase: "B", workspaceRoot: ws, ...io2 }),
  ]);
  assert.equal(c1, 0);
  assert.equal(c2, 0);
});

test("abortSignal before iteration logs ralph_cancelled", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(ws, "fail.sh", "#!/usr/bin/env bash\nexit 1\n");
  const ac = new AbortController();
  ac.abort();
  const io = makeIO();
  const code = await runRalph({
    verifier: v,
    maxIter: 5,
    phase: "A",
    workspaceRoot: ws,
    abortSignal: ac.signal,
    ...io,
  });
  assert.equal(code, 130);
  const events = readEvents(ws);
  assert.ok(events.some((e) => e.event_type === "ralph_cancelled"));
});
