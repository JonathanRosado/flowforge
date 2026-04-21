#!/usr/bin/env node
//
// Structural validator for the flowforge plugin.
//
// Every check below maps to a concrete failure mode at install or runtime —
// the set is deliberately atomized so 95/100 is a meaningful bar. Categories
// (in order):
//   PLUGIN           manifest + root layout
//   COMMANDS         slash-command frontmatter
//   SKILLS           specialist frontmatter + allowed-tools partition
//   AGENTS           orchestrator frontmatter + tool surface
//   HOOKS            PreToolUse targeting + hook command resolvability
//   GATES            regular-file check (load-bearing); executable bit + REMEDIATION hint (both advisory)
//   SCRIPTS          every shipped .mjs parses (node --check)
//   VERIFIERS        buckets present, smoke blocks present, boundary grep
//   PLAN             repository PLAN.md loads via plan-graph.mjs
//
// Adapted from cowork's validate-plugin.mjs (v1.2.0) with flowforge-specific
// checks added: verifier bucket boundary + smoke-block presence, gate
// executability, hook-command resolvability, per-role allowed-tools partition,
// PLAN.md loadability.
//
// Exit codes:
//   0  all checks pass
//   1  one or more checks failed
//   2  validator itself errored (e.g., plugin root not found)
//
// Invocation:
//   node scripts/validate-plugin.mjs            # text summary
//   node scripts/validate-plugin.mjs --json     # machine-readable

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, "..");

const ARGS = new Set(process.argv.slice(2));
const JSON_MODE = ARGS.has("--json");

const results = [];

function record(name, ok, detail, severity) {
  results.push({
    name,
    ok,
    severity: severity ?? "load-bearing",
    detail: detail ?? null,
  });
}

function loadBearing(name, ok, detail) {
  record(name, ok, detail, "load-bearing");
}

function advisory(name, ok, detail) {
  record(name, ok, detail, "advisory");
}

// --- frontmatter parser ---------------------------------------------

