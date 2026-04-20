#!/usr/bin/env node
import {
  readFileSync,
  openSync,
  writeSync,
  closeSync,
  unlinkSync,
  mkdirSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { resolvePaths } from "./lib/paths.mjs";
import { parsePlan } from "./lib/plan-graph.mjs";
import { appendEvent } from "./lib/state-log.mjs";

const OWNER = "orchestrator";
const __dirname = dirname(fileURLToPath(import.meta.url));

const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_AMBIGUOUS = 2;
const EXIT_INTERNAL = 3;
const EXIT_LOCKED = 5;

const VALID_SPECIALISTS = new Set(["builder", "auditor", "ralph-runner", "researcher"]);

function usage() {
  return `Usage: dispatch.mjs <phase-name> [--force <specialist>] [--dry-run]
       [--workspace DIR] [--plan PATH]

Reads PLAN.md via plan-graph.mjs and selects a specialist for the named phase
using deterministic tiebreaker rules (rule 1: ralphable+verifier → ralph-runner;
rule 2: deliverables → builder; rule 3: gate-only → auditor). Prints a spawn
plan on stdout.

Emits one specialist_dispatch event to STATE.jsonl. Does NOT emit
phase_transition — that event is owned by advance.mjs and fires only after an
auditor_verdict pass with a paired cross_ref_id.

Uses a per-phase lockfile under <stateDir>/locks/ to serialize the
read-decide-write window so concurrent dispatches on the same phase cannot
emit duplicate events.

Exit codes:
  0  ok
  1  usage error, invalid phase name, or bad input
  2  ambiguous routing — escalation event emitted
  3  internal error (unreadable plan / state log)
  5  lock contention (another dispatch in-flight for this phase)`;
}

function parseArgs(argv) {
  const out = {
    phaseName: null,
    force: null,
    dryRun: false,
    workspaceRoot: process.cwd(),
    planPath: null,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") out.force = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--workspace") out.workspaceRoot = argv[++i];
    else if (a === "--plan") out.planPath = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("--")) {
      throw new Error(`unknown flag: ${a}`);
    } else positional.push(a);
  }
  if (positional.length > 1) {
    throw new Error(`expected one phase name, got ${positional.length}: ${positional.join(" ")}`);
  }
  out.phaseName = positional[0] ?? null;
  return out;
}

// Rule-based specialist selection. The orchestrator agent's routing table
// (agents/flowforge-orchestrator.md) is the authoritative human-readable
// source, but the rules below are the authoritative runtime encoding —
// keep them in sync by hand. Blind-review callout: the previous draft parsed
// the markdown table only to discard its output; that was theater. Rules
// live here; the table in orchestrator.md is for the model to read.
//
// Rule 1 requires BOTH ralphable: true AND a concrete verifier path. Rule 3
// fires only when there is no outstanding implementation work. Ambiguity
// between rule 1 and rule 2 escalates; it does not silently pick.
function selectSpecialist(phase) {
  const hasDeliverables = Array.isArray(phase.deliverables) && phase.deliverables.length > 0;
  const hasVerifier = typeof phase.verifier === "string" && phase.verifier.length > 0;
  const hasGate = typeof phase.gate === "string" && phase.gate.length > 0;

  const rule1 = phase.ralphable === true && hasVerifier;
  const rule2 = hasDeliverables;
  const rule3 = hasGate && !hasDeliverables && !(phase.ralphable === true);

  if (rule1 && rule2) {
    return {
      skill: null,
      candidates: ["ralph-runner", "builder"],
      reason: "rule_1_and_rule_2_both_match",
    };
  }
  if (rule1) return { skill: "ralph-runner", rule: "ralphable_with_verifier" };
  if (rule2) return { skill: "builder", rule: "has_deliverables" };
  if (rule3) return { skill: "auditor", rule: "gate_only" };

  const candidates = [];
  if (phase.ralphable === true) candidates.push("ralph-runner");
  if (hasVerifier) candidates.push("ralph-runner");
  if (hasGate) candidates.push("auditor");
  const uniqueCandidates = [...new Set(candidates)];
  return {
    skill: null,
    candidates: uniqueCandidates,
    reason: uniqueCandidates.length > 0 ? "incomplete_phase_signals" : "no_rule_matched",
  };
}

function shortId() {
  return randomBytes(4).toString("hex");
}

