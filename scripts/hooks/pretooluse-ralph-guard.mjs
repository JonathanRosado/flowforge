#!/usr/bin/env node
// PreToolUse guard for ralph.mjs invocations.
//
// Defense-in-depth: ralph.mjs already rejects non-executable / non-file verifiers, but this hook
// rejects path-traversal verifier arguments BEFORE the Bash call runs. Matches the guarantees
// of gate.mjs's resolveGateScript from Phase A: lexical traversal + real-path + symlink escape.
//
// Exit contract (Claude Code hooks):
//   exit 0 → allow the Bash call (default, and our behavior for anything we don't understand)
//   exit 2 → block the Bash call; stderr is surfaced to the user and the model
//
// We deliberately do not `exit 1`: that is "non-blocking hook error" and would let the call through.

import { existsSync, realpathSync, statSync, accessSync, constants } from "node:fs";
import { resolve, sep, isAbsolute } from "node:path";

const STDIN_MAX_BYTES = 1024 * 1024; // 1 MiB is plenty for a single hook-input JSON; larger → DoS/bug.

function allow() { process.exit(0); }

function block(reason, remediation) {
  process.stderr.write(`flowforge ralph-guard: BLOCKED — ${reason}\n`);
  if (remediation) process.stderr.write(`REMEDIATION: ${remediation}\n`);
  process.exit(2);
}

// Internal deadline so a slow-drip stdin can't pin the hook open until Claude's
// outer 5s timeout kills it. We fail open on deadline too — this guard is
// defense-in-depth, and locking up Claude mid-call is worse than missing a validation.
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

// Tokenize a Bash command string just well enough to find "ralph.mjs" and the
// argument that follows it. We do NOT re-execute the shell; we only look at the
// literal argv boundaries of the written command. Quoted/escaped whitespace is
// preserved so that "ralph.mjs 'evil arg'" tokenizes as a single arg.
function bashSplit(cmd) {
  const out = [];
  let cur = "";
  let i = 0;
  let quote = null; // '"' or "'" or null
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

// Find the token that invokes ralph.mjs and return the next positional argument
// (the verifier path). Returns null if this command is not a ralph.mjs invocation
// in a form we recognize.
//
// Recognized forms (all positional — we do NOT attempt to reason about arbitrary
// env-wrappers or `bash -c "..."`; if the user is indirecting through bash -c,
// the inner command gets its own PreToolUse hook on next invocation anyway):
//   node scripts/ralph.mjs <verifier> [--flags...]
//   ./scripts/ralph.mjs <verifier> [--flags...]
//   ralph.mjs <verifier> [--flags...]
function extractRalphVerifier(tokens) {
  const idx = tokens.findIndex(
    (t) => t === "ralph.mjs" || t.endsWith("/ralph.mjs") || t.endsWith("\\ralph.mjs"),
  );
  if (idx === -1) return { kind: "not_ralph" };
  // Walk tokens AFTER ralph.mjs looking for the first non-flag, non-flag-value positional.
  // Known flags that consume a value:
  const VALUE_FLAGS = new Set(["--max-iter", "--phase", "--workspace"]);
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
    return { kind: "found", verifier: t };
  }
  return { kind: "no_verifier" };
}

// Detect shell metacharacters that would make bash expand the argument to something
// different from what we see statically. Ordering matters: check `$` first (covers
// $VAR, $(...), ${VAR}), then backticks, then process substitution <(...) >(...).
function containsShellExpansion(s) {
  if (typeof s !== "string") return false;
  if (s.includes("$")) return true;
  if (s.includes("`")) return true;
  if (s.includes("<(") || s.includes(">(")) return true;
  return false;
}

// Prefer --workspace <path> from the command when present; else fall back to the hook's cwd.
// ralph.mjs's own parseArgs accepts `--workspace DIR`, and verifier paths are ultimately
// resolved against process cwd, not workspaceRoot — so cwd is the right anchor unless the
// user explicitly changed workspace. For maximum alignment with the Phase A path-escape
// semantics (containment under the "repository root"), we honor --workspace when given.
function resolveWorkspaceRoot(input, tokens) {
  const wsIdx = tokens.indexOf("--workspace");
  if (wsIdx !== -1 && tokens[wsIdx + 1] && !containsShellExpansion(tokens[wsIdx + 1])) {
    return tokens[wsIdx + 1];
  }
  if (input.cwd && typeof input.cwd === "string") return input.cwd;
  return process.cwd();
}