// Flat YAML frontmatter reader. Mirrors the loader shape the Claude Code
// harness expects: a top `---`, then `key: value` lines or `key:` with a
// subsequent block-sequence of `- item` lines. We don't aim for full YAML —
// only the subset the harness reads. If the harness rejects a file we parse
// ok'd here, the validator under-reports; if we reject a file the harness
// accepts, the validator over-reports. Favor matching the loader shape.
//
// Strips a single layer of balanced quotes from scalar values and list items
// (`description: "text"` → `text`), so the emptiness/required-content checks
// downstream operate on the intended value, not the wrapping syntax. This
// matches what the Claude Code loader does; an adversarial review flagged the
// un-unquoted path as a false-pass/false-fail surface.
function unquote(raw) {
  if (typeof raw !== "string") return raw;
  const s = raw.trim();
  if (s.length >= 2) {
    const head = s[0];
    const tail = s[s.length - 1];
    if ((head === '"' && tail === '"') || (head === "'" && tail === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseFrontmatter(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.startsWith("---")) return null;
  // Closing delimiter is a line of exactly `---` (possibly `\r\n`-terminated)
  // somewhere after the opening three dashes.
  const close = raw.indexOf("\n---", 3);
  if (close < 0) return null;
  const body = raw.slice(3, close);
  const fm = {};
  const lines = body.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // `key: value` (inline scalar)
    const inline = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
    if (inline) {
      fm[inline[1]] = unquote(inline[2]);
      i += 1;
      continue;
    }
    // `key:` with block-sequence of `- item` on following lines
    const blockStart = line.match(/^([A-Za-z0-9_-]+):\s*$/);
    if (blockStart) {
      const key = blockStart[1];
      const items = [];
      i += 1;
      while (i < lines.length) {
        const m = lines[i].match(/^\s*-\s+(.+)$/);
        if (!m) break;
        items.push(unquote(m[1]));
        i += 1;
      }
      if (items.length > 0) {
        fm[key] = items;
      } else {
        fm[key] = "";
      }
      continue;
    }
    i += 1;
  }
  return fm;
}

// --- PLUGIN manifest + root layout ----------------------------------

function checkPluginJson() {
  const file = path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json");
  if (!fs.existsSync(file)) {
    loadBearing("plugin.json present", false, `missing: ${file}`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    loadBearing("plugin.json parses", false, e.message);
    return null;
  }
  loadBearing("plugin.json parses", true);

  if (parsed.name === "flowforge") {
    loadBearing("plugin.json .name === 'flowforge'", true, parsed.name);
  } else {
    loadBearing("plugin.json .name === 'flowforge'", false, `got ${JSON.stringify(parsed.name)}`);
  }

  // Semver shape: major.minor.patch with optional -prerelease suffix.
  const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  if (typeof parsed.version === "string" && semver.test(parsed.version)) {
    loadBearing("plugin.json .version is valid semver", true, parsed.version);
  } else {
    loadBearing("plugin.json .version is valid semver", false, `got ${JSON.stringify(parsed.version)}`);
  }

  if (typeof parsed.description === "string" && parsed.description.length > 0) {
    advisory("plugin.json .description present", true);
  } else {
    advisory("plugin.json .description present", false, "missing or empty");
  }

  return parsed;
}

function checkRootLayout() {
  // These directories are the plugin's architectural surface. Missing any
  // one means a specific subsystem is silently absent — hooks can't guard,
  // gates can't gate, specialists can't dispatch.
  const required = [
    ".claude-plugin",
    "scripts",
    "scripts/lib",
    "skills",
    "agents",
    "hooks",
    "gates",
    "verifiers",
    "tests",
  ];
  for (const rel of required) {
    const abs = path.join(PLUGIN_ROOT, rel);
    const ok = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
    loadBearing(`root layout: ${rel}/`, ok, ok ? null : `missing directory: ${abs}`);
  }
  const planMd = path.join(PLUGIN_ROOT, "PLAN.md");
  loadBearing(
    "root layout: PLAN.md",
    fs.existsSync(planMd) && fs.statSync(planMd).isFile(),
    fs.existsSync(planMd) ? null : `missing file: ${planMd}`,
  );
}

// --- COMMANDS -------------------------------------------------------

function checkCommands() {
  const dir = path.join(PLUGIN_ROOT, "commands");
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  if (files.length === 0) {
    advisory("commands/ has at least one .md", false, "no commands found");
    return;
  }
  for (const file of files) {
    const full = path.join(dir, file);
    const fm = parseFrontmatter(full);
    if (!fm) {
      loadBearing(`command[${file}] frontmatter parses`, false, "no YAML frontmatter block");
      continue;
    }
    loadBearing(`command[${file}] frontmatter parses`, true);
    const hasDesc = typeof fm.description === "string" && fm.description.length > 0;
    loadBearing(
      `command[${file}] .description`,
      hasDesc,
      hasDesc ? null : "missing or empty",
    );
  }
}

// --- SKILLS ---------------------------------------------------------

const SKILL_EXPECTED_TOOLS = {
  // Partition invariant: each specialist's allowed-tools reflects its
  // contract. builder WRITES, auditor does NOT, ralph-runner launches
  // without writing, researcher fetches, interviewer drives the upfront
  // conversation + renders the PLAN.md + optional gate/verifier scaffolds.
  builder: { requires: ["Write", "Edit", "Bash"] },
  auditor: {
    requires: ["Read"],
    forbids: ["Write", "Edit", "Bash", "NotebookEdit", "Task"],
  },
  "ralph-runner": {
    requires: ["Bash"],
    forbids: ["Write", "Edit", "NotebookEdit"],
  },
  researcher: {
    requires: ["Read"],
    // researcher may Write (artifacts) per SKILL.md — no forbids
  },
  interviewer: {
    requires: ["Read", "Write", "Edit", "Bash"],
    // interviewer runs pre-phase (no Task): no specialists exist to dispatch
    // to yet. It writes PLAN.md + optional gate/verifier scaffolds; Bash is
    // for the interview.mjs CLI that appends every Q&A to STATE.jsonl.
    forbids: ["Task"],
  },
};

function checkSkills() {
  const skillsDir = path.join(PLUGIN_ROOT, "skills");
  if (!fs.existsSync(skillsDir)) return;

  // Required-skill gate: the architecture names four specialists by role.
  // Deleting or renaming any of them breaks the orchestrator's routing
  // table, so a missing required skill is a load-bearing failure regardless
  // of what else is on disk. (Flagged HIGH by adversarial review — previously
  // the "skill" checks only fired for what existed, so removing skills/auditor
  // silently removed the checks rather than failing them.)
  for (const required of Object.keys(SKILL_EXPECTED_TOOLS)) {
    const skillFile = path.join(skillsDir, required, "SKILL.md");
    const ok = fs.existsSync(skillFile) && fs.statSync(skillFile).isFile();
    loadBearing(
      `skill[${required}] required specialist present`,
      ok,
      ok ? null : `missing required skill: ${required}/SKILL.md`,
    );
  }

  const entries = fs.readdirSync(skillsDir);
  if (entries.length === 0) {
    advisory("skills/ has at least one skill", false);
    return;
  }

  for (const name of entries) {
    const dir = path.join(skillsDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const skillFile = path.join(dir, "SKILL.md");
    if (!fs.existsSync(skillFile)) {
      loadBearing(`skill[${name}] SKILL.md present`, false, `missing: ${skillFile}`);
      continue;
    }
    const fm = parseFrontmatter(skillFile);
    if (!fm) {
      loadBearing(`skill[${name}] frontmatter parses`, false, "no YAML frontmatter block");
      continue;
    }
    loadBearing(`skill[${name}] frontmatter parses`, true);
    loadBearing(
      `skill[${name}] .name`,
      typeof fm.name === "string" && fm.name.length > 0,
      fm.name ? fm.name : "missing",
    );
    loadBearing(
      `skill[${name}] .description`,
      typeof fm.description === "string" && fm.description.length > 0,
      fm.description ? null : "missing",
    );

    // allowed-tools partition — load-bearing where the architecture names
    // a specific partition (builder/auditor/ralph-runner/researcher).
    const tools = Array.isArray(fm["allowed-tools"]) ? fm["allowed-tools"] : [];
    if (tools.length > 0) {
      loadBearing(`skill[${name}] allowed-tools list present`, true, `${tools.length} tool(s)`);
    } else {
      loadBearing(
        `skill[${name}] allowed-tools list present`,
        false,
        "missing or empty allowed-tools — skill will run with an unintended surface",
      );
    }

    const expected = SKILL_EXPECTED_TOOLS[name];
    if (expected) {
      for (const req of expected.requires ?? []) {
        loadBearing(
          `skill[${name}] requires ${req}`,
          tools.includes(req),
          tools.includes(req) ? null : `${req} missing from allowed-tools — contract broken`,
        );
      }
      for (const forb of expected.forbids ?? []) {
        loadBearing(
          `skill[${name}] forbids ${forb}`,
          !tools.includes(forb),
          tools.includes(forb) ? `${forb} granted to ${name} — partition broken` : null,
        );
      }
    }
  }
}

// --- AGENTS ---------------------------------------------------------

function checkAgents() {
  const dir = path.join(PLUGIN_ROOT, "agents");
  if (!fs.existsSync(dir)) return;

  // Required-agent gate: flowforge-orchestrator.md is named by the routing
  // contract. Without it, nothing dispatches specialists. A freshly-renamed
  // file hides from the filename-pinned downstream checks, so enforce
  // presence by exact name at this layer. (Flagged HIGH by adversarial
  // review — previously a renamed orchestrator still passed the per-agent
  // frontmatter checks on some other *.md file and left the orchestrator
  // role unattended.)
  const orchestratorFile = path.join(dir, "flowforge-orchestrator.md");
  const orchOk = fs.existsSync(orchestratorFile) && fs.statSync(orchestratorFile).isFile();
  loadBearing(
    "agent[flowforge-orchestrator.md] required agent present",
    orchOk,
    orchOk ? null : `missing: ${orchestratorFile}`,
  );

  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  if (files.length === 0) {
    loadBearing("agents/ has at least one agent", false, "no agent .md files");
    return;
  }
  for (const file of files) {
    const full = path.join(dir, file);
    const fm = parseFrontmatter(full);
    if (!fm) {
      loadBearing(`agent[${file}] frontmatter parses`, false, "no YAML frontmatter block");
      continue;
    }
    loadBearing(`agent[${file}] frontmatter parses`, true);
    loadBearing(
      `agent[${file}] .name`,
      typeof fm.name === "string" && fm.name.length > 0,
      fm.name ? fm.name : "missing",
    );
    loadBearing(
      `agent[${file}] .description`,
      typeof fm.description === "string" && fm.description.length > 0,
      fm.description ? null : "missing",
    );
    const tools = Array.isArray(fm.tools) ? fm.tools : [];
    loadBearing(
      `agent[${file}] tools list present`,
      tools.length > 0,
      tools.length ? `${tools.length} tool(s)` : "missing",
    );
    // Orchestrator partition: routes + gates. Must have Task (dispatch)
    // and Bash (gate runner invocation).
    if (file === "flowforge-orchestrator.md") {
      loadBearing(
        `agent[${file}] tools includes Task`,
        tools.includes("Task"),
        tools.includes("Task") ? null : "orchestrator cannot dispatch without Task",
      );
      loadBearing(
        `agent[${file}] tools includes Bash`,
        tools.includes("Bash"),
        tools.includes("Bash") ? null : "orchestrator cannot invoke gate.mjs without Bash",
      );
    }
  }
}

// --- HOOKS ----------------------------------------------------------

function checkHooks() {
  const file = path.join(PLUGIN_ROOT, "hooks", "hooks.json");
  if (!fs.existsSync(file)) {
    loadBearing("hooks.json present", false, `missing: ${file}`);
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    loadBearing("hooks.json parses", false, e.message);
    return;
  }
  loadBearing("hooks.json parses", true);

  const preToolUse = parsed?.hooks?.PreToolUse;
  if (!Array.isArray(preToolUse) || preToolUse.length === 0) {
    loadBearing("hooks.json has PreToolUse entries", false, "empty or missing");
    return;
  }
  loadBearing("hooks.json has PreToolUse entries", true, `${preToolUse.length} entries`);

  // Each Bash matcher must have an `if` clause — a catchall `Bash` matcher
  // would fire for every Bash invocation, including unrelated shell work,
  // which is an outage class the plugin architecture explicitly avoids.
  let hasRalphGuard = false;
  let hasGateGuard = false;
  let catchallFound = false;
  for (const rule of preToolUse) {
    if (rule?.matcher !== "Bash") continue;
    const hooks = Array.isArray(rule.hooks) ? rule.hooks : [];
    for (const h of hooks) {
      if (!h?.if) {
        catchallFound = true;
      }
      if (typeof h?.if === "string" && h.if.includes("ralph.mjs")) hasRalphGuard = true;
      if (typeof h?.if === "string" && h.if.includes("gate.mjs")) hasGateGuard = true;

      // Hook command must reference the plugin root and resolve to an
      // existing file. A misnamed target = silent hook failure.
      if (typeof h?.command === "string") {
        const cmd = h.command;
        // Substitute ${CLAUDE_PLUGIN_ROOT} with PLUGIN_ROOT to resolve.
        const expanded = cmd.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, PLUGIN_ROOT);
        // Pull out the first arg after `node ` (the script path, possibly quoted).
        const scriptMatch = expanded.match(/\bnode\s+"?([^"\s]+)"?/);
        if (scriptMatch) {
          const target = scriptMatch[1];
          const ok = fs.existsSync(target);
          loadBearing(
            `hook command target exists: ${path.relative(PLUGIN_ROOT, target)}`,
            ok,
            ok ? null : `hook target not found: ${target}`,
          );
        }
      }
    }
  }
  loadBearing(
    "hooks.json: no catchall Bash matcher",
    !catchallFound,
    catchallFound ? "a Bash hook runs on every Bash call — blocks unrelated shell work" : null,
  );
  loadBearing(
    "hooks.json: ralph guard hook exists",
    hasRalphGuard,
    hasRalphGuard ? null : "ralph.mjs loses its hook-layer containment check without this",
  );
  loadBearing(
    "hooks.json: gate guard hook exists",
    hasGateGuard,
    hasGateGuard ? null : "gate.mjs loses its hook-layer containment check without this",
  );
}

// --- GATES ----------------------------------------------------------

function checkGates() {
  const dir = path.join(PLUGIN_ROOT, "gates");
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sh"));
  if (files.length === 0) {
    advisory("gates/ has at least one .sh", false);
    return;
  }
  for (const file of files) {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    if (!stat.isFile()) {
      loadBearing(`gate[${file}] is a regular file`, false, "not a regular file");
      continue;
    }
    // Executable bit: advisory. gate.mjs invokes via `spawn("bash", [scriptPath])`
    // so the executable bit is NOT required at runtime — bash reads the file
    // itself. chmod +x is still the recommended convention (signals intent,
    // allows direct invocation, matches typical shell-script hygiene).
    let executable = true;
    try {
      fs.accessSync(full, fs.constants.X_OK);
    } catch {
      executable = false;
    }
    advisory(
      `gate[${file}] is executable`,
      executable,
      executable ? null : "chmod +x recommended — runtime uses `bash <script>` so not required, but convention signals intent",
    );

    // Advisory: gates SHOULD declare a `# REMEDIATION:` hint so gate.mjs
    // can surface it on block. Not load-bearing (gates without remediation
    // still exit correctly), but surfaces weaker UX.
    const raw = fs.readFileSync(full, "utf8");
    const hasRemediation = /^\s*#\s*REMEDIATION:/m.test(raw);
    advisory(
      `gate[${file}] has REMEDIATION hint`,
      hasRemediation,
      hasRemediation ? null : "no `# REMEDIATION:` comment — block output will lack actionable hint",
    );
  }
}

// --- SCRIPTS --------------------------------------------------------

function checkScriptsParse() {
  // Every .mjs that ships must parse. We walk scripts/, verifiers/, and
  // tests/ — each is shipped code the runtime will execute. `node --check`
  // catches syntax errors without running the file.
  const roots = ["scripts", "verifiers", "tests"];
  for (const rel of roots) {
    const absRoot = path.join(PLUGIN_ROOT, rel);
    if (!fs.existsSync(absRoot)) continue;
    walkParse(absRoot);
  }
}

function walkParse(dir) {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      walkParse(full);
      continue;
    }
    if (!entry.endsWith(".mjs") && !entry.endsWith(".js")) continue;
    // Skip the validator itself to avoid recursion edge cases.
    if (full === fileURLToPath(import.meta.url)) continue;
    const { status, stderr } = spawnSync(process.execPath, ["--check", full], {
      encoding: "utf8",
    });
    const rel = path.relative(PLUGIN_ROOT, full);
    if (status !== 0) {
      loadBearing(`script parses: ${rel}`, false, stderr.split("\n")[0] || `exit ${status}`);
    } else {
      loadBearing(`script parses: ${rel}`, true);
    }
  }
}