function buildSpawnPlan({ phase, specialist, dispatchId }) {
  return {
    subagent_type: specialist,
    team_name: `flowforge-${specialist}-${dispatchId}`,
    prompt: `Phase: ${phase.name}
Specialist: ${specialist}
Dispatch id: ${dispatchId}

Deliverables (from PLAN.md):
${(phase.deliverables ?? []).map((d) => "  - " + d).join("\n") || "  (none listed)"}

Gate: ${phase.gate ?? "(none)"}
Ralph-able: ${phase.ralphable === true ? "yes" : phase.ralphable === false ? "no" : "unknown"}
Verifier: ${phase.verifier ?? "(none)"}

State file: <workspace>/.flowforge/STATE.jsonl (or FLOWFORGE_STATE_DIR override)

Done when: the specialist's contract (skills/${specialist}/SKILL.md) is satisfied
and an appropriate *_complete event is emitted. Do not route further work.`,
  };
}

// Per-phase cooperative lockfile, same pattern as ralph.mjs:165. Serializes
// the read-decide-write window so two concurrent dispatches on the same phase
// cannot emit duplicate specialist_dispatch events. Different phases take
// different lock paths (slugified phase name) so phase-B and phase-C can
// dispatch in parallel without collision. Release is read-then-unlink keyed
// on our dispatch_id — we never steal a lock we didn't write.
function phaseSlug(phaseName) {
  return phaseName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "phase";
}

function acquireLock(lockPath, meta) {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd;
  try {
    fd = openSync(lockPath, "wx");
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    let content = "(unreadable)";
    try {
      content = readFileSync(lockPath, "utf8").trim();
    } catch {}
    const e = new Error(`dispatch lock held: ${lockPath}\nHolder: ${content}`);
    e.code = "ELOCKED";
    throw e;
  }
  try {
    writeSync(fd, JSON.stringify(meta) + "\n");
  } finally {
    closeSync(fd);
  }
  return () => {
    try {
      const content = readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(content);
      if (parsed.dispatch_id === meta.dispatch_id) unlinkSync(lockPath);
    } catch {}
  };
}

