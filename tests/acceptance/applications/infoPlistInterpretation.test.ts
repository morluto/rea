import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildBinary } from "plist";
import { expect, it } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const demoInfo = {
  CFBundleIdentifier: "com.example.demo",
  CFBundleURLTypes: [
    {
      CFBundleURLName: "com.example.demo",
      CFBundleURLSchemes: ["demo", "demo-two"],
      CFBundleTypeRole: "Editor",
    },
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
  ],
  UTExportedTypeDeclarations: [
    {
      UTTypeIdentifier: "com.example.demo.type",
      UTTypeConformsTo: ["public.data"],
      UTTypeTagSpecification: { "public.filename-extension": ["demo"] },
    },
  ],
  UTImportedTypeDeclarations: [{ UTTypeIdentifier: "com.example.demo.type" }],
  NSUserActivityTypes: ["com.example.demo.activity"],
  NSCameraUsageDescription: "Camera permission text",
  UIBackgroundModes: ["fetch", "custom-mode"],
  BGTaskSchedulerPermittedIdentifiers: ["com.example.demo.refresh"],
  NSAppTransportSecurity: {
    NSAllowsArbitraryLoads: true,
    NSAllowsArbitraryLoadsInWebContent: true,
    NSExceptionDomains: {
      "example.com": { NSIncludesSubdomains: true },
      "empty.example.com": {},
    },
    NSPinnedDomains: {
      "pinned.example.com": {
        NSIncludesSubdomains: true,
        NSPinnedCAIdentities: [{ "SPKI-SHA256-BASE64": "CA-SPKI" }],
        NSPinnedLeafIdentities: [{ "SPKI-SHA256-BASE64": "LEAF-SPKI" }],
      },
    },
  },
};

