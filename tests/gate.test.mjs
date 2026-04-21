import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGate } from "../scripts/gate.mjs";

function setupWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), "ff-gate-"));
  mkdirSync(join(ws, "gates"), { recursive: true });
  return ws;
}

function writeGate(ws, name, body) {
  const p = join(ws, "gates", `${name}.sh`);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
  return p;
}

function readEvents(ws) {
  const stateFile = join(ws, ".flowforge", "STATE.jsonl");
  if (!existsSync(stateFile)) return [];
  return readFileSync(stateFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .map((e) => ({ ...e, ...(e.extra ?? {}) }));
}

test("gate pass: emits gate_start + gate_pass events sharing run_id", async () => {
  const ws = setupWorkspace();
  writeGate(ws, "green", "#!/usr/bin/env bash\nexit 0\n");
  const code = await runGate({ gateName: "green", workspaceRoot: ws, phase: "A" });
  assert.equal(code, 0);
  const events = readEvents(ws);
  assert.equal(events.length, 2);
  assert.equal(events[0].event_type, "gate_start");
  assert.equal(events[0].phase, "A");
  assert.equal(events[0].owner, "gate-runner");
  assert.equal(events[0].gate_name, "green");
  assert.match(events[0].run_id, /^g_\d{8}_\d{6}_[0-9a-f]{6}$/);
  assert.equal(events[1].event_type, "gate_pass");
  assert.equal(events[1].gate_name, "green");
  assert.equal(events[1].run_id, events[0].run_id);
});

test("gate block: emits gate_start + gate_block with stderr + remediation", async () => {
  const ws = setupWorkspace();
  const body = `#!/usr/bin/env bash
# REMEDIATION: fix the broken thing by running make repair
echo "something went wrong" >&2
exit 7
`;
  writeGate(ws, "red", body);
  const code = await runGate({ gateName: "red", workspaceRoot: ws, phase: "B" });
  assert.equal(code, 7);
  const events = readEvents(ws);
  assert.equal(events.length, 2);
  assert.equal(events[0].event_type, "gate_start");
  assert.equal(events[0].gate_name, "red");
  const e = events[1];
  assert.equal(e.event_type, "gate_block");
  assert.equal(e.gate_name, "red");
  assert.equal(e.exit_code, 7);
  assert.match(e.stderr_preview, /something went wrong/);
  assert.equal(e.remediation, "fix the broken thing by running make repair");
  assert.equal(e.run_id, events[0].run_id);
});

test("gate block without remediation: event has null remediation", async () => {
  const ws = setupWorkspace();
  writeGate(ws, "plain", "#!/usr/bin/env bash\nexit 1\n");
  const code = await runGate({ gateName: "plain", workspaceRoot: ws, phase: null });
  assert.equal(code, 1);
  const events = readEvents(ws);
  const block = events.find((e) => e.event_type === "gate_block");
  assert.ok(block);
  assert.equal(block.remediation, null);
  const start = events.find((e) => e.event_type === "gate_start");
  assert.ok(start);
  assert.equal(block.run_id, start.run_id);
});

test("explicit runId is propagated to all gate events", async () => {
  const ws = setupWorkspace();
  writeGate(ws, "ok", "#!/usr/bin/env bash\nexit 0\n");
  const code = await runGate({
    gateName: "ok",
    workspaceRoot: ws,
    phase: "A",
    runId: "g_supplied_test_id",
  });
  assert.equal(code, 0);
  const events = readEvents(ws);
  assert.equal(events[0].run_id, "g_supplied_test_id");
  assert.equal(events[1].run_id, "g_supplied_test_id");
});

test("gate_error carries run_id but no gate_start (preflight failure)", async () => {
  const ws = setupWorkspace();
  const code = await runGate({ gateName: "missing", workspaceRoot: ws, phase: "A" });
  assert.notEqual(code, 0);
  const events = readEvents(ws);
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, "gate_error");
  assert.equal(events[0].reason, "script_missing");
  assert.match(events[0].run_id, /^g_\d{8}_\d{6}_[0-9a-f]{6}$/);
});

