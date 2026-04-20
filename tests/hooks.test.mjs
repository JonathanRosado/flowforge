import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  symlinkSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const RALPH_GUARD = join(REPO_ROOT, "scripts", "hooks", "pretooluse-ralph-guard.mjs");
const GATE_GUARD = join(REPO_ROOT, "scripts", "hooks", "pretooluse-gate-guard.mjs");
const HOOKS_JSON = join(REPO_ROOT, "hooks", "hooks.json");

// Feed a JSON blob to stdin of a guard; return { code, stdout, stderr }.
// Swallows EPIPE on stdin writes: the guard is allowed to exit before reading all input
// (e.g., our DoS cap triggers mid-stream), and Node would otherwise raise an uncaught error.
function runGuard(guard, input, { timeoutMs = 5000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [guard], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`guard timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.stdin.on("error", (err) => {
      // EPIPE is expected when the guard early-exits before reading all stdin.
      if (err && err.code !== "EPIPE") rejectPromise(err);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? (signal ? 128 : 0), stdout, stderr, signal });
    });
    const payload = typeof input === "string" ? input : JSON.stringify(input);
    child.stdin.end(payload);
  });
}

function setupWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), "ff-hooks-"));
  mkdirSync(join(ws, "gates"), { recursive: true });
  mkdirSync(join(ws, "verifiers", "inference-time"), { recursive: true });
  return ws;
}

function writeVerifier(ws, relPath, body = "#!/usr/bin/env bash\nexit 0\n") {
  const abs = join(ws, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body);
  chmodSync(abs, 0o755);
  return abs;
}

function writeGate(ws, name, body = "#!/usr/bin/env bash\nexit 0\n") {
  const abs = join(ws, "gates", `${name}.sh`);
  writeFileSync(abs, body);
  chmodSync(abs, 0o755);
  return abs;
}

// Build a minimal PreToolUse stdin envelope.
function hookInput({ command, cwd, toolName = "Bash" }) {
  return {
    session_id: "test-session",
    transcript_path: "/tmp/test-transcript.jsonl",
    cwd,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: { command },
    tool_use_id: "toolu_test",
  };
}

// ---- hooks.json structural checks -------------------------------------------------------------

test("hooks.json: parses, has PreToolUse, matchers are Bash (not catchall)", () => {
  const cfg = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
  assert.ok(cfg.hooks, "hooks key exists");
  const pre = cfg.hooks.PreToolUse;
  assert.ok(Array.isArray(pre) && pre.length >= 2, "at least 2 PreToolUse matchers");
  for (const group of pre) {
    assert.equal(group.matcher, "Bash", "matcher must be Bash (matcher targets tool_name only)");
    assert.ok(Array.isArray(group.hooks) && group.hooks.length >= 1, "each group has hooks");
    for (const h of group.hooks) {
      assert.equal(h.type, "command");
      assert.ok(typeof h.if === "string" && h.if.length > 0, "handler must have an `if` filter — NOT catchall Bash");
      assert.equal(h.timeout, 5, "timeout is 5s (cowork convention)");
      assert.ok(h.command.includes("pretooluse-"), "command points to a pretooluse-* guard");
      assert.ok(!h.command.includes(" $"), "command must not splice unquoted shell vars (injection)");
    }
  }
});

test("hooks.json: has a ralph matcher and a gate matcher", () => {
  const cfg = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
  const commands = cfg.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(commands.some((c) => c.includes("pretooluse-ralph-guard.mjs")), "has ralph-guard");
  assert.ok(commands.some((c) => c.includes("pretooluse-gate-guard.mjs")), "has gate-guard");
  const ifs = cfg.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.if));
  assert.ok(ifs.some((s) => s.includes("ralph.mjs")), "a handler `if` filters on ralph.mjs");
  assert.ok(ifs.some((s) => s.includes("gate.mjs")), "a handler `if` filters on gate.mjs");
});

// ---- ralph-guard: positive cases (must exit 0) -----------------------------------------------

test("ralph-guard: safe verifier inside workspace → exits 0", async () => {
  const ws = setupWorkspace();
  writeVerifier(ws, "verifiers/inference-time/ok.mjs");
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs verifiers/inference-time/ok.mjs --max-iter 3",
    cwd: ws,
  }));
  assert.equal(r.code, 0, `expected allow, got exit ${r.code} stderr=${r.stderr}`);
});

test("ralph-guard: absolute verifier path inside workspace → exits 0", async () => {
  const ws = setupWorkspace();
  const v = writeVerifier(ws, "verifiers/inference-time/abs.mjs");
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: `node scripts/ralph.mjs ${v}`,
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

test("ralph-guard: verifier not yet created but path is contained → exits 0 (ralph.mjs will diagnose)", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs verifiers/inference-time/missing.mjs",
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

test("ralph-guard: flags-before-positional are skipped correctly", async () => {
  const ws = setupWorkspace();
  writeVerifier(ws, "verifiers/inference-time/ok.mjs");
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs --phase B --max-iter 5 verifiers/inference-time/ok.mjs",
    cwd: ws,
  }));
  assert.equal(r.code, 0, `flag-consuming parse must not mis-identify the verifier; got ${r.stderr}`);
});

test("ralph-guard: --help invocation → exits 0 (nothing to validate)", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs --help",
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

// ---- ralph-guard: negative cases (must exit 2) -----------------------------------------------

test("ralph-guard: '../evil' verifier → exits 2 with remediation (path-traversal regression)", async () => {
  const ws = setupWorkspace();
  // Plant an executable evil.mjs one level ABOVE the workspace — this is the classic
  // Phase A BLOCKER scenario: verifier="../evil.mjs" would compose to a path outside ws.
  const parent = join(ws, "..");
  const evilName = `ff-evil-${Date.now()}.mjs`;
  const evilPath = join(parent, evilName);
  writeFileSync(evilPath, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(evilPath, 0o755);

  const r = await runGuard(RALPH_GUARD, hookInput({
    command: `node scripts/ralph.mjs ../${evilName}`,
    cwd: ws,
  }));
  assert.equal(r.code, 2, `expected block, got exit ${r.code} stderr=${r.stderr}`);
  assert.match(r.stderr, /BLOCKED/);
  assert.match(r.stderr, /REMEDIATION/);
  assert.match(r.stderr, /outside workspace/i);
});

test("ralph-guard: absolute path outside workspace → exits 2", async () => {
  const ws = setupWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), "ff-outside-"));
  const evil = join(outsideDir, "evil.mjs");
  writeFileSync(evil, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(evil, 0o755);

  const r = await runGuard(RALPH_GUARD, hookInput({
    command: `node scripts/ralph.mjs ${evil}`,
    cwd: ws,
  }));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /outside workspace/i);
});

test("ralph-guard: symlink verifier pointing outside workspace → exits 2", async () => {
  const ws = setupWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), "ff-outside2-"));
  const realTarget = join(outsideDir, "target.mjs");
  writeFileSync(realTarget, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(realTarget, 0o755);
  const linkPath = join(ws, "verifiers", "inference-time", "sneaky.mjs");
  symlinkSync(realTarget, linkPath);

  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs verifiers/inference-time/sneaky.mjs",
    cwd: ws,
  }));
  assert.equal(r.code, 2, `expected block, got ${r.code}: ${r.stderr}`);
  assert.match(r.stderr, /symlink/i);
});

// ---- ralph-guard: early-exit / false-positive defense ----------------------------------------

test("ralph-guard: unrelated Bash command with 'ralph' substring → exits 0 (no false positive)", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "ls ralph-notes.txt",
    cwd: ws,
  }));
  assert.equal(r.code, 0, `must not fire on substring-only; got ${r.stderr}`);
});

test("ralph-guard: similarly-named script 'myralph.sh' → exits 0 (token boundary, not substring)", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "./scripts/myralph.sh verifiers/inference-time/ok.mjs",
    cwd: ws,
  }));
  assert.equal(r.code, 0, `must not match 'myralph.sh' as if it were ralph.mjs; got ${r.stderr}`);
});

test("ralph-guard: 'git log | grep ralph' → exits 0", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "git log --oneline | grep ralph",
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

test("ralph-guard: non-Bash tool call → exits 0", async () => {
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "irrelevant",
    cwd: "/tmp",
    toolName: "Read",
  }));
  assert.equal(r.code, 0);
});

test("ralph-guard: malformed JSON stdin → exits 0 (fail open, Claude Code's problem)", async () => {
  const r = await runGuard(RALPH_GUARD, "{not json");
  assert.equal(r.code, 0);
});

test("ralph-guard: empty stdin → exits 0", async () => {
  const r = await runGuard(RALPH_GUARD, "");
  assert.equal(r.code, 0);
});

test("ralph-guard: missing tool_input.command → exits 0", async () => {
  const r = await runGuard(RALPH_GUARD, {
    tool_name: "Bash",
    tool_input: {},
    hook_event_name: "PreToolUse",
  });
  assert.equal(r.code, 0);
});

test("ralph-guard: quoted verifier path with traversal is still caught", async () => {
  const ws = setupWorkspace();
  writeFileSync(join(ws, "evil.mjs"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(ws, "evil.mjs"), 0o755);

  // Verifier is single-quoted: our tokenizer strips quotes, the path value is `../evil.mjs`.
  const outsideWs = mkdtempSync(join(tmpdir(), "ff-inner-"));
  writeFileSync(join(outsideWs, "evil.mjs"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(outsideWs, "evil.mjs"), 0o755);

  const r = await runGuard(RALPH_GUARD, hookInput({
    command: `node scripts/ralph.mjs '${outsideWs}/evil.mjs'`,
    cwd: ws,
  }));
  assert.equal(r.code, 2, `quoted absolute-outside path must still block; got ${r.code} ${r.stderr}`);
});

// ---- gate-guard: positive cases ---------------------------------------------------------------

test("gate-guard: safe gate name → exits 0", async () => {
  const ws = setupWorkspace();
  writeGate(ws, "sample-gate");
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs sample-gate --phase A",
    cwd: ws,
  }));
  assert.equal(r.code, 0, `expected allow, got ${r.code}: ${r.stderr}`);
});

test("gate-guard: missing gate is gate.mjs's problem → exits 0 (contained path)", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs does-not-exist",
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

// ---- gate-guard: negative cases ---------------------------------------------------------------

test("gate-guard: '../evil' gate name → exits 2 with remediation (regression: Phase A BLOCKER)", async () => {
  const ws = setupWorkspace();
  writeFileSync(join(ws, "evil.sh"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(ws, "evil.sh"), 0o755);

  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs ../evil",
    cwd: ws,
  }));
  assert.equal(r.code, 2, `expected block, got ${r.code}: ${r.stderr}`);
  assert.match(r.stderr, /BLOCKED/);
  assert.match(r.stderr, /REMEDIATION/);
  assert.match(r.stderr, /outside gates/i);
});

test("gate-guard: sibling-prefix 'gates-evil/ok' → exits 2", async () => {
  const ws = setupWorkspace();
  mkdirSync(join(ws, "gates-evil"), { recursive: true });
  writeFileSync(join(ws, "gates-evil", "ok.sh"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(ws, "gates-evil", "ok.sh"), 0o755);

  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs ../gates-evil/ok",
    cwd: ws,
  }));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /outside gates/i);
});

test("gate-guard: symlinked gate pointing outside gates/ → exits 2", async () => {
  const ws = setupWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), "ff-gate-outside-"));
  const target = join(outsideDir, "target.sh");
  writeFileSync(target, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(target, 0o755);
  symlinkSync(target, join(ws, "gates", "link.sh"));

  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs link",
    cwd: ws,
  }));
  assert.equal(r.code, 2, `expected block, got ${r.code}: ${r.stderr}`);
  assert.match(r.stderr, /symlink/i);
});

// ---- gate-guard: early-exit / false-positive defense -----------------------------------------

test("gate-guard: unrelated 'gate' substring → exits 0", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "echo hello gate.mjsfoo", // gate.mjsfoo is NOT gate.mjs token
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

test("gate-guard: 'othergate.mjs' similar-name → exits 0", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "./scripts/othergate.mjs some-arg",
    cwd: ws,
  }));
  assert.equal(r.code, 0, `must not fire on othergate.mjs; got ${r.stderr}`);
});

test("gate-guard: non-Bash tool → exits 0", async () => {
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "irrelevant",
    cwd: "/tmp",
    toolName: "Write",
  }));
  assert.equal(r.code, 0);
});

test("gate-guard: malformed JSON → exits 0", async () => {
  const r = await runGuard(GATE_GUARD, "<<< not json >>>");
  assert.equal(r.code, 0);
});

test("gate-guard: --help → exits 0", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs --help",
    cwd: ws,
  }));
  assert.equal(r.code, 0);
});

// ---- Shell-expansion bypass defense (adversarial review HIGH) ---------------------------------

test("ralph-guard: verifier arg with $(cmd) expansion → blocks (HIGH regression)", async () => {
  const ws = setupWorkspace();
  // Adversarial scenario: `$(printf ../evil.mjs)` expands at bash exec time to `../evil.mjs`.
  // Our lexical tokenizer would otherwise see `$(printf` as the verifier and mis-validate.
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs $(printf ../evil.mjs)",
    cwd: ws,
  }));
  assert.equal(r.code, 2, `shell-expansion bypass must block; got ${r.code}: ${r.stderr}`);
  assert.match(r.stderr, /shell expansion/i);
});

test("ralph-guard: verifier arg with $VAR expansion → blocks", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs $VERIFIER",
    cwd: ws,
  }));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /shell expansion/i);
});

test("ralph-guard: verifier arg with backtick expansion → blocks", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs `echo ../evil.mjs`",
    cwd: ws,
  }));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /shell expansion/i);
});

test("ralph-guard: verifier arg with process substitution <() → blocks", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: "node scripts/ralph.mjs <(echo ../evil)",
    cwd: ws,
  }));
  assert.equal(r.code, 2);
});

test("gate-guard: gate name with $(cmd) expansion → blocks (same HIGH class)", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs $(printf ../evil)",
    cwd: ws,
  }));
  assert.equal(r.code, 2, `gate shell-expansion bypass must block; got ${r.code}: ${r.stderr}`);
  assert.match(r.stderr, /shell expansion/i);
});

test("gate-guard: gate name with $VAR → blocks", async () => {
  const ws = setupWorkspace();
  const r = await runGuard(GATE_GUARD, hookInput({
    command: "node scripts/gate.mjs $GATENAME",
    cwd: ws,
  }));
  assert.equal(r.code, 2);
});

// ---- --workspace divergence (adversarial review LOW) -----------------------------------------

test("gate-guard: --workspace redirects validation to the correct gates/ dir", async () => {
  // Guard must honor the --workspace flag: verifying against cwd's gates/ while the real
  // gate.mjs runs against --workspace/gates/ leaves a blind spot.
  const wsCwd = setupWorkspace();
  const wsReal = setupWorkspace();
  // Put an evil file next to wsReal so ../evil would land outside wsReal/gates/.
  writeFileSync(join(wsReal, "evil.sh"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(wsReal, "evil.sh"), 0o755);

  const r = await runGuard(GATE_GUARD, hookInput({
    command: `node scripts/gate.mjs ../evil --workspace ${wsReal}`,
    cwd: wsCwd,
  }));
  assert.equal(r.code, 2, `guard must honor --workspace for validation; got ${r.code}: ${r.stderr}`);
  assert.match(r.stderr, /outside gates/i);
});

test("ralph-guard: --workspace is respected for validation anchor", async () => {
  // Symmetric with gate-guard test — use --workspace as the containment anchor.
  const wsCwd = setupWorkspace();
  const wsReal = setupWorkspace();
  const r = await runGuard(RALPH_GUARD, hookInput({
    command: `node scripts/ralph.mjs ../evil.mjs --workspace ${wsReal}`,
    cwd: wsCwd,
  }));
  assert.equal(r.code, 2);
});

// ---- Slow-drip stdin (adversarial review LOW) ------------------------------------------------

test("ralph-guard: slow-drip partial stdin hits internal 3s deadline and fails open", async () => {
  // Spawn the guard, write a partial JSON prefix, then hold stdin open without writing end.
  // The guard should NOT hang forever waiting for Claude's outer timeout.
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [RALPH_GUARD], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    const hardDeadline = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      rejectPromise(new Error("guard did not exit within 4.5s — internal deadline failed"));
    }, 4500);
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.stdin.on("error", () => {}); // EPIPE when guard closes stdin on deadline
    child.on("close", (code) => {
      clearTimeout(hardDeadline);
      // Fail-open policy: unreadable stdin → exit 0 (allow). Confirms deadline fired.
      assert.equal(code, 0, `expected fail-open on deadline; got ${code} stderr=${stderr}`);
      resolvePromise();
    });
    child.stdin.write('{"tool_name":"Bash","tool_input":{"command":"node scripts/ralph.mjs');
    // deliberately do NOT end stdin
  });
});

// ---- DoS / huge stdin --------------------------------------------------------------------------

test("ralph-guard: multi-megabyte stdin doesn't crash (DoS defense)", async () => {
  const huge = "x".repeat(2 * 1024 * 1024); // 2 MiB — exceeds 1 MiB cap
  const r = await runGuard(RALPH_GUARD, huge, { timeoutMs: 10000 });
  // Over-cap is fail-open per design.
  assert.equal(r.code, 0);
});

test("gate-guard: multi-megabyte stdin doesn't crash", async () => {
  const huge = "y".repeat(2 * 1024 * 1024);
  const r = await runGuard(GATE_GUARD, huge, { timeoutMs: 10000 });
  assert.equal(r.code, 0);
});
