#!/usr/bin/env node
// PreToolUse guard for gate.mjs invocations.
//
// Defense-in-depth: gate.mjs already rejects gate names that escape gates/ (Phase A's
// resolveGateScript), but this hook rejects the Bash call BEFORE it runs. The primary
// guarantee still lives in gate.mjs — this hook is a second pair of eyes in case the
// script-level check is regressed or bypassed by a symlinked scripts/gate.mjs.
//
// Exit contract:
//   exit 0 → allow
//   exit 2 → block; stderr is surfaced as the block message

import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

const STDIN_MAX_BYTES = 1024 * 1024;

function allow() { process.exit(0); }

function block(reason, remediation) {
  process.stderr.write(`flowforge gate-guard: BLOCKED — ${reason}\n`);
  if (remediation) process.stderr.write(`REMEDIATION: ${remediation}\n`);
  process.exit(2);
}

// Internal deadline (see ralph-guard for rationale).
const STDIN_DEADLINE_MS = 3000;

async function readStdin() {
  return new Promise((resolvePromise, rejectPromise) => {
    let total = 0;
    let done = false;
    const chunks = [];
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      fn(arg);
    };
    const deadline = setTimeout(() => {
      try { process.stdin.destroy(); } catch {}
      finish(rejectPromise, new Error("stdin_deadline"));
    }, STDIN_DEADLINE_MS);
    process.stdin.on("data", (c) => {
      total += c.length;
      if (total > STDIN_MAX_BYTES) {
        finish(rejectPromise, new Error("stdin_too_large"));
        return;
      }
      chunks.push(c);
    });
    process.stdin.on("end", () => finish(resolvePromise, Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", (err) => finish(rejectPromise, err));
  });
}

function bashSplit(cmd) {
  const out = [];
  let cur = "";
  let i = 0;
  let quote = null;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < cmd.length) {
        cur += cmd[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        i++;
        continue;
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[i + 1];
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length) out.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.length) out.push(cur);
  return out;
}

// Recognized forms:
//   node scripts/gate.mjs <gate-name> [--flags...]
//   ./scripts/gate.mjs <gate-name> [--flags...]
//   gate.mjs <gate-name> [--flags...]
function extractGateName(tokens) {
  const idx = tokens.findIndex(
    (t) => t === "gate.mjs" || t.endsWith("/gate.mjs") || t.endsWith("\\gate.mjs"),
  );
  if (idx === -1) return { kind: "not_gate" };
  const VALUE_FLAGS = new Set(["--phase", "--workspace"]);
  let j = idx + 1;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t === "--help" || t === "-h") return { kind: "help_only" };
    if (VALUE_FLAGS.has(t)) {
      j += 2;
      continue;
    }
    if (t === "--") {
      j += 1;
      continue;
    }
    if (t.startsWith("-")) {
      j += 1;
      continue;
    }
    return { kind: "found", gateName: t };
  }
  return { kind: "no_gate_name" };
}

// Same rationale as ralph-guard: a verifier/gate argument containing shell-expansion
// metacharacters cannot be statically validated because bash will rewrite it at exec time.
// Conservative: block rather than allow in that case.
function containsShellExpansion(s) {
  if (typeof s !== "string") return false;
  if (s.includes("$")) return true;
  if (s.includes("`")) return true;
  if (s.includes("<(") || s.includes(">(")) return true;
  return false;
}

// Prefer --workspace <path> from the command when present; else fall back to the hook's cwd.
// gate.mjs's own parseArgs accepts `--workspace DIR` (gate.mjs:20), so the real gates/ dir
// may not be <cwd>/gates/ at exec time. Align guard with gate.mjs to avoid a blind spot.
function resolveWorkspaceRoot(input, tokens) {
  const wsIdx = tokens.indexOf("--workspace");
  if (wsIdx !== -1 && tokens[wsIdx + 1] && !containsShellExpansion(tokens[wsIdx + 1])) {
    return tokens[wsIdx + 1];
  }
  if (input.cwd && typeof input.cwd === "string") return input.cwd;
  return process.cwd();
}

