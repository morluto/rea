import { describe, expect, it } from "vitest";

import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import {
  correlateVsixRegistrations,
  vsixRegistrationCorrelationSchema,
} from "./vsixRegistrationCorrelation.js";

type ContributionKind =
  | "chat_participant"
  | "language_model_tool"
  | "mcp_server_provider"
  | "view"
  | "custom_editor";

const contributes = (
  commands: readonly string[],
  extra: {
    menus?: { menu: string; commands: (string | null)[] }[] | null;
    keybindings?:
      | {
          command: string | null;
          key: string | null;
          mac?: string;
          linux?: string;
        }[]
      | null;
    declarations?:
      | { kind: ContributionKind; id: string | null; label: string | null }[]
      | null;
  } = {},
) => ({
  commands: commands.map(
    (command): { command: string | null; title: string | null } => ({
      command,
      title: null,
    }),
  ),
  commands_omitted: 0,
  menus: [],
  keybindings: [],
  declarations: [],
  ...extra,
});

const correlate = (
  source: string,
  declared: ReturnType<typeof contributes>,
  entryPoints: readonly string[] = ["app.js"],
) =>
  correlateVsixRegistrations({
    contributes: declared,
    entryPoints,
    manifestRead: true,
    semanticGraph: graphForJavaScript(source),
  });

const VSCODE = 'const vscode = require("vscode");\n';

