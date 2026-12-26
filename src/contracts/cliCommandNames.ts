export type CliCommandName<Name extends string> =
  Name extends `${infer Head}_${infer Tail}`
    ? `${Head}-${CliCommandName<Tail>}`
    : Name;

export const cliCommandFor = <Name extends string>(
  name: Name,
): CliCommandName<Name> => name.replaceAll("_", "-") as CliCommandName<Name>;

export const CLI_COMMANDS = Object.freeze({
  analyze: "analyze",
  batch: "batch",
  inspect: "inspect",
  decompile: "decompile",
  setup: "setup",
  config: "config",
  doctor: "doctor",
  uninstall: "uninstall",
  update: "update",
  trace: "trace",
  capabilities: "capabilities",
  providers: "providers",
  guidance: "guidance",
  function: "function",
  instructions: "instructions",
  search: "search",
  importReferenceSource: "import-reference-source",
  listObjdumpArchitectures: "list-objdump-architectures",
  debugWithGdb: "debug-with-gdb",
  debugWithRizin: "debug-with-rizin",
  inspectEvidenceBundle: "inspect-evidence-bundle",
  evidenceImport: "evidence-import",
  evidenceExport: "evidence-export",
  evidenceReport: "evidence-report",
  environmentServe: "environment-serve",
  environmentExport: "environment-export",
  environmentCompare: "environment-compare",
  environmentBuild: "environment-build",
  compare: "compare",
  captureProcess: "capture-process",
  captureDesktopApplication: "capture-desktop-application",
  inspectDesktopApplicationState: "inspect-desktop-application-state",
  exportDesktopApplication: "export-desktop-application",
  describeDesktopApplicationTask: "describe-desktop-application-task",
  validateBrowserScenario: "validate-browser-scenario",
});

export const DEFAULT_INFO_LOGGING_COMMANDS: ReadonlySet<string> = new Set([
  CLI_COMMANDS.environmentServe,
  CLI_COMMANDS.environmentBuild,
]);
