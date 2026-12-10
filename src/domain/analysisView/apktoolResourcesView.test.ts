import { expect, it } from "vitest";
import type { ApktoolDecodeResult } from "../apktool/apktoolResourceAnalysis.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it.each([false, true])(
  "returns retained Android strings with an oversized final row: %s",
  (oversizedLast) => {
    const sha256 = "a".repeat(64);
    const long = {
      name: "audio_long",
      value: "x".repeat(ANALYSIS_VIEW_PAGE_BYTES),
    };
    const short = { name: "audio_short", value: "next" };
    const strings = [
      oversizedLast ? short : long,
      { name: "unselected", value: "ignored" },
      oversizedLast ? long : short,
    ];
    const report: ApktoolDecodeResult = {
      client: {
        command: "/usr/bin/apktool",
        command_source: "path",
        apktool_version: "3.0.3",
      },
      target: { path: "/fixture.apk", bytes: 1024, sha256 },
      metadata: {
        version_name: "1.0",
        version_code: "1",
        min_sdk_version: "24",
        target_sdk_version: "34",
        package_name: "com.rea.fixture",
      },
      manifest: null,
      strings: [],
      locale: null,
      locales: ["fr"],
      string_tables: [
        {
          locale: null,
          status: "present",
          strings: [{ name: "audio_default", value: "outside the locale" }],
          total_count: 1,
          unparsed_count: 0,
          coverage: "complete",
        },
        {
          locale: "fr",
          status: "present",
          strings,
          total_count: strings.length,
          unparsed_count: 0,
          coverage: "complete",
        },
      ],
      decoded_file_count: 5,
      coverage: "complete",
    };
    const read = (offset: number) =>
      projectAnalysisView(
        {
          evidenceId: `ev_${sha256}`,
          operation: "decode_android_resources",
          predicateType: "fixture",
          normalizedResult: report,
          artifact: report.target,
          limitations: [],
        },
        {
          kind: "android-resources",
          facet: "strings",
          locales: ["fr"],
          name_prefixes: ["audio_"],
          offset,
          limit: 2,
        },
      );

    expect(read(0)).toMatchObject({
      ok: true,
      value: {
        items: [{ ...strings[0], locale: "fr" }],
        coverage: { total: 2, next_offset: 1 },
        byte_limited: true,
      },
    });
    expect(read(1)).toMatchObject({
      ok: true,
      value: {
        items: [{ ...strings[2], locale: "fr" }],
        coverage: { total: 2, next_offset: null },
        byte_limited: oversizedLast,
      },
    });
    expect(read(2)).toMatchObject({
      ok: true,
      value: {
        items: [],
        coverage: { total: 2, next_offset: null },
        byte_limited: false,
      },
    });
  },
);
