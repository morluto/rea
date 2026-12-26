import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { validatePrivacyManifest } from "./privacyManifestValidation.js";

const collected = (
  overrides: Readonly<Record<string, JsonValue>> = {},
): Record<string, JsonValue> => ({
  NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypePhotosorVideos",
  NSPrivacyCollectedDataTypeLinked: false,
  NSPrivacyCollectedDataTypeTracking: false,
  NSPrivacyCollectedDataTypePurposes: [
    "NSPrivacyCollectedDataTypePurposeAnalytics",
  ],
  ...overrides,
});

const accessed = (
  category: string,
  reasons: JsonValue,
  extra: Readonly<Record<string, JsonValue>> = {},
): Record<string, JsonValue> => ({
  NSPrivacyAccessedAPIType: `NSPrivacyAccessedAPICategory${category}`,
  NSPrivacyAccessedAPITypeReasons: reasons,
  ...extra,
});

const findings = (manifest: Readonly<Record<string, JsonValue>>) =>
  validatePrivacyManifest(manifest).findings.map(
    ({ key_path, value, source }) => [key_path, value, source],
  );

describe("privacy manifest rules", () => {
  it("accepts a manifest that follows every documented rule", () => {
    expect(
      validatePrivacyManifest({
        NSPrivacyTracking: true,
        NSPrivacyTrackingDomains: ["example.com", "ads.example.com"],
        NSPrivacyCollectedDataTypes: [collected()],
        NSPrivacyAccessedAPITypes: [accessed("DiskSpace", ["85F4.1"])],
      }),
    ).toEqual({
      tracking: true,
      tracking_domains: ["example.com", "ads.example.com"],
      collected_data_types: ["NSPrivacyCollectedDataTypePhotosorVideos"],
      accessed_apis: [
        {
          key_path: "NSPrivacyAccessedAPITypes[0]",
          category: "NSPrivacyAccessedAPICategoryDiskSpace",
          reasons: ["85F4.1"],
        },
      ],
      findings: [],
    });
  });

  it.each<
    [string, Record<string, JsonValue>, [string, JsonValue | null, string][]]
  >([
    [
      "a data type with different capitalization",
      {
        NSPrivacyCollectedDataTypes: [
          collected({
            NSPrivacyCollectedDataType:
              "NSPrivacyCollectedDataTypePhotosOrVideos",
          }),
        ],
      },
      [
        [
          "NSPrivacyCollectedDataTypes[0].NSPrivacyCollectedDataType",
          "NSPrivacyCollectedDataTypePhotosOrVideos",
          "TN3184",
        ],
      ],
    ],
    [
      "a reason that belongs to another category",
      { NSPrivacyAccessedAPITypes: [accessed("FileTimestamp", ["85F4.1"])] },
      [
        [
          "NSPrivacyAccessedAPITypes[0].NSPrivacyAccessedAPITypeReasons[0]",
          "85F4.1",
          "TN3181",
        ],
      ],
    ],
    [
      "a third key in an accessed API dictionary",
      {
        NSPrivacyAccessedAPITypes: [
          accessed("DiskSpace", ["85F4.1"], { Note: "extra" }),
        ],
      },
      [["NSPrivacyAccessedAPITypes[0].Note", "extra", "TN3183"]],
    ],
    [
      "an empty reasons array",
      { NSPrivacyAccessedAPITypes: [accessed("DiskSpace", [])] },
      [
        [
          "NSPrivacyAccessedAPITypes[0].NSPrivacyAccessedAPITypeReasons",
          [],
          "TN3181",
        ],
      ],
    ],
    [
      "an unknown category without judging its reasons",
      { NSPrivacyAccessedAPITypes: [accessed("Clipboard", ["85F4.1"])] },
      [
        [
          "NSPrivacyAccessedAPITypes[0].NSPrivacyAccessedAPIType",
          "NSPrivacyAccessedAPICategoryClipboard",
          "TN3181",
        ],
      ],
    ],
    [
      "tracking without domains",
      { NSPrivacyTracking: true, NSPrivacyTrackingDomains: [] },
      [["NSPrivacyTrackingDomains", [], "TN3181"]],
    ],
    [
      "tracking without a domains key",
      { NSPrivacyTracking: true },
      [["NSPrivacyTrackingDomains", null, "NSPrivacyTracking"]],
    ],
    [
      "domains without tracking",
      { NSPrivacyTracking: false, NSPrivacyTrackingDomains: ["example.com"] },
      [["NSPrivacyTrackingDomains", ["example.com"], "TN3181"]],
    ],
    [
      "a tracking domain with a path",
      {
        NSPrivacyTracking: true,
        NSPrivacyTrackingDomains: ["example.com/track"],
      },
      [["NSPrivacyTrackingDomains[0]", "example.com/track", "TN3181"]],
    ],
    [
      "a tracking value that is not a Boolean",
      { NSPrivacyTracking: "YES" },
      [["NSPrivacyTracking", "YES", "TN3181"]],
    ],
    [
      "a top-level key that Apple does not document",
      { NSPrivacyTrackingReason: "none" },
      [["NSPrivacyTrackingReason", "none", "Adding a privacy manifest"]],
    ],
    [
      "a list that is not an array",
      { NSPrivacyAccessedAPITypes: "none" },
      [["NSPrivacyAccessedAPITypes", "none", "TN3181"]],
    ],
  ])("reports %s", (_name, manifest, expected) => {
    expect(findings(manifest)).toEqual(expected);
  });

  it("reports a missing key once", () => {
    const { NSPrivacyCollectedDataTypeTracking: _, ...incomplete } =
      collected();
    expect(findings({ NSPrivacyCollectedDataTypes: [incomplete] })).toEqual([
      [
        "NSPrivacyCollectedDataTypes[0].NSPrivacyCollectedDataTypeTracking",
        null,
        "TN3184",
      ],
    ]);
  });
});
