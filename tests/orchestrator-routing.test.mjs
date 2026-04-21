import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlan } from "../scripts/lib/plan-graph.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const ORCH_PATH = join(REPO_ROOT, "agents", "flowforge-orchestrator.md");
const SKILLS_DIR = join(REPO_ROOT, "skills");

// Expected specialist skills — the plan fixes these four as routable by the
// orchestrator. Each one maps to a work type the orchestrator dispatches.
const EXPECTED_SKILLS = ["builder", "auditor", "ralph-runner", "researcher"];

// Non-routable skills operate outside the orchestrator's phase-dispatch loop
// (bootstrap, out-of-band utilities). They must exist in skills/ but must NOT
// appear in the routing table — the orchestrator never dispatches them.
// interviewer runs once at project bootstrap via /flowforge:interview, before
// the phase graph exists; routing it would be a category error.
const NON_ROUTABLE_SKILLS = ["interviewer"];

function splitFrontmatter(text) {
  if (!text.startsWith("---")) {
    throw new Error("missing frontmatter opening fence");
  }
  const lines = text.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) { end = i; break; }
  }
  if (end === -1) throw new Error("missing frontmatter closing fence");
  return {
    frontmatter: lines.slice(1, end).join("\n"),
    body: lines.slice(end + 1).join("\n"),
  };
}

// Minimal flat-YAML key reader: top-level `key: value` pairs only. Matches the
// convention used by plan-graph.mjs (nested YAML is deliberately unsupported).
function extractScalarField(frontmatter, field) {
  const re = new RegExp(`^${field}\\s*:\\s*(.+)$`, "m");
  const m = frontmatter.match(re);
  if (!m) return null;
  let v = m[1].trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v;
}

function readSkill(name) {
  const path = join(SKILLS_DIR, name, "SKILL.md");
  assert.ok(existsSync(path), `expected ${path} to exist`);
  const text = readFileSync(path, "utf8");
  const { frontmatter, body } = splitFrontmatter(text);
  return {
    path,
    frontmatter,
    body,
    name: extractScalarField(frontmatter, "name"),
    description: extractScalarField(frontmatter, "description"),
  };
}

// Parse the markdown routing table out of the orchestrator agent file. The
// orchestrator declares its table under a "Routing table" heading, and each row
// maps a work type to a specialist skill. We extract the skill names from the
// second column.
function parseRoutingTable(orchestratorText) {
  const lines = orchestratorText.split("\n");
  let inTable = false;
  let headerDone = false;
  const rows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inTable) {
      if (/^Routing table/i.test(trimmed) || /^##\s+\d\.\s+Routing table/i.test(line)) {
        inTable = "pending";
      }
      if (inTable === "pending" && trimmed.startsWith("|") && trimmed.endsWith("|")) {
        inTable = true;
        headerDone = false;
        const cells = trimmed.slice(1, -1).split("|").map(c => c.trim());
        rows.push({ _header: true, cells });
        continue;
      }
      continue;
    }
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cells = trimmed.slice(1, -1).split("|").map(c => c.trim());
      if (!headerDone && cells.every(c => /^:?-+:?$/.test(c))) {
        headerDone = true;
        continue;
      }
      if (headerDone) rows.push({ _header: false, cells });
    } else if (trimmed === "" && headerDone) {
      // table ended on first blank line after body
      break;
    }
  }
  return rows.filter(r => !r._header);
}

// Tokenize a description for overlap comparison. We strip markdown, punctuation,
// and very short filler words; we keep everything else as a bag of tokens. Only
// used for heuristic overlap detection — not exact.
const STOPWORDS = new Set([
  "a","an","the","and","or","of","to","in","on","for","is","are","be","with",
  "by","at","as","from","that","this","it","its","not","no","do","does","when",
  "where","what","why","how","which","use","used","uses","into","only","if",
  "any","all","one","two","three","per","via","up","down","out","over","under",
  "phase","flowforge","inside","during","before","after","then","but","so",
  "also","named","specific","concrete","named,","etc","etc.","skill","task"
]);

