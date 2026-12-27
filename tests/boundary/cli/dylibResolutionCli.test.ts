import { createHash } from "node:crypto";
import { chmod, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect } from "vitest";

import {
  CPU,
  FILE_TYPE,
  LC,
  buildVersionCommand,
  dylibCommand,
  dyldEnvironmentCommand,
  fatImage,
  machoImage,
  rpathCommand,
} from "../../../src/artifacts/apple/MachoImage.fixture.js";
import { dylibResolutionResultSchema } from "../../../src/domain/apple/dylibResolution.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
// distinct-adapter: CLI checks unrepresentable bundle entries and skipped executable-root symlink subtrees as partial discovery. MCP boundary checks dylib resolution for an opened app bundle with changed-target rejection, universal Mach-O architecture slices and non-Mach-O target refusal.

const ENVIRONMENT = { REA_LOG_LEVEL: "silent", REA_ANALYSIS_PROVIDER: "auto" };

const dylibJsonRequest = (input: string, ...options: string[]) => ({
  arguments: ["trace-dylib-resolution", input, ...options, "--json"],
  environment: ENVIRONMENT,
});

const dylibForPlatform = (platform: number): Uint8Array =>
  machoImage({
    fileType: FILE_TYPE.dylib,
    commands: [buildVersionCommand(platform)],
  });

const expectRootInputError = async (
  cli: TestCli,
  {
    app,
    root,
    reason,
    message,
  }: {
    readonly app: string;
    readonly root: string;
    readonly reason: string;
    readonly message: string;
  },
): Promise<void> => {
  const rejected = await cli.run(dylibJsonRequest(app, "--root", root));
  expect(rejected.exitCode).toBe(1);
  if (reason === "invalid_format") {
    expect(rejected.json).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        { path: "root.0", message: expect.stringContaining(message) },
      ],
    });
    return;
  }
  expect(rejected.json).toMatchObject({
    error: "Analysis failed",
    code: "invalid_request",
    details: {
      issues: [
        {
          path: ["root", 0],
          reason,
          message: expect.stringContaining(message),
        },
      ],
    },
  });
};

const expectEscapingRootRefusedByCli = async (
  cli: TestCli,
  app: string,
): Promise<void> => {
  const escaping = await cli.run(dylibJsonRequest(app, "--root", "../outside"));
  expect(escaping.exitCode).toBe(1);
  expect(escaping.json).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [
      expect.objectContaining({
        path: expect.stringMatching(/^root/u),
        message: expect.stringContaining("Use a normalized path"),
      }),
    ],
  });
};

const fixtureApp = async (): Promise<string> => {
  const app = join(
    await createTestTempDirectory("rea-dylib-cli-"),
    "Fixture.app",
  );
  await writeFixtureFiles(app, {
    "Contents/Info.plist":
      "<plist><dict><key>CFBundleExecutable</key><string>App</string></dict></plist>",
    "Contents/MacOS/App": machoImage({
      commands: [
        buildVersionCommand(1),
        rpathCommand("@executable_path/../Frameworks"),
        dylibCommand(LC.LOAD_DYLIB, "@rpath/libcore.dylib"),
        dylibCommand(LC.LOAD_WEAK_DYLIB, "@rpath/libgone.dylib"),
      ],
    }),
    "Contents/Frameworks/libcore.dylib": machoImage({
      fileType: FILE_TYPE.dylib,
      commands: [
        buildVersionCommand(1),
        dylibCommand(LC.ID_DYLIB, "@rpath/libcore.dylib"),
      ],
    }),
    "Contents/Helpers/tool": machoImage({
      commands: [
        buildVersionCommand(1),
        dylibCommand(LC.LOAD_DYLIB, "@loader_path/libnone.dylib"),
      ],
    }),
  });
  return app;
};

const withBrokenHelper = async (app: string): Promise<void> => {
  const broken = machoImage({ commands: [rpathCommand("x")] });
  new DataView(broken.buffer).setUint32(32 + 4, 0, true);
  await writeFixtureFiles(app, { "Contents/Helpers/broken": broken });
};

cliTest.skipIf(process.platform !== "linux")(
  "keeps unrepresentable bundle entries from establishing complete executable-root coverage",
  async ({ cli }) => {
    const app = await fixtureApp();
    await writeFile(
      Buffer.concat([
        Buffer.from(`${app}/Contents/Helpers/`),
        Buffer.from([0xff]),
      ]),
      machoImage({}),
    );
    const observed = await cli.run(dylibJsonRequest(app));
    expect(observed.exitCode, observed.stderr).toBe(0);
    const result = dylibResolutionResultSchema.parse(
      parseEvidence(observed.json).normalized_result,
    );
    expect(result.coverage.status).toBe("partial");
    expect(result.limitations).toContainEqual(
      expect.stringContaining("not valid UTF-8"),
    );
  },
);