// Validate that `verifier` refers to a regular executable file inside `workspaceRoot`.
// Mirrors the guarantees of gate.mjs's resolveGateScript (Phase A):
//   - lexical check catches `../escape` even if the file does not yet exist
//   - symlink check catches post-creation escapes
// We choose to be strict: the verifier MUST live under workspaceRoot.
function validateVerifier(verifier, workspaceRoot) {
  if (!verifier || typeof verifier !== "string") {
    return { ok: false, reason: "empty_verifier" };
  }
  let wsReal;
  try {
    wsReal = realpathSync(workspaceRoot);
  } catch {
    // If workspaceRoot doesn't exist we can't validate — fail open to ralph.mjs.
    return { ok: true, note: "workspace_unresolvable" };
  }
  const wsWithSep = wsReal.endsWith(sep) ? wsReal : wsReal + sep;

  const absCandidate = isAbsolute(verifier) ? resolve(verifier) : resolve(wsReal, verifier);
  // Lexical containment first: rejects ../ escapes regardless of file existence.
  if (!(absCandidate === wsReal || absCandidate.startsWith(wsWithSep))) {
    return { ok: false, reason: "escapes_workspace", candidate: absCandidate };
  }

  if (!existsSync(absCandidate)) {
    // Missing file is ralph.mjs's problem to diagnose (preflight failure). Allow through.
    return { ok: true, note: "missing_but_contained" };
  }

  // Real-path check (follows symlinks) — catches a symlinked verifier that escapes workspace.
  let real;
  try {
    real = realpathSync(absCandidate);
  } catch (err) {
    return { ok: false, reason: "realpath_failed", error: err.message };
  }
  if (!(real === wsReal || real.startsWith(wsWithSep))) {
    return { ok: false, reason: "symlink_escape", resolved: real };
  }

  let st;
  try {
    st = statSync(real);
  } catch (err) {
    return { ok: false, reason: "stat_failed", error: err.message };
  }
  if (!st.isFile()) return { ok: false, reason: "not_a_file", resolved: real };

  try {
    accessSync(real, constants.X_OK);
  } catch {
    // Not-executable is ralph.mjs's job to surface with a helpful error; don't block here.
    return { ok: true, note: "not_executable_but_contained" };
  }

  return { ok: true };
}

async function main() {
  let raw;
  try {
    raw = await readStdin();
  } catch {
    // Could not read stdin (too large, pipe error). Fail open.
    return allow();
  }

  if (!raw || !raw.trim()) return allow();

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    // Malformed hook input is Claude Code's problem, not a signal for us to block.
    return allow();
  }

  // Early exit: not a Bash tool call → not our business.
  if (!input || typeof input !== "object") return allow();
  if (input.tool_name !== "Bash") return allow();

  const toolInput = input.tool_input;
  if (!toolInput || typeof toolInput !== "object") return allow();
  const command = toolInput.command;
  if (typeof command !== "string") return allow();

  // Early exit: command does not contain a ralph.mjs invocation token.
  // We require either the file suffix `ralph.mjs` or the standalone `ralph ` word-boundary form.
  // A substring like `ls ralph-notes.txt` does NOT match `ralph.mjs` and does NOT tokenize to `ralph` as standalone.
  const tokens = bashSplit(command);
  const hasRalphMjs = tokens.some(
    (t) => t === "ralph.mjs" || t.endsWith("/ralph.mjs") || t.endsWith("\\ralph.mjs"),
  );
  if (!hasRalphMjs) return allow();

  const found = extractRalphVerifier(tokens);
  if (found.kind === "not_ralph" || found.kind === "help_only") return allow();
  if (found.kind === "no_verifier") {
    // ralph.mjs will print usage and exit; don't block at hook level.
    return allow();
  }

  // Shell-expansion defense: if the verifier argument contains ANY shell metacharacter
  // that our lexical tokenizer doesn't interpret — $VAR, $(cmd), `cmd`, <(cmd), >(cmd) —
  // our containment check is unsound because bash will expand the arg to something else
  // at exec time. Adversarial review found this is a real bypass: `ralph.mjs $(printf ../evil)`
  // tokenizes to an arg starting with `$(printf` and our "contained" check returns allow,
  // but bash then expands it to `../evil` and runs it. Block instead of allow in this case.
  // This is conservative: a legitimate verifier path never needs shell expansion.
  if (containsShellExpansion(found.verifier)) {
    return block(
      `verifier argument '${found.verifier}' contains shell expansion ($, \`, <(, >() — cannot statically validate the real path`,
      `pass the verifier as a literal path (no $VAR, no $(...)). Our guard refuses to second-guess shell expansion — it would be unsafe.`,
    );
  }

  const workspaceRoot = resolveWorkspaceRoot(input, tokens);
  const result = validateVerifier(found.verifier, workspaceRoot);

  if (result.ok) return allow();

  switch (result.reason) {
    case "escapes_workspace":
      return block(
        `verifier path '${found.verifier}' resolves outside workspace (${result.candidate})`,
        `pass a verifier path inside the workspace (e.g. verifiers/inference-time/foo.mjs). Phase A's gate.mjs fix taught us: never trust '..' in user-supplied path fragments.`,
      );
    case "symlink_escape":
      return block(
        `verifier path '${found.verifier}' is a symlink pointing outside workspace (resolves to ${result.resolved})`,
        `replace the symlink with a real file inside the workspace, or point the symlink at an in-workspace target.`,
      );
    case "not_a_file":
      return block(
        `verifier path '${found.verifier}' is not a regular file (resolved ${result.resolved})`,
        `verifier must be a regular executable file.`,
      );
    case "empty_verifier":
      return block(`empty verifier argument to ralph.mjs`, `pass a verifier path.`);
    default:
      return block(`verifier rejected: ${result.reason}`, `see flowforge docs for allowed verifier paths.`);
  }
}

main().catch((err) => {
  // Unexpected error in the guard itself must not block the user's work.
  process.stderr.write(`flowforge ralph-guard: internal error: ${err?.message ?? err}\n`);
  process.exit(0);
});
