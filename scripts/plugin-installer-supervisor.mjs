import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Server } from "node:net";
import { join } from "node:path";

// The launcher forks this group leader and transfers a copy of its install
// lease. An IPC disconnect still reaches the group leader after launcher death.
if (process.platform !== "win32" && process.connected) {
  const marker = join(process.cwd(), ".rea-plugin-cleanup-owner");
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.kill(-process.pid, "SIGKILL"), 1_000);
    process.kill(-process.pid, "SIGTERM");
  };
  process.on("disconnect", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  process.once(
    "message",
    ({ command, arguments: arguments_, hostIdentity }, lease) => {
      if (stopping || !process.connected) return;
      if (!(lease instanceof Server)) {
        process.stderr.write(
          "REA plugin could not transfer its install lease.\n",
        );
        process.exit(1);
      }
      try {
        writeFileSync(
          marker,
          `${JSON.stringify({
            pid: process.pid,
            path: process.cwd(),
            kind: "installer",
            host: hostIdentity,
          })}\n`,
          { mode: 0o600 },
        );
        const npm = spawn(command, arguments_, {
          stdio: ["ignore", "inherit", "inherit"],
        });
        npm.once("error", () => {
          process.stderr.write("REA plugin could not start npm.\n");
          process.exit(1);
        });
        npm.once("exit", (status) => {
          if (stopping) return;
          lease.unref();
          process.exit(status ?? 1);
        });
      } catch {
        process.stderr.write(
          "REA plugin could not supervise npm in the staging directory.\n",
        );
        process.exit(1);
      }
    },
  );
}
