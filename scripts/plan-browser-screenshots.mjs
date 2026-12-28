import { readFile } from "node:fs/promises";
import { planScreenshotMatrix } from "../src/domain/browserScenarioMatrix.ts";
import { err } from "../src/domain/result.ts";

async function plan(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    return err({
      _tag: "MatrixReadFailed",
      path: "file",
      reason: cause.code ?? "unreadable",
    });
  }
  let input;
  try {
    input = JSON.parse(text);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    return err({
      _tag: "InvalidMatrixJson",
      path: "file",
      reason: "invalid JSON",
    });
  }
  return planScreenshotMatrix(input);
}

if (process.argv.length !== 3) {
  process.stderr.write(
    "Usage: node --import tsx scripts/plan-browser-screenshots.mjs matrix.json\n",
  );
  process.exitCode = 1;
} else {
  const result = await plan(process.argv[2]);
  if (result.ok)
    process.stdout.write(JSON.stringify(result.value, null, 2) + "\n");
  else {
    process.stderr.write(
      "Cannot plan screenshots at " +
        result.error.path +
        ": " +
        result.error.reason +
        "\n",
    );
    process.exitCode = 1;
  }
}
