import { resolve } from "node:path";

let cliMetadata;
let budgetedOperations;

const loadCliMetadata = async () => {
  if (cliMetadata !== undefined) return cliMetadata;
  const [
    { createCli },
    { cliCommands },
    { parseCliArgv },
    { isJavaScriptApplicationPath },
  ] = await Promise.all([
    import("../../dist/cli.js"),
    import("../../dist/cli/commandRegistry.js"),
    import("../../dist/cli/argvParser.js"),
    import("../../dist/cli/coreBinaryCommands.js"),
  ]);
  const commands = new Map(
    cliCommands(createCli({})).map((entry) => [entry.name, entry]),
  );
  const detailCommands = new Set(
    [...commands.values()]
      .filter((entry) => {
        const detail = entry.definition.options?.shape?.detail;
        return detail !== undefined && detail.safeParse("complete").success;
      })
      .map(({ name }) => name),
  );
  const analyzeEntry = commands.get("analyze");
  const jsOptionKeys = new Set(
    Object.keys(
      commands.get("analyze-javascript-application")?.definition.options
        ?.shape ?? {},
    ),
  );
  cliMetadata = {
    detailCommands,
    analyzeEntry,
    jsOptionKeys,
    parseCliArgv,
    isJavaScriptApplicationPath,
  };
  return cliMetadata;
};

export const completeDetailCommands = async () => [
  ...(await loadCliMetadata()).detailCommands,
];

const selectsAnalyzeJavaScriptRoute = async (metadata, commandArgs, cwd) => {
  if (metadata.analyzeEntry === undefined) return false;
  const parsed = metadata.parseCliArgv(
    commandArgs,
    metadata.analyzeEntry.definition,
  );
  if (!parsed.ok) return false;
  const suppliedOptions = Object.entries(parsed.value.options)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  if (!suppliedOptions.every((key) => metadata.jsOptionKeys.has(key)))
    return false;
  const target = parsed.value.args.path;
  if (typeof target !== "string" || target.length === 0) return false;
  return metadata.isJavaScriptApplicationPath(
    resolve(cwd ?? process.cwd(), target),
  );
};

export const completeEvidenceCliArguments = async (
  arguments_,
  cwd,
  detailCommands,
) => {
  const [command, ...rest] = arguments_;
  if (
    typeof command !== "string" ||
    !rest.every((argument) => typeof argument === "string")
  )
    return arguments_;
  const { parseCliGlobalArguments } =
    await import("../../dist/cliBuiltinArguments.js");
  const global = parseCliGlobalArguments(arguments_);
  if (
    global.flags.has("--help") ||
    global.flags.has("-h") ||
    global.flags.has("--schema")
  )
    return arguments_;
  const selects = (flag) =>
    rest.some(
      (argument) => argument === flag || argument.startsWith(`${flag}=`),
    );
  if (selects("--detail") || selects("--view")) return arguments_;
  const commands = detailCommands ?? (await completeDetailCommands());
  if (!commands.includes(command)) return arguments_;
  if (
    command === "analyze" &&
    !(await selectsAnalyzeJavaScriptRoute(
      await loadCliMetadata(),
      global.command.slice(1),
      cwd,
    ))
  )
    return arguments_;
  return [command, "--detail", "complete", ...rest];
};

export const requireCliEvidence = async (stdout) => {
  const { readEvidence } =
    await import("../../dist/domain/evidenceValidation.js");
  const delivered = readEvidence(JSON.parse(stdout));
  if (!delivered.ok) throw delivered.error;
  return delivered.value;
};

export const completeEvidenceToolArguments = async (name, arguments_) => {
  budgetedOperations ??= new Set(
    (await import("../../dist/domain/analysisView/retainedViewOperations.js"))
      .AGENT_BUDGET_OPERATIONS,
  );
  if (!budgetedOperations.has(name)) return arguments_;
  const selected = arguments_ ?? {};
  return Object.hasOwn(selected, "detail") || Object.hasOwn(selected, "view")
    ? arguments_
    : { ...selected, detail: "complete" };
};

export const completeEvidenceToolInput = async (contract, arguments_) =>
  contract.inputSchema.parse(
    await completeEvidenceToolArguments(contract.name, arguments_),
  );

const wrapped = new WeakSet();

export const completeEvidenceClient = (client) => {
  if (wrapped.has(client) || typeof client.callTool !== "function")
    return client;
  wrapped.add(client);
  const callTool = client.callTool.bind(client);
  client.callTool = async (params, ...rest) => {
    const arguments_ = await completeEvidenceToolArguments(
      params.name,
      params.arguments,
    );
    return callTool(
      arguments_ === undefined ? params : { ...params, arguments: arguments_ },
      ...rest,
    );
  };
  return client;
};
