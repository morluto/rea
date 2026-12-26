import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import {
  captureOutput,
  captureResultOutput,
  failingDestination,
} from "../../support/cli/capturedOutput.js";
import { Writable } from "node:stream";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import { cliFailureOutcome, logCliOutcome } from "../../../src/cliLogging.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { ArtifactOperationError } from "../../../src/domain/artifactOperationError.js";
import { silentLogger } from "../../../src/logger.js";
import {
  cliEvidencePublicationReceipt,
  recordCliEvidencePublication,
  withCliEvidencePublication,
} from "../../../src/cli/cliEvidencePublication.js";

const metadata = { command: "fixture", duration: "1ms" };

const formattingFailureValue = (
  cause = new RangeError("Invalid string length"),
) =>
  new Proxy(
    {},
    {
      ownKeys: () => {
        throw cause;
      },
    },
  );

it("keeps receipts isolated across concurrent invocations", async () => {
  const results = await Promise.all(
    ["first", "second"].map((path) =>
      withCliEvidencePublication(async () => {
        recordCliEvidencePublication({ path, bytes: 1 });
        await Promise.resolve();
        return cliEvidencePublicationReceipt();
      }),
    ),
  );
  expect(results).toEqual([
    { path: "first", bytes: 1 },
    { path: "second", bytes: 1 },
  ]);
  expect(cliEvidencePublicationReceipt()).toBeUndefined();
});

it("retains a publication receipt after formatting recovery leaves the invocation context", async () => {
  const { output, text: readOutput } = captureResultOutput([]);
  if (output === undefined) throw new Error("Missing output owner");
  await withCliEvidencePublication(async () => {
    recordCliEvidencePublication({ path: "/tmp/result.json", bytes: 123 });
    expect(await output.write(formattingFailureValue(), metadata)).toBe(true);
  });
  expect(cliEvidencePublicationReceipt()).toBeUndefined();
  expect(
    await output.recoverFormattingFailure(
      new RangeError("Invalid string length"),
    ),
  ).toBe(false);
  expect(output.error).toMatchObject({
    code: "resource_constraint",
    details: {
      diagnostics: {
        evidence_bundle: { path: "/tmp/result.json", bytes: 123 },
      },
    },
  });
  expect(readOutput()).toContain("/tmp/result.json");
});

it.each([
  { format: "md", value: "\u0000", window: false },
  { format: "toon", value: "\ud800", window: false },
  { format: "toon", value: "\ud800", window: true },
] as const)(
  "retains the committed receipt when $format cannot encode output (token window: $window)",
  async ({ format, value, window }) => {
    const receipt = { path: "/authored/retained.json", bytes: 123 };
    const { output, text: readOutput } = captureResultOutput([
      "--format",
      format,
      ...(window ? ["--token-limit", "1000"] : []),
    ]);
    if (output === undefined) throw new Error("Missing output owner");
    await withCliEvidencePublication(async () => {
      recordCliEvidencePublication(receipt);
      expect(await output.write({ value }, metadata)).toBe(true);
    });
    expect(output.error).toMatchObject({
      code: "invalid_request",
      details: { diagnostics: { evidence_bundle: receipt } },
    });
    expect(readOutput()).toContain(receipt.path);
  },
);