cliTest(
  "reports skipped executable-root symlink subtrees as partial discovery",
  async ({ cli }) => {
    const app = await fixtureApp();
    await symlink("unexamined", join(app, "Contents", "LinkedResources"));
    const observed = await cli.run(dylibJsonRequest(app));
    expect(observed.exitCode, observed.stderr).toBe(0);
    const result = dylibResolutionResultSchema.parse(
      parseEvidence(observed.json).normalized_result,
    );
    expect(result.coverage.status).toBe("partial");
    expect(result.limitations).toContainEqual(
      expect.stringContaining(
        "their root roles and possible descendants are unknown",
      ),
    );
  },
);

describe("trace-dylib-resolution CLI", () => {
  cliTest("traces every executable root of an app bundle", async ({ cli }) => {
    const app = await fixtureApp();
    const result = await cli.run(dylibJsonRequest(app));
    expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
    const trace = dylibResolutionResultSchema.parse(
      (result.json as { normalized_result: unknown }).normalized_result,
    );
    expect(trace.root_path).toBe(app);
    expect(trace.roots.map(({ image }) => image)).toEqual([
      "Contents/Helpers/tool",
      "Contents/MacOS/App",
    ]);
    expect(result.json).toMatchObject({ raw_result: null });
    expect(
      trace.edges.map(({ loader, install_name: name, resolution }) => [
        loader,
        name,
        resolution.status,
        resolution.image,
      ]),
    ).toEqual([
      [
        "Contents/Helpers/tool",
        "@loader_path/libnone.dylib",
        "unresolved",
        null,
      ],
      [
        "Contents/MacOS/App",
        "@rpath/libcore.dylib",
        "resolved",
        "Contents/Frameworks/libcore.dylib",
      ],
      ["Contents/MacOS/App", "@rpath/libgone.dylib", "unresolved", null],
    ]);
    expect(trace.findings.map(({ kind }) => kind)).toEqual([
      "required-load-unresolved",
      "weak-load-unresolved",
    ]);
    const imageDigests = await Promise.all(
      [
        "Contents/Frameworks/libcore.dylib",
        "Contents/Helpers/tool",
        "Contents/MacOS/App",
      ].map(async (path) => [
        path,
        createHash("sha256")
          .update(await readFile(join(app, path)))
          .digest("hex"),
      ]),
    );
    expect(trace.images.map(({ path, sha256 }) => [path, sha256])).toEqual(
      imageDigests,
    );
  });

  cliTest(
    "narrows roots and architecture, and rejects escaping roots",
    async ({ cli }) => {
      const app = await fixtureApp();
      const narrowed = await cli.run(
        dylibJsonRequest(
          app,
          "--root",
          "Contents/MacOS/App",
          "--architecture",
          "arm64",
        ),
      );
      expect(narrowed.exitCode).toBe(0);
      expect(
        (narrowed.json as { normalized_result: { roots: unknown } })
          .normalized_result.roots,
      ).toEqual([{ image: "Contents/MacOS/App", architecture: "arm64" }]);
      const outside = await createTestTempDirectory("rea-dylib-outside-");
      await writeFixtureFiles(outside, { Tool: machoImage({}) });
      await symlink(outside, join(app, "Contents/Linked"), "dir");
      await expectEscapingRootRefusedByCli(cli, app);
      for (const [root, reason, message] of [
        ["Contents/Info.plist", "invalid_value", "is not a Mach-O image"],
        [
          "Contents/Linked/Tool",
          "invalid_value",
          process.platform === "win32"
            ? "is not a regular file in the analyzed root"
            : "resolves outside the analyzed root",
        ],
      ] as const) {
        await expectRootInputError(cli, { app, root, reason, message });
      }
    },
  );

  cliTest(
    "resolves a standalone Mach-O against its own directory",
    async ({ cli }) => {
      const directory = await createTestTempDirectory("rea-dylib-standalone-");
      await writeFixtureFiles(directory, {
        tool: machoImage({
          commands: [
            buildVersionCommand(1),
            dylibCommand(LC.LOAD_DYLIB, "@loader_path/lib/libhelper.dylib"),
            dylibCommand(LC.LOAD_DYLIB, "@loader_path/../escape.dylib"),
          ],
        }),
        "lib/libhelper.dylib": dylibForPlatform(1),
        "unrelated.txt": "not traversed",
      });
      const result = await cli.run(dylibJsonRequest(join(directory, "tool")));
      expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
      const trace = dylibResolutionResultSchema.parse(
        (result.json as { normalized_result: unknown }).normalized_result,
      );
      expect(trace.roots).toEqual([{ image: "tool", architecture: "arm64" }]);
      expect(trace.edges.map(({ resolution }) => resolution)).toEqual([
        { status: "resolved", image: "lib/libhelper.dylib" },
        { status: "undetermined", image: null },
      ]);
    },
  );
});

