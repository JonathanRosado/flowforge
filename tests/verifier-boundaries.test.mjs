import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const SCRIPT = join(ROOT, "scripts", "check-verifier-boundaries.sh");

function runBoundary() {
  return spawnSync("bash", [SCRIPT], { encoding: "utf8" });
}

function runVerifier(relPath) {
  return spawnSync(process.execPath, [join(ROOT, relPath)], { encoding: "utf8" });
}

function withTempVerifier(relPath, body, fn) {
  const full = join(ROOT, relPath);
  if (existsSync(full)) throw new Error(`temp file already exists: ${full}`);
  writeFileSync(full, body, "utf8");
  try {
    return fn();
  } finally {
    try { unlinkSync(full); } catch { /* best-effort */ }
  }
}

function withTempFiles(entries, fn) {
  const created = [];
  const createdDirs = [];
  try {
    for (const [relPath, body] of entries) {
      const full = join(ROOT, relPath);
      const d = dirname(full);
      if (!existsSync(d)) {
        mkdirSync(d, { recursive: true });
        createdDirs.push(d);
      }
      if (existsSync(full)) throw new Error(`temp file already exists: ${full}`);
      writeFileSync(full, body, "utf8");
      created.push(full);
    }
    return fn();
  } finally {
    for (const f of created) {
      try { unlinkSync(f); } catch { /* best-effort */ }
    }
    for (const d of createdDirs.reverse()) {
      try { rmSync(d, { recursive: false }); } catch { /* best-effort */ }
    }
  }
}

test("clean tree: boundary script exits 0", () => {
  const r = runBoundary();
  assert.equal(r.status, 0, `expected exit 0; got ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
});

test("static import violation: inference-time importing ../training-time/ is caught", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-evil-static.mjs",
    'import "../training-time/exact-match.mjs";\nexport const x = 1;\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "expected non-zero exit on static-import violation");
      assert.match(r.stdout + r.stderr, /tmp-evil-static\.mjs:/);
    },
  );
});

test("static import with `from` form: inference-time importing ../training-time/ is caught", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-evil-from.mjs",
    'import { scoreExactMatch } from "../training-time/exact-match.mjs";\nexport const y = scoreExactMatch;\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "expected non-zero exit on `from` import violation");
      assert.match(r.stdout + r.stderr, /tmp-evil-from\.mjs:/);
    },
  );
});

test("dynamic import violation: import('../training-time/...') is caught", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-evil-dyn.mjs",
    'export async function load() { return await import("../training-time/exact-match.mjs"); }\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "expected non-zero exit on dynamic-import violation");
      assert.match(r.stdout + r.stderr, /tmp-evil-dyn\.mjs:/);
    },
  );
});

test("re-export violation: export * from '../training-time/...' is caught", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-evil-reexport.mjs",
    'export * from "../training-time/exact-match.mjs";\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "expected non-zero exit on re-export violation");
      assert.match(r.stdout + r.stderr, /tmp-evil-reexport\.mjs:/);
    },
  );
});

test("multi-line import violation is caught across newlines", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-evil-multi.mjs",
    [
      "import {",
      "  scoreExactMatch,",
      "}",
      'from "../training-time/exact-match.mjs";',
      "export const z = scoreExactMatch;",
      "",
    ].join("\n"),
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "expected non-zero exit on multi-line violation");
    },
  );
});

test("false-positive guard: the word `import` inside a string literal is not flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-fp-string.mjs",
    'export const msg = "please do not import from ../training-time/evil";\nexport const k = 1;\n',
    () => {
      const r = runBoundary();
      assert.equal(r.status, 0, `expected clean pass; stdout=${r.stdout} stderr=${r.stderr}`);
    },
  );
});

test("false-positive guard: a line comment mentioning the path is not flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-fp-comment.mjs",
    '// do NOT add: import "../training-time/evil.mjs";\nexport const v = 42;\n',
    () => {
      const r = runBoundary();
      assert.equal(r.status, 0, `expected clean pass; stdout=${r.stdout} stderr=${r.stderr}`);
    },
  );
});

test("training-time MUST NOT import from ../inference-time/", () => {
  withTempVerifier(
    "verifiers/training-time/tmp-evil-rev.mjs",
    'import "../inference-time/compileable.mjs";\nexport const q = 1;\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0);
    },
  );
});

test("without-groundtruth MUST NOT import from ../training-time/", () => {
  withTempVerifier(
    "verifiers/without-groundtruth/tmp-evil-wg.mjs",
    'import "../training-time/exact-match.mjs";\nexport const w = 1;\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0);
    },
  );
});

test("adversarial: non-literal dynamic import (const SPEC) is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-adv-ident.mjs",
    'const SPEC = "../training-time/x.mjs";\nexport const m = import(SPEC);\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "non-literal dynamic import must be flagged");
    },
  );
});

test("adversarial: unicode-escaped path `\\u002E\\u002E/...` is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-adv-escape.mjs",
    'export const m = import("\\u002E\\u002E/training-time/x.mjs");\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "unicode-escaped forbidden path must be flagged");
    },
  );
});

test("adversarial: createRequire usage is banned in boundary-scoped files", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-adv-require.mjs",
    'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nexport const d = req("../training-time/gt.json");\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "createRequire CommonJS backdoor must be flagged");
    },
  );
});

test("adversarial: string-concat dynamic import is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-adv-concat.mjs",
    'export const m = import("../" + "training-time/x.mjs");\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, "string-concat dynamic import must be flagged");
    },
  );
});

test("adversarial: unrelated scoped-package specifier `@x/training-time/...` is NOT flagged (regex-escape regression)", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-adv-scoped.mjs",
    'import util from "@x/training-time/utils.mjs";\nexport const u = util;\n',
    () => {
      const r = runBoundary();
      assert.equal(r.status, 0, `scoped package must not be flagged; stdout=${r.stdout}`);
    },
  );
});

test("adversarial: multi-line block comment with fake import is NOT flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-adv-block.mjs",
    '/*\nimport "../training-time/x.mjs";\n*/\nexport const ok = 1;\n',
    () => {
      const r = runBoundary();
      assert.equal(r.status, 0, `block comment must not be flagged; stdout=${r.stdout}`);
    },
  );
});

test("blind-review BLOCKER: _shared/ helper re-exporting ../training-time/ is flagged", () => {
  withTempFiles([
    ["verifiers/_shared/tmp-evil.mjs", 'export * from "../training-time/exact-match.mjs";\n'],
    ["verifiers/inference-time/tmp-use-shared.mjs", 'export { scoreExactMatch } from "../_shared/tmp-evil.mjs";\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero; stdout=${r.stdout}`);
    assert.match(r.stdout + r.stderr, /shared-helper-reexport-from/);
  });
});

