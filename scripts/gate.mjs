#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { resolvePaths } from "./lib/paths.mjs";
import { appendEvent } from "./lib/state-log.mjs";
import { LineRingBuffer } from "./lib/line-ring-buffer.mjs";

const OWNER = "gate-runner";

// Mint a gate-scoped run_id so every event emitted by a single invocation
// (gate_start, gate_pass|gate_block, gate_error on the hot path) shares one
// correlation handle. Shape mirrors ralph.mjs's mintRunId for operator
// familiarity — the only stable differentiator is the `g_` prefix vs `r_`.
// Phase A blind-review carry-forward (gate-events-have-no-invocation-correlation):
// additive field on all gate event types, never load-bearing for existing
// callers that ignored extra fields.
function mintGateRunId() {
  const d = new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `g_${yyyy}${mm}${dd}_${hh}${mi}${ss}_${randomBytes(3).toString("hex")}`;
}
const REMEDIATION_RE = /^\s*#\s*REMEDIATION:\s*(.+?)\s*$/m;
const STDERR_TAIL_LINES = 200;
const STDERR_TAIL_MAX_LINE_BYTES = 512;
const STDERR_PREVIEW_BYTES = 1024;

function parseArgs(argv) {
  const args = { gateName: null, workspaceRoot: process.cwd(), phase: null, runId: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace") args.workspaceRoot = argv[++i];
    else if (a === "--phase") args.phase = argv[++i];
    else if (a === "--run-id") args.runId = argv[++i];
    else if (a === "--help" || a === "-h") args.help = true;
    else positional.push(a);
  }
  args.gateName = positional[0] ?? null;
  return args;
}

function usage() {
  return `Usage: gate.mjs <gate-name> [--phase NAME] [--workspace DIR] [--run-id ID]

Reads <workspaceRoot>/gates/<gate-name>.sh and executes it.
Exit 0 → logs gate_pass. Non-zero → logs gate_block with stderr + remediation.
Every invocation mints a g_… run_id (unless --run-id is passed) and stamps it
on gate_start + gate_pass|gate_block|gate_error events for correlation.`;
}

function extractRemediation(scriptText) {
  const m = scriptText.match(REMEDIATION_RE);
  return m ? m[1] : null;
}

// Resolve <gatesDir>/<name>.sh and enforce that the real path stays inside gatesDir.
// Guards against `../escape`, absolute paths, and symlink escapes.
function resolveGateScript(gatesDir, gateName) {
  const baseReal = realpathSync(gatesDir);
  const candidate = resolve(baseReal, `${gateName}.sh`);
  // Check the lexical path first — a `..` that leaves the dir is a bug even if the file doesn't exist yet.
  const baseWithSep = baseReal.endsWith(sep) ? baseReal : baseReal + sep;
  if (!(candidate === baseReal || candidate.startsWith(baseWithSep))) {
    const err = new Error(
      `gate name '${gateName}' resolves outside ${baseReal} (got ${candidate})`,
    );
    err.code = "EGATE_ESCAPE";
    throw err;
  }
  // If the file exists, resolve symlinks and re-check — symlink can still escape.
  if (existsSync(candidate)) {
    const realCandidate = realpathSync(candidate);
    if (!(realCandidate === baseReal || realCandidate.startsWith(baseWithSep))) {
      const err = new Error(
        `gate '${gateName}' is a symlink escaping ${baseReal} (target ${realCandidate})`,
      );
      err.code = "EGATE_ESCAPE";
      throw err;
    }
    return { scriptPath: realCandidate, exists: true };
  }
  return { scriptPath: candidate, exists: false };
}

// Run a command with its stderr streamed into a bounded ring buffer.
// Detached process group so we can kill every descendant together.
function runGateChild(scriptPath, workspaceRoot, gateName) {
  return new Promise((resolvePromise) => {
    const rb = new LineRingBuffer({
      maxLines: STDERR_TAIL_LINES,
      maxLineBytes: STDERR_TAIL_MAX_LINE_BYTES,
    });
    let totalStderrBytes = 0;
    const child = spawn("bash", [scriptPath], {
      cwd: workspaceRoot,
      stdio: ["ignore", "inherit", "pipe"],
      env: { ...process.env, FLOWFORGE_GATE: gateName },
      detached: true,
    });
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    child.stderr.on("data", (chunk) => {
      rb.push(chunk);
      totalStderrBytes += chunk.length;
    });
    child.stderr.on("end", () => rb.flush());
    child.on("error", (err) => {
      rb.flush();
      settle({
        spawnError: err,
        exitCode: 1,
        signal: null,
        stderrTail: rb.getText(),
        stderrBytesTotal: totalStderrBytes,
      });
    });
    child.on("close", (code, sig) => {
      rb.flush();
      const exitCode = sig ? (sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : 128) : (code ?? 1);
      settle({
        spawnError: null,
        exitCode,
        signal: sig ?? null,
        stderrTail: rb.getText(),
        stderrBytesTotal: totalStderrBytes,
      });
    });
  });
}

