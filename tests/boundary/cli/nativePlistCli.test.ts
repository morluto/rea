import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect } from "vitest";

import { thinMach } from "../../../src/domain/binaryTarget.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";

const inspectPlist = (cli: TestCli, target: string, relativePath?: string) =>
  cli.run({
    arguments: [
      "inspect-plist",
      target,
      ...(relativePath === undefined ? [] : ["--relative-path", relativePath]),
      "--json",
    ],
    environment: {
      REA_LOG_LEVEL: "silent",
      REA_ANALYSIS_PROVIDER: "auto",
    },
  });

describe.skipIf(process.platform !== "darwin")(
  "native plist CLI selection",
  () => {
    cliTest(
      "reports a cut binary plist header as truncated through native inspection",
      async ({ cli }) => {
        const directory = await createTestTempDirectory(
          "rea-short-binary-plist-",
        );
        for (const signature of ["bplist", "bplist0"]) {
          const path = join(directory, signature + ".plist");
          await writeFile(path, signature);
          const result = await inspectPlist(cli, path);
          expect(result.exitCode, result.stderr).toBe(1);
          expect(result.json).toMatchObject({
            code: "unsupported_target",
            details: {
              format: "plist",
              failure_kind: "truncated",
              field: "header",
              offset: 0,
              available_bytes: signature.length,
              required_bytes: 8,
            },
          });
        }
      },
    );
    cliTest(
      "inspects an outside plist only as its own target",
      async ({ cli }) => {
        const directory = await createTestTempDirectory("rea-plist-cli-scope-");
        const app = join(directory, "Example.app");
        const info = join(app, "Contents/Info.plist");
        const outside = join(directory, "Outside.plist");
        await mkdir(join(app, "Contents"), { recursive: true });
        await writeFile(info, "<plist><dict/></plist>");
        const bytes =
          "<plist><dict><key>Marker</key><string>standalone</string></dict></plist>";
        await writeFile(outside, bytes);
        const scoped = await cli.run({
          arguments: [
            "inspect-plist",
            app,
            "--relative-path",
            outside,
            "--json",
          ],
        });
        expect(scoped.exitCode).toBe(1);
        expect(scoped.json).toMatchObject({
          code: "invalid_request",
          details: {
            issues: [{ path: ["relativePath"], reason: "invalid_value" }],
          },
        });
        const standalone = await cli.run({
          arguments: ["inspect-plist", outside, "--json"],
        });
        expect(standalone.exitCode, standalone.stderr).toBe(0);
        expect(standalone.json).toMatchObject({
          normalized_result: {
            source_path: outside,
            source_sha256: createHash("sha256").update(bytes).digest("hex"),
            value: { Marker: "standalone" },
          },
        });
      },
    );

    cliTest.for([
      ["default", "", undefined, "default"],
      ["alternate", "", "Contents/Alternate.plist", "alternate"],
      ["missing", "", "Contents/Missing.plist", undefined],
      ["program default", "Contents/MacOS/App", undefined, "default"],
      [
        "program alternate",
        "Contents/MacOS/App",
        "Contents/Alternate.plist",
        "alternate",
      ],
      ["plist file", "Contents/Alternate.plist", undefined, "alternate"],
    ] as const)(
      "honors the $0 plist selection",
      async ([, target, selected, identifier], { cli }) => {
        const directory = await createTestTempDirectory("rea-plist-cli-");
        const app = join(directory, "Example.app");
        const contents = join(app, "Contents");
        await mkdir(join(contents, "MacOS"), { recursive: true });
        await writeFile(
          join(contents, "MacOS/App"),
          thinMach(0xfeedfacf, 0x0100000c),
        );
        for (const [name, value] of [
          ["Info", "default"],
          ["Alternate", "alternate"],
        ]) {
          await writeFile(
            join(contents, `${name}.plist`),
            `<plist><dict><key>CFBundleExecutable</key><string>App</string><key>CFBundleIdentifier</key><string>${value}</string></dict></plist>`,
          );
        }
        const result = await inspectPlist(cli, join(app, target), selected);
        if (identifier === undefined) {
          expect(result.exitCode).toBe(1);
          expect(result.json).toMatchObject({ error: "Analysis failed" });
        } else {
          expect(result.exitCode).toBe(0);
          expect(result.json).toMatchObject({
            normalized_result: {
              source_path: join(
                app,
                selected ??
                  (target.endsWith(".plist") ? target : "Contents/Info.plist"),
              ),
              value: { CFBundleIdentifier: identifier },
            },
          });
        }
      },
    );
  },
);