function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/[`*_\[\]()<>]/g, " ")
    .replace(/[^a-z0-9\-]+/g, " ")
    .split(/\s+/)
    .filter(t => t.length >= 4 && !STOPWORDS.has(t));
}

function jaccard(aTokens, bTokens) {
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

test("orchestrator agent file exists and has required frontmatter", () => {
  assert.ok(existsSync(ORCH_PATH), `missing ${ORCH_PATH}`);
  const text = readFileSync(ORCH_PATH, "utf8");
  const { frontmatter } = splitFrontmatter(text);
  const name = extractScalarField(frontmatter, "name");
  const description = extractScalarField(frontmatter, "description");
  assert.equal(name, "flowforge-orchestrator");
  assert.ok(description && description.length > 40, "description must be specific, not a stub");
});

test("every expected specialist skill exists with required frontmatter", () => {
  for (const n of EXPECTED_SKILLS) {
    const s = readSkill(n);
    assert.equal(s.name, n, `${s.path}: frontmatter name must equal directory name`);
    assert.ok(
      s.description && s.description.length > 40,
      `${s.path}: description must be specific`,
    );
  }
});

test("routing table maps each phase/work-type to exactly one skill name", () => {
  const text = readFileSync(ORCH_PATH, "utf8");
  const rows = parseRoutingTable(text);
  assert.ok(rows.length >= 4, `expected ≥4 routing rows, got ${rows.length}`);
  const workTypeCounts = new Map();
  for (const { cells } of rows) {
    assert.ok(cells.length >= 2, `row too narrow: ${JSON.stringify(cells)}`);
    const workType = cells[0];
    const skillField = cells[1];
    // Second column must name exactly one skill (no " / " splits, no "or").
    assert.ok(
      !/\bor\b/i.test(skillField) && !skillField.includes(" / "),
      `row "${workType}" → "${skillField}" resolves to multiple skills`,
    );
    workTypeCounts.set(workType, (workTypeCounts.get(workType) || 0) + 1);
  }
  for (const [wt, c] of workTypeCounts) {
    assert.equal(c, 1, `work type "${wt}" appears ${c} times; must be exactly 1`);
  }
});

test("every skill name referenced in routing table has a matching SKILL.md", () => {
  const text = readFileSync(ORCH_PATH, "utf8");
  const rows = parseRoutingTable(text);
  const tableSkills = new Set();
  for (const { cells } of rows) {
    // The skill name is wrapped in backticks in the orchestrator's table.
    const m = cells[1].match(/`([a-z][a-z0-9-]*)`/);
    assert.ok(m, `row "${cells[0]}" has no backticked skill name: "${cells[1]}"`);
    tableSkills.add(m[1]);
  }
  for (const s of tableSkills) {
    const skillPath = join(SKILLS_DIR, s, "SKILL.md");
    assert.ok(existsSync(skillPath), `routing table references "${s}" but ${skillPath} is missing`);
  }
  // And every existing routable skill directory should be referenced —
  // otherwise the orchestrator has an orphan specialist. Non-routable skills
  // (e.g. interviewer, which runs at bootstrap before phases exist) are
  // exempt; see NON_ROUTABLE_SKILLS above.
  const existingSkills = readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);
  for (const s of existingSkills) {
    if (NON_ROUTABLE_SKILLS.includes(s)) continue;
    assert.ok(
      tableSkills.has(s),
      `skill "${s}" exists at ${join(SKILLS_DIR, s)} but is not referenced in the routing table`,
    );
  }
});

test("no two specialist skills have overlapping trigger descriptions (Jaccard < 0.35)", () => {
  const JACCARD_CEILING = 0.35;
  const skills = EXPECTED_SKILLS.map(readSkill);
  const tokenized = skills.map(s => ({ name: s.name, tokens: tokenize(s.description) }));
  const collisions = [];
  for (let i = 0; i < tokenized.length; i++) {
    for (let j = i + 1; j < tokenized.length; j++) {
      const jac = jaccard(tokenized[i].tokens, tokenized[j].tokens);
      if (jac >= JACCARD_CEILING) {
        collisions.push({ a: tokenized[i].name, b: tokenized[j].name, jaccard: jac.toFixed(3) });
      }
    }
  }
  assert.deepEqual(
    collisions,
    [],
    `skill descriptions overlap too heavily — auto-invocation will be ambiguous: ${JSON.stringify(collisions)}`,
  );
});

test("every SKILL.md has valid frontmatter with required name + description", () => {
  const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);
  for (const n of dirs) {
    const s = readSkill(n);
    assert.ok(s.name, `${s.path}: frontmatter 'name' is required`);
    assert.ok(s.description, `${s.path}: frontmatter 'description' is required`);
    assert.equal(s.name, n, `${s.path}: 'name' must match directory`);
  }
});

// --- Routing-behavior tests (exercise actual specialist selection, not just table format) ---

// routeRequest encodes the orchestrator's documented tiebreaker rules from
// agents/flowforge-orchestrator.md section 3. Keeping this here (not in
// production code) on purpose — the rules live in the agent's markdown for
// the model to read; this is the test's authoritative interpretation of them.
// If the rules in the agent change, this function must change alongside them.
function routeRequest({ intent, ralphable = null, verifierPath = null, maxIter = null, planHasPhase = true }) {
  if (!planHasPhase) return { skill: null, reason: "phase_not_in_plan" };
  if (intent === "ralph_loop" && ralphable === true && verifierPath && Number.isInteger(maxIter) && maxIter > 0) {
    return { skill: "ralph-runner", reason: "rule_1_ralphable_with_verifier_and_budget" };
  }
  if (intent === "implement" || intent === "fix_bug" || intent === "write_test" || intent === "create_file") {
    return { skill: "builder", reason: "rule_2_source_edit" };
  }
  if (intent === "audit_phase" || intent === "verify_gate" || intent === "end_of_phase_signoff") {
    return { skill: "auditor", reason: "rule_3_end_of_phase_verification" };
  }
  if (intent === "research" || intent === "survey_libs" || intent === "read_docs") {
    return { skill: "researcher", reason: "rule_4_read_only_external_investigation" };
  }
  return { skill: null, reason: "no_rule_matched_escalate" };
}

test("PLAN.md loads and every non-Phase-A phase in the plan maps to at least one routable specialist", async () => {
  const planPath = join(REPO_ROOT, "PLAN.md");
  const source = readFileSync(planPath, "utf8");
  const plan = parsePlan(source);
  assert.ok(plan.phases.length > 0, "PLAN.md must parse at least one phase");

  // For each phase, at least one of the four specialists must plausibly handle
  // its work. We don't assert a 1:1 phase→skill mapping (phases are
  // multi-deliverable); we assert the routing space is not vacuous per phase.
  const routingSkills = new Set(EXPECTED_SKILLS);
  for (const phase of plan.phases) {
    // Every phase has either deliverables (implementation = builder) or an
    // audit step (end-of-phase verification = auditor). A plan phase with
    // neither is malformed.
    const hasDeliverables = Array.isArray(phase.deliverables) && phase.deliverables.length > 0;
    const hasGate = typeof phase.gate === "string" && phase.gate.length > 0;
    const plausibleSkills = [];
    if (hasDeliverables) plausibleSkills.push("builder");
    if (hasGate) plausibleSkills.push("auditor");
    if (phase.ralphable === true) plausibleSkills.push("ralph-runner");
    assert.ok(
      plausibleSkills.length > 0,
      `${phase.name}: no plausible specialist (no deliverables, no gate, no ralph) — phase is malformed`,
    );
    for (const s of plausibleSkills) {
      assert.ok(routingSkills.has(s), `${phase.name}: routed to unknown skill "${s}"`);
    }
  }
});

test("synthetic user requests route to exactly one skill via the tiebreaker rules", () => {
  const requests = [
    {
      label: "implement the X module",
      input: { intent: "implement", ralphable: false, verifierPath: null, maxIter: null },
      expected: "builder",
    },
    {
      label: "run Ralph on tests/foo.test.mjs to converge Phase B deliverable",
      input: { intent: "ralph_loop", ralphable: true, verifierPath: "tests/foo.test.mjs", maxIter: 50 },
      expected: "ralph-runner",
    },
    {
      label: "verify Phase A — end-of-phase signoff",
      input: { intent: "audit_phase", ralphable: false, verifierPath: null, maxIter: null },
      expected: "auditor",
    },
    {
      label: "research authentication approaches for Phase C",
      input: { intent: "research" },
      expected: "researcher",
    },
    {
      label: "fix a bug in a non-ralphable deliverable — should route to builder, not ralph-runner",
      input: { intent: "fix_bug", ralphable: false, verifierPath: "tests/foo.test.mjs", maxIter: 50 },
      expected: "builder",
    },
    {
      label: "ralph_loop intent but ralphable=false — must NOT pick ralph-runner, falls through to builder? no — falls through to escalate",
      input: { intent: "ralph_loop", ralphable: false, verifierPath: "tests/foo.test.mjs", maxIter: 50 },
      expected: null, // rule 1 fails (ralphable=false); no other intent match; escalate
    },
  ];
  for (const { label, input, expected } of requests) {
    const { skill } = routeRequest(input);
    assert.equal(
      skill,
      expected,
      `request "${label}": expected skill=${expected}, got skill=${skill}`,
    );
  }
});

test("a request targeting a phase not in PLAN.md escalates instead of silently picking", () => {
  // The orchestrator's hard rule (section 3 + section 7) forbids inventing a
  // phase name. If the caller hands us a phase absent from PLAN.md, the right
  // outcome is escalation, not a default-to-builder fallback.
  const planPath = join(REPO_ROOT, "PLAN.md");
  const source = readFileSync(planPath, "utf8");
  const plan = parsePlan(source);
  const planPhaseNames = new Set(plan.phases.map(p => p.name));

  const fakePhaseName = "Phase Z — totally made up";
  assert.ok(!planPhaseNames.has(fakePhaseName), "test setup: fakePhaseName must be absent from PLAN.md");

  const { skill, reason } = routeRequest({
    intent: "implement",
    ralphable: false,
    verifierPath: null,
    maxIter: null,
    planHasPhase: false, // simulates orchestrator's check that the phase exists in PLAN.md
  });
  assert.equal(skill, null, `unmatched phase must not silently route; got skill=${skill}`);
  assert.equal(reason, "phase_not_in_plan", `escalation reason must be phase_not_in_plan, got ${reason}`);
});
