import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";

import {
  tlv,
  zipWith,
} from "../../../tests/fixtures/apkSignature/v1SignatureBlock.js";
import {
  APP_ENTITLEMENTS,
  cmsMessage,
  derEntitlements,
  derProfilePayload,
  detachedCmsMessage,
  INFO_PLIST,
  plist,
  PROFILE_CERTIFICATE_SHA256,
  profilePlist,
  profileWithDer,
  signedMacho,
  unsupportedCmsType,
} from "../../../tests/fixtures/provisioningProfile.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { universalMacho } from "../../../tests/fixtures/universalMacho.js";
import { createProvisioningProfileService } from "../../composition/binaryDiagnostics/provisioningProfile.js";
import {
  PROVISIONING_PROFILE_BUDGETS,
  provisioningProfileReportSchema,
} from "../../domain/apple/provisioningProfile.js";

const inspect = async (input: Readonly<Record<string, unknown>>) => {
  const service = createProvisioningProfileService();
  try {
    return await service.inspect(input);
  } finally {
    await service.close();
  }
};

const reportOf = async (input: Readonly<Record<string, unknown>>) => {
  const result = await inspect(input);
  if (!result.ok) throw result.error;
  return provisioningProfileReportSchema.parse(result.value.normalized_result);
};

const failureOf = async (input: Readonly<Record<string, unknown>>) => {
  const result = await inspect(input);
  if (result.ok) throw new Error("Expected a refusal");
  return result.error;
};

const files = async (
  contents: Readonly<Record<string, Uint8Array | string>>,
): Promise<string> => {
  const root = await createTestTempDirectory("rea-provisioning-");
  for (const [name, bytes] of Object.entries(contents)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    await chmod(path, 0o755);
  }
  return root;
};

const profileFile = async (bytes: Uint8Array): Promise<string> =>
  join(await files({ "a.mobileprovision": bytes }), "a.mobileprovision");

const macApp = (
  executable: Uint8Array,
  profile: Uint8Array | null = cmsMessage(profilePlist()),
) =>
  files({
    "Fixture.app/Contents/Info.plist": INFO_PLIST,
    "Fixture.app/Contents/MacOS/Fixture": executable,
    ...(profile === null
      ? {}
      : { "Fixture.app/Contents/embedded.provisionprofile": profile }),
  }).then((root) => join(root, "Fixture.app"));