it.skipIf(process.platform !== "darwin")(
  "inspect_plist interprets app, extension and resource plists through MCP",
  async () => {
    const root = await createTestTempDirectory(
      "rea-info-plist-interpretation-",
    );
    const app = join(root, "Demo.app");
    const contents = join(app, "Contents");
    const nested = (name: string) =>
      join(contents, "PlugIns", name, "Contents");
    const resources = join(contents, "Resources");
    await mkdir(join(nested("Share.appex")), { recursive: true });
    await mkdir(join(nested("Tunnel.appex")), { recursive: true });
    await mkdir(join(resources, "Calculator"), { recursive: true });
    await mkdir(join(resources, "Stickies"), { recursive: true });
    await writeFile(join(contents, "Info.plist"), buildBinary(demoInfo));
    await writeFile(
      join(nested("Share.appex"), "Info.plist"),
      buildBinary({
        NSExtension: { NSExtensionPointIdentifier: "com.apple.share-services" },
      }),
    );
    await writeFile(
      join(nested("Tunnel.appex"), "Info.plist"),
      buildBinary({
        NSExtension: {
          NSExtensionPointIdentifier:
            "com.apple.networkextension.packet-tunnel",
        },
      }),
    );
    await writeFile(
      join(resources, "Calculator/Info.plist"),
      buildBinary({
        UISupportedInterfaceOrientations: ["UIInterfaceOrientationPortrait"],
        "UISupportedInterfaceOrientations~ipad": [
          "UIInterfaceOrientationPortraitUpsideDown",
        ],
        "UISupportedInterfaceOrientations~iphone": [
          "UIInterfaceOrientationPortrait",
        ],
        "NSUserActivityTypes-amiga~toaster": ["com.example.rejected"],
      }),
    );
    await writeFile(
      join(resources, "Stickies/Info.plist"),
      buildBinary({
        NSServices: [
          {
            NSMenuItem: { default: "Make Sticky" },
            NSMessage: "makeStickyFromTextService",
            NSPortName: "Stickies",
            NSSendTypes: ["public.plain-text", "public.rtf"],
            NSKeyEquivalent: { default: "Y" },
            NSExecutable: "Stickies",
          },
        ],
        CFBundleDocumentTypes: [
          {
            CFBundleTypeRole: "Editor",
            NSDocumentClass: "SNDocument",
            CFBundleTypeName: "StickieDocument",
          },
        ],
      }),
    );
    await writeFile(join(resources, "other.plist"), buildBinary(demoInfo));

    const { call } = await connectLocalToolsMcp({
      HOME: root,
      USERPROFILE: root,
    });
    const opened = await call("open_bundle_resources", { path: app });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);

    const inspect = async (path?: string) => {
      const response = await call(
        "inspect_plist",
        path === undefined ? {} : { path },
      );
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return parseEvidence(response.structuredContent).normalized_result;
    };

    const main = (await inspect()) as {
      source_path: string;
      value: Record<string, unknown>;
      interpretation: Record<string, any>;
    };
    expect(main.source_path).toBe(join(contents, "Info.plist"));
    expect(main.value).toMatchObject(demoInfo);
    expect(main.interpretation).toMatchObject({
      applied: true,
      reason: null,
    });
    const urlVariant = main.interpretation.entry_points.url_types.variants[0];
    expect(urlVariant).toMatchObject({
      source_key: "CFBundleURLTypes",
      status: "declared",
    });
    expect(urlVariant.declarations[0].role).toMatchObject({
      value: "Editor",
      defaulted: false,
      status: "documented",
    });
    expect(
      main.interpretation.capabilities.usage_descriptions.entries[0],
    ).toMatchObject({
      source_key: "NSCameraUsageDescription",
      protected_resource: "Camera and sound",
      key_status: "listed_in_protected_resources",
      text: { value: "Camera permission text" },
    });
    const ats =
      main.interpretation.app_transport_security.variants[0].declarations[0];
    expect(ats.globals.arbitrary_loads).toMatchObject({
      value: true,
      defaulted: false,
    });
    expect(ats.arbitrary_load_rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform_range: expect.stringContaining("iOS 9.0"),
          effective_arbitrary_loads: "YES",
        }),
        expect.objectContaining({
          platform_range: expect.stringContaining("iOS 10"),
          effective_arbitrary_loads: "NO",
        }),
      ]),
    );
    expect(ats.exception_domains).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: "example.com",
          global_keys_ignored: true,
          includes_subdomains: expect.objectContaining({
            value: true,
            defaulted: false,
          }),
          minimum_tls_version: expect.objectContaining({
            value: "TLSv1.2",
            defaulted: true,
          }),
          requires_forward_secrecy: expect.objectContaining({
            value: true,
            defaulted: true,
          }),
        }),
        expect.objectContaining({ domain: "empty.example.com" }),
      ]),
    );
    expect(ats.pinned_domains).toEqual([
      expect.objectContaining({
        domain: "pinned.example.com",
        requires_match_in_each_category: true,
        ca_identities: [
          expect.objectContaining({
            spki_sha256_base64: expect.objectContaining({ value: "CA-SPKI" }),
          }),
        ],
        leaf_identities: [
          expect.objectContaining({
            spki_sha256_base64: expect.objectContaining({
              value: "LEAF-SPKI",
            }),
          }),
        ],
      }),
    ]);
    expect(
      main.interpretation.entry_points.extension_point.variants[0].status,
    ).toBe("not_declared");

    const share = (await inspect(
      "Contents/PlugIns/Share.appex/Contents/Info.plist",
    )) as typeof main;
    expect(
      share.interpretation.entry_points.extension_point.variants[0]
        .declarations[0].extension_point_identifier,
    ).toMatchObject({
      value: "com.apple.share-services",
      status: "listed_on_apple_key_page",
    });
    const tunnel = (await inspect(
      "Contents/PlugIns/Tunnel.appex/Contents/Info.plist",
    )) as typeof main;
    expect(
      tunnel.interpretation.entry_points.extension_point.variants[0]
        .declarations[0].extension_point_identifier,
    ).toMatchObject({
      value: "com.apple.networkextension.packet-tunnel",
      status: "not_listed_on_apple_key_page",
    });
    expect(
      main.interpretation.entry_points.extension_point.variants[0].declarations,
    ).toEqual([]);

    const calculator = (await inspect(
      "Contents/Resources/Calculator/Info.plist",
    )) as typeof main;
    expect(calculator.interpretation.folded_keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          base_key: "UISupportedInterfaceOrientations",
          source_key: "UISupportedInterfaceOrientations~ipad",
          qualifiers: { platform: null, device: "ipad" },
          interpreted: false,
        }),
        expect.objectContaining({
          base_key: "UISupportedInterfaceOrientations",
          source_key: "UISupportedInterfaceOrientations~iphone",
          qualifiers: { platform: null, device: "iphone" },
          interpreted: false,
        }),
      ]),
    );
    expect(calculator.interpretation.unrecognized_qualifiers).toEqual([
      expect.objectContaining({
        source_key: "NSUserActivityTypes-amiga~toaster",
        base_key: "NSUserActivityTypes",
        qualifiers: { platform: "amiga", device: "toaster" },
      }),
    ]);

    const stickies = (await inspect(
      "Contents/Resources/Stickies/Info.plist",
    )) as typeof main;
    const serviceVariant =
      stickies.interpretation.entry_points.services.variants[0];
    expect(serviceVariant.status).toBe("declared");
    expect(serviceVariant.declarations[0]).toMatchObject({
      menu_item: { value: { default: "Make Sticky" } },
      message: { value: "makeStickyFromTextService" },
      port_name: { value: "Stickies" },
      key_equivalent: { value: { default: "Y" } },
    });
    expect(serviceVariant.undocumented).toEqual([
      expect.objectContaining({
        key: "NSExecutable",
        value: "Stickies",
      }),
    ]);
    const documentVariant =
      stickies.interpretation.entry_points.document_types.variants[0];
    expect(documentVariant.declarations[0].handler_rank).toMatchObject({
      value: "Default",
      defaulted: true,
      status: "documented",
    });
    expect(documentVariant.malformed).toEqual([]);

    const other = (await inspect(
      "Contents/Resources/other.plist",
    )) as typeof main;
    expect(other.value).toEqual(main.value);
    expect(other.interpretation).toMatchObject({
      applied: false,
      reason: expect.stringContaining("other.plist"),
    });
  },
);
