#!/usr/bin/env node

import { setTimeout as delay } from "node:timers/promises";
import { WindowsPrivateRuntime } from "../dist/windows/WindowsPrivateRuntime.js";

if (process.platform !== "win32" || process.argv.length !== 3)
  throw new Error(
    "Android workspace guardian requires Windows and one parent directory",
  );

const runtime = WindowsPrivateRuntime.create(process.argv[2], "rea-android-");
const ready = await new Promise((resolve) => {
  process.stdout.once("error", () => resolve(false));
  process.stdout.write(
    JSON.stringify({
      path: runtime.observation.path,
      volumeSerial: runtime.observation.volumeSerial,
      fileId: runtime.observation.fileId,
      privateDacl: runtime.observation.privateDacl,
    }) + "\n",
    (error) => resolve(error == null),
  );
});

if (ready) {
  for await (const _ of process.stdin) {
    // No commands are accepted; only EOF grants cleanup authority.
  }
} else {
  process.stdin.destroy();
}

for (;;) {
  try {
    await runtime.close();
    process.exit(0);
  } catch {
    await delay(1000);
  }
}
