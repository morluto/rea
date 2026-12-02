import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { FlossStringsService } from "../../../src/application/floss/FlossStringsService.js";
import {
  FlossStringsProvider,
  type FlossLauncher,
} from "../../../src/floss/FlossStringsProvider.js";
import { ok } from "../../../src/domain/result.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";

/**
 * A FLOSS result document. Static strings are present but disabled, as FLOSS
 * reports them when `--only` leaves them out; tight strings are enabled and
 * empty.
 */
export const FLOSS_STUB_DOCUMENT = {
  metadata: {
    file_path: "sample.exe",
    version: "3.1.1",
    imagebase: 0x400000,
    min_length: 4,
    runtime: {
      start_date: "2026-12-01T00:00:00Z",
      total: 2.5,
      vivisect: 1.2,
      find_features: 0.1,
      static_strings: 0,
      stack_strings: 0.4,
      tight_strings: 0.2,
      decoded_strings: 0.6,
    },
    language: "unknown",
  },
  analysis: {
    enable_static_strings: false,
    enable_stack_strings: true,
    enable_tight_strings: true,
    enable_decoded_strings: true,
    functions: { discovered: 12 },
  },
  strings: {
    static_strings: [],
    stack_strings: [
      {
        function: 0x401000,
        string: "kernel32.dll",
        encoding: "ASCII",
        program_counter: 0x401050,
        stack_pointer: 0x12ff00,
        original_stack_pointer: 0x12ff40,
        offset: 0x40,
        frame_offset: 0x20,
      },
      {
        function: 0x401200,
        string: "VirtualAlloc",
        encoding: "ASCII",
        program_counter: 0x401230,
        stack_pointer: 0x12ff00,
        original_stack_pointer: 0x12ff40,
        offset: 0x30,
        frame_offset: 0x10,
      },
    ],
    tight_strings: [],
    decoded_strings: [
      {
        address: 0x5000,
        address_type: "HEAP",
        string: "http://example.invalid/c2",
        encoding: "UTF-16LE",
        decoded_at: 0x401300,
        decoding_routine: 0x401400,
      },
    ],
  },
};

/**
 * A FLOSS stand-in. FLOSS_STUB_MODE selects the behavior; the last argument
 * is the analyzed path. FLOSS_STUB_ARGS, when set, records argv and cwd.
 */
export const FLOSS_STUB = String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
const target = args.at(-1);
if (process.env.FLOSS_STUB_ARGS) fs.writeFileSync(process.env.FLOSS_STUB_ARGS, JSON.stringify({ args, cwd: process.cwd() }));
const document = ${JSON.stringify(JSON.stringify(FLOSS_STUB_DOCUMENT))};
switch (process.env.FLOSS_STUB_MODE) {
  case "strings":
    process.stdout.write(document);
    break;
  case "unsupported":
    process.stderr.write("ERROR: floss: failed to analyze sample: FLOSS currently supports the following formats for string decoding and stackstrings: PE and ELF (" + target + ")\nYou can analyze shellcode using the --format sc32|sc64 switch. See the help (-h) for more information.\n");
    process.exit(255);
  case "failed":
    process.stderr.write("Traceback: emulator crashed\n");
    process.exit(1);
  case "corrupt-traceback":
    // An uncaught vivisect exception whose text names an invalid PE.
    process.stderr.write("Traceback (most recent call last):\n  File \"vivisect/parsers/pe.py\", line 1\nPE.PEFormatError: invalid PE file, corrupt OptionalHeader\n");
    process.exit(1);
  case "logged-corrupt":
    // A non-refusal -1 exit whose log text mentions a corrupt file.
    process.stderr.write("ERROR: floss: corrupt or invalid file: emulator state\n");
    process.exit(255);
  case "garbage":
    process.stdout.write("this is not json\n");
    break;
  case "mutate":
    fs.appendFileSync(target, "changed during the run");
    process.stdout.write(document);
    break;
  case "hang":
    fs.writeFileSync(process.env.FLOSS_STUB_ARGS + ".pid", String(process.pid));
    setInterval(() => {}, 1000);
    break;
}
`;

export const FLOSS_STUB_SAMPLE = Buffer.from(
  "MZ\x90\x00 synthetic FLOSS sample\n",
  "latin1",
);

// The stand-in runs under node, so its process-table command is node rather
// than the selected path; disable argv-prefix matching as interpreter-driven
// launch scripts do. Process-group ownership is still verified.
export const flossInterpreterLauncher: FlossLauncher = (spawn) =>
  spawnOwnedProviderProcess({ ...spawn, expectedCommand: null });

/** Write the stand-in as an executable node script named `floss-stub.cjs`. */
export const writeFlossStub = async (root: string): Promise<string> => {
  const command = join(root, "floss-stub.cjs");
  await writeFile(command, `#!${process.execPath}\n${FLOSS_STUB}`, {
    mode: 0o755,
  });
  return command;
};

/** A service whose provider runs `command` through the interpreter launcher. */
export const flossStubService = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  launcher: FlossLauncher = flossInterpreterLauncher,
) =>
  new FlossStringsService(
    new FlossStringsProvider({
      environment,
      selectCommand: () => ok(command),
      launcher,
    }),
    environment,
  );
