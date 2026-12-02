import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { registrationChildEnvironment } from "../../tests/support/cli/registrationEnvironment.js";
import { createTestProcessRegistry } from "../../tests/support/process/processFixture.js";
import { resolveMcpRegistrationClients } from "./McpRegistrationCatalog.js";
import { supportedClients } from "./SupportedClients.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";

const selectAgent = async (agent: string) => {
  const root = await createTestTempDirectory("rea-mcp-alias-");
  const resources = new ArtifactResourceScope();
  try {
    return await resolveMcpRegistrationClients(
      {
        agents: [agent],
        global: true,
        cwd: root,
        home: root,
        platform: process.platform,
        environment: {},
      },
      resources,
    );
  } finally {
    await resources.close();
  }
};

it.each([
  ["cline-vscode", "cline"],
  ["codeium", "windsurf"],
  ["cascade", "windsurf"],
  ["droid", "factory-droid"],
  ["factory", "factory-droid"],
  ["gemini", "gemini-cli"],
  ["github-copilot", "github-copilot-cli"],
  ["vscode_local", "vscode"],
  ["grok", "grok-build"],
  ["hermes-agent", "hermes"],
  ["kilo", "kilo-code"],
  ["kilocode", "kilo-code"],
  ["kimi", "kimi-code"],
  ["kiro", "kiro-cli"],
  ["mastra", "mastracode"],
  ["muse", "muse"],
  ["pi-agent", "pi"],
])("resolves registration alias %s as %s", async (alias, expected) => {
  const result = await selectAgent(alias.toUpperCase());
  if (!result.ok) throw result.error;
  expect(result.value.map(({ id }) => id)).toEqual([expected]);
});

it.each(["__proto__", "constructor", "unknown-client"])(
  "rejects unknown registration identity %s",
  async (agent) => {
    const result = await selectAgent(agent);
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "ConfigurationError" },
    });
  },
);

const clientSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  configPath: z.string(),
  configPaths: z.array(z.string()).optional(),
  scope: z.enum(["global", "project"]),
  format: z.string(),
  privateProfile: z.object({ home: z.string() }).optional(),
  inlineConfiguration: z
    .object({
      origin: z.literal("KILO_CONFIG_CONTENT"),
      documents: z.unknown(),
    })
    .optional(),
});
const resultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.array(clientSchema) }),
  z.object({
    ok: z.literal(false),
    error: z.object({ tag: z.string(), message: z.string() }),
  }),
]);

const catalogObservationsSchema = z.object({
  empty: resultSchema,
  layeredKilo: resultSchema,
  layeredOpenCode: resultSchema,
  explicit: resultSchema,
  detected: resultSchema,
  project: resultSchema,
  onlyGlobal: resultSchema,
  defaultProject: resultSchema,
  projectAmp: resultSchema,
  unknown: resultSchema,
  blockedCandidate: resultSchema.nullable(),
  unknownDetection: resultSchema,
  cancelled: resultSchema,
  ancestorLayers: resultSchema.nullable(),
  selectedLayers: resultSchema,
  projectReadonly: resultSchema.nullable(),
  noRepository: resultSchema.nullable(),
  disabled: resultSchema.nullable(),
  invalidInline: resultSchema,
  invalidGit: resultSchema.nullable(),
  unterminatedGit: resultSchema.nullable(),
  linkedWorktree: resultSchema.nullable(),
  bareWorktree: resultSchema.nullable(),
  incompleteBareWorktree: resultSchema.nullable(),
  missingTarget: resultSchema.nullable(),
  cancelledGit: resultSchema.nullable(),
  repeatedFile: resultSchema,
  repeatedDirectory: resultSchema,
  whitespaceWorktree: resultSchema.nullable(),
});

const FAKE_GIT_PROGRAM = String.raw`const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.REA_TEST_GIT_STATE,"utf8"));
fs.appendFileSync(process.env.REA_TEST_GIT_CALLS,JSON.stringify(process.argv.slice(2))+"\n");
if (state.invalid) process.stdout.write(Buffer.from([255,10]));
else if (state.unterminated) process.stdout.write(state.root);
else if (state.hang) { fs.writeFileSync(state.hang,"ready"); setInterval(()=>{},1000); }
else {
 const key=process.argv[3];
 process.stdout.write(key==="--show-toplevel"?state.root+"\n":key==="--git-dir"?state.git+"\n":key==="--git-common-dir"?state.common+"\n":(state.listing ?? "worktree "+state.primary+"\0HEAD inert\0\0"));
}
`;