test("blind-review BLOCKER: _shared/ helper using dynamic import into ../training-time/ is flagged", () => {
  withTempFiles([
    ["verifiers/_shared/tmp-dyn-evil.mjs", 'export const m = import("../training-time/exact-match.mjs");\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero; stdout=${r.stdout}`);
    assert.match(r.stdout + r.stderr, /shared-helper-/);
  });
});

test("blind-review BLOCKER: nested _shared/nested/deep/ helper re-exporting training-time is flagged", () => {
  withTempFiles([
    ["verifiers/_shared/nested/deep/tmp-laundered.mjs", 'export * from "../../../training-time/exact-match.mjs";\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero (nested _shared); stdout=${r.stdout}`);
  });
});

test("blind-review BLOCKER: legitimate _shared/ helper with pure node:stdlib imports is NOT flagged", () => {
  withTempFiles([
    ["verifiers/_shared/tmp-ok.mjs", 'import { readFileSync } from "node:fs";\nexport const read = (p) => readFileSync(p, "utf8");\n'],
  ], () => {
    const r = runBoundary();
    assert.equal(r.status, 0, `expected clean; stdout=${r.stdout} stderr=${r.stderr}`);
  });
});

test("blind-review HIGH: .cjs file in category dir fails the gate", () => {
  withTempFiles([
    ["verifiers/inference-time/tmp-evil.cjs", 'const m = require("../training-time/exact-match.mjs");\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero; stdout=${r.stdout}`);
    assert.match(r.stdout + r.stderr, /non-mjs-source-forbidden/);
  });
});

test("blind-review HIGH: .js file in category dir fails the gate", () => {
  withTempFiles([
    ["verifiers/inference-time/tmp-evil.js", 'module.exports = "oops";\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /non-mjs-source-forbidden/);
  });
});

test("adversarial-v2 HIGH: fs.readFileSync(new URL('../training-time/...')) in _shared is flagged", () => {
  withTempFiles([
    ["verifiers/_shared/tmp-fs-leak.mjs",
      'import { readFileSync } from "node:fs";\nexport const leaked = readFileSync(new URL("../training-time/exact-match.mjs", import.meta.url), "utf8");\n',
    ],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero; stdout=${r.stdout}`);
    assert.match(r.stdout + r.stderr, /forbidden-path-literal/);
  });
});

test("adversarial-v2 HIGH: fs.readFileSync(new URL('../training-time/...')) in inference-time is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-fs-leak.mjs",
    'import { readFileSync } from "node:fs";\nexport const leaked = readFileSync(new URL("../training-time/exact-match.mjs", import.meta.url), "utf8");\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /forbidden-path-literal/);
    },
  );
});

test("adversarial-v2 HIGH: nested category file (inference-time/sub/*.mjs) is scanned recursively", () => {
  withTempFiles([
    ["verifiers/inference-time/sub/tmp-bridge.mjs",
      'export * from "../../training-time/exact-match.mjs";\n',
    ],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero for nested laundering; stdout=${r.stdout}`);
    assert.match(r.stdout + r.stderr, /reexport-from|forbidden-path-literal/);
  });
});

test("adversarial-v2 HIGH: import.meta['resolve'](spec) bracket access is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-meta-bracket.mjs",
    'const spec = "../training-time/exact-match.mjs";\nexport const url = import.meta["resolve"](spec);\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /import-meta-bracket-forbidden|forbidden-path-literal/);
    },
  );
});

