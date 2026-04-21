import { readFileSync } from "node:fs";
import { appendEvent, readEvents } from "./state-log.mjs";

// Cross-ledger correlation between flowforge's STATE.jsonl and cowork's
// ledger.jsonl. Flowforge mints a `cross_ref_id` (the "trace id") BEFORE
// dispatching via cowork's MCP tool. Cowork runs asynchronously and, on
// completion, writes a `codex_dispatch_complete` row to ITS own ledger
// carrying `extra.job_id`. Flowforge later calls `attachCoworkId` to append
// a `crossref_attached` event pinning the two IDs together.
//
// Convention: the "cowork_dispatch_id" threaded through this module is the
// value cowork publishes at `extra.job_id` on `codex_dispatch_complete`
// entries — that is the identifier the cowork MCP server returns on
// dispatch, and the only stable handle into cowork's ledger.
//
// Invariant 1 — immutable at mint time: `cross_ref_id` is authoritative
// from the moment `crossref_minted` is appended. Subsequent state changes
// (attachment, cancellation, recovery) are represented only by additional
// append-only events keyed by the same `cross_ref_id`. Existing ledger
// bytes are never rewritten. Matches distributed-tracing practice
// (OpenTelemetry/Zipkin/W3C trace-context): a span cannot be mutated once
// emitted, so causal edges are expressed as new spans referencing the
// original trace_id.
//
// Invariant 2 — explicit-ID resolution only: pairing a `cross_ref_id` to a
// `cowork_dispatch_id` is done exclusively via `crossref_attached` events.
// No fuzzy match, no timestamp proximity, no owner-based join. If either
// half is missing, resolve returns a typed error rather than guessing.
// Multiple attach events for the same `cross_ref_id` indicate caller
// misuse; we don't merge silently — the most recent binding is used.
//
// Invariant 3 — attach-requires-mint: `attachCoworkId` refuses to append
// a `crossref_attached` event unless a matching `crossref_minted` row is
// already on the flowforge ledger. This preserves invariant 1 in practice:
// without this check, an attach-before-mint interleaving (bad ordering in
// a caller, or a concurrent writer reading a stale snapshot) would pin a
// `phase="unknown"` stub that later resolve calls would accept as the
// primary flowforge record, masking the ordering violation forever.
//
// CONTRACT: `auditor_verdict` events land via `persistVerdict()`. Direct
// `appendEvent()` with event_type="auditor_verdict" is an anti-pattern
// and will cause integration-test failure: persistVerdict runs
// validateVerdict first, which enforces the required-pairing rule
// (`cross_ref_id` + `codex_dispatch_id` on every pass verdict). Bypassing
// it shifts enforcement back to social discipline — the exact failure
// mode this Phase C fix-loop is closing. See skills/auditor/SKILL.md and
// cowork.md Rule 4b (blind-review-is-primary-safety-net).

const CROSSREF_EVENT_PREFIX = "crossref_";
// Expected shape of flowforge_id produced by mintCrossRef:
// base36 millisecond timestamp + "-" + 6-char base36 random suffix.
// Keep this regex in sync with base36Random() + mintCrossRef() below.
const FLOWFORGE_ID_RE = /^[a-z0-9]+-[a-z0-9]{6}$/;
const SUPPORTED_COWORK_SCHEMA_VERSIONS = new Set([1]);

function base36Random(lenChars) {
  // Why Math.random over crypto: at 36^6 = 2.18e9 suffix space per
  // same-millisecond bucket, expected collisions at 1M mints/day are
  // ~1e-3/year — acceptable for plugin scale. A collision's blast radius
  // is total cross-link aliasing for the two unlucky traces, not broader
  // corruption. crypto.randomBytes is a zero-cost upgrade if collision
  // impact later matters; keep the ID format stable either way.
  let out = "";
  while (out.length < lenChars) {
    out += Math.random().toString(36).slice(2);
  }
  return out.slice(0, lenChars);
}

export function mintCrossRef({ phase, event_type, caller } = {}) {
  if (!phase || typeof phase !== "string") {
    throw new Error("mintCrossRef: phase is required and must be a non-empty string");
  }
  if (!event_type || typeof event_type !== "string") {
    throw new Error("mintCrossRef: event_type is required and must be a non-empty string");
  }
  if (!caller || typeof caller !== "string") {
    throw new Error("mintCrossRef: caller is required and must be a non-empty string");
  }

  const ts = Date.now().toString(36);
  const rand = base36Random(6);
  const flowforge_id = `${ts}-${rand}`;

  return {
    flowforge_id,
    cowork_id: null,
    phase,
    event_type,
    caller,
  };
}

