import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, cpSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, "..");
const VALIDATOR = join(PLUGIN_ROOT, "scripts", "validate-plugin.mjs");

function runValidatorAt(cwd, extraArgs = []) {
  // The validator resolves PLUGIN_ROOT from its own filesystem location
  // (`__dirname` of the running .mjs), not from cwd. To point it at the
  // fixture, run the COPY we placed inside the fixture's scripts/ dir.
  const validatorCopy = join(cwd, "scripts", "validate-plugin.mjs");
  const target = existsSync(validatorCopy) ? validatorCopy : VALIDATOR;
  const res = spawnSync(process.execPath, [target, ...extraArgs], {
    cwd,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function mkTmp() {
  return mkdtempSync(join(tmpdir(), "flowforge-validator-"));
}

// Scaffold a minimum passing plugin by copying flowforge's structure minus
// any test fixtures. We construct the required surface directly so tests
// don't depend on the whole repo's accidental content (the real plugin is
// the live dogfood; these tests are about the validator's CHECK behavior).
function scaffoldGoodPlugin(root) {
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(root, ".claude-plugin", "plugin.json"),
    JSON.stringify(
      {
        name: "flowforge",
        version: "1.2.3",
        description: "test fixture",
      },
      null,
      2,
    ) + "\n",
  );

  // commands/
  mkdirSync(join(root, "commands"), { recursive: true });
  writeFileSync(
    join(root, "commands", "init.md"),
    `---\ndescription: seed scaffold\nargument-hint: <target>\n---\n\nBody.\n`,
  );

  // skills/
  for (const [name, extraFm] of [
    ["builder", ["Read", "Write", "Edit", "Bash"]],
    ["auditor", ["Read"]],
    ["ralph-runner", ["Read", "Bash"]],
    ["researcher", ["Read", "Write"]],
    ["interviewer", ["Read", "Write", "Edit", "Bash"]],
  ]) {
    const dir = join(root, "skills", name);
    mkdirSync(dir, { recursive: true });
    const tools = extraFm.map((t) => `  - ${t}`).join("\n");
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name} skill for the fixture plugin.\nallowed-tools:\n${tools}\n---\n\nBody.\n`,
    );
  }

  // agents/
  mkdirSync(join(root, "agents"), { recursive: true });
  writeFileSync(
    join(root, "agents", "flowforge-orchestrator.md"),
    `---\nname: flowforge-orchestrator\ndescription: fixture orchestrator\ntools:\n  - Read\n  - Bash\n  - Task\n---\n\nBody.\n`,
  );

  // hooks/
  mkdirSync(join(root, "hooks"), { recursive: true });
  mkdirSync(join(root, "scripts", "hooks"), { recursive: true });
  writeFileSync(
    join(root, "scripts", "hooks", "pretooluse-ralph-guard.mjs"),
    "// fixture\n",
  );
  writeFileSync(
    join(root, "scripts", "hooks", "pretooluse-gate-guard.mjs"),
    "// fixture\n",
  );
  writeFileSync(
    join(root, "hooks", "hooks.json"),
    JSON.stringify(
      {
        description: "fixture hooks",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  if: "Bash(* ralph.mjs *)",
                  command:
                    'node "${CLAUDE_PLUGIN_ROOT}/scripts/hooks/pretooluse-ralph-guard.mjs"',
                  timeout: 5,
                },
              ],
            },
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  if: "Bash(* gate.mjs *)",
                  command:
                    'node "${CLAUDE_PLUGIN_ROOT}/scripts/hooks/pretooluse-gate-guard.mjs"',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  // gates/
  mkdirSync(join(root, "gates"), { recursive: true });
  const gate = join(root, "gates", "sample-gate.sh");
  writeFileSync(
    gate,
    "#!/usr/bin/env bash\n# REMEDIATION: fixture remediation hint\nexit 0\n",
  );
  chmodSync(gate, 0o755);

  // Copy the real verifier boundary gate + script so the validator invocation
  // succeeds — we're not re-implementing that gate here, just wiring it.
  cpSync(
    join(PLUGIN_ROOT, "gates", "verifier-boundaries.sh"),
    join(root, "gates", "verifier-boundaries.sh"),
  );
  chmodSync(join(root, "gates", "verifier-boundaries.sh"), 0o755);
  cpSync(
    join(PLUGIN_ROOT, "scripts", "check-verifier-boundaries.sh"),
    join(root, "scripts", "check-verifier-boundaries.sh"),
  );
  chmodSync(join(root, "scripts", "check-verifier-boundaries.sh"), 0o755);

  // scripts/
  mkdirSync(join(root, "scripts", "lib"), { recursive: true });
  writeFileSync(join(root, "scripts", "noop.mjs"), "export const x = 1;\n");
  // plan-graph needed by the PLAN.md check.
  writeFileSync(
    join(root, "scripts", "lib", "plan-graph.mjs"),
    "export function loadPlan(raw) { return { raw, phases: [] }; }\n",
  );

  // verifiers/
  for (const b of ["training-time", "inference-time", "without-groundtruth"]) {
    const dir = join(root, "verifiers", b);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "example.mjs"),
      `export function score(x) { return x ? 1 : 0; }\n` +
        `if (import.meta.url === \`file://\${process.argv[1]}\`) {\n` +
        `  process.stdout.write("smoke ok\\n");\n` +
        `}\n`,
    );
  }

  // tests/ (required layout dir; file content is irrelevant to the validator)
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "tests", "placeholder.test.mjs"), "export {};\n");

  // PLAN.md
  writeFileSync(join(root, "PLAN.md"), "# Plan\n\nfixture\n");
}

