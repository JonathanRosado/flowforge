#!/usr/bin/env node
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendEvent } from "./lib/state-log.mjs";
import { resolvePaths } from "./lib/paths.mjs";

const OWNER = "init";
const PHASE = "_init";

const SCRIPT_DIR = fileURLToPath(new URL(".", import.meta.url));
const PLUGIN_ROOT = resolve(SCRIPT_DIR, "..");
const PLAN_TEMPLATE = join(PLUGIN_ROOT, "PLAN-template.md");

const VERIFIER_CATEGORIES = [
  "training-time",
  "inference-time",
  "without-groundtruth",
];

const GATES_README = `# gates/

Each gate is a \`.sh\` file that the flowforge gate-runner executes via
\`node scripts/gate.mjs <gate-name> [--phase NAME] [--workspace DIR]\`.

## Conventions (enforced by gate-runner)

1. **Exit-code discipline.** Exit 0 = pass, non-zero = block. The gate runner
   logs \`gate_pass\` on 0 and \`gate_block\` on anything else.
2. **Remediation hint.** Put a \`# REMEDIATION: <one-line fix>\` comment near
   the top of the script. When the gate blocks, this line is surfaced to the
   user in stderr and recorded in the event log under \`extra.remediation\`.
3. **Name ↔ PLAN.md parity.** Name the file \`<gate-name>.sh\` and reference it
   from the matching phase's \`**Gate:**\` line in \`PLAN.md\`. The orchestrator
   and plan-graph loader assume this 1:1 mapping.

## Minimal example

\`\`\`bash
#!/usr/bin/env bash
# REMEDIATION: Run 'npm test' locally and fix failures before retrying this gate.
set -euo pipefail
npm test
\`\`\`

## Notes

- Scripts run with \`cwd\` = workspace root, not the \`gates/\` dir.
- The environment variable \`FLOWFORGE_GATE\` is set to the gate name — use it
  for logging, not as an authorization check.
- Path traversal and symlink escapes out of \`gates/\` are rejected by the
  gate-runner at resolve time; keep scripts inside this directory.
`;

const VERIFIER_README_BY_CATEGORY = {
  "training-time": `# verifiers/training-time/

Verifiers that need ground-truth labels or a held-out validation split at
*training time*. They compare model output to a known correct answer.

- Must NOT import from \`../inference-time/\` or \`../without-groundtruth/\`.
- Boundary enforcement: \`scripts/check-verifier-boundaries.sh\` (from the
  flowforge plugin root) greps for forbidden cross-category imports.
- Each verifier is an executable with an \`if (import.meta.url === …)\` smoke
  block so \`node verifier.mjs\` can be run in isolation.

Examples of training-time verifiers: exact-match accuracy, F1, BLEU,
classification metrics against a labeled corpus.
`,
  "inference-time": `# verifiers/inference-time/

Verifiers that run *during inference* with no ground-truth access. They
check consistency, format compliance, or structural invariants on model
output alone.

- Must NOT import from \`../training-time/\` or \`../without-groundtruth/\`.
- Boundary enforcement: \`scripts/check-verifier-boundaries.sh\` (from the
  flowforge plugin root).
- Each verifier exports a scoring function plus an \`if (import.meta.url === …)\`
  smoke block.

Examples: JSON-parseability, call-graph consistency, well-typedness,
idempotency checks.
`,
  "without-groundtruth": `# verifiers/without-groundtruth/

Verifiers that score outputs without labels and without inference-time
invariants — e.g., semantic plausibility, cross-sample agreement,
LLM-as-judge, rubric scoring.

- Must NOT import from \`../training-time/\` or \`../inference-time/\`.
- Boundary enforcement: \`scripts/check-verifier-boundaries.sh\` (from the
  flowforge plugin root).
- Each verifier returns a scalar in [0, 1] and clamps unparseable input to 0.

Examples: rubric-based judge, self-consistency, ensemble agreement.
`,
};

function usage() {
  return `Usage: init.mjs <target-dir> [--force]

Bootstraps a flowforge project in <target-dir>.

Creates:
  PLAN.md           (copied from the plugin's PLAN-template.md)
  STATE.jsonl       (empty file — flowforge will append events here)
  gates/            (with README explaining the gate convention)
  verifiers/{training-time,inference-time,without-groundtruth}/README.md

Emits a 'project_initialized' event to STATE.jsonl.

Arguments:
  <target-dir>      Where to initialize. '.' = current working directory.
                    Absolute (/abs/path) and '~/'-prefixed paths supported.
  --force           Overwrite PLAN.md if it already exists. Other files in
                    <target-dir> are preserved (never wipes the directory).
                    Also clears FLOWFORGE_STATE_DIR runtime artifacts if they
                    live under <target-dir>/.flowforge.
  --help, -h        Show this help.

Exit codes:
  0  success
  1  refused — PLAN.md exists and --force not passed, or target is unwritable
  2  usage error — missing/invalid arguments`;
}