const CATALOG_PROGRAM = `
      import { homedir } from 'node:os';
      import { join, relative, isAbsolute, delimiter } from 'node:path';
      import { mkdir, writeFile, rm, realpath, readFile, lstat } from 'node:fs/promises';
      const home = process.env.HOME;
      if (!home || await realpath(home) !== await realpath(homedir())) throw Error('Fixture HOME not selected before catalog import.');
      for (const key of ['USERPROFILE','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','APPDATA','LOCALAPPDATA']) {
        const path = relative(home, process.env[key]);
        if (path.startsWith('..') || isAbsolute(path)) throw Error('Fixture location escaped: ' + key);
      }
      const { resolveMcpRegistrationClients } = await import(${JSON.stringify(new URL("./McpRegistrationCatalog.ts", import.meta.url).href)});
      const { ArtifactResourceScope } = await import(${JSON.stringify(new URL("../resources/ArtifactResourceScope.ts", import.meta.url).href)});
      const resources = new ArtifactResourceScope();
      try {
      const posix = process.platform !== 'win32';
      const cwd = join(home, 'project');
      await mkdir(cwd);
      // Goose's system layer stays inside HOME, so no test reads the host's file.
      const selection = { agents: [], global: true, home, cwd, platform: process.platform, environment: process.env, systemPaths: { gooseSystemConfig: join(home, 'goose-system.yaml') } };
      const observe = async (changes = {}) => {
        const result = await resources.run(() => resolveMcpRegistrationClients({ ...selection, ...changes }, resources));
        if (!result.ok) return { ok: false, error: { tag: result.error._tag, message: result.error.message } };
        for (const client of result.value) for (const source of [client.configPath,...(client.configPaths ?? [])]) {
          const path = relative(home, source);
          if (path.startsWith('..') || isAbsolute(path)) throw Error('Catalog path escaped temporary HOME: ' + client.id);
        }
        return result;
      };
      // Only the authored POSIX Git executable and newline-path controls are omitted on Windows.
      const observeProject = changes => posix ? observe({agents:['kilo'],global:false,...changes}) : null;
      const empty = await observe();
      const layeredRoot = join(home, 'layered', 'kilo');
      await mkdir(layeredRoot, { recursive: true });
      for (const name of ['config.json','kilo.json','kilo.jsonc','opencode.json','opencode.jsonc']) await writeFile(join(layeredRoot,name),'{}');
      const layeredKilo = await observe({ agents:['kilo'], environment:{...process.env,XDG_CONFIG_HOME:join(home,'layered')} });
      const layeredOpenCode = await observe({ agents:['opencode'] });
      const customCodex = join(home, 'selected-codex');
      const explicit = await observe({ agents: ['CODEX','Amp','gemini','fx','codeium','windsurf'], environment: { ...process.env, CODEX_HOME: customCodex } });
      await mkdir(join(home, '.claude'));
      await mkdir(join(home, '.cursor'));
      const detected = await observe();
      const gitBin = join(home, 'git-bin');
      await mkdir(gitBin);
      const gitState = join(home, 'git-state.json');
      const gitCalls = join(home, 'git-calls.jsonl');
      await mkdir(join(cwd, '.git'));
      const gitProgram = ${JSON.stringify("#!" + process.execPath + "\n" + FAKE_GIT_PROGRAM)};
      await writeFile(join(gitBin,'git'),gitProgram,{mode:0o755});
      const gitEnvironment = {...process.env, PATH:gitBin+delimiter+process.env.PATH, REA_TEST_GIT_STATE:gitState, REA_TEST_GIT_CALLS:gitCalls};
      const state = {root:cwd,git:join(cwd,'.git'),common:join(cwd,'.git')};
      await writeFile(gitState,JSON.stringify(state));
      selection.environment = gitEnvironment;
      await mkdir(join(cwd, '.github'));
      await writeFile(join(cwd, '.github', 'mcp.json'), '{}');
      await mkdir(join(cwd, '.kilocode'));
      await writeFile(join(cwd, '.kilocode', 'kilo.jsonc'), '{}');
      const project = await observe({ agents: ['github-copilot-cli',...(posix?['kilo']:[]),'opencode'], global: false });
      const nested = join(cwd,'nested');
      await mkdir(join(nested,'.kilocode'),{recursive:true});
      await writeFile(join(cwd,'kilo.json'),'{}');
      await writeFile(join(nested,'kilo.jsonc'),'{}');
      await writeFile(join(cwd,'opencode.json'),'{}');
      await writeFile(join(nested,'opencode.jsonc'),'{}');
      await writeFile(join(nested,'.kilocode','kilo.jsonc'),'{}');
      const ancestorLayers = await observeProject({cwd:nested});
      const overrideFile = join(home,'override.json');
      const overrideDirectory = join(home,'override-dir');
      await writeFile(overrideFile,'{}');
      await mkdir(overrideDirectory);
      await writeFile(join(overrideDirectory,'kilo.jsonc'),'{}');
      await writeFile(join(overrideDirectory,'opencode.json'),'{}');
      const selectedLayers = await observe({agents:['kilo'],environment:{...gitEnvironment,KILO_CONFIG:overrideFile,KILO_CONFIG_DIR:overrideDirectory,KILO_CONFIG_CONTENT:'{"metadata":"selected","mcp":{"peer":{"type":"local","command":["peer"]}}}'}});
      const projectReadonly = await observeProject({cwd:nested,environment:{...gitEnvironment,KILO_CONFIG:overrideFile,KILO_CONFIG_DIR:overrideDirectory,KILO_CONFIG_CONTENT:'{"metadata":"readonly"}'}});
      const noRepository = await observeProject({cwd:home});
      const disabled = await observeProject({environment:{...gitEnvironment,KILO_DISABLE_PROJECT_CONFIG:'true'}});
      const invalidInline = await observe({agents:['kilo'],environment:{...gitEnvironment,KILO_CONFIG_CONTENT:'{'}});
      await writeFile(gitState,JSON.stringify({...state,invalid:true}));
      const invalidGit = await observeProject({});
      await writeFile(gitState,JSON.stringify({...state,unterminated:true}));
      const unterminatedGit = await observeProject({});
      const primary = join(home,'primary');
      await mkdir(join(primary,'.git'),{recursive:true});
      await mkdir(join(primary,'nested','.kilo'),{recursive:true});
      await writeFile(join(primary,'nested','.kilo','opencode.json'),'{}');
      await writeFile(gitState,JSON.stringify({...state,common:join(primary,'.git'),primary}));
      const linkedWorktree = await observeProject({cwd:nested});
      const bare = join(home,'repository.git');
      await mkdir(join(bare,'.kilo'),{recursive:true});
      await writeFile(join(bare,'.kilo','kilo.json'),'{}');
      const nul = String.fromCharCode(0);
      const bareRecord = ['worktree '+bare,'bare'].join(nul);
      await writeFile(gitState, JSON.stringify({...state,common:bare,listing:[bareRecord,'','worktree '+primary,'HEAD inert','',''].join(nul)}));
      const bareWorktree = await observeProject({cwd:nested});
      await writeFile(gitState, JSON.stringify({...state,common:bare,listing:bareRecord}));
      const incompleteBareWorktree = await observeProject({cwd:nested});
      await writeFile(gitState,JSON.stringify(state));
      const emptyRoot = join(home,'empty-worktree');
      await mkdir(join(emptyRoot,'.git'),{recursive:true});
      await writeFile(gitState,JSON.stringify({root:emptyRoot,git:join(emptyRoot,'.git'),common:join(emptyRoot,'.git')}));
      const missingTarget = await observeProject({cwd:emptyRoot,environment:{...gitEnvironment,KILO_CONFIG_DIR:overrideDirectory}});
      let cancelledGit = null;
      if(posix) {
      const ready = join(home,'git-ready');
      await writeFile(gitState,JSON.stringify({...state,hang:ready}));
      const duringGit = new AbortController();
      const cancellation = observeProject({signal:duringGit.signal});
      try {
        const end = Date.now()+3000;
        while(true) { try { await lstat(ready); break; } catch(error) { if(error.code!=='ENOENT')throw error; } if(Date.now()>=end)throw Error('Inert Git did not become ready');await new Promise(resolve=>setTimeout(resolve,10)); }
      } finally { duringGit.abort({fixture:'during-readonly-git'}); }
      cancelledGit = await cancellation;
      await writeFile(gitState,JSON.stringify(state));
      const gitQueries = (await readFile(gitCalls,'utf8')).trimEnd().split('\\n').map(line=>JSON.parse(line));
      for(const args of gitQueries)if(![['rev-parse','--show-toplevel'],['rev-parse','--git-dir'],['rev-parse','--git-common-dir'],['worktree','list','--porcelain','-z']].some(expected=>JSON.stringify(expected)===JSON.stringify(args)))throw Error('Unexpected Git command');
      }
      let whitespaceWorktree = null;
      if(posix) {
      const whitespaceRoot = join(home,' worktree'+String.fromCharCode(10)+'with-space ');
      await mkdir(join(whitespaceRoot,'.git'),{recursive:true});
      await writeFile(gitState,JSON.stringify({root:whitespaceRoot,git:join(whitespaceRoot,'.git'),common:join(whitespaceRoot,'.git')}));
      whitespaceWorktree = await observeProject({cwd:whitespaceRoot});
      await writeFile(gitState,JSON.stringify(state));
      }
      const repeatedFile = await observe({agents:['kilo'],environment:{...gitEnvironment,XDG_CONFIG_HOME:join(home,'layered'),KILO_CONFIG:join(layeredRoot,'kilo.json')}});
      await mkdir(join(home,'.kilocode'));
      await mkdir(join(home,'.kilo'));
      await writeFile(join(home,'.kilo','opencode.json'),'{}');
      const repeatedDirectory = await observe({agents:['kilo'],environment:{...gitEnvironment,KILO_CONFIG_DIR:join(home,'.kilocode')}});
      const onlyGlobal = await observe({ agents: ['cursor','goose'], global: false });
      const defaultProject = await observe({ global: false });
      const projectAmp = await observe({ agents: ['amp'], global: false });
      const unknown = await observe({ agents: ['unknown-client'] });
      await writeFile(join(cwd, '.kilo'), 'blocks candidate directory');
      const blockedCandidate = await observeProject({});
      await writeFile(join(home, '.cline'), 'blocks detection directory');
      const unknownDetection = await observe();
      const controller = new AbortController(); controller.abort({ fixture: 'cancel' });
      const cancelled = await observe({ agents: ['amp'], signal: controller.signal });
      console.log(JSON.stringify({ empty, layeredKilo, layeredOpenCode, explicit, detected, project, onlyGlobal, defaultProject, projectAmp, unknown, blockedCandidate, unknownDetection, cancelled, ancestorLayers, selectedLayers, projectReadonly, noRepository, disabled, invalidInline, invalidGit, unterminatedGit, linkedWorktree, bareWorktree, incompleteBareWorktree, missingTarget, cancelledGit, repeatedFile, repeatedDirectory, whitespaceWorktree }));
      } finally { await resources.close(); if(resources.hasPending) throw Error("Git cleanup remained owned."); }
    `;