// Check that <workspaceRoot>/gates/<gateName>.sh stays inside gates/ after lexical + symlink resolution.
// Mirrors gate.mjs's resolveGateScript. A gate-name containing '..' or one that symlink-escapes → block.
function validateGateName(gateName, workspaceRoot) {
  if (!gateName || typeof gateName !== "string") {
    return { ok: false, reason: "empty_gate_name" };
  }
  const gatesDir = resolve(workspaceRoot, "gates");
  if (!existsSync(gatesDir)) {
    // No gates/ dir → gate.mjs will error cleanly. Not our job to block.
    return { ok: true, note: "gates_dir_missing" };
  }
  let baseReal;
  try {
    baseReal = realpathSync(gatesDir);
  } catch {
    return { ok: true, note: "gates_realpath_failed" };
  }
  const baseWithSep = baseReal.endsWith(sep) ? baseReal : baseReal + sep;
  const candidate = resolve(baseReal, `${gateName}.sh`);

  // Lexical containment first (catches ../evil even if <ws>/evil.sh doesn't exist).
  if (!(candidate === baseReal || candidate.startsWith(baseWithSep))) {
    return { ok: false, reason: "escapes_gates_dir", candidate };
  }

  if (!existsSync(candidate)) {
    // Missing gate is gate.mjs's job to surface with a helpful error.
    return { ok: true, note: "missing_but_contained" };
  }

  let real;
  try {
    real = realpathSync(candidate);
  } catch (err) {
    return { ok: false, reason: "realpath_failed", error: err.message };
  }
  if (!(real === baseReal || real.startsWith(baseWithSep))) {
    return { ok: false, reason: "symlink_escape", resolved: real };
  }

  let st;
  try {
    st = statSync(real);
  } catch (err) {
    return { ok: false, reason: "stat_failed", error: err.message };
  }
  if (!st.isFile()) return { ok: false, reason: "not_a_file", resolved: real };

  return { ok: true };
}

async function main() {
  let raw;
  try {
    raw = await readStdin();
  } catch {
    return allow();
  }
  if (!raw || !raw.trim()) return allow();

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return allow();
  }
  if (!input || typeof input !== "object") return allow();
  if (input.tool_name !== "Bash") return allow();
  const toolInput = input.tool_input;
  if (!toolInput || typeof toolInput !== "object") return allow();
  const command = toolInput.command;
  if (typeof command !== "string") return allow();

  const tokens = bashSplit(command);
  const hasGateMjs = tokens.some(
    (t) => t === "gate.mjs" || t.endsWith("/gate.mjs") || t.endsWith("\\gate.mjs"),
  );
  if (!hasGateMjs) return allow();

  const found = extractGateName(tokens);
  if (found.kind === "not_gate" || found.kind === "help_only") return allow();
  if (found.kind === "no_gate_name") return allow();

  if (containsShellExpansion(found.gateName)) {
    return block(
      `gate name '${found.gateName}' contains shell expansion ($, \`, <(, >() — cannot statically validate what bash will expand it to`,
      `pass the gate name as a literal (e.g. 'sample-gate'), not $VAR or $(command).`,
    );
  }

  const workspaceRoot = resolveWorkspaceRoot(input, tokens);
  const result = validateGateName(found.gateName, workspaceRoot);

  if (result.ok) return allow();

  switch (result.reason) {
    case "escapes_gates_dir":
      return block(
        `gate name '${found.gateName}' resolves outside gates/ (${result.candidate})`,
        `gate names must not contain '..' or absolute paths. Place gates in the gates/ directory and reference them by their bare name (e.g. 'my-gate', not '../evil').`,
      );
    case "symlink_escape":
      return block(
        `gate '${found.gateName}' is a symlink pointing outside gates/ (resolves to ${result.resolved})`,
        `replace the symlink with a real script inside gates/, or point it at an in-gates target.`,
      );
    case "not_a_file":
      return block(
        `gate '${found.gateName}' is not a regular file (resolved ${result.resolved})`,
        `gates must be regular shell scripts.`,
      );
    case "empty_gate_name":
      return block(`empty gate name argument to gate.mjs`, `pass a gate name.`);
    default:
      return block(`gate rejected: ${result.reason}`, `see flowforge docs for gate naming rules.`);
  }
}

main().catch((err) => {
  process.stderr.write(`flowforge gate-guard: internal error: ${err?.message ?? err}\n`);
  process.exit(0);
});
