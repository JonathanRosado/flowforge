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
    }
    out.push(parsed);
  }
  return out;
}

function looksLikeLegacyV1(obj) {
  return (
    typeof obj.event_type === "string" &&
    obj.event_type.length > 0 &&
    (typeof obj.timestamp === "string" || typeof obj.ts === "string")
  );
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
