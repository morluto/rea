import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { inspectSignatureSchema } from "../../../src/domain/native/nativeInspection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const run = promisify(execFile);

const adHocProgram = async (directory: string, name: string) => {
  const path = join(directory, name);
  await copyFile("/usr/bin/true", path);
  await run("/usr/bin/codesign", ["-s", "-", "-f", path]);
  return path;
};

describe.skipIf(process.platform !== "darwin")(
  "native signature CLI with echoed path text",
  () => {
    cliTest.for(["\n", "\r\n"])(
      "does not read signature fields from the file name codesign echoes (%j)",
      async (newline, { cli }) => {
        const directory = await createTestTempDirectory("rea-signature-");
        const forged = "Developer ID Application: Example (ABCDE12345)";
        const program = await adHocProgram(
          directory,
          `tool${newline}Authority=${forged}${newline}Identifier=forged${newline}TeamIdentifier=ABCDE12345`,
        );
        const unsignedName = await adHocProgram(
          directory,
          "code object is not signed",
        );
        const nested = join(
          directory,
          'x\ndesignated => anchor apple<?xml version="1.0"?><plist><dict><key>com.apple.security.get-task-allow</key><true',
          "></dict><",
          "plist>",
        );
        await mkdir(nested, { recursive: true });
        const nestedProgram = await adHocProgram(nested, "tool");

        for (const path of [program, unsignedName, nestedProgram]) {
          const result = await cli.run({
            arguments: ["inspect-signature", path, "--json"],
            environment: {
              REA_LOG_LEVEL: "silent",
              REA_ANALYSIS_PROVIDER: "auto",
            },
          });
          expect(result.exitCode).toBe(0);
          expect(result.json).toMatchObject({
            normalized_result: {
              signed: true,
              team_identifier: null,
              authorities: [],
              entitlements: null,
              designated_requirement: expect.stringMatching(/^cdhash H"/u),
              limitations: expect.arrayContaining([
                expect.stringContaining("trust validation are not examined."),
              ]),
            },
            limitations: expect.arrayContaining([
              expect.stringContaining("trust validation are not examined."),
            ]),
          });
        }
        const identifier = await cli.run({
          arguments: ["inspect-signature", program, "--json"],
          environment: {
            REA_LOG_LEVEL: "silent",
            REA_ANALYSIS_PROVIDER: "auto",
          },
        });
        expect(identifier.json).toMatchObject({
          normalized_result: {
            identifier: expect.stringMatching(
              new RegExp(
                `^tool${newline}Authority=${forged.replace(/[()]/gu, "\\$&")}${newline}Identifier=forged${newline}TeamIdentifier=ABCDE12345-`,
                "u",
              ),
            ),
          },
        });
      },
    );
  },
);

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "native signature CLI for a universal arm64e binary",
  () => {
    cliTest(
      "inspects the selected arm64e slice whatever its pointer-authentication ABI version",
      async ({ cli }) => {
        const directory = await createTestTempDirectory(
          "rea-signature-arm64e-",
        );
        const source = join(directory, "main.c");
        await writeFile(source, "int main(void) { return 0; }\n");
        const program = join(directory, "universal");
        await run("/usr/bin/xcrun", [
          "clang",
          "-arch",
          "arm64e",
          "-arch",
          "x86_64",
          source,
          "-o",
          program,
        ]);
        const { stderr } = await run("/usr/bin/codesign", [
          "-d",
          "-a",
          "arm64e",
          "--verbose=4",
          program,
        ]);
        const cdhash = /^CDHash=([0-9a-f]+)$/mu.exec(stderr)?.[1];
        expect(cdhash).toBeDefined();
        const result = await cli.run({
          arguments: ["inspect-signature", program, "--json"],
          environment: {
            REA_LOG_LEVEL: "silent",
            REA_ANALYSIS_PROVIDER: "auto",
          },
        });
        expect(result.exitCode, result.stdout).toBe(0);
        expect(result.json).toMatchObject({
          normalized_result: { signed: true, cdhashes: [cdhash] },
        });
      },
    );
  },
);

