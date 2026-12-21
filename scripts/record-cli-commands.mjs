import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const compiled = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
const read = (name) => import(pathToFileURL(join(compiled, name)).href);
const [
  { CLI_COMMAND_REGISTRATIONS, CLI_REGISTRATION_ORDER },
  { createCliShell },
  { createDirectAnalysis },
  { cliCommand, cliCommands },
  { cliOptionValueFlags },
] = await Promise.all([
  read("cli/cliCommandRegistrations.js"),
  read("cli/cliShell.js"),
  read("composition/directAnalysis.js"),
  read("cli/commandRegistry.js"),
  read("cli/argvParser.js"),
]);

const home = await mkdtemp(join(tmpdir(), "rea-cli-commands-"));
const recorded = {};
let cli;
try {
  const registrations = await Promise.all(
    CLI_REGISTRATION_ORDER.map(async (id) => {
      const registration = CLI_COMMAND_REGISTRATIONS[id];
      return {
        module: await registration.load(),
        registration: {
          ...registration,
          register(module, context) {
            const before = new Set(
              cliCommands(context.cli).map(({ name }) => name),
            );
            registration.register(module, context);
            for (const { name } of cliCommands(context.cli))
              if (!before.has(name)) recorded[name] = id;
          },
        },
      };
    }),
  );
  cli = createCliShell({
    selectedEnvironment: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
    },
    registrations,
    createAnalysis: createDirectAnalysis,
  });
} finally {
  await rm(home, { recursive: true, force: true });
}
if (Object.keys(recorded).length === 0)
  throw new Error("No CLI commands were registered");
const sorted = Object.fromEntries(
  Object.entries(recorded).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);
const helpRows = cliCommands(cli).map(({ name, definition }) => ({
  name,
  description: definition.description,
}));
const valueFlags = Object.fromEntries(
  Object.keys(sorted)
    .map((name) => [
      name,
      cliOptionValueFlags(cliCommand(cli, name).definition),
    ])
    .filter(([, flags]) => flags.length > 0),
);
await writeFile(
  join(compiled, "recordedCliCommandRegistrations.js"),
  `/** Recorded from the compiled CLI registration table by scripts/record-cli-commands.mjs; do not edit. */\nexport const RECORDED_CLI_COMMAND_REGISTRATIONS = Object.freeze(${JSON.stringify(sorted)});\nexport const RECORDED_CLI_OPTION_VALUE_FLAGS = Object.freeze(${JSON.stringify(valueFlags)});\nexport const recordedRootHelp = () => ${JSON.stringify(helpRows)};\n`,
  "utf8",
);