describe("profile files", () => {
  it("decodes a signed profile and keeps undocumented and undecodable entries", async () => {
    const report = await reportOf({
      path: await profileFile(
        cmsMessage(profilePlist({ certificate: "AAAA" })),
      ),
    });
    expect(report).toMatchObject({
      selection: "profile",
      bundle: null,
      entitlement_comparison: null,
      profile: {
        cms: {
          signers: [
            {
              identified_by: "issuer-and-serial",
              certificate: { subject: "CN=REA Test Signer\nO=REA\nC=PT" },
            },
          ],
        },
        distribution: {
          kind: "development-or-ad-hoc",
          basis: ["ProvisionedDevices"],
        },
        expiration: { date: "2030-01-01T00:00:00Z" },
        provisioned_devices: { count: 1 },
        developer_certificates: [{ status: "undecodable", bytes: 3 }],
        der_profile: { status: "absent" },
        undocumented_keys: {
          Name: "REA Fixture Profile",
          TeamIdentifier: ["ABCDE12345"],
        },
      },
    });
    expect(report.profile?.expiration.expired).toBe(
      Date.parse(report.observed_at) >= Date.parse("2030-01-01T00:00:00Z"),
    );
  });

  it.each([
    [
      "<key>ProvisionsAllDevices</key><true/>",
      { kind: "developer-id-or-enterprise", basis: ["ProvisionsAllDevices"] },
    ],
    ["", { kind: "consistent-with-app-store", basis: [] }],
    [
      "<key>ProvisionsAllDevices</key><true/><key>ProvisionedDevices</key><array/>",
      {
        kind: "unknown",
        basis: ["ProvisionsAllDevices", "ProvisionedDevices"],
      },
    ],
    [
      "<key>ProvisionsAllDevices</key><false/>",
      { kind: "unknown", basis: ["ProvisionsAllDevices"] },
    ],
    [
      "<key>ProvisionedDevices</key><array><integer>7</integer></array>",
      { kind: "unknown", basis: ["ProvisionedDevices"] },
    ],
  ])("classifies %j", async (devices, distribution) => {
    const report = await reportOf({
      path: await profileFile(cmsMessage(profilePlist({ devices }))),
    });
    expect(report.profile?.distribution).toEqual(distribution);
  });

  it("compares DER-Encoded-Profile with the property list by certificate digest", async () => {
    const matching = await reportOf({
      path: await profileFile(
        profileWithDer(
          derProfilePayload({ ProfileDistributionType: "DIRECT" }),
        ),
      ),
    });
    expect(matching.profile?.der_profile).toMatchObject({
      status: "decoded",
      differing_keys: [],
      only_in_plist: [],
      only_in_der: { ProfileDistributionType: "DIRECT" },
    });
    expect(matching.profile?.developer_certificates).toMatchObject([
      { status: "decoded", sha256_fingerprint: PROFILE_CERTIFICATE_SHA256 },
    ]);

    const differing = await reportOf({
      path: await profileFile(
        profileWithDer(
          derProfilePayload({
            Name: "Other",
            DeveloperCertificates: [new Uint8Array(32)],
          }),
        ),
      ),
    });
    expect(differing.profile?.der_profile).toMatchObject({
      differing_keys: ["Name", "DeveloperCertificates"],
    });
  });

  it("reports unknown distribution when the two forms disagree", async () => {
    const report = await reportOf({
      path: await profileFile(
        profileWithDer(
          derProfilePayload({
            ProvisionedDevices: { raw: tlv(0x30) },
            ProvisionsAllDevices: true,
          }),
        ),
      ),
    });
    expect(report.profile?.distribution.kind).toBe("unknown");
    expect(report.limitations.join()).toContain("distribution is unknown");
  });

  it("names documented keys that are missing", async () => {
    const report = await reportOf({
      path: await profileFile(
        cmsMessage(plist("<key>Name</key><string>Bare</string>")),
      ),
    });
    expect(report.profile).toMatchObject({
      expiration: { date: null, expired: null },
      entitlements: null,
      developer_certificates: [],
    });
    expect(report.limitations.join()).toContain(
      "ExpirationDate, DeveloperCertificates, Entitlements",
    );
  });

  it.each([
    ["text", Buffer.from("hello"), "unrecognized", /not a CMS signed-data/u],
    [
      "a bare property list",
      Buffer.from(profilePlist()),
      "unrecognized",
      /without the CMS signature/u,
    ],
    [
      "a cut message",
      cmsMessage(profilePlist()).subarray(0, 700),
      "truncated",
      /the file has 700/u,
    ],
    ["a detached message", detachedCmsMessage(), "malformed", /no attached/u],
    ["another CMS type", unsupportedCmsType(), "malformed", /not SignedData/u],
    [
      "a payload that is not a property list",
      cmsMessage("hello"),
      "malformed",
      /not a property list/u,
    ],
  ])("refuses %s", async (_name, bytes, kind, message) => {
    const failure = await failureOf({ path: await profileFile(bytes) });
    expect(failure).toMatchObject({ failure: { kind } });
    expect(failure.message).toMatch(message);
  });

  it("names the decoder allowance a profile exhausts", async () => {
    const failure = await failureOf({
      path: await profileFile(
        cmsMessage(
          profilePlist({
            extra: `<key>Big</key><array>${"<true/>".repeat(140_000)}</array>`,
          }),
        ),
      ),
      max_profile_bytes: 16 * 1024 * 1024,
    });
    expect(failure).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      retryable: false,
      fixedAllowance: { limit: 64 * 1024 * 1024 },
    });
  });

  it("allows a retry at the maximum profile size", async () => {
    const { maximum } = PROVISIONING_PROFILE_BUDGETS.max_profile_bytes;
    const path = await profileFile(new Uint8Array(maximum));
    expect(await failureOf({ path })).toMatchObject({
      limit: { parameter: "max_profile_bytes", required_value: maximum },
    });
  });

  it.each(["standalone", "IPA"])(
    "reports a fixed ceiling for an oversized %s profile",
    async (kind) => {
      const { maximum } = PROVISIONING_PROFILE_BUDGETS.max_profile_bytes;
      const data = new Uint8Array(maximum + 1);
      const path =
        kind === "standalone"
          ? await profileFile(data)
          : join(
              await files({
                "large.ipa": await zipWith([
                  { name: "Payload/Fixture.app/Info.plist", data: INFO_PLIST },
                  {
                    name: "Payload/Fixture.app/embedded.mobileprovision",
                    data,
                  },
                ]),
              }),
              "large.ipa",
            );
      const failure = await failureOf({ path });
      expect(failure).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        retryable: false,
        reportedLimits: {
          boundary: "max_profile_bytes",
          required: maximum + 1,
        },
        fixedAllowance: { limit: maximum, unit: "bytes" },
      });
      expect(failure.limit).toBeUndefined();
    },
  );

  it("reports the budget a larger profile needs", async () => {
    const bytes = cmsMessage(profilePlist());
    expect(
      await failureOf({
        path: await profileFile(bytes),
        max_profile_bytes: 100,
      }),
    ).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_profile_bytes", required_value: bytes.length },
    });
  });
});

