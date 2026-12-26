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

  it("emits one bounded precedence note for repeated matching declarations", () => {
    const repeated = Array.from({ length: 20 }, () => ({
      UTTypeIdentifier: "com.example.repeated",
    }));
    const interpretation = applied({
      UTExportedTypeDeclarations: repeated,
      "UTExportedTypeDeclarations-macos~mac": repeated,
      UTImportedTypeDeclarations: repeated,
      "UTImportedTypeDeclarations-macos~mac": repeated,
    });
    const notes =
      interpretation.entry_points.imported_type_declarations.precedence_notes;
    expect(notes).toHaveLength(2);
    expect(new Set(notes).size).toBe(notes.length);
    for (const note of notes) {
      expect(note.match(/com\.example\.repeated/gu)).toHaveLength(1);
      expect(note.match(/UTExportedTypeDeclarations-macos~mac/gu)).toHaveLength(
        1,
      );
    }
  });

  it("distinguishes malformed pin categories from absent identities", () => {
    const interpretation = applied({
      NSAppTransportSecurity: {
        NSPinnedDomains: {
          "malformed-ca.example.com": {
            NSPinnedCAIdentities: "not-an-array",
            NSPinnedLeafIdentities: [{ "SPKI-SHA256-BASE64": "LEAF" }],
          },
          "malformed-both.example.com": {
            NSPinnedCAIdentities: "not-an-array",
            NSPinnedLeafIdentities: 7,
          },
          "malformed-entry.example.com": {
            NSPinnedCAIdentities: [{ "SPKI-SHA256-BASE64": 7 }],
            NSPinnedLeafIdentities: [{ "SPKI-SHA256-BASE64": "LEAF" }],
          },
          "empty.example.com": {},
        },
      },
    });
    const variant = interpretation.app_transport_security.variants[0]!;
    const declaration = variant.declarations[0]!;
    const byDomain = new Map(
      declaration.pinned_domains.map((domain) => [domain.domain, domain]),
    );
    const malformedCa = byDomain.get("malformed-ca.example.com");
    expect(malformedCa).toMatchObject({
      ca_identities_status: "malformed",
      leaf_identities_status: "declared",
      ca_identities: [],
      leaf_identities: [
        expect.objectContaining({
          spki_sha256_base64: expect.objectContaining({ value: "LEAF" }),
        }),
      ],
    });
    expect(malformedCa).not.toHaveProperty("requires_match_in_each_category");
    expect(malformedCa).not.toHaveProperty("rule");

    const malformedBoth = byDomain.get("malformed-both.example.com");
    expect(malformedBoth).toMatchObject({
      ca_identities_status: "malformed",
      leaf_identities_status: "malformed",
      ca_identities: [],
      leaf_identities: [],
    });
    expect(malformedBoth).not.toHaveProperty("requires_match_in_each_category");
    expect(malformedBoth).not.toHaveProperty("rule");

    const malformedEntry = byDomain.get("malformed-entry.example.com");
    expect(malformedEntry).toMatchObject({
      ca_identities_status: "malformed",
      leaf_identities_status: "declared",
      ca_identities: [],
    });
    expect(malformedEntry).not.toHaveProperty(
      "requires_match_in_each_category",
    );
    expect(malformedEntry).not.toHaveProperty("rule");

    expect(byDomain.get("empty.example.com")).toMatchObject({
      ca_identities_status: "not_declared",
      leaf_identities_status: "not_declared",
      requires_match_in_each_category: false,
    });
    expect(variant.malformed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_key: "NSPinnedCAIdentities",
          raw_value: "not-an-array",
        }),
        expect.objectContaining({
          source_key: "NSPinnedLeafIdentities",
          raw_value: 7,
        }),
        expect.objectContaining({
          source_key: "SPKI-SHA256-BASE64",
          raw_value: 7,
        }),
      ]),
    );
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
