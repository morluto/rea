import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  appleIpsBytes,
  appleIpsRosettaBytes,
} from "../fixtures/binaryDiagnostics/appleIps.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { appleIpsSchema } from "../../src/domain/native/appleIps.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createAppleIpsService } from "../../src/composition/binaryDiagnostics/appleIps.js";
import { analysisErrorRemediationAction } from "../../src/domain/analysisErrorPresentation.js";
import { canonicalOutputSchema } from "../fixtures/canonicalOutputSchema.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";

const ipsMcp = lazyLocalToolsMcp();

cliTest(
  "decodes escape-dense IPS text within the selected Node heap",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apple-ips-escaped-");
    const path = join(root, "escaped.ips");
    const name = "\n".repeat(7_500_000);
    await writeFile(
      path,
      `{"bug_type":"309"}\n${JSON.stringify({ procName: name, threads: [], usedImages: [] })}`,
    );
    const result = await cli.run({
      arguments: [
        "inspect-apple-ips",
        path,
        "--max-file-bytes",
        "16777216",
        "--json",
      ],
      environment: { NODE_OPTIONS: "--max-old-space-size=256" },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_apple_ips").outputSchema.parse(
      result.json,
    );
    const actual = evidence.normalized_result.process.name;
    expect(actual?.length).toBe(name.length);
    expect(
      createHash("sha256")
        .update(actual ?? "")
        .digest("hex"),
    ).toBe(createHash("sha256").update(name).digest("hex"));
    expect(evidence.normalized_result.coverage.status).toBe("complete");
  },
);

