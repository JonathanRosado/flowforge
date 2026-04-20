// Without-groundtruth verifier: cheap consistency check — does the predicted
// function name actually appear in any observed call site? Stub for the real
// callgraph analyzer; good enough as a training-free signal.

export function scoreCallgraphConsistency(predictedName, observedCallSites) {
  if (typeof predictedName !== "string" || predictedName.length === 0) {
    return 0.0;
  }
  if (!Array.isArray(observedCallSites)) {
    return 0.0;
  }
  for (const site of observedCallSites) {
    let s;
    try {
      s = typeof site === "string" ? site : JSON.stringify(site);
    } catch {
      // Circular / unstringifiable value — skip this site rather than biasing.
      continue;
    }
    if (typeof s === "string" && s.includes(predictedName)) {
      return 1.0;
    }
  }
  return 0.0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cases = [
    {
      name: "name appears in a string call site scores 1.0",
      pred: "parseHeader",
      sites: ["foo()", "result = parseHeader(buf)"],
      want: 1.0,
    },
    {
      name: "name appears inside a stringified object scores 1.0",
      pred: "decode",
      sites: [{ fn: "decode", args: 2 }],
      want: 1.0,
    },
    {
      name: "name missing scores 0.0",
      pred: "missingFn",
      sites: ["a()", "b()"],
      want: 0.0,
    },
    { name: "non-array sites clamps to 0.0", pred: "x", sites: null, want: 0.0 },
    { name: "empty predicted name clamps to 0.0", pred: "", sites: ["x"], want: 0.0 },
    { name: "empty sites scores 0.0", pred: "x", sites: [], want: 0.0 },
  ];
  let failed = 0;
  for (const c of cases) {
    const got = scoreCallgraphConsistency(c.pred, c.sites);
    const ok = got === c.want;
    process.stdout.write(`${ok ? "PASS" : "FAIL"} ${c.name}: got=${got} want=${c.want}\n`);
    if (!ok) failed++;
  }
  if (failed > 0) {
    process.stderr.write(`callgraph-consistency smoke: ${failed} case(s) failed\n`);
    process.exit(1);
  }
  process.stdout.write("callgraph-consistency smoke: OK\n");
}
