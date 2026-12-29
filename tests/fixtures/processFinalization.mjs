import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [mode, directory, finalExitCode = "0"] = process.argv.slice(2);

if (mode === "delayed-ignoring") await delay(500);

writeFileSync(join(directory, "pid.txt"), String(process.pid));
writeFileSync(
  join(directory, "periodic.json"),
  JSON.stringify({ phase: "periodic" }),
);

if (mode === "exits") process.exit(0);

if (mode === "descendant") {
  const childDirectory = join(directory, "descendant");
  mkdirSync(childDirectory);
  spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "ignoring", childDirectory],
    { detached: true, stdio: "ignore" },
  );
}

if (mode === "ignoring" || mode === "delayed-ignoring") {
  process.on("SIGTERM", () => {
    writeFileSync(join(directory, "sigterm-received"), "received");
  });
  process.on("SIGINT", () => undefined);
} else {
  process.on("SIGTERM", () => {
    writeFileSync(join(directory, "sigterm-received"), "received");
    process.stdout.write("finalized\n");
    writeFileSync(
      join(directory, "final.json"),
      JSON.stringify({ phase: "final" }),
    );
    process.exit(Number(finalExitCode));
  });
}

setInterval(() => undefined, 1_000);
