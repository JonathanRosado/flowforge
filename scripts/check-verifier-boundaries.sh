#!/usr/bin/env bash
# Enforces directory-boundary rules between verifier categories.
#
# Rules (crown jewel = rule 2: prevents ground-truth leak at inference time):
#   1. training-time/*.mjs       MUST NOT import from ../inference-time/ or ../without-groundtruth/
#   2. inference-time/*.mjs      MUST NOT import from ../training-time/
#   3. without-groundtruth/*.mjs MUST NOT import from ../training-time/
#
# Scope: scans only verifiers/<category>/*.mjs. Tests, scripts, examples are NOT scanned.
#
# Implementation strategy:
#   - A tokenizing pass (in Node, stdlib only) walks each file and yields
#     "interesting" statements stripped of comments + with string/template contents
#     excised — so the word `import` inside a comment, string, or template literal
#     is not confused for an import statement.
#   - Catches: static imports (incl. multi-line + bare `import "X"`), dynamic
#     import("X"), re-exports `export ... from "X"`, CommonJS backdoor
#     `createRequire(...)(<string>)`, and `import.meta.resolve("X")`.
#   - Treats a non-string-literal dynamic import (e.g. template literal with
#     `${}`, or string concatenation) as a SUSPICIOUS violation — we refuse to
#     let something we can't statically analyze through the boundary gate.
#
# Exit 0 → clean. Non-zero → prints `<file>:<line>: <reason>: <text>` for each violation.
# The first violation sets the exit code to 1; subsequent violations still print.
#
# Dependencies: bash + node (stdlib only). No npm packages.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
ROOT="$(cd -- "${SCRIPT_DIR}/.." &>/dev/null && pwd)"
VERIFIERS_DIR="${ROOT}/verifiers"

if [[ ! -d "${VERIFIERS_DIR}" ]]; then
  echo "ERROR: verifiers/ directory not found at ${VERIFIERS_DIR}" >&2
  exit 2
fi

# Category → pipe-separated list of forbidden relative-path prefixes.
# Each prefix is matched against a normalized specifier (see normalize() in node helper).
declare -A FORBIDDEN_PATTERNS=(
  ["training-time"]="../inference-time/|../without-groundtruth/"
  ["inference-time"]="../training-time/"
  ["without-groundtruth"]="../training-time/"
)

