import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  cliTest,
  type CliInvocation,
  type TestCli,
} from "../../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { expectCliEvidence } from "../../support/cli/expectCliEvidence.js";
import { inspectViewBundleArgs } from "../../support/cli/inspectEvidenceView.js";
import {
  connectLocalToolsMcp,
  lazyLocalToolsMcp,
} from "../../fixtures/localToolsMcp.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import {
  nativeMatchingNamedInventory as nativeMatchingInventory,
  nativeMatchingDetails,
  nativeMatchingTarget,
  nativeMatchingProvider,
} from "../../fixtures/nativeFunctionMatching.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { procedureInfoSchema } from "../../../src/domain/native/procedureInfo.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { nativeFunctionMatchingSchema } from "../../../src/domain/native/functionMatching.js";

const sharedMcp = lazyLocalToolsMcp();

const reference = (evidence_id: string) => ({
  kind: "retained-evidence",
  evidence_id,
});

const createMatchingFixture = async () => {
  const root = await createTestTempDirectory("rea-native-matching-");
  const ancestor = createEvidence(
    unknownTarget("not-observed"),
    nativeMatchingProvider,
    {
      operation: "fixture_provenance",
      parameters: {},
      result: { source: "Synthetic ancestor" },
    },
  );
  const unrelated = createEvidence(
    unknownTarget("not-observed"),
    nativeMatchingProvider,
    {
      operation: "fixture_unrelated",
      parameters: {},
      result: { source: "Unselected synthetic record" },
    },
  );
  const dependency = createEvidence(
    unknownTarget("not-observed"),
    nativeMatchingProvider,
    {
      operation: "fixture_dependency",
      parameters: {},
      result: { source: "Synthetic dependency" },
      evidenceLinks: [ancestor.evidence_id],
    },
  );
  const left = nativeMatchingInventory(
    "1",
    [
      { address: "0x10", value: "main" },
      { address: "0x20", value: "old_name" },
    ],
    [dependency.evidence_id],
  );
  const right = nativeMatchingInventory("2", [
    { address: "0x30", value: "main" },
    { address: "0x40", value: "new_name" },
  ]);
  const leftDetails = [
    ...nativeMatchingDetails("1", "0x10", "9000", true),
    ...nativeMatchingDetails("1", "0x20", "c3", true),
  ];
  const rightDetails = [
    ...nativeMatchingDetails("2", "0x30", "9001", true),
    ...nativeMatchingDetails("2", "0x40", "c3", true),
  ];
  const ancestorsPath = join(root, "ancestors.json");
  await writeFile(
    ancestorsPath,
    JSON.stringify(createEvidenceBundle([ancestor, unrelated])),
  );
  const importedPath = join(root, "dependencies.json");
  await writeFile(
    importedPath,
    JSON.stringify(createEvidenceBundle([ancestor, dependency])),
  );
  return {
    root,
    ancestor,
    dependency,
    unrelated,
    left,
    right,
    leftDetails,
    rightDetails,
    ancestorsPath,
    importedPath,
  };
};