export function attachCoworkId(stateFile, flowforge_id, cowork_dispatch_id) {
  if (!stateFile || typeof stateFile !== "string") {
    throw new Error("attachCoworkId: stateFile path is required");
  }
  if (!flowforge_id || typeof flowforge_id !== "string") {
    throw new Error("attachCoworkId: flowforge_id is required and must be a non-empty string");
  }
  // Strict link discipline: reject null/empty/non-string cowork_dispatch_id.
  // A falsy cowork id would create a pairing row that resolves to nothing
  // useful; better to reject at the attach site.
  if (typeof cowork_dispatch_id !== "string" || cowork_dispatch_id.length === 0) {
    throw new Error(
      "attachCoworkId: cowork_dispatch_id must be a non-empty string " +
        "(the value from cowork's extra.job_id on codex_dispatch_complete)",
    );
  }

  // Invariant 3: the mint event MUST already be on the ledger. Without
  // this guard, a caller that dispatches out-of-order (or a concurrent
  // writer observing a stale snapshot) could pin a `phase="unknown"` stub
  // that masks the ordering violation — resolve would then accept the
  // attach row as the primary flowforge record and report success for a
  // link that was never properly minted.
  const mintEvent = findMintEvent(stateFile, flowforge_id);
  if (!mintEvent) {
    throw new Error(
      `attachCoworkId: no crossref_minted event found for flowforge_id=${flowforge_id}. ` +
        "Mint must be persisted via appendMintEvent before attach — see invariant 3.",
    );
  }
  const phase = mintEvent.phase;
  const owner = mintEvent.extra?.caller || mintEvent.owner || "cross-ref";

  return appendEvent(stateFile, {
    phase,
    event_type: "crossref_attached",
    owner,
    extra: {
      flowforge_id,
      cowork_id: cowork_dispatch_id,
    },
  });
}

export function resolveCrossRef(stateFile, coworkLedgerPath, crossref_id) {
  if (!stateFile || typeof stateFile !== "string") {
    throw new Error("resolveCrossRef: stateFile path is required");
  }
  if (!coworkLedgerPath || typeof coworkLedgerPath !== "string") {
    throw new Error("resolveCrossRef: coworkLedgerPath is required");
  }
  if (!crossref_id || typeof crossref_id !== "string") {
    throw new Error("resolveCrossRef: crossref_id is required and must be a non-empty string");
  }

  // Single read of flowforge ledger per resolve (avoids inconsistent
  // snapshots and halves I/O for the common hot path).
  const flowforgeEvents = safeReadEvents(stateFile);

  const mintEvent = findMintEventIn(flowforgeEvents, crossref_id);
  if (!mintEvent) {
    // Invariant 1: the authoritative flowforge record is the `crossref_minted`
    // row. An attach-only record (orphan) is not a valid flowforge side.
    return { error: "missing_flowforge" };
  }

  const cowork_id = extractCoworkIdFrom(flowforgeEvents, crossref_id);
  if (!cowork_id) {
    return { error: "missing_cowork" };
  }

  const coworkLookup = findCoworkEvent(coworkLedgerPath, cowork_id);
  if (coworkLookup.error) {
    return { error: coworkLookup.error };
  }
  if (!coworkLookup.event) {
    return { error: "missing_cowork" };
  }

  return { flowforge_event: mintEvent, cowork_event: coworkLookup.event };
}

function findMintEvent(stateFile, flowforge_id) {
  return findMintEventIn(safeReadEvents(stateFile), flowforge_id);
}

function findMintEventIn(events, flowforge_id) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.event_type === "crossref_minted" && e?.extra?.flowforge_id === flowforge_id) {
      return e;
    }
  }
  return null;
}

function extractCoworkIdFrom(events, crossref_id) {
  // Latest-attach-wins: invariant 2 prohibits silent merging, but operator
  // errors can still produce multiples; choose the most recent attach so
  // resolve is deterministic rather than order-sensitive to file layout.
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (
      e?.event_type === "crossref_attached" &&
      e?.extra?.flowforge_id === crossref_id &&
      typeof e?.extra?.cowork_id === "string" &&
      e.extra.cowork_id.length > 0
    ) {
      return e.extra.cowork_id;
    }
  }
  return null;
}