describe.skipIf(process.platform !== "darwin")(
  "native plist CLI source formats",
  () => {
    cliTest(
      "retains non-finite values from original XML bytes",
      async ({ cli }) => {
        const directory = await createTestTempDirectory("rea-plist-reals-");
        const path = join(directory, "selected.plist");
        const source = Buffer.from(`<plist version="1.0"><dict>
<key>positive</key><real>+infinity</real>
<key>negative</key><real>-INFINITY</real>
<key>nan</key><real>nan</real><key>control</key><real>1.25</real>
</dict></plist>`);
        await writeFile(path, source);
        const result = await inspectPlist(cli, path);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.json).toMatchObject({
          normalized_result: {
            value: {
              positive: { $plist_type: "real", value: "+infinity" },
              negative: { $plist_type: "real", value: "-infinity" },
              nan: { $plist_type: "real", value: "nan" },
              control: 1.25,
            },
            limitations: expect.arrayContaining([
              expect.stringContaining("3 non-finite real value(s)"),
            ]),
          },
        });
        expect(Buffer.compare(await readFile(path), source)).toBe(0);
      },
    );

    cliTest.for([
      ["openstep", "unknown"],
      ["openstep-data", "unknown"],
      ["openstep-data-root", "unknown"],
      ["openstep-empty-data", "unknown"],
      ["xml", "xml"],
      ["xml16", "xml"],
      ["binary", "binary"],
    ] as const)(
      "reports the original $0 plist format through the compiled CLI",
      async ([encoding, format], { cli }) => {
        const directory = await createTestTempDirectory("rea-plist-format-");
        const target = join(directory, "target");
        const plist = join(directory, "selected.plist");
        const withData = encoding === "openstep-data";
        const dataRoot = encoding === "openstep-data-root";
        const emptyData = encoding === "openstep-empty-data";
        await writeFile(target, thinMach(0xfeedfacf, 0x0100000c));
        await writeFile(
          plist,
          dataRoot
            ? "<deadbeef>\n"
            : emptyData
              ? "<>\n"
              : `{ Name = Example; Items = (a, b); ${withData ? "Blob = <deadbeef>;" : ""} }\n`,
        );
        if (encoding === "binary" || encoding.startsWith("xml")) {
          await promisify(execFile)("/usr/bin/plutil", [
            "-convert",
            encoding === "binary" ? "binary1" : "xml1",
            "--",
            plist,
          ]);
          if (encoding === "xml16") {
            const { stdout } = await promisify(execFile)("/usr/bin/plutil", [
              "-convert",
              "xml1",
              "-o",
              "-",
              "--",
              plist,
            ]);
            await writeFile(
              plist,
              Buffer.concat([
                Buffer.from([0xfe, 0xff]),
                Buffer.from(
                  stdout.replace("UTF-8", "UTF-16"),
                  "utf16le",
                ).swap16(),
              ]),
            );
          }
        }
        const result = await inspectPlist(cli, target, plist);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.json).toMatchObject({
          normalized_result: {
            format,
            source_path: plist,
            source_sha256: createHash("sha256")
              .update(await readFile(plist))
              .digest("hex"),
            value:
              dataRoot || emptyData
                ? { $plist_type: "data", base64: emptyData ? "" : "3q2+7w==" }
                : {
                    Name: "Example",
                    Items: ["a", "b"],
                    ...(withData
                      ? { Blob: { $plist_type: "data", base64: "3q2+7w==" } }
                      : {}),
                  },
          },
        });
      },
    );
  },
);

