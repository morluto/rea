import { statSync } from "node:fs";

export const knipCli = new URL("../bin/knip.js", import.meta.resolve("knip"));

if (import.meta.main) {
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

  if (!process.exitCode) {
    if (process.env.GITHUB_ACTIONS !== "true")
      process.argv.splice(
        2,
        0,
        "--cache",
        "--cache-location",
        "node_modules/.cache/knip/built",
      );
    await import(knipCli.href);
  }
}
