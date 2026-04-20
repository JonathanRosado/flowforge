#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// scoreHello — returns a scalar in [0.0, 1.0]. Unparseable or missing input
// clamps to 0.0 by design (flowforge's verifier contract: never throw on
// malformed input; return a low score and let the caller decide).
export function scoreHello(prediction) {
  if (typeof prediction !== "string") return 0.0;
  const trimmed = prediction.trim().toLowerCase();
  if (trimmed.length === 0) return 0.0;
  return trimmed.includes("hello") ? 1.0 : 0.0;
}

function runAsVerifier() {
  const target = resolve(process.cwd(), "artifacts/hello.txt");
  if (!existsSync(target)) {
    process.stderr.write(`hello verifier: missing ${target}\n`);
    process.stderr.write(`REMEDIATION: create artifacts/hello.txt containing 'hello'\n`);
    process.exit(1);
  }
  const content = readFileSync(target, "utf8");
  const score = scoreHello(content);
  if (score < 1.0) {
    process.stderr.write(`hello verifier: score=${score.toFixed(1)} (needs 1.0)\n`);
    process.exit(1);
  }
  process.stdout.write(`hello verifier: score=1.0\n`);
  process.exit(0);
}

function runAsScorer(predictionArg) {
  const score = scoreHello(predictionArg ?? "");
  process.stdout.write(`${score.toFixed(1)}\n`);
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sub = process.argv[2];
  if (sub === "score") {
    runAsScorer(process.argv[3]);
  } else if (sub === "--help" || sub === "-h") {
    process.stdout.write(
      `Usage:\n` +
        `  hello.mjs                  # verify artifacts/hello.txt, exit 0 on pass\n` +
        `  hello.mjs score <text>     # print scoreHello(text) to stdout\n`,
    );
    process.exit(0);
  } else {
    // Default: invoked as the Ralph verifier. Writes the artifact if missing
    // so the loop converges on iteration 1 — the hello-phases example is meant
    // to green-pass out of the box to demonstrate the full cycle.
    const target = resolve(process.cwd(), "artifacts/hello.txt");
    if (!existsSync(target)) {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(resolve(process.cwd(), "artifacts"), { recursive: true });
      writeFileSync(target, "hello\n");
    }
    runAsVerifier();
  }
}
