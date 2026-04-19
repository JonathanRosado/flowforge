import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlan, loadPlan } from '../scripts/lib/plan-graph.mjs';

async function withTempPlan(content, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'flowforge-plan-'));
  const path = join(dir, 'PLAN.md');
  try {
    await writeFile(path, content, 'utf8');
    return await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('valid plan with 3 phases parses frontmatter and phase fields', () => {
  const src = `---
project: demo
goal: ship it
target_score: 3.0
enabled: true
owner: null
---

# Top heading ignored

## Phase A — Core primitives

**Gate:** all unit tests pass

| Deliverable | File | Ralph-able? | Verifier |
|---|---|---|---|
| State log writer | scripts/lib/state-log.mjs | yes | tests/state-log.test.mjs |
| Plan loader | scripts/lib/plan-graph.mjs | yes | tests/plan-graph.test.mjs |

## Phase B — Verifiers

- **Gate:** boundary grep exits 0
- **Verifier:** scripts/check-boundaries.sh

## Phase C — Integration

**Gate B → C:** round-trip test passes

- Dispatch helper
- Init command
`;
  const plan = parsePlan(src);
  assert.deepEqual(plan.frontmatter, {
    project: 'demo',
    goal: 'ship it',
    target_score: 3.0,
    enabled: true,
    owner: null,
  });
  assert.equal(plan.phases.length, 3);
  assert.equal(plan.phases[0].name, 'Phase A — Core primitives');
  assert.ok(plan.phases[0].gate && plan.phases[0].gate.toLowerCase().includes('unit tests'));
  assert.ok(Array.isArray(plan.phases[0].deliverables));
  assert.ok(plan.phases[0].deliverables.length >= 2);
  assert.equal(plan.phases[1].name, 'Phase B — Verifiers');
  assert.ok(plan.phases[1].gate && plan.phases[1].gate.includes('boundary grep'));
  assert.ok(plan.phases[1].verifier && plan.phases[1].verifier.includes('check-boundaries'));
  assert.equal(plan.phases[2].name, 'Phase C — Integration');
  assert.ok(plan.phases[2].raw_markdown.includes('Dispatch helper'));
});

test('missing frontmatter returns empty object and still parses phases', () => {
  const src = `# Intro

## Phase A — Alpha
**Gate:** start
## Phase B — Beta
**Gate:** end
`;
  const plan = parsePlan(src);
  assert.deepEqual(plan.frontmatter, {});
  assert.equal(plan.phases.length, 2);
  assert.equal(plan.phases[0].name, 'Phase A — Alpha');
});

test('malformed YAML throws with line number in message', () => {
  const src = `---
project: demo
  nested: bad
---

## Phase A — test
`;
  assert.throws(
    () => parsePlan(src),
    err => {
      assert.ok(err instanceof SyntaxError);
      assert.match(err.message, /line \d+/);
      assert.equal(err.line, 3);
      return true;
    },
  );
});

test('frontmatter without closing fence throws with line number', () => {
  const src = `---
project: demo
goal: unclosed
`;
  assert.throws(() => parsePlan(src), /line \d+/);
});

test('empty phases section yields empty phases array', () => {
  const src = `---
project: demo
---

# Just prose

No phase headings here, just narrative.
`;
  const plan = parsePlan(src);
  assert.deepEqual(plan.frontmatter, { project: 'demo' });
  assert.deepEqual(plan.phases, []);
});

test('CRLF line endings and BOM are tolerated', () => {
  const src = '\uFEFF---\r\nproject: demo\r\n---\r\n\r\n## Phase A — Alpha\r\n**Gate:** go\r\n';
  const plan = parsePlan(src);
  assert.equal(plan.frontmatter.project, 'demo');
  assert.equal(plan.phases.length, 1);
  assert.match(plan.phases[0].gate, /go/);
});

test('YAML values containing colons (quoted) parse correctly', () => {
  const src = `---
url: "https://example.com:8080/path"
ratio: '3:1'
score: 3.5
---
`;
  const plan = parsePlan(src);
  assert.equal(plan.frontmatter.url, 'https://example.com:8080/path');
  assert.equal(plan.frontmatter.ratio, '3:1');
  assert.equal(plan.frontmatter.score, 3.5);
});

test('UTF-16 input is rejected explicitly instead of silently returning empty', () => {
  const utf16 = Buffer.from('---\nproject: demo\n---\n## Phase A\n', 'utf16le').toString('binary');
  assert.throws(() => parsePlan(utf16), /UTF-8/);
});

test('unsupported heading level for Phase is a hard error (not silent merge)', () => {
  const src = `## Phase A — Alpha
- keep

#### Phase B — lost
- hidden
`;
  assert.throws(() => parsePlan(src), /unsupported heading level/);
});

test('trailing garbage after double-quoted string is rejected', () => {
  const src = `---
title: "ok" junk
---
`;
  assert.throws(() => parsePlan(src), /trailing garbage/);
});

test('transition header (Gate A -> B) does not shadow the real Gate field', () => {
  const src = `## Phase B — title

**Gate A → B:** both phase-A deliverables land.

**Gate:** orchestrator round-trip test passes + boundary grep exits 0.
`;
  const plan = parsePlan(src);
  assert.equal(plan.phases.length, 1);
  assert.match(plan.phases[0].gate, /orchestrator round-trip/);
  assert.doesNotMatch(plan.phases[0].gate, /phase-A deliverables land/);
});

test('multi-paragraph Gate body is joined until blank line or next field', () => {
  const src = `## Phase A — alpha

**Gate:** all unit tests pass
and the structural validator smoke test returns clean.

**Verifier:** scripts/validate.mjs
`;
  const plan = parsePlan(src);
  assert.match(plan.phases[0].gate, /all unit tests pass/);
  assert.match(plan.phases[0].gate, /structural validator/);
  assert.doesNotMatch(plan.phases[0].gate, /validate\.mjs/);
});

test('Gate field that spans a bullet list captures the continuation', () => {
  const src = `## Phase A — alpha

**Gate:** all of:
- lint exits 0
- tests pass
- boundary grep exits 0

**Verifier:** tests/all.test.mjs
`;
  const plan = parsePlan(src);
  assert.match(plan.phases[0].gate, /lint exits 0/);
  assert.match(plan.phases[0].gate, /boundary grep/);
  assert.doesNotMatch(plan.phases[0].gate, /all\.test\.mjs/);
});

test('only transition header present, no standalone Gate: returns null', () => {
  const src = `## Phase C — charlie

**Gate B → C:** boundary grep exits 0 and all Phase-B tests pass.

Some other prose.
`;
  const plan = parsePlan(src);
  assert.equal(plan.phases[0].gate, null);
});

test('actual flowforge PLAN.md parses without throwing (self-integration)', async () => {
  const plan = await loadPlan(new URL('../PLAN.md', import.meta.url));
  assert.ok(plan);
  assert.ok(plan.frontmatter && typeof plan.frontmatter === 'object');
  assert.ok(Array.isArray(plan.phases));
});