describe("app bundles", () => {
  it("compares signed entitlements with the allowlist", async () => {
    const path = await macApp(signedMacho({ xml: APP_ENTITLEMENTS }));
    const report = await reportOf({ path });
    expect(report.selection).toBe("bundle");
    expect(report.artifact.path).toBe(report.bundle?.executable);
    expect(report.bundle?.platform).toBe("macos");
    expect(report.entitlement_comparison).toMatchObject({
      status: "compared",
      allowlist_source: "plist",
      slices: [{ architecture: "arm64", status: "read", source: "xml" }],
      claims: [
        { key: "com.apple.application-identifier", result: "exact" },
        {
          key: "keychain-access-groups",
          result: "wildcard",
          patterns: ["ABCDE12345.*"],
        },
        {
          key: "com.apple.developer.associated-domains",
          result: "not-in-allowlist",
        },
      ],
      unused: ["com.apple.security.get-task-allow"],
    });
    expect(report.limitations.join()).toContain("not proof that the app fails");
  });

  it("reports an absent profile and still reads the signed entitlements", async () => {
    const report = await reportOf({
      path: await macApp(signedMacho({ xml: APP_ENTITLEMENTS }), null),
    });
    expect(report.profile).toBeNull();
    expect(report.entitlement_comparison).toMatchObject({
      status: "unknown",
      reason: expect.stringContaining("no embedded profile"),
      signed: {
        "com.apple.application-identifier": "ABCDE12345.com.example.fixture",
      },
    });
  });

  it("prefers DER entitlements and reports whether the forms agree", async () => {
    const same = {
      "com.apple.application-identifier": "ABCDE12345.com.example.fixture",
      "keychain-access-groups": ["ABCDE12345.shared"],
      "com.apple.developer.associated-domains": ["applinks:example.com"],
    };
    const agreeing = await reportOf({
      path: await macApp(
        signedMacho({ xml: APP_ENTITLEMENTS, der: derEntitlements(same) }),
      ),
    });
    expect(agreeing.entitlement_comparison?.slices).toMatchObject([
      { source: "der", forms_agree: true },
    ]);
    const differing = await reportOf({
      path: await macApp(
        signedMacho({
          xml: APP_ENTITLEMENTS,
          der: derEntitlements({ hidden: true }),
        }),
      ),
    });
    expect(differing.entitlement_comparison).toMatchObject({
      slices: [{ source: "der", forms_agree: false }],
      claims: [{ key: "hidden", result: "not-in-allowlist" }],
    });
  });

  it.each([
    ["unsigned", signedMacho({ signed: false }), /not signed/u],
    [
      "damaged",
      signedMacho({ xml: APP_ENTITLEMENTS, signatureMagic: 1 }),
      /not an embedded signature/u,
    ],
    [
      "cut",
      signedMacho({
        xml: APP_ENTITLEMENTS,
        declaredSignatureBytes: 0x10_0000,
      }),
      /extends beyond its slice/u,
    ],
    [
      "missing an entitlement value",
      signedMacho({ xml: plist("<key>hidden</key>") }),
      /Missing value for key/u,
    ],
    ["not Mach-O", Buffer.from("#!/bin/sh\n"), /not a Mach-O/u],
    [
      "mixed",
      universalMacho([
        {
          bytes: signedMacho({ xml: APP_ENTITLEMENTS }),
          cpuType: 0x0100000c,
          cpuSubtype: 0,
        },
        {
          bytes: signedMacho({ cpuType: 0x01000007 }),
          cpuType: 0x01000007,
          cpuSubtype: 0,
        },
      ]).bytes,
      /not signed with the same entitlements/u,
    ],
  ])(
    "keeps the profile when the signature is %s",
    async (_name, executable, reason) => {
      const report = await reportOf({ path: await macApp(executable) });
      expect(report.profile?.path).toContain("embedded.provisionprofile");
      expect(report.entitlement_comparison).toMatchObject({
        status: "unknown",
        reason: expect.stringMatching(reason),
        claims: [],
      });
    },
  );

  it("shows what each architecture claims when they differ", async () => {
    const report = await reportOf({
      path: await macApp(
        universalMacho([
          {
            bytes: signedMacho({ xml: APP_ENTITLEMENTS }),
            cpuType: 0x0100000c,
            cpuSubtype: 0,
          },
          {
            bytes: signedMacho({
              der: derEntitlements({ hidden: true }),
              cpuType: 0x01000007,
            }),
            cpuType: 0x01000007,
            cpuSubtype: 0,
          },
        ]).bytes,
      ),
    });
    expect(report.entitlement_comparison).toMatchObject({
      status: "unknown",
      signed: null,
      slices: [
        {
          architecture: "arm64",
          entitlements: { "keychain-access-groups": ["ABCDE12345.shared"] },
        },
        { architecture: "x86_64", entitlements: { hidden: true } },
      ],
    });
  });

  it("refuses a slice whose header is for another architecture", async () => {
    const { bytes } = universalMacho([
      {
        bytes: signedMacho({ xml: APP_ENTITLEMENTS }),
        cpuType: 0x0100000c,
        cpuSubtype: 0,
        tableCpuType: 0x01000007,
      },
    ]);
    const report = await reportOf({ path: await macApp(bytes) });
    expect(report.entitlement_comparison).toMatchObject({
      status: "unknown",
      slices: [
        {
          architecture: "x86_64",
          status: "unreadable",
          reason: expect.stringContaining("disagrees with its Mach-O header"),
        },
      ],
    });
  });

  it("does not settle a comparison on a key that is declared twice", async () => {
    const repeated = plist("<key>hidden</key><false/><key>hidden</key><true/>");
    const signedTwice = await reportOf({
      path: await macApp(signedMacho({ xml: repeated })),
    });
    expect(signedTwice.entitlement_comparison).toMatchObject({
      status: "unknown",
      reason: expect.stringContaining("more than once"),
      signed: { hidden: true },
      claims: [],
      slices: [{ status: "read", reason: expect.stringContaining('"hidden"') }],
    });
    const withDer = await reportOf({
      path: await macApp(
        signedMacho({ xml: repeated, der: derEntitlements({ hidden: true }) }),
      ),
    });
    expect(withDer.entitlement_comparison).toMatchObject({
      status: "compared",
      slices: [{ source: "der", forms_agree: null }],
      claims: [{ key: "hidden", result: "not-in-allowlist" }],
    });
    const allowedTwice = await reportOf({
      path: await macApp(
        signedMacho({ xml: APP_ENTITLEMENTS }),
        cmsMessage(profilePlist({ extra: "<key>Entitlements</key><dict/>" })),
      ),
    });
    expect(allowedTwice.entitlement_comparison).toMatchObject({
      status: "unknown",
      reason: expect.stringContaining("allowlist is ambiguous"),
      claims: [],
    });
  });

  it("does not compare when DER-Encoded-Profile cannot be decoded", async () => {
    const report = await reportOf({
      path: await macApp(
        signedMacho({ xml: APP_ENTITLEMENTS }),
        profileWithDer(tlv(0x0c)),
      ),
    });
    expect(report.profile?.der_profile.status).toBe("undecodable");
    expect(report.entitlement_comparison).toMatchObject({
      status: "unknown",
      allowlist_source: null,
    });
  });

  it("names the profile when its own budget is too small", async () => {
    const path = await macApp(signedMacho({ xml: APP_ENTITLEMENTS }));
    expect(await failureOf({ path, max_profile_bytes: 100 })).toMatchObject({
      message: expect.stringContaining("embedded.provisionprofile"),
      limit: { parameter: "max_profile_bytes" },
    });
    expect(await failureOf({ path, bundle_path: "x" })).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [{ path: ["bundle_path"] }],
    });
  });
});

