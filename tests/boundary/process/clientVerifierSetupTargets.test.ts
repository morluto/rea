import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { verifyClientSetup } from "../../../scripts/verify/clients/setup.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const refusal =
  "Setup writes must stay within the selected configuration and skill directory";
const profile = resolve("profile");
const configPath = join(profile, "settings.json");
const skillDirectory = join(profile, "skills", "reverse-engineer-anything");
const sibling = join(`${skillDirectory}-sibling`, "AGENTS.md");

const planSetup = async (...targets: string[]) => {
  const flags: unknown[] = [];
  const lab = await createTestTempDirectory("rea-setup-plan-");
  const pending = verifyClientSetup({
    client: "fixture",
    commands: {
      exec: async (_command: string, args: readonly string[]) => {
        flags.push(args.at(-2));
        if (args.includes("--yes")) throw new Error("stop before setup");
        return {
          stdout: JSON.stringify({
            status: "planned",
            plannedActions: targets.map((target) => ({ target })),
          }),
          stderr: "",
        };
      },
    },
    runtimeRoot: profile,
    environment: {},
    workspace: profile,
    lab,
    configPath,
    original: "",
    skillDirectory,
    checkConfigured: () => {},
  });
  const message = await pending.then(
    () => "completed",
    (cause: unknown) => (cause as Error).message,
  );
  return { flags, message };
};

it.each([
  ["a relative path", relative(process.cwd(), join(skillDirectory, "a.md"))],
  ["a sibling", sibling],
  ["parent traversal", `${skillDirectory}/../outside/AGENTS.md`],
  ["the profile", profile],
])("refuses a setup plan that writes %s", async (_name, target) => {
  expect(await planSetup(configPath, skillDirectory, target)).toEqual({
    flags: ["--dry-run"],
    message: refusal,
  });
});

it("applies a setup plan that stays within its config and skill", async () => {
  const child = join(skillDirectory, "AGENTS.md");
  expect(await planSetup(configPath, skillDirectory, child)).toEqual({
    flags: ["--dry-run", "--yes"],
    message: "stop before setup",
  });
});

it.each([
  ["config", configPath, skillDirectory],
  ["skill", skillDirectory, configPath],
])("requires the %s in the setup plan", async (_name, missing, present) => {
  expect(await planSetup(present)).toEqual({
    flags: ["--dry-run"],
    message: `Missing planned setup destination: ${missing}`,
  });
});

it.each(
  ["claude", "copilot", "gemini", "opencode", "qwen"].filter(
    (client) =>
      process.platform !== "win32" ||
      (client !== "copilot" && client !== "opencode"),
  ),
)(
  "%s refuses a setup plan outside its skill before writing",
  async (client) => {
    const state = await createTestTempDirectory("rea-client-plan-");
    const commands = join(state, "commands.mjs");
    const fixture = join(state, "fixture.mjs");
    const hook = join(state, "hook.mjs");
    await writeFile(
      commands,
      `import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const layouts={
 claude:env=>[env.CLAUDE_CONFIG_DIR,'.claude.json',join(env.CLAUDE_CONFIG_DIR??'','skills')],
 copilot:env=>[env.COPILOT_HOME,'mcp-config.json',join(env.HOME??'','.agents','skills')],
 gemini:env=>[env.GEMINI_CLI_HOME,'.gemini/settings.json',join(env.GEMINI_CLI_HOME??'','.agents','skills')],
 opencode:env=>[env.OPENCODE_CONFIG_DIR,'opencode.jsonc',join(env.USERPROFILE??'','.agents','skills')],
 qwen:env=>[env.QWEN_HOME,'settings.json',join(env.HOME??'','.agents','skills')],
};
export async function createVerifierCommands(){return {
 async exec(command,args,options={}){
  if(command==='git')return {stdout:'',stderr:''};
  if(args.includes('--version'))return {stdout:'fake client',stderr:''};
  if(args.includes('setup') && args.includes('--dry-run')){
    if(['copilot','gemini','qwen'].includes(process.env.CLIENT) && (options.env.SystemRoot!==process.env.SystemRoot || options.env.STATE!==undefined))
      throw new Error('Expected an isolated setup environment with SystemRoot');
    const [profile,config,skills]=layouts[process.env.CLIENT](options.env);
    const skill=join(skills,'reverse-engineer-anything');
    return {stdout:JSON.stringify({status:'planned',plannedActions:[{target:join(profile,config)},{target:skill},{target:skill+'-sibling/AGENTS.md'}]}),stderr:''};
  }
  await writeFile(process.env.STATE+'/setup-advanced','yes'); throw Error('intentional stop before setup mutation');
 }, async close(){} };}`,
    );
    await writeFile(
      fixture,
      `export { toolCallMessage } from ${JSON.stringify(new URL("../../../scripts/verify/clients/model-fixture.mjs", import.meta.url).href)};
export async function createAnthropicModelFixture(){return {baseUrl:'http://127.0.0.1:1',async close(){}};} export const createOpenAiModelFixture=createAnthropicModelFixture;`,
    );
    await writeFile(
      hook,
      `import {registerHooks} from 'node:module';import{pathToFileURL}from'node:url';
registerHooks({resolve(specifier,context,next){if(context.parentURL?.endsWith('/scripts/verify-'+process.env.CLIENT+'-client.mjs')){let f;if(specifier==='./lib/verify-commands.mjs')f='commands.mjs';if(specifier==='./verify/clients/anthropic-model-fixture.mjs'||specifier==='./verify/clients/model-fixture.mjs')f='fixture.mjs';if(f)return{url:pathToFileURL(process.env.STATE+'/'+f).href,shortCircuit:true};}return next(specifier,context);}});`,
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(hook).href,
        fileURLToPath(
          new URL(
            `../../../scripts/verify-${client}-client.mjs`,
            import.meta.url,
          ),
        ),
      ],
      {
        encoding: "utf8",
        cwd: state,
        timeout: 10_000,
        env: {
          ...process.env,
          SystemRoot: process.env.SystemRoot ?? state,
          STATE: state,
          CLIENT: client,
          TMPDIR: state,
          TMP: state,
          TEMP: state,
        },
      },
    );
    expect(result.status).not.toBe(0);
    await expect(
      readFile(join(state, "setup-advanced"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.stderr).toContain(refusal);
  },
);