# Scan a single file with the Node-powered tokenizer.
# Emits one TSV-ish line per violation: "<lineno>\t<kind>\t<text>"
# Exit 0 if file clean; 1 if any violation found.
scan_file() {
  local file="$1"
  local forbidden="$2"
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [, file, forbidden] = process.argv;
    const src = readFileSync(file, "utf8");

    // Tokenize: walk the source and classify each character as code/comment/string.
    // Yields an array of { startLine, endLine, text } spans where text is code-only
    // (comments removed, string/template contents replaced with a placeholder `"__STR__"`
    // so the word `import` or `../training-time/` inside a literal is neutralized).
    // Statements are split at logical boundaries — but for our purposes we simply
    // operate on the entire code-only projection because import/export are
    // statement-level syntax and regexes below are anchored on keyword context.
    function projectCodeOnly(src) {
      const out = [];
      const lineOf = [];
      let i = 0;
      const n = src.length;
      let line = 1;
      let col = 0;
      // state: "code" | "line-comment" | "block-comment" | "dq" | "sq" | "tpl"
      // nested ${...} inside tpl pushes back to "code" with a stack of brace depths.
      let state = "code";
      let tplBraceStack = []; // each entry: brace depth at ${ entry
      let curBrace = 0; // current { depth while in code inside a template

      function push(ch) {
        out.push(ch);
        lineOf.push(line);
      }
      function pushPlaceholder() {
        // Use a stable, unambiguous token that contains NO characters relevant to our regex.
        for (const c of "\"__STR__\"") { push(c); }
      }

      while (i < n) {
        const c = src[i];
        const next = i + 1 < n ? src[i + 1] : "";

        if (state === "code") {
          if (c === "/" && next === "/") {
            state = "line-comment";
            i += 2; col += 2;
            continue;
          }
          if (c === "/" && next === "*") {
            state = "block-comment";
            i += 2; col += 2;
            continue;
          }
          if (c === "\"") {
            state = "dq";
            push("\"");
            i++; col++;
            pushPlaceholder_body();
            continue;
          }
          if (c === "\x27") { // single quote
            state = "sq";
            push("\x27");
            i++; col++;
            pushPlaceholder_body();
            continue;
          }
          if (c === "`") {
            state = "tpl";
            push("`");
            i++; col++;
            pushPlaceholder_body();
            continue;
          }
          if (c === "{") curBrace++;
          else if (c === "}") {
            // If we are inside a ${...} embed, popping to template context happens here.
            if (tplBraceStack.length > 0 && curBrace === tplBraceStack[tplBraceStack.length - 1]) {
              tplBraceStack.pop();
              state = "tpl";
              push("}"); // keep the closing brace visible for paren/brace balance later
              i++; col++;
              pushPlaceholder_body();
              continue;
            }
            curBrace--;
          }
          if (c === "\n") { line++; col = 0; push("\n"); i++; continue; }
          push(c);
          i++; col++;
          continue;
        }

        if (state === "line-comment") {
          if (c === "\n") { state = "code"; line++; col = 0; push("\n"); i++; continue; }
          i++; col++;
          continue;
        }

        if (state === "block-comment") {
          if (c === "*" && next === "/") { state = "code"; i += 2; col += 2; continue; }
          if (c === "\n") { line++; col = 0; push("\n"); i++; continue; }
          i++; col++;
          continue;
        }

        // dq/sq body handled by pushPlaceholder_body, which consumes the inner content
        // until the closing quote, replacing it with "__STR__". If we reach here we
        // are already mid-consume; just advance. (Safety fallthrough.)
        i++; col++;
      }

      // Consumes string-like body (dq/sq/tpl). Replaces inner content with "__STR__"
      // and appends the closing delimiter. For template literals, properly handles
      // nested ${...} by flipping back to code state.
      function pushPlaceholder_body() {
        // Already pushed opening delimiter. Walk until matching closer, emitting nothing
        // for the inner bytes. For template literals, ${ ... } flips back to code.
        let emittedPlaceholderToken = false;
        while (i < n) {
          const ch = src[i];
          const nxt = i + 1 < n ? src[i + 1] : "";

          if (ch === "\n") { line++; col = 0; /* preserve line count */ i++; continue; }

          if (state === "dq") {
            if (ch === "\\" && nxt !== "") { i += 2; col += 2; continue; }
            if (ch === "\"") {
              if (!emittedPlaceholderToken) {
                // Emit a no-op token to stand in for the string body so that
                // downstream regex sees `"__STR__"` not the actual specifier.
                // We already pushed the opening quote. Emit placeholder body then the closer.
                for (const cc of "__STR__") push(cc);
                emittedPlaceholderToken = true;
              }
              push("\"");
              i++; col++;
              state = "code";
              return;
            }
            i++; col++;
            continue;
          }
          if (state === "sq") {
            if (ch === "\\" && nxt !== "") { i += 2; col += 2; continue; }
            if (ch === "\x27") {
              if (!emittedPlaceholderToken) {
                for (const cc of "__STR__") push(cc);
                emittedPlaceholderToken = true;
              }
              push("\x27");
              i++; col++;
              state = "code";
              return;
            }
            i++; col++;
            continue;
          }
          if (state === "tpl") {
            if (ch === "\\" && nxt !== "") { i += 2; col += 2; continue; }
            if (ch === "$" && nxt === "{") {
              // Flip back into code (but remember to return to tpl when curly closes).
              if (!emittedPlaceholderToken) {
                // Mark that the template had an interpolation — stamp a sentinel so
                // downstream detects "non-literal" dynamic imports.
                for (const cc of "__INTERP__") push(cc);
                emittedPlaceholderToken = true;
              }
              tplBraceStack.push(curBrace);
              state = "code";
              push("$"); push("{");
              i += 2; col += 2;
              return;
            }
            if (ch === "`") {
              if (!emittedPlaceholderToken) {
                for (const cc of "__STR__") push(cc);
                emittedPlaceholderToken = true;
              }
              push("`");
              i++; col++;
              state = "code";
              return;
            }
            i++; col++;
            continue;
          }
          // Shouldnt happen, but bail safely:
          return;
        }
      }

      return { projected: out.join(""), lineOf };
    }

    // Compute the 1-based line number that begins at character index `idx`
    // in the ORIGINAL source. Used to report violation line.
    function lineOfIdx(src, idx) {
      let line = 1;
      for (let k = 0; k < idx && k < src.length; k++) {
        if (src.charCodeAt(k) === 10) line++;
      }
      return line;
    }

    const { projected } = projectCodeOnly(src);

    // `projected` has: all comments removed, string/template bodies replaced with
    // either "__STR__" or "__INTERP__" (for ${}-bearing templates). Line numbers
    // are preserved via newlines.

    const violations = [];

    // Helper: given a regex match on `projected`, find the ORIGINAL source span
    // by searching near the match. Well approximate line via the count of \n
    // before the match in the projected text — since we preserved newlines, the
    // line number is the same as in the original.
    function lineOfProjected(idx) {
      let l = 1;
      for (let k = 0; k < idx && k < projected.length; k++) {
        if (projected.charCodeAt(k) === 10) l++;
      }
      return l;
    }

    function snippet(idx) {
      const start = projected.lastIndexOf("\n", idx - 1) + 1;
      let end = projected.indexOf("\n", idx);
      if (end === -1) end = projected.length;
      return projected.slice(start, end).replace(/\s+/g, " ").trim().slice(0, 240);
    }

    // (A) static `import ... from "X"` (with optional `with { type: "json" }` attrs)
    //     Keyword-anchored, `import` not followed by `.` (excludes `import.meta`)
    //     and not preceded by an identifier character.
    {
      const re = /(^|[^\w$])import\b(?!\s*\.)\s*(?:(?:type\s+)?(?:[\w$*,\s{}]+)\s+)?from\s*"__STR__"/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        violations.push({
          kind: "static-import-from",
          line: lineOfProjected(m.index + m[0].indexOf("import")),
          text: snippet(m.index),
          // The "__STR__" in projected corresponds to an actual string literal in the original.
          // Re-extract that specifier from the original source by matching the same approximate region.
          needsSpec: true,
          projIndex: m.index,
          projLen: m[0].length,
        });
      }
    }
    // (A2) side-effect `import "X"` — no binding, no `from`.
    {
      const re = /(^|[^\w$])import\b(?!\s*\.)\s*"__STR__"/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        violations.push({
          kind: "static-import-bare",
          line: lineOfProjected(m.index + m[0].indexOf("import")),
          text: snippet(m.index),
          needsSpec: true,
          projIndex: m.index,
          projLen: m[0].length,
        });
      }
    }
    // (B) dynamic `import("X")` — literal string form
    {
      const re = /(^|[^\w$])import\s*\(\s*"__STR__"\s*[,)]/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        violations.push({
          kind: "dynamic-import-literal",
          line: lineOfProjected(m.index + m[0].indexOf("import")),
          text: snippet(m.index),
          needsSpec: true,
          projIndex: m.index,
          projLen: m[0].length,
        });
      }
    }
    // (B2) dynamic `import(...)` with non-literal argument — BAN outright.
    //      Also bans `import("literal" + expr)` etc — the whole arg list must be
    //      a single `"__STR__"` followed by `)` or `,` (assertion options).
    {
      const re = /(^|[^\w$])import\s*\(/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        const rest = projected.slice(m.index + m[0].length);
        // A literal-only dynamic import must match exactly `  "__STR__"   [,)]`.
        // Anything else (identifier, template, string-concat, interpolation, etc.)
        // means we cannot statically verify the target.
        const literalOk = /^\s*"__STR__"\s*[,)]/s.test(rest);
        if (literalOk) continue;
        violations.push({
          kind: "dynamic-import-non-literal",
          line: lineOfProjected(m.index + m[0].indexOf("import")),
          text: snippet(m.index),
          needsSpec: false,
        });
      }
    }
    // (C) `export ... from "X"` re-exports (incl. `export * from "X"`, `export { a } from "X"`)
    {
      const re = /(^|[^\w$])export\b\s*(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$*,\s]+)\s*from\s*"__STR__"/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        violations.push({
          kind: "reexport-from",
          line: lineOfProjected(m.index + m[0].indexOf("export")),
          text: snippet(m.index),
          needsSpec: true,
          projIndex: m.index,
          projLen: m[0].length,
        });
      }
    }
    // (D) `createRequire(...)` — CommonJS backdoor. Ban the identifier AND the
    //     import of it from node:module, so aliases (`createRequire as cr`) are
    //     also blocked. Any call form (direct or aliased) slips through without
    //     the import gate. Banning the import is the tighter invariant.
    {
      const re = /\bcreateRequire\s*\(/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        violations.push({
          kind: "createrequire-forbidden",
          line: lineOfProjected(m.index),
          text: snippet(m.index),
          needsSpec: false,
        });
      }
    }
    // (D2) Importing `createRequire` (even aliased) from node:module is banned —
    //      defeats `import { createRequire as cr } from "node:module"` evasion.
    //      Matches any static import naming `createRequire` whose specifier is
    //      the node:module builtin. We require the `from` clause to reference
    //      `node:module` — the only legitimate source. Catches default, named,
    //      and aliased forms on a single (possibly multi-line, already folded)
    //      statement.
    {
      const re = /(^|[^\w$])import\b[^;]*?\bcreateRequire\b[^;]*?from\s*"__STR__"/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        violations.push({
          kind: "createrequire-import-forbidden",
          line: lineOfProjected(m.index),
          text: snippet(m.index),
          needsSpec: false,
        });
      }
    }
    // (E) `import.meta.resolve("X")` — load-bearing: even if "just resolves", the
    //     path is being communicated as a first-class use of the forbidden module.
    //     Covers both dot access (`.resolve(`) and bracket access (`["resolve"](`).
    //     Literal form: check specifier against forbidden list.
    //     Non-literal form (variable, template, concat): always violate.
    //     Additionally ban bracket access outright — in boundary-enforced code,
    //     dynamic property lookup into import.meta is unnecessary and indistinguishable
    //     from obfuscation.
    {
      // Match bracketed form `import.meta["resolve"](`, any quote form, any spacing.
      const reBracket = /\bimport\.meta\s*\[\s*"__STR__"\s*\]\s*\(/gs;
      let mb;
      while ((mb = reBracket.exec(projected)) !== null) {
        violations.push({
          kind: "import-meta-bracket-forbidden",
          line: lineOfProjected(mb.index),
          text: snippet(mb.index),
          needsSpec: false,
        });
      }
    }
    {
      const re = /\bimport\.meta\.resolve\s*\(/gs;
      let m;
      while ((m = re.exec(projected)) !== null) {
        const rest = projected.slice(m.index + m[0].length);
        const literalOk = /^\s*"__STR__"\s*[,)]/s.test(rest);
        if (literalOk) {
          violations.push({
            kind: "import-meta-resolve",
            line: lineOfProjected(m.index),
            text: snippet(m.index),
            needsSpec: true,
            projIndex: m.index,
            projLen: m[0].length + rest.indexOf("\"__STR__\"") + "\"__STR__\"".length,
          });
        } else {
          violations.push({
            kind: "import-meta-resolve-non-literal",
            line: lineOfProjected(m.index),
            text: snippet(m.index),
            needsSpec: false,
          });
        }
      }
    }

    // For each violation that references a concrete specifier, recover it from the
    // ORIGINAL source by finding the N-th string-literal that sits near the projected
    // match. We walk the original source tokenizer output to assemble a list of
    // (kind, specValue, startLine) triples. Then we match positionally.
    function collectStringLiterals(src) {
      const lits = [];
      let i = 0;
      const n = src.length;
      let line = 1;
      let state = "code";
      // Minimal re-walk — reuses similar logic but extracts actual string content.
      while (i < n) {
        const c = src[i];
        const next = i + 1 < n ? src[i + 1] : "";
        if (state === "code") {
          if (c === "/" && next === "/") { state = "line-comment"; i += 2; continue; }
          if (c === "/" && next === "*") { state = "block-comment"; i += 2; continue; }
          if (c === "\"" || c === "\x27" || c === "`") {
            const quote = c;
            const startLine = line;
            i++;
            let buf = "";
            let interp = false;
            while (i < n) {
              const cc = src[i];
              const nn = i + 1 < n ? src[i + 1] : "";
              if (cc === "\n") line++;
              if (cc === "\\" && nn !== "") { buf += cc + nn; i += 2; continue; }
              if (quote === "`" && cc === "$" && nn === "{") {
                interp = true;
                // skip to matching } — naive: track { depth
                i += 2;
                let depth = 1;
                let inner = "";
                while (i < n && depth > 0) {
                  const c2 = src[i];
                  if (c2 === "\n") line++;
                  if (c2 === "{") depth++;
                  else if (c2 === "}") { depth--; if (depth === 0) { i++; break; } }
                  inner += c2;
                  i++;
                }
                buf += "${" + inner + "}";
                continue;
              }
              if (cc === quote) { i++; break; }
              buf += cc;
              i++;
            }
            lits.push({ startLine, value: buf, kind: quote === "`" ? "tpl" : "string", interp });
            continue;
          }
          if (c === "\n") { line++; }
          i++;
          continue;
        }
        if (state === "line-comment") {
          if (c === "\n") { line++; state = "code"; }
          i++;
          continue;
        }
        if (state === "block-comment") {
          if (c === "*" && next === "/") { state = "code"; i += 2; continue; }
          if (c === "\n") line++;
          i++;
          continue;
        }
      }
      return lits;
    }

    const originalLits = collectStringLiterals(src);

    // (F) Catch-all: any string literal in a boundary-scoped file whose value
    //     begins with a forbidden sibling-path prefix is a violation. This closes
    //     the `new URL("../training-time/...", import.meta.url)` + `fs.readFileSync`
    //     evasion, and any other "path reaches into forbidden sibling without going
    //     through the import graph" vector. We accept a very small false-positive
    //     risk (a documentation-like string mentioning the path) because such strings
    //     typically describe the SAME file shipping the rule, not a live path.
    //     NOTE: applied only AFTER the structured rules, so the error messages from
    //     earlier rules (e.g. static-import-from) remain preferred.

    // We need to correlate each projected-index violation with the ORIGINAL
    // specifier. Simplest correct approach: count how many "__STR__" occurrences
    // precede (or equal) the projected index, then pick that-index literal.
    function specForProjIndex(projIndex, projLen) {
      // count __STR__ occurrences in projected[0..projIndex+projLen]
      const upto = projected.slice(0, projIndex + projLen);
      const count = (upto.match(/__STR__/g) || []).length;
      if (count === 0) return null;
      // The N-th real-string-literal is at originalLits[N-1]. Skip over template
      // literals that have __INTERP__ placeholders (those consume their own slot too).
      // For correctness we match 1:1 with literal-type placeholders emitted by the
      // projector. Both __STR__ and __INTERP__ emit one placeholder per literal.
      const allUpto = (projected.slice(0, projIndex + projLen).match(/__STR__|__INTERP__/g) || []).length;
      if (allUpto === 0) return null;
      const lit = originalLits[allUpto - 1];
      if (!lit) return null;
      return lit.value;
    }

    // Build a pattern from the forbidden spec. Two forms supported:
    //   1. "RELPREFIXES:../a/|../b/" — pipe-separated literal prefixes; each is
    //      regex-escaped. Specifier matches iff it STARTS with one of these.
    //   2. "CATEGORIES:a,b,c" — the specifier is forbidden iff it starts with one
    //      or more `../` segments followed by one of the named category directories.
    //      Used for _shared helpers (at any nesting depth).
    function buildForbiddenRegex(spec) {
      if (spec.startsWith("CATEGORIES:")) {
        const cats = spec.slice("CATEGORIES:".length).split(",").filter(Boolean)
          .map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        if (cats.length === 0) return /(?!)/; // match-nothing
        return new RegExp("^(?:\\.\\./)+(?:" + cats.join("|") + ")/");
      }
      // Default form: pipe-separated literal prefixes (back-compat with category rules).
      const body = spec.startsWith("RELPREFIXES:") ? spec.slice("RELPREFIXES:".length) : spec;
      const parts = body.split("|").map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      return new RegExp("^(" + parts.join("|") + ")");
    }
    const forbiddenRe = buildForbiddenRegex(forbidden);

    // Decode JS string escapes so `"\u002E\u002E/training-time/..."` is evaluated as `../training-time/...`.
    function decodeJsString(raw) {
      if (raw == null) return raw;
      try {
        return JSON.parse("\"" + raw.replace(/\\/g, "\\\\").replace(/\"/g, "\\\"")
          // Then un-double the JS escapes we actually want to decode. Simpler: use Function
          // — but JSON.parse doesnt handle \u escapes in the above munged form. Use a
          // direct Function-based eval of the literal, in a controlled scope.
        );
      } catch {
        // Fall back: simplest transform that handles \uXXXX and \xXX.
        return raw
          .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
          .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      }
    }

    let anyViolation = false;
    for (const v of violations) {
      let spec = null;
      if (v.needsSpec) {
        spec = specForProjIndex(v.projIndex, v.projLen);
        if (spec == null) continue;
        const decoded = decodeJsString(spec);
        if (!forbiddenRe.test(decoded) && !forbiddenRe.test(spec)) continue;
      }
      // non-literal dynamic import and createRequire are always violations in
      // boundary-enforced scope — we cannot prove they dont reach a forbidden sibling.
      anyViolation = true;
      const specPart = spec != null ? "\t" + spec : "";
      process.stdout.write(`${v.line}\t${v.kind}\t${v.text}${specPart}\n`);
    }

    // Rule (F): catch-all literal-path check. After the structured rules have been
    // applied, walk every string literal (and template literal without interpolation)
    // in the file and flag any that starts with a forbidden sibling prefix. This
    // closes `new URL("../training-time/...", import.meta.url)`, `fs.readFileSync`,
    // and any other string-specifier escape that the AST rules above dont model.
    for (const lit of originalLits) {
      const raw = lit.value;
      if (raw == null) continue;
      // Template with interpolation: we cant statically know the full value, but
      // we can still check the literal head — and a leading forbidden prefix is a
      // violation regardless of what ${...} appends later.
      const decoded = decodeJsString(raw);
      if (forbiddenRe.test(decoded) || forbiddenRe.test(raw)) {
        anyViolation = true;
        process.stdout.write(`${lit.startLine}\tforbidden-path-literal\t${String(raw).replace(/\s+/g, " ").slice(0, 200)}\t${raw}\n`);
      }
    }
    process.exit(anyViolation ? 1 : 0);
  ' -- "$file" "$forbidden"
}