describe.skipIf(process.platform !== "darwin")(
  "native plist CLI typed values",
  () => {
    cliTest.for(["xml", "binary"] as const)(
      "decodes $0 plists that plutil cannot express as JSON",
      async (format, { cli }) => {
        const directory = await createTestTempDirectory("rea-plist-types-");
        const app = join(directory, "Example.app");
        const contents = join(app, "Contents");
        await mkdir(join(contents, "MacOS"), { recursive: true });
        await writeFile(
          join(contents, "MacOS/App"),
          thinMach(0xfeedfacf, 0x0100000c),
        );
        const plist = join(contents, "Info.plist");
        await writeFile(
          plist,
          [
            "<plist><dict>",
            "<key>CFBundleExecutable</key><string>App</string>",
            "<key>CFBundleIdentifier</key><string>com.example.types</string>",
            "<key>Blob</key><data>AAEC</data>",
            "<key>Separators</key><string>a\u0085b\u2028c\u2029d</string>",
            "<key>Returns</key><string>a\rb\r\nc\nd</string>",
            "<key>Built</key><date>2020-01-01T00:00:00Z</date>",
            "<key>Far</key><date>11507-08-17T05:20:00Z</date>",
            "<key>Ratio</key><real>nan</real>",
            "<key>Nested</key><array><dict>",
            "<key>Ratio</key><real>0.5</real>",
            "<key>Unbounded</key><real>-infinity</real>",
            "<key></key><string>empty key</string>",
            "</dict></array>",
            "</dict></plist>",
          ].join(""),
        );
        if (format === "binary")
          await promisify(execFile)("/usr/bin/plutil", [
            "-convert",
            "binary1",
            "--",
            plist,
          ]);
        const result = await inspectPlist(cli, app);
        expect(result.exitCode).toBe(0);
        expect(result.json).toMatchObject({
          normalized_result: {
            format,
            value: {
              CFBundleIdentifier: "com.example.types",
              Blob: { $plist_type: "data", base64: "AAEC" },
              Separators: "a\u0085b\u2028c\u2029d",
              Returns: "a\rb\r\nc\nd",
              Built: {
                $plist_type: "date",
                iso8601: "2020-01-01T00:00:00.000Z",
              },
              Far: {
                $plist_type: "date",
                iso8601: "+011507-08-17T05:20:00.000Z",
              },
              Ratio: { $plist_type: "real", value: "nan" },
              Nested: [
                {
                  Ratio: 0.5,
                  Unbounded: { $plist_type: "real", value: "-infinity" },
                  "": "empty key",
                },
              ],
            },
            bundle: { identifier: "com.example.types", executable: "App" },
            provenance:
              format === "xml"
                ? [
                    { tool: "file" },
                    {
                      tool: "plutil",
                      command: ["/usr/bin/plutil", "-lint", "--", "$PLIST"],
                      exit: { code: 0, signal: null },
                    },
                  ]
                : [{ tool: "file" }],
            limitations: [expect.stringContaining("2 non-finite real")],
          },
        });
      },
    );
  },
);

describe.skipIf(process.platform !== "darwin")(
  "native plist CLI integers",
  () => {
    cliTest.for([false, true])(
      "reports exact plist integers and integral reals beyond the JSON number range (data: %s)",
      async (withData, { cli }) => {
        const directory = await createTestTempDirectory("rea-plist-integers-");
        const app = join(directory, "Example.app");
        const contents = join(app, "Contents");
        await mkdir(join(contents, "MacOS"), { recursive: true });
        await writeFile(
          join(contents, "MacOS/App"),
          thinMach(0xfeedfacf, 0x0100000c),
        );
        await writeFile(
          join(contents, "Info.plist"),
          [
            "<plist><dict>",
            "<key>CFBundleExecutable</key><string>App</string>",
            "<key>Max</key><integer>18446744073709551615</integer>",
            "<key>Min</key><integer>-9223372036854775808</integer>",
            "<key>Count</key><integer>42</integer>",
            "<key>Real</key><real>9007199254740992</real>",
            "<key>Large</key><real>1e20</real>",
            ...(withData ? ["<key>Blob</key><data>AAEC</data>"] : []),
            "</dict></plist>",
          ].join(""),
        );
        const result = await inspectPlist(cli, app);
        expect(result.exitCode).toBe(0);
        expect(result.json).toMatchObject({
          normalized_result: {
            value: {
              Max: { $plist_type: "integer", decimal: "18446744073709551615" },
              Min: { $plist_type: "integer", decimal: "-9223372036854775808" },
              Count: 42,
              Real: 9007199254740992,
              Large: 1e20,
            },
            limitations: [expect.stringContaining("2 integer value(s)")],
          },
        });
      },
    );
  },
);
