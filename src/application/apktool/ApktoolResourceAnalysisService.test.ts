import type { RequestAnalysisPort } from "../../ports/AnalysisProvider.js";
import type { ApktoolRequest } from "../../domain/apktool/apktoolResourceAnalysis.js";
import { expect, it } from "vitest";

import { createApktoolResourceAnalysisService } from "../ProviderOperationServices.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import { parseEvidence } from "../../domain/evidence.js";
import { ok } from "../../domain/result.js";

const identity = { id: "apktool", name: "Apktool", version: null };

const execution = createAnalysisExecution(
  {
    client: {
      command: "/usr/bin/apktool",
      command_source: "path",
      apktool_version: "2.7.0-dirty",
    },
  },
  identity,
);

const refusedPort: RequestAnalysisPort<ApktoolRequest> = {
  async inspectAvailability() {
    throw new Error("must not probe");
  },
  async close() {},
  async execute() {
    throw new Error("must not execute");
  },
};

it.each([
  [{ path: "/targets/app.apk", include_strings: "yes" }],
  [{ path: "/targets/app.apk", string_tables_only: "yes" }],
  [{ path: "/targets/app.apk", locale: "not a locale" }],
  [{ path: "/targets/app.apk", locales: ["not a locale"] }],
  [{ path: "/targets/app.apk", locales: [] }],
  [
    {
      path: "/targets/app.apk",
      locales: Array.from({ length: 21 }, () => "de"),
    },
  ],
  [{ path: "/targets/app.apk", extra: true }],
])("rejects invalid decode selection before any effect: %j", async (input) => {
  const service = createApktoolResourceAnalysisService(refusedPort);
  expect(
    await service.execute("decode_android_resources", input),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
});

it.each([{ locales: undefined }, { locales: ["de", "pt-BR"] }])(
  "forwards the decode selection and keeps observed Evidence (locales=$locales)",
  async ({ locales }) => {
    const input = {
      path: "/targets/app.apk",
      include_strings: true,
      ...(locales ? { locales } : {}),
    };
    const service = createApktoolResourceAnalysisService({
      ...refusedPort,
      async execute(request) {
        expect(request).toEqual({
          operation: "decode_android_resources",
          input,
        });
        return ok(execution);
      },
    });
    const result = await service.execute(
      "decode_android_resources",
      structuredClone(input),
    );
    if (!result.ok) throw result.error;
    const evidence = parseEvidence(result.value);
    expect(evidence.operation).toBe("decode_android_resources");
    expect(evidence.provider).toEqual(identity);
    expect(evidence.parameters).toEqual(input);
    expect(evidence.confidence).toBe("observed");
  },
);
