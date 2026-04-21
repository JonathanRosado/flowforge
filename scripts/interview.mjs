#!/usr/bin/env node
//
// interview.mjs — CLI backend for the flowforge interview phase.
//
// The interview phase is the one moment flowforge asks the human for input.
// Its purpose: produce a PLAN.md in which EVERY phase has a machine-
// verifiable gate, so the rest of the run can proceed without mid-phase
// human checkpoints. The skill at `skills/interviewer/SKILL.md` drives the
// conversation; this script is the event-log + synthesis backend.
//
// Subcommands:
//   start         — opens an interview session
//   question      — logs an elicitation question
//   answer        — logs the user's answer (direct or dialogue-derived)
//   draft-phase   — records a proposed phase (name, gate, confidence, …)
//   probe         — records a low-confidence gate verified by a concrete
//                   test case the user confirmed
//   complete      — validates all invariants, writes PLAN.md, logs
//                   interview_complete (unblocks advance.mjs)
//   abandon       — logs interview_abandoned with a reason (the project is
//                   not machine-verifiable upfront — flowforge refuses to
//                   run; use a different tool)
//   skip          — logs interview_skipped for hand-authored PLAN.md
//                   workflows (backwards compat + example projects)
//   resume        — JSON snapshot of interview state for the skill to
//                   pick up mid-conversation
//
// Event-log contract: every subcommand appends exactly one event to
// STATE.jsonl (except `resume`, which is read-only). The skill is the
// only caller; direct human invocation is supported for debugging but
// unusual.
//
// Exit codes:
//   0  success
//   1  refused (bad state — e.g. complete when interview already complete)
//   2  usage error
//   3  complete validation failure (structured report on stderr)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { appendEvent, readEvents } from "./lib/state-log.mjs";
import { resolvePaths } from "./lib/paths.mjs";

const OWNER = "interviewer";
const PHASE = "_interview";

const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
const EXIT_VALIDATION = 3;

const DEFAULT_MIN_CONFIDENCE = 0.75;
const DESCRIPTION_INLINE_CAP = 240;
const DELIVERABLES_INLINE_CAP_BYTES = 2000;
const VALID_ANSWER_MODES = new Set(["direct", "dialogue"]);
const VALID_QUESTION_TOPICS = new Set([
  "scope",
  "phase-decomposition",
  "ralph-ability",
  "gate-drafting",
  "verifier-drafting",
  "probe",
  "ordering",
  "abandonment",
  "other",
]);

const PHASE_ID_RE = /^phase-[a-z0-9][a-z0-9-]*$/;

function usage() {
  return `Usage: interview.mjs <subcommand> [--workspace DIR] [flags...]

Subcommands:
  start         Open an interview session. --goal "..." required.
  question      Log an elicitation question. Flags: --topic T --text "..." [--phase-ref ID].
                Echoes the minted question_id on stdout.
  answer        Log the user's answer. Flags: --question-id ID --text "..."
                [--mode direct|dialogue] [--turns N].
  draft-phase   Record a proposed phase. Flags: --phase-id phase-x --name "..."
                --gate "..." --confidence 0.0-1.0 [--gate-script PATH]
                [--description "..."] [--deliverables JSON].
  probe         Record a low-confidence gate probe confirmed by the user.
                Flags: --phase-id phase-x --probe-text "..." --confirmed true|false
                [--agent-confidence-before N] [--agent-confidence-after N].
  complete      Validate invariants, write PLAN.md, emit interview_complete.
                Flags: [--plan-out PATH] [--min-confidence 0.75]
                [--force-overwrite].
  abandon       Emit interview_abandoned. Flags: --reason "..."
                [--suggested-tool "..."].
  skip          Emit interview_skipped (for hand-authored PLAN.md).
                Flags: --reason "..." [--source hand-authored|imported|example].
  resume        Print JSON snapshot of interview state. No write.

Common flags:
  --workspace DIR     Project root (defaults to cwd). Honors FLOWFORGE_STATE_DIR.
  --help, -h          Show this message.

Exit codes:
  0 ok   1 refused   2 usage error   3 complete validation failed`;
}

// ---------- argument parsing ----------------------------------------

