// Training-time verifier: exact-match scoring against ground truth.
// Boundary rule: training-time verifiers have access to `groundTruth`; they are
// for offline eval, never to be imported from inference-time code.

export function scoreExactMatch(prediction, groundTruth) {
  if (typeof prediction !== "string" || typeof groundTruth !== "string") {
    return 0.0;
  }
  return prediction === groundTruth ? 1.0 : 0.0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cases = [
    { name: "identical strings score 1.0", pred: "foo", gt: "foo", want: 1.0 },
    { name: "different strings score 0.0", pred: "foo", gt: "bar", want: 0.0 },
    { name: "null prediction clamps to 0.0", pred: null, gt: "foo", want: 0.0 },
    { name: "number prediction clamps to 0.0", pred: 42, gt: "42", want: 0.0 },
    { name: "empty strings that match score 1.0", pred: "", gt: "", want: 1.0 },
  ];
  let failed = 0;
  for (const c of cases) {
    const got = scoreExactMatch(c.pred, c.gt);
    const ok = got === c.want;
    process.stdout.write(`${ok ? "PASS" : "FAIL"} ${c.name}: got=${got} want=${c.want}\n`);
    if (!ok) failed++;
  }
  if (failed > 0) {
    process.stderr.write(`exact-match smoke: ${failed} case(s) failed\n`);
    process.exit(1);
  }
  process.stdout.write("exact-match smoke: OK\n");
}