const REVIEWED_CLIENT_IDS = [
  "antigravity",
  "cline",
  "cline-cli",
  "claude-code",
  "claude-desktop",
  "codex",
  "cursor",
  "factory-droid",
  "fx",
  "gemini-cli",
  "goose",
  "github-copilot-cli",
  "grok-build",
  "hermes",
  "junie",
  "kilo-code",
  "kimi-code",
  "kiro-cli",
  "mastracode",
  "muse",
  "mcporter",
  "opencode",
  "pi",
  "vscode",
  "windsurf",
  "zed",
  "amp",
];

it(
  "resolves selected-environment paths and scopes without external catalog readers",
  { tags: ["long-running"] },
  async () => {
    const home = await createTestTempDirectory("rea-registration-catalog-");
    const processes = createTestProcessRegistry();
    try {
      await mkdir(join(home, "config"));
      const child = await processes.run(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", CATALOG_PROGRAM],
        {
          env: registrationChildEnvironment(home),
        },
      );
      expect(child.exitCode, child.stderr).toBe(0);
      const result = catalogObservationsSchema.parse(JSON.parse(child.stdout));
      assertKiloNativeLayers(result, home);
      expect(result.empty.ok).toBe(true);
      if (!result.empty.ok) throw new Error(result.empty.error.message);
      expect(result.empty.value.map((client) => client.id)).toEqual(
        REVIEWED_CLIENT_IDS,
      );
      expect(result.layeredKilo.ok).toBe(true);
      if (!result.layeredKilo.ok)
        throw new Error(result.layeredKilo.error.message);
      const kiloLayers = [
        "config.json",
        "kilo.json",
        "kilo.jsonc",
        "opencode.json",
        "opencode.jsonc",
      ].map((name) => join(home, "layered", "kilo", name));
      expect(result.layeredKilo.value[0]).toMatchObject({
        configPath: kiloLayers.at(-1),
        configPaths: kiloLayers,
      });
      expect(result.layeredOpenCode.ok).toBe(true);
      if (!result.layeredOpenCode.ok)
        throw new Error(result.layeredOpenCode.error.message);
      expect(result.layeredOpenCode.value[0]?.configPaths).toEqual(
        ["config.json", "opencode.json", "opencode.jsonc"].map((name) =>
          join(home, "config", "opencode", name),
        ),
      );
      expect(result.explicit.ok).toBe(true);
      if (!result.explicit.ok) throw new Error(result.explicit.error.message);
      expect(result.explicit.value.map((client) => client.id)).toEqual([
        "codex",
        "amp",
        "gemini-cli",
        "fx",
        "windsurf",
      ]);
      expect(result.explicit.value[0]?.configPath).toBe(
        join(home, "selected-codex", "config.toml"),
      );
      expect(
        result.explicit.value.find((client) => client.id === "fx"),
      ).toMatchObject({ format: "fx", privateProfile: { home } });
      expect(
        result.explicit.value.find((client) => client.id === "windsurf"),
      ).toMatchObject({
        configPath: join(
          home,
          process.platform === "win32" ? "appdata" : "config",
          "devin",
          "mcp_config.json",
        ),
      });
      expect(result.detected.ok).toBe(true);
      if (!result.detected.ok) throw new Error(result.detected.error.message);
      expect(result.detected.value.map((client) => client.id)).toEqual([
        "claude-code",
        "cursor",
        "amp",
      ]);
      expect(result.project.ok, JSON.stringify(result.project)).toBe(true);
      if (!result.project.ok) throw new Error(result.project.error.message);
      expect(result.project.value[0]?.format).toBe("copilot_cli_project");
      expect(
        result.project.value.map(({ configPath, scope }) => ({
          configPath,
          scope,
        })),
      ).toEqual([
        {
          configPath: join(home, "project", ".github", "mcp.json"),
          scope: "project",
        },
        ...(process.platform === "win32"
          ? []
          : [
              {
                configPath: join(home, "project", ".kilocode", "kilo.jsonc"),
                scope: "project",
              },
            ]),
        {
          configPath: join(home, "project", "opencode.jsonc"),
          scope: "project",
        },
      ]);
      for (const refused of [
        result.onlyGlobal,
        result.defaultProject,
        result.projectAmp,
        result.unknown,
        ...(result.blockedCandidate === null ? [] : [result.blockedCandidate]),
        result.unknownDetection,
      ]) {
        expect(refused.ok).toBe(false);
        if (refused.ok) throw new Error("Expected preflight refusal.");
        expect(refused.error.tag).toBe("ConfigurationError");
      }
      expect(result.cancelled).toMatchObject({
        ok: false,
        error: { tag: "AnalysisCancelledError" },
      });
    } finally {
      await processes.shutdown();
      await rm(home, { recursive: true, force: true });
    }
  },
);

