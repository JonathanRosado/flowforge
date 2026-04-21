# Security Policy

## Supported versions

Only the latest minor release on `master` receives security fixes.

| Version | Supported |
|---|---|
| 1.1.x   | ✅ |
| < 1.1   | ❌ |

## Reporting a vulnerability

Please **do not open a public issue** for security-relevant bugs.

Report privately via GitHub's [private vulnerability reporting](https://github.com/JonathanRosado/flowforge/security/advisories/new) or email [jonathan@rosado.dev](mailto:jonathan@rosado.dev) with:

- A description of the issue.
- Minimal reproduction steps.
- Affected versions.
- Suggested remediation, if any.

You'll get an acknowledgment within 72 hours and a timeline for the fix shortly after. We'll coordinate disclosure once the fix is available.

## Scope

In scope:
- Path-traversal, symlink-escape, or permission-boundary violations in gate/verifier/state-log scripts.
- Malicious input to `scripts/interview.mjs`, `scripts/gate.mjs`, `scripts/ralph.mjs`, `scripts/advance.mjs` that results in arbitrary file write or command execution outside the workspace.
- Log corruption via crafted events that break append-only guarantees.
- Denial of service via unbounded loops that bypass declared iteration/time budgets.

Out of scope:
- Vulnerabilities in `cowork`'s `codex_task` MCP tool — report those to the [cowork](https://github.com/JonathanRosado/cowork) project.
- Vulnerabilities in Claude Code itself — report those to Anthropic.
- Vulnerabilities in user-authored gate scripts or verifiers — those are application code.