function safeReadEvents(stateFile) {
  try {
    return readEvents(stateFile);
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
}

function findCoworkEvent(coworkLedgerPath, cowork_dispatch_id) {
  // Cowork's ledger format (from cowork/scripts/codex-companion.mjs):
  //   { schema_version, timestamp, flow_id, phase, owner, extra: { job_id, ... } }
  // `codex_dispatch_complete` rows carry `extra.job_id`. Tail-first scan —
  // dispatches are typically read shortly after they land.
  //
  // Schema-drift guard: cowork has shipped breaking 1.x changes before.
  // If a row carries an unsupported schema_version, surface that as a
  // typed error rather than silently returning `missing_cowork`, which
  // would send an operator debugging the wrong system.
  let raw;
  try {
    raw = readFileSync(coworkLedgerPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { event: null };
    throw err;
  }
  if (!raw) return { event: null };
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const lines = raw.split("\n");
  let sawUnsupportedSchema = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    if (parsed.phase !== "codex_dispatch_complete") continue;
    const schemaVersion = parsed.schema_version;
    if (
      typeof schemaVersion === "number" &&
      !SUPPORTED_COWORK_SCHEMA_VERSIONS.has(schemaVersion)
    ) {
      sawUnsupportedSchema = true;
      continue;
    }
    const jobId = parsed.extra?.job_id;
    if (jobId === cowork_dispatch_id) return { event: parsed };
  }
  if (sawUnsupportedSchema) return { error: "unsupported_cowork_schema" };
  return { event: null };
}

export function appendMintEvent(stateFile, crossref) {
  // Optional helper: most callers mint then immediately append a
  // `crossref_minted` event so the ID is durable before any side effect.
  // Kept separate from mintCrossRef to let callers choose when (and
  // whether) to persist — some code paths mint speculatively.
  if (!crossref || typeof crossref !== "object") {
    throw new Error("appendMintEvent: crossref record is required");
  }
  const { flowforge_id, phase, event_type, caller } = crossref;
  if (!flowforge_id || !phase || !event_type || !caller) {
    throw new Error("appendMintEvent: crossref is missing required fields");
  }
  return appendEvent(stateFile, {
    phase,
    event_type: "crossref_minted",
    owner: caller,
    extra: {
      flowforge_id,
      target_event_type: event_type,
      caller,
    },
  });
}

export class VerdictValidationError extends Error {
  constructor(message, { field, verdict } = {}) {
    super(message);
    this.name = "VerdictValidationError";
    this.code = "verdict_invalid";
    if (field) this.field = field;
    if (verdict) this.verdict_excerpt = { verdict: verdict.verdict, phase: verdict.phase };
  }
}

// Validate an auditor verdict before it lands on STATE.jsonl. Enforces:
//   (a) pass verdicts MUST carry non-empty `cross_ref_id` and
//       `codex_dispatch_id` — the cross-vendor provenance that
//       resolve/resume/diagnose rely on. Block verdicts may omit these
//       (the blind review may never have run — no advancement happens
//       from a block, so no provenance to pin).
//   (b) `cross_ref_id` (when present) must look like a mintCrossRef output.
//       We check shape, not cross-ref-ledger membership — the ledger check
//       is the orchestrator's job after persist. Shape check catches
//       typo/copy-paste errors at the auditor boundary.
//   (c) `verdict`, `phase`, `gate_name` must be present and non-empty.
//   (d) pass verdicts MUST be self-consistent with the gate + blind-review
//       signals: `gate_exit_code` (if present) must be 0, and
//       `codex_blocker_count` (if present) must be 0.
//       A "pass" with a failing gate or blind-review blockers is a
//       protocol violation — advance.mjs would otherwise transition on
//       contradictory data. Values left null/undefined pass-through, so
//       callers that genuinely don't have a gate context can still emit
//       a pass (rare path; typically the orchestrator runs the gate
//       before the auditor and always populates these).
//   (e) `codex_high_count` on a pass verdict MAY be > 0 iff the verdict
//       carries a `deferred` array that explicitly documents every HIGH
//       being carry-forwarded (length === codex_high_count, each entry
//       names finding_id + severity="HIGH" + rationale). This matches the
//       Phase A "Carry-forward" precedent (skills/auditor/SKILL.md §3)
//       that explicitly permits deferring HIGH/MEDIUM with documented
//       notes. Without a matching `deferred` array, HIGH findings still
//       block — silent HIGH-count drift on pass verdicts is rejected.
//
// Throws VerdictValidationError on failure (hard signal for orchestrator
// + init-builder's advance.mjs integration). Returns the verdict
// object unchanged on success so callers can chain.
export function validateVerdict(verdict) {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    throw new VerdictValidationError(
      "validateVerdict: verdict must be a plain object",
      { field: "<root>" },
    );
  }
  const {
    verdict: status,
    phase,
    gate_name,
    cross_ref_id,
    codex_dispatch_id,
    gate_exit_code,
    codex_blocker_count,
    codex_high_count,
  } = verdict;

  if (status !== "pass" && status !== "block") {
    throw new VerdictValidationError(
      `validateVerdict: verdict.verdict must be "pass" or "block", got ${JSON.stringify(status)}`,
      { field: "verdict", verdict },
    );
  }
  if (!phase || typeof phase !== "string") {
    throw new VerdictValidationError(
      "validateVerdict: verdict.phase is required and must be a non-empty string",
      { field: "phase", verdict },
    );
  }
  if (!gate_name || typeof gate_name !== "string") {
    throw new VerdictValidationError(
      "validateVerdict: verdict.gate_name is required and must be a non-empty string",
      { field: "gate_name", verdict },
    );
  }

  if (status === "pass") {
    if (typeof cross_ref_id !== "string" || cross_ref_id.length === 0) {
      throw new VerdictValidationError(
        "validateVerdict: pass verdicts require non-empty cross_ref_id. " +
          "Mint via scripts/lib/cross-ref.mjs#mintCrossRef before commissioning the blind review. " +
          "See cowork.md Rule 4b + skills/auditor/SKILL.md section 3.",
        { field: "cross_ref_id", verdict },
      );
    }
    if (!FLOWFORGE_ID_RE.test(cross_ref_id)) {
      throw new VerdictValidationError(
        `validateVerdict: pass verdicts require cross_ref_id to match mintCrossRef shape (ts-rand6); got ${JSON.stringify(cross_ref_id)}`,
        { field: "cross_ref_id", verdict },
      );
    }
    if (typeof codex_dispatch_id !== "string" || codex_dispatch_id.length === 0) {
      throw new VerdictValidationError(
        "validateVerdict: pass verdicts require non-empty codex_dispatch_id " +
          "(the job_id from mcp__plugin_cowork_codex__codex_task). " +
          "See cowork.md Rule 4b + skills/auditor/SKILL.md section 3.",
        { field: "codex_dispatch_id", verdict },
      );
    }
    // Self-consistency: a pass can't coexist with a failing gate or
    // blind-review blockers. null/undefined pass through (the orchestrator
    // may not always populate these on edge paths), but if the field is
    // present it must agree with the pass claim.
    if (gate_exit_code != null && gate_exit_code !== 0) {
      throw new VerdictValidationError(
        `validateVerdict: pass verdicts require gate_exit_code=0, got ${JSON.stringify(gate_exit_code)}`,
        { field: "gate_exit_code", verdict },
      );
    }
    if (codex_blocker_count != null && codex_blocker_count > 0) {
      throw new VerdictValidationError(
        `validateVerdict: pass verdicts require codex_blocker_count=0, got ${JSON.stringify(codex_blocker_count)}. ` +
          "Blind-review BLOCKER findings must be fixed before advancing.",
        { field: "codex_blocker_count", verdict },
      );
    }
    // `deferred` on a zero-HIGH pass is a protocol violation: the array is
    // defined to be an accounting of carry-forwarded HIGH debt, so a
    // non-empty deferred on a codex_high_count=0 pass either (a) silently
    // manufactures debt that wasn't in the blind review or (b) signals the
    // auditor lost track of its own counts. Either way, the verdict is
    // malformed. The symmetric check lives outside the `>0` branch so the
    // rule is enforced regardless of the count path.
    if (
      (codex_high_count == null || codex_high_count === 0) &&
      verdict.deferred !== undefined &&
      verdict.deferred !== null
    ) {
      if (!Array.isArray(verdict.deferred) || verdict.deferred.length > 0) {
        throw new VerdictValidationError(
          `validateVerdict: pass verdict with codex_high_count=${JSON.stringify(codex_high_count)} must have deferred=null or omitted; got ${JSON.stringify(verdict.deferred).slice(0, 120)}. ` +
            "A non-empty deferred with zero HIGHs is a protocol violation (no debt to carry).",
          { field: "deferred", verdict },
        );
      }
    }

    if (codex_high_count != null && codex_high_count > 0) {
      const deferred = verdict.deferred;
      if (!Array.isArray(deferred)) {
        throw new VerdictValidationError(
          `validateVerdict: pass verdicts with codex_high_count=${JSON.stringify(codex_high_count)} require a verdict.deferred array carry-forwarding each HIGH finding. ` +
            "See skills/auditor/SKILL.md §3 'What a pass requires' — HIGH findings must be either resolved or explicitly deferred with a rationale.",
          { field: "deferred", verdict },
        );
      }
      if (deferred.length !== codex_high_count) {
        throw new VerdictValidationError(
          `validateVerdict: verdict.deferred.length (${deferred.length}) must equal codex_high_count (${codex_high_count}). ` +
            "Every HIGH finding reported by the blind review must be named in the deferred array.",
          { field: "deferred", verdict },
        );
      }
      const seenIds = new Set();
      for (let i = 0; i < deferred.length; i += 1) {
        const entry = deferred[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new VerdictValidationError(
            `validateVerdict: verdict.deferred[${i}] must be a plain object with { finding_id, severity, rationale }`,
            { field: `deferred[${i}]`, verdict },
          );
        }
        if (typeof entry.finding_id !== "string" || entry.finding_id.length === 0) {
          throw new VerdictValidationError(
            `validateVerdict: verdict.deferred[${i}].finding_id is required and must be a non-empty string`,
            { field: `deferred[${i}].finding_id`, verdict },
          );
        }
        // Uniqueness: duplicate IDs let an auditor pretend two HIGHs are
        // deferred when only one is. Adversarial review flagged the count-
        // only enforcement as an under-reporting vector; close it here.
        if (seenIds.has(entry.finding_id)) {
          throw new VerdictValidationError(
            `validateVerdict: verdict.deferred[${i}].finding_id=${JSON.stringify(entry.finding_id)} is duplicated. ` +
              "Every deferred finding must have a unique ID — repeats would under-report HIGH debt.",
            { field: `deferred[${i}].finding_id`, verdict },
          );
        }
        seenIds.add(entry.finding_id);
        // Strict: only HIGH may appear in `deferred`. MEDIUM belongs in the
        // blind-review artifact, not the count-accountable array. The
        // earlier permissive rule created a doc/code split where the skill
        // claimed MEDIUM entries were allowed but the length check rejected
        // any shape that used them — adversarial review correctly flagged
        // that as a protocol inconsistency.
        if (entry.severity !== "HIGH") {
          throw new VerdictValidationError(
            `validateVerdict: verdict.deferred[${i}].severity must be "HIGH", got ${JSON.stringify(entry.severity)}. ` +
              "The deferred array carries HIGH debt only — MEDIUM findings live in the blind-review artifact, BLOCKER must be fixed.",
            { field: `deferred[${i}].severity`, verdict },
          );
        }
        if (typeof entry.rationale !== "string" || entry.rationale.length === 0) {
          throw new VerdictValidationError(
            `validateVerdict: verdict.deferred[${i}].rationale is required and must be a non-empty string — ` +
              "document why this HIGH is safe to defer so diagnose/resume can surface it later.",
            { field: `deferred[${i}].rationale`, verdict },
          );
        }
      }
      // With `length === codex_high_count` enforced earlier and severity
      // restricted to "HIGH" above, the HIGH-count invariant falls out
      // naturally — no separate filter check needed.
    }
  }

  return verdict;
}

