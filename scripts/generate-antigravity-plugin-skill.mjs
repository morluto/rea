#!/usr/bin/env node

import { syncAntigravityPluginSkill } from "./lib/antigravity-plugin-bundle.mjs";
import { runSkillSyncCli } from "./lib/plugin-skill-sync.mjs";

await runSkillSyncCli({
  sync: syncAntigravityPluginSkill,
});
