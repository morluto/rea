import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyPortableDirectory } from "./lib/portable-inventory.mjs";

const { values } = parseArgs({
  options: { directory: { type: "string" } },
});
if (!values.directory) throw new Error("Pass --directory <portable folder>.");
const manifest = await verifyPortableDirectory(resolve(values.directory));
console.log(
  JSON.stringify({
    ok: true,
    check: "inventory_and_sha256",
    files: manifest.files.length,
    bundleExecuted: false,
    publisherVerified: false,
  }),
);
