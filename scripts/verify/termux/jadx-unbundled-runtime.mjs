import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../../../dist/", import.meta.url));
const entries = {
  mcp: { main: "main.js" },
  "cli-runtime": {
    cli: "cli.js",
    cliOneShot: "cliOneShot.js",
    cliBuiltinArguments: "cliBuiltinArguments.js",
    cliResources: "cli/cliResources.js",
    cliResultOutput: "cli/cliResultOutput.js",
    mcpDoctor: "mcpDoctor.js",
  },
};

for (const [directory, modules] of Object.entries(entries)) {
  const output = join(dist, directory);
  await mkdir(output, { recursive: true });
  for (const [name, path] of Object.entries(modules)) {
    await access(join(dist, path));
    await writeFile(
      join(output, `${name}.js`),
      `export * from ${JSON.stringify(`../${path}`)};\n`,
    );
  }
}
