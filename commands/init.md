---
description: Bootstrap a flowforge project — copies PLAN-template, seeds STATE.jsonl, creates gates/ and verifiers/ scaffolding
argument-hint: '<target-dir> [--force]'
allowed-tools: Bash(node:*)
---

Run:

```bash
# $ARGUMENTS is a single unquoted string the harness substitutes. `for word
# in $ARGUMENTS` word-splits it on IFS, which shatters a spaced path like
# `~/my projects/foo` into three tokens. We work around this by extracting
# the known flags (never contain spaces) and rejoining everything else into
# one positional target-dir value.
FLOWFORGE_INIT_FLAGS=()
FLOWFORGE_INIT_PATH=""
FLOWFORGE_INIT_SAW_PATH=0
for word in $ARGUMENTS; do
  # Reject any token with shell metacharacters — no injection surface.
  case "$word" in
    *[\|\&\;\<\>\(\)\`\$\\\"\'\*\?\[\]\{\}\!\#]*) continue ;;
  esac
  case "$word" in
    --force|--help|-h)
      FLOWFORGE_INIT_FLAGS+=("$word")
      ;;
    .|[~]|/*|[~]/*|[A-Za-z0-9_.-]*)
      # Re-stitch word-split spaced paths: every non-flag token gets joined
      # back with a single space, preserving user intent for paths that the
      # harness's unquoted expansion broke apart.
      if [ "$FLOWFORGE_INIT_SAW_PATH" = "0" ]; then
        FLOWFORGE_INIT_PATH="$word"
        FLOWFORGE_INIT_SAW_PATH=1
      else
        FLOWFORGE_INIT_PATH="$FLOWFORGE_INIT_PATH $word"
      fi
      ;;
    *) ;;
  esac
done
if [ "$FLOWFORGE_INIT_SAW_PATH" = "1" ]; then
  node "${CLAUDE_PLUGIN_ROOT}/scripts/init.mjs" "$FLOWFORGE_INIT_PATH" "${FLOWFORGE_INIT_FLAGS[@]}"
else
  node "${CLAUDE_PLUGIN_ROOT}/scripts/init.mjs" "${FLOWFORGE_INIT_FLAGS[@]}"
fi
```

## Purpose

Seed a new flowforge project: copies the plugin's PLAN-template.md to
`<target-dir>/PLAN.md`, creates an empty `STATE.jsonl`, and lays down
`gates/` + `verifiers/{training-time,inference-time,without-groundtruth}/`
with README files that explain the conventions.

Emits a `project_initialized` event to `STATE.jsonl` so the plugin's own
observability tools can see the bootstrap.

## Argument validation

The filter above builds a properly-quoted argv and passes it to `node` via
`"$FLOWFORGE_INIT_PATH" "${FLOWFORGE_INIT_FLAGS[@]}"`, so word splitting
and glob expansion cannot re-inject metacharacters. Spaced paths are
reassembled into a single target-dir argument instead of being passed as
multiple positionals.

Admitted tokens:

- `--force`, `--help`, `-h` — known flags (exact match).
- Absolute path `/...`, cwd-alias `.`, home-alias `~` or `~/...`.
- Relative paths made only of `[A-Za-z0-9_./-]`.

Any token containing `$`, `` ` ``, `;`, `|`, `&`, `<`, `>`, `(`, `)`,
quotes, `*`, `?`, `[`, `]`, `{`, `}`, `!`, `#`, or `\` is dropped
*silently* (no injection surface for error messages either).

## Common invocations

- `/flowforge:init .` — initialize in the current working directory.
- `/flowforge:init ~/projects/my-phases` — initialize in a home-relative path.
- `/flowforge:init /abs/path --force` — overwrite an existing PLAN.md at an
  absolute target.

## Refusal behavior

- Refuses (exit 1) if `<target-dir>/PLAN.md` already exists. Pass `--force`
  to overwrite PLAN.md only — other files in the directory are preserved.
- Refuses (exit 1) if `<target-dir>` exists but is not a directory (e.g., a
  file or a broken symlink).
- Usage errors (missing argument, unknown flag) exit 2 with the full usage
  message to stderr.