function parseArgs(argv) {
  const out = { targetDir: null, force: false, help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") out.force = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("--")) {
      const err = new Error(`unknown flag: ${a}`);
      err.code = "EINIT_USAGE";
      throw err;
    } else positional.push(a);
  }
  if (positional.length > 1) {
    const err = new Error(`expected exactly one <target-dir>, got ${positional.length}`);
    err.code = "EINIT_USAGE";
    throw err;
  }
  out.targetDir = positional[0] ?? null;
  return out;
}

function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

// Resolve the user's <target-dir> argument to an absolute path. Accepts:
//   "."            → process.cwd()
//   "/abs/path"    → as-is
//   "~/rel"        → expanded
//   "relative/path"→ resolved against process.cwd()
function resolveTargetDir(raw) {
  if (!raw || typeof raw !== "string") {
    const err = new Error("target-dir is required");
    err.code = "EINIT_USAGE";
    throw err;
  }
  const expanded = expandHome(raw);
  if (expanded === ".") return resolve(process.cwd());
  if (isAbsolute(expanded)) return resolve(expanded);
  return resolve(process.cwd(), expanded);
}

function ensureDir(p) {
  try {
    mkdirSync(p, { recursive: true });
  } catch (err) {
    if (err && (err.code === "EACCES" || err.code === "EPERM" || err.code === "EROFS")) {
      const e = new Error(
        `cannot create ${p}: ${err.code} — the target directory is not writable ` +
          `(check ownership, mount options, and parent-dir permissions)`,
      );
      e.code = "EINIT_NOT_WRITABLE";
      throw e;
    }
    if (err && err.code === "ELOOP") {
      const e = new Error(`symlink loop detected while creating ${p}`);
      e.code = "EINIT_SYMLINK_LOOP";
      throw e;
    }
    if (err && err.code === "ENOENT") {
      // mkdirSync(..., {recursive:true}) throws ENOENT only when a path
      // component is a dangling symlink whose target doesn't exist.
      const e = new Error(
        `cannot create ${p}: path contains a dangling symlink (target missing)`,
      );
      e.code = "EINIT_DANGLING_SYMLINK";
      throw e;
    }
    throw err;
  }
}

// Why we don't wipe the target dir on --force: users almost always pass --force
// to re-seed a mis-initialized project after a failed previous run. Nuking
// their accumulated code would be a destructive surprise — `git init --force`
// and `npm init --force` both only overwrite the init's own artifacts.
// Our --force only overwrites PLAN.md and re-seeds the README files.
function copyTemplate(plan, target, force) {
  const targetPlan = join(target, "PLAN.md");
  if (existsSync(targetPlan) && !force) {
    const err = new Error(
      `refusing to overwrite existing PLAN.md at ${targetPlan} (pass --force to override)`,
    );
    err.code = "EINIT_PLAN_EXISTS";
    throw err;
  }
  if (!existsSync(plan)) {
    const err = new Error(
      `plugin PLAN template missing at ${plan} (flowforge plugin install may be broken)`,
    );
    err.code = "EINIT_TEMPLATE_MISSING";
    throw err;
  }
  // If the user has --force'd over a symlink, replace the link itself rather
  // than writing into its target — otherwise init would silently clobber PLAN.md
  // in some other project the link happens to point at.
  if (force && existsSync(targetPlan)) {
    try {
      const st = lstatSync(targetPlan);
      if (st.isSymbolicLink()) unlinkSync(targetPlan);
    } catch {}
  }
  copyFileSync(plan, targetPlan);
  return targetPlan;
}

function writeEmptyStateIfMissing(stateFile) {
  if (existsSync(stateFile)) {
    const st = statSync(stateFile);
    if (!st.isFile()) {
      const err = new Error(`state file path exists but is not a regular file: ${stateFile}`);
      err.code = "EINIT_STATE_NOT_FILE";
      throw err;
    }
    return false;
  }
  writeFileSync(stateFile, "");
  return true;
}

function writeReadmeIfMissing(path, content, force) {
  if (existsSync(path) && !force) return false;
  writeFileSync(path, content);
  return true;
}

// Why --force on a dir owned by another user is caught here: openSync("wx") on
// a pre-existing file throws, but a dir created by mkdirSync already exists and
// the mode inherited from the parent may not include our write bit. A symlink
// target that points at a read-only mount is a real-world ops footgun. A
// dangling symlink (target missing) surfaces as ENOENT on realpath — we let
// mkdirSync below create the backing dir if possible, or fail loudly.
function preflightWritable(dir) {
  try {
    const real = realpathSync(dir);
    const st = statSync(real);
    if (!st.isDirectory()) {
      const err = new Error(`target exists but is not a directory: ${dir} (resolves to ${real})`);
      err.code = "EINIT_NOT_DIR";
      throw err;
    }
  } catch (err) {
    if (err && err.code === "ENOENT") return; // we'll mkdir below
    if (err && err.code === "ELOOP") {
      const e = new Error(`target is a symlink loop: ${dir}`);
      e.code = "EINIT_SYMLINK_LOOP";
      throw e;
    }
    if (err && err.code === "EINIT_NOT_DIR") throw err;
    const e = new Error(`cannot stat target dir ${dir}: ${err.message}`);
    e.code = "EINIT_PREFLIGHT";
    throw e;
  }
}

