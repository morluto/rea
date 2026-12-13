#!/usr/bin/env node

import { syncCursorPluginSkill } from "./lib/cursor-plugin-bundle.mjs";
import { runSkillSyncCli } from "./lib/plugin-skill-sync.mjs";

await runSkillSyncCli({
  sync: syncCursorPluginSkill,
});
