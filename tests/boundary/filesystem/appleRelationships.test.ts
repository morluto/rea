import {
  chmod,
  cp,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { describe, expect, it } from "vitest";

import {
  appleApplicationProjectionResultSchema,
  type AppleApplicationProjectionResult,
} from "../../../src/domain/apple/appleApplication.js";
import { machoSectionCarrier } from "../../../src/artifacts/apple/MachoSectionCarrier.fixture.js";
import {
  AGENT,
  AGENT_PLIST,
  CLIENT_REQUIREMENT,
  FILTER,
  HELPER,
  HELPER_REQUIREMENT,
  HELPER_SECTIONS,
  MENU,
  WORKER,
  appleHelper,
  binaryPlist,
  hostApplicationFiles,
  universalAppleHelper,
  writeHostApplication,
  xmlPlist,
  type HostFiles,
} from "../../fixtures/appleHostApplication.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { CPU_ARM64 } from "../../fixtures/universalMacho.js";
import {
  inventoryApplicationPackage,
  projectAppleApplication,
  requireSuccessfulProjection,
  writeApplicationZip,
} from "../../support/applicationSessionFixture.js";

type Relationship = NonNullable<
  AppleApplicationProjectionResult["relationships"]
>[number];

const project = async (
  inventoried: string,
  artifactPath: string | undefined = inventoried,
  limits: { readonly max_declaration_bytes?: number } = {},
) =>
  appleApplicationProjectionResultSchema.parse(
    requireSuccessfulProjection(
      await projectAppleApplication({
        inventory_evidence: [
          await inventoryApplicationPackage(inventoried, "inspect_artifact"),
        ],
        artifact_path: artifactPath,
        ...limits,
      }),
    ).normalized_result,
  );

const projectHost = async (changes: HostFiles = {}) =>
  project(
    await writeHostApplication(
      await createTestTempDirectory("rea-apple-edges-"),
      changes,
    ),
  );

const edges = <Kind extends Relationship["kind"]>(
  { relationships }: AppleApplicationProjectionResult,
  kind: Kind,
) =>
  (relationships ?? []).filter(
    (edge): edge is Extract<Relationship, { kind: Kind }> => edge.kind === kind,
  );

describe("Apple background relationships", () => {
  it("links an application to everything it declares", async () => {
    const result = await projectHost();
    expect(result.coverage.status).toBe("complete-within-inventory");
    expect(result.relationships).toHaveLength(7);
    expect(
      result.relationships!.map(({ status, problems }) => [status, problems]),
    ).toEqual(Array.from({ length: 7 }, () => ["declared", []]));
    expect(edges(result, "launchd-job")).toEqual([
      expect.objectContaining({
        from_path: ".",
        to_path: AGENT_PLIST,
        domain: "agent",
        label: "com.example.agent",
        bundle_program: "Contents/Resources/agentd",
        program: null,
        program_arguments: null,
        associated_bundle_identifiers: ["com.example.host"],
        program_target: {
          key: "BundleProgram",
          resolution: "inventoried",
          path: "Contents/Resources/agentd",
        },
      }),
    ]);
    expect(edges(result, "mach-service")).toEqual([
      expect.objectContaining({
        from_path: AGENT_PLIST,
        service_name: "com.example.agent.xpc",
        sources: [
          expect.objectContaining({
            path: AGENT_PLIST,
            section: null,
            fields: { service_name: ["MachServices", "com.example.agent.xpc"] },
          }),
        ],
      }),
      expect.objectContaining({
        from_path: HELPER,
        service_name: "com.example.host.helper",
        sources: [
          expect.objectContaining({
            path: HELPER,
            section: {
              name: "__TEXT,__launchd_plist",
              basis: "toolchain-convention",
              architectures: ["arm64"],
            },
          }),
        ],
      }),
    ]);
    expect(edges(result, "xpc-service")).toEqual([
      expect.objectContaining({
        from_path: ".",
        to_path: WORKER,
        service_name: "com.example.host.worker",
        service_type: "Application",
        service_type_documented: true,
        run_loop_type: "dispatch_main",
        join_existing_session: null,
        environment_variable_names: null,
      }),
    ]);
    expect(edges(result, "login-item")).toEqual([
      expect.objectContaining({
        from_path: ".",
        to_path: MENU,
        bundle_identifier: "com.example.host.menu",
      }),
    ]);
    expect(edges(result, "system-extension")).toEqual([
      expect.objectContaining({
        from_path: ".",
        to_path: FILTER,
        bundle_identifier: "com.example.host.filter",
        file_name_check: "matched",
      }),
    ]);
  });

  it("reports both requirements of a privileged helper with their sources", async () => {
    const result = await projectHost();
    const digest = result.components.privileged_helpers[0]!.sha256;
    const section = {
      basis: "toolchain-convention",
      architectures: ["arm64"],
    };
    expect(edges(result, "privileged-helper")).toEqual([
      {
        kind: "privileged-helper",
        from_path: ".",
        to_path: HELPER,
        helper_name: "com.example.host.helper",
        helper_file: "present",
        application_entry: "present",
        helper_requirement: HELPER_REQUIREMENT,
        client_requirements: [CLIENT_REQUIREMENT],
        label: "com.example.host.helper",
        label_check: "matched",
        slices: null,
        status: "declared",
        problems: [],
        malformed_values: [],
        sources: [
          {
            path: "Contents/Info.plist",
            sha256: expect.any(String),
            section: null,
            fields: {
              helper_requirement: [
                "SMPrivilegedExecutables",
                "com.example.host.helper",
              ],
            },
          },
          {
            path: HELPER,
            sha256: digest,
            section: { name: "__TEXT,__info_plist", ...section },
            fields: { client_requirements: ["SMAuthorizedClients"] },
          },
          {
            path: HELPER,
            sha256: digest,
            section: { name: "__TEXT,__launchd_plist", ...section },
            fields: { label: ["Label"] },
          },
        ],
      },
    ]);
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("not observed launchd state"),
        expect.stringContaining("syntax was not checked"),
        expect.stringContaining("toolchain convention"),
      ]),
    );
  });

  it.each([
    [
      "missing",
      { ...AGENT, BundleProgram: "Contents/Resources/missing" },
      ["BundleProgram", "missing", "Contents/Resources/missing"],
    ],
    [
      "absolute Program",
      { Label: "com.example.agent", Program: "/usr/local/libexec/agentd" },
      ["Program", "outside-inventory", "/usr/local/libexec/agentd"],
    ],
    [
      "absolute ProgramArguments",
      { Label: "com.example.agent", ProgramArguments: ["/bin/sh", "-c", "a"] },
      ["ProgramArguments", "outside-inventory", "/bin/sh"],
    ],
    [
      "relative Program",
      { Label: "com.example.agent", Program: "agentd" },
      ["Program", "unknown", "agentd"],
    ],
    [
      "BundleProgram leaving the bundle",
      { Label: "com.example.agent", BundleProgram: "../agentd" },
      ["BundleProgram", "outside-inventory", "../agentd"],
    ],
  ])("resolves the program of a job: %s", async (_name, plist, expected) => {
    const result = await projectHost({ [AGENT_PLIST]: xmlPlist(plist) });
    const [job] = edges(result, "launchd-job");
    const { key, resolution, path } = job!.program_target!;
    expect([key, resolution, path]).toEqual(expected);
    expect(job!.status).toBe("declared");
  });

  it("reports an undocumented service type as declared", async () => {
    const [service] = edges(
      await projectHost({
        [`${WORKER}/Contents/Info.plist`]: xmlPlist({
          CFBundleIdentifier: "com.example.host.worker",
          XPCService: {
            ServiceType: "User",
            JoinExistingSession: true,
            EnvironmentVariables: { TOKEN: "value", A: "b" },
          },
        }),
      }),
      "xpc-service",
    );
    expect(service).toMatchObject({
      status: "declared",
      service_type: "User",
      service_type_documented: false,
      join_existing_session: true,
      environment_variable_names: ["A", "TOKEN"],
    });
    expect(JSON.stringify(service)).not.toContain('"value"');
  });

  it("reports a renamed helper and the entry it no longer satisfies", async () => {
    const renamed = `${dirname(HELPER)}/com.example.other`;
    const result = await projectHost({
      [HELPER]: null,
      [renamed]: appleHelper(HELPER_SECTIONS),
    });
    expect(edges(result, "privileged-helper")).toEqual([
      expect.objectContaining({
        helper_name: "com.example.host.helper",
        to_path: null,
        helper_file: "missing",
        application_entry: "present",
        helper_requirement: HELPER_REQUIREMENT,
        label_check: "unknown",
      }),
      expect.objectContaining({
        helper_name: "com.example.other",
        to_path: renamed,
        helper_file: "present",
        application_entry: "missing",
        helper_requirement: null,
        label: "com.example.host.helper",
        label_check: "mismatched",
      }),
    ]);
  });

  it("leaves the label check unknown without an embedded launchd plist", async () => {
    const result = await projectHost({
      [HELPER]: appleHelper({ info: HELPER_SECTIONS.info }),
    });
    expect(edges(result, "privileged-helper")).toEqual([
      expect.objectContaining({
        label: null,
        label_check: "unknown",
        client_requirements: [CLIENT_REQUIREMENT],
        problems: [`${HELPER} (arm64) has no __TEXT,__launchd_plist section.`],
      }),
    ]);
  });

  it("reads an embedded plist whose last byte is zero", async () => {
    const result = await projectHost({
      [HELPER]: appleHelper({
        ...HELPER_SECTIONS,
        launchd: Buffer.from(
          `\ufeff${xmlPlist(HELPER_SECTIONS.launchd).replace("UTF-8", "UTF-16").trimEnd()}`,
          "utf16le",
        ),
      }),
    });
    expect(edges(result, "privileged-helper")).toEqual([
      expect.objectContaining({ status: "declared", label_check: "matched" }),
    ]);
  });

  it("does not call a helper missing when the inventory could not read it", async () => {
    const path = join(
      await createTestTempDirectory("rea-apple-edges-"),
      "Host.zip",
    );
    const writer = new ZipWriter(new Uint8ArrayWriter());
    for (const [name, content] of Object.entries(hostApplicationFiles()))
      await writer.add(
        `Host.app/${name}`,
        new Uint8ArrayReader(Buffer.from(content)),
        name === HELPER ? { password: "fixture-only" } : {},
      );
    await writeFile(path, await writer.close());
    expect(edges(await project(path), "privileged-helper")).toEqual([
      expect.objectContaining({
        to_path: `Host.app/${HELPER}`,
        helper_file: "present",
        application_entry: "present",
        helper_requirement: HELPER_REQUIREMENT,
        label_check: "unknown",
        status: "unknown",
        problems: [
          `Host.app/${HELPER}: The inventory could not read this file.`,
        ],
      }),
    ]);
  });

  it("describes a universal helper as a whole only when its slices agree", async () => {
    const agreeing = await projectHost({
      [HELPER]: universalAppleHelper(HELPER_SECTIONS, HELPER_SECTIONS),
    });
    const [whole] = edges(agreeing, "privileged-helper");
    expect(whole).toMatchObject({ label_check: "matched", slices: null });
    expect(whole!.sources[1]!.section!.architectures).toEqual([
      "x86_64",
      "arm64",
    ]);
    const differing = await projectHost({
      [HELPER]: universalAppleHelper(HELPER_SECTIONS, {
        ...HELPER_SECTIONS,
        launchd: { Label: "com.example.changed" },
      }),
    });
    expect(edges(differing, "privileged-helper")).toEqual([
      expect.objectContaining({
        label: null,
        label_check: "unknown",
        client_requirements: null,
        slices: [
          {
            architecture: "x86_64",
            label: "com.example.host.helper",
            client_requirements: [CLIENT_REQUIREMENT],
            mach_services: ["com.example.host.helper"],
          },
          {
            architecture: "arm64",
            label: "com.example.changed",
            client_requirements: [CLIENT_REQUIREMENT],
            mach_services: null,
          },
        ],
      }),
    ]);
  });

  it("compares the file name of a system extension with its identifier", async () => {
    const info = `${FILTER}/Contents/Info.plist`;
    const renamed = `${dirname(FILTER)}/filter.systemextension`;
    const result = await projectHost({
      [info]: null,
      [`${renamed}/Contents/Info.plist`]: hostApplicationFiles()[info]!,
    });
    expect(edges(result, "system-extension")).toEqual([
      expect.objectContaining({
        to_path: renamed,
        bundle_identifier: "com.example.host.filter",
        file_name_check: "mismatched",
      }),
    ]);
  });

  it("marks an undecodable plist and still reports the other edges", async () => {
    const result = await projectHost({ [AGENT_PLIST]: "<plist><dict>" });
    const [job] = edges(result, "launchd-job");
    expect(job).toMatchObject({
      status: "malformed",
      domain: "agent",
      label: null,
      program_target: null,
    });
    expect(result.coverage.status).toBe("partial");
    expect(result.limitations).toContainEqual(
      expect.stringContaining(AGENT_PLIST),
    );
    expect(
      result.relationships!.filter(({ status }) => status === "declared"),
    ).toHaveLength(5);
  });

  it.each([
    ["XML", "<plist><data>AAAA</data></plist>"],
    ["binary", binaryPlist(Buffer.from("abc") as never)],
  ])("marks a %s plist whose root is data as malformed", async (_, bytes) => {
    const result = await projectHost({ [AGENT_PLIST]: bytes });
    expect(edges(result, "launchd-job")[0]).toMatchObject({
      status: "malformed",
      label: null,
    });
    expect(result.coverage.status).toBe("partial");
    expect(result.limitations).toContainEqual(
      expect.stringContaining("not a dictionary"),
    );
  });

  it("keeps the raw value of a key with the wrong type", async () => {
    const result = await projectHost({
      [AGENT_PLIST]: xmlPlist({ ...AGENT, Label: 7 }),
    });
    const [job] = edges(result, "launchd-job");
    expect(job).toMatchObject({
      status: "malformed",
      label: null,
      bundle_program: AGENT.BundleProgram,
      malformed_values: [{ path: AGENT_PLIST, key_path: ["Label"], value: 7 }],
    });
    expect(result.coverage.status).toBe("partial");
  });

  it("reads the same relationships from binary property lists", async () => {
    const info = {
      CFBundleIdentifier: "com.example.host",
      SMPrivilegedExecutables: {
        "com.example.host.helper": HELPER_REQUIREMENT,
      },
    };
    const worker = {
      CFBundleIdentifier: "com.example.host.worker",
      XPCService: {
        ServiceType: "Application",
        EnvironmentVariables: { MODE: "a" },
      },
    };
    const values = (encode: (value: typeof info) => string | Buffer) =>
      projectHost({
        "Contents/Info.plist": encode(info),
        [AGENT_PLIST]: encode(AGENT as never),
        [`${WORKER}/Contents/Info.plist`]: encode(worker as never),
        [HELPER]: appleHelper({
          info: Buffer.from(encode(HELPER_SECTIONS.info as never)),
          launchd: Buffer.from(encode(HELPER_SECTIONS.launchd as never)),
        }),
      });
    const withoutDigests = (result: AppleApplicationProjectionResult) =>
      JSON.stringify(result.relationships).replaceAll(
        /"sha256":"[0-9a-f]+"/gu,
        "",
      );
    const binary = await values(binaryPlist);
    expect(binary.coverage.status).toBe("complete-within-inventory");
    expect(withoutDigests(binary)).toBe(withoutDigests(await values(xmlPlist)));
    expect(edges(binary, "xpc-service")).toMatchObject([
      { status: "declared", environment_variable_names: ["MODE"] },
    ]);
  });

  it("names the parameter that stopped a read", async () => {
    const application = await writeHostApplication(
      await createTestTempDirectory("rea-apple-edges-"),
      {
        [HELPER]: Buffer.concat([
          appleHelper(HELPER_SECTIONS),
          Buffer.alloc(4096),
        ]),
      },
    );
    const result = await project(application, application, {
      max_declaration_bytes: 4096,
    });
    expect(edges(result, "privileged-helper")).toMatchObject([
      {
        status: "unknown",
        problems: [
          `${HELPER}: The file is larger than max_declaration_bytes (4096). Raise it on the next call, up to 1073741824.`,
        ],
      },
    ]);
    expect(edges(result, "launchd-job")).toMatchObject([
      { status: "declared" },
    ]);
    expect(result.coverage.status).toBe("partial");
  });

  it("does not read the parts of a data value as names", async () => {
    const data = Buffer.from("a");
    const result = await projectHost({
      "Contents/Info.plist": xmlPlist({ SMPrivilegedExecutables: data }),
      [AGENT_PLIST]: xmlPlist({ ...AGENT, MachServices: data }),
      [`${WORKER}/Contents/Info.plist`]: xmlPlist({
        CFBundleIdentifier: "com.example.host.worker",
        XPCService: data,
      }),
    });
    const value = { $plist_type: "data", base64: "YQ==" };
    expect(edges(result, "launchd-job")).toMatchObject([
      {
        status: "malformed",
        malformed_values: [{ key_path: ["MachServices"], value }],
      },
    ]);
    expect(edges(result, "xpc-service")).toMatchObject([
      {
        status: "malformed",
        malformed_values: [{ key_path: ["XPCService"], value }],
      },
    ]);
    expect(
      edges(result, "mach-service").map(({ service_name: name }) => name),
    ).toEqual(["com.example.host.helper"]);
    expect(
      edges(result, "privileged-helper").map(({ helper_name: name }) => name),
    ).toEqual(["com.example.host.helper"]);
    expect(result.limitations).toContain(
      "Contents/Info.plist: SMPrivilegedExecutables has the wrong type.",
    );
  });

  it("reads the identifier of a login item without a Contents directory", async () => {
    const result = await projectHost({
      [`${MENU}/Contents/Info.plist`]: null,
      [`${MENU}/Info.plist`]: xmlPlist({
        CFBundleIdentifier: "com.example.host.menu",
      }),
    });
    expect(edges(result, "login-item")).toMatchObject([
      { status: "declared", bundle_identifier: "com.example.host.menu" },
    ]);
    expect(result.coverage.status).toBe("complete-within-inventory");
  });

  it("reports a helper section that occurs many times", async () => {
    const empty = Buffer.alloc(0);
    const result = await projectHost({
      [HELPER]: machoSectionCarrier(
        Array.from({ length: 60_000 }, () => empty),
        {
          wide: true,
          little: true,
          cpuType: CPU_ARM64,
          segmentName: "__TEXT",
          sectionName: "__info_plist",
          maxProtection: 5,
          initialProtection: 5,
        },
      ),
    });
    expect(edges(result, "privileged-helper")).toMatchObject([
      {
        status: "malformed",
        problems: expect.arrayContaining([
          expect.stringContaining("occurs more than once"),
        ]),
      },
    ]);
  });

  it("reports unreadable helper entries when there is no helper file", async () => {
    const result = await projectHost({
      "Contents/Info.plist": xmlPlist({ SMPrivilegedExecutables: "wrong" }),
      [HELPER]: null,
    });
    expect(edges(result, "privileged-helper")).toEqual([]);
    expect(result.coverage.status).toBe("partial");
    expect(result.limitations).toContain(
      "Contents/Info.plist: SMPrivilegedExecutables has the wrong type.",
    );
  });

  it("does not change an application without such parts", async () => {
    const none = {
      [AGENT_PLIST]: null,
      [HELPER]: null,
      [`${WORKER}/Contents/Info.plist`]: null,
      [`${MENU}/Contents/Info.plist`]: null,
      [`${FILTER}/Contents/Info.plist`]: null,
      "Contents/Info.plist": xmlPlist({ CFBundleIdentifier: "com.example" }),
    };
    const application = await writeHostApplication(
      await createTestTempDirectory("rea-apple-edges-"),
      none,
    );
    const inventory = await inventoryApplicationPackage(
      application,
      "inspect_artifact",
    );
    const [without, read] = await Promise.all(
      [undefined, application].map(async (path) =>
        appleApplicationProjectionResultSchema.parse(
          requireSuccessfulProjection(
            await projectAppleApplication({
              inventory_evidence: [inventory],
              ...(path === undefined ? {} : { artifact_path: path }),
            }),
          ).normalized_result,
        ),
      ),
    );
    expect(without!.relationships).toBeNull();
    expect(without!.limitations).toContainEqual(
      expect.stringContaining("Pass artifact_path"),
    );
    expect(read!.relationships).toEqual([]);
    expect(read!.coverage).toEqual(without!.coverage);
    expect(read!.limitations).toEqual(
      without!.limitations.filter((text) => !text.includes("artifact_path")),
    );
  });

  it("does not use files that changed after the inventory", async () => {
    const application = await writeHostApplication(
      await createTestTempDirectory("rea-apple-edges-"),
    );
    const inventory = await inventoryApplicationPackage(
      application,
      "inspect_artifact",
    );
    await writeFile(
      join(application, AGENT_PLIST),
      xmlPlist({ ...AGENT, Label: "com.example.changed" }),
    );
    await rename(
      join(application, HELPER),
      join(application, "Contents/Resources/moved"),
    );
    const result = appleApplicationProjectionResultSchema.parse(
      requireSuccessfulProjection(
        await projectAppleApplication({
          inventory_evidence: [inventory],
          artifact_path: application,
        }),
      ).normalized_result,
    );
    expect(edges(result, "launchd-job")).toEqual([
      expect.objectContaining({
        status: "unknown",
        label: null,
        problems: [
          `${AGENT_PLIST}: The file in artifact_path does not match the inventoried SHA-256.`,
        ],
      }),
    ]);
    expect(edges(result, "privileged-helper")).toEqual([
      expect.objectContaining({
        status: "unknown",
        helper_requirement: HELPER_REQUIREMENT,
        client_requirements: null,
        problems: [`${HELPER}: artifact_path has no file at this path.`],
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain("com.example.changed");
    expect(result.coverage.status).toBe("partial");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "distinguishes an unreadable declaration directory from a missing file",
    async () => {
      const application = await writeHostApplication(
        await createTestTempDirectory("rea-apple-edges-"),
      );
      const inventory = await inventoryApplicationPackage(
        application,
        "inspect_artifact",
      );
      const agentDirectory = dirname(join(application, AGENT_PLIST));
      await rename(
        join(application, HELPER),
        join(application, "Contents/Resources/moved-helper"),
      );
      await chmod(agentDirectory, 0o000);
      try {
        const result = appleApplicationProjectionResultSchema.parse(
          requireSuccessfulProjection(
            await projectAppleApplication({
              inventory_evidence: [inventory],
              artifact_path: application,
            }),
          ).normalized_result,
        );
        expect(edges(result, "launchd-job")).toEqual([
          expect.objectContaining({
            status: "unknown",
            label: null,
            problems: [
              `${AGENT_PLIST}: The directory at Contents/Library/LaunchAgents in artifact_path could not be inspected.`,
            ],
          }),
        ]);
        expect(edges(result, "privileged-helper")).toEqual([
          expect.objectContaining({
            status: "unknown",
            problems: [`${HELPER}: artifact_path has no file at this path.`],
          }),
        ]);
        expect(edges(result, "xpc-service")).toEqual([
          expect.objectContaining({ status: "declared" }),
        ]);
        expect(result.coverage.status).toBe("partial");
      } finally {
        await chmod(agentDirectory, 0o700);
      }
    },
  );

  it("reads the same relationships from a ZIP", async () => {
    const files = hostApplicationFiles();
    const zip = await writeApplicationZip(
      "rea-apple-edges-",
      "Host.zip",
      Object.entries(files).map(([path, content]) => ({
        path: `Host.app/${path}`,
        content,
      })),
    );
    const { relationships } = await project(zip);
    const directory = await projectHost();
    const relative = JSON.parse(
      JSON.stringify(relationships)
        .replaceAll('"Host.app/', '"')
        .replaceAll('"Host.app"', '"."'),
    );
    expect(relative).toEqual(directory.relationships);
  });

  it("keeps a job inside its bundle when a ZIP has a sibling file", async () => {
    const files = hostApplicationFiles({
      [AGENT_PLIST]: xmlPlist({ ...AGENT, BundleProgram: "../agentd" }),
    });
    const zip = await writeApplicationZip("rea-apple-edges-", "Host.zip", [
      ...Object.entries(files).map(([path, content]) => ({
        path: `Host.app/${path}`,
        content,
      })),
      { path: "agentd", content: "sibling" },
    ]);
    const [job] = edges(await project(zip), "launchd-job");
    expect(job!.program_target).toEqual({
      key: "BundleProgram",
      resolution: "outside-inventory",
      path: "../agentd",
    });
  });

  it("reads declarations from a ZIP whose other files expand past the allowance", async () => {
    const zip = await writeApplicationZip("rea-apple-edges-", "Host.zip", [
      ...Object.entries(hostApplicationFiles()).map(([path, content]) => ({
        path: `Host.app/${path}`,
        content,
      })),
      { path: "Host.app/Contents/Resources/large", content: "large" },
    ]);
    const bytes = await readFile(zip);
    const central = bytes.lastIndexOf(Buffer.from("PK\u0001\u0002"));
    bytes.writeUInt32LE(0xffff_fff0, central + 24);
    const large = join(dirname(zip), "Large.zip");
    await writeFile(large, bytes);
    expect((await project(zip, large)).relationships).toEqual(
      (await project(zip)).relationships,
    );
  });

  it.skipIf(process.platform === "win32")(
    "reports a program behind a symlink without following it",
    async () => {
      const application = await writeHostApplication(
        await createTestTempDirectory("rea-apple-edges-"),
        { "Contents/Resources/agentd": null, "Contents/Resources/other": "" },
      );
      await symlink(
        "../MacOS/Host",
        join(application, "Contents/Resources/agentd"),
      );
      const [job] = edges(await project(application), "launchd-job");
      expect(job!.program_target).toEqual({
        key: "BundleProgram",
        resolution: "symlink",
        path: "Contents/Resources/agentd",
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not step back out of a symlink in a program path",
    async () => {
      const program = "Contents/Resources/link/../agentd";
      const application = await writeHostApplication(
        await createTestTempDirectory("rea-apple-edges-"),
        {
          [AGENT_PLIST]: xmlPlist({ Label: "a", BundleProgram: program }),
          "Contents/Resources/agentd": "",
        },
      );
      await symlink(
        "/usr/libexec",
        join(application, "Contents/Resources/link"),
      );
      const [job] = edges(await project(application), "launchd-job");
      expect(job!.program_target).toEqual({
        key: "BundleProgram",
        resolution: "symlink",
        path: program,
      });
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["the helper", HELPER, "../../../Resources/helper"],
    ["its directory", dirname(HELPER), "../Resources"],
  ])(
    "does not call a helper missing when %s is a symlink",
    async (_name, path, target) => {
      const application = await writeHostApplication(
        await createTestTempDirectory("rea-apple-edges-"),
        { [HELPER]: null, "Contents/Resources/helper": "" },
      );
      await mkdir(dirname(join(application, path)), { recursive: true });
      await symlink(target, join(application, path));
      const result = await project(application);
      expect(edges(result, "privileged-helper")).toMatchObject([
        {
          status: "unknown",
          helper_file: "unknown",
          problems: [expect.stringContaining(`${path} is a symbolic link`)],
        },
      ]);
      expect(result.coverage.status).toBe("partial");
    },
  );

  it("reads a copy of the application at another path", async () => {
    const application = await writeHostApplication(
      await createTestTempDirectory("rea-apple-edges-"),
    );
    const copy = join(
      await createTestTempDirectory("rea-apple-copy-"),
      "B.app",
    );
    await cp(application, copy, { recursive: true });
    const result = await project(application, copy);
    expect(result.relationships).toEqual(
      (await project(application)).relationships,
    );
  });
});