# Boundary rule is ESM-only: reject anything under a category dir that isn't a
# regular-file `.mjs`. Uses an ALLOWLIST so extension tricks (`.mjsx`, `.mjs.bak`,
# extensionless, hidden dotfiles) + module-system tricks (`.cjs`) are all caught.
# Symlinks are rejected too — a symlink inside inference-time/ pointing at a
# training-time/ file would read as-if-local content but load-bearing-ly resolve
# to the training file. Only regular files are scannable.
check_mjs_allowlist() {
  local had_violation=0
  for category in training-time inference-time without-groundtruth _shared; do
    local dir="${VERIFIERS_DIR}/${category}"
    [[ -d "$dir" ]] || continue
    while IFS= read -r -d $'\0' f; do
      local base; base="$(basename -- "$f")"
      # Symlink: reject outright.
      if [[ -L "$f" ]]; then
        echo "${f}:1: symlink-forbidden: boundary-scoped verifier file must be a regular .mjs file, not a symlink"
        had_violation=1
        continue
      fi
      # Regular file, name matches *.mjs (exactly — not *.mjsx, *.mjs.bak).
      if [[ -f "$f" && "$base" == *.mjs && "$base" != .*.mjs* ]]; then
        # Additional: the extension must be the LAST segment. Reject `.mjs.bak`.
        if [[ "$base" == *.mjs ]]; then continue; fi
      fi
      echo "${f}:1: non-mjs-source-forbidden: only regular-file *.mjs allowed in boundary-scoped dirs (saw '${base}')"
      had_violation=1
    done < <(find "$dir" \( -type f -o -type l \) -print0 2>/dev/null)
  done
  return $had_violation
}