describe("VS Code command correlation", () => {
  it("separates registered, missing and undeclared commands", () => {
    const result = correlate(
      `${VSCODE}vscode.commands.registerCommand("demo.a", f);
       vscode.commands.registerTextEditorCommand("demo.hidden", f);`,
      contributes(["demo.a", "demo.missing"]),
    );
    expect(
      result.commands.map(({ command, status }) => [command, status]),
    ).toEqual([
      ["demo.a", "registered"],
      ["demo.hidden", "registered_undeclared"],
      ["demo.missing", "not_found"],
    ]);
    expect(result.commands[0]?.registrations).toEqual([
      expect.objectContaining({
        function: "registerCommand",
        module_path: "app.js",
        line: 2,
        loader_authority: "candidate",
      }),
    ]);
    expect(result.summary).toEqual({
      declared: 2,
      registered: 1,
      not_found: 1,
      registered_undeclared: 1,
      undetermined: 0,
      unresolved_registrations: 0,
    });
  });

  it("leaves a possibly replaced registration undetermined", () => {
    const result = correlate(
      `${VSCODE}vscode.commands.registerCommand = noop;
       vscode.commands.registerCommand("demo.a", f);
       vscode.commands.registerCommand("demo.hidden", f);`,
      contributes(["demo.a"]),
    );
    expect(
      result.commands.map(({ command, status }) => [command, status]),
    ).toEqual([
      ["demo.a", "undetermined"],
      ["demo.hidden", "undetermined"],
    ]);
    expect(result.commands[0]?.registrations).toEqual([
      expect.objectContaining({ replacement: "possible" }),
    ]);
  });

  it("leaves a call on a possible vscode binding undetermined", () => {
    const result = correlate(
      `const api = flag ? require("vscode") : fake;
       api.commands.registerCommand("demo.a", f);`,
      contributes(["demo.a"]),
    );
    expect(result.commands[0]).toMatchObject({
      status: "undetermined",
      registrations: [expect.objectContaining({ identity: "possible" })],
    });
  });

  it.each([
    ['vscode.commands[name]("demo.a", f);', "undetermined"],
    ['vscode[group].registerCommand("demo.a", f);', "undetermined"],
    ['vscode.window[name]("demo.a", f);', "not_found"],
    ["vscode.commands[name].call(f);", "undetermined"],
    ["vscode.window[name].call(f);", "not_found"],
  ])("judges the computed call %s", (call, status) => {
    const result = correlate(`${VSCODE}${call}`, contributes(["demo.a"]));
    expect(result.commands[0]?.status).toBe(status);
  });

  it.each([
    "vscode.commands.registerCommand : vscode.authentication.getSession",
    "vscode.authentication.getSession : vscode.commands.registerCommand",
  ])("leaves a choice of members undetermined: %s", (choice) => {
    const result = correlate(
      `${VSCODE}const register = flag ? ${choice};
       register("demo.a", f);`,
      contributes(["demo.a"]),
    );
    expect(result.commands[0]?.status).toBe("undetermined");
  });

  it.each([
    'let v = require("vscode"); if (flag) v = fake; v.commands.registerCommand("demo.a", f);',
    'const api = wrap(require("vscode")).api; api.commands.registerTextEditorCommand("demo.a", f);',
    'function activate(api) { api.commands.registerCommand("demo.a", f); }',
    'getApi().commands.registerCommand("demo.a", f);',
    '(flag ? require("vscode") : fake).commands.registerCommand("demo.a", f);',
    'class A { go() { this.commands.registerCommand("demo.a", f); } }',
    'vscode.commands.registerCommand("demo.a", f);',
  ])("cannot rule out a registration of unknown origin: %s", (source) => {
    const result = correlate(source, contributes(["demo.a"]));
    expect(result.commands[0]).toMatchObject({
      status: "undetermined",
      registrations: [],
    });
  });

  it.each([
    'vscode.commands.registerCommand.call(vscode.commands, "demo.a", f);',
    'vscode.commands.registerCommand.apply(vscode.commands, ["demo.a", f]);',
    'const register = vscode.commands.registerCommand.bind(vscode.commands); register("demo.a", f);',
    'getApi().commands.registerCommand.call(api, "demo.a", f);',
  ])("leaves an indirect registration undetermined: %s", (call) => {
    const result = correlate(`${VSCODE}${call}`, contributes(["demo.a"]));
    expect(result.commands[0]?.status).toBe("undetermined");
  });

  it("does not count a constructor expression as a registration", () => {
    const result = correlate(
      `${VSCODE}new vscode.commands.registerCommand("demo.a", f);`,
      contributes(["demo.a"]),
    );
    expect(result.commands[0]).toMatchObject({
      status: "not_found",
      registrations: [],
    });
  });

  it("reads a saved result recorded without contributions", () => {
    const { contributions: _, ...saved } = correlate(
      VSCODE,
      contributes(["demo.a"]),
    );
    const read = vsixRegistrationCorrelationSchema.parse({
      ...saved,
      source_evidence: {
        vsix_package_evidence_id: "package",
        javascript_application_evidence_id: "application",
      },
      limitations: [],
    });
    expect(read).not.toHaveProperty("contributions");
  });

  it.each([
    'vscode[group].registerTool("demo_tool", t);',
    'vscode[group].createChatParticipant("demo.chat", f);',
  ])("keeps command absence beside another kind's call: %s", (call) => {
    const result = correlate(`${VSCODE}${call}`, contributes(["demo.a"]));
    expect(result.commands[0]?.status).toBe("not_found");
  });

  it("keeps a built-at-run-time identifier unresolved", () => {
    const result = correlate(
      `${VSCODE}vscode.commands.registerCommand(prefix + ".a", f);`,
      contributes(["demo.a"]),
    );
    expect(result.commands[0]?.status).toBe("undetermined");
    expect(result.unresolved_registrations).toHaveLength(1);
  });

  it("ignores same-named functions that are not from vscode", () => {
    const result = correlate(
      'const bus = require("bus"); bus.commands.registerCommand("demo.a", f);',
      contributes(["demo.a"]),
    );
    expect(result.commands[0]?.status).toBe("not_found");
    expect(result.unresolved_registrations).toEqual([]);
  });

  it("links menus and keybindings by command identifier", () => {
    const result = correlate(
      VSCODE,
      contributes(["demo.a"], {
        menus: [{ menu: "editor/context", commands: ["demo.a", null, "x"] }],
        keybindings: [
          { command: "demo.a", key: "ctrl+h", mac: "cmd+h" },
          { command: "demo.a", key: null, linux: "alt+h" },
        ],
      }),
    );
    expect(result.menus).toEqual([
      { menu: "editor/context", commands: ["demo.a"] },
    ]);
    expect(result.commands[0]?.keybindings).toEqual([
      { key: "ctrl+h", mac: "cmd+h" },
      { key: null, linux: "alt+h" },
    ]);
  });

  it("reports unread menus and keybindings as unknown", () => {
    const result = correlate(
      VSCODE,
      contributes(["demo.a"], { menus: null, keybindings: null }),
    );
    expect(result.menus).toBeNull();
    expect(result.commands[0]).toMatchObject({ keybindings: null });
  });

  it.each([
    ["extension/app.js", true],
    ["extension/other.js", false],
  ])("says whether the entry point %s was analyzed", (entry, analyzed) => {
    const result = correlate(VSCODE + "vscode.f();", contributes([]), [entry]);
    expect(result.entry_points).toEqual([{ path: entry, analyzed }]);
  });

  it("does not call a command missing when no entry point was analyzed", () => {
    const result = correlate(VSCODE, contributes(["demo.a"]), ["other.js"]);
    expect(result.commands[0]?.status).toBe("undetermined");
  });

  it("treats a file with omitted call analysis as not analyzed", () => {
    const graph = graphForJavaScript(VSCODE + "vscode.f();");
    const omitted = {
      ...graph,
      coverage: { ...graph.coverage, truncated: true },
      unknowns: [
        {
          family: "call-flow",
          reason: "resource-limit",
          evidence: {
            location: {
              available: true,
              value: { kind: "artifact-path", path: "app.js" },
            },
          },
        },
      ],
    } as unknown as typeof graph;
    const result = correlateVsixRegistrations({
      contributes: contributes(["demo.a"]),
      entryPoints: ["app.js"],
      manifestRead: true,
      semanticGraph: omitted,
    });
    expect(result.entry_points).toEqual([{ path: "app.js", analyzed: false }]);
    expect(result.commands[0]?.status).toBe("undetermined");
    expect(result.summary).toMatchObject({ not_found: 0, undetermined: 1 });
  });

  it("correlates chat participants, tools and MCP providers", () => {
    const result = correlate(
      `${VSCODE}vscode.chat.createChatParticipant("demo.chat", f);
       vscode.lm.registerTool("demo_hidden", t);
       vscode.lm.registerMcpServerDefinitionProvider(id, p);`,
      contributes([], {
        declarations: [
          { kind: "chat_participant", id: "demo.chat", label: "demo" },
          { kind: "language_model_tool", id: "demo_tool", label: null },
        ],
      }),
    );
    expect(
      result.contributions.map(({ kind, id, status }) => [kind, id, status]),
    ).toEqual([
      ["chat_participant", "demo.chat", "registered"],
      ["language_model_tool", "demo_hidden", "registered_undeclared"],
      ["language_model_tool", "demo_tool", "not_found"],
    ]);
    expect(result.unresolved_registrations).toEqual([
      expect.objectContaining({
        function: "registerMcpServerDefinitionProvider",
      }),
    ]);
    expect(result.commands).toEqual([]);
  });

  it("does not call a registration undeclared when declarations are unread", () => {
    const result = correlate(
      `${VSCODE}vscode.lm.registerTool("demo_tool", t);`,
      contributes([], { declarations: null }),
    );
    expect(result.contributions[0]?.status).toBe("undetermined");
  });

  it("correlates views and custom editors with their providers", () => {
    const result = correlate(
      `${VSCODE}vscode.window.registerTreeDataProvider("demo.tree", p);
       vscode.window.createTreeView("demo.tree", o);
       vscode.window.registerWebviewViewProvider("demo.web", p);
       vscode.window.registerCustomEditorProvider("demo.editor", p);`,
      contributes([], {
        declarations: [
          { kind: "view", id: "demo.tree", label: "Tree" },
          { kind: "view", id: "demo.web", label: null },
          { kind: "custom_editor", id: "demo.other", label: null },
        ],
      }),
    );
    expect(
      result.contributions.map(({ id, status, registrations }) => [
        id,
        status,
        registrations.length,
      ]),
    ).toEqual([
      ["demo.tree", "registered", 2],
      ["demo.web", "registered", 1],
      ["demo.editor", "registered_undeclared", 1],
      ["demo.other", "not_found", 0],
    ]);
  });

  it.each([
    ["a run-time tool name", "vscode.lm.registerTool(name, t);"],
    [
      "a possibly replaced function",
      'vscode.lm.registerTool = noop; vscode.lm.registerTool("demo_tool", t);',
    ],
  ])("leaves a declared tool undetermined after %s", (_, source) => {
    const result = correlate(
      `${VSCODE}${source}`,
      contributes([], {
        declarations: [
          { kind: "language_model_tool", id: "demo_tool", label: null },
          { kind: "chat_participant", id: "demo.chat", label: null },
        ],
      }),
    );
    expect(result.contributions.map(({ id, status }) => [id, status])).toEqual([
      ["demo.chat", "not_found"],
      ["demo_tool", "undetermined"],
    ]);
  });

  it("limits unread declarations to their own kind", () => {
    const result = correlate(
      `${VSCODE}vscode.lm.registerTool("demo_tool", t);
       vscode.chat.createChatParticipant("demo.chat", f);`,
      contributes([], {
        declarations: [{ kind: "language_model_tool", id: null, label: null }],
      }),
    );
    expect(result.contributions.map(({ id, status }) => [id, status])).toEqual([
      ["demo.chat", "registered_undeclared"],
      ["demo_tool", "undetermined"],
    ]);
  });

  const withGraph = (
    change: (graph: ReturnType<typeof graphForJavaScript>) => unknown,
  ) =>
    correlateVsixRegistrations({
      contributes: contributes(["demo.a"]),
      entryPoints: ["app.js"],
      manifestRead: true,
      semanticGraph: change(
        graphForJavaScript(VSCODE + "vscode.f();"),
      ) as ReturnType<typeof graphForJavaScript>,
    });

  it("makes no absence claim from a graph without callee facts", () => {
    const result = withGraph(({ callee_fact_modules: _, ...graph }) => graph);
    expect(result.commands[0]?.status).toBe("undetermined");
  });

  it("treats a skipped file as not analyzed", () => {
    const result = withGraph((graph) => ({
      ...graph,
      unknowns: [
        {
          family: "call-flow",
          reason: "incomplete-module",
          evidence: {
            location: {
              available: true,
              value: { kind: "artifact-path", path: "app.js" },
            },
          },
        },
      ],
    }));
    expect(result.entry_points).toEqual([{ path: "app.js", analyzed: false }]);
    expect(result.commands[0]?.status).toBe("undetermined");
  });

  it.each([
    ["omitted commands", { commands_omitted: 3 }, true],
    ["an unread manifest", {}, false],
  ])("does not call a command undeclared with %s", (_, extra, manifestRead) => {
    const result = correlateVsixRegistrations({
      contributes: { ...contributes([]), ...extra },
      entryPoints: ["app.js"],
      manifestRead,
      semanticGraph: graphForJavaScript(
        `${VSCODE}vscode.commands.registerCommand("demo.a", f);`,
      ),
    });
    expect(result.commands[0]?.status).toBe("undetermined");
  });
});

it("is undetermined when a call's literal identifier exceeded a limit", () => {
  const result = correlate(
    `${VSCODE}vscode.commands.registerCommand("${"x".repeat(2_000_000)}", f);`,
    contributes(["demo.a"]),
  );
  expect(result.commands.map(({ status }) => status)).toEqual(["undetermined"]);
});

it("does not call a command undeclared when a declaration has no readable ID", () => {
  const declared = contributes([]);
  const result = correlate(
    `${VSCODE}vscode.commands.registerCommand("demo.a", f);`,
    { ...declared, commands: [{ command: null, title: null }] },
  );
  expect(result.commands.map(({ status }) => status)).toEqual(["undetermined"]);
});
