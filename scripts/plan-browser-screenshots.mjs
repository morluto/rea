import { readFile } from "node:fs/promises";
import { planScreenshotMatrix } from "../src/domain/browserScenarioMatrix.ts";

if (process.argv.length !== 3) {
  process.stderr.write(
    "Usage: node --import tsx scripts/plan-browser-screenshots.mjs matrix.json\n",
  );
  process.exitCode = 1;
} else {
  try {
    const input = JSON.parse(await readFile(process.argv[2], "utf8"));
    const cells = planScreenshotMatrix(input);
    process.stdout.write(JSON.stringify(cells, null, 2) + "\n");
  } catch {
    process.stderr.write(
      "Cannot plan screenshots. Check the matrix JSON, launch executable path, URL, ready selector and distinct viewport and color scheme lists.\n",
    );
    process.exitCode = 1;
  }
}