function parseFlags(argv) {
  const out = { _positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
      continue;
    }
    if (a === "--force-overwrite") {
      out["force-overwrite"] = true;
      continue;
    }
    if (a === "--confirmed" && i + 1 < argv.length) {
      const v = argv[++i];
      out.confirmed = v === "true" ? true : v === "false" ? false : v;
      continue;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[++i];
      if (val === undefined) {
        const err = new Error(`flag ${a} requires a value`);
        err.code = "EINT_USAGE";
        throw err;
      }
      out[key] = val;
      continue;
    }
    out._positional.push(a);
  }
  return out;
}

function requireFlag(flags, name) {
  const v = flags[name];
  if (v === undefined || v === null || v === "") {
    const err = new Error(`--${name} is required`);
    err.code = "EINT_USAGE";
    throw err;
  }
  return v;
}

function workspaceFrom(flags) {
  const ws = flags.workspace ?? process.cwd();
  return resolve(ws);
}

// ---------- id minting ----------------------------------------------

// Questions get serial ids so the skill can refer back to them
// deterministically when logging answers. The counter lives in the
// event log, not in memory — every subcommand is a fresh process.
function nextQuestionId(events) {
  let max = 0;
  for (const e of events) {
    const qid = e?.extra?.question_id;
    if (typeof qid === "string") {
      const m = qid.match(/^q-(\d{4})$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    }
  }
  return `q-${String(max + 1).padStart(4, "0")}`;
}

// ---------- state queries (all pure, operate on event arrays) ------

function interviewStatus(events) {
  let started = false;
  let complete = false;
  let abandoned = null;
  let skipped = null;
  for (const e of events) {
    if (e?.phase !== PHASE) continue;
    if (e.event_type === "interview_started") started = true;
    else if (e.event_type === "interview_complete") complete = true;
    else if (e.event_type === "interview_abandoned") abandoned = e.extra?.reason ?? "unspecified";
    else if (e.event_type === "interview_skipped") skipped = e.extra?.reason ?? "unspecified";
  }
  if (complete) return { state: "complete" };
  if (abandoned) return { state: "abandoned", reason: abandoned };
  if (skipped) return { state: "skipped", reason: skipped };
  if (started) return { state: "in_progress" };
  return { state: "not_started" };
}

// Fold draft-phase events by phase_id, latest wins. Returns a Map.
function foldDraftPhases(events) {
  const map = new Map();
  for (const e of events) {
    if (e?.phase === PHASE && e.event_type === "interview_draft_phase") {
      const ex = e.extra ?? {};
      const pid = ex.phase_id;
      if (typeof pid === "string" && PHASE_ID_RE.test(pid)) {
        map.set(pid, { ...ex, _event_timestamp: e.timestamp });
      }
    }
  }
  return map;
}

function countConfirmedProbes(events, phaseId) {
  let n = 0;
  for (const e of events) {
    if (e?.phase !== PHASE) continue;
    if (e.event_type !== "interview_probe") continue;
    if (e.extra?.phase_id !== phaseId) continue;
    if (e.extra?.user_confirmed === true) n += 1;
  }
  return n;
}

function listQuestions(events) {
  const out = [];
  for (const e of events) {
    if (e?.phase !== PHASE) continue;
    if (e.event_type === "interview_question") {
      out.push({
        question_id: e.extra?.question_id,
        topic: e.extra?.topic,
        text: e.extra?.text,
        phase_ref: e.extra?.phase_ref ?? null,
        timestamp: e.timestamp,
        answered: false,
      });
    } else if (e.event_type === "interview_answer") {
      const qid = e.extra?.question_id;
      const hit = out.find((q) => q.question_id === qid);
      if (hit) hit.answered = true;
    }
  }
  return out;
}

// ---------- subcommands ---------------------------------------------

function cmdStart(flags, paths) {
  const events = readEvents(paths.stateFile);
  const status = interviewStatus(events);
  if (status.state === "in_progress") {
    return refuse(
      `an interview is already in progress for this workspace. ` +
        `Use 'interview.mjs resume' to inspect state, or 'abandon' / 'complete' to close it.`,
    );
  }
  if (status.state === "complete") {
    return refuse(
      `this workspace already has a completed interview (interview_complete event on the log). ` +
        `Re-interview is not supported in v1 — create a new workspace or manually clear STATE.jsonl.`,
    );
  }
  const goal = requireFlag(flags, "goal");
  const request = flags.request ?? null;
  const extra = { project_goal: goal };
  if (request) extra.initial_request = request;
  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_started",
    owner: OWNER,
    extra,
  });
  process.stdout.write(`interview started (goal: ${goal})\n`);
  return EXIT_OK;
}

