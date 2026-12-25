import { statSync } from "node:fs";

for (const specifier of [
  "#dist/cli-runtime/cli.js",
  "#javascript-analysis-worker",
  "#web-bundle-analysis-worker",
]) {
  const output = new URL(import.meta.resolve(specifier));
  if (!statSync(output, { throwIfNoEntry: false })?.isFile()) {
    console.error(
      `Missing build output for ${specifier}. Run npm run build:cached before npm run knip.`,
    );
    process.exitCode = 1;
  }
}
