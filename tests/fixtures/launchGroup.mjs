import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [scenario, pidFile] = process.argv.slice(2);

if (scenario === "member") {
  writeFileSync(pidFile, String(process.pid));
  setTimeout(() => {}, 60_000);
} else {
  const child = spawn(process.execPath, [process.argv[1], "member", pidFile], {
    stdio: "ignore",
    env:
      scenario === "other-token"
        ? { REA_PROCESS_RUN_ID: "other" }
        : { REA_LAUNCH_FIXTURE: "member" },
  });
  if (scenario === "exit") child.unref();
}