cliTest(
  "keeps the committed Evidence receipt when JSON Lines refuses the result",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-matching-jsonl-receipt-");
    const request = join(root, "request.json");
    const left = nativeMatchingInventory("1", [
      { address: "0x10", value: "main" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x20", value: "main" },
    ]);
    for (const detail of ["summary", "complete"] as const) {
      await writeFile(request, JSON.stringify({ left, right, detail }));
      const output = join(root, `${detail}.json`);
      const result = await cli.run({
        arguments: [
          "match-native-functions",
          request,
          "--evidence_output",
          output,
          "--format",
          "jsonl",
        ],
      });
      expect(result.exitCode).toBe(1);
      const receipt = {
        path: output,
        bytes: (await readFile(output)).byteLength,
      };
      expect(JSON.parse(result.stdout)).toMatchObject({
        type: "error",
        result: {
          code: "invalid_request",
          category: "invalid_input",
          details: { diagnostics: { evidence_bundle: receipt } },
        },
      });
      const retry = await cli.run({
        arguments: [
          "match-native-functions",
          request,
          "--evidence_output",
          output,
          "--json",
        ],
      });
      expect(retry.exitCode).toBe(1);
      expect(retry.json).toMatchObject({ details: { reason: "exists" } });
      expect(
        parseEvidenceBundle(JSON.parse(await readFile(output, "utf8"))).records,
      ).toHaveLength(3);
    }
  },
);
const verifyPortableCli = async (
  cli: TestCli,
  fixture: Awaited<ReturnType<typeof createMatchingFixture>>,
  input: Record<string, unknown>,
  evidenceId: string,
) => {
  const {
    root,
    ancestor,
    dependency,
    unrelated,
    left,
    right,
    leftDetails,
    rightDetails,
    ancestorsPath,
  } = fixture;
  const bundlePath = join(root, "sources.json"),
    inputPath = join(root, "request.json"),
    outputPath = join(root, "result.json");
  await writeFile(
    bundlePath,
    JSON.stringify(
      createEvidenceBundle([
        left,
        right,
        ...leftDetails,
        ...rightDetails,
        dependency,
      ]),
    ),
  );
  const original = await readFile(bundlePath);
  await writeFile(inputPath, JSON.stringify({ ...input, detail: "complete" }));
  const cliFull = await cli.run({
    arguments: [
      "match-native-functions",
      inputPath,
      "--source_bundle",
      ancestorsPath,
      "--source_bundle",
      bundlePath,
      "--json",
    ],
  });
  expect(cliFull.exitCode, cliFull.stderr).toBe(0);
  expect(expectCliEvidence(cliFull.json).evidence_id).toBe(evidenceId);
  await writeFile(inputPath, JSON.stringify(input));
  const cliSummary = await cli.run({
    arguments: [
      "match-native-functions",
      inputPath,
      "--source_bundle",
      ancestorsPath,
      "--source_bundle",
      bundlePath,
      "--evidence_output",
      outputPath,
      "--json",
    ],
  });
  expect(cliSummary.exitCode, cliSummary.stderr).toBe(0);
  expect(cliSummary.json).toMatchObject({
    summary: {
      normalized_result: { parent_evidence_id: evidenceId },
    },
    evidence_bundle: { path: outputPath },
  });
  const bundle = parseEvidenceBundle(
    JSON.parse(await readFile(outputPath, "utf8")),
  );
  const ids = new Set(bundle.records.map((x) => x.evidence_id));
  for (const record of bundle.records)
    for (const id of record.evidence_links)
      expect(
        ids.has(id),
        `Missing dependency ${id} of ${record.evidence_id}`,
      ).toBe(true);
  expect(ids.has(ancestor.evidence_id)).toBe(true);
  expect(ids.has(dependency.evidence_id)).toBe(true);
  expect(ids.has(unrelated.evidence_id)).toBe(false);
  expect(ids.has(evidenceId)).toBe(true);
  expect(Buffer.compare(await readFile(bundlePath), original)).toBe(0);
  const incomplete = await cli.run({
    arguments: [
      "match-native-functions",
      inputPath,
      "--source_bundle",
      bundlePath,
      "--evidence_output",
      join(root, "incomplete.json"),
      "--json",
    ],
  });
  expect(incomplete.json).toMatchObject({
    code: "invalid_request",
  });
  const page = await cli.run({
    arguments: inspectViewBundleArgs(
      {
        source: reference(evidenceId),
        view: {
          kind: "function-matches",
          collection: "functions",
          sides: ["left"],
          fields: ["name"],
          offset: 1,
          limit: 1,
        },
      },
      outputPath,
    ),
  });
  expect(page.exitCode, page.stderr).toBe(0);
  expect(expectCliEvidence(page.json).normalized_result).toMatchObject({
    parent_evidence_id: evidenceId,
    coverage: { total: 2, next_offset: null, exhausted: true },
    items: [
      {
        function_id: `${left.evidence_id}/1`,
        inventory_evidence_id: left.evidence_id,
        source_index: 1,
        address: "0x20",
        name: "old_name",
      },
    ],
  });
};

