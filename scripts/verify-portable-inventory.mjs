import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  formatPortableManifestFailure,
  verifyPortableDirectory,
} from "./lib/portable-inventory.mjs";

const { values } = parseArgs({
  options: { directory: { type: "string" } },
});
if (!values.directory) {
  console.error("Pass --directory <portable folder>.");
  process.exitCode = 1;
} else {
  const manifest = await verifyPortableDirectory(resolve(values.directory));
  if (!manifest.ok) {
    console.error(formatPortableManifestFailure(manifest.error));
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        ok: true,
        check: "inventory_and_sha256",
        files: manifest.value.files.length,
        bundleExecuted: false,
        publisherVerified: false,
      }),
    );
  }
}