test("validator exits 0 and reports 100% on a known-good fixture plugin", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    // The validator lives inside the real repo; we run it but point it at
    // `dir` as the plugin root by symlinking? No — the validator resolves
    // PLUGIN_ROOT from its own __dirname. Workaround: COPY the validator
    // into the fixture plugin's scripts/ dir and run it from there.
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(
      res.status,
      0,
      `expected exit 0, got ${res.status}. stderr=${res.stderr}`,
    );
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.plugin_name, "flowforge");
    assert.equal(payload.load_bearing_failed, 0);
    assert.equal(payload.pass, true);
    // Score should be 100 on a scaffold that hits every check.
    assert.ok(
      payload.score_pct >= 95,
      `score ${payload.score_pct} below 95 — fixture should be a clean pass`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator exits 1 and reports failures on a known-bad fixture (missing SKILL.md)", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    // Corrupt: delete auditor skill. The validator expects the skill dir to
    // exist (we created it) but flag SKILL.md as missing.
    rmSync(join(dir, "skills", "auditor", "SKILL.md"));
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(
      res.status,
      1,
      `expected exit 1 on load-bearing failure. stderr=${res.stderr} stdout-head=${res.stdout.slice(0, 500)}`,
    );
    const payload = JSON.parse(res.stdout);
    assert.ok(payload.load_bearing_failed > 0, "expected at least one failure");
    const missing = payload.results.find(
      (r) => r.name.includes("auditor") && r.name.includes("SKILL.md present"),
    );
    assert.ok(missing, "expected the missing-SKILL.md failure to be named");
    assert.equal(missing.ok, false);
    assert.equal(missing.severity, "load-bearing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags non-executable gate script as an advisory (not load-bearing)", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    chmodSync(join(dir, "gates", "sample-gate.sh"), 0o644);
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 0, "non-executable gate is advisory — should exit 0");
    const payload = JSON.parse(res.stdout);
    const gateCheck = payload.results.find((r) =>
      r.name.includes("sample-gate.sh") && r.name.includes("executable"),
    );
    assert.ok(gateCheck, "expected gate executability check to appear");
    assert.equal(gateCheck.ok, false, "check should still flag the missing bit");
    assert.equal(gateCheck.severity, "advisory", "gate.mjs uses `bash <script>` — bit not runtime-required");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags a verifier missing its smoke block", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    // Strip the smoke guard from the inference-time verifier.
    writeFileSync(
      join(dir, "verifiers", "inference-time", "example.mjs"),
      "export function score(x) { return x ? 1 : 0; }\n",
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    const smokeCheck = payload.results.find((r) =>
      r.name.includes("inference-time/example.mjs") && r.name.includes("smoke block"),
    );
    assert.ok(smokeCheck, "expected inference-time/example.mjs smoke-block check to appear");
    assert.equal(smokeCheck.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags plugin.json name mismatch", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    writeFileSync(
      join(dir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "not-flowforge", version: "1.0.0" }, null, 2),
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    const nameCheck = payload.results.find((r) =>
      r.name.includes("name === 'flowforge'"),
    );
    assert.ok(nameCheck);
    assert.equal(nameCheck.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags auditor with Bash in allowed-tools as a partition break", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    writeFileSync(
      join(dir, "skills", "auditor", "SKILL.md"),
      `---\nname: auditor\ndescription: fixture auditor\nallowed-tools:\n  - Read\n  - Bash\n---\n\nBody.\n`,
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    const check = payload.results.find(
      (r) => r.name === "skill[auditor] forbids Bash",
    );
    assert.ok(check);
    assert.equal(check.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags missing required skill directory (adversarial-review HIGH)", () => {
  // Previously, removing skills/auditor/ made its checks disappear instead
  // of failing. Required-skill gate now fails even when the dir is absent.
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    rmSync(join(dir, "skills", "auditor"), { recursive: true, force: true });
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(
      res.status,
      1,
      `expected exit 1; removing a required skill must NOT silently pass`,
    );
    const payload = JSON.parse(res.stdout);
    const check = payload.results.find(
      (r) => r.name === "skill[auditor] required specialist present",
    );
    assert.ok(check, "expected required-skill gate to appear");
    assert.equal(check.ok, false);
    assert.equal(check.severity, "load-bearing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags missing orchestrator agent (adversarial-review HIGH)", () => {
  // Renaming flowforge-orchestrator.md to something else previously passed
  // as long as any agent .md existed. Required-agent gate now fails.
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    // Rename the required orchestrator; keep a dummy agent so the generic
    // "at least one agent" check still passes.
    const dst = join(dir, "agents", "something-else.md");
    cpSync(join(dir, "agents", "flowforge-orchestrator.md"), dst);
    rmSync(join(dir, "agents", "flowforge-orchestrator.md"));
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    const check = payload.results.find(
      (r) => r.name === "agent[flowforge-orchestrator.md] required agent present",
    );
    assert.ok(check);
    assert.equal(check.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator frontmatter parser unquotes scalar values (adversarial-review HIGH)", () => {
  // `description: "x"` must parse as x, not `"x"`. Previously an unquoted
  // description hit the "non-empty string" check as-is; it meant a valid
  // `description: ""` was treated as non-empty and a quoted required tool
  // like `"Read"` silently failed per-role partition checks.
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    // Quoted description, quoted required tools — both should unquote to
    // their content-bearing values and pass the downstream checks.
    writeFileSync(
      join(dir, "skills", "builder", "SKILL.md"),
      `---\nname: "builder"\ndescription: "quoted description with spaces"\nallowed-tools:\n  - "Read"\n  - "Write"\n  - "Edit"\n  - "Bash"\n---\n\nBody.\n`,
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    const payload = JSON.parse(res.stdout);
    const nameCheck = payload.results.find(
      (r) => r.name === "skill[builder] .name",
    );
    assert.ok(nameCheck);
    assert.equal(nameCheck.ok, true, "quoted name should unquote and pass");
    assert.equal(nameCheck.detail, "builder");

    // Required-tool checks must see "Write"/"Edit"/"Bash" as their unquoted
    // values. If the parser failed to unquote, the partition check would
    // see `"Write"` (with quotes) != "Write" and flag the required tool.
    for (const req of ["Write", "Edit", "Bash"]) {
      const reqCheck = payload.results.find(
        (r) => r.name === `skill[builder] requires ${req}`,
      );
      assert.ok(reqCheck, `expected 'requires ${req}' check`);
      assert.equal(
        reqCheck.ok,
        true,
        `quoted '${req}' should unquote and satisfy the partition check`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags commented-out smoke block as a false-positive (adversarial-review MEDIUM)", () => {
  // A verifier with `// if (import.meta.url === ...)` must NOT satisfy the
  // smoke-block check. Previously the raw-text regex matched inside comments
  // and strings, silently giving credit for unreachable code.
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    writeFileSync(
      join(dir, "verifiers", "inference-time", "example.mjs"),
      `export function score(x) { return x ? 1 : 0; }\n` +
        `// if (import.meta.url === \`file://\${process.argv[1]}\`) {}\n` +
        `// spoof attempt above — no live smoke block.\n`,
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1);
    const payload = JSON.parse(res.stdout);
    const check = payload.results.find(
      (r) =>
        r.name.includes("inference-time/example.mjs") &&
        r.name.includes("smoke block"),
    );
    assert.ok(check);
    assert.equal(check.ok, false, "commented smoke block must not pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator flags string-literal spoof of smoke block (blind-review MEDIUM)", () => {
  // Stronger spoof: put the pattern inside a string literal, not a comment.
  // The stripper collapses string/template literals to `STRLIT` before the
  // shape check runs; a string that LOOKS like the pattern no longer
  // satisfies the check.
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    writeFileSync(
      join(dir, "verifiers", "inference-time", "example.mjs"),
      'const bait = "if (import.meta.url === `file://${process.argv[1]}`)";\n' +
        "export function score() { return 0; }\n",
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1, "string-literal spoof must not pass");
    const payload = JSON.parse(res.stdout);
    const check = payload.results.find(
      (r) =>
        r.name.includes("inference-time/example.mjs") &&
        r.name.includes("smoke block"),
    );
    assert.ok(check);
    assert.equal(check.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator rejects always-false fileURLToPath smoke shape (blind-review MEDIUM)", () => {
  // `import.meta.url === fileURLToPath(process.argv[1])` compares a URL
  // against a plain path — it's always false and the smoke block is
  // unreachable. The earlier permissive shape list accepted it; blind
  // review flagged that this was load-bearing false-positive.
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    writeFileSync(
      join(dir, "verifiers", "inference-time", "example.mjs"),
      `import { fileURLToPath } from "node:url";\n` +
        `export function score() { return 0; }\n` +
        `if (import.meta.url === fileURLToPath(process.argv[1])) {\n` +
        `  process.stdout.write("unreachable\\n");\n` +
        `}\n`,
    );
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    assert.equal(res.status, 1, "always-false smoke shape must not pass");
    const payload = JSON.parse(res.stdout);
    const check = payload.results.find(
      (r) =>
        r.name.includes("inference-time/example.mjs") &&
        r.name.includes("smoke block"),
    );
    assert.ok(check);
    assert.equal(check.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator --json output round-trips through JSON.parse", () => {
  const dir = mkTmp();
  try {
    scaffoldGoodPlugin(dir);
    cpSync(VALIDATOR, join(dir, "scripts", "validate-plugin.mjs"));
    const res = runValidatorAt(dir, ["--json"]);
    const payload = JSON.parse(res.stdout);
    for (const key of [
      "plugin_root",
      "plugin_name",
      "plugin_version",
      "checks_total",
      "checks_passed",
      "checks_failed",
      "load_bearing_failed",
      "advisory_failed",
      "score_pct",
      "pass",
      "results",
    ]) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(payload, key),
        `payload missing key: ${key}`,
      );
    }
    for (const r of payload.results) {
      assert.equal(typeof r.name, "string");
      assert.equal(typeof r.ok, "boolean");
      assert.ok(["load-bearing", "advisory"].includes(r.severity));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
