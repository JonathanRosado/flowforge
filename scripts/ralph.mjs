#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { resolvePaths } from "./lib/paths.mjs";
import { appendEvent } from "./lib/state-log.mjs";
import { LineRingBuffer } from "./lib/line-ring-buffer.mjs";

const OWNER = "ralph-runner";

// Defensive wrapper: if state-log rejects an entry (e.g., >4KB ceiling), write a
// minimal error entry instead of crashing the loop. The original fields still live
// in the stderr artifact if they were payload.
function safeAppend(stateFile, event, stderrWrite) {
  try {
    appendEvent(stateFile, event);
  } catch (err) {
    try {
      appendEvent(stateFile, {
        phase: event.phase ?? "_global",
        event_type: "ralph_log_write_error",
        owner: OWNER,
        extra: {
          original_event_type: event.event_type ?? "unknown",
          error: String(err?.message ?? err).slice(0, 500),
        },
      });
    } catch {
      // Nothing further we can do; surface on stderr so the user sees it.
      stderrWrite?.(`WARN: failed to append state-log entry: ${err?.message ?? err}\n`);
    }
  }
}
const DEFAULT_MAX_ITER = 50;
const STDERR_TAIL_LINES = 80;
const STDERR_TAIL_MAX_LINE_BYTES = 512; // keeps per-line memory bounded; long lines truncated
const PROMPT_STDERR_BYTE_CAP = 8192; // hard cap on what we echo in the prompt

// Exit-code classification (Codex-review: exit codes are a weak protocol — normalize them).
// 127: command not found; 126: not executable. Both are setup bugs — never retry.
const SETUP_EXIT_CODES = new Set([126, 127]);

// Distinct Ralph-level exit codes so callers can distinguish Ralph's verdict from the verifier's.
const RALPH_EXIT_OK = 0;
const RALPH_EXIT_EXHAUSTED = 4;
const RALPH_EXIT_LOCKED = 5;
const RALPH_EXIT_PREFLIGHT = 2;
const RALPH_EXIT_SETUP_FAIL = 6; // Ralph's own code; the verifier's raw exit lives in the event log

function parseArgs(argv) {
  const out = {
    verifier: null,
    maxIter: DEFAULT_MAX_ITER,
    phase: null,
    workspaceRoot: process.cwd(),
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--max-iter") {
      const v = parseInt(argv[++i], 10);
      if (!Number.isInteger(v) || v <= 0) {
        throw new Error(`--max-iter expects positive integer, got ${argv[i]}`);
      }
      out.maxIter = v;
    } else if (a === "--phase") {
      out.phase = argv[++i];
    } else if (a === "--workspace") {
      out.workspaceRoot = argv[++i];
    } else if (a === "--help" || a === "-h") {
      out.help = true;
    } else {
      positional.push(a);
    }
  }
  out.verifier = positional[0] ?? null;
  return out;
}

function usage() {
  return `Usage: ralph.mjs <verifier-script> [--max-iter N] [--phase NAME] [--workspace DIR]

Loops a verifier script until it exits 0 or max iterations is reached.
Each iteration emits a ralph_iteration event to STATE.jsonl.
Prompt (template) is echoed to stdout each iteration — Phase A: no LLM invocation yet.`;
}