// --- VERIFIERS ------------------------------------------------------

function checkVerifiers() {
  const dir = path.join(PLUGIN_ROOT, "verifiers");
  if (!fs.existsSync(dir)) {
    loadBearing("verifiers/ present", false, `missing: ${dir}`);
    return;
  }
  loadBearing("verifiers/ present", true);

  // Three category buckets must exist even if empty — the architectural
  // contract is "three kinds of verifier; know which kind yours is".
  const buckets = ["training-time", "inference-time", "without-groundtruth"];
  for (const b of buckets) {
    const abs = path.join(dir, b);
    const ok = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
    loadBearing(`verifiers/${b}/ bucket exists`, ok, ok ? null : `missing: ${abs}`);
  }

  // Smoke-block grep: every verifier .mjs in a category bucket must carry
  // an `import.meta.url === ...` guard so it can be run directly as a
  // self-test. This is how Phase B's "each with smoke test" invariant is
  // kept enforceable.
  const verifierFiles = [];
  for (const b of buckets) {
    const bucketDir = path.join(dir, b);
    if (!fs.existsSync(bucketDir)) continue;
    collectMjs(bucketDir, verifierFiles);
  }
  for (const f of verifierFiles) {
    const rel = path.relative(PLUGIN_ROOT, f);
    const raw = fs.readFileSync(f, "utf8");
    const hasSmoke = hasSmokeBlock(raw);
    loadBearing(
      `verifier[${rel}] has smoke block`,
      hasSmoke,
      hasSmoke ? null : "no `if (import.meta.url === …)` block — cannot be run standalone",
    );
  }

  // Boundary gate: invoke gates/verifier-boundaries.sh. If this exits
  // non-zero, the crown-jewel invariant (ground-truth leak at inference)
  // is broken.
  const boundaryScript = path.join(PLUGIN_ROOT, "gates", "verifier-boundaries.sh");
  if (!fs.existsSync(boundaryScript)) {
    loadBearing(
      "verifiers: boundary gate exists",
      false,
      `missing: ${boundaryScript}`,
    );
  } else {
    loadBearing("verifiers: boundary gate exists", true);
    const { status, stderr, stdout } = spawnSync(boundaryScript, [], {
      encoding: "utf8",
    });
    if (status === 0) {
      loadBearing("verifiers: boundary gate passes clean", true);
    } else {
      const preview = (stderr || stdout || "").split("\n").slice(0, 3).join(" | ");
      loadBearing(
        "verifiers: boundary gate passes clean",
        false,
        `exit ${status}: ${preview}`,
      );
    }
  }
}

