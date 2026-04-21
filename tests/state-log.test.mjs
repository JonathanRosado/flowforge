import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  appendEvent,
  readEvents,
  tailEvents,
  LEDGER_LINE_BYTE_CEILING,
  SCHEMA_VERSION,
} from "../scripts/lib/state-log.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONCURRENT_WORKER = join(__dirname, "helpers", "state-log-concurrent-worker.mjs");

function mkTmp() {
  return mkdtempSync(join(tmpdir(), "flowforge-state-log-"));
}

test("roundtrip: appendEvent writes an entry readEvents returns intact", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const written = appendEvent(file, {
      phase: "A",
      event_type: "phase_start",
      owner: "state-log-builder",
      extra: { note: "hello", count: 3 },
    });
    assert.equal(written.schema_version, SCHEMA_VERSION);
    assert.equal(written.phase, "A");
    assert.match(written.timestamp, /^\d{4}-\d{2}-\d{2}T/);

    const events = readEvents(file);
    assert.equal(events.length, 1);
    const e = events[0];
    assert.equal(e.schema_version, SCHEMA_VERSION);
    assert.equal(e.phase, "A");
    assert.equal(e.event_type, "phase_start");
    assert.equal(e.owner, "state-log-builder");
    assert.deepEqual(e.extra, { note: "hello", count: 3 });
    assert.ok(typeof e.timestamp === "string" && e.timestamp.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ceiling rejection: 5KB entry throws with phase/event_type in message", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const big = "x".repeat(5000);
    assert.throws(
      () =>
        appendEvent(file, {
          phase: "A",
          event_type: "big_thing",
          owner: "state-log-builder",
          extra: { blob: big },
        }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /LEDGER_LINE_BYTE_CEILING/);
        assert.match(err.message, /big_thing/);
        assert.match(err.message, /phase=A/);
        assert.ok(err.message.includes(String(LEDGER_LINE_BYTE_CEILING)));
        return true;
      },
    );
    const events = readEvents(file);
    assert.equal(events.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed-line tolerance: corrupt middle line skipped, valid lines returned", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    appendEvent(file, { phase: "A", event_type: "e1", owner: "o" });
    appendFileSync(file, "this is not json at all\n");
    appendFileSync(file, "{\"half\": broken\n");
    appendEvent(file, { phase: "A", event_type: "e2", owner: "o" });
    appendFileSync(file, "[1,2,3]\n");
    appendFileSync(file, "null\n");
    appendEvent(file, { phase: "A", event_type: "e3", owner: "o" });

    const events = readEvents(file);
    assert.equal(events.length, 3);
    assert.deepEqual(
      events.map((e) => e.event_type),
      ["e1", "e2", "e3"],
    );
    for (const e of events) {
      assert.equal(e.schema_version, SCHEMA_VERSION);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema_version preservation: missing schema_version defaults to 1 on read", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const legacy = {
      timestamp: "2024-01-01T00:00:00.000Z",
      phase: "A",
      event_type: "legacy_event",
      owner: "old",
    };
    writeFileSync(file, JSON.stringify(legacy) + "\n");
    appendEvent(file, { phase: "A", event_type: "new_event", owner: "new" });

    const events = readEvents(file);
    assert.equal(events.length, 2);
    assert.equal(events[0].schema_version, 1);
    assert.equal(events[0].event_type, "legacy_event");
    assert.equal(events[1].schema_version, SCHEMA_VERSION);
    assert.equal(events[1].event_type, "new_event");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema_version defaulting does not upgrade arbitrary garbage to v1", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({}),
        JSON.stringify({ phase: 42 }),
        JSON.stringify({ schema_version: null }),
        JSON.stringify({ event_type: 123, timestamp: "2024-01-01T00:00:00.000Z" }),
        JSON.stringify({
          timestamp: "2024-01-01T00:00:00.000Z",
          event_type: "legit_legacy",
          phase: "A",
          owner: "old",
        }),
      ].join("\n") + "\n",
    );
    const events = readEvents(file);
    // only the last line is a plausible v1 record; garbage should be dropped,
    // and the explicit `schema_version: null` line passes through (it has an
    // own property, so it's the writer's problem, not our migration problem)
    const v1Records = events.filter((e) => e.schema_version === 1);
    assert.equal(v1Records.length, 1);
    assert.equal(v1Records[0].event_type, "legit_legacy");
    // the explicit null case stays as-is (own property present)
    assert.ok(events.some((e) => e.schema_version === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BOM tolerance: leading UTF-8 BOM does not eat the first record", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const first = {
      schema_version: SCHEMA_VERSION,
      timestamp: "2024-01-01T00:00:00.000Z",
      phase: "A",
      event_type: "first",
      owner: "o",
    };
    writeFileSync(file, "\uFEFF" + JSON.stringify(first) + "\n");
    appendEvent(file, { phase: "A", event_type: "second", owner: "o" });
    const events = readEvents(file);
    assert.equal(events.length, 2);
    assert.equal(events[0].event_type, "first");
    assert.equal(events[1].event_type, "second");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("newline-fusion guard: unterminated tail does not glue into new record", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    // simulate a crashed writer: previous entry lacks a trailing newline
    writeFileSync(
      file,
      JSON.stringify({
        schema_version: SCHEMA_VERSION,
        timestamp: "2024-01-01T00:00:00.000Z",
        phase: "A",
        event_type: "pre_crash",
        owner: "o",
      }),
    );
    appendEvent(file, { phase: "A", event_type: "post_crash", owner: "o" });

    const raw = readFileSync(file, "utf8");
    // ends with a newline now, and the new record is on its own line
    assert.ok(raw.endsWith("\n"), "file should end with a newline");
    const lines = raw.split("\n").filter((l) => l.length);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      // each line must be valid JSON — no fusion
      JSON.parse(line);
    }
    const events = readEvents(file);
    assert.equal(events.length, 2);
    assert.equal(events[0].event_type, "pre_crash");
    assert.equal(events[1].event_type, "post_crash");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tailEvents returns last N in chronological order", async () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    for (let i = 0; i < 7; i++) {
      appendEvent(file, {
        phase: "A",
        event_type: `e${i}`,
        owner: "o",
        extra: { i },
      });
      // ensure timestamps differ so chronological order is observable
      await new Promise((r) => setTimeout(r, 2));
    }
    const tail3 = tailEvents(file, 3);
    assert.equal(tail3.length, 3);
    assert.deepEqual(
      tail3.map((e) => e.event_type),
      ["e4", "e5", "e6"],
    );
    const t1 = new Date(tail3[0].timestamp).getTime();
    const t2 = new Date(tail3[1].timestamp).getTime();
    const t3 = new Date(tail3[2].timestamp).getTime();
    assert.ok(t1 <= t2 && t2 <= t3, "tail entries should be chronological");

    const tailAll = tailEvents(file, 99);
    assert.equal(tailAll.length, 7);

    assert.deepEqual(tailEvents(file, 0), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tailEvents on missing file returns []", () => {
  const dir = mkTmp();
  try {
    const missing = join(dir, "does-not-exist.jsonl");
    assert.deepEqual(tailEvents(missing, 5), []);
    assert.deepEqual(readEvents(missing), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Phase A carry-forward #2: legacy v1 normalize-on-read ----

test("legacy v1 normalize-on-read: record with `ts`-only gets canonical `timestamp`", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const legacy = {
      ts: "2024-05-01T10:00:00.000Z",
      phase: "A",
      event_type: "legacy_ts_only",
      owner: "o",
    };
    writeFileSync(file, JSON.stringify(legacy) + "\n");
    const events = readEvents(file);
    assert.equal(events.length, 1);
    const e = events[0];
    assert.equal(e.schema_version, 1);
    assert.equal(e.timestamp, "2024-05-01T10:00:00.000Z");
    // `ts` must be removed so downstream readers see exactly one canonical
    // field. A rogue consumer reading both would double-count.
    assert.equal("ts" in e, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 normalize-on-read: both `ts` and `timestamp` prefers `timestamp` and drops `ts`", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const both = {
      ts: "2023-01-01T00:00:00.000Z",
      timestamp: "2024-06-15T12:00:00.000Z",
      phase: "A",
      event_type: "legacy_both",
      owner: "o",
    };
    writeFileSync(file, JSON.stringify(both) + "\n");
    const events = readEvents(file);
    assert.equal(events.length, 1);
    assert.equal(events[0].timestamp, "2024-06-15T12:00:00.000Z");
    assert.equal("ts" in events[0], false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 normalize-on-read: record with both `ts` AND `timestamp` DIFFERING — `timestamp` wins, `ts` dropped", () => {
  // Explicit negative test per lead review: even when the two fields disagree
  // (human-edited ledger, or a double-writer that got out of sync), the rule
  // is `timestamp` wins and `ts` is dropped. No newest-wins heuristic — that
  // would add hidden policy. The `ts` value is discarded entirely, not
  // preserved as a side field.
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const divergent = {
      ts: "2020-12-31T00:00:00.000Z", // intentionally older; must NOT win
      timestamp: "2025-06-15T12:00:00.000Z", // newer; MUST win
      phase: "A",
      event_type: "legacy_divergent",
      owner: "o",
    };
    writeFileSync(file, JSON.stringify(divergent) + "\n");
    const events = readEvents(file);
    assert.equal(events.length, 1);
    const e = events[0];
    assert.equal(e.timestamp, "2025-06-15T12:00:00.000Z");
    assert.equal("ts" in e, false);
    // schema_version preserved at 1 per lead guidance (never auto-upgraded).
    assert.equal(e.schema_version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 normalize-on-read: v2 record unaffected (no normalization triggered)", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    // Mix: one legacy v1 with `ts`, one modern v2 with `timestamp`.
    const legacy = {
      ts: "2024-01-01T00:00:00.000Z",
      phase: "A",
      event_type: "legacy",
      owner: "o",
    };
    writeFileSync(file, JSON.stringify(legacy) + "\n");
    appendEvent(file, { phase: "A", event_type: "modern", owner: "o" });

    const events = readEvents(file);
    assert.equal(events.length, 2);
    assert.equal(events[0].schema_version, 1);
    assert.equal(events[0].timestamp, "2024-01-01T00:00:00.000Z");
    assert.equal("ts" in events[0], false);
    assert.equal(events[1].schema_version, SCHEMA_VERSION);
    assert.equal("ts" in events[1], false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 normalize-on-read: tailEvents sort works on normalized legacy records", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    // Two legacy records with `ts` only, one out-of-order relative to insertion.
    const a = {
      ts: "2024-01-02T00:00:00.000Z",
      phase: "A",
      event_type: "legacy_a",
      owner: "o",
    };
    const b = {
      ts: "2024-01-01T00:00:00.000Z",
      phase: "A",
      event_type: "legacy_b",
      owner: "o",
    };
    writeFileSync(file, JSON.stringify(a) + "\n" + JSON.stringify(b) + "\n");
    // Any consumer that sorted by `timestamp` would previously get NaN
    // for these records; after normalization, `.timestamp` is populated.
    const events = readEvents(file);
    for (const e of events) {
      const t = new Date(e.timestamp).getTime();
      assert.ok(Number.isFinite(t), "timestamp must parse to a finite number");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 normalize-on-read: detection still rejects garbage (no upgrade to v1)", () => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    // Record with ONLY `ts`, no event_type/phase/owner → not a legitimate v1,
    // must be dropped by looksLikeLegacyV1.
    writeFileSync(file, JSON.stringify({ ts: "2024-01-01T00:00:00.000Z" }) + "\n");
    const events = readEvents(file);
    assert.equal(events.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy v1 detection rejects records missing phase/owner (blind-review MEDIUM)", () => {
  // Blind review flagged that `{timestamp, event_type}` alone was upgraded
  // to schema_version=1 despite missing core structural fields. Tightened
  // looksLikeLegacyV1 to require phase + owner too; these records must now
  // be dropped rather than silently elevated.
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  try {
    const ghosts = [
      { timestamp: "2024-01-01T00:00:00.000Z", event_type: "ghost_no_phase_or_owner" },
      { timestamp: "2024-01-01T00:00:00.000Z", event_type: "ghost_phase_only", phase: "A" },
      { timestamp: "2024-01-01T00:00:00.000Z", event_type: "ghost_owner_only", owner: "o" },
      { ts: "2024-01-01T00:00:00.000Z", event_type: "ghost_ts_no_phase_or_owner" },
    ];
    writeFileSync(
      file,
      ghosts.map((g) => JSON.stringify(g)).join("\n") + "\n",
    );
    const events = readEvents(file);
    assert.equal(events.length, 0, "all ghost records must be dropped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent-writer atomicity: 10 procs * 100 entries = 1000 uncorrupted lines", async (t) => {
  const dir = mkTmp();
  const file = join(dir, "STATE.jsonl");
  const WORKERS = 10;
  const PER_WORKER = 100;
  try {
    const kids = [];
    for (let w = 0; w < WORKERS; w++) {
      const child = fork(CONCURRENT_WORKER, [file, String(w), String(PER_WORKER)], {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => (stderr += c.toString()));
      const done = new Promise((resolve, reject) => {
        child.once("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${w} exited ${code}: ${stderr}`));
        });
      });
      kids.push(done);
    }
    await Promise.all(kids);

    const events = readEvents(file);
    assert.equal(
      events.length,
      WORKERS * PER_WORKER,
      `expected ${WORKERS * PER_WORKER} entries, got ${events.length}`,
    );

    const rawLines = readFileSync(file, "utf8").split("\n").filter((l) => l.length);
    assert.equal(rawLines.length, WORKERS * PER_WORKER, "raw line count mismatch");
    for (const line of rawLines) {
      // every raw line must round-trip through JSON.parse; interleaving would
      // produce syntax errors or objects missing required keys
      const parsed = JSON.parse(line);
      assert.ok(typeof parsed === "object" && parsed !== null);
      assert.equal(parsed.schema_version, SCHEMA_VERSION);
      assert.equal(typeof parsed.timestamp, "string");
      assert.equal(typeof parsed.phase, "string");
      assert.equal(typeof parsed.event_type, "string");
      assert.equal(typeof parsed.owner, "string");
      assert.ok(parsed.extra && typeof parsed.extra.i === "number");
      assert.ok(typeof parsed.extra.worker === "number");
    }

    const counts = new Map();
    for (const ev of events) {
      const key = `${ev.extra.worker}:${ev.extra.i}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (let w = 0; w < WORKERS; w++) {
      for (let i = 0; i < PER_WORKER; i++) {
        assert.equal(
          counts.get(`${w}:${i}`),
          1,
          `missing or duplicated entry for worker=${w} i=${i}`,
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