export async function runInit({ targetDir, force = false, stdoutWrite, stderrWrite } = {}) {
  const out = stdoutWrite ?? ((s) => process.stdout.write(s));
  const err = stderrWrite ?? ((s) => process.stderr.write(s));

  let target;
  try {
    target = resolveTargetDir(targetDir);
  } catch (e) {
    err(`ERROR: ${e.message}\n`);
    return 2;
  }

  try {
    preflightWritable(target);
  } catch (e) {
    err(`ERROR: ${e.message}\n`);
    return 1;
  }

  try {
    ensureDir(target);
  } catch (e) {
    err(`ERROR: ${e.message}\n`);
    return 1;
  }

  let planPath;
  try {
    planPath = copyTemplate(PLAN_TEMPLATE, target, force);
  } catch (e) {
    err(`ERROR: ${e.message}\n`);
    return 1;
  }

  // STATE.jsonl + gates/ + verifiers/{...}/ live in the project-local workspace.
  // We DO NOT honor FLOWFORGE_STATE_DIR here on purpose: init is the one-time
  // bootstrap where the runtime paths get laid down. The override exists for
  // *running* flowforge against an alternate state dir (tests, CI).
  // BUT — when the caller has set FLOWFORGE_STATE_DIR, appendEvent will resolve
  // the state file inside that override, which is the correct isolation for
  // tests that don't want to write into the plugin install dir.
  // Always create the project-root STATE.jsonl (the brief's contract — a
  // zero-byte file users can `ls` and see). The *event* we emit goes to
  // resolvePaths(target).stateFile, which is:
  //   - FLOWFORGE_STATE_DIR/STATE.jsonl when the override is set (tests), OR
  //   - target/.flowforge/STATE.jsonl by default (runtime convention).
  // In the default case the top-level STATE.jsonl stays empty and the real
  // event log lives under .flowforge/, matching gate/ralph/dispatch. The
  // integration test sets FLOWFORGE_STATE_DIR=<target> so the two converge.
  const stateFile = join(target, "STATE.jsonl");
  writeEmptyStateIfMissing(stateFile);

  const gatesDir = join(target, "gates");
  let paths;
  try {
    ensureDir(gatesDir);
    for (const cat of VERIFIER_CATEGORIES) ensureDir(join(target, "verifiers", cat));
    paths = resolvePaths(target);
    ensureDir(paths.stateDir);
    if (!existsSync(paths.stateFile)) writeFileSync(paths.stateFile, "");
  } catch (e) {
    err(`ERROR: ${e.message}\n`);
    return 1;
  }

  const gatesReadme = writeReadmeIfMissing(
    join(gatesDir, "README.md"),
    GATES_README,
    force,
  );

  const verifierReadmes = [];
  for (const cat of VERIFIER_CATEGORIES) {
    const d = join(target, "verifiers", cat);
    verifierReadmes.push(
      writeReadmeIfMissing(join(d, "README.md"), VERIFIER_README_BY_CATEGORY[cat], force),
    );
  }

  appendEvent(paths.stateFile, {
    phase: PHASE,
    event_type: "project_initialized",
    owner: OWNER,
    extra: {
      target_dir: target,
      plan_path: planPath,
      force,
      template_source: PLAN_TEMPLATE,
      created: {
        gates_readme: gatesReadme,
        verifier_readmes: verifierReadmes.filter(Boolean).length,
      },
    },
  });

  out(`flowforge initialized at ${target}\n`);
  out(`  PLAN.md        -> ${planPath}\n`);
  out(`  STATE.jsonl    -> ${stateFile}${paths.stateFile !== stateFile ? ` (events -> ${paths.stateFile})` : ""}\n`);
  out(`  gates/         -> ${gatesDir}\n`);
  out(`  verifiers/     -> ${join(target, "verifiers")}\n`);
  // Shell-quote the target in the next-step hint so a spaced path copy-pastes correctly.
  const shellQuoted = `'${target.replace(/'/g, "'\\''")}'`;
  out(
    `\nNext: run '/flowforge:interview ${shellQuoted}' to drive the upfront interview ` +
      `that produces a PLAN.md with a machine-verifiable gate on every phase. ` +
      `If you prefer to hand-author PLAN.md, edit it directly and then bypass ` +
      `the interview gate with 'node scripts/interview.mjs skip --workspace ${shellQuoted} ` +
      `--reason hand-authored'.\n`,
  );
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`ERROR: ${e.message}\n\n${usage()}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(usage() + "\n");
    process.exit(0);
  }
  if (!args.targetDir) {
    process.stderr.write(`ERROR: <target-dir> is required\n\n${usage()}\n`);
    process.exit(2);
  }
  const code = await runInit({ targetDir: args.targetDir, force: args.force });
  process.exit(code);
}