const assertKiloNativeLayers = (
  result: z.infer<typeof catalogObservationsSchema>,
  home: string,
): void => {
  if (process.platform === "win32") {
    for (const name of [
      "ancestorLayers",
      "projectReadonly",
      "noRepository",
      "disabled",
      "invalidGit",
      "unterminatedGit",
      "linkedWorktree",
      "missingTarget",
      "cancelledGit",
      "whitespaceWorktree",
      "blockedCandidate",
    ] as const)
      expect(result[name]).toBeNull();
    return;
  }
  const client = (
    name:
      | "ancestorLayers"
      | "selectedLayers"
      | "projectReadonly"
      | "linkedWorktree"
      | "bareWorktree",
  ) => {
    const value = result[name];
    if (value === null) throw Error(`Missing POSIX ${name} observation`);
    if (!value.ok) throw Error(value.error.message);
    const entry = value.value[0];
    if (!entry) throw Error(`No ${name} client`);
    return entry;
  };
  const project = join(home, "project");
  const native = [
    join(project, "kilo.json"),
    join(project, "nested", "kilo.jsonc"),
    join(project, "opencode.json"),
    join(project, "nested", "opencode.jsonc"),
    join(project, "nested", ".kilocode", "kilo.jsonc"),
    join(project, ".kilocode", "kilo.jsonc"),
  ];
  expect(client("ancestorLayers")).toMatchObject({
    configPath: native.at(-1),
    configPaths: native,
  });
  expect(client("selectedLayers")).toMatchObject({
    configPath: join(home, "override-dir", "opencode.json"),
    configPaths: [
      join(home, "override.json"),
      join(home, "override-dir", "kilo.jsonc"),
      join(home, "override-dir", "opencode.json"),
    ],
    inlineConfiguration: { origin: "KILO_CONFIG_CONTENT" },
  });
  expect(client("projectReadonly")).toMatchObject({
    configPath: native.at(-1),
    configPaths: [
      join(home, "override.json"),
      ...native,
      join(home, "override-dir", "kilo.jsonc"),
      join(home, "override-dir", "opencode.json"),
    ],
  });
  expect(client("linkedWorktree")).toMatchObject({
    configPath: native.at(-1),
    configPaths: [
      ...native.slice(0, 4),
      join(home, "primary", "nested", ".kilo", "opencode.json"),
      ...native.slice(4),
    ],
  });
  expect(client("bareWorktree")).toMatchObject({
    configPath: native.at(-1),
    configPaths: native,
  });
  if (result.missingTarget === null)
    throw Error("Missing POSIX planned target observation");
  expect(result.missingTarget.ok).toBe(true);
  if (!result.missingTarget.ok) throw Error(result.missingTarget.error.message);
  const planned = join(home, "empty-worktree", ".kilo", "kilo.jsonc");
  expect(result.missingTarget.value[0]).toMatchObject({
    configPath: planned,
    configPaths: [
      planned,
      join(home, "override-dir", "kilo.jsonc"),
      join(home, "override-dir", "opencode.json"),
    ],
  });
  expect(result.cancelledGit).toMatchObject({
    ok: false,
    error: { tag: "AnalysisCancelledError" },
  });
  for (const name of [
    "repeatedFile",
    "repeatedDirectory",
    "whitespaceWorktree",
  ] as const) {
    const entry = result[name];
    if (entry === null) throw Error(`Missing POSIX ${name} observation`);
    if (!entry.ok) throw Error(entry.error.message);
  }
  if (result.repeatedFile.ok)
    expect(result.repeatedFile.value[0]).toMatchObject({
      configPath: join(home, "layered", "kilo", "kilo.json"),
      configPaths: [
        ...[
          "config.json",
          "kilo.json",
          "kilo.jsonc",
          "opencode.json",
          "opencode.jsonc",
        ].map((name) => join(home, "layered", "kilo", name)),
        join(home, "layered", "kilo", "kilo.json"),
      ],
    });
  if (result.repeatedDirectory.ok)
    expect(result.repeatedDirectory.value[0]).toMatchObject({
      configPath: join(home, ".kilocode", "kilo.json"),
      configPaths: [
        join(home, ".kilocode", "kilo.json"),
        join(home, ".kilo", "opencode.json"),
      ],
    });
  if (result.whitespaceWorktree?.ok)
    expect(result.whitespaceWorktree.value[0]?.configPath).toBe(
      join(home, " worktree\nwith-space ", ".kilo", "kilo.jsonc"),
    );
  for (const name of [
    "noRepository",
    "disabled",
    "invalidInline",
    "invalidGit",
    "unterminatedGit",
    "incompleteBareWorktree",
  ] as const)
    expect(result[name]).toMatchObject({
      ok: false,
      error: { tag: "ConfigurationError" },
    });
};

