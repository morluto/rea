import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { syncCursorPluginSkill } from "./lib/cursor-plugin-bundle.mjs";
import { checkOnly } from "./lib/generated-file.mjs";

const check = checkOnly("Cursor plugin skill");

await syncCursorPluginSkill({
  root: join(dirname(fileURLToPath(import.meta.url)), ".."),
  check,
});