// Enforce the same containment guarantee as Phase A's gate.mjs resolveGateScript:
// the verifier must live inside workspaceRoot after both lexical and realpath normalization.
// This is the PRIMARY defense against verifier path traversal. The PreToolUse hook
// (scripts/hooks/pretooluse-ralph-guard.mjs) is defense-in-depth on top of this.
// Phase B blind-review hotfix: without this, `ralph.mjs /etc/passwd.sh --workspace /ws` would
// run an out-of-workspace script. Hook-only enforcement is bypassable by direct CLI invocation.
function preflightVerifier(verifierPath, workspaceRoot) {
  let wsReal;
  try {
    wsReal = realpathSync(workspaceRoot);
  } catch (err) {
    const e = new Error(`workspace root does not exist or is unreadable: ${workspaceRoot}`);
    e.code = "ERALPH_WORKSPACE";
    throw e;
  }
  const wsWithSep = wsReal.endsWith(sep) ? wsReal : wsReal + sep;

  // Lexical containment — rejects `..` escapes even if the target file does not exist yet.
  if (!(verifierPath === wsReal || verifierPath.startsWith(wsWithSep))) {
    const e = new Error(
      `verifier '${verifierPath}' resolves outside workspace '${wsReal}'`,
    );
    e.code = "ERALPH_WORKSPACE_ESCAPE";
    throw e;
  }

  if (!existsSync(verifierPath)) {
    throw new Error(`verifier not found: ${verifierPath}`);
  }

  // Realpath containment — catches symlinks inside workspace that point outside.
  let real;
  try {
    real = realpathSync(verifierPath);
  } catch (err) {
    throw new Error(`verifier realpath failed: ${err.message}`);
  }
  if (!(real === wsReal || real.startsWith(wsWithSep))) {
    const e = new Error(
      `verifier '${verifierPath}' is a symlink escaping workspace (resolves to '${real}')`,
    );
    e.code = "ERALPH_WORKSPACE_ESCAPE";
    throw e;
  }

  const st = statSync(real);
  if (!st.isFile()) {
    throw new Error(`verifier is not a regular file: ${verifierPath}`);
  }
  try {
    accessSync(real, constants.X_OK);
  } catch {
    throw new Error(
      `verifier is not executable: ${verifierPath} (chmod +x it, or run with an interpreter)`,
    );
  }
  return real;
}

// Cooperative single-writer lock. openSync('wx') is atomic-create; if the file exists
// the call throws EEXIST, which is our contention signal. We write {pid, run_id, phase, started_at}
// into the lockfile so a stale lock is debuggable. No /proc check: a stale lock means the user needs
// to rm it explicitly, which is safer than auto-stealing.
function acquireLock(lockPath, meta) {
  let fd;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    let content = "(unreadable)";
    try {
      content = readFileSync(lockPath, "utf8").trim();
    } catch {}
    const e = new Error(`Ralph lock held: ${lockPath}\nHolder: ${content}`);
    e.code = "ELOCKED";
    throw e;
  }
  try {
    writeSync(fd, JSON.stringify(meta) + "\n");
  } finally {
    closeSync(fd);
  }
  return () => {
    // Release-only-if-ours: read-then-unlink. If another process rewrote the lock, leave it alone.
    try {
      const content = readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(content);
      if (parsed.run_id === meta.run_id) unlinkSync(lockPath);
    } catch {}
  };
}

function classifyVerifierOutcome({ exitCode, signal, spawnErrorCode, abortError }) {
  if (exitCode === 0) return "done";
  if (abortError) return "cancelled"; // AbortController-driven termination
  if (spawnErrorCode === "ENOENT") return "spawn_not_found";
  if (spawnErrorCode === "EACCES") return "spawn_not_executable";
  if (signal === "SIGINT") return "cancelled";
  if (signal === "SIGTERM") return "cancelled";
  if (signal) return "killed_by_signal";
  if (exitCode === 126 || exitCode === 127) return "setup_failure";
  if (exitCode === 124) return "timeout"; // GNU coreutils `timeout` convention
  return "not_done";
}