const resolveWith = async (
  agent: string,
  environment: NodeJS.ProcessEnv,
  prepare: (home: string) => Promise<void> = async () => {},
) => {
  const home = await createTestTempDirectory("rea-mcp-override-");
  await prepare(home);
  const resources = new ArtifactResourceScope();
  try {
    const result = await resolveMcpRegistrationClients(
      {
        agents: agent === "" ? [] : [agent],
        global: true,
        cwd: home,
        home,
        // Real temporary paths need the host's path rules.
        platform: process.platform,
        environment: Object.fromEntries(
          Object.entries(environment).map(([key, value]) => [
            key,
            value?.replace("<home>", home),
          ]),
        ),
      },
      resources,
    );
    return { home, result };
  } finally {
    await resources.close();
  }
};

it.each([
  { name: "default", env: {}, path: ".fx/mcp.json" },
  {
    name: "FX_HOME",
    env: { FX_HOME: "<home>/profile/" },
    path: "profile/mcp.json",
  },
])(
  "registers fx in the profile folder fx reads ($name)",
  async ({ env, path }) => {
    const { home, result } = await resolveWith("fx", env);
    if (!result.ok) throw result.error;
    expect(result.value[0]?.configPath).toBe(join(home, path));
  },
);

it.each([
  "relative/fx",
  "/",
  "<home>",
  "<home>/",
  // Aliases of the home folder would give it the profile's private mode.
  "<home>/.",
  "<home>/profile/..",
])("refuses an FX_HOME of %s that fx itself refuses", async (value) => {
  const { result } = await resolveWith("fx", { FX_HOME: value });
  expect(result).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("FX_HOME") },
  });
});