test("adversarial-v2 MEDIUM: aliased `import { createRequire as cr } from \"node:module\"` is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-require-alias.mjs",
    'import { createRequire as cr } from "node:module";\nconst req = cr(import.meta.url);\nexport const m = req("../training-time/x.mjs");\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /createrequire/);
    },
  );
});

test("blind-review-followup: symlink inside category dir is rejected", async () => {
  const { symlinkSync } = await import("node:fs");
  const target = join(ROOT, "verifiers", "training-time", "exact-match.mjs");
  const link = join(ROOT, "verifiers", "inference-time", "tmp-symlink.mjs");
  symlinkSync(target, link);
  try {
    const r = runBoundary();
    assert.notEqual(r.status, 0, `expected non-zero; stdout=${r.stdout}`);
    assert.match(r.stdout + r.stderr, /symlink-forbidden/);
  } finally {
    try { unlinkSync(link); } catch { /* best-effort */ }
  }
});

test("blind-review-followup: extension-trick `.mjsx` in _shared is rejected", () => {
  withTempFiles([
    ["verifiers/_shared/tmp.mjsx", 'export * from "../training-time/exact-match.mjs";\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /non-mjs-source-forbidden/);
  });
});

test("blind-review-followup: extension-trick `.mjs.bak` is rejected", () => {
  withTempFiles([
    ["verifiers/_shared/tmp.mjs.bak", 'export * from "../training-time/exact-match.mjs";\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /non-mjs-source-forbidden/);
  });
});

test("blind-review-followup: hidden dotfile `.evil.mjs` is rejected", () => {
  withTempFiles([
    ["verifiers/_shared/.evil.mjs", 'export * from "../training-time/exact-match.mjs";\n'],
  ], () => {
    const r = runBoundary();
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /non-mjs-source-forbidden/);
  });
});

test("blind-review HIGH: non-literal import.meta.resolve is flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-resolve-var.mjs",
    'const SPEC = "../training-time/x.mjs";\nexport const r = import.meta.resolve(SPEC);\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0, `expected non-zero; stdout=${r.stdout}`);
      assert.match(r.stdout + r.stderr, /import-meta-resolve-non-literal/);
    },
  );
});

test("blind-review HIGH: literal import.meta.resolve into ../training-time/ is still flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-resolve-lit.mjs",
    'export const r = import.meta.resolve("../training-time/x.mjs");\n',
    () => {
      const r = runBoundary();
      assert.notEqual(r.status, 0);
      assert.match(r.stdout + r.stderr, /import-meta-resolve/);
    },
  );
});

test("blind-review HIGH: literal import.meta.resolve into a non-forbidden path is NOT flagged", () => {
  withTempVerifier(
    "verifiers/inference-time/tmp-resolve-ok.mjs",
    'export const r = import.meta.resolve("./sibling.mjs");\n',
    () => {
      const r = runBoundary();
      assert.equal(r.status, 0, `expected clean; stdout=${r.stdout}`);
    },
  );
});

test("exact-match.mjs smoke test exits 0 when run directly", () => {
  const r = runVerifier("verifiers/training-time/exact-match.mjs");
  assert.equal(r.status, 0, `smoke failed: ${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /exact-match smoke: OK/);
  assert.match(r.stdout, /PASS/);
});

test("compileable.mjs smoke test exits 0 when run directly", () => {
  const r = runVerifier("verifiers/inference-time/compileable.mjs");
  assert.equal(r.status, 0, `smoke failed: ${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /compileable smoke: OK/);
  assert.match(r.stdout, /PASS/);
});

test("callgraph-consistency.mjs smoke test exits 0 when run directly", () => {
  const r = runVerifier("verifiers/without-groundtruth/callgraph-consistency.mjs");
  assert.equal(r.status, 0, `smoke failed: ${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /callgraph-consistency smoke: OK/);
  assert.match(r.stdout, /PASS/);
});
