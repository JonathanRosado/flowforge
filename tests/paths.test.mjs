import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../scripts/lib/paths.mjs";

function withEnv(key, value, fn) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

test("default stateDir uses <workspaceRoot>/.flowforge", () => {
  withEnv("FLOWFORGE_STATE_DIR", undefined, () => {
    const p = resolvePaths("/tmp/ws");
    assert.equal(p.stateDir, "/tmp/ws/.flowforge");
    assert.equal(p.stateFile, "/tmp/ws/.flowforge/STATE.jsonl");
    assert.equal(p.gatesDir, "/tmp/ws/gates");
  });
});

test("FLOWFORGE_STATE_DIR absolute path overrides default", () => {
  withEnv("FLOWFORGE_STATE_DIR", "/var/flow/custom", () => {
    const p = resolvePaths("/tmp/ws");
    assert.equal(p.stateDir, "/var/flow/custom");
    assert.equal(p.stateFile, "/var/flow/custom/STATE.jsonl");
    // gatesDir is always project-relative
    assert.equal(p.gatesDir, "/tmp/ws/gates");
  });
});

test("FLOWFORGE_STATE_DIR with ~/ expands to homedir", () => {
  withEnv("FLOWFORGE_STATE_DIR", "~/flow-state", () => {
    const p = resolvePaths("/tmp/ws");
    assert.equal(p.stateDir, join(homedir(), "flow-state"));
    assert.equal(p.stateFile, join(homedir(), "flow-state", "STATE.jsonl"));
  });
});

test("FLOWFORGE_STATE_DIR equal to '~' expands to homedir itself", () => {
  withEnv("FLOWFORGE_STATE_DIR", "~", () => {
    const p = resolvePaths("/tmp/ws");
    assert.equal(p.stateDir, homedir());
  });
});

test("relative FLOWFORGE_STATE_DIR is rejected", () => {
  withEnv("FLOWFORGE_STATE_DIR", "relative/path", () => {
    assert.throws(() => resolvePaths("/tmp/ws"), /absolute/);
  });
});

test("missing workspaceRoot throws", () => {
  withEnv("FLOWFORGE_STATE_DIR", undefined, () => {
    assert.throws(() => resolvePaths(undefined), /workspaceRoot/);
    assert.throws(() => resolvePaths(""), /workspaceRoot/);
    assert.throws(() => resolvePaths(null), /workspaceRoot/);
  });
});

test("relative workspaceRoot is resolved to absolute", () => {
  withEnv("FLOWFORGE_STATE_DIR", undefined, () => {
    const p = resolvePaths(".");
    // Must be absolute
    assert.ok(p.stateDir.startsWith("/"));
    assert.ok(p.gatesDir.startsWith("/"));
    assert.ok(p.stateDir.endsWith("/.flowforge"));
  });
});

test("empty FLOWFORGE_STATE_DIR falls back to default", () => {
  withEnv("FLOWFORGE_STATE_DIR", "", () => {
    const p = resolvePaths("/tmp/ws");
    assert.equal(p.stateDir, "/tmp/ws/.flowforge");
  });
});