test("missing gate script: loud error + gate_error event, no execution", async () => {
  const ws = setupWorkspace();
  const code = await runGate({ gateName: "nonexistent", workspaceRoot: ws, phase: "A" });
  assert.notEqual(code, 0);
  const events = readEvents(ws);
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, "gate_error");
  assert.equal(events[0].reason, "script_missing");
});

test("sample-gate.sh from the flowforge repo passes on a workspace with PLAN.md", async () => {
  const ws = setupWorkspace();
  writeFileSync(join(ws, "PLAN.md"), "# test plan\n");
  // Copy the real sample-gate.sh (the one we ship).
  const real = readFileSync(
    join(import.meta.dirname, "..", "gates", "sample-gate.sh"),
    "utf8",
  );
  writeGate(ws, "sample-gate", real);
  const code = await runGate({ gateName: "sample-gate", workspaceRoot: ws, phase: null });
  assert.equal(code, 0);
});

test("gate name with slash / path-traversal is contained to gates/ dir", async () => {
  const ws = setupWorkspace();
  const code = await runGate({
    gateName: "does-not-exist-subdir/gate",
    workspaceRoot: ws,
    phase: null,
  });
  assert.notEqual(code, 0);
  const events = readEvents(ws);
  assert.equal(events[0].event_type, "gate_error");
});

test("path traversal '../evil' is rejected before exec (regression)", async () => {
  const ws = setupWorkspace();
  // Plant an executable script OUTSIDE gates/ that would be caught by a naive join().
  // The attacker picks gateName="../evil" so <ws>/gates/../evil.sh resolves to <ws>/evil.sh.
  const evil = join(ws, "evil.sh");
  writeFileSync(evil, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(evil, 0o755);

  const code = await runGate({ gateName: "../evil", workspaceRoot: ws, phase: null });
  assert.notEqual(code, 0);
  const events = readEvents(ws);
  assert.equal(events[0].event_type, "gate_error");
  assert.equal(events[0].reason, "path_traversal");
});

test("sibling-prefix trick is rejected (regression)", async () => {
  // Attacker crafts a gateName that composes with join() to produce a path
  // like `<ws>/gates-evil/ok.sh` — which starts with `<ws>/gates` as a string prefix
  // but is a different directory. The sep-boundary check must catch this.
  const ws = setupWorkspace();
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(ws, "gates-evil"), { recursive: true });
  const evil = join(ws, "gates-evil", "ok.sh");
  writeFileSync(evil, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(evil, 0o755);

  const code = await runGate({ gateName: "../gates-evil/ok", workspaceRoot: ws, phase: null });
  assert.notEqual(code, 0);
  const events = readEvents(ws);
  assert.equal(events[0].event_type, "gate_error");
  assert.equal(events[0].reason, "path_traversal");
});

test("symlink escape is rejected (regression)", async () => {
  const ws = setupWorkspace();
  const { symlinkSync } = await import("node:fs");
  // Place target outside gates/, then create a symlink inside gates/ pointing to it.
  const target = join(ws, "outside.sh");
  writeFileSync(target, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(target, 0o755);
  symlinkSync(target, join(ws, "gates", "link.sh"));

  const code = await runGate({ gateName: "link", workspaceRoot: ws, phase: null });
  assert.notEqual(code, 0);
  const events = readEvents(ws);
  assert.equal(events[0].event_type, "gate_error");
  assert.equal(events[0].reason, "path_traversal");
});

test("gate with >1MB stderr does not crash (ENOBUFS regression)", async () => {
  const ws = setupWorkspace();
  // 2MB of stderr noise, then exit non-zero.
  const body = `#!/usr/bin/env bash
dd if=/dev/urandom bs=1024 count=2048 2>/dev/null | base64 >&2
exit 4
`;
  writeGate(ws, "loud", body);
  const code = await runGate({ gateName: "loud", workspaceRoot: ws, phase: "A" });
  assert.equal(code, 4);
  const events = readEvents(ws);
  const block = events.find((e) => e.event_type === "gate_block");
  assert.ok(block, "expected gate_block event despite large stderr");
  // stderr_preview must be bounded (we cap at 1024).
  assert.ok(block.stderr_preview.length <= 1024 + 64);
  // We should have counted >1MB total.
  assert.ok(block.stderr_bytes_total >= 1024 * 1024);
});
