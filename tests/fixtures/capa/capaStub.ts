import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { CapaMatchesService } from "../../../src/application/capa/CapaMatchesService.js";
import {
  CapaMatchesProvider,
  type CapaLauncher,
} from "../../../src/capa/CapaMatchesProvider.js";
import { ok } from "../../../src/domain/result.js";

/** A capa 7 result document with one listed rule and one library rule. */
export const CAPA_STUB_DOCUMENT = {
  meta: {
    version: "7.4.0",
    flavor: "static",
    analysis: {
      format: "pe",
      arch: "amd64",
      os: "windows",
      base_address: { type: "absolute", value: 0x140000000 },
    },
  },
  rules: {
    "encrypt data using RC4 PRGA": {
      meta: {
        name: "encrypt data using RC4 PRGA",
        namespace: "data-manipulation/encryption/rc4",
        scopes: { static: "function", dynamic: "unsupported" },
        attack: [
          {
            id: "T1027",
            tactic: "Defense Evasion",
            technique: "Obfuscated Files or Information",
            subtechnique: "",
          },
        ],
        mbc: [
          {
            id: "C0027.009",
            objective: "Cryptography",
            behavior: "Encrypt Data",
            method: "RC4",
          },
        ],
        lib: false,
      },
      matches: [
        [{ type: "absolute", value: 0x140001000 }, {}],
        [{ type: "absolute", value: 0x140002000 }, {}],
        [{ type: "absolute", value: 0x140003000 }, {}],
      ],
    },
    "contain loop": {
      meta: {
        name: "contain loop",
        namespace: "lib",
        scopes: { static: "function", dynamic: "unsupported" },
        lib: true,
      },
      matches: [[{ type: "absolute", value: 0x140001000 }, {}]],
    },
  },
};

/**
 * What capa 10 reports under -j for a UPX-packed PE: the capability rules it
 * matched plus its packer file-limitation rule, with exit status 0.
 */
export const CAPA_STUB_PACKED_DOCUMENT = {
  ...CAPA_STUB_DOCUMENT,
  rules: {
    ...CAPA_STUB_DOCUMENT.rules,
    "(internal) packer file limitation": {
      meta: {
        name: "(internal) packer file limitation",
        namespace: "internal/limitation/static",
        scopes: { static: "file", dynamic: "file" },
        description:
          "This sample appears to be packed.\n\nPacked samples have often been obfuscated to hide their logic.\n",
        lib: false,
        is_subscope_rule: false,
      },
      matches: [[{ type: "no address" }, {}]],
    },
  },
};

/**
 * A capa stand-in. CAPA_STUB_MODE selects the behavior; the last argument is
 * the analyzed path. CAPA_STUB_ARGS, when set, records argv, cwd, and each
 * file under the -r rules path (relative to it) with its contents.
 */
export const CAPA_STUB = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const target = args.at(-1);
const rulesIndex = args.indexOf("-r");
const rulesPath = rulesIndex === -1 ? undefined : args[rulesIndex + 1];
const listRules = (at, relative) =>
  fs.statSync(at).isDirectory()
    ? fs.readdirSync(at).sort().flatMap((name) =>
        listRules(path.join(at, name), relative === "" ? name : relative + "/" + name))
    : [[relative, fs.readFileSync(at, "utf8")]];
const rules = rulesPath === undefined ? null : Object.fromEntries(listRules(rulesPath, ""));
if (process.env.CAPA_STUB_ARGS) fs.writeFileSync(process.env.CAPA_STUB_ARGS, JSON.stringify({ args, cwd: process.cwd(), rules }));
const document = ${JSON.stringify(JSON.stringify(CAPA_STUB_DOCUMENT))};
const packedDocument = ${JSON.stringify(JSON.stringify(CAPA_STUB_PACKED_DOCUMENT))};
switch (process.env.CAPA_STUB_MODE) {
  case "match":
    process.stdout.write(document);
    break;
  // Exit codes and messages follow capa/main.py (9.x and 10.x).
  case "unsupported":
    process.stderr.write("ERROR: Input file does not appear to be a supported file type: " + target + "\n");
    process.exit(16);
  case "corrupt":
    process.stderr.write("ERROR: Input file '" + target + "' is not a valid PE file\n");
    process.exit(13);
  case "arch":
    process.stderr.write("ERROR: Input file does not appear to target a supported architecture.\n");
    process.exit(17);
  case "os":
    process.stderr.write("ERROR: Input file does not appear to target a supported OS.\n");
    process.exit(18);
  // Under -j capa does not exit 14 (E_FILE_LIMITATION): it logs the
  // limitation rule's description as warnings, reports the rule in the
  // result document and exits 0.
  case "packed":
    process.stderr.write("WARNING  capa.capabilities.common:  This sample appears to be packed.\n");
    process.stderr.write("WARNING  capa.capabilities.common:  Identified via rule: (internal) packer file limitation\n");
    process.stdout.write(packedDocument);
    break;
  case "rules":
    process.stderr.write("ERROR: invalid rule: " + (rulesPath === undefined ? "bad.yml" : path.join(rulesPath, "bad.yml")) + ": missing scopes\n");
    process.exit(12);
  case "garbage":
    process.stdout.write("this is not json\n");
    break;
  case "mutate":
    fs.appendFileSync(target, "changed during the run");
    process.stdout.write(document);
    break;
  case "hang":
    fs.writeFileSync(process.env.CAPA_STUB_ARGS + ".pid", String(process.pid));
    setInterval(() => {}, 1000);
    break;
}
`;

export const CAPA_STUB_SAMPLE = Buffer.from(
  "MZ\x90\x00 synthetic capa sample\n",
  "latin1",
);

/** Write the stand-in as an executable node script named `capa-stub.cjs`. */
export const writeCapaStub = async (root: string): Promise<string> => {
  const command = join(root, "capa-stub.cjs");
  await writeFile(command, `#!${process.execPath}\n${CAPA_STUB}`, {
    mode: 0o755,
  });
  return command;
};

/**
 * A service whose provider runs `command` through the production launcher.
 * The stand-in runs under node, like a pip-installed capa under Python.
 */
export const capaStubService = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  launcher?: CapaLauncher,
) =>
  new CapaMatchesService(
    new CapaMatchesProvider({
      environment,
      selectCommand: () => ok(command),
      ...(launcher === undefined ? {} : { launcher }),
    }),
    environment,
  );
