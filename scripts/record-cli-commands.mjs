import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { z } from "zod";

const compiled = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
const read = (name) => import(pathToFileURL(join(compiled, name)).href);
const [
  { CLI_COMMAND_REGISTRATIONS, CLI_REGISTRATION_ORDER },
  { createCliShell },
  { createDirectAnalysis },
  { cliCommands },
  { declaredOptionType, isCountOption, optionKeysByFlag },
  { CLI_BUILTIN_FLAGS, OUTPUT_SWITCHES, VALUED_OUTPUT_FLAGS },
] = await Promise.all([
  read("cli/cliCommandRegistrations.js"),
  read("cli/cliShell.js"),
  read("composition/directAnalysis.js"),
  read("cli/commandRegistry.js"),
  read("cli/optionFields.js"),
  read("cliBuiltinArguments.js"),
]);

const reservedFlags = new Set([
  ...CLI_BUILTIN_FLAGS,
  ...OUTPUT_SWITCHES,
  ...VALUED_OUTPUT_FLAGS,
  "--version",
  "--timings",
  "--no-timings",
]);

const valuedFlagsOf = (definition) => {
  const shape = definition.options?.shape ?? {};
  const valuedKeys = new Set(
    Object.entries(shape)
      .filter(
        ([, field]) =>
          !isCountOption(field) &&
          !(declaredOptionType(field) instanceof z.ZodBoolean),
      )
      .map(([key]) => key),
  );
  const flags = [];
  for (const [flag, key] of optionKeysByFlag(Object.keys(shape)))
    if (valuedKeys.has(key)) flags.push(`--${flag}`);
  for (const [name, short] of Object.entries(definition.alias ?? {}))
    if (valuedKeys.has(name)) flags.push(`-${short}`);
  return [...new Set(flags)]
    .filter((flag) => !reservedFlags.has(flag))
    .sort();
};

const home = await mkdtemp(join(tmpdir(), "rea-cli-commands-"));
const recorded = {};
const recordedValuedFlags = {};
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
            for (const entry of cliCommands(context.cli))
              if (!before.has(entry.name)) {
                recorded[entry.name] = id;
                const valuedFlags = valuedFlagsOf(entry.definition);
                if (valuedFlags.length > 0)
                  recordedValuedFlags[entry.name] = valuedFlags;
              }
          },
        },
      };
    }),
  );
  createCliShell({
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
const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = Object.fromEntries(Object.entries(recorded).sort(byName));
const sortedValuedFlags = Object.fromEntries(
  Object.entries(recordedValuedFlags).sort(byName),
);
await writeFile(
  join(compiled, "recordedCliCommandRegistrations.js"),
  `/** Recorded from the compiled CLI registration table by scripts/record-cli-commands.mjs; do not edit. */\nexport const RECORDED_CLI_COMMAND_REGISTRATIONS = Object.freeze(${JSON.stringify(sorted)});\nexport const RECORDED_CLI_COMMAND_VALUED_FLAGS = Object.freeze(${JSON.stringify(sortedValuedFlags)});\n`,
  "utf8",
);