describe("CLI formatting stage admission", () => {
  it("captures thrown integrity failures without re-reading diagnostics during recovery", async () => {
    const previousExitCode = process.exitCode;
    try {
      const value = await logCliOutcome(silentLogger, "fixture", async () => {
        throw new ArtifactOperationError("inspect_artifact", "integrity", {
          logicalPath: "entry.js",
          declaredSha256: "a".repeat(64),
          calculatedSha256: "b".repeat(64),
          unpacked: false,
        });
      });
      Object.defineProperty(value.value as object, "details", {
        get() {
          throw new Error("Diagnostics were interpreted again");
        },
      });
      expect(value.failurePayload).toBe(value.value);
      expect(
        value.failure?.kind === "analysis" && value.failure.identity,
      ).toEqual({
        code: "artifact_integrity_mismatch",
        category: "integrity_mismatch",
        retryable: false,
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("declines a string limit before the command has a result", async () => {
    const { output } = captureResultOutput([]);
    expect(
      await output?.recoverFormattingFailure(
        new RangeError("Invalid string length"),
      ),
    ).toBe(false);
  });

  it.each([
    new Error("Invalid string length"),
    new RangeError("Maximum call stack size exceeded"),
    new Error("operation failed"),
    Object.assign(new Error("Cannot create a Buffer"), {
      code: "ERR_BUFFER_TOO_LARGE",
    }),
    new RangeError("Invalid array length"),
  ])("preserves unrelated formatting failures (%s)", async (cause) => {
    const { output, text } = captureResultOutput(["--format", "md"]);
    if (output === undefined) throw new Error("Missing output owner");
    await expect(
      output.write(formattingFailureValue(cause), metadata),
    ).rejects.toBe(cause);
    expect(text()).toBe("");
    expect(output.handled).toBe(false);
  });

  it("keeps command RangeErrors distinct from post-result formatting capacity failures", async () => {
    const output = createCliResultOutput(
      parseCliOutputArguments([]),
      new Writable(),
    );
    if (output === undefined) throw new Error("Missing output owner");
    const cli = createCommandCli(output);
    registerCliCommand(cli, "fixture", {
      run: () => {
        throw new RangeError("Invalid string length");
      },
    });
    let text = "";
    let status = 0;
    await cli.serve(["fixture"], {
      stdout: (part) => {
        text += part;
      },
      exit: (code) => {
        status = code;
      },
    });
    expect(status).toBe(1);
    expect(text).toContain("UNKNOWN");
    expect(text).not.toContain("resource_constraint");
    expect(output.error).toBeUndefined();
  });
});

describe("CLI formatting recovery outcomes", () => {
  it.each([
    new RangeError("Invalid string length"),
    Object.assign(
      new Error("Cannot create a string longer than 0x1fffffe8 characters"),
      { code: "ERR_STRING_TOO_LONG" },
    ),
  ])("formats a recovered Markdown result for %s", async (cause) => {
    const { output, text: readOutput } = captureResultOutput([
      "--format",
      "md",
    ]);
    expect(await output?.write(formattingFailureValue(cause), metadata)).toBe(
      true,
    );
    expect(output?.error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        resource: "memory",
        reported_limits: { format: "md", formatted_characters: null },
      },
    });
    const text = readOutput();
    expect(text).toContain("resource_constraint");
    expect(text).toContain("original result was not written");
    expect(output?.failed).toBe(false);
  });

  it("retains ownership if the recovery document cannot be written", async () => {
    const cause = new RangeError("Invalid string length");
    const output = createCliResultOutput(
      parseCliOutputArguments([]),
      failingDestination(cause),
    );
    await expect(
      output?.write(formattingFailureValue(cause), metadata),
    ).rejects.toBe(cause);
    expect(output?.handled).toBe(true);
    expect(output?.failed).toBe(true);
    expect(await output?.recoverFormattingFailure(cause)).toBe(false);
  });

  it("does not replace a failed destination, even for the same RangeError", async () => {
    const cause = new RangeError("Invalid string length");
    const output = createCliResultOutput(
      parseCliOutputArguments(["--json"]),
      failingDestination(cause),
    );
    await expect(
      output?.write({ result: "completed" }, { ...metadata }),
    ).rejects.toBe(cause);
    expect(output?.handled).toBe(true);
    expect(output?.failed).toBe(true);
    expect(await output?.recoverFormattingFailure(cause)).toBe(false);
  });

  it.each([
    { code: "ENOSPC", retryable: true },
    { code: "EDQUOT", retryable: true },
    { code: "EFBIG", retryable: false },
  ] as const)(
    "classifies TOON $code staging exhaustion",
    async ({ code, retryable }) => {
      let reads = 0;
      const cause = Object.defineProperty(
        new Error("TOON staging failed"),
        "code",
        {
          get: () => (++reads === 1 ? code : undefined),
        },
      );
      const { output } = captureResultOutput(["--format", "toon"]);
      if (output === undefined) throw new Error("Missing output owner");

      expect(await output.write(formattingFailureValue(cause), metadata)).toBe(
        true,
      );
      expect(output.error).toMatchObject({
        code: "resource_constraint",
        retryable,
        details: {
          resource: "capacity",
          reported_limits: { system_code: code },
        },
      });
      expect(reads).toBe(1);
    },
  );

  it("retains the original failure identity and ignores large details on recovery", async () => {
    const { output, text: readOutput } = captureResultOutput([]);
    const previousExitCode = process.exitCode;
    try {
      const value = await logCliOutcome(silentLogger, "fixture", async () =>
        cliFailureOutcome({
          code: "target_unavailable",
          category: "unavailable",
          message: "The operation did not complete.",
          retryable: false,
          remediation: { action: "Check the selected path." },
          details: { partial_observation: { text: "captured" } },
        }),
      );
      Object.defineProperty(value.value as object, "details", {
        get() {
          throw new RangeError("Invalid string length");
        },
      });
      expect(await output?.write(value, metadata)).toBe(true);
      expect(output?.error).toMatchObject({
        code: "resource_constraint",
        details: {
          resource: "memory",
          reported_limits: {
            formatted_characters: null,
            original_failure: {
              code: "target_unavailable",
              category: "unavailable",
            },
          },
        },
      });
      const text = readOutput();
      expect(text).toContain("--format json");
      expect(text).not.toContain("partial_observation");
      expect(
        await output?.recoverFormattingFailure(
          new RangeError("Invalid string length"),
        ),
      ).toBe(false);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

describe("CLI formatting capacity recovery for each presentation", () => {
  const presentations = [
    { name: "default TOON", arguments: [] },
    { name: "human TOON", arguments: [], terminal: true },
    { name: "full TOON", arguments: ["--full-output"] },
    { name: "TOON token count", arguments: ["--token-count"] },
    { name: "TOON token window", arguments: ["--token-limit", "3"] },
    {
      name: "full TOON token window",
      arguments: ["--full-output", "--token-limit", "3"],
    },
    { name: "YAML", arguments: ["--format", "yaml"] },
    { name: "full YAML", arguments: ["--format", "yaml", "--full-output"] },
    { name: "Markdown", arguments: ["--format", "md"] },
    { name: "full Markdown", arguments: ["--format", "md", "--full-output"] },
    {
      name: "Markdown token window",
      arguments: ["--format", "md", "--token-limit", "3"],
    },
  ] as const;

  const oversizedFailure = async () => {
    const previousExitCode = process.exitCode;
    try {
      const value = await logCliOutcome(silentLogger, "fixture", async () =>
        cliFailureOutcome({
          code: "target_unavailable",
          category: "unavailable",
          message: "The operation did not complete.",
          retryable: false,
          remediation: { action: "Check the selected path." },
          details: {},
        }),
      );
      Object.defineProperty(value.value as object, "details", {
        get() {
          throw new RangeError("Invalid string length");
        },
      });
      return value;
    } finally {
      process.exitCode = previousExitCode;
    }
  };

  it.for(
    presentations.flatMap((presentation) =>
      (["success", "failure"] as const).map((outcome) => ({
        ...presentation,
        outcome,
      })),
    ),
  )(
    "$name returns a typed formatting constraint after $outcome",
    async ({ outcome, ...presentation }) => {
      const { destination, text: readOutput } = captureOutput();
      Object.assign(destination, { isTTY: "terminal" in presentation });
      const options = parseCliOutputArguments(presentation.arguments);
      const output = createCliResultOutput(options, destination);
      if (output === undefined) throw new Error("Missing output owner");
      const value =
        outcome === "success"
          ? { result: formattingFailureValue() }
          : await oversizedFailure();
      const previousExitCode = process.exitCode;
      try {
        expect(await output.write(value, metadata)).toBe(true);
      } finally {
        process.exitCode = previousExitCode;
      }
      expect(output.failed).toBe(false);
      expect(output.error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          resource: "memory",
          reported_limits: {
            format: options.format,
            formatted_characters: null,
            ...(outcome === "failure"
              ? {
                  original_failure: {
                    code: "target_unavailable",
                    category: "unavailable",
                  },
                }
              : {}),
          },
          refusal: {
            kind: "fixed_ceiling",
            operation: "fixture",
            allowance: "The JavaScript runtime single-string length limit",
            allowance_kind: "output",
          },
        },
      });
      expect(output.error?.remediation.action).toContain(
        "This refusal may leave a completed report or Evidence record to retrieve",
      );
      expect(output.error?.remediation.action).toContain(
        "complete CLI JSON can stream the result without this allowance",
      );
      const text = readOutput();
      expect(text).toContain("resource_constraint");
      expect(text).toContain("--format json");
      expect(text).toContain("formatted_characters");
      expect(text).not.toContain("[truncated:");
      if (outcome === "failure") expect(text).toContain("target_unavailable");
      if (options.fullOutput) expect(text).toContain(metadata.duration);
      else expect(text).not.toContain(metadata.duration);
      if (options.format === "yaml") {
        const document: unknown = parseYaml(text);
        const recovered = options.fullOutput
          ? (document as { error: unknown }).error
          : document;
        expect(analysisErrorProjectionSchema.parse(recovered)).toMatchObject({
          code: "resource_constraint",
          details: { reported_limits: { formatted_characters: null } },
        });
        if (options.fullOutput)
          expect(document).toMatchObject({
            ok: false,
            meta: { command: "fixture" },
          });
      }
      if (options.format === "md" && options.fullOutput) {
        expect(text).toMatch(/^## ok\n\nfalse$/m);
        expect(text).toMatch(/^## error\.code\n\nresource_constraint$/m);
      }
    },
  );
});