cliTest(
  "retains directory requirements when resolving dylib install names",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-dylib-path-cli-");
    const names = [
      "@loader_path/lib/libhelper.dylib/",
      "@loader_path/lib/libhelper.dylib/.",
      "@rpath/libhelper.dylib/",
      "@rpath/libhelper.dylib/.",
      "@rpath/",
      "@loader_path/lib/./libhelper.dylib",
      "@loader_path/lib//libhelper.dylib",
    ];
    await writeFixtureFiles(directory, {
      tool: machoImage({
        commands: [
          buildVersionCommand(1),
          rpathCommand("@loader_path/lib/libhelper.dylib"),
          rpathCommand("@loader_path/lib"),
          ...names.map((name) => dylibCommand(LC.LOAD_DYLIB, name)),
        ],
      }),
      "lib/libhelper.dylib": dylibForPlatform(1),
    });
    const result = await cli.run(dylibJsonRequest(join(directory, "tool")));
    expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
    const trace = dylibResolutionResultSchema.parse(
      parseEvidence(result.json).normalized_result,
    );
    expect(
      trace.edges.map(({ install_name, candidates, resolution }) => ({
        install_name,
        outcome: candidates[0]?.outcome,
        resolution,
      })),
    ).toEqual(
      names.map((name, index) => ({
        install_name: name,
        outcome: index < 5 ? "absent" : "resolved",
        resolution:
          index < 5
            ? { status: "unresolved", image: null }
            : { status: "resolved", image: "lib/libhelper.dylib" },
      })),
    );
    expect(
      trace.findings.map(({ kind, edge_index }) => [kind, edge_index]),
    ).toEqual(
      [0, 1, 2, 3, 4].map((index) => ["required-load-unresolved", index]),
    );
  },
);

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "trace-dylib-resolution permissions",
  () => {
    cliTest(
      "reports an unreadable dependency as a permission failure",
      async ({ cli }) => {
        const directory = await createTestTempDirectory("rea-dylib-denied-");
        await writeFixtureFiles(directory, {
          tool: machoImage({
            commands: [
              dylibCommand(LC.LOAD_DYLIB, "@loader_path/libsecret.dylib"),
            ],
          }),
          "libsecret.dylib": machoImage({ fileType: FILE_TYPE.dylib }),
        });
        await chmod(join(directory, "libsecret.dylib"), 0o000);
        try {
          const result = await cli.run(
            dylibJsonRequest(join(directory, "tool")),
          );
          expect(result.exitCode).toBe(1);
          expect(result.json).toMatchObject({
            details: {
              reason: "unavailable",
              detail: expect.stringContaining(
                "Permission denied (EACCES) reading libsecret.dylib",
              ),
            },
          });
        } finally {
          await chmod(join(directory, "libsecret.dylib"), 0o644);
        }
      },
    );
  },
);

cliTest(
  "preserves exact architecture labels and each same-named slice's dyld environment",
  async ({ cli }) => {
    for (const [settings, expected] of [
      [[null, null, "DYLD_PRINT_RPATHS=1"], ["DYLD_PRINT_RPATHS=1"]],
      [
        [
          "DYLD_PRINT_LIBRARIES=1",
          "DYLD_PRINT_RPATHS=1",
          "DYLD_PRINT_BINDINGS=1",
        ],
        [
          "DYLD_PRINT_LIBRARIES=1",
          "DYLD_PRINT_RPATHS=1",
          "DYLD_PRINT_BINDINGS=1",
        ],
      ],
    ] as const) {
      const app = await fixtureApp();
      await writeFixtureFiles(app, {
        "Contents/MacOS/App": fatImage([
          ...[
            CPU.arm64e,
            CPU.arm64eX1,
            { type: CPU.arm64.type, subtype: 0x81000002 },
          ].map((cpu, index) => {
            const setting = settings[index];
            return {
              cpu,
              bytes: machoImage({
                cpu,
                commands:
                  setting === null || setting === undefined
                    ? []
                    : [dyldEnvironmentCommand(setting)],
              }),
            };
          }),
          { cpu: CPU.x86_64, bytes: machoImage({ cpu: CPU.x86_64 }) },
        ]),
      });
      const result = await cli.run(
        dylibJsonRequest(
          app,
          "--root",
          "Contents/MacOS/App",
          "--architecture",
          "arm64e",
        ),
      );
      expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
      const trace = dylibResolutionResultSchema.parse(
        parseEvidence(result.json).normalized_result,
      );
      expect(trace.roots.map(({ architecture }) => architecture)).toEqual([
        "arm64e",
        "arm64e.x1",
        "arm64e",
      ]);
      const environments = trace.findings
        .filter(({ kind }) => kind === "dyld-environment-present")
        .map(({ explanation }) =>
          expected.filter((setting) => explanation.includes(setting)),
        );
      expect(environments).toEqual(expected.map((setting) => [setting]));
    }
  },
);