cliTest.for([{ profile: "compact" }] as const)(
  "shared public CLI/MCP matching retains sources, pages exact facts, and feeds selected dossier pairs directly to compare_functions ($profile)",
  async ({ profile }, { cli }) => {
    const fixture = await createMatchingFixture();
    const { left, right, leftDetails, rightDetails, importedPath } = fixture;
    const { call } = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
    });
    const imported = await call("import_evidence_bundle", {
      path: importedPath,
    });
    expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
    const full = await call("match_native_functions", {
      left,
      right,
      left_observations: leftDetails,
      right_observations: rightDetails,
      detail: "complete",
    });
    expect(full.isError, JSON.stringify(full)).not.toBe(true);
    const evidence = parseEvidence(full.structuredContent),
      report = nativeFunctionMatchingSchema.parse(evidence.normalized_result);
    expect(report.summary).toEqual({
      matched: 2,
      only_left: 0,
      only_right: 0,
      unresolved: 0,
    });
    const input = {
      left: reference(left.evidence_id),
      right: reference(right.evidence_id),
      left_observations: leftDetails.map((x) => reference(x.evidence_id)),
      right_observations: rightDetails.map((x) => reference(x.evidence_id)),
    };
    const summary = await call("match_native_functions", input);
    expect(summary.isError, JSON.stringify(summary)).not.toBe(true);
    expect(
      parseEvidence(summary.structuredContent).normalized_result,
    ).toMatchObject({
      kind: "summary",
      artifact: null,
      parent_evidence_id: evidence.evidence_id,
      summary: { summary: report.summary },
    });
    expect(parseEvidence(summary.structuredContent).locations).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "artifact-path" }),
      ]),
    );
    const page = await call("inspect_analysis_view", {
      source: reference(evidence.evidence_id),
      view: {
        kind: "function-matches",
        collection: "functions",
        sides: ["left"],
        fields: ["name", "body_sha256"],
        offset: 1,
        limit: 1,
      },
    });
    expect(page.isError, JSON.stringify(page)).not.toBe(true);
    expect(
      parseEvidence(page.structuredContent).normalized_result,
    ).toMatchObject({
      artifact: null,
      coverage: { total: 2, next_offset: null },
      items: [
        {
          name: "old_name",
          function_id: `${left.evidence_id}/1`,
          address: "0x20",
        },
      ],
    });
    const selectedPage = parseEvidence(page.structuredContent)
      .normalized_result as {
      items: Record<string, unknown>[];
    };
    expect(selectedPage.items[0]).not.toHaveProperty("limitations");
    expect(parseEvidence(page.structuredContent).locations).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "artifact-path" }),
      ]),
    );
    const withoutBytes = await call("match_native_functions", {
      left: reference(left.evidence_id),
      right: reference(right.evidence_id),
    });
    expect(withoutBytes.isError, JSON.stringify(withoutBytes)).not.toBe(true);
    const missingParent = parseEvidence(withoutBytes.structuredContent)
      .normalized_result as { parent_evidence_id: string };
    const missingPage = await call("inspect_analysis_view", {
      source: reference(missingParent.parent_evidence_id),
      view: {
        kind: "function-matches",
        collection: "functions",
        sides: ["left"],
        names: ["main"],
      },
    });
    expect(missingPage.isError, JSON.stringify(missingPage)).not.toBe(true);
    expect(
      parseEvidence(missingPage.structuredContent).normalized_result,
    ).toMatchObject({
      items: [
        {
          name: "main",
          body_sha256: null,
          limitations: [
            "No complete unambiguous bytes for the observed function body.",
          ],
        },
      ],
    });
    const compared = await call(
      "compare_functions",
      report.matches[0]!.compare_functions_input!,
    );
    expect(compared.isError, JSON.stringify(compared)).not.toBe(true);
    expect(parseEvidence(compared.structuredContent).operation).toBe(
      "compare_functions",
    );
    await verifyPortableCli(cli, fixture, input, evidence.evidence_id);
    const missingId = `ev_${"a".repeat(64)}`;
    const missing = await call("match_native_functions", {
      left: reference(missingId),
      right: reference(right.evidence_id),
    });
    expect(parseMcpToolError(missing)).toMatchObject({
      error: { details: { evidence_id: missingId, reason: "missing" } },
    });
  },
);