cliTest(
  "matches IPS budget refusals and crash reports across CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apple-ips-cli-");
    const path = join(root, "report.ips");
    await writeFile(path, appleIpsBytes());
    const constrained = await cli.run({
      arguments: [
        "inspect-apple-ips",
        path,
        "--max-integer-text-bytes",
        "1",
        "--json",
      ],
    });
    expect(constrained.exitCode, constrained.stderr).toBe(1);
    expect(constrained.json).toMatchObject({
      code: "resource_constraint",
      remediation: {
        action: expect.stringContaining("max_integer_text_bytes"),
      },
      details: {
        reported_limits: { boundary: "integer_text", maximum: 1 },
      },
    });
    const result = await cli.run({
      arguments: ["inspect-apple-ips", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_apple_ips").outputSchema.parse(
      result.json,
    );

    expect(evidence.normalized_result.exception?.type).toBe("EXC_BAD_ACCESS");
    expect(evidence.normalized_result.images[0]?.uuid).toBe(
      "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
    );
    const { client, call } = await ipsMcp();
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_apple_ips",
    );
    if (advertised === undefined)
      throw new Error("Missing advertised IPS output schema");
    const inputSchema: Record<string, unknown> = advertised.inputSchema;
    const outputSchema: Record<string, unknown> = canonicalOutputSchema(
      advertised.name,
    );
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const selected = { path, max_integer_text_bytes: 1 };
    expect(ajv.validate(inputSchema, selected)).toBe(true);
    const limited = await call("inspect_apple_ips", selected);
    expect(limited.isError).toBe(true);
    const { error } = parseMcpToolError(limited);
    const limit = error.details?.limit;
    if (!isRecord(limit)) throw new Error("Missing IPS integer limit");
    expect(limit).not.toHaveProperty("cli_flag");
    expect(constrained.json).toEqual({
      ...error,
      details: {
        ...error.details,
        limit: { ...limit, cli_flag: "--max-integer-text-bytes" },
      },
      remediation: {
        action: expect.stringContaining("max_integer_text_bytes"),
      },
    });
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "capacity",
        reason: expect.stringContaining(path),
        reported_limits: { boundary: "integer_text", maximum: 1 },
      },
    });
    const service = createAppleIpsService();
    const refusal = await service
      .inspect(selected)
      .finally(() => service.close());
    if (refusal.ok)
      throw new Error("Expected the selected integer budget to refuse");
    expect(error.remediation.action).toContain("max_integer_text_bytes");
    expect(error.remediation.action).toBe(
      analysisErrorRemediationAction(refusal.error),
    );
    const response = await call("inspect_apple_ips", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expectCliMcpEvidenceParity(result.json, response.structuredContent, path);
    const reply = parseEvidence(response.structuredContent);
    const report = appleIpsSchema.parse(reply.normalized_result);
    expect(reply.operation).toBe("inspect_apple_ips");
    expect(report.metadata.bug_type).toBe("309");
    expect(report.threads[0]?.registers[0]).toMatchObject({
      name: "x0",
      value: {
        decimal: "9594637537912899908",
        hex: "0x8527000193ed4944",
      },
    });
    expect(report.classification.status).toBe("unclassified");
    const unsupported = {
      ...reply,
      normalized_result: {
        ...report,
        metadata: { ...report.metadata, bug_type: "288" },
      },
    };
    expect(ajv.validate(outputSchema, unsupported)).toBe(false);
    const match = {
      rule: "watchdog",
      fields: [{ name: "termination.code", value: "2343432205" }],
    };
    for (const [status, matches, accepted] of [
      ["classified", [], false],
      ["classified", [match], true],
      ["unclassified", [match], false],
      ["unclassified", [], true],
    ] as const) {
      expect(
        ajv.validate(outputSchema, {
          ...reply,
          normalized_result: { ...report, classification: { status, matches } },
        }),
      ).toBe(accepted);
    }
  },
);
it("checks malformed IPS reports and rejects relative paths over stdio MCP", async () => {
  const { call } = await ipsMcp();
  const root = await createTestTempDirectory("rea-apple-ips-mcp-");
  const whitespacePath = join(root, "non-json-whitespace.ips");
  await writeFile(
    whitespacePath,
    Buffer.concat([appleIpsBytes(), Buffer.from("\f")]),
  );
  const whitespace = await call("inspect_apple_ips", { path: whitespacePath });
  expect(whitespace.isError).toBe(true);
  expect(parseMcpToolError(whitespace).error.code).toBe("unsupported_target");

  const malformedPath = join(root, "malformed-uuid.ips");
  await writeFile(malformedPath, appleIpsBytes({ uuid: "malformed/report" }));
  const malformed = await call("inspect_apple_ips", { path: malformedPath });
  expect(malformed.isError, JSON.stringify(malformed.content)).not.toBe(true);
  const partial = appleIpsSchema.parse(
    parseEvidence(malformed.structuredContent).normalized_result,
  );
  expect(partial.coverage.status).toBe("partial");
  expect(partial.coverage.type_mismatches).toEqual([
    {
      path: "body.usedImages[0].uuid",
      expected: expect.stringMatching(
        /32 hexadecimal UUID digits.*optional.*hyphens/iu,
      ),
      observed: "malformed UUID string",
      recorded_value: "malformed/report",
    },
  ]);
  const indexPath = join(root, "unresolved-indexes.ips");
  await writeFile(
    indexPath,
    '{"bug_type":"309"}\n{"faultingThread":5,"threads":[{"frames":[{"imageIndex":-1},{"imageIndex":4294967296}]}],"usedImages":[]}',
  );
  const indexes = await call("inspect_apple_ips", { path: indexPath });
  expect(indexes.isError, JSON.stringify(indexes.content)).not.toBe(true);
  const unresolved = appleIpsSchema.parse(
    parseEvidence(indexes.structuredContent).normalized_result,
  );
  expect(unresolved.faulting_thread).toBe(5);
  expect(unresolved.threads[0]?.frames[0]?.role).toBe("unknown");
  expect(unresolved.coverage.status).toBe("partial");
  expect(
    unresolved.coverage.type_mismatches.map(
      (mismatch) => mismatch.recorded_integer,
    ),
  ).toEqual(["5", "-1", "4294967296"]);
  const relative = await call("inspect_apple_ips", { path: "report.ips" });
  expect(relative.isError).toBe(true);
  expect(parseMcpToolError(relative).error).toMatchObject({
    code: "invalid_request",
    details: { operation: "inspect_apple_ips" },
  });
});

