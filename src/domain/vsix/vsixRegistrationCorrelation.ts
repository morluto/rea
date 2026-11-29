import { z } from "zod";

import { evidenceInputSchema } from "../evidenceReference.js";
import type { JavaScriptSemanticGraph } from "../javascript/javascriptSemanticGraph.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { vsixKeybindingSchema, type VsixPackage } from "./vsixPackage.js";

/** Inline or exact retained Evidence for both sides of the correlation. */
export const correlateVsixRegistrationsInputSchema = z.strictObject({
  vsix_package: evidenceInputSchema.describe(
    "Complete inspect_vsix_package Evidence",
  ),
  javascript_application: evidenceInputSchema.describe(
    "Complete analyze_javascript_application Evidence for the same extension's extracted files",
  ),
});

const REGISTRATIONS = ["registerCommand", "registerTextEditorCommand"] as const;

const registrationSchema = z.strictObject({
  function: z.enum(REGISTRATIONS),
  module_path: z.string(),
  line: z.int().positive().nullable(),
  column: z.int().nonnegative().nullable(),
  loader_authority: z.literal("candidate").nullable(),
  wrapper: z.literal("unverified").nullable(),
  replacement: z.literal("possible").nullable(),
  identity: z.literal("possible").nullable(),
});
type Registration = z.output<typeof registrationSchema>;

const shortcutSchema = vsixKeybindingSchema.omit({ command: true });

const commandSchema = z.strictObject({
  command: z.string(),
  status: z.enum([
    "registered",
    "not_found",
    "undetermined",
    "registered_undeclared",
  ]),
  title: z.string().nullable(),
  registrations: z.array(registrationSchema),
  keybindings: z.array(shortcutSchema).nullable(),
});

const count = z.int().nonnegative();
const correlationShape = {
  commands: z.array(commandSchema),
  menus: z
    .array(z.strictObject({ menu: z.string(), commands: z.array(z.string()) }))
    .nullable(),
  unresolved_registrations: z.array(registrationSchema),
  entry_points: z.array(
    z.strictObject({ path: z.string(), analyzed: z.boolean() }),
  ),
  summary: z.strictObject({
    declared: count,
    registered: count,
    not_found: count,
    registered_undeclared: count,
    undetermined: count,
    unresolved_registrations: count,
  }),
  semantic_graph_truncated: z.boolean(),
};

export const vsixRegistrationCorrelationSchema = z.strictObject({
  ...correlationShape,
  source_evidence: z.strictObject({
    vsix_package_evidence_id: z.string(),
    javascript_application_evidence_id: z.string(),
  }),
  limitations: z.array(z.string()),
});

interface CorrelationInput {
  readonly contributes: Pick<
    VsixPackage["contributes"],
    "commands" | "commands_omitted" | "menus" | "keybindings"
  >;
  /** Entry point member paths declared by the package. */
  readonly entryPoints: readonly string[];
  /** Whether the package manifest declaring contributions was read. */
  readonly manifestRead: boolean;
  readonly semanticGraph: JavaScriptSemanticGraph;
}

const calleeSchema = z.object({
  specifier: z.literal("vscode"),
  path: z.tuple([z.literal("commands"), z.enum(REGISTRATIONS)]),
  loader_authority: z.literal("candidate").optional(),
  wrapper: z.literal("unverified").optional(),
  replacement: z.literal("possible").optional(),
  identity: z.literal("possible").optional(),
});
/** A member path that may name a command registration function. */
const mayRegisterSchema = z.tuple([
  z.literal("commands").nullable(),
  z.enum(REGISTRATIONS).nullable(),
]);
/** `call`, `apply` and `bind` reach the function without calling it by name. */
const withoutInvoker = (path: readonly (string | null)[]) =>
  ["call", "apply", "bind"].includes(path.at(-1) ?? "")
    ? path.slice(0, -1)
    : null;
const mayRegister = (path: readonly (string | null)[] | null): boolean =>
  mayRegisterSchema.safeParse(path).success;
/**
 * A call that may be a registration without establishing which: a computed
 * key, or another member the called binding may hold.
 */
const uncertainCalleeSchema = z
  .object({
    specifier: z.literal("vscode"),
    path: z.array(z.string().nullable()),
    other_paths: z.array(z.array(z.string().nullable())).optional(),
  })
  .refine(
    ({ path, other_paths: others = [] }) =>
      (path.includes(null) && mayRegister(path)) ||
      [path, ...others].some((member) => mayRegister(withoutInvoker(member))) ||
      others.some(mayRegister),
  );
const argumentsSchema = z.array(
  z.object({ index: z.number(), value: z.unknown() }),
);

/** Registration calls by literal identifier; other identifiers stay unresolved. */
const registrationsOf = (graph: JavaScriptSemanticGraph) => {
  const byCommand = new Map<string, Registration[]>();
  const unresolved: Registration[] = [];
  let uncertain = false;
  for (const node of graph.nodes) {
    // `new` constructs a value; it is not a registration call.
    if (node.kind !== "call-site" || node.label === "construct") continue;
    uncertain ||=
      node.properties.unattributed_registration === true ||
      uncertainCalleeSchema.safeParse(node.properties.module_callee).success;
    const callee = calleeSchema.safeParse(node.properties.module_callee);
    if (!callee.success) continue;
    const start = node.identity.source_range?.start;
    const registration: Registration = {
      function: callee.data.path[1],
      module_path: node.identity.module_path,
      line: start?.line ?? null,
      column: start?.column ?? null,
      loader_authority: callee.data.loader_authority ?? null,
      wrapper: callee.data.wrapper ?? null,
      replacement: callee.data.replacement ?? null,
      identity: callee.data.identity ?? null,
    };
    const literals = argumentsSchema.safeParse(node.properties.arguments);
    const id = literals.data?.find(({ index }) => index === 0)?.value;
    if (typeof id !== "string") {
      unresolved.push(registration);
      continue;
    }
    const found = byCommand.get(id);
    if (found === undefined) byCommand.set(id, [registration]);
    else found.push(registration);
  }
  return { byCommand, unresolved, uncertain };
};