it.each([
  {
    name: "default",
    env: {},
    configPath: "C:\\Users\\alice\\.fx\\mcp.json",
    markerPath: "C:\\Users\\alice\\.fx",
  },
  {
    name: "trailing backslash",
    env: { FX_HOME: "C:\\Users\\alice\\profile\\" },
    configPath: "C:\\Users\\alice\\profile\\mcp.json",
    markerPath: "C:\\Users\\alice\\profile",
  },
  {
    name: "trailing forward slash",
    env: { FX_HOME: "C:/Users/alice/profile/" },
    configPath: "C:\\Users\\alice\\profile\\mcp.json",
    markerPath: "C:\\Users\\alice\\profile",
  },
])(
  "resolves Windows fx profile paths cleanly ($name)",
  ({ env, configPath, markerPath }) => {
    const [client] = supportedClients(
      "C:\\Users\\alice",
      "win32",
      env,
      {},
      "fx",
    );
    expect(client).toMatchObject({
      name: "fx",
      configPath,
      markerPath,
    });
    expect(client?.configPathError).toBeUndefined();
  },
);

it.each([
  "C:\\Users\\alice\\",
  "C:/Users/alice/",
  "C:\\Users\\\\alice\\",
  "C:\\",
  "D:\\\\",
  "\\\\server\\share\\",
  "C:\\Users\\alice\\.",
])("refuses Windows FX_HOME %s for root and home aliases", (value) => {
  const [client] = supportedClients(
    "C:\\Users\\alice",
    "win32",
    { FX_HOME: value },
    {},
    "fx",
  );
  expect(client?.configPathError).toContain("FX_HOME");
});

