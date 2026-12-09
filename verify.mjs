import { runSelfTest } from "./app/self-test.mjs";

const maxRuns = Number(process.argv[2] ?? 99);
const result = runSelfTest(maxRuns);

console.log(`LongRun Proxy self-test · maxRuns=${result.maxRuns}`);
for (const testCase of result.cases) {
  console.log(
    [
      testCase.ok ? "PASS" : "FAIL",
      testCase.label,
      `${testCase.originalRuns} -> ${testCase.projectedRuns} runs`,
      `${testCase.itemsBefore} -> ${testCase.itemsAfter} items`,
      `foldStart=${testCase.foldStart}`,
      `prefix=${testCase.prefixPreserved}`,
      `text=${testCase.textPreserved}`,
    ].join(" | "),
  );
}
console.log(result.ok ? "ALL PASS" : "FAILED");
process.exitCode = result.ok ? 0 : 1;