function collectMjs(dir, out) {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) collectMjs(full, out);
    else if (entry.endsWith(".mjs")) out.push(full);
  }
}

// Smoke-block detection is the one check where a false-positive can hide
// a non-executable verifier. Adversarial review flagged two earlier
// variants: (a) raw-regex match picked up commented-out or stringified
// patterns; (b) even after comment-strip, the string variant still got
// through and one of the listed shapes was always-false at runtime
// (`fileURLToPath(process.argv[1])` returns the path, `import.meta.url`
// is a URL — they never equal).
//
// This pass strips comments AND string literals before the predicate so
// only live code paths can satisfy the check, then matches only the two
// shapes that are actually correct at runtime:
//   1. if (import.meta.url === `file://${process.argv[1]}`) { … }
//   2. if (import.meta.url === pathToFileURL(process.argv[1]).href) { … }
// The `fileURLToPath(process.argv[1])` comparison is structurally wrong
// (compares a URL to a path) and is no longer accepted.
function hasSmokeBlock(src) {
  const stripped = stripCommentsAndStrings(src);
  const shapes = [
    /\bif\s*\(\s*import\.meta\.url\s*===\s*STRLIT\s*\)/,
    /\bif\s*\(\s*import\.meta\.url\s*===\s*pathToFileURL\s*\(\s*process\.argv\[1\]\s*\)\s*\.href\s*\)/,
  ];
  return shapes.some((re) => re.test(stripped));
}