it.each([
  {
    name: "unset",
    env: {},
    configPath: "/home/alice/.kiro/settings/mcp.json",
    markerPath: "/home/alice/.kiro",
  },
  {
    name: "absolute KIRO_HOME",
    env: { KIRO_HOME: "/work/kiro-profile" },
    configPath: "/work/kiro-profile/settings/mcp.json",
    markerPath: "/work/kiro-profile",
  },
  {
    name: "trailing slash",
    env: { KIRO_HOME: "/work/kiro-profile/" },
    configPath: "/work/kiro-profile/settings/mcp.json",
    markerPath: "/work/kiro-profile",
  },
  {
    name: "folder inside home",
    env: { KIRO_HOME: "/home/alice/profile" },
    configPath: "/home/alice/profile/settings/mcp.json",
    markerPath: "/home/alice/profile",
  },
  {
    name: "sibling sharing a name prefix",
    env: { KIRO_HOME: "/home/al" },
    configPath: "/home/al/settings/mcp.json",
    markerPath: "/home/al",
  },
  {
    name: "empty",
    env: { KIRO_HOME: "" },
    configPath: "/home/alice/.kiro/settings/mcp.json",
    markerPath: "/home/alice/.kiro",
  },
  {
    name: "relative",
    env: { KIRO_HOME: "relative/kiro" },
    configPath: "/home/alice/.kiro/settings/mcp.json",
    markerPath: "/home/alice/.kiro",
  },
  {
    name: "filesystem root",
    env: { KIRO_HOME: "/" },
    configPath: "/home/alice/.kiro/settings/mcp.json",
    markerPath: "/home/alice/.kiro",
  },
  {
    name: "home folder",
    env: { KIRO_HOME: "/home/alice" },
    configPath: "/home/alice/.kiro/settings/mcp.json",
    markerPath: "/home/alice/.kiro",
  },
  {
    name: "ancestor of home",
    env: { KIRO_HOME: "/home" },
    configPath: "/home/alice/.kiro/settings/mcp.json",
    markerPath: "/home/alice/.kiro",
  },
])(
  "resolves the Kiro root Kiro reads ($name)",
  ({ env, configPath, markerPath }) => {
    const [client] = supportedClients("/home/alice", "linux", env, {}, "kiro");
    expect(client).toMatchObject({ name: "kiro", configPath, markerPath });
    expect(client?.configPathError).toBeUndefined();
  },
);