function cmdQuestion(flags, paths) {
  requireActive(paths);
  const topic = requireFlag(flags, "topic");
  if (!VALID_QUESTION_TOPICS.has(topic)) {
    return usageErr(
      `--topic must be one of: ${[...VALID_QUESTION_TOPICS].join(", ")} (got ${JSON.stringify(topic)})`,
    );
  }
  const text = requireFlag(flags, "text");
  const events = readEvents(paths.stateFile);
  const question_id = nextQuestionId(events);
  const extra = { question_id, topic, text };
  if (flags["phase-ref"]) extra.phase_ref = flags["phase-ref"];
  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_question",
    owner: OWNER,
    extra,
  });
  process.stdout.write(`${question_id}\n`);
  return EXIT_OK;
}

function cmdAnswer(flags, paths) {
  requireActive(paths);
  const question_id = requireFlag(flags, "question-id");
  const text = requireFlag(flags, "text");
  const mode = flags.mode ?? "direct";
  if (!VALID_ANSWER_MODES.has(mode)) {
    return usageErr(`--mode must be 'direct' or 'dialogue' (got ${JSON.stringify(mode)})`);
  }
  const turns = flags.turns !== undefined ? parseInt(flags.turns, 10) : 1;
  if (!Number.isInteger(turns) || turns < 1) {
    return usageErr(`--turns must be a positive integer (got ${JSON.stringify(flags.turns)})`);
  }
  // Verify the question exists.
  const events = readEvents(paths.stateFile);
  const exists = events.some(
    (e) =>
      e?.phase === PHASE &&
      e?.event_type === "interview_question" &&
      e?.extra?.question_id === question_id,
  );
  if (!exists) {
    return refuse(`no interview_question with question_id=${question_id} on the log`);
  }
  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_answer",
    owner: OWNER,
    extra: { question_id, text: truncate(text, 800), mode, turns },
  });
  return EXIT_OK;
}

function cmdDraftPhase(flags, paths) {
  requireActive(paths);
  const phase_id = requireFlag(flags, "phase-id");
  if (!PHASE_ID_RE.test(phase_id)) {
    return usageErr(
      `--phase-id must match ${PHASE_ID_RE} (lowercase 'phase-x' form); got ${JSON.stringify(phase_id)}`,
    );
  }
  const name = requireFlag(flags, "name");
  const gate = requireFlag(flags, "gate");
  const confidence = parseFloat(requireFlag(flags, "confidence"));
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return usageErr(`--confidence must be a number in [0, 1]; got ${JSON.stringify(flags.confidence)}`);
  }
  const extra = { phase_id, name, gate, confidence };
  if (flags["gate-script"]) extra.gate_script = flags["gate-script"];
  if (flags.description) extra.description = truncate(flags.description, DESCRIPTION_INLINE_CAP);

  // Deliverables either fit inline or go to an artifact file.
  if (flags.deliverables) {
    let parsed;
    try {
      parsed = JSON.parse(flags.deliverables);
    } catch (e) {
      return usageErr(`--deliverables must be valid JSON: ${e.message}`);
    }
    if (!Array.isArray(parsed)) {
      return usageErr(`--deliverables must be a JSON array of {name, files, ralph_able, verifier}`);
    }
    const normalized = parsed.map((d, i) => normalizeDeliverable(d, i));
    const inlineBytes = Buffer.byteLength(JSON.stringify(normalized), "utf8");
    if (inlineBytes <= DELIVERABLES_INLINE_CAP_BYTES) {
      extra.deliverables_inline = normalized;
    } else {
      const artifactPath = spoolDeliverablesArtifact(paths, phase_id, normalized);
      extra.deliverables_ref = artifactPath;
      extra.deliverables_count = normalized.length;
    }
  }

  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_draft_phase",
    owner: OWNER,
    extra,
  });
  return EXIT_OK;
}

