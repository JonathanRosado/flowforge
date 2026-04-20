// Inference-time verifier: does the predicted code parse as valid JS?
// Boundary rule: inference-time verifiers MUST NOT import from training-time —
// that would leak ground truth into inference. Runs `node --check` on a tempfile.

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

function runNodeCheck(filePath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--check", filePath], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export async function scoreCompileable(predictedCode) {
  if (typeof predictedCode !== "string" || predictedCode.length === 0) {
    return 0.0;
  }
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), "ff-verifier-"));
    const file = join(dir, "candidate.mjs");
    writeFileSync(file, predictedCode, "utf8");
    const code = await runNodeCheck(file);
    return code === 0 ? 1.0 : 0.0;
  } catch {
    return 0.0;
  } finally {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cases = [
    { name: "valid JS scores 1.0", code: "export const x = 1 + 2;\n", want: 1.0 },
    { name: "syntax error scores 0.0", code: "export const x = (((;\n", want: 0.0 },
    { name: "empty input clamps to 0.0", code: "", want: 0.0 },
    { name: "non-string clamps to 0.0", code: null, want: 0.0 },
  ];
  let failed = 0;
  for (const c of cases) {
    const got = await scoreCompileable(c.code);
    const ok = got === c.want;
    process.stdout.write(`${ok ? "PASS" : "FAIL"} ${c.name}: got=${got} want=${c.want}\n`);
    if (!ok) failed++;
  }
  if (failed > 0) {
    process.stderr.write(`compileable smoke: ${failed} case(s) failed\n`);
    process.exit(1);
  }
  process.stdout.write("compileable smoke: OK\n");
}
