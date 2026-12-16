import { buildBinary, type PlistValue } from "plist";
import { describe, expect, it } from "vitest";
import { ownedJsonValueSchema } from "../../../../src/domain/jsonValue.js";
import {
  parsePlistBinary,
  parsePlistXmlSource,
} from "../../../../src/native/parsers/plist.js";
import { nativePlistObservation } from "../../../../src/native/NativeMacosErrorProjection.js";

const observation = (
  parsed:
    | ReturnType<typeof parsePlistBinary>
    | ReturnType<typeof parsePlistXmlSource>,
  format: "binary" | "xml",
) => {
  if (!parsed.ok) throw parsed.error;
  const result = nativePlistObservation({
    parsed: parsed.value,
    format,
    path: "/tmp/Info.plist",
    sourceSha256: "a".repeat(64),
    resourceRoot: undefined,
    provenance: [],
  });
  const normalized = ownedJsonValueSchema.parse(result.result);
  return normalized as {
    value: unknown;
    interpretation: Record<string, any>;
  };
};

const binaryObservation = (value: PlistValue) =>
  observation(parsePlistBinary(Buffer.from(buildBinary(value))), "binary");

const xmlObservation = (body: string) =>
  observation(
    parsePlistXmlSource(
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">${body}</plist>`,
      ),
    ),
    "xml",
  );

describe("Info.plist scalar source kinds across projection", () => {
  it.each([
    [
      "binary data",
      binaryObservation(Buffer.from([0, 1])),
      { $plist_type: "data", base64: "AAE=" },
    ],
    [
      "binary date",
      binaryObservation(new Date(0)),
      { $plist_type: "date", iso8601: "1970-01-01T00:00:00.000Z" },
    ],
    [
      "xml data",
      xmlObservation("<data>AAE=</data>"),
      { $plist_type: "data", base64: "AAE=" },
    ],
    [
      "xml date",
      xmlObservation("<date>1970-01-01T00:00:00Z</date>"),
      { $plist_type: "date", iso8601: "1970-01-01T00:00:00.000Z" },
    ],
    [
      "xml remapped integer",
      xmlObservation("<integer>9007199254740993</integer>"),
      { $plist_type: "integer", decimal: "9007199254740993" },
    ],
  ])(
    "reports a %s root as not a dictionary while preserving the wrapper",
    (_name, result, wrapper) => {
      expect(result.value).toEqual(wrapper);
      expect(result.interpretation).toMatchObject({ applied: false });
      expect(result.interpretation.reason).toContain("dictionary");
    },
  );

  it.each([
    [
      "binary data",
      binaryObservation({ NSExtension: Buffer.from([0, 1]) }),
      { $plist_type: "data", base64: "AAE=" },
    ],
    [
      "binary date",
      binaryObservation({ NSExtension: new Date(0) }),
      { $plist_type: "date", iso8601: "1970-01-01T00:00:00.000Z" },
    ],
    [
      "xml remapped integer",
      xmlObservation(
        "<dict><key>NSExtension</key><integer>9007199254740993</integer></dict>",
      ),
      { $plist_type: "integer", decimal: "9007199254740993" },
    ],
  ])(
    "reports %s in NSExtension as malformed with its raw wrapper",
    (_name, result, wrapper) => {
      const variant =
        result.interpretation.entry_points.extension_point.variants[0]!;
      expect(variant).toMatchObject({
        source_key: "NSExtension",
        status: "malformed",
        raw_value: wrapper,
        declarations: [],
      });
    },
  );

  it.each([
    [
      "binary data",
      binaryObservation({ CFBundleURLTypes: [Buffer.from([0, 1])] }),
      { $plist_type: "data", base64: "AAE=" },
    ],
    [
      "binary date",
      binaryObservation({ CFBundleURLTypes: [new Date(0)] }),
      { $plist_type: "date", iso8601: "1970-01-01T00:00:00.000Z" },
    ],
    [
      "xml remapped integer",
      xmlObservation(
        "<dict><key>CFBundleURLTypes</key><array><integer>9007199254740993</integer></array></dict>",
      ),
      { $plist_type: "integer", decimal: "9007199254740993" },
    ],
  ])(
    "reports %s in CFBundleURLTypes as malformed, not a declaration",
    (_name, result, wrapper) => {
      const variant = result.interpretation.entry_points.url_types.variants[0]!;
      expect(variant).toMatchObject({ status: "declared", declarations: [] });
      expect(variant.malformed).toEqual([
        expect.objectContaining({
          source_key: "CFBundleURLTypes",
          raw_value: wrapper,
          reason: "Expected a dictionary entry",
        }),
      ]);
    },
  );

  it("keeps genuine dictionaries carrying a $plist_type key", () => {
    const result = binaryObservation({
      $plist_type: "dictionary",
      NSExtension: {
        $plist_type: "dictionary",
        NSExtensionPointIdentifier: "com.apple.share-services",
      },
    });
    expect(result.interpretation).toMatchObject({ applied: true });
    const variant =
      result.interpretation.entry_points.extension_point.variants[0]!;
    expect(variant.status).toBe("declared");
    expect(variant.declarations).toHaveLength(1);
  });
});

const nestedArrays = (value: PlistValue, depth: number): PlistValue => {
  let current: PlistValue = value;
  for (let level = 0; level < depth; level += 1) current = [current];
  return current;
};

describe("Info.plist interpretation nesting headroom", () => {
  it("refuses plist nesting beyond the interpretation allowance", () => {
    // Root dictionary, URL array and entry consume three of the 992 levels.
    const sourceDepth = 993;
    const parseDepth = sourceDepth - 3;
    const value = {
      CFBundleURLTypes: [
        { Extra: nestedArrays(Buffer.from([0, 1]), parseDepth) },
      ],
    };
    const parsed = parsePlistBinary(Buffer.from(buildBinary(value)));
    expect(parsed.ok).toBe(false);
  });

  it("keeps an undocumented deep URL subtree inside the result JSON limit", () => {
    // Root dictionary, URL array and entry consume three of the 992 levels.
    const sourceDepth = 992;
    const parseDepth = sourceDepth - 3;
    const result = binaryObservation({
      CFBundleURLTypes: [
        { Extra: nestedArrays(Buffer.from([0, 1]), parseDepth) },
      ],
    });
    const variant = result.interpretation.entry_points.url_types.variants[0]!;
    expect(variant.undocumented[0]!.key).toBe("Extra");
  });
});

describe("Info.plist interpretation production boundaries", () => {
  it("keeps the raw value when the derived interpretation exceeds its representation allowance", () => {
    const documentTypes = Array.from({ length: 10_000 }, () => ({}));
    const result = binaryObservation({ CFBundleDocumentTypes: documentTypes });
    expect(result.value).toEqual({ CFBundleDocumentTypes: documentTypes });
    expect(result.interpretation).toMatchObject({ applied: false });
    expect(result.interpretation.reason).toContain(
      "16 MiB representation allowance",
    );
  });

  it("preserves an XML string service timeout across projection", () => {
    const result = xmlObservation(
      "<dict><key>NSServices</key><array><dict><key>NSTimeout</key><string>30000</string></dict></array></dict>",
    );
    const variant = result.interpretation.entry_points.services.variants[0]!;
    expect(variant.declarations[0]!.timeout_ms).toMatchObject({
      value: "30000",
      source_path: "NSServices[0].NSTimeout",
      defaulted: false,
    });
    expect(variant.malformed).toEqual([]);
  });
});