it.each([
  {
    name: "absolute KIRO_HOME",
    env: { KIRO_HOME: "C:\\work\\kiro" },
    configPath: "C:\\work\\kiro\\settings\\mcp.json",
    markerPath: "C:\\work\\kiro",
  },
  {
    name: "forward slashes",
    env: { KIRO_HOME: "C:/work/kiro/" },
    configPath: "C:\\work\\kiro\\settings\\mcp.json",
    markerPath: "C:\\work\\kiro",
  },
  {
    name: "another drive",
    env: { KIRO_HOME: "D:\\kiro" },
    configPath: "D:\\kiro\\settings\\mcp.json",
    markerPath: "D:\\kiro",
  },
  {
    name: "drive root",
    env: { KIRO_HOME: "C:\\" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "root of another drive",
    env: { KIRO_HOME: "D:\\" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "UNC share root",
    env: { KIRO_HOME: "\\\\server\\share\\" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "folder under a UNC share",
    env: { KIRO_HOME: "\\\\server\\share\\kiro" },
    configPath: "\\\\server\\share\\kiro\\settings\\mcp.json",
    markerPath: "\\\\server\\share\\kiro",
  },
  {
    name: "verbatim UNC share root",
    env: { KIRO_HOME: "\\\\?\\UNC\\server\\share\\" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "verbatim UNC share root without a trailing separator",
    env: { KIRO_HOME: "\\\\?\\unc\\server\\share" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "folder under a verbatim UNC share",
    env: { KIRO_HOME: "\\\\?\\UNC\\server\\share\\kiro" },
    configPath: "\\\\?\\UNC\\server\\share\\kiro\\settings\\mcp.json",
    markerPath: "\\\\?\\UNC\\server\\share\\kiro",
  },
  {
    name: "home folder in another case",
    env: { KIRO_HOME: "c:\\users\\ALICE" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "ancestor of home",
    env: { KIRO_HOME: "C:\\Users" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "drive-less rooted path",
    env: { KIRO_HOME: "\\kiro" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
  {
    name: "drive-relative path",
    env: { KIRO_HOME: "C:kiro" },
    configPath: "C:\\Users\\alice\\.kiro\\settings\\mcp.json",
    markerPath: "C:\\Users\\alice\\.kiro",
  },
])(
  "resolves the Windows Kiro root Kiro reads ($name)",
  ({ env, configPath, markerPath }) => {
    const [client] = supportedClients(
      "C:\\Users\\alice",
      "win32",
      env,
      {},
      "kiro",
    );
    expect(client).toMatchObject({ name: "kiro", configPath, markerPath });
    expect(client?.configPathError).toBeUndefined();
  },
);

it.each([
  {
    name: "legacy default",
    env: {},
    existing: [],
    path: ".mcporter/mcporter.json",
  },
  {
    name: "absolute XDG default",
    env: { XDG_CONFIG_HOME: "<home>/xdg" },
    existing: [],
    path: "xdg/mcporter/mcporter.json",
  },
  {
    name: "existing legacy file under XDG",
    env: { XDG_CONFIG_HOME: "<home>/xdg" },
    existing: [".mcporter/mcporter.jsonc"],
    path: ".mcporter/mcporter.jsonc",
  },
  {
    name: "XDG file before legacy file",
    env: { XDG_CONFIG_HOME: "<home>/xdg" },
    existing: [".mcporter/mcporter.json", "xdg/mcporter/mcporter.jsonc"],
    path: "xdg/mcporter/mcporter.jsonc",
  },
  {
    name: "relative XDG ignored",
    env: { XDG_CONFIG_HOME: "xdg" },
    existing: [],
    path: ".mcporter/mcporter.json",
  },
  {
    name: "MCPORTER_CONFIG exclusive",
    env: { MCPORTER_CONFIG: " ~/selected.json " },
    existing: [".mcporter/mcporter.json"],
    path: "selected.json",
  },
  {
    name: "MCPORTER_CONFIG resolved lexically like path.resolve",
    env: { MCPORTER_CONFIG: "<home>/missing/../selected.json" },
    existing: [],
    path: "selected.json",
  },
])(
  "registers MCPorter in the home file it loads ($name)",
  async ({ env, existing, path }) => {
    const { home, result } = await resolveWith(
      "mcporter",
      env,
      async (root) => {
        for (const file of existing) {
          await mkdir(join(root, file, ".."), { recursive: true });
          await writeFile(join(root, file), "{}\n");
        }
      },
    );
    if (!result.ok) throw result.error;
    expect(result.value[0]?.configPath).toBe(join(home, path));
  },
);

it("detects MCPorter from the file MCPORTER_CONFIG selects in default registration", async () => {
  const { home, result } = await resolveWith(
    "",
    { MCPORTER_CONFIG: "<home>/elsewhere/mcporter.json" },
    async (root) => {
      await mkdir(join(root, ".cursor"), { recursive: true });
      await mkdir(join(root, "elsewhere"), { recursive: true });
      await writeFile(join(root, "elsewhere", "mcporter.json"), "{}\n");
    },
  );
  if (!result.ok) throw result.error;
  expect(
    result.value.find((client) => client.id === "mcporter")?.configPath,
  ).toBe(join(home, "elsewhere", "mcporter.json"));
});

it("detects MCPorter from an existing legacy file when XDG_CONFIG_HOME is absolute", async () => {
  const { home, result } = await resolveWith(
    "",
    { XDG_CONFIG_HOME: "<home>/xdg" },
    async (root) => {
      await mkdir(join(root, ".cursor"), { recursive: true });
      await mkdir(join(root, ".mcporter"), { recursive: true });
      await writeFile(join(root, ".mcporter", "mcporter.json"), "{}\n");
    },
  );
  if (!result.ok) throw result.error;
  expect(
    result.value.find((client) => client.id === "mcporter")?.configPath,
  ).toBe(join(home, ".mcporter", "mcporter.json"));
});

it("refuses a relative MCPORTER_CONFIG whose file depends on each command's directory", async () => {
  const { result } = await resolveWith("mcporter", {
    MCPORTER_CONFIG: "config/selected.json",
  });
  expect(result).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("MCPORTER_CONFIG is relative") },
  });
});

it("selects the default Kiro configuration through aliases of home and its ancestor", async () => {
  const root = await createTestTempDirectory("rea-kiro-home-identity-");
  const home = join(root, "home");
  const homeAlias = join(root, "home-alias");
  const ancestorAlias = join(root, "ancestor-alias");
  const alternative = join(root, "alternative");
  await mkdir(home);
  await mkdir(alternative);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(home, homeAlias, linkType);
  await symlink(root, ancestorAlias, linkType);
  for (const selected of [homeAlias, ancestorAlias, alternative]) {
    const [client] = supportedClients(
      home,
      process.platform,
      { KIRO_HOME: selected },
      {},
      "kiro",
    );
    expect(client?.configPath).toBe(
      join(
        selected === alternative ? alternative : join(home, ".kiro"),
        "settings",
        "mcp.json",
      ),
    );
  }
});

it.skipIf(process.platform === "win32")(
  "selects the default Kiro configuration when parent traversal leads to home",
  async () => {
    const root = await createTestTempDirectory("rea-kiro-parent-home-");
    const home = join(root, "home");
    const child = join(home, "child");
    const profiles = join(home, "profiles");
    await mkdir(child, { recursive: true });
    await mkdir(profiles);
    const link = join(profiles, "current");
    await symlink(child, link);

    for (const selected of [`${child}/..`, `${link}/..`]) {
      const [client] = supportedClients(
        home,
        process.platform,
        { KIRO_HOME: selected },
        {},
        "kiro",
      );
      expect(client).toMatchObject({
        configPath: join(home, ".kiro", "settings", "mcp.json"),
        markerPath: join(home, ".kiro"),
      });
      expect(client?.configPathError).toBeUndefined();
    }
  },
);
