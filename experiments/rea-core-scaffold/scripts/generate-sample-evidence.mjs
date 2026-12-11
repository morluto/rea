import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(root, "samples", "out");
await mkdir(outputDir, { recursive: true });

const runs = [
  ["electron", "analyze-javascript-application", path.join(root, "samples", "electron")],
  ["game", "analyze-javascript-application", path.join(root, "samples", "game")],
  ["website", "inspect-web-page", "http://127.0.0.1:4179/"],
];

for (const [name, command, target] of runs) {
  let stdout = "";
  let stderr = "";
  const code = await main([command, target, "--basis", "education-sample"], {
    stdout: { write: (value) => { stdout += value; } },
    stderr: { write: (value) => { stderr += value; } },
    stdin: process.stdin,
    env: process.env,
  });
  if (code !== 0) throw new Error(`${name} analysis failed (${code}): ${stderr}`);
  const evidence = JSON.parse(stdout);
  const destination = path.join(outputDir, `${name}.evidence.json`);
  await writeFile(destination, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "w" });
  console.log(`${name}: ${evidence.evidence_id} -> ${path.relative(root, destination)}`);
}
