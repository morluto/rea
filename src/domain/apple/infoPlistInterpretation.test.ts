import { describe, expect, it } from "vitest";
import {
  infoPlistInterpretationSchema,
  interpretInfoPlist,
} from "./infoPlistInterpretation.js";

const familyVariant = <V extends { source_key: string }>(
  family: { variants: readonly V[] },
  sourceKey: string,
): V => {
  const found = family.variants.find(
    (variant) => variant.source_key === sourceKey,
  );
  if (found === undefined)
    throw new Error(
      `Expected variant ${sourceKey} in ${JSON.stringify(family)}`,
    );
  return found;
};

describe("interpretInfoPlist", () => {
  it("reports not applied for a different file name and keeps the raw value separate", () => {
    const value = { CFBundleURLTypes: [{ CFBundleURLSchemes: ["demo"] }] };
    const interpretation = interpretInfoPlist("/tmp/other.plist", value);
    expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
      interpretation,
    );
    expect(interpretation.applied).toBe(false);
    if (interpretation.applied) throw new Error("expected not applied");
    expect(interpretation.reason).toContain("other.plist");
    expect(value).toEqual({
      CFBundleURLTypes: [{ CFBundleURLSchemes: ["demo"] }],
    });
  });

  it("treats a backslash as part of the file name rather than a separator", () => {
    const interpretation = interpretInfoPlist("/tmp/backup\\Info.plist", {});
    expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
      interpretation,
    );
    expect(interpretation.applied).toBe(false);
    if (interpretation.applied) throw new Error("expected not applied");
    expect(interpretation.reason).toContain("backup\\Info.plist");
  });

  it("reports not applied when Info.plist does not have a dictionary root", () => {
    const interpretation = interpretInfoPlist("/tmp/Info.plist", [
      "not",
      "a",
      "dict",
    ]);
    expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
      interpretation,
    );
    expect(interpretation.applied).toBe(false);
    if (interpretation.applied) throw new Error("expected not applied");
    expect(interpretation.reason).toContain("dictionary");
  });

  it("refuses interpretation before expanding an admitted array beyond its representation allowance", () => {
    const documentTypes = Array.from({ length: 10_000 }, () => ({}));
    const interpretation = interpretInfoPlist("/tmp/Info.plist", {
      CFBundleDocumentTypes: documentTypes,
    });
    expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
      interpretation,
    );
    expect(interpretation.applied).toBe(false);
    if (interpretation.applied) throw new Error("expected not applied");
    expect(interpretation.reason).toContain("representation");
    expect(interpretation.covered_key_families).toContain(
      "CFBundleDocumentTypes",
    );
    expect(interpretation.limitations.length).toBeGreaterThan(0);
    expect(documentTypes).toHaveLength(10_000);
  });

  it("accepts a decimal string NSTimeout while preserving its source value", () => {
    const interpretation = interpretInfoPlist("/tmp/Info.plist", {
      NSServices: [{ NSTimeout: "30000" }, { NSTimeout: "soon" }],
    });
    expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
      interpretation,
    );
    if (!interpretation.applied) throw new Error("expected applied");
    const variant = familyVariant(
      interpretation.entry_points.services,
      "NSServices",
    );
    if (variant?.status !== "declared") throw new Error("expected declared");
    expect(variant.declarations[0]!.timeout_ms).toMatchObject({
      value: "30000",
      source_path: "NSServices[0].NSTimeout",
      defaulted: false,
    });
    expect(variant.declarations[1]).not.toHaveProperty("timeout_ms");
    expect(variant.malformed).toEqual([
      expect.objectContaining({
        source_key: "NSTimeout",
        source_path: "NSServices[1].NSTimeout",
        raw_value: "soon",
      }),
    ]);
  });

  it("interprets entry points, capabilities, defaults and documented value sets", () => {
    const value = {
      CFBundleURLTypes: [
        {
          CFBundleURLName: "com.example.demo",
          CFBundleURLSchemes: ["demo", "demo-two"],
          CFBundleTypeRole: "Editor",
        },
        { CFBundleURLSchemes: ["demo-default"] },
      ],
      LSApplicationQueriesSchemes: ["demo"],
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: "Demo Document",
          LSItemContentTypes: ["public.data"],
          CFBundleTypeRole: "Viewer",
          LSHandlerRank: "Alternate",
          NSDocumentClass: "DemoDocument",
        },
        { CFBundleTypeName: "Defaulted Document" },
      ],
      UTExportedTypeDeclarations: [
        {
          UTTypeIdentifier: "com.example.demo.type",
          UTTypeConformsTo: ["public.data"],
          UTTypeTagSpecification: {
            "public.filename-extension": ["demo"],
            "public.mime-type": "application/x-demo",
          },
        },
      ],
      UTImportedTypeDeclarations: [
        {
          UTTypeIdentifier: "com.example.demo.type",
          UTTypeConformsTo: ["public.data"],
        },
      ],
      NSUserActivityTypes: ["com.example.demo.activity"],
      NSServices: [
        {
          NSMenuItem: { default: "Make Demo" },
          NSMessage: "makeDemo",
          NSPortName: "Demo",
          NSSendTypes: ["public.plain-text"],
          NSReturnTypes: ["public.data"],
          NSKeyEquivalent: { default: "D" },
          NSTimeout: 30_000,
          NSUserData: "payload",
          NSExecutable: "Demo",
        },
      ],
      NSExtension: { NSExtensionPointIdentifier: "com.apple.share-services" },
      UIBackgroundModes: ["fetch", "processing", "custom-mode"],
      BGTaskSchedulerPermittedIdentifiers: ["com.example.demo.refresh"],
      NSCameraUsageDescription: "Camera text",
      NSMadeUpUsageDescription: "Unknown text",
    };
    const interpretation = interpretInfoPlist("/tmp/Info.plist", value);
    expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
      interpretation,
    );
    if (!interpretation.applied) throw new Error("expected applied");

    expect(interpretation.covered_key_families).toEqual(
      expect.arrayContaining([
        "CFBundleURLTypes",
        "LSApplicationQueriesSchemes",
        "CFBundleDocumentTypes",
        "UTExportedTypeDeclarations",
        "UTImportedTypeDeclarations",
        "NSUserActivityTypes",
        "NSServices",
        "NSExtension",
        "UIBackgroundModes",
        "BGTaskSchedulerPermittedIdentifiers",
        "NS*UsageDescription",
        "NSAppTransportSecurity",
      ]),
    );

    const urlFamily = interpretation.entry_points.url_types;
    expect(urlFamily.apple_key).toBe("CFBundleURLTypes");
    expect(urlFamily.meaning.length).toBeGreaterThan(0);
    const urlVariant = familyVariant(urlFamily, "CFBundleURLTypes");
    expect(urlVariant?.qualifiers).toEqual({ platform: null, device: null });
    expect(urlVariant?.status).toBe("declared");
    if (urlVariant?.status !== "declared") throw new Error("expected declared");
    const firstUrl = urlVariant.declarations[0]!;
    expect(firstUrl.source_path).toBe("CFBundleURLTypes[0]");
    expect(firstUrl.apple_key).toBe("CFBundleURLTypes");
    expect(firstUrl.role).toMatchObject({
      value: "Editor",
      defaulted: false,
      status: "documented",
      apple_key: "CFBundleTypeRole",
      source_path: "CFBundleURLTypes[0].CFBundleTypeRole",
    });
    expect(firstUrl.schemes?.map((scheme) => scheme.value)).toEqual([
      "demo",
      "demo-two",
    ]);
    expect(firstUrl.schemes?.[0]?.source_path).toBe(
      "CFBundleURLTypes[0].CFBundleURLSchemes[0]",
    );
    expect(firstUrl.name?.value).toBe("com.example.demo");
    expect(firstUrl.role?.meaning.length).toBeGreaterThan(0);
    const defaultedUrl = urlVariant.declarations[1]!;
    expect(defaultedUrl.role).toMatchObject({
      value: "None",
      defaulted: true,
      status: "documented",
    });

    const queried = familyVariant(
      interpretation.entry_points.queried_schemes,
      "LSApplicationQueriesSchemes",
    );
    if (queried?.status !== "declared") throw new Error("expected declared");
    expect(queried.declarations[0]!).toMatchObject({
      value: "demo",
      source_path: "LSApplicationQueriesSchemes[0]",
      apple_key: "LSApplicationQueriesSchemes",
      defaulted: false,
    });

    const documentFamily = interpretation.entry_points.document_types;
    const documentVariant = familyVariant(
      documentFamily,
      "CFBundleDocumentTypes",
    );
    if (documentVariant?.status !== "declared")
      throw new Error("expected declared");
    const firstDocument = documentVariant.declarations[0]!;
    expect(firstDocument).toMatchObject({
      source_path: "CFBundleDocumentTypes[0]",
      apple_key: "CFBundleDocumentTypes",
    });
    expect(firstDocument.name?.value).toBe("Demo Document");
    expect(firstDocument.content_types?.map((item) => item.value)).toEqual([
      "public.data",
    ]);
    expect(firstDocument.role).toMatchObject({
      value: "Viewer",
      defaulted: false,
      status: "documented",
    });
    expect(firstDocument.document_class?.value).toBe("DemoDocument");
    expect(firstDocument.handler_rank).toMatchObject({
      value: "Alternate",
      defaulted: false,
      status: "documented",
    });
    const secondDocument = documentVariant.declarations[1]!;
    expect(secondDocument.role).toMatchObject({
      value: "None",
      defaulted: true,
    });
    expect(secondDocument.handler_rank).toMatchObject({
      value: "Default",
      defaulted: true,
    });

    const exportedFamily =
      interpretation.entry_points.exported_type_declarations;
    const exportedVariant = familyVariant(
      exportedFamily,
      "UTExportedTypeDeclarations",
    );
    if (exportedVariant?.status !== "declared")
      throw new Error("expected declared");
    const exported = exportedVariant.declarations[0]!;
    expect(exported.identifier?.value).toBe("com.example.demo.type");
    expect(exported.conformances?.map((item) => item.value)).toEqual([
      "public.data",
    ]);
    expect(
      exported.tags?.flatMap((tag) => tag.values.map((item) => item.value)),
    ).toEqual(["demo", "application/x-demo"]);

    const importedFamily =
      interpretation.entry_points.imported_type_declarations;
    expect(importedFamily.precedence_notes.join(" ")).toContain(
      "com.example.demo.type",
    );
    expect(importedFamily.precedence_notes.join(" ")).toContain("exported");
    const importedVariant = familyVariant(
      importedFamily,
      "UTImportedTypeDeclarations",
    );
    if (importedVariant?.status !== "declared")
      throw new Error("expected declared");
    expect(importedVariant.declarations[0]!.identifier?.value).toBe(
      "com.example.demo.type",
    );

    const activityVariant = familyVariant(
      interpretation.entry_points.user_activity_types,
      "NSUserActivityTypes",
    );
    if (activityVariant?.status !== "declared")
      throw new Error("expected declared");
    expect(activityVariant.declarations[0]!.value).toBe(
      "com.example.demo.activity",
    );

    const servicesVariant = familyVariant(
      interpretation.entry_points.services,
      "NSServices",
    );
    if (servicesVariant?.status !== "declared")
      throw new Error("expected declared");
    const service = servicesVariant.declarations[0]!;
    expect(service.menu_item?.value).toEqual({ default: "Make Demo" });
    expect(service.message?.value).toBe("makeDemo");
    expect(service.port_name?.value).toBe("Demo");
    expect(service.send_types?.map((item) => item.value)).toEqual([
      "public.plain-text",
    ]);
    expect(service.return_types?.map((item) => item.value)).toEqual([
      "public.data",
    ]);
    expect(service.key_equivalent?.value).toEqual({ default: "D" });
    expect(service.timeout_ms?.value).toBe(30_000);
    expect(service.user_data?.value).toBe("payload");
    expect(servicesVariant.undocumented).toEqual([
      expect.objectContaining({
        key: "NSExecutable",
        value: "Demo",
        source_path: "NSServices[0].NSExecutable",
      }),
    ]);

    const extensionVariant = familyVariant(
      interpretation.entry_points.extension_point,
      "NSExtension",
    );
    if (extensionVariant?.status !== "declared")
      throw new Error("expected declared");
    expect(
      extensionVariant.declarations[0]!.extension_point_identifier,
    ).toMatchObject({
      value: "com.apple.share-services",
      status: "listed_on_apple_key_page",
      apple_key: "NSExtensionPointIdentifier",
      source_path: "NSExtension.NSExtensionPointIdentifier",
    });

    const backgroundVariant = familyVariant(
      interpretation.capabilities.background_modes,
      "UIBackgroundModes",
    );
    if (backgroundVariant?.status !== "declared")
      throw new Error("expected declared");
    expect(
      backgroundVariant.declarations.map((item) => [
        item.value,
        item.status,
        item.source_path,
      ]),
    ).toEqual([
      ["fetch", "documented", "UIBackgroundModes[0]"],
      ["processing", "documented", "UIBackgroundModes[1]"],
      ["custom-mode", "outside_documented_values", "UIBackgroundModes[2]"],
    ]);

    const taskVariant = familyVariant(
      interpretation.capabilities.background_tasks,
      "BGTaskSchedulerPermittedIdentifiers",
    );
    if (taskVariant?.status !== "declared")
      throw new Error("expected declared");
    expect(taskVariant.declarations[0]!.value).toBe("com.example.demo.refresh");

    const usage = interpretation.capabilities.usage_descriptions;
    expect(usage.status).toBe("declared");
    expect(usage.apple_key).toBe("NS*UsageDescription");
    expect(usage.entries).toHaveLength(2);
    expect(usage.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_key: "NSCameraUsageDescription",
          source_path: "NSCameraUsageDescription",
          apple_key: "NSCameraUsageDescription",
          key_status: "listed_in_protected_resources",
          protected_resource: "Camera and sound",
          status: "declared",
          qualifiers: { platform: null, device: null },
        }),
      ]),
    );
    const camera = usage.entries.find(
      (entry) => entry.source_key === "NSCameraUsageDescription",
    );
    expect(camera?.text).toMatchObject({
      value: "Camera text",
      apple_key: "NSCameraUsageDescription",
      defaulted: false,
    });
    const unknown = usage.entries.find(
      (entry) => entry.source_key === "NSMadeUpUsageDescription",
    );
    expect(unknown).toMatchObject({
      key_status: "not_listed_in_protected_resources",
      protected_resource: null,
      status: "declared",
    });
    expect(unknown?.meaning).toContain("Protected resources");

    expect(interpretation.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("not observed handlers"),
        expect.stringContaining("older than iOS 9.0"),
        expect.stringContaining("InfoPlist.strings"),
      ]),
    );
  });

  it("reports malformed covered values without failing the rest of the section", () => {
    const interpretation = interpretInfoPlist("/tmp/Info.plist", {
      CFBundleURLTypes: [
        { CFBundleURLSchemes: "demo", CFBundleTypeRole: "Editor" },
      ],
      CFBundleDocumentTypes: [
        { CFBundleTypeName: "Still parsed", LSHandlerRank: "Bogus" },
      ],
      NSCameraUsageDescription: 42,
    });
    if (!interpretation.applied) throw new Error("expected applied");
    const urlVariant = familyVariant(
      interpretation.entry_points.url_types,
      "CFBundleURLTypes",
    );
    expect(urlVariant?.status).toBe("declared");
    expect(urlVariant?.malformed).toEqual([
      expect.objectContaining({
        apple_key: "CFBundleURLSchemes",
        source_key: "CFBundleURLSchemes",
        source_path: "CFBundleURLTypes[0].CFBundleURLSchemes",
        raw_value: "demo",
      }),
    ]);
    if (urlVariant?.status !== "declared") throw new Error("expected declared");
    expect(urlVariant.declarations).toHaveLength(1);

    const documentVariant = familyVariant(
      interpretation.entry_points.document_types,
      "CFBundleDocumentTypes",
    );
    if (documentVariant?.status !== "declared")
      throw new Error("expected declared");
    expect(documentVariant.declarations[0]!.handler_rank).toMatchObject({
      value: "Bogus",
      status: "outside_documented_values",
      defaulted: false,
    });

    const usage = interpretation.capabilities.usage_descriptions.entries.find(
      (entry) => entry.source_key === "NSCameraUsageDescription",
    );
    expect(usage).toMatchObject({
      status: "malformed",
      raw_value: 42,
      key_status: "listed_in_protected_resources",
    });
    expect(usage?.text).toBeUndefined();
  });

  it("groups platform and device suffix variants under the base key and reports unlisted qualifiers", () => {
    const value = {
      UISupportedInterfaceOrientations: ["UIInterfaceOrientationPortrait"],
      "UISupportedInterfaceOrientations~ipad": [
        "UIInterfaceOrientationPortraitUpsideDown",
      ],
      "UISupportedInterfaceOrientations~iphone": [
        "UIInterfaceOrientationPortrait",
      ],
      "CFBundleURLTypes-macos~mac": [{ CFBundleURLSchemes: ["mac-scheme"] }],
      "CFBundleURLTypes-amiga~toaster": [{ CFBundleURLSchemes: ["rejected"] }],
      "NSUserActivityTypes-amiga~toaster": ["com.example.rejected"],
    };
    const interpretation = interpretInfoPlist("/tmp/Info.plist", value);
    if (!interpretation.applied) throw new Error("expected applied");
    expect(interpretation.folded_keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          base_key: "UISupportedInterfaceOrientations",
          source_key: "UISupportedInterfaceOrientations~ipad",
          source_path: "UISupportedInterfaceOrientations~ipad",
          qualifiers: { platform: null, device: "ipad" },
          interpreted: false,
          value: ["UIInterfaceOrientationPortraitUpsideDown"],
        }),
        expect.objectContaining({
          base_key: "UISupportedInterfaceOrientations",
          source_key: "UISupportedInterfaceOrientations~iphone",
          qualifiers: { platform: null, device: "iphone" },
          interpreted: false,
        }),
        expect.objectContaining({
          base_key: "CFBundleURLTypes",
          source_key: "CFBundleURLTypes-macos~mac",
          qualifiers: { platform: "macos", device: "mac" },
          interpreted: true,
        }),
      ]),
    );
    expect(
      interpretation.folded_keys.map((item) => item.source_key),
    ).not.toContain("CFBundleURLTypes-amiga~toaster");
    expect(interpretation.unrecognized_qualifiers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_key: "CFBundleURLTypes-amiga~toaster",
          base_key: "CFBundleURLTypes",
          qualifiers: { platform: "amiga", device: "toaster" },
          reason: expect.stringContaining("unrecognized"),
        }),
        expect.objectContaining({
          source_key: "NSUserActivityTypes-amiga~toaster",
          base_key: "NSUserActivityTypes",
        }),
      ]),
    );

    const urlFamily = interpretation.entry_points.url_types;
    expect(urlFamily.variants.map((variant) => variant.source_key)).toEqual([
      "CFBundleURLTypes",
      "CFBundleURLTypes-macos~mac",
    ]);
    const macVariant = familyVariant(urlFamily, "CFBundleURLTypes-macos~mac");
    expect(macVariant?.qualifiers).toEqual({
      platform: "macos",
      device: "mac",
    });
    if (macVariant?.status !== "declared") throw new Error("expected declared");
    expect(macVariant.declarations[0]!.schemes?.[0]?.source_path).toBe(
      "CFBundleURLTypes-macos~mac[0].CFBundleURLSchemes[0]",
    );
    expect(
      interpretation.entry_points.queried_schemes.variants.map(
        (variant) => variant.status,
      ),
    ).toEqual(["not_declared"]);
  });

  it("explains App Transport Security globals by OS range with documented exception defaults", () => {
    const value = {
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: true,
        NSAllowsArbitraryLoadsInWebContent: true,
        NSExceptionDomains: {
          "example.com": {
            NSIncludesSubdomains: true,
            NSExceptionAllowsInsecureHTTPLoads: true,
          },
          "empty.example.com": {},
        },
        NSPinnedDomains: {
          "pinned.example.com": {
            NSIncludesSubdomains: true,
            NSPinnedCAIdentities: [{ "SPKI-SHA256-BASE64": "CA-SPKI-VALUE" }],
            NSPinnedLeafIdentities: [
              { "SPKI-SHA256-BASE64": "LEAF-SPKI-VALUE" },
            ],
          },
          "leaf-only.example.com": {
            NSPinnedLeafIdentities: [{ "SPKI-SHA256-BASE64": "ONLY-LEAF" }],
          },
        },
      },
    };
    const interpretation = interpretInfoPlist("/tmp/Info.plist", value);
    if (!interpretation.applied) throw new Error("expected applied");
    const atsFamily = interpretation.app_transport_security;
    const atsVariant = familyVariant(atsFamily, "NSAppTransportSecurity");
    expect(atsVariant?.status).toBe("declared");
    if (atsVariant?.status !== "declared") throw new Error("expected declared");
    const ats = atsVariant.declarations[0]!;

    expect(ats.globals.arbitrary_loads).toMatchObject({
      value: true,
      defaulted: false,
      source_path: "NSAppTransportSecurity.NSAllowsArbitraryLoads",
    });
    expect(ats.globals.arbitrary_loads_for_media).toMatchObject({
      value: false,
      defaulted: true,
    });
    expect(ats.globals.arbitrary_loads_in_web_content).toMatchObject({
      value: true,
      defaulted: false,
    });
    expect(ats.globals.local_networking).toMatchObject({
      value: false,
      defaulted: true,
    });
    expect(ats.arbitrary_load_rules).toHaveLength(2);
    const early = ats.arbitrary_load_rules.find((rule) =>
      rule.platform_range.includes("iOS 9.0"),
    );
    expect(early).toMatchObject({
      effective_arbitrary_loads: "YES",
      governing_keys: ["NSAllowsArbitraryLoads"],
    });
    expect(early?.ignored_keys).toEqual(
      expect.arrayContaining([
        "NSAllowsArbitraryLoadsForMedia",
        "NSAllowsArbitraryLoadsInWebContent",
        "NSAllowsLocalNetworking",
      ]),
    );
    const late = ats.arbitrary_load_rules.find((rule) =>
      rule.platform_range.includes("iOS 10"),
    );
    expect(late).toMatchObject({
      effective_arbitrary_loads: "NO",
      governing_keys: ["NSAllowsArbitraryLoadsInWebContent"],
      ignored_keys: ["NSAllowsArbitraryLoads"],
    });
    expect(late?.platform_range).toContain("macOS 10.12");
    expect(late?.rule).toContain("ignored");

    const example = ats.exception_domains.find(
      (domain) => domain.domain === "example.com",
    );
    expect(example).toMatchObject({
      source_path: "NSAppTransportSecurity.NSExceptionDomains.example.com",
      global_keys_ignored: true,
      status: "declared",
    });
    expect(example?.includes_subdomains).toMatchObject({
      value: true,
      defaulted: false,
    });
    expect(example?.allows_insecure_http_loads).toMatchObject({
      value: true,
      defaulted: false,
    });
    expect(example?.minimum_tls_version).toMatchObject({
      value: "TLSv1.2",
      defaulted: true,
      apple_key: "NSExceptionMinimumTLSVersion",
    });
    expect(example?.requires_forward_secrecy).toMatchObject({
      value: true,
      defaulted: true,
      apple_key: "NSExceptionRequiresForwardSecrecy",
    });
    expect(example?.requires_certificate_transparency).toMatchObject({
      value: false,
      defaulted: true,
      apple_key: "NSRequiresCertificateTransparency",
    });
    expect(example?.statement).toContain("NSExceptionDomains");
    const empty = ats.exception_domains.find(
      (domain) => domain.domain === "empty.example.com",
    );
    expect(empty?.includes_subdomains).toMatchObject({
      value: false,
      defaulted: true,
    });
    expect(empty?.global_keys_ignored).toBe(true);

    const pinned = ats.pinned_domains.find(
      (domain) => domain.domain === "pinned.example.com",
    );
    expect(pinned).toMatchObject({
      source_path: "NSAppTransportSecurity.NSPinnedDomains.pinned.example.com",
      status: "declared",
      requires_match_in_each_category: true,
    });
    expect(pinned?.includes_subdomains).toMatchObject({
      value: true,
      defaulted: false,
    });
    expect(pinned?.ca_identities).toEqual([
      expect.objectContaining({
        source_path:
          "NSAppTransportSecurity.NSPinnedDomains.pinned.example.com.NSPinnedCAIdentities[0]",
        spki_sha256_base64: expect.objectContaining({
          value: "CA-SPKI-VALUE",
          apple_key: "SPKI-SHA256-BASE64",
          defaulted: false,
        }),
      }),
    ]);
    expect(pinned?.leaf_identities).toEqual([
      expect.objectContaining({
        spki_sha256_base64: expect.objectContaining({
          value: "LEAF-SPKI-VALUE",
        }),
      }),
    ]);
    expect(pinned?.rule).toContain("match");
    const leafOnly = ats.pinned_domains.find(
      (domain) => domain.domain === "leaf-only.example.com",
    );
    expect(leafOnly?.includes_subdomains).toMatchObject({
      value: false,
      defaulted: true,
    });
    expect(leafOnly?.requires_match_in_each_category).toBe(false);
  });

  it("reports extension points not listed on Apple's page without treating them as invalid", () => {
    const interpretation = interpretInfoPlist("/tmp/Info.plist", {
      NSExtension: {
        NSExtensionPointIdentifier: "com.apple.networkextension.packet-tunnel",
      },
    });
    if (!interpretation.applied) throw new Error("expected applied");
    const variant = familyVariant(
      interpretation.entry_points.extension_point,
      "NSExtension",
    );
    if (variant?.status !== "declared") throw new Error("expected declared");
    expect(variant.declarations[0]!.extension_point_identifier).toMatchObject({
      value: "com.apple.networkextension.packet-tunnel",
      status: "not_listed_on_apple_key_page",
    });
  });

  it("keeps global ATS keys as reported values and marks absent families not declared", () => {
    const interpretation = interpretInfoPlist("/tmp/Info.plist", {
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
    });
    if (!interpretation.applied) throw new Error("expected applied");
    const atsVariant = familyVariant(
      interpretation.app_transport_security,
      "NSAppTransportSecurity",
    );
    if (atsVariant?.status !== "declared") throw new Error("expected declared");
    const ats = atsVariant.declarations[0]!;
    const late = ats.arbitrary_load_rules.find((rule) =>
      rule.platform_range.includes("iOS 10"),
    );
    expect(late).toMatchObject({
      effective_arbitrary_loads: "NO",
      governing_keys: ["NSAllowsLocalNetworking"],
      ignored_keys: ["NSAllowsArbitraryLoads"],
    });
    const early = ats.arbitrary_load_rules.find((rule) =>
      rule.platform_range.includes("iOS 9.0"),
    );
    expect(early).toMatchObject({
      effective_arbitrary_loads: "NO",
      governing_keys: ["NSAllowsArbitraryLoads"],
    });
    expect(ats.exception_domains).toEqual([]);
    expect(ats.pinned_domains).toEqual([]);
    expect(
      familyVariant(interpretation.entry_points.url_types, "CFBundleURLTypes")
        ?.status,
    ).toBe("not_declared");
  });
});