function stripCommentsAndStrings(src) {
  // Walk the source, track state transitions between code / line-comment /
  // block-comment / single-quote / double-quote / template-literal. Emit
  // code bytes verbatim; replace each FULL string literal (including nested
  // `${…}` interpolations in template literals) with the sentinel STRLIT.
  //
  // The key property the smoke-block predicate relies on is: after this
  // pass, `"anything"` or `\`\${x}\`` both appear in the output as the
  // single token STRLIT, whether or not they contained interpolations,
  // escapes, or embedded state-triggering characters. That lets the
  // regex shape 1 match `=== STRLIT` unambiguously without tripping over
  // whatever was inside the literal.
  let out = "";
  let i = 0;
  const n = src.length;
  let state = "code";

  while (i < n) {
    const c = src[i];
    const next = i + 1 < n ? src[i + 1] : "";

    if (state === "code") {
      if (c === "/" && next === "/") { state = "line-comment"; i += 2; continue; }
      if (c === "/" && next === "*") { state = "block-comment"; i += 2; continue; }
      if (c === "'") { i = skipSingleQuote(src, i + 1); out += "STRLIT"; continue; }
      if (c === '"') { i = skipDoubleQuote(src, i + 1); out += "STRLIT"; continue; }
      if (c === "`") { i = skipTemplate(src, i + 1); out += "STRLIT"; continue; }
      out += c;
      i += 1;
      continue;
    }

    if (state === "line-comment") {
      if (c === "\n") { state = "code"; out += "\n"; }
      i += 1;
      continue;
    }

    if (state === "block-comment") {
      if (c === "*" && next === "/") { state = "code"; i += 2; continue; }
      if (c === "\n") out += "\n";
      i += 1;
      continue;
    }
  }
  return out;
}