describe("IPAs", () => {
  const app = "Payload/Fixture.app";
  const widget = `${app}/PlugIns/Widget.appex`;
  const ipa = async (
    extra: readonly { readonly name: string; readonly data: Uint8Array }[] = [],
  ) =>
    join(
      await files({
        "a.ipa": await zipWith([
          { name: `${app}/Info.plist`, data: INFO_PLIST },
          {
            name: `${app}/Fixture`,
            data: signedMacho({ xml: APP_ENTITLEMENTS }),
          },
          {
            name: `${app}/embedded.mobileprovision`,
            data: cmsMessage(profilePlist()),
          },
          { name: `${widget}/Info.plist`, data: INFO_PLIST },
          {
            name: `${widget}/embedded.mobileprovision`,
            data: cmsMessage(profilePlist({ devices: "" })),
          },
          ...extra,
        ]),
      }),
      "a.ipa",
    );

  it("reads the app and names other bundles with a profile", async () => {
    const path = await ipa();
    const report = await reportOf({ path });
    expect(report).toMatchObject({
      artifact: { path },
      selection: "ipa",
      bundle: { path: app, platform: "other", executable: `${app}/Fixture` },
      profile: { distribution: { kind: "development-or-ad-hoc" } },
      entitlement_comparison: { status: "compared" },
      other_profiles: [`${widget}/embedded.mobileprovision`],
    });
    expect(await reportOf({ path, bundle_path: `${widget}/` })).toMatchObject({
      bundle: { path: widget },
      profile: { distribution: { kind: "consistent-with-app-store" } },
      entitlement_comparison: {
        status: "unknown",
        reason: expect.stringContaining("Fixture"),
      },
      other_profiles: [`${app}/embedded.mobileprovision`],
    });
  });

  it("keeps the profile when Info.plist is damaged", async () => {
    const path = join(
      await files({
        "a.ipa": await zipWith([
          { name: `${app}/Info.plist`, data: plist("<key>A</key>") },
          {
            name: `${app}/embedded.mobileprovision`,
            data: cmsMessage(profilePlist()),
          },
        ]),
      }),
      "a.ipa",
    );
    expect(await reportOf({ path })).toMatchObject({
      profile: { distribution: { kind: "development-or-ad-hoc" } },
      entitlement_comparison: {
        status: "unknown",
        reason: expect.stringContaining("Missing value for key"),
      },
    });
  });

  it("keeps the profile when the executable exceeds its budget", async () => {
    expect(
      await reportOf({ path: await ipa(), max_executable_bytes: 10 }),
    ).toMatchObject({
      profile: { distribution: { kind: "development-or-ad-hoc" } },
      entitlement_comparison: {
        status: "unknown",
        reason: expect.stringContaining("max_executable_bytes"),
      },
    });
  });

  it("asks for a bundle when the selection is missing or ambiguous", async () => {
    const path = await ipa([
      { name: "Payload/Second.app/Info.plist", data: Buffer.from(INFO_PLIST) },
    ]);
    for (const input of [{ path }, { path, bundle_path: "Payload/None.app" }])
      expect(await failureOf(input)).toMatchObject({
        _tag: "AnalysisInputError",
        remediationAction: expect.stringContaining(
          "Payload/Fixture.app, Payload/Second.app",
        ),
      });
  });

  it("refuses other archives and names the entry budget", async () => {
    const other = join(
      await files({ "a.zip": await zipWith([{ name: "a", data: "a" }]) }),
      "a.zip",
    );
    expect(await failureOf({ path: other })).toMatchObject({
      failure: { kind: "unrecognized" },
    });
    expect(
      await failureOf({ path: await ipa(), max_entries: 2 }),
    ).toMatchObject({ limit: { parameter: "max_entries", required_value: 5 } });
  });
});

it("returns a cancellation instead of a partial report", async () => {
  const service = closedAfterTest(createProvisioningProfileService());
  const result = await service.inspect(
    { path: await macApp(signedMacho({ xml: APP_ENTITLEMENTS })) },
    { signal: AbortSignal.abort() },
  );
  expect(result.ok ? undefined : result.error._tag).toBe(
    "AnalysisCancelledError",
  );
});