cliTest(
  "preserves empty IPS source text through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apple-ips-empty-");
    const path = join(root, "empty.ips");
    await writeFile(
      path,
      '{"bug_type":"309","":0}\n{"procName":"","osVersion":"","threads":[{"threadState":{"":0},"frames":[{"symbol":""}]}],"usedImages":[{"arch":"","uuid":"","path":""}],"":0}',
    );
    const cliReply = await cli.run({
      arguments: ["inspect-apple-ips", path, "--json"],
    });
    expect(cliReply.exitCode, cliReply.stderr).toBe(0);
    const { call } = await ipsMcp();
    const mcpReply = await call("inspect_apple_ips", { path });
    expect(mcpReply.isError, JSON.stringify(mcpReply.content)).not.toBe(true);
    for (const reply of [cliReply.json, mcpReply.structuredContent]) {
      const report =
        toolContract("inspect_apple_ips").outputSchema.parse(
          reply,
        ).normalized_result;
      expect(report.metadata.unlisted_keys).toEqual([""]);
      expect(report.unlisted_body_keys).toEqual([""]);
      expect(report.process.name).toBe("");
      expect(report.process.os_version).toEqual({ form: "text", text: "" });
      expect(report.threads[0]?.registers[0]?.name).toBe("");
      expect(report.threads[0]?.frames[0]?.recorded_symbol).toBe("");
      expect(report.images[0]).toMatchObject({
        arch: "",
        uuid: null,
        uuid_unknown: true,
        path: "",
      });
      expect(report.coverage.type_mismatches).toContainEqual(
        expect.objectContaining({
          path: "body.usedImages[0].uuid",
          recorded_value: "",
        }),
      );
      expect(report.classification.status).toBe("unclassified");
    }
  },
);

cliTest(
  "keeps producer-shaped Rosetta registers through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apple-ips-rosetta-");
    const path = join(root, "translated.ips");
    await writeFile(path, appleIpsRosettaBytes());
    const cliReply = await cli.run({
      arguments: ["inspect-apple-ips", path, "--json"],
    });
    expect(cliReply.exitCode, cliReply.stderr).toBe(0);
    const { call } = await ipsMcp();
    const mcpReply = await call("inspect_apple_ips", { path });
    expect(mcpReply.isError, JSON.stringify(mcpReply.content)).not.toBe(true);
    for (const reply of [cliReply.json, mcpReply.structuredContent]) {
      const report =
        toolContract("inspect_apple_ips").outputSchema.parse(
          reply,
        ).normalized_result;
      expect(report.threads[0]?.state_flavor).toBe("x86_THREAD_STATE");
      expect(report.threads[0]?.registers.map(({ name }) => name)).toEqual([
        "rbp",
        "r12",
        "rosetta.tmp2",
        "rosetta.tmp1",
        "rosetta.tmp0",
        "rbx",
      ]);
      expect(report.threads[0]?.registers[2]?.value.decimal).toBe(
        "140706223703876",
      );
      expect(report.coverage).toMatchObject({
        status: "complete",
        registers: 6,
        type_mismatches: [],
      });
    }

    const malformedPath = join(root, "translated-malformed.ips");
    await writeFile(malformedPath, appleIpsRosettaBytes("invalid"));
    const malformedReply = await cli.run({
      arguments: ["inspect-apple-ips", malformedPath, "--json"],
    });
    expect(malformedReply.exitCode, malformedReply.stderr).toBe(0);
    const malformed = toolContract("inspect_apple_ips").outputSchema.parse(
      malformedReply.json,
    ).normalized_result;
    expect(malformed.coverage).toMatchObject({
      status: "partial",
      registers: 5,
      type_mismatches: [
        {
          path: "body.threads[0].threadState.rosetta.tmp1.value",
          expected: "integer",
          observed: "string",
        },
      ],
    });
    expect(malformed.threads[0]?.registers.at(-1)?.name).toBe("rbx");
  },
);

cliTest(
  "resolves a relative IPS path against the working directory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-apple-ips-cli-rel-");
    await writeFile(join(root, "report.ips"), appleIpsBytes());
    const result = await cli.run({
      arguments: ["inspect-apple-ips", "report.ips", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_apple_ips").outputSchema.parse(
      result.json,
    );
    expect(evidence.normalized_result.process.name).toBe("rea-crash-fixture");
    expect(evidence.subject?.local_path).toBe(join(root, "report.ips"));
  },
);