function normalizeDeliverable(d, i) {
  if (!d || typeof d !== "object" || Array.isArray(d)) {
    const err = new Error(`deliverables[${i}] must be an object`);
    err.code = "EINT_USAGE";
    throw err;
  }
  const name = typeof d.name === "string" ? d.name : null;
  const files = typeof d.files === "string" ? d.files : null;
  const ralph_able = typeof d.ralph_able === "boolean" ? d.ralph_able : null;
  const verifier = typeof d.verifier === "string" ? d.verifier : null;
  if (!name) {
    const err = new Error(`deliverables[${i}].name is required`);
    err.code = "EINT_USAGE";
    throw err;
  }
  if (ralph_able === null) {
    const err = new Error(`deliverables[${i}].ralph_able must be true or false (got ${JSON.stringify(d.ralph_able)})`);
    err.code = "EINT_USAGE";
    throw err;
  }
  if (ralph_able && !verifier) {
    const err = new Error(`deliverables[${i}] is ralph_able=true but has no verifier — cannot be machine-verified`);
    err.code = "EINT_USAGE";
    throw err;
  }
  return { name, files, ralph_able, verifier };
}

function spoolDeliverablesArtifact(paths, phase_id, deliverables) {
  const dir = join(paths.stateDir, "artifacts", "interview");
  mkdirSync(dir, { recursive: true });
  const filename = `${phase_id}.deliverables.json`;
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, JSON.stringify(deliverables, null, 2));
  return fullPath;
}

function cmdProbe(flags, paths) {
  requireActive(paths);
  const phase_id = requireFlag(flags, "phase-id");
  if (!PHASE_ID_RE.test(phase_id)) {
    return usageErr(`--phase-id must match ${PHASE_ID_RE}`);
  }
  const probe_text = requireFlag(flags, "probe-text");
  if (flags.confirmed !== true && flags.confirmed !== false) {
    return usageErr(`--confirmed must be 'true' or 'false'`);
  }
  const extra = {
    phase_id,
    probe_text: truncate(probe_text, 600),
    user_confirmed: flags.confirmed,
  };
  if (flags["agent-confidence-before"] !== undefined) {
    extra.agent_confidence_before = parseFloat(flags["agent-confidence-before"]);
  }
  if (flags["agent-confidence-after"] !== undefined) {
    extra.agent_confidence_after = parseFloat(flags["agent-confidence-after"]);
  }
  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_probe",
    owner: OWNER,
    extra,
  });
  return EXIT_OK;
}

