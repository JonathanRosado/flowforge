#!/usr/bin/env node
// flowforge budget — per-phase cost rollup.
//
// Reads flowforge's STATE.jsonl and cowork's ledger.jsonl, joins them via
// crossref_attached events, and rolls up Codex token usage per flowforge
// phase. Claude-side tokens are not persisted to either ledger (see
// codex-companion.mjs's budget header) so the "claude_tokens" column is
// always N/A today — emitting the column keeps the contract ready for when
// upstream ships Claude-side usage tracking.
//
// Join model:
//   1. flowforge events with `event_type === "crossref_attached"` carry
//      `extra.flowforge_id` and `extra.cowork_id`.
//   2. cowork `codex_dispatch_complete` rows are keyed by `extra.job_id`
//      (== cowork_id). Those carry `extra.token_usage.{total,input,output,reasoning,cached}`.
//   3. We pair each attached event with the matching cowork dispatch and
//      then pivot by the flowforge phase recorded on the crossref_minted
//      event for the same flowforge_id.
//
// If the cowork ledger is missing or empty, budget still runs: it reports
// flowforge-side counts (dispatches attempted) but leaves codex_tokens=0
// with a caveat row. This degradation matches "flowforge degrades
// gracefully when cowork isn't installed" (PLAN.md §Composition).

import { homedir } from "node:os";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolvePaths } from "./lib/paths.mjs";
import { readEvents } from "./lib/state-log.mjs";

export const BUDGET_SCHEMA_VERSION = 1;

const EXIT_OK = 0;
const EXIT_USAGE = 2;

// ---------------------------------------------------------------------------
// Cowork ledger resolution (mirrors codex-companion.mjs's resolveCoworkPaths).
// ---------------------------------------------------------------------------

export function resolveCoworkLedgerPath(workspaceRoot) {
  const envOverride = process.env.COWORK_STATE_DIR;
  let coworkDir;
  if (envOverride && envOverride.trim()) {
    const raw = envOverride.trim();
    coworkDir = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(raw);
  } else {
    coworkDir = join(workspaceRoot, ".cowork");
  }
  return join(coworkDir, "ledger.jsonl");
}

function readCoworkLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return [];
  let raw;
  try {
    raw = readFileSync(ledgerPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  if (!raw) return [];
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch {
      // Skip malformed lines rather than exploding — matches state-log's
      // readEvents tolerance for torn tails.
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Join + rollup (pure).
// ---------------------------------------------------------------------------

// Build a map of cowork dispatch id -> dispatch_complete entry for O(1) lookup.
function indexCoworkDispatches(coworkEntries) {
  const byId = new Map();
  for (const e of coworkEntries) {
    if (e.phase !== "codex_dispatch_complete") continue;
    const jobId = e.extra?.job_id;
    if (!jobId) continue;
    byId.set(jobId, e);
  }
  return byId;
}

// Pull the latest crossref_attached pairing per flowforge_id (latest wins —
// matches cross-ref.mjs's resolve semantics).
function latestAttachByFlowforgeId(flowforgeEvents) {
  const map = new Map(); // flowforge_id -> attach event
  for (const e of flowforgeEvents) {
    if (e?.event_type !== "crossref_attached") continue;
    const fid = e.extra?.flowforge_id;
    if (!fid) continue;
    map.set(fid, e); // later overwrites earlier — flowforge events are chronological
  }
  return map;
}

// Earliest crossref_minted per flowforge_id — the phase of the mint is the
// canonical phase we attribute the spend to.
function mintByFlowforgeId(flowforgeEvents) {
  const map = new Map();
  for (const e of flowforgeEvents) {
    if (e?.event_type !== "crossref_minted") continue;
    const fid = e.extra?.flowforge_id;
    if (!fid) continue;
    if (!map.has(fid)) map.set(fid, e);
  }
  return map;
}

export function computeBudget({ flowforgeEvents, coworkEntries, sinceMs = null, now = Date.now() }) {
  const mintMap = mintByFlowforgeId(flowforgeEvents);
  const attachMap = latestAttachByFlowforgeId(flowforgeEvents);
  const dispatchMap = indexCoworkDispatches(coworkEntries);

  // Per-phase buckets. Phase attribution comes from the mint event, not the
  // attach event — mint is recorded at dispatch time and can't drift.
  const perPhase = new Map();
  const ensure = (phase) => {
    if (!perPhase.has(phase)) {
      perPhase.set(phase, {
        phase,
        codex_tokens: 0,
        claude_tokens: null,
        dispatches: 0,
        cross_refs_attached: 0,
        cross_refs_orphan: 0,
        earliest: null,
        latest: null,
      });
    }
    return perPhase.get(phase);
  };

  let totalCodexTokens = 0;
  let totalDispatches = 0;
  let totalOrphans = 0;
  let cwLedgerMissingMatches = 0;

  for (const [flowforgeId, mintEvent] of mintMap) {
    const phase = mintEvent.phase;
    const attach = attachMap.get(flowforgeId);

    // --since-hours discipline: when the window is set, the mint-and-attach
    // pair only counts toward the per-phase/total dispatch counter if its
    // attached cowork dispatch falls within the window. Unattached mints
    // don't get a dispatch timestamp to check, so we conservatively include
    // them in the orphan bucket only (they carry no spend either way).
    let windowedDispatch = null;
    if (attach?.extra?.cowork_id) {
      const d = dispatchMap.get(attach.extra.cowork_id);
      if (d) {
        if (sinceMs == null) {
          windowedDispatch = d;
        } else {
          const ts = Date.parse(d.timestamp ?? "");
          if (Number.isFinite(ts) && ts >= sinceMs) windowedDispatch = d;
        }
      }
    }

    // When --since-hours is set, EXCLUDE pairs with a dispatch outside the
    // window from per-phase/total dispatch counts. Unattached pairs always
    // count toward orphans regardless of window (orphan is a bookkeeping
    // state, not a spend event).
    const countsInWindow = sinceMs == null || windowedDispatch != null;

    if (countsInWindow) {
      const bucket = ensure(phase);
      bucket.dispatches += 1;
      totalDispatches += 1;

      if (!attach) {
        bucket.cross_refs_orphan += 1;
        totalOrphans += 1;
      } else if (!attach.extra?.cowork_id) {
        bucket.cross_refs_orphan += 1;
        totalOrphans += 1;
      } else {
        bucket.cross_refs_attached += 1;
        if (!windowedDispatch) {
          // The attach targeted a cowork_id that doesn't exist in the
          // cowork ledger we could read — typically means cowork's ledger
          // was rotated, a different COWORK_STATE_DIR was in effect, or the
          // dispatch never completed. Surface this separately from orphans.
          cwLedgerMissingMatches += 1;
        } else {
          const tokens = windowedDispatch.extra?.token_usage?.total;
          if (typeof tokens === "number" && Number.isFinite(tokens)) {
            bucket.codex_tokens += tokens;
            totalCodexTokens += tokens;
          }
          const ts = windowedDispatch.timestamp;
          if (ts) {
            if (!bucket.earliest || ts < bucket.earliest) bucket.earliest = ts;
            if (!bucket.latest || ts > bucket.latest) bucket.latest = ts;
          }
        }
      }
    }
  }

  // Duration (earliest → latest per phase, ms). Null when phase has <2 data points.
  for (const bucket of perPhase.values()) {
    if (bucket.earliest && bucket.latest && bucket.earliest !== bucket.latest) {
      bucket.duration_ms = Date.parse(bucket.latest) - Date.parse(bucket.earliest);
    } else {
      bucket.duration_ms = null;
    }
  }

  // Stable order: phase-alpha.
  const rows = Array.from(perPhase.values()).sort((a, b) => a.phase.localeCompare(b.phase));

  const caveats = [];
  if (coworkEntries.length === 0) {
    caveats.push("cowork ledger missing or empty — codex_tokens reflect only flowforge-side mint counts (always 0).");
  }
  if (totalOrphans > 0) {
    caveats.push(`${totalOrphans} flowforge mint(s) without a paired cowork dispatch — those mints are not counted toward codex_tokens.`);
  }
  if (cwLedgerMissingMatches > 0) {
    caveats.push(
      `${cwLedgerMissingMatches} attached cross-ref(s) reference a cowork_id with no matching dispatch in the resolved cowork ledger — spend under-counted. Verify COWORK_STATE_DIR points at the correct ledger.`,
    );
  }
  caveats.push("claude_tokens is currently N/A: neither ledger records Claude-side usage.");

  return {
    rows,
    totals: {
      phases: rows.length,
      dispatches: totalDispatches,
      codex_tokens: totalCodexTokens,
      claude_tokens: null,
      orphan_mints: totalOrphans,
    },
    caveats,
  };
}

// ---------------------------------------------------------------------------
// File-backed entry point.
// ---------------------------------------------------------------------------

export function runBudgetFromFile({ workspaceRoot, phaseFilter = null, sinceHours = null, now = Date.now() }) {
  const paths = resolvePaths(workspaceRoot);
  let flowforgeEvents = [];
  try {
    flowforgeEvents = readEvents(paths.stateFile);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  const coworkLedgerPath = resolveCoworkLedgerPath(workspaceRoot);
  const coworkEntries = readCoworkLedger(coworkLedgerPath);
  const sinceMs = sinceHours != null ? now - sinceHours * 3600 * 1000 : null;

  const budget = computeBudget({ flowforgeEvents, coworkEntries, sinceMs, now });

  if (phaseFilter) {
    const unfilteredTotals = budget.totals;
    budget.rows = budget.rows.filter((r) => r.phase === phaseFilter);
    // Recompute totals so the header matches what's actually rendered —
    // a --phase rollup that shows all-phase totals is misleading.
    const codex = budget.rows.reduce((a, r) => a + (r.codex_tokens || 0), 0);
    const dispatches = budget.rows.reduce((a, r) => a + (r.dispatches || 0), 0);
    const orphans = budget.rows.reduce((a, r) => a + (r.cross_refs_orphan || 0), 0);
    budget.totals = {
      phases: budget.rows.length,
      dispatches,
      codex_tokens: codex,
      claude_tokens: null,
      orphan_mints: orphans,
    };
    budget.unfiltered_totals = unfilteredTotals;
    if (budget.rows.length === 0) {
      budget.caveats = [...budget.caveats, `no rows matched --phase=${phaseFilter}`];
    }
  }

  return {
    ...budget,
    state_file: paths.stateFile,
    cowork_ledger: coworkLedgerPath,
    since_hours: sinceHours,
    phase_filter: phaseFilter,
  };
}

// ---------------------------------------------------------------------------
// Rendering.
// ---------------------------------------------------------------------------

function formatTokens(n) {
  if (n == null) return "N/A";
  return n.toLocaleString();
}

function formatDuration(ms) {
  if (ms == null) return "-";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

export function renderBudget(budget) {
  const lines = [];
  lines.push(
    `Budget — ${budget.totals.phases} phase(s), ${budget.totals.dispatches} dispatch(es), ${formatTokens(budget.totals.codex_tokens)} codex tokens.`,
  );
  lines.push(`State file: ${budget.state_file}`);
  lines.push(`Cowork ledger: ${budget.cowork_ledger}`);
  if (budget.since_hours) lines.push(`Window: last ${budget.since_hours} hour(s)`);
  if (budget.phase_filter) lines.push(`Phase filter: ${budget.phase_filter}`);
  lines.push("");

  if (budget.rows.length === 0) {
    lines.push("(no rows)");
  } else {
    const header =
      ["phase".padEnd(16), "codex_tokens".padEnd(14), "claude_tokens".padEnd(14), "dispatches".padEnd(11), "duration".padEnd(10)].join(" ");
    lines.push(header);
    lines.push("-".repeat(header.length));
    for (const r of budget.rows) {
      lines.push(
        [
          String(r.phase).padEnd(16),
          formatTokens(r.codex_tokens).padEnd(14),
          formatTokens(r.claude_tokens).padEnd(14),
          String(r.dispatches).padEnd(11),
          formatDuration(r.duration_ms).padEnd(10),
        ].join(" "),
      );
    }
  }

  if (budget.caveats.length > 0) {
    lines.push("");
    lines.push("Caveats:");
    for (const c of budget.caveats) lines.push(`  - ${c}`);
  }
  return lines.join("\n") + "\n";
}

export function renderBudgetJson(budget) {
  return {
    schema_version: BUDGET_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    state_file: budget.state_file,
    cowork_ledger: budget.cowork_ledger,
    since_hours: budget.since_hours,
    phase_filter: budget.phase_filter,
    totals: budget.totals,
    rows: budget.rows,
    caveats: budget.caveats,
  };
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function usage() {
  return `Usage: budget.mjs [--phase NAME] [--since-hours H] [--json] [--workspace DIR]

Rolls up Codex token spend by flowforge phase by joining STATE.jsonl
crossref_attached events with cowork's codex_dispatch_complete entries.

Exit codes:
  0  rollup rendered
  2  usage error`;
}

function parseArgs(argv) {
  const out = { phase: null, sinceHours: null, json: false, workspaceRoot: process.cwd(), help: false };
  const requireValue = (flag, i) => {
    if (i >= argv.length) {
      const err = new Error(`${flag} requires a value`);
      err.code = "EBUDGET_USAGE";
      throw err;
    }
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--phase") out.phase = requireValue("--phase", ++i);
    else if (a === "--since-hours") {
      const raw = requireValue("--since-hours", ++i);
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0) {
        const err = new Error(`--since-hours expects a positive number, got ${raw}`);
        err.code = "EBUDGET_USAGE";
        throw err;
      }
      out.sinceHours = v;
    } else if (a === "--json") out.json = true;
    else if (a === "--workspace") out.workspaceRoot = requireValue("--workspace", ++i);
    else if (a === "--help" || a === "-h") out.help = true;
    else {
      const err = new Error(`unknown argument: ${a}`);
      err.code = "EBUDGET_USAGE";
      throw err;
    }
  }
  return out;
}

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
  const budget = runBudgetFromFile({
    workspaceRoot: resolve(args.workspaceRoot),
    phaseFilter: args.phase,
    sinceHours: args.sinceHours,
  });
  if (args.json) {
    process.stdout.write(JSON.stringify(renderBudgetJson(budget), null, 2) + "\n");
  } else {
    process.stdout.write(renderBudget(budget));
  }
  process.exit(EXIT_OK);
}