// Run the verifier once, capturing a bounded tail of its stderr and spooling
// the full stderr to an artifact file for later debugging.
function runVerifierOnce(verifierPath, workspaceRoot, signal, artifactPath) {
  return new Promise((resolvePromise) => {
    const rb = new LineRingBuffer({
      maxLines: STDERR_TAIL_LINES,
      maxLineBytes: STDERR_TAIL_MAX_LINE_BYTES,
    });
    let artifactFd = null;
    if (artifactPath) {
      try {
        mkdirSync(join(artifactPath, ".."), { recursive: true });
        artifactFd = openSync(artifactPath, "w");
      } catch {
        artifactFd = null; // artifact spool is best-effort; don't fail the loop on disk errors
      }
    }
    let totalStderrBytes = 0;
    const child = spawn(verifierPath, [], {
      cwd: workspaceRoot,
      stdio: ["ignore", "inherit", "pipe"],
      env: { ...process.env, FLOWFORGE_RALPH: "1" },
      signal,
      // Put the child in its own process group so we can signal every descendant.
      // Without this, a verifier that backgrounds a process keeps the stderr pipe
      // open via the inherited fd and runVerifierOnce blocks until that descendant exits.
      detached: true,
    });
    const pgid = child.pid; // with detached:true the pid is the pgid of the new group
    const killGroup = (sig) => {
      if (!pgid) return;
      try { process.kill(-pgid, sig); } catch {}
    };
    const onAbort = () => killGroup("SIGTERM");
    if (signal) signal.addEventListener?.("abort", onAbort, { once: true });
    const start = Date.now();
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener?.("abort", onAbort);
      if (artifactFd !== null) {
        try { closeSync(artifactFd); } catch {}
      }
      resolvePromise(value);
    };
    child.stderr.on("data", (chunk) => {
      rb.push(chunk);
      totalStderrBytes += chunk.length;
      if (artifactFd !== null) {
        try { writeSync(artifactFd, chunk); } catch {}
      }
    });
    child.stderr.on("end", () => rb.flush());
    // When the direct child exits, reap the whole group so backgrounded
    // descendants can't hold the stderr fd and stall us past close.
    child.on("exit", () => killGroup("SIGKILL"));
    child.on("error", (err) => {
      rb.flush();
      let exitCode;
      let spawnErrorCode = err?.code ?? null;
      const abortError = err?.name === "AbortError";
      if (err && err.code === "ENOENT") exitCode = 127;
      else if (err && err.code === "EACCES") exitCode = 126;
      else if (abortError) exitCode = 130;
      else exitCode = 1;
      const text = rb.getText() || `spawn error: ${err.message}`;
      settle({
        exitCode,
        signal: null,
        stderrTail: text,
        stderrTailBytes: Buffer.byteLength(text, "utf8"),
        stderrBytesTotal: totalStderrBytes,
        spawnErrorCode,
        spawnError: err.message,
        durationMs: Date.now() - start,
        classification: classifyVerifierOutcome({ exitCode, signal: null, spawnErrorCode, abortError }),
      });
    });
    child.on("close", (code, sig) => {
      rb.flush();
      let exitCode;
      if (sig) {
        if (sig === "SIGINT") exitCode = 130;
        else if (sig === "SIGTERM") exitCode = 143;
        else exitCode = 128;
      } else {
        exitCode = code ?? 1;
      }
      const text = rb.getText();
      settle({
        exitCode,
        signal: sig ?? null,
        stderrTail: text,
        stderrTailBytes: Buffer.byteLength(text, "utf8"),
        stderrBytesTotal: totalStderrBytes,
        spawnErrorCode: null,
        durationMs: Date.now() - start,
        classification: classifyVerifierOutcome({ exitCode, signal: sig ?? null, spawnErrorCode: null }),
      });
    });
  });
}

function mintRunId() {
  const d = new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `r_${yyyy}${mm}${dd}_${hh}${mi}${ss}_${randomBytes(3).toString("hex")}`;
}

function capPromptStderr(text) {
  const b = Buffer.byteLength(text, "utf8");
  if (b <= PROMPT_STDERR_BYTE_CAP) return text;
  // Keep the tail (most recent is most useful for the next iteration's prompt).
  const buf = Buffer.from(text, "utf8");
  const sliced = buf.slice(buf.length - PROMPT_STDERR_BYTE_CAP).toString("utf8");
  return `…[truncated ${b - PROMPT_STDERR_BYTE_CAP} bytes from head]\n${sliced}`;
}

function renderPrompt({ iter, maxIter, phase, verifierPath, stderrTail }) {
  // `phase` here is the original caller-supplied phase (may be null), not the sentinel `ph`
  // — the prompt is for humans/LLM, not the event log, so null reads as "(unspecified)".
  const capped = capPromptStderr(stderrTail);
  return (
    `Ralph iteration ${iter}/${maxIter} for phase ${phase ?? "(unspecified)"}.\n` +
    `Verifier: ${verifierPath}\n` +
    `Verifier stderr (last ${STDERR_TAIL_LINES} lines):\n` +
    `${capped}\n\n` +
    `Make ONE focused change to satisfy the verifier. Do not rewrite; edit.\n`
  );
}