// Advance past the body of a single-quoted string literal (opening quote
// already consumed; returns the index after the closing quote).
function skipSingleQuote(src, start) {
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") return i + 1;
    i += 1;
  }
  return i;
}

function skipDoubleQuote(src, start) {
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") { i += 2; continue; }
    if (c === '"') return i + 1;
    i += 1;
  }
  return i;
}

// Template literal: consume through the closing backtick, including any
// nested `${…}` interpolations. Nested interpolations may themselves
// contain strings/templates, so recurse.
function skipTemplate(src, start) {
  let i = start;
  while (i < src.length) {
    const c = src[i];
    const next = i + 1 < src.length ? src[i + 1] : "";
    if (c === "\\") { i += 2; continue; }
    if (c === "`") return i + 1;
    if (c === "$" && next === "{") {
      i = skipInterpolation(src, i + 2);
      continue;
    }
    i += 1;
  }
  return i;
}

// Inside `${…}`, balance braces. Recurse on nested strings/templates so
// that inner `{` characters inside a string don't trick the depth counter.
function skipInterpolation(src, start) {
  let i = start;
  let depth = 1;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (c === "'") { i = skipSingleQuote(src, i + 1); continue; }
    if (c === '"') { i = skipDoubleQuote(src, i + 1); continue; }
    if (c === "`") { i = skipTemplate(src, i + 1); continue; }
    if (c === "{") { depth += 1; i += 1; continue; }
    if (c === "}") { depth -= 1; i += 1; continue; }
    i += 1;
  }
  return i;
}

