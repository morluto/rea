import { describe, expect, it } from "vitest";
import type { JsonValue } from "../jsonValue.js";
import {
  infoPlistInterpretationSchema,
  interpretInfoPlist,
} from "./infoPlistInterpretation.js";

const applied = (value: JsonValue) => {
  const interpretation = interpretInfoPlist("/tmp/Info.plist", value);
  expect(infoPlistInterpretationSchema.parse(interpretation)).toEqual(
    interpretation,
  );
  if (!interpretation.applied) throw new Error("expected applied");
  return interpretation;
};

describe("Info.plist interpretation output contract", () => {
  it("keeps empty source-derived names as data instead of rejecting the result", () => {
    const interpretation = applied({
      CFBundleURLTypes: [{ "": 1 }],
      UTExportedTypeDeclarations: [
        {
          UTTypeIdentifier: "com.example.demo",
          UTTypeTagSpecification: { "": ["ext"] },
        },
      ],
      NSAppTransportSecurity: {
        NSExceptionDomains: { "": {} },
        NSPinnedDomains: { "": {} },
      },
    });
    const urlVariant = interpretation.entry_points.url_types.variants[0]!;
    expect(urlVariant.undocumented).toEqual([
      expect.objectContaining({ key: "", value: 1 }),
    ]);
    const typeVariant =
      interpretation.entry_points.exported_type_declarations.variants[0]!;
    expect(typeVariant.declarations[0]!).toMatchObject({
      tags: [
        {
          tag_class: "",
          values: [expect.objectContaining({ value: "ext" })],
        },
      ],
    });
    const ats =
      interpretation.app_transport_security.variants[0]!.declarations[0]!;
    expect(ats.exception_domains).toEqual([
      expect.objectContaining({ domain: "", status: "declared" }),
    ]);
    expect(ats.pinned_domains).toEqual([
      expect.objectContaining({ domain: "", status: "declared" }),
    ]);
  });

  it("leaves malformed ATS globals unknown without defaulting them", () => {
    const interpretation = applied({
      NSAppTransportSecurity: { NSAllowsArbitraryLoads: "YES" },
    });
    const declaration =
      interpretation.app_transport_security.variants[0]!.declarations[0]!;
    expect(declaration.globals.arbitrary_loads).toBeNull();
    expect(declaration.globals.local_networking).toMatchObject({
      value: false,
      defaulted: true,
    });
    expect(declaration.arbitrary_load_rules).toEqual([
      expect.objectContaining({ effective_arbitrary_loads: "unknown" }),
      expect.objectContaining({ effective_arbitrary_loads: "unknown" }),
    ]);
    const variant = interpretation.app_transport_security.variants[0]!;
    expect(variant.malformed).toEqual([
      expect.objectContaining({
        source_key: "NSAllowsArbitraryLoads",
        raw_value: "YES",
      }),
    ]);
  });

  it("marks malformed NSMenuItem and NSKeyEquivalent values", () => {
    const interpretation = applied({
      NSServices: [
        { NSMenuItem: false, NSKeyEquivalent: 42 },
        { NSMenuItem: { default: 7 }, NSKeyEquivalent: { default: "Y" } },
      ],
    });
    const variant = interpretation.entry_points.services.variants[0]!;
    expect(variant.declarations).toHaveLength(2);
    expect(variant.declarations[0]!).not.toHaveProperty("menu_item");
    expect(variant.declarations[0]!).not.toHaveProperty("key_equivalent");
    expect(variant.declarations[1]!).not.toHaveProperty("menu_item");
    expect(variant.declarations[1]!.key_equivalent).toMatchObject({
      value: { default: "Y" },
    });
    expect(variant.malformed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source_key: "NSMenuItem", raw_value: false }),
        expect.objectContaining({
          source_key: "NSKeyEquivalent",
          raw_value: 42,
        }),
        expect.objectContaining({
          source_key: "NSMenuItem",
          raw_value: { default: 7 },
        }),
      ]),
    );
  });

  it("marks TLS versions outside the documented set and defaults consistently", () => {
    const interpretation = applied({
      NSAppTransportSecurity: {
        NSExceptionDomains: {
          bad: { NSExceptionMinimumTLSVersion: "not-a-version" },
          defaulted: {},
        },
      },
    });
    const declaration =
      interpretation.app_transport_security.variants[0]!.declarations[0]!;
    expect(declaration.exception_domains).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: "bad",
          minimum_tls_version: expect.objectContaining({
            value: "not-a-version",
            status: "outside_documented_values",
          }),
        }),
        expect.objectContaining({
          domain: "defaulted",
          minimum_tls_version: expect.objectContaining({
            value: "TLSv1.2",
            defaulted: true,
            status: "documented",
          }),
        }),
      ]),
    );
  });

  it("limits export precedence notes to overlapping qualifiers", () => {
    const separate = applied({
      "UTExportedTypeDeclarations-macos~mac": [
        { UTTypeIdentifier: "com.example.separate" },
      ],
      "UTImportedTypeDeclarations-iphoneos~iphone": [
        { UTTypeIdentifier: "com.example.separate" },
      ],
    });
    expect(
      separate.entry_points.imported_type_declarations.precedence_notes,
    ).toEqual([]);

    const overlapping = applied({
      "UTExportedTypeDeclarations-macos~mac": [
        { UTTypeIdentifier: "com.example.overlap" },
      ],
      "UTImportedTypeDeclarations-macos~mac": [
        { UTTypeIdentifier: "com.example.overlap" },
      ],
    });
    expect(
      overlapping.entry_points.imported_type_declarations.precedence_notes.join(
        " ",
      ),
    ).toContain("com.example.overlap");
  });

  it("reports unknown NSExtension keys while keeping documented ones out", () => {
    const interpretation = applied({
      NSExtension: {
        NSExtensionPointIdentifier: "com.apple.share-services",
        NSExtensionPrincipalClass: "ShareHandler",
        NSExtensionPointIdentifer: "com.apple.typo",
      },
    });
    const variant = interpretation.entry_points.extension_point.variants[0]!;
    expect(variant.undocumented).toEqual([
      expect.objectContaining({
        key: "NSExtensionPointIdentifer",
        value: "com.apple.typo",
      }),
    ]);
  });
});