export async function runRalph({
  verifier,
  maxIter = DEFAULT_MAX_ITER,
  phase = null,
  workspaceRoot,
  stdoutWrite = (s) => process.stdout.write(s),
  stderrWrite = (s) => process.stderr.write(s),
  abortSignal,
  runId = null,
}) {
  if (!verifier) {
    stderrWrite(usage() + "\n");
    return RALPH_EXIT_PREFLIGHT;
  }
  const absWorkspace = resolve(workspaceRoot);
  // Anchor relative verifier paths on workspaceRoot, NOT process.cwd() — matches gate.mjs's
  // `resolve(baseReal, name)` pattern and prevents surprise when cwd != workspace.
  // (Phase B blind-review MEDIUM: without this, `cd /; ralph.mjs verifier.sh --workspace /ws`
  // resolved to `/verifier.sh`, not `/ws/verifier.sh`.)
  const absVerifier = resolve(absWorkspace, verifier);
  const paths = resolvePaths(absWorkspace);
  mkdirSync(paths.stateDir, { recursive: true });
  // state-log requires a non-empty phase; fall back to a sentinel when the caller didn't set one.
  const ph = phase ?? "_global";

  let verifiedVerifier;
  try {
    verifiedVerifier = preflightVerifier(absVerifier, absWorkspace);
  } catch (err) {
    stderrWrite(`ERROR: ${err.message}\n`);
    const reason =
      err.code === "ERALPH_WORKSPACE_ESCAPE"
        ? "workspace_escape"
        : err.code === "ERALPH_WORKSPACE"
          ? "workspace_missing"
          : "preflight_failed";
    safeAppend(paths.stateFile, {
      phase: ph,
      event_type: "ralph_error",
      owner: OWNER,
      extra: {
        reason,
        message: err.message,
        verifier: absVerifier,
        workspace: absWorkspace,
      },
    });
    return RALPH_EXIT_PREFLIGHT;
  }

  const effectiveRunId = runId || mintRunId();
  // Lockfile lives next to STATE.jsonl; its name includes the phase (or "_default")
  // so different phases can run in parallel without colliding.
  const phaseSlug = (phase ?? "_default").replace(/[^a-zA-Z0-9._-]/g, "_");
  const lockPath = join(paths.stateDir, `ralph.${phaseSlug}.lock`);
  const artifactsDir = join(paths.stateDir, "artifacts", effectiveRunId);

  let releaseLock;
  try {
    releaseLock = acquireLock(lockPath, {
      pid: process.pid,
      run_id: effectiveRunId,
      phase,
      verifier: absVerifier,
      started_at: new Date().toISOString(),
    });
  } catch (err) {
    if (err.code === "ELOCKED") {
      stderrWrite(`ERROR: ${err.message}\n`);
      stderrWrite(
        `If the holder is dead, remove ${lockPath} manually and retry.\n`,
      );
      safeAppend(paths.stateFile, {
        phase: ph,
        event_type: "ralph_error",
        owner: OWNER,
        extra: { run_id: effectiveRunId, reason: "lock_contention", lock_path: lockPath },
      });
      return RALPH_EXIT_LOCKED;
    }
    throw err;
  }

  try {
    safeAppend(paths.stateFile, {
      phase: ph,
      event_type: "ralph_start",
      owner: OWNER,
      extra: {
        run_id: effectiveRunId,
        verifier: absVerifier,
        max_iter: maxIter,
        pid: process.pid,
      },
    });

    for (let iter = 1; iter <= maxIter; iter++) {
      if (abortSignal?.aborted) {
        safeAppend(paths.stateFile, {
          phase: ph,
          event_type: "ralph_cancelled",
          owner: OWNER,
          extra: { run_id: effectiveRunId, iter_num: iter - 1, reason: "aborted_before_iteration" },
        });
        stderrWrite("ralph cancelled\n");
        return 130;
      }

      const artifactPath = join(artifactsDir, `iter-${String(iter).padStart(3, "0")}.stderr.txt`);
      // Spawn by the preflight-validated realpath, not the caller's original path — closes the
      // symlink-swap TOCTOU (Phase B blind-review HIGH). The original absVerifier was a pointer
      // to a file that may have been replaced between preflight and this iteration; realpath at
      // preflight time is what we actually validated.
      const result = await runVerifierOnce(verifiedVerifier, absWorkspace, abortSignal, artifactPath);
      const {
        exitCode,
        signal,
        stderrTail,
        stderrTailBytes,
        stderrBytesTotal,
        durationMs,
        classification,
        spawnErrorCode,
      } = result;

      safeAppend(paths.stateFile, {
        phase: ph,
        event_type: "ralph_iteration",
        owner: OWNER,
        extra: {
          run_id: effectiveRunId,
          iter_num: iter,
          verifier_exit_code: exitCode,
          verifier_signal: signal,
          verifier_spawn_error_code: spawnErrorCode,
          verifier_classification: classification,
          verifier_duration_ms: durationMs,
          stderr_bytes_total: stderrBytesTotal,
          stderr_tail_bytes: stderrTailBytes,
          stderr_artifact_path: artifactPath,
        },
      });

      if (classification === "done") {
        safeAppend(paths.stateFile, {
          phase: ph,
          event_type: "ralph_complete",
          owner: OWNER,
          extra: { run_id: effectiveRunId, iter_num: iter, verifier_exit_code: 0 },
        });
        stdoutWrite(`ralph converged on iteration ${iter}\n`);
        return RALPH_EXIT_OK;
      }

      if (
        classification === "setup_failure" ||
        classification === "spawn_not_found" ||
        classification === "spawn_not_executable" ||
        SETUP_EXIT_CODES.has(exitCode)
      ) {
        safeAppend(paths.stateFile, {
          phase: ph,
          event_type: "ralph_error",
          owner: OWNER,
          extra: {
            run_id: effectiveRunId,
            reason: "verifier_setup_failure",
            verifier_exit_code: exitCode,
            verifier_classification: classification,
            iter_num: iter,
          },
        });
        stderrWrite(
          `ERROR: verifier setup failure (${classification}, exit ${exitCode}). Not retrying.\n`,
        );
        stderrWrite(stderrTail + "\n");
        return RALPH_EXIT_SETUP_FAIL;
      }

      if (classification === "cancelled") {
        safeAppend(paths.stateFile, {
          phase: ph,
          event_type: "ralph_cancelled",
          owner: OWNER,
          extra: { run_id: effectiveRunId, iter_num: iter, signal },
        });
        stderrWrite(`ralph received ${signal}; exiting.\n`);
        return exitCode;
      }

      // classification is "not_done" or "timeout" — iterate.
      stdoutWrite(
        renderPrompt({
          iter,
          maxIter,
          phase,
          verifierPath: absVerifier,
          stderrTail,
        }),
      );
    }

    safeAppend(paths.stateFile, {
      phase: ph,
      event_type: "ralph_exhausted",
      owner: OWNER,
      extra: { run_id: effectiveRunId, max_iter: maxIter },
    });
    stderrWrite(
      `ralph exhausted: verifier did not converge in ${maxIter} iterations. ` +
        `Inspect ${paths.stateFile} (run_id=${effectiveRunId}) and consider: ` +
        `(a) bumping --max-iter, (b) fixing a bug in the verifier, ` +
        `(c) narrower scope for the phase.\n`,
    );
    return RALPH_EXIT_EXHAUSTED;
  } finally {
    try { releaseLock(); } catch {}
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(usage() + "\n");
    process.exit(0);
  }
  const ac = new AbortController();
  // Forward INT/TERM to the abort signal so the child stops promptly.
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());
  const code = await runRalph({
    verifier: args.verifier,
    maxIter: args.maxIter,
    phase: args.phase,
    workspaceRoot: resolve(args.workspaceRoot),
    abortSignal: ac.signal,
  });
  process.exit(code);
}