cliTest(
  "native matching rejects corrupt and misselected MCP sources without retaining them",
  async () => {
    const fixture = await createMatchingFixture();
    const { left, right, leftDetails, root, importedPath } = fixture;
    const { call } = await sharedMcp();
    const importedSources = await call("import_evidence_bundle", {
      path: importedPath,
    });
    expect(importedSources.isError, JSON.stringify(importedSources)).not.toBe(
      true,
    );
    const before = await call("get_evidence_bundle", {});
    const corruptEnvelope = { ...left, normalized_result: [] };
    const badCoordinate = nativeMatchingInventory("1", [
      { address: "not-an-address", value: "main" },
    ]);
    const observationResult = procedureInfoSchema.parse(
      nativeMatchingDetails("1", "0x10", "c3")[0]!.normalized_result,
    );
    const corruptObservation = createEvidence(
      nativeMatchingTarget("1"),
      nativeMatchingProvider,
      {
        operation: "procedure_info",
        parameters: { procedure: "0x10" },
        result: {
          ...observationResult,
          entrypoint: "not-an-address",
        },
      },
    );
    for (const { request, expected } of [
      {
        request: { left: corruptEnvelope, right },
        expected: { code: "evidence_integrity_mismatch" },
      },
      {
        request: { left: badCoordinate, right },
        expected: { code: "evidence_integrity_mismatch" },
      },
      {
        request: { left, right, left_observations: [corruptObservation] },
        expected: { code: "evidence_integrity_mismatch" },
      },
      {
        request: { left: leftDetails[0], right },
        expected: {
          code: "invalid_request",
          details: {
            issues: [expect.objectContaining({ path: ["left"] })],
          },
        },
      },
    ]) {
      const rejected = await call("match_native_functions", {
        ...request,
        detail: "complete",
      });
      expect(parseMcpToolError(rejected).error).toMatchObject(expected);
      expect((await call("get_evidence_bundle", {})).structuredContent).toEqual(
        before.structuredContent,
      );
    }

    const corruptBundlePath = join(root, "corrupt-source.json");
    await writeFile(
      corruptBundlePath,
      JSON.stringify(createEvidenceBundle([badCoordinate, right])),
    );
    const importedCorruptPayload = await call("import_evidence_bundle", {
      path: corruptBundlePath,
    });
    expect(
      importedCorruptPayload.isError,
      JSON.stringify(importedCorruptPayload),
    ).not.toBe(true);
    const retainedBefore = await call("get_evidence_bundle", {});
    const retainedFailure = await call("match_native_functions", {
      left: {
        kind: "retained-evidence",
        evidence_id: badCoordinate.evidence_id,
      },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
      detail: "complete",
    });
    expect(parseMcpToolError(retainedFailure).error).toMatchObject({
      code: "evidence_integrity_mismatch",
      details: {
        reason: expect.stringContaining("Evidence validation failed"),
      },
    });
    expect((await call("get_evidence_bundle", {})).structuredContent).toEqual(
      retainedBefore.structuredContent,
    );

    const malformedOuterRequest = await call("match_native_functions", {
      right,
      detail: "complete",
    });
    expect(parseMcpToolError(malformedOuterRequest).error.code).toBe(
      "invalid_request",
    );
    expect((await call("get_evidence_bundle", {})).structuredContent).toEqual(
      retainedBefore.structuredContent,
    );
  },
);

