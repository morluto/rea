import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const traceLauncher = (event, facts = {}) => {
  if (process.env.REA_PORTABLE_LAUNCHER_TRACE === "1") {
    process.stderr.write(
      JSON.stringify({ portable_launcher: { event, ...facts } }) + "\n",
    );
  }
};

traceLauncher("bootstrap_started", { pid: process.pid });
const entry = resolve(import.meta.dirname, "../app/scripts/rea.mjs");
process.argv[1] = entry;
// Clear package-manager context only in this child, preserving the caller.
delete process.env.npm_command;
traceLauncher("bootstrap_importing_entry");
await import(pathToFileURL(entry).href);