function cmdComplete(flags, paths) {
  const events = readEvents(paths.stateFile);
  const status = interviewStatus(events);
  if (status.state === "complete") {
    return refuse(`interview already complete for this workspace`);
  }
  if (status.state === "abandoned") {
    return refuse(`interview was abandoned (${status.reason}); cannot complete. Start a new one.`);
  }
  if (status.state === "skipped") {
    return refuse(`interview was skipped (${status.reason}); cannot complete retroactively.`);
  }
  if (status.state === "not_started") {
    return refuse(`no interview in progress — run 'interview.mjs start --goal ...' first`);
  }

  const minConfidence =
    flags["min-confidence"] !== undefined ? parseFloat(flags["min-confidence"]) : DEFAULT_MIN_CONFIDENCE;
  if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
    return usageErr(`--min-confidence must be in [0, 1]`);
  }

  const drafts = foldDraftPhases(events);
  if (drafts.size === 0) {
    return validationFail([
      `no interview_draft_phase events on the log — at least one drafted phase is required`,
    ]);
  }

  const issues = [];
  const draftList = [...drafts.values()].sort((a, b) => {
    // phase-a < phase-b < ... — lex sort on phase_id is fine for default labels.
    return String(a.phase_id).localeCompare(String(b.phase_id));
  });

  for (const d of draftList) {
    const prefix = `[${d.phase_id}]`;
    if (!d.name || typeof d.name !== "string") {
      issues.push(`${prefix} missing name`);
    }
    if (!d.gate || typeof d.gate !== "string") {
      issues.push(`${prefix} missing gate description`);
      continue;
    }
    const deliverables = resolveDeliverables(d, paths);
    if (deliverables === null) {
      issues.push(`${prefix} deliverables_ref unreadable (${d.deliverables_ref})`);
      continue;
    }
    if (deliverables.length === 0) {
      issues.push(
        `${prefix} has no deliverables — every phase must land at least one artifact on disk`,
      );
    }
    // Every deliverable marked ralph_able:true must carry a verifier path.
    for (const del of deliverables) {
      if (del.ralph_able && !del.verifier) {
        issues.push(
          `${prefix} deliverable ${JSON.stringify(del.name)} is ralph_able=true but has no verifier — ` +
            `flowforge cannot machine-verify this without one`,
        );
      }
    }
    // Confidence gate with probe escape hatch.
    const conf = typeof d.confidence === "number" ? d.confidence : 0;
    if (conf < minConfidence) {
      const probes = countConfirmedProbes(events, d.phase_id);
      if (probes === 0) {
        issues.push(
          `${prefix} confidence ${conf.toFixed(2)} below threshold ${minConfidence.toFixed(2)} and ` +
            `no confirmed probes — run 'interview.mjs probe --phase-id ${d.phase_id} ...' to verify the gate against a concrete example, ` +
            `or re-draft with higher confidence`,
        );
      }
    }
  }

  if (issues.length > 0) {
    return validationFail(issues);
  }

  // All invariants satisfied. Render PLAN.md.
  const planPath = flags["plan-out"] ?? join(paths.workspace, "PLAN.md");
  if (existsSync(planPath) && !flags["force-overwrite"]) {
    return refuse(
      `PLAN.md already exists at ${planPath}. Pass --force-overwrite to replace (interviewer-authored replaces hand-authored).`,
    );
  }
  const startedEvent = events.find((e) => e?.phase === PHASE && e.event_type === "interview_started");
  const goal = startedEvent?.extra?.project_goal ?? "(unspecified)";
  const planMd = renderPlanMd({ goal, drafts: draftList, paths, minConfidence, events });
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, planMd);

  const minConfObserved = draftList.reduce(
    (acc, d) => (typeof d.confidence === "number" && d.confidence < acc ? d.confidence : acc),
    1.0,
  );

  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_complete",
    owner: OWNER,
    extra: {
      plan_path: planPath,
      phase_count: draftList.length,
      min_confidence_observed: minConfObserved,
      min_confidence_required: minConfidence,
      gate_count: draftList.length,
    },
  });
  process.stdout.write(
    `interview complete — wrote ${planPath} (${draftList.length} phase(s), min confidence ${minConfObserved.toFixed(2)})\n`,
  );
  return EXIT_OK;
}

function resolveDeliverables(draft, paths) {
  if (Array.isArray(draft.deliverables_inline)) return draft.deliverables_inline;
  if (typeof draft.deliverables_ref === "string") {
    try {
      const raw = readFileSync(draft.deliverables_ref, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return [];
}

function cmdAbandon(flags, paths) {
  const events = readEvents(paths.stateFile);
  const status = interviewStatus(events);
  if (status.state === "complete") {
    return refuse(`interview already complete; cannot abandon`);
  }
  if (status.state === "abandoned") {
    return refuse(`interview already abandoned (${status.reason})`);
  }
  const reason = requireFlag(flags, "reason");
  const extra = { reason };
  if (flags["suggested-tool"]) extra.suggested_tool = flags["suggested-tool"];
  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_abandoned",
    owner: OWNER,
    extra,
  });
  process.stdout.write(`interview abandoned: ${reason}\n`);
  return EXIT_OK;
}

function cmdSkip(flags, paths) {
  const events = readEvents(paths.stateFile);
  const status = interviewStatus(events);
  if (status.state === "complete") {
    return refuse(`interview already complete; skip is only for hand-authored workflows`);
  }
  if (status.state === "skipped") {
    return refuse(`interview already skipped`);
  }
  if (status.state === "in_progress") {
    return refuse(
      `an interview is in progress — abandon it first or complete it. Skip is for workflows ` +
        `that bypass the interview entirely (hand-authored PLAN.md).`,
    );
  }
  const reason = requireFlag(flags, "reason");
  const source = flags.source ?? "hand-authored";
  if (!["hand-authored", "imported", "example"].includes(source)) {
    return usageErr(`--source must be one of: hand-authored, imported, example`);
  }
  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "interview_skipped",
    owner: OWNER,
    extra: { reason, plan_md_source: source },
  });
  process.stdout.write(`interview skipped (source: ${source}): ${reason}\n`);
  return EXIT_OK;
}

