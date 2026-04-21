# Contributing to flowforge

Thanks for your interest. flowforge is a small, focused plugin and the
surface area is intentionally narrow — before you open a large PR, please
skim the [architecture doc](docs/authoring-guide.md) and the non-goals
listed in the [README](README.md#non-goals) to confirm the change fits
the project's shape.

---

## Quick start for contributors

```bash
git clone https://github.com/JonathanRosado/flowforge.git
cd flowforge
node --test tests/*.test.mjs    # 365 tests, should all pass
node scripts/validate-plugin.mjs # structural validator, should report 100%
```

Requirements: **Node.js ≥ 20** (tested on 20.x and 22.x in CI).

---

## Where to start

- **Bug reports:** open an issue using the Bug Report template. Include
  the minimal reproduction steps, the expected vs. actual behavior, and
  the output of `/flowforge:diagnose --last 100` if the bug is runtime.
- **Feature requests:** open an issue using the Feature Request template.
  Be concrete about the phase-graph workload you're trying to express —
  flowforge is designed for long-horizon multi-phase projects, not
  generic workflow orchestration.
- **Code contributions:** for anything non-trivial, please open an issue
  first so we can confirm the change aligns with the design goals before
  you invest in the PR.

---

## Design principles

flowforge is opinionated. These principles explain why certain requests
may be declined even if the code is clean:

1. **Bounded context over omniscience.** Every specialist loads only its
   own skill. A generalist agent that reads the whole project guide on
   every invocation is an anti-pattern.
2. **Verifiers over vibes.** Automatic phase progression is gated by
   scripts, not by agent judgment. Phases that can't be machine-verified
   belong to builders/researchers, not to Ralph loops.
3. **Event log is the source of truth.** `PLAN.md` is the phase-graph
   table of contents. `STATE.jsonl` is what actually happened. Never
   confuse the two.
4. **Fail loud, unblock specific.** Every gate that blocks tells the user
   what's wrong *and exactly how to fix it*. Generic errors are bugs.
5. **Budget everything.** Iterations, turns, tool calls, tokens, money.
   No unbounded loops.
6. **Degrade gracefully.** If cowork or another MCP dependency is
   missing, individual features return a structured "block with
   remediation" — the plugin doesn't crash.
7. **Separation of concerns is enforced, not documented.** Directory
   boundaries, import rules, tool permissions — make the wrong thing
   hard to do, not just discouraged.

If a change would weaken any of these, it probably shouldn't land.

---

## Pull request expectations

- **Tests.** Any behavior change needs a test under `tests/`. The
  existing tests demonstrate the style (pure-function unit tests plus
  scripted integration runs via `execFileSync`). Coverage for the happy
  path AND at least one failure path is the floor.
- **Validator green.** `node scripts/validate-plugin.mjs` must report
  100% before merge. The validator is 133 checks across plugin manifest,
  skills, agents, hooks, gates, scripts, verifier buckets, and the
  repository PLAN.md.
- **Don't break the phase-graph dogfood.** This plugin eats its own
  dog food: flowforge was built in four phases using flowforge itself
  (see [`PLAN.md`](PLAN.md) and [`CHANGELOG.md`](plugins/cowork/CHANGELOG.md)).
  The example at `examples/hello-phases/` runs end-to-end as a
  regression test in CI.
- **CHANGELOG entry.** If your change is user-visible, add an entry to
  `CHANGELOG.md` under an unreleased section.
- **Conservative scope.** One change per PR. A "drive-by cleanup"
  bundled with a feature PR makes review harder and is usually rejected
  on that basis alone.

---

## Commit messages

Follow the style in `git log --oneline` — short imperative subject line,
then a blank line, then a body that explains *why* the change matters
and what changed (not what the diff says).

---

## Style

- **No comments explaining what the code does.** Only explain *why* when
  the reason is non-obvious (a hidden constraint, a subtle invariant, a
  workaround for a specific bug). Well-named identifiers do the rest.
- **Prefer editing existing files** to creating new ones. flowforge's
  surface area is small on purpose.
- **Node ≥ 20 native APIs only.** No external dependencies. The plugin
  installs via `package.json` with zero runtime deps, and tests run
  under `node --test`.
- **Scripts honor `FLOWFORGE_STATE_DIR` and `CLAUDE_PLUGIN_ROOT`**.
  Never hardcode absolute paths.

---

## Licensing

By contributing, you agree that your contributions will be licensed
under the same [MIT License](LICENSE) that covers the rest of the
project.