export async function runGate({ gateName, workspaceRoot, phase, runId = null }) {
  if (!gateName) {
    process.stderr.write(usage() + "\n");
    return 2;
  }

  const paths = resolvePaths(workspaceRoot);
  // state-log requires non-empty phase; fall back to a sentinel.
  const ph = phase ?? "_global";
  const effectiveRunId = runId || mintGateRunId();

  if (!existsSync(paths.gatesDir)) {
    process.stderr.write(`ERROR: gates directory does not exist at ${paths.gatesDir}\n`);
    appendEvent(paths.stateFile, {
      phase: ph,
      event_type: "gate_error",
      owner: OWNER,
      extra: { gate_name: gateName, run_id: effectiveRunId, reason: "gates_dir_missing", gates_dir: paths.gatesDir },
    });
    return 3;
  }

  let scriptPath, exists;
  try {
    ({ scriptPath, exists } = resolveGateScript(paths.gatesDir, gateName));
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n`);
    appendEvent(paths.stateFile, {
      phase: ph,
      event_type: "gate_error",
      owner: OWNER,
      extra: {
        gate_name: gateName,
        run_id: effectiveRunId,
        reason: err.code === "EGATE_ESCAPE" ? "path_traversal" : "resolve_failed",
        error: err.message,
      },
    });
    return 3;
  }

  if (!exists) {
    const msg = `gate '${gateName}' not found at ${scriptPath}`;
    process.stderr.write(`ERROR: ${msg}\n`);
    appendEvent(paths.stateFile, {
      phase: ph,
      event_type: "gate_error",
      owner: OWNER,
      extra: { gate_name: gateName, run_id: effectiveRunId, reason: "script_missing", script_path: scriptPath },
    });
    return 3;
  }

  const st = statSync(scriptPath);
  if (!st.isFile()) {
    const msg = `gate '${gateName}' at ${scriptPath} is not a regular file`;
    process.stderr.write(`ERROR: ${msg}\n`);
    appendEvent(paths.stateFile, {
      phase: ph,
      event_type: "gate_error",
      owner: OWNER,
      extra: { gate_name: gateName, run_id: effectiveRunId, reason: "not_a_file", script_path: scriptPath },
    });
    return 3;
  }

  const scriptText = readFileSync(scriptPath, "utf8");
  const remediation = extractRemediation(scriptText);

  // Emit gate_start AFTER preflight passes. An invocation that dies in
  // resolve/stat/permission checks already emits gate_error with the same
  // run_id — adding a start event there would just mean every gate_error
  // has a twin gate_start, which is noise. The invariant downstream
  // consumers (diagnose, resume) rely on is: "every gate run that actually
  // spawns a child emits exactly one gate_start followed by exactly one
  // gate_pass | gate_block".
  appendEvent(paths.stateFile, {
    phase: ph,
    event_type: "gate_start",
    owner: OWNER,
    extra: { gate_name: gateName, run_id: effectiveRunId, script_path: scriptPath },
  });

  const result = await runGateChild(scriptPath, workspaceRoot, gateName);

  if (result.spawnError) {
    process.stderr.write(`ERROR: failed to execute gate: ${result.spawnError.message}\n`);
    appendEvent(paths.stateFile, {
      phase: ph,
      event_type: "gate_error",
      owner: OWNER,
      extra: {
        gate_name: gateName,
        run_id: effectiveRunId,
        reason: "spawn_failed",
        error: result.spawnError.message,
        script_path: scriptPath,
      },
    });
    return 3;
  }

  const { exitCode, stderrTail, stderrBytesTotal } = result;

  if (exitCode === 0) {
    appendEvent(paths.stateFile, {
      phase: ph,
      event_type: "gate_pass",
      owner: OWNER,
      extra: { gate_name: gateName, run_id: effectiveRunId },
    });
    process.stdout.write(`gate '${gateName}' PASS\n`);
    return 0;
  }

  process.stderr.write(stderrTail);
  process.stderr.write(`\ngate '${gateName}' BLOCKED (exit ${exitCode})\n`);
  if (remediation) {
    process.stderr.write(`REMEDIATION: ${remediation}\n`);
  } else {
    process.stderr.write(
      `(no remediation hint; add a '# REMEDIATION: <text>' line to ${scriptPath})\n`,
    );
  }

  const stderrPreview =
    stderrTail.length <= STDERR_PREVIEW_BYTES
      ? stderrTail
      : stderrTail.slice(stderrTail.length - STDERR_PREVIEW_BYTES);

  appendEvent(paths.stateFile, {
    phase: ph,
    event_type: "gate_block",
    owner: OWNER,
    extra: {
      gate_name: gateName,
      run_id: effectiveRunId,
      exit_code: exitCode,
      signal: result.signal ?? null,
      stderr_preview: stderrPreview,
      stderr_bytes_total: stderrBytesTotal,
      stderr_tail_bytes: Buffer.byteLength(stderrTail, "utf8"),
      remediation,
    },
  });
  return exitCode === 0 ? 1 : exitCode;
}

// CLI entry when invoked directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage() + "\n");
    process.exit(0);
  }
  const code = await runGate({
    gateName: args.gateName,
    workspaceRoot: resolve(args.workspaceRoot),
    phase: args.phase,
    runId: args.runId,
  });
  process.exit(code);
}