scan_category() {
  local category="$1"
  local forbidden="${FORBIDDEN_PATTERNS[$category]}"
  local dir="${VERIFIERS_DIR}/${category}"
  [[ -d "$dir" ]] || return 0

  # Recursive: a nested `inference-time/sub/bridge.mjs` must also be scanned,
  # otherwise `export * from "../../training-time/x"` in the nested file would
  # launder the dependency up to a top-level entrypoint. For nested files, the
  # forbidden pattern is rewritten to the CATEGORIES form so `(../)+<category>/`
  # matches regardless of how many levels deep we are.
  local had_violation=0
  while IFS= read -r -d $'\0' f; do
    # Determine the effective forbidden pattern for this file based on its depth.
    # If the file is directly at the category root, use the literal `../sibling/`
    # prefix (back-compat with the direct-sibling rule). If nested, switch to the
    # CATEGORIES form that tolerates `../../` and deeper.
    local rel="${f#$dir/}"
    local effective_forbidden="$forbidden"
    if [[ "$rel" == */* ]]; then
      # Build CATEGORIES spec from the sibling-list for this category.
      case "$category" in
        training-time)       effective_forbidden="CATEGORIES:inference-time,without-groundtruth" ;;
        inference-time)      effective_forbidden="CATEGORIES:training-time" ;;
        without-groundtruth) effective_forbidden="CATEGORIES:training-time" ;;
      esac
    fi
    local out
    out="$(scan_file "$f" "$effective_forbidden" || true)"
    if [[ -n "$out" ]]; then
      while IFS=$'\t' read -r lineno kind text spec; do
        [[ -n "$lineno" ]] || continue
        if [[ -n "${spec:-}" ]]; then
          echo "${f}:${lineno}: ${kind} (spec=${spec}): ${text}"
        else
          echo "${f}:${lineno}: ${kind}: ${text}"
        fi
        had_violation=1
      done <<<"$out"
    fi
  done < <(find "$dir" -type f -name '*.mjs' -print0 2>/dev/null)
  return $had_violation
}

# verifiers/_shared/ is the documented neutral helper location. To block the
# "shared helper launders training imports" attack, we RECURSIVELY scan it with
# a stricter rule: _shared files may not import from ANY category sibling. That
# keeps the helper convention useful (pure utilities only) without letting it
# become a backchannel for ground-truth leaks.
scan_shared() {
  local shared_dir="${VERIFIERS_DIR}/_shared"
  [[ -d "$shared_dir" ]] || return 0
  # Forbidden prefixes for _shared: any path that reaches into a sibling category,
  # regardless of nesting depth (e.g. `../training-time/`, `../../training-time/`,
  # `../../../without-groundtruth/`). Uses the CATEGORIES: form so the Node side
  # builds an appropriately-anchored regex.
  local forbidden_shared="CATEGORIES:training-time,inference-time,without-groundtruth"

  local had_violation=0
  while IFS= read -r -d $'\0' f; do
    local out
    out="$(scan_file "$f" "$forbidden_shared" || true)"
    if [[ -n "$out" ]]; then
      while IFS=$'\t' read -r lineno kind text spec; do
        [[ -n "$lineno" ]] || continue
        if [[ -n "${spec:-}" ]]; then
          echo "${f}:${lineno}: shared-helper-${kind} (spec=${spec}): ${text}"
        else
          echo "${f}:${lineno}: shared-helper-${kind}: ${text}"
        fi
        had_violation=1
      done <<<"$out"
    fi
  done < <(find "$shared_dir" -type f -name '*.mjs' -print0 2>/dev/null)
  return $had_violation
}

overall=0
if ! check_mjs_allowlist; then overall=1; fi
for cat in training-time inference-time without-groundtruth; do
  if ! scan_category "$cat"; then
    overall=1
  fi
done
if ! scan_shared; then overall=1; fi

exit $overall