// Persist an `auditor_verdict` event to flowforge STATE.jsonl.
//
// Order of operations matters: validation runs BEFORE the append so an
// invalid verdict never leaves a partial row on the ledger. state-log's
// appendEvent is a single-syscall atomic write; if it throws, no bytes
// land. There is therefore no intermediate state that could leak to
// resolve/resume if validation fails after write — validation comes
// first by construction, not by rollback.
export function persistVerdict(stateFile, verdict) {
  if (!stateFile || typeof stateFile !== "string") {
    throw new Error("persistVerdict: stateFile path is required");
  }
  validateVerdict(verdict);

  const {
    verdict: status,
    phase,
    gate_name,
    gate_exit_code,
    codex_blocker_count,
    codex_high_count,
    codex_dispatch_id,
    cross_ref_id,
    codex_artifact_path,
    deliverables_covered,
    deliverables_missing,
    remediation,
    deferred,
  } = verdict;

  // The 4KB ledger-line ceiling is enforced by state-log.mjs. We pass
  // only the verdict's structural fields; review_full_text is persisted
  // separately by the orchestrator as an artifact file (see SKILL.md
  // section 3 step 4) and is NOT included here.
  const extra = {
    gate_name,
    gate_exit_code: gate_exit_code ?? null,
    codex_blocker_count: codex_blocker_count ?? null,
    codex_high_count: codex_high_count ?? null,
    codex_dispatch_id: codex_dispatch_id ?? null,
    cross_ref_id: cross_ref_id ?? null,
    codex_artifact_path: codex_artifact_path ?? null,
    deliverables_covered: deliverables_covered ?? null,
    deliverables_missing: deliverables_missing ?? null,
    remediation: remediation ?? null,
    deferred: deferred ?? null,
    status,
  };

  return appendEvent(stateFile, {
    phase,
    event_type: "auditor_verdict",
    owner: "auditor",
    extra,
  });
}