// --- PLAN -----------------------------------------------------------

async function checkPlanLoads() {
  const planFile = path.join(PLUGIN_ROOT, "PLAN.md");
  if (!fs.existsSync(planFile)) {
    loadBearing("PLAN.md loads via plan-graph.mjs", false, "PLAN.md missing");
    return;
  }
  const loaderPath = path.join(PLUGIN_ROOT, "scripts", "lib", "plan-graph.mjs");
  if (!fs.existsSync(loaderPath)) {
    loadBearing("PLAN.md loads via plan-graph.mjs", false, "plan-graph.mjs missing");
    return;
  }
  try {
    const mod = await import(pathToFileURL(loaderPath).href);
    // Support either of the two conventional export names.
    const loader = mod.loadPlan || mod.parsePlan || mod.default;
    if (typeof loader !== "function") {
      loadBearing(
        "PLAN.md loads via plan-graph.mjs",
        false,
        "plan-graph.mjs exports no loadPlan/parsePlan function",
      );
      return;
    }
    const raw = fs.readFileSync(planFile, "utf8");
    const plan = loader(raw);
    const ok = plan && typeof plan === "object";
    loadBearing(
      "PLAN.md loads via plan-graph.mjs",
      ok,
      ok ? null : "loader returned non-object result",
    );
  } catch (err) {
    loadBearing("PLAN.md loads via plan-graph.mjs", false, err.message);
  }
}

// --- main -----------------------------------------------------------

const parsedManifest = checkPluginJson();
checkRootLayout();
checkCommands();
checkSkills();
checkAgents();
checkHooks();
checkGates();
checkScriptsParse();
checkVerifiers();
await checkPlanLoads();

const failed = results.filter((r) => !r.ok);
const loadBearingFailed = failed.filter((r) => r.severity === "load-bearing");
const advisoryFailed = failed.filter((r) => r.severity === "advisory");

const score = results.length === 0
  ? 0
  : Math.round((results.length - failed.length) * 10000 / results.length) / 100;

const payload = {
  plugin_root: PLUGIN_ROOT,
  plugin_name: parsedManifest?.name ?? null,
  plugin_version: parsedManifest?.version ?? null,
  checks_total: results.length,
  checks_passed: results.length - failed.length,
  checks_failed: failed.length,
  load_bearing_failed: loadBearingFailed.length,
  advisory_failed: advisoryFailed.length,
  score_pct: score,
  pass: loadBearingFailed.length === 0,
  results,
};

if (JSON_MODE) {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
} else {
  const pad = (s, n) => s + " ".repeat(Math.max(0, n - s.length));
  process.stdout.write(
    `flowforge validate — ${payload.plugin_name ?? "?"} v${payload.plugin_version ?? "?"}\n`,
  );
  process.stdout.write(
    `${payload.checks_passed}/${payload.checks_total} checks passed (${score}%), ` +
      `${loadBearingFailed.length} load-bearing + ${advisoryFailed.length} advisory failures\n\n`,
  );
  for (const r of results) {
    const mark = r.ok ? "OK" : r.severity === "advisory" ? "..." : "FAIL";
    const detail = r.detail ? ` — ${r.detail}` : "";
    process.stdout.write(`  [${pad(mark, 4)}] ${pad(r.name, 56)}${detail}\n`);
  }
  if (failed.length) {
    process.stdout.write(`\nFAILED (${failed.length}):\n`);
    for (const r of failed) {
      process.stdout.write(`  - [${r.severity}] ${r.name}: ${r.detail || ""}\n`);
    }
  }
}

// Exit 1 on any load-bearing failure. Advisory failures never fail the
// validator (they only affect the percentage score), so the 95/100 target
// lives on the score, and the 0-load-bearing-failures rule lives on the
// exit code.
process.exit(loadBearingFailed.length > 0 ? 1 : 0);
