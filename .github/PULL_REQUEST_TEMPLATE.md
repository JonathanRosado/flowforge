## What this PR does

<!-- One or two sentences on the change and why it matters. -->

## Related issue

<!-- Link the issue this PR addresses. If there isn't one, explain here why
the change is still needed (bug fixes for obvious regressions are fine
without a prior issue; feature work typically isn't). -->

Closes #

## Checklist

- [ ] Tests added/updated for any behavior change (`tests/*.test.mjs`).
- [ ] `node --test tests/*.test.mjs` passes locally.
- [ ] `node scripts/validate-plugin.mjs` reports 100% (0 load-bearing failures).
- [ ] `CHANGELOG.md` entry added under the appropriate version.
- [ ] No new runtime dependencies (flowforge is zero-dep by design).
- [ ] Hardcoded paths replaced with `${CLAUDE_PLUGIN_ROOT}` / `${FLOWFORGE_STATE_DIR}` / workspace-relative where applicable.
- [ ] Scope is one change. Drive-by cleanup is a separate PR.

## How was this tested?

<!-- Be concrete. "Added X test" plus "ran the hello-phases example end-to-end" is the floor. -->

## Screenshots / log excerpts (if applicable)

<!-- STATE.jsonl tail, diagnose output, or terminal capture for UX-visible changes. -->