cliTest(
  "preserves the architecture of a thin trace subject",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-dylib-thin-subject-");
    await writeFixtureFiles(directory, {
      tool: machoImage({ cpu: CPU.arm64 }),
    });
    const result = await cli.run(dylibJsonRequest(join(directory, "tool")));
    expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
    expect(parseEvidence(result.json).subject?.identity).toMatchObject({
      format: "mach-o",
      architecture: "arm64",
      selection: null,
    });
  },
);

cliTest(
  "names a universal image without the opened slice as the trace subject",
  async ({ cli }) => {
    const directory = await createTestTempDirectory(
      "rea-dylib-universal-subject-",
    );
    await writeFixtureFiles(directory, {
      tool: fatImage([
        { cpu: CPU.arm64, bytes: machoImage({ cpu: CPU.arm64 }) },
        { cpu: CPU.x86_64, bytes: machoImage({ cpu: CPU.x86_64 }) },
      ]),
    });
    for (const [narrowing, architectures] of [
      [[], ["arm64", "x86_64"]],
      [["--architecture", "x86_64"], ["x86_64"]],
    ] as const) {
      const result = await cli.run(
        dylibJsonRequest(join(directory, "tool"), ...narrowing),
      );
      expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
      const evidence = parseEvidence(result.json);
      expect(
        dylibResolutionResultSchema
          .parse(evidence.normalized_result)
          .roots.map(({ architecture }) => architecture)
          .sort(),
      ).toEqual(architectures);
      expect(evidence.subject?.identity).toMatchObject({
        format: "mach-o-universal",
        architecture: null,
        selection: null,
      });
    }
  },
);

const crowdedApp = async (): Promise<string> => {
  const app = await fixtureApp();
  await withBrokenHelper(app);
  const resources: Record<string, string | Uint8Array> = {};
  for (let index = 0; index < 40; index += 1)
    resources[`Contents/Resources/r${index % 4}/file${index}.dat`] = "x".repeat(
      index % 5,
    );
  for (const index of [0, 1, 2])
    resources[`Contents/Resources/r${index}/tool${index}`] = machoImage({
      commands: [buildVersionCommand(1)],
    });
  resources["Contents/Resources/r3/libextra.dylib"] = machoImage({
    fileType: FILE_TYPE.dylib,
  });
  await writeFixtureFiles(app, resources);
  return app;
};

describe("trace-dylib-resolution root enumeration", () => {
  cliTest(
    "classifies every Mach-O among more files than one batch of magic reads",
    async ({ cli }) => {
      const app = await crowdedApp();
      const result = await cli.run(dylibJsonRequest(app));
      expect(result.exitCode, JSON.stringify(result.json)).toBe(0);
      const trace = dylibResolutionResultSchema.parse(
        (result.json as { normalized_result: unknown }).normalized_result,
      );
      expect(trace.roots.map(({ image }) => image)).toEqual([
        "Contents/Helpers/tool",
        "Contents/MacOS/App",
        "Contents/Resources/r0/tool0",
        "Contents/Resources/r1/tool1",
        "Contents/Resources/r2/tool2",
      ]);
      expect(trace.coverage).toMatchObject({
        status: "partial",
        unparsed_images: ["Contents/Helpers/broken"],
      });
      expect(
        trace.images.find(({ path }) => path === "Contents/Helpers/broken"),
      ).toMatchObject({
        parse_status: "malformed",
        reason: expect.stringContaining("load command"),
        slices: [],
      });
    },
  );

  cliTest.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports an unreadable bundle file found while enumerating roots",
    async ({ cli }) => {
      const app = await crowdedApp();
      const secret = join(app, "Contents/Resources/r2/secret.dat");
      await writeFile(secret, "x");
      await chmod(secret, 0o000);
      try {
        const result = await cli.run(dylibJsonRequest(app));
        expect(result.exitCode).toBe(1);
        expect(result.json).toMatchObject({
          details: {
            reason: "unavailable",
            detail: expect.stringContaining(
              "Permission denied (EACCES) reading Contents/Resources/r2/secret.dat",
            ),
          },
        });
      } finally {
        await chmod(secret, 0o644);
      }
    },
  );
});