export async function dispatch({
  phaseName,
  force = null,
  dryRun = false,
  workspaceRoot = process.cwd(),
  planPath = null,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  if (!phaseName || typeof phaseName !== "string" || phaseName.trim() === "") {
    stderr.write(`ERROR: phase name is required\n${usage()}\n`);
    return EXIT_USAGE;
  }
  if (force !== null && !VALID_SPECIALISTS.has(force)) {
    stderr.write(`ERROR: --force '${force}' is not a valid specialist (expected one of: ${[...VALID_SPECIALISTS].join(", ")})\n`);
    return EXIT_USAGE;
  }

  const absWorkspace = resolve(workspaceRoot);
  const absPlanPath = resolve(absWorkspace, planPath ?? "PLAN.md");

  let planSource;
  try {
    planSource = readFileSync(absPlanPath, "utf8");
  } catch (err) {
    stderr.write(`ERROR: cannot read PLAN.md at ${absPlanPath}: ${err.message}\n`);
    return EXIT_INTERNAL;
  }
  let plan;
  try {
    plan = parsePlan(planSource);
  } catch (err) {
    stderr.write(`ERROR: PLAN.md parse failed: ${err.message}\n`);
    return EXIT_INTERNAL;
  }

  const phase = plan.phases.find((p) => p.name === phaseName);
  if (!phase) {
    const known = plan.phases.map((p) => p.name);
    stderr.write(`ERROR: phase '${phaseName}' not found in ${absPlanPath}\n`);
    if (known.length > 0) stderr.write(`Known phases:\n  - ${known.join("\n  - ")}\n`);
    return EXIT_USAGE;
  }

  const paths = resolvePaths(absWorkspace);
  const dispatchId = shortId();

  // --force short-circuit: still goes through the lockfile to prevent two
  // --force dispatches from racing, but bypasses rule-based selection.
  if (force) {
    if (force === "ralph-runner" &&
        !(typeof phase.verifier === "string" && phase.verifier.length > 0)) {
      stderr.write(
        `ERROR: --force ralph-runner refused: phase '${phase.name}' has no verifier declared in PLAN.md\n` +
        `Remediation: add a 'Verifier:' line to the phase or force a different specialist.\n`,
      );
      return EXIT_USAGE;
    }
    return runUnderLock({
      dryRun,
      paths,
      phase,
      dispatchId,
      stdout,
      stderr,
      work: () => {
        const spawnPlan = buildSpawnPlan({ phase, specialist: force, dispatchId });
        if (dryRun) {
          writeDryRunPlan(stdout, spawnPlan, { forced: true, phase });
          return EXIT_OK;
        }
        emitSpecialistDispatch({ stateFile: paths.stateFile, phase, specialist: force, dispatchId });
        writeSpawnPlan(stdout, spawnPlan, { forced: true, phase });
        return EXIT_OK;
      },
    });
  }

  const selection = selectSpecialist(phase);

  if (selection.skill === null) {
    return runUnderLock({
      dryRun,
      paths,
      phase,
      dispatchId,
      stdout,
      stderr,
      work: () => {
        if (!dryRun) {
          try {
            appendEvent(paths.stateFile, {
              phase: phase.name,
              event_type: "orchestrator_escalation",
              owner: OWNER,
              extra: {
                reason: selection.reason,
                candidate_skills: selection.candidates ?? [],
              },
            });
          } catch (err) {
            stderr.write(`WARN: failed to emit escalation event: ${err.message}\n`);
          }
        }
        stderr.write(`ERROR: routing ambiguous for phase '${phase.name}' (${selection.reason}).\n`);
        if (selection.candidates?.length) {
          stderr.write(`Candidates: ${selection.candidates.join(", ")}\n`);
          stderr.write(`Re-run with --force <specialist> after human review.\n`);
        }
        return EXIT_AMBIGUOUS;
      },
    });
  }

  return runUnderLock({
    dryRun,
    paths,
    phase,
    dispatchId,
    stdout,
    stderr,
    work: () => {
      const spawnPlan = buildSpawnPlan({
        phase,
        specialist: selection.skill,
        dispatchId,
      });
      if (dryRun) {
        writeDryRunPlan(stdout, spawnPlan, { forced: false, phase, rule: selection.rule });
        return EXIT_OK;
      }
      emitSpecialistDispatch({
        stateFile: paths.stateFile,
        phase,
        specialist: selection.skill,
        dispatchId,
      });
      writeSpawnPlan(stdout, spawnPlan, { forced: false, phase, rule: selection.rule });
      return EXIT_OK;
    },
  });
}

// Serialize the read-decide-write window for a given phase. Dry-run still
// takes the lock so two concurrent dry-runs don't race parsePlan I/O; the
// lock is cheap and its invariant stays simple ("one dispatch at a time for
// any given phase, no matter the mode").
function runUnderLock({ dryRun, paths, phase, dispatchId, stdout, stderr, work }) {
  const lockPath = join(paths.stateDir, "locks", `dispatch-${phaseSlug(phase.name)}.lock`);
  let release;
  try {
    release = acquireLock(lockPath, {
      dispatch_id: dispatchId,
      phase: phase.name,
      pid: process.pid,
      started_at: new Date().toISOString(),
      dry_run: !!dryRun,
    });
  } catch (err) {
    if (err.code === "ELOCKED") {
      stderr.write(`ERROR: ${err.message}\n`);
      stderr.write(
        `Remediation: wait for the in-flight dispatch to finish, or manually remove the lockfile after verifying the holder is dead.\n`,
      );
      return EXIT_LOCKED;
    }
    stderr.write(`ERROR: failed to acquire dispatch lock: ${err.message}\n`);
    return EXIT_INTERNAL;
  }
  try {
    return work();
  } finally {
    release();
  }
}

function emitSpecialistDispatch({ stateFile, phase, specialist, dispatchId }) {
  appendEvent(stateFile, {
    phase: phase.name,
    event_type: "specialist_dispatch",
    owner: OWNER,
    extra: { specialist, dispatch_id: dispatchId },
  });
}

function writeSpawnPlan(stdout, plan, { forced, phase, rule }) {
  stdout.write(formatPlan(plan, { forced, phase, rule, dryRun: false }));
}

function writeDryRunPlan(stdout, plan, { forced, phase, rule }) {
  stdout.write(formatPlan(plan, { forced, phase, rule, dryRun: true }));
}

function formatPlan(plan, { forced, phase, rule, dryRun }) {
  const banner = dryRun ? "# DRY RUN — no events written" : "# Dispatch plan";
  const origin = forced ? "--force override" : `rule=${rule}`;
  return [
    banner,
    `phase: ${phase.name}`,
    `specialist: ${plan.subagent_type}`,
    `origin: ${origin}`,
    `team_name: ${plan.team_name}`,
    "prompt: |",
    plan.prompt.split("\n").map((l) => "  " + l).join("\n"),
    "",
  ].join("\n");
}

// CLI entry when invoked directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n${usage()}\n`);
    process.exit(EXIT_USAGE);
  }
  if (args.help) {
    process.stdout.write(usage() + "\n");
    process.exit(EXIT_OK);
  }
  const code = await dispatch({
    phaseName: args.phaseName,
    force: args.force,
    dryRun: args.dryRun,
    workspaceRoot: args.workspaceRoot,
    planPath: args.planPath,
  });
  process.exit(code);
}