function cmdResume(flags, paths) {
  const events = readEvents(paths.stateFile);
  const status = interviewStatus(events);
  const drafts = [...foldDraftPhases(events).values()].map((d) => ({
    phase_id: d.phase_id,
    name: d.name,
    gate: d.gate,
    confidence: d.confidence,
    has_deliverables:
      Array.isArray(d.deliverables_inline) ||
      (typeof d.deliverables_ref === "string" && existsSync(d.deliverables_ref)),
  }));
  const questions = listQuestions(events);
  const answered = questions.filter((q) => q.answered);
  const pending = questions.filter((q) => !q.answered);
  const probes = events.filter(
    (e) => e?.phase === PHASE && e.event_type === "interview_probe",
  ).length;
  const snapshot = {
    status: status.state,
    reason: status.reason ?? null,
    workspace: paths.workspace,
    state_file: paths.stateFile,
    drafts,
    questions_answered: answered.length,
    questions_pending: pending.length,
    pending_questions: pending.map((q) => ({
      question_id: q.question_id,
      topic: q.topic,
      text: q.text,
      phase_ref: q.phase_ref,
    })),
    probes_total: probes,
  };
  process.stdout.write(JSON.stringify(snapshot, null, 2) + "\n");
  return EXIT_OK;
}

// ---------- PLAN.md rendering ---------------------------------------

function renderPlanMd({ goal, drafts, paths, minConfidence, events }) {
  const phaseCount = drafts.length;
  const now = new Date().toISOString();
  const projectName = deriveProjectName(events, paths) ?? "project";
  const header =
    `---\n` +
    `project: ${yamlQuote(projectName)}\n` +
    `goal: ${yamlQuote(goal)}\n` +
    `interviewer_version: 1.0.0\n` +
    `interviewed_at: ${yamlQuote(now)}\n` +
    `phase_count: ${phaseCount}\n` +
    `min_confidence: ${minConfidence}\n` +
    `---\n\n` +
    `# ${projectName} — Implementation Plan\n\n` +
    `Generated by \`/flowforge:interview\` on ${now}. Every phase below has a ` +
    `machine-verifiable gate; the interview enforced this invariant before writing.\n\n` +
    `To revise: edit STATE.jsonl to remove \`interview_complete\` and re-run the ` +
    `interview. Hand-editing this file is discouraged — the event log is the ` +
    `source of truth for why each phase looks the way it does.\n\n`;

  const sections = drafts.map((d, i) => renderPhaseSection(d, i, paths));
  return header + sections.join("\n---\n\n");
}

function renderPhaseSection(draft, index, paths) {
  const label = String.fromCharCode("A".charCodeAt(0) + index);
  const gateLine =
    `**Gate:** ${draft.gate}` +
    (draft.gate_script ? ` (script: \`${draft.gate_script}\`)` : "");
  const deliverables = resolveDeliverables(draft, paths) ?? [];
  const table = renderDeliverablesTable(deliverables);
  const confidenceLine =
    typeof draft.confidence === "number"
      ? `*Interview confidence: ${draft.confidence.toFixed(2)}*`
      : null;

  const parts = [`## Phase ${label} — ${draft.name}`, ""];
  if (draft.description) {
    parts.push(draft.description, "");
  }
  parts.push(gateLine, "");
  if (table) {
    parts.push(table, "");
  }
  if (confidenceLine) {
    parts.push(confidenceLine, "");
  }
  return parts.join("\n");
}

function renderDeliverablesTable(deliverables) {
  if (!deliverables.length) return "";
  const header = "| Deliverable | File(s) | Ralph-able? | Verifier |";
  const sep = "|---|---|---|---|";
  const rows = deliverables.map(
    (d) =>
      `| ${escapeCell(d.name)} | ${escapeCell(d.files ?? "—")} | ${
        d.ralph_able ? "yes" : "no"
      } | ${escapeCell(d.verifier ?? "—")} |`,
  );
  return [header, sep, ...rows].join("\n");
}

