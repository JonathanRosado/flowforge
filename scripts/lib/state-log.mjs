import {
  appendFileSync,
  readFileSync,
  openSync,
  readSync,
  closeSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { Buffer } from "node:buffer";

export const LEDGER_LINE_BYTE_CEILING = 4000;
export const SCHEMA_VERSION = 2;

// Why no lock file: on local filesystems a single `write(2)` against a
// descriptor opened with O_APPEND (Linux/macOS) or FILE_APPEND_DATA (Windows)
// repositions to EOF and writes as one atomic step — that's the kernel's job,
// not userland's. Node's `fs.appendFileSync` opens the file with flag "a" and
// emits the payload through libuv's write path. So long as each logical entry
// lands in one successful syscall, parallel writers cannot interleave bytes
// within an entry. A userland lock would only add a failure mode (stale locks
// after a crash) without improving atomicity.
//
// The invariant this module preserves is therefore: "one entry per syscall on
// an append-opened fd." LEDGER_LINE_BYTE_CEILING exists to bound each
// serialized entry so that libuv/kernel short-writes stay vanishingly
// unlikely; it is not a POSIX-backed magic number. POSIX's PIPE_BUF threshold
// applies to pipes/FIFOs, not regular files — do not appeal to it here.
//
// Because a short write remains theoretically possible (e.g. ENOSPC mid-
// write), `readEvents` skips lines that fail to parse rather than crashing,
// so a torn tail never breaks resumption.
//
// Caveat: the single-syscall discipline only holds on local filesystems. NFS
// simulates O_APPEND client-side and may corrupt the ledger under concurrent
// writers — don't point STATE.jsonl at a network mount.

function nowIso() {
  return new Date().toISOString();
}

function serializeEntry(entry) {
  return JSON.stringify(entry) + "\n";
}

export function appendEvent(stateFile, { phase, event_type, owner, extra } = {}) {
  if (!stateFile || typeof stateFile !== "string") {
    throw new Error("appendEvent: stateFile path is required");
  }
  if (!phase || typeof phase !== "string") {
    throw new Error("appendEvent: phase is required and must be a non-empty string");
  }
  if (!event_type || typeof event_type !== "string") {
    throw new Error("appendEvent: event_type is required and must be a non-empty string");
  }
  if (!owner || typeof owner !== "string") {
    throw new Error("appendEvent: owner is required and must be a non-empty string");
  }

  const entry = {
    schema_version: SCHEMA_VERSION,
    timestamp: nowIso(),
    phase,
    event_type,
    owner,
  };
  if (extra !== undefined) {
    if (extra === null || typeof extra !== "object" || Array.isArray(extra)) {
      throw new Error("appendEvent: extra must be a plain object when provided");
    }
    entry.extra = extra;
  }

  const line = serializeEntry(entry);
  const byteLength = Buffer.byteLength(line, "utf8");
  if (byteLength > LEDGER_LINE_BYTE_CEILING) {
    throw new Error(
      `appendEvent: serialized entry is ${byteLength} bytes, exceeds ` +
        `LEDGER_LINE_BYTE_CEILING=${LEDGER_LINE_BYTE_CEILING} ` +
        `(phase=${phase}, event_type=${event_type}). Put bulk payloads in ` +
        `an artifact file and reference the path from extra.`,
    );
  }

  mkdirSync(dirname(stateFile), { recursive: true });

  // Newline-fusion guard: if the file exists and its last byte is not '\n'
  // (e.g. a prior writer was SIGKILLed mid-syscall, or a human edited the
  // file), a raw append would glue the new record onto the previous unterminated
  // tail and corrupt both. Detect and prepend a separator newline. We do this
  // in a single `appendFileSync` call so atomicity still holds for the new
  // record; the stray '\n' only joins the already-torn previous line.
  const payload = needsLeadingNewline(stateFile) ? "\n" + line : line;
  appendFileSync(stateFile, payload, { encoding: "utf8" });
  return entry;
}

function needsLeadingNewline(stateFile) {
  let fd;
  try {
    fd = openSync(stateFile, "r");
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
  try {
    const size = statSync(stateFile).size;
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    readSync(fd, buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

export function readEvents(stateFile) {
  if (!stateFile || typeof stateFile !== "string") {
    throw new Error("readEvents: stateFile path is required");
  }
  let raw;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  if (raw.length === 0) return [];
  // Strip a leading UTF-8 BOM if an external editor added one; the BOM would
  // otherwise make the first line fail JSON.parse and silently disappear.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const lines = raw.split("\n");
  const out = [];
  for (const line of lines) {
    if (line.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    // schema_version back-compat: a legacy v1 record lacked this field but
    // still carried the core fields. Only default to 1 when the line actually
    // looks like a v1 record; otherwise drop the line so malformed garbage
    // doesn't get upgraded into an apparently valid legacy event.
    if (!Object.prototype.hasOwnProperty.call(parsed, "schema_version")) {
      if (!looksLikeLegacyV1(parsed)) continue;
      parsed.schema_version = 1;
      normalizeLegacyV1Shape(parsed);
    }
    out.push(parsed);
  }
  return out;
}

function looksLikeLegacyV1(obj) {
  // A legitimate v1 row carried the same CORE structural fields v2 does —
  // event_type, phase, owner, plus a timestamp in either the v1 `ts` form
  // or the canonical `timestamp`. Requiring all four stops a stray row like
  // `{"timestamp":"…","event_type":"ghost"}` from silently getting upgraded
  // to schema_version=1; blind review flagged the laxer variant.
  return (
    typeof obj.event_type === "string" &&
    obj.event_type.length > 0 &&
    typeof obj.phase === "string" &&
    obj.phase.length > 0 &&
    typeof obj.owner === "string" &&
    obj.owner.length > 0 &&
    (typeof obj.timestamp === "string" || typeof obj.ts === "string")
  );
}

// Normalize legacy v1 records to the canonical v2 reader shape. The v1
// schema admitted a `ts` short-name alongside `timestamp`; cross-reading
// cowork's v1 ledger (scripts/lib/cross-ref.mjs) plus future migrations
// means we can't rely on every v1 source producing `timestamp`. We pick
// normalize-on-read over partition-strictly so there's exactly ONE reader
// code path: after readEvents returns, every record carries `timestamp` as
// a canonical string. Consumers (tailEvents sort, advance.mjs verdict_ref,
// cross-ref attaches) can trust `.timestamp` without probing for `ts`.
//
// Decision record (Phase A carry-forward #2, state-log-legacy-shape-not-
// normalized, resolved Phase D 2026-04-20): the alternative — partitioning
// strictly, requiring readers to call a hypothetical `getTimestamp(event)`
// helper — would have forced every existing consumer (including in-flight
// Phase C/D code) to audit their `.timestamp` reads. That's a wide and
// reversible refactor with no load-bearing benefit; normalization keeps
// the blast radius inside this function.
//
// Rules:
//   1. Prefer `timestamp` when both are present — v2 writers always produce
//      `timestamp`, so any record with both is either a human edit or a
//      forward-compat double-writer. `timestamp` wins; `ts` is deleted.
//   2. If only `ts` is present, copy its value to `timestamp` and delete
//      `ts`. After this step, every returned record has a `timestamp`
//      field of the same type the legacy source provided.
//   3. If neither is present, do nothing here — looksLikeLegacyV1 already
//      rejected the record before we got here, so this branch is
//      unreachable on a well-formed legacy line. Keep the function total
//      as a defensive no-op in case future detection relaxes.
function normalizeLegacyV1Shape(record) {
  const hasTs = typeof record.ts === "string";
  const hasTimestamp = typeof record.timestamp === "string";
  if (hasTs && !hasTimestamp) {
    record.timestamp = record.ts;
  }
  if (hasTs) {
    delete record.ts;
  }
}

export function tailEvents(stateFile, n) {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error("tailEvents: n must be a non-negative integer");
  }
  if (n === 0) return [];
  const events = readEvents(stateFile);
  if (events.length <= n) return events;
  return events.slice(events.length - n);
}