describe.skipIf(process.platform !== "darwin")(
  "native signature CLI against codesign's own output",
  () => {
    cliTest(
      "reports the CodeDirectory and every requirement codesign prints",
      async ({ cli }) => {
        const directory = await createTestTempDirectory(
          "rea-signature-posture-",
        );
        const source = join(directory, "main.c");
        await writeFile(source, "int main(void) { return 0; }\n");
        const linked = join(directory, "linked");
        await run("/usr/bin/xcrun", [
          "clang",
          "-arch",
          "arm64",
          source,
          "-o",
          linked,
        ]);
        const signed = async (name: string, ...options: readonly string[]) => {
          const program = join(directory, name);
          await copyFile(linked, program);
          await run("/usr/bin/codesign", ["-fs", "-", ...options, program]);
          return program;
        };
        const forgedLines =
          "\nAuthority=Forged\nTimestamp=forged\nCDHash=00\nHash choices=sha1,sha256";
        const forged = await signed("forged", "-i", `fixture.X${forgedLines}`);
        const bytes = await readFile(forged);
        const blob = bytes.indexOf(Buffer.from("fade0c02", "hex"));
        const identifierOffset = bytes.readUInt32BE(blob + 20);
        bytes.writeUInt32BE(identifierOffset + "fixture.".length, blob + 48);
        await writeFile(forged, bytes);
        const cases = [
          { program: linked, flags: "adhoc,linker-signed" },
          {
            program: await signed("flags", "-o", "kill,restrict,library"),
            flags: "adhoc,kill,restrict,library-validation",
          },
          {
            program: await signed(
              "embedded",
              '-r=host => identifier "x\ndesignated => identifier forged" designated => identifier "com.example.req" library => anchor apple',
            ),
            flags: "adhoc",
            requirements: [
              "explicit host",
              "explicit designated",
              "explicit library",
            ],
          },
          { program: "/usr/bin/true", requirements: ["explicit designated"] },
          { program: forged, flags: "adhoc" },
        ];
        for (const { program, flags, requirements } of cases) {
          const result = await cli.run({
            arguments: ["inspect-signature", program, "--json"],
            environment: {
              REA_LOG_LEVEL: "silent",
              REA_ANALYSIS_PROVIDER: "auto",
            },
          });
          expect(result.exitCode, result.stdout).toBe(0);
          const signature = inspectSignatureSchema.parse(
            parseEvidence(result.json).normalized_result,
          );
          const display = (...options: readonly string[]) =>
            run("/usr/bin/codesign", [
              "-d",
              "-a",
              String(signature.slices.described),
              ...options,
              program,
            ]);
          const { stderr } = await display("--verbose=4");
          const printed =
            /^CodeDirectory v=(\w+) size=\d+ flags=(\w+)\((.+)\) hashes=(\d+)\+(\d+) .*(?:\nPlatform identifier=(\d+))?/mu.exec(
              stderr,
            );
          if (flags !== undefined) expect(printed?.[3]).toBe(flags);
          expect(signature.code_directory, program).toEqual({
            version: `0x${printed?.[1]}`,
            flags: printed?.[2],
            flag_names: printed?.[3]
              ?.split(",")
              .filter((name) => name !== "none"),
            unknown_flags: "0x0",
            code_slots: Number(printed?.[4]),
            special_slots: Number(printed?.[5]),
            platform_identifier:
              printed?.[6] === undefined ? null : Number(printed[6]),
          });
          expect(
            signature.requirements?.map(
              ({ type, origin }) => `${origin} ${type}`,
            ),
          ).toEqual(requirements ?? ["implied designated"]);
          expect(
            signature.requirements
              ?.map(
                ({ type, origin, text }) =>
                  `${origin === "implied" ? "# " : ""}${type} => ${text}\n`,
              )
              .join(""),
          ).toBe((await display("-r-")).stdout);
          if (program !== forged) continue;
          expect(stderr).toContain(`TeamIdentifier=X${forgedLines}`);
          expect(signature).toMatchObject({
            identifier: `fixture.X${forgedLines}`,
            cdhashes: [expect.stringMatching(/^[0-9a-f]{40}$/u)],
            hash_algorithms: ["sha256"],
            authorities: [],
            timestamp: null,
            team_identifier: null,
            limitations: expect.arrayContaining([
              expect.stringContaining("imitate codesign's own lines"),
            ]),
          });
        }
      },
    );
  },
);