const groupBy = <Row extends { readonly command: string | null }, Item>(
  rows: readonly Row[] | null,
  value: (row: Row) => Item | null,
) => {
  if (rows === null) return null;
  const groups = new Map<string, Item[]>();
  for (const row of rows) {
    const item = value(row);
    if (row.command === null || item === null) continue;
    const group = groups.get(row.command);
    if (group === undefined) groups.set(row.command, [item]);
    else group.push(item);
  }
  return groups;
};

/**
 * Files whose calls were not analyzed: skipped or unparsed sources, and call
 * analysis dropped under a resource limit.
 */
const unanalyzedFiles = (graph: JavaScriptSemanticGraph) => {
  const paths = new Set<string>();
  let any = false;
  for (const { family, reason, evidence } of graph.unknowns) {
    const dropped =
      reason === "incomplete-module" ||
      (reason === "resource-limit" && family === "call-flow");
    if (!dropped) continue;
    const { location } = evidence;
    const path = !location.available
      ? undefined
      : location.value.kind === "artifact-path"
        ? location.value.path
        : location.value.kind === "source-range"
          ? location.value.source
          : undefined;
    if (path !== undefined) {
      paths.add(path);
      any = true;
    } else if (reason === "incomplete-module") any = true;
  }
  return { paths, any };
};

/**
 * Which declared entries had their calls analyzed, and whether an absent
 * registration can be claimed at all.
 */
const callCoverage = (
  graph: JavaScriptSemanticGraph,
  entryPoints: readonly string[],
) => {
  // Graphs recorded without callee facts hide every registration.
  const recorded = graph.callee_fact_modules?.includes("vscode") === true;
  const unanalyzed = unanalyzedFiles(graph);
  const modules = new Set(graph.nodes.map((node) => node.identity.module_path));
  const entries = entryPoints.map((path) => ({
    path,
    analyzed:
      recorded &&
      [path, path.replace(/^extension\//u, "")].some(
        (name) => modules.has(name) && !unanalyzed.paths.has(name),
      ),
  }));
  const complete =
    recorded &&
    !graph.coverage.truncated &&
    !unanalyzed.any &&
    entries.length > 0 &&
    entries.every((entry) => entry.analyzed);
  return { entries, complete };
};

/**
 * Join declared command identifiers with literal VS Code registrations. A
 * missing registration is not proof that the command has no handler.
 */
export const correlateVsixRegistrations = ({
  contributes,
  entryPoints,
  manifestRead,
  semanticGraph,
}: CorrelationInput) => {
  const { byCommand, unresolved, uncertain } = registrationsOf(semanticGraph);
  const declared = new Map<string, string | null>();
  for (const { command, title } of contributes.commands)
    if (command !== null && !declared.has(command))
      declared.set(command, title);
  const keys = groupBy(contributes.keybindings, ({ command: _, ...shortcut }) =>
    Object.values(shortcut).every((key) => key === null) ? null : shortcut,
  );
  const { entries, complete } = callCoverage(semanticGraph, entryPoints);
  // An unread manifest or a capped older list cannot show an ID is undeclared.
  const allDeclared =
    manifestRead &&
    contributes.commands_omitted === 0 &&
    contributes.commands.every(({ command }) => command !== null);
  const commands = [...new Set([...declared.keys(), ...byCommand.keys()])]
    .sort(compareUnicodeCodePoints)
    .map((command) => {
      const registrations = byCommand.get(command) ?? [];
      // A call that may not reach the VS Code function proves no registration.
      const firm = registrations.some(
        ({ replacement, identity }) =>
          replacement === null && identity === null,
      );
      const status = !declared.has(command)
        ? allDeclared && firm
          ? ("registered_undeclared" as const)
          : ("undetermined" as const)
        : firm
          ? ("registered" as const)
          : // A run-time identifier or callee could be this command.
            complete &&
              registrations.length === 0 &&
              unresolved.length === 0 &&
              !uncertain
            ? ("not_found" as const)
            : ("undetermined" as const);
      return {
        command,
        status,
        title: declared.get(command) ?? null,
        registrations,
        keybindings: keys === null ? null : (keys.get(command) ?? []),
      };
    });
  const tally = {
    registered: 0,
    not_found: 0,
    undetermined: 0,
    registered_undeclared: 0,
  };
  for (const { status } of commands) tally[status] += 1;
  const known = new Set(commands.map(({ command }) => command));
  // Grouped by menu so a long contributed menu name is retained once.
  const menus =
    contributes.menus?.map(({ menu, commands: ids }) => ({
      menu,
      commands: ids.filter((id): id is string => id !== null && known.has(id)),
    })) ?? null;
  return {
    commands,
    menus,
    unresolved_registrations: unresolved,
    entry_points: entries,
    summary: {
      declared: declared.size,
      registered: tally.registered,
      not_found: tally.not_found,
      registered_undeclared: tally.registered_undeclared,
      undetermined: tally.undetermined,
      unresolved_registrations: unresolved.length,
    },
    semantic_graph_truncated: semanticGraph.coverage.truncated,
  };
};