cliTest(
  "native matching retains malformed inline field paths through MCP and CLI source admission",
  async ({ cli }) => {
    const left = nativeMatchingInventory("1", [
      { address: "0x10", value: "main" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x20", value: "main" },
    ]);
    const root = await createTestTempDirectory("rea-matching-input-");
    const bundlePath = join(root, "sources.json");
    await writeFile(
      bundlePath,
      JSON.stringify(createEvidenceBundle([left, right])),
    );
    const { call } = await sharedMcp();
    for (const field of [
      "left",
      "right",
      "left_observations",
      "right_observations",
    ] as const) {
      const run = (invocation: CliInvocation) =>
        cli.run({ ...invocation, freshProcess: field === "left" });
      const observation = field.endsWith("observations");
      const request = {
        left,
        right,
        detail: "complete",
        [field]: observation ? ["not-evidence"] : "not-evidence",
      };
      const expected = {
        code: "invalid_request",
        details: {
          issues: [
            expect.objectContaining({
              path: observation ? [field, 0] : [field],
              reason: "invalid_type",
            }),
          ],
        },
      };
      expect(
        parseMcpToolError(await call("match_native_functions", request)).error,
      ).toMatchObject(expected);
      const requestPath = join(root, "request.json");
      await writeFile(requestPath, JSON.stringify(request));
      for (const sourceArguments of [[], ["--source_bundle", bundlePath]]) {
        const rejected = await run({
          arguments: [
            "match-native-functions",
            requestPath,
            ...sourceArguments,
            "--json",
          ],
        });
        expect(rejected.exitCode).not.toBe(0);
        expect(rejected.json).toMatchObject(expected);
      }
    }
    const corrected = await call("match_native_functions", {
      left,
      right,
      detail: "complete",
    });
    expect(corrected.isError).not.toBe(true);
    expect(
      parseEvidence(corrected.structuredContent).normalized_result,
    ).toMatchObject({ summary: { matched: 1 } });
  },
);

cliTest(
  "native matching identifies retained reads whose coordinates cannot be verified",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-matching-read-space-");
    const requestPath = join(root, "match.json");
    const bundlePath = join(root, "reads.json");
    const left = nativeMatchingInventory("1", [
      { address: "0x30", value: "main" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x30", value: "main" },
    ]);
    const cases = [
      {
        side: "left",
        requested: "30",
        reported: "0x30",
        length: 1,
        unverified: "requested_address_unverified",
      },
      {
        side: "right",
        requested: "30",
        reported: "0x30",
        length: 1,
        unverified: "requested_address_unverified",
      },
      {
        side: "left",
        requested: "CODE:0X0030",
        reported: "0x30",
        length: 1,
        unverified: "address_space_unverified",
      },
      {
        side: "right",
        requested: "0x30",
        reported: "CODE:0x30",
        length: 1,
        unverified: "address_space_unverified",
      },
      {
        side: "left",
        requested: "CODE:0x30",
        reported: "INTMEM:0x30",
        length: 1,
      },
      { side: "left", requested: "CODE:0x30", reported: "0x31", length: 1 },
      { side: "right", requested: "CODE:0x30", reported: "0x30", length: 2 },
    ] as const;
    const reads = cases.map(({ side, requested, reported, length }) =>
      createEvidence(
        nativeMatchingTarget(side === "left" ? "1" : "2"),
        nativeMatchingProvider,
        {
          operation: "read_bytes",
          parameters: { address: requested, length },
          result: {
            address: reported,
            requested_bytes: 1,
            returned_bytes: 1,
            bytes_hex: "00",
            complete: true,
          },
        },
      ),
    );
    await writeFile(
      bundlePath,
      JSON.stringify(createEvidenceBundle([left, right, ...reads])),
    );
    const { call } = await sharedMcp();
    const imported = await call("import_evidence_bundle", { path: bundlePath });
    expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
    const input = {
      left: reference(left.evidence_id),
      right: reference(right.evidence_id),
      detail: "complete",
    };

    for (const [index, testCase] of cases.entries()) {
      const { side, requested, reported } = testCase;
      const evidenceId = reads[index]!.evidence_id;
      const request = {
        ...input,
        [`${side}_observations`]: [reference(evidenceId)],
      };
      const { error } = parseMcpToolError(
        await call("match_native_functions", request),
      );
      expect(error.code).toBe("evidence_integrity_mismatch");
      if ("unverified" in testCase) {
        expect(error).toMatchObject({
          retry_class: "change_first",
          details: {
            reason: testCase.unverified,
            side,
            evidence_id: evidenceId,
            requested_address: requested,
            reported_address: reported,
          },
        });
        expect(error.remediation.action).toContain(
          "Verify the address-space mapping",
        );
      } else {
        expect(error.retry_class).toBe("never");
        expect(error.details?.reason).toBe(
          "Read-byte coordinates contradict the selected request",
        );
      }

      await writeFile(requestPath, JSON.stringify(request));
      const result = await cli.run({
        arguments: [
          "match-native-functions",
          requestPath,
          "--source_bundle",
          bundlePath,
          "--json",
        ],
      });
      expect(result.exitCode).toBe(1);
      expectAdapterErrorParity(error, result.json, "match_native_functions");
      expect(result.json).toMatchObject({ remediation: error.remediation });
    }

    const corrected = await call("match_native_functions", input);
    expect(corrected.isError).not.toBe(true);
    expect(
      parseEvidence(corrected.structuredContent).normalized_result,
    ).toMatchObject({
      summary: { matched: 1 },
    });
  },
);

cliTest(
  "native matching CLI inline and portable sources report the same validation errors",
  async ({ cli }) => {
    const fixture = await createMatchingFixture();
    const { left, right, leftDetails, root } = fixture;
    const badCoordinate = nativeMatchingInventory("1", [
      { address: "not-an-address", value: "main" },
    ]);
    const corruptBundlePath = join(root, "corrupt-source.json");
    await writeFile(
      corruptBundlePath,
      JSON.stringify(createEvidenceBundle([badCoordinate, right])),
    );
    const requestPath = join(root, "wrong-role-request.json");
    const portablePath = join(root, "wrong-role-sources.json");
    const wrongRole = leftDetails[0]!;
    const inlineRequest = { left: wrongRole, right, detail: "complete" };
    const portableRequest = {
      left: { kind: "retained-evidence", evidence_id: wrongRole.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
      detail: "complete",
    };
    await writeFile(requestPath, JSON.stringify(inlineRequest));
    const inline = await cli.run({
      arguments: ["match-native-functions", requestPath, "--json"],
    });
    await writeFile(
      portablePath,
      JSON.stringify(createEvidenceBundle([wrongRole, right])),
    );
    await writeFile(requestPath, JSON.stringify(portableRequest));
    const portable = await cli.run({
      arguments: [
        "match-native-functions",
        requestPath,
        "--source_bundle",
        portablePath,
        "--json",
      ],
    });
    expect(inline.exitCode).not.toBe(0);
    expect(portable.exitCode).toBe(inline.exitCode);
    const wrongRoleError = {
      code: "invalid_request",
      details: {
        issues: [expect.objectContaining({ path: ["left"] })],
      },
    };
    expect(inline.json).toMatchObject(wrongRoleError);
    expect(portable.json).toMatchObject(wrongRoleError);

    const corruptRequest = { left: badCoordinate, right, detail: "complete" };
    await writeFile(requestPath, JSON.stringify(corruptRequest));
    const corruptInline = await cli.run({
      arguments: ["match-native-functions", requestPath, "--json"],
    });
    const corruptPortableRequest = {
      left: {
        kind: "retained-evidence",
        evidence_id: badCoordinate.evidence_id,
      },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
      detail: "complete",
    };
    await writeFile(requestPath, JSON.stringify(corruptPortableRequest));
    const corruptPortable = await cli.run({
      arguments: [
        "match-native-functions",
        requestPath,
        "--source_bundle",
        corruptBundlePath,
        "--json",
      ],
    });
    expect(corruptInline.json).toMatchObject({
      code: "evidence_integrity_mismatch",
    });
    expect(corruptPortable.json).toMatchObject({
      code: "evidence_integrity_mismatch",
    });

    const malformedBundlePath = join(root, "malformed-outer-frame.json");
    await writeFile(malformedBundlePath, JSON.stringify({ records: [left] }));
    const malformedBundle = await cli.run({
      arguments: [
        "match-native-functions",
        requestPath,
        "--source_bundle",
        malformedBundlePath,
        "--json",
      ],
    });
    expect(malformedBundle.exitCode).not.toBe(0);
    expect(malformedBundle.json).toMatchObject({
      code: "evidence_integrity_mismatch",
    });
  },
);

cliTest(
  "native matching admits the request representation before authenticating observation carriers",
  async () => {
    const { call } = await connectLocalToolsMcp({
      REA_MCP_MAX_INPUT_ELEMENTS: "1048576",
    });
    const left = nativeMatchingInventory("1", [
      { address: "0x10", value: "main" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x20", value: "main" },
    ]);
    const before = await call("get_evidence_bundle", {});
    const observations = Array.from({ length: 524288 }, () => ({}));
    const response = await call("match_native_functions", {
      left,
      right,
      left_observations: observations,
      detail: "complete",
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "resource_constraint",
      details: {
        operation: "match_native_functions",
        resource: "capacity",
      },
    });
    expect((await call("get_evidence_bundle", {})).structuredContent).toEqual(
      before.structuredContent,
    );
  },
);

cliTest.for([{ profile: "compact" }] as const)(
  "ties byte qualifications to selected observations through paged and offline MCP ($profile)",
  async ({ profile }) => {
    const left = nativeMatchingInventory("1", [
      { address: "0x10", value: "left" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x20", value: "right" },
    ]);
    const [leftInfo] = nativeMatchingDetails("1", "0x10", "c3");
    const [rightInfo] = nativeMatchingDetails("2", "0x20", "c3");
    const read = (side: "1" | "2", address: string, limitation: string) =>
      createEvidence(nativeMatchingTarget(side), nativeMatchingProvider, {
        operation: "read_bytes",
        parameters: { address, length: 1 },
        result: {
          address,
          requested_bytes: 1,
          returned_bytes: 1,
          bytes_hex: "c3",
          complete: true,
        },
        limitations: [limitation],
      });
    const first = read("1", "0x10", "First selected source limitation");
    const duplicate = read("1", "0x10", "Alternative source limitation");
    const unused = read("1", "0x99", "Unused source limitation");
    const other = read("2", "0x20", "Right source limitation");
    const { call } = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
      REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
    });
    const execute = async (
      firstRead: typeof first,
      secondRead: typeof first,
    ) => {
      const reply = await call("match_native_functions", {
        left,
        right,
        left_observations: [leftInfo, firstRead, firstRead, secondRead, unused],
        right_observations: [rightInfo, other],
        detail: "complete",
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      return parseEvidence(reply.structuredContent);
    };
    const evidence = await execute(first, duplicate);
    const report = nativeFunctionMatchingSchema.parse(
      evidence.normalized_result,
    );
    const match = report.matches.find(
      (item) => item.basis === "identical-bytes",
    );
    expect(match?.left[0]?.evidence_links).toContain(first.evidence_id);
    expect(match?.left[0]?.evidence_links).not.toContain(duplicate.evidence_id);
    expect(match?.right[0]?.evidence_links).toContain(other.evidence_id);
    expect(report.byte_sources).toEqual([
      {
        side: "left",
        evidence_id: first.evidence_id,
        limitations: ["First selected source limitation"],
      },
      {
        side: "right",
        evidence_id: other.evidence_id,
        limitations: ["Right source limitation"],
      },
    ]);
    const alternate = nativeFunctionMatchingSchema.parse(
      (await execute(duplicate, first)).normalized_result,
    );
    expect(
      alternate.matches.find((item) => item.basis === "identical-bytes")
        ?.left[0]?.evidence_links,
    ).toContain(duplicate.evidence_id);
    expect(alternate.byte_sources?.map((item) => item.evidence_id)).toEqual([
      duplicate.evidence_id,
      other.evidence_id,
    ]);
    const sourcePage = async (caller: typeof call, offset: number) => {
      const reply = await caller("inspect_analysis_view", {
        source: reference(evidence.evidence_id),
        view: {
          kind: "function-matches",
          collection: "byte-sources",
          offset,
          limit: 1,
        },
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      return parseEvidence(reply.structuredContent).normalized_result;
    };
    expect(await sourcePage(call, 0)).toMatchObject({
      items: [
        {
          side: "left",
          evidence_id: first.evidence_id,
          limitations: ["First selected source limitation"],
        },
      ],
      coverage: { total: 2, next_offset: 1 },
    });
    expect(await sourcePage(call, 1)).toMatchObject({
      items: [
        {
          side: "right",
          evidence_id: other.evidence_id,
          limitations: ["Right source limitation"],
        },
      ],
      coverage: { total: 2, next_offset: null },
    });
    const root = await createTestTempDirectory("rea-match-byte-sources-");
    const path = join(root, "bundle.json");
    const exported = await call("export_evidence_bundle", { path });
    expect(exported.isError, JSON.stringify(exported)).not.toBe(true);
    const offline = await connectLocalToolsMcp({
      REA_MCP_INPUT_SCHEMA_PROFILE: profile,
      REA_MCP_OUTPUT_SCHEMA_PROFILE: profile,
    });
    const imported = await offline.call("import_evidence_bundle", { path });
    expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
    expect(await sourcePage(offline.call, 0)).toMatchObject({
      items: [{ evidence_id: first.evidence_id }],
    });
  },
);

cliTest(
  "bounds byte-source pages and recovers an oversized source",
  async () => {
    const left = nativeMatchingInventory("1", [
      { address: "0x10", value: "left" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x20", value: "right" },
    ]);
    const [info] = nativeMatchingDetails("1", "0x10", "00".repeat(256));
    if (info === undefined) throw new Error("Missing synthetic body");
    const reads = Array.from({ length: 256 }, (_, index) => {
      const address = `0x${(16 + index).toString(16)}`;
      return createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
        operation: "read_bytes",
        parameters: { address, length: 1 },
        result: {
          address,
          requested_bytes: 1,
          returned_bytes: 1,
          bytes_hex: "00",
          complete: true,
        },
        limitations: [
          `${index}:` +
            "x".repeat(index === 0 ? 1_100_000 : index === 1 ? 6000 : 4500),
        ],
      });
    });
    const root = await createTestTempDirectory("rea-match-large-source-");
    const path = join(root, "inputs.json");
    await writeFile(
      path,
      JSON.stringify(createEvidenceBundle([left, right, info, ...reads])),
    );
    const { call } = await sharedMcp();
    const imported = await call("import_evidence_bundle", { path });
    expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
    const result = await call("match_native_functions", {
      left: reference(left.evidence_id),
      right: reference(right.evidence_id),
      left_observations: [info, ...reads].map((record) =>
        reference(record.evidence_id),
      ),
      detail: "summary",
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const parent = parseEvidence(result.structuredContent)
      .normalized_result as { parent_evidence_id: string };
    const oversized = await call("inspect_analysis_view", {
      source: reference(parent.parent_evidence_id),
      view: { kind: "function-matches", collection: "byte-sources" },
    });
    expect(parseMcpToolError(oversized).error).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "transport",
        reported_limits: {
          source_evidence_id: reads[0]!.evidence_id,
          next_offset: 1,
        },
      },
    });
    let offset = 1;
    const ids: string[] = [reads[0]!.evidence_id];
    let limited = false;
    while (true) {
      const reply = await call("inspect_analysis_view", {
        source: reference(parent.parent_evidence_id),
        view: {
          kind: "function-matches",
          collection: "byte-sources",
          offset,
          limit: 1000,
        },
      });
      expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
      const page = parseEvidence(reply.structuredContent).normalized_result as {
        byte_limited: boolean;
        items: { evidence_id: string; limitations: string[] }[];
        coverage: { total: number; next_offset: number | null };
      };
      limited ||= page.byte_limited;
      if (offset === 1)
        expect(page.items[0]?.limitations).toEqual(reads[1]!.limitations);
      ids.push(...page.items.map((item) => item.evidence_id));
      expect(page.coverage.total).toBe(256);
      if (page.coverage.next_offset === null) break;
      expect(page.coverage.next_offset).toBe(ids.length);
      offset = page.coverage.next_offset;
    }
    expect(limited).toBe(true);
    expect(ids).toEqual(reads.map((record) => record.evidence_id));
    const original = await call("get_evidence_bundle", {
      detail: "records",
      filters: { evidence_id: reads[0]!.evidence_id },
    });
    expect(original.isError, JSON.stringify(original)).not.toBe(true);
    expect(JSON.stringify(original.structuredContent)).toContain(
      reads[0]!.limitations[0],
    );
  },
);

cliTest(
  "oversized inline matching Evidence points back to the caller's original record",
  async () => {
    const left = nativeMatchingInventory("1", [
      { address: "0x10", value: "left" },
    ]);
    const right = nativeMatchingInventory("2", [
      { address: "0x20", value: "right" },
    ]);
    const [info] = nativeMatchingDetails("1", "0x10", "c3");
    if (info === undefined) throw new Error("Missing synthetic body");
    const read = createEvidence(
      nativeMatchingTarget("1"),
      nativeMatchingProvider,
      {
        operation: "read_bytes",
        parameters: { address: "0x10", length: 1 },
        result: {
          address: "0x10",
          requested_bytes: 1,
          returned_bytes: 1,
          bytes_hex: "c3",
          complete: true,
        },
        limitations: ["x".repeat(1_100_000)],
      },
    );
    const { call } = await sharedMcp();
    const match = await call("match_native_functions", {
      left,
      right,
      left_observations: [info, read],
      detail: "complete",
    });
    expect(match.isError, JSON.stringify(match)).not.toBe(true);
    const matchingEvidence = parseEvidence(match.structuredContent);
    const offline = await connectLocalToolsMcp();
    const page = await offline.call("inspect_analysis_view", {
      source: { kind: "inline", evidence: matchingEvidence },
      view: { kind: "function-matches", collection: "byte-sources" },
    });
    const error = parseMcpToolError(page).error;
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: {
          source_evidence_id: read.evidence_id,
          next_offset: 1,
        },
      },
    });
    const report = nativeFunctionMatchingSchema.parse(
      matchingEvidence.normalized_result,
    );
    expect(report.byte_sources).toEqual([
      {
        side: "left",
        evidence_id: read.evidence_id,
        limitations: read.limitations,
      },
    ]);
    const lookup = await offline.call("get_evidence_bundle", {
      detail: "records",
      filters: { evidence_id: read.evidence_id },
    });
    expect(lookup.isError, JSON.stringify(lookup)).not.toBe(true);
    expect(
      (lookup.structuredContent as { result: { records: unknown[] } }).result
        .records,
    ).toEqual([]);
  },
);