function escapeCell(s) {
  return String(s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function yamlQuote(s) {
  if (typeof s !== "string") return JSON.stringify(s);
  if (/^[A-Za-z0-9_./-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

function deriveProjectName(events, paths) {
  for (const e of events) {
    if (e?.event_type === "project_initialized" && typeof e?.extra?.target_dir === "string") {
      return pathBaseName(e.extra.target_dir);
    }
  }
  return pathBaseName(paths.workspace);
}

function pathBaseName(p) {
  return String(p).replace(/\/+$/, "").split("/").pop() || "project";
}

// ---------- helpers -------------------------------------------------

function truncate(s, cap) {
  const str = String(s);
  if (Buffer.byteLength(str, "utf8") <= cap) return str;
  // Byte-safe truncation: shrink until under cap.
  let out = str;
  while (Buffer.byteLength(out, "utf8") > cap && out.length > 1) {
    out = out.slice(0, -1);
  }
  return out + "…";
}

function requireActive(paths) {
  const events = readEvents(paths.stateFile);
  const status = interviewStatus(events);
  if (status.state !== "in_progress") {
    const err = new Error(
      `no active interview in this workspace (state: ${status.state}). ` +
        `Run 'interview.mjs start --goal ...' first.`,
    );
    err.code = "EINT_NO_INTERVIEW";
    throw err;
  }
}

function refuse(msg) {
  process.stderr.write(`ERROR: ${msg}\n`);
  return EXIT_REFUSED;
}

function usageErr(msg) {
  process.stderr.write(`ERROR: ${msg}\n\n${usage()}\n`);
  return EXIT_USAGE;
}

function validationFail(issues) {
  process.stderr.write(`ERROR: interview incomplete — cannot write PLAN.md:\n`);
  for (const i of issues) process.stderr.write(`  - ${i}\n`);
  process.stderr.write(
    `\nEvery phase needs a machine-verifiable gate before the interview can close. ` +
      `Fix the issues above (re-draft phases, add verifiers, run probes for low-confidence gates) ` +
      `and rerun 'interview.mjs complete'. If the project genuinely cannot be decomposed ` +
      `into machine-verifiable phases upfront, run 'interview.mjs abandon --reason ...' and ` +
      `use a different tool.\n`,
  );
  return EXIT_VALIDATION;
}

// ---------- entry ---------------------------------------------------

export async function runInterview({ argv } = {}) {
  let flags;
  try {
    flags = parseFlags(argv);
  } catch (e) {
    return usageErr(e.message);
  }
  if (flags.help) {
    process.stdout.write(usage() + "\n");
    return EXIT_OK;
  }
  const sub = flags._positional[0];
  if (!sub) return usageErr(`subcommand required`);
  const workspaceRoot = workspaceFrom(flags);
  const paths = { ...resolvePaths(workspaceRoot), workspace: workspaceRoot };
  mkdirSync(paths.stateDir, { recursive: true });

  try {
    switch (sub) {
      case "start":
        return cmdStart(flags, paths);
      case "question":
        return cmdQuestion(flags, paths);
      case "answer":
        return cmdAnswer(flags, paths);
      case "draft-phase":
        return cmdDraftPhase(flags, paths);
      case "probe":
        return cmdProbe(flags, paths);
      case "complete":
        return cmdComplete(flags, paths);
      case "abandon":
        return cmdAbandon(flags, paths);
      case "skip":
        return cmdSkip(flags, paths);
      case "resume":
        return cmdResume(flags, paths);
      default:
        return usageErr(`unknown subcommand: ${sub}`);
    }
  } catch (e) {
    if (e?.code === "EINT_USAGE") return usageErr(e.message);
    if (e?.code === "EINT_NO_INTERVIEW") return refuse(e.message);
    throw e;
  }
}

// Exported for tests.
export {
  interviewStatus,
  foldDraftPhases,
  countConfirmedProbes,
  listQuestions,
  nextQuestionId,
  renderPlanMd,
  renderPhaseSection,
  resolveDeliverables,
  DEFAULT_MIN_CONFIDENCE,
  PHASE as INTERVIEW_PHASE,
  OWNER as INTERVIEW_OWNER,
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const code = await runInterview({ argv: process.argv.slice(2) });
  process.exit(code);
}
