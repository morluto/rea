import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type Tool } from "@modelcontextprotocol/client";
import { afterAll, expect, it, vi } from "vitest";
import { z } from "zod";

import { artifactMcpCall } from "../../../scripts/lib/artifact-e2e.mjs";
import { canonicalOutputSchema } from "../../../scripts/lib/canonical-output-schema.mjs";
import { createVerifierCommands } from "../../../scripts/lib/verify-commands.mjs";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const observationSchema = z.strictObject({
  accepted: z.boolean(),
  corruptedReplies: z.number().int().nonnegative(),
  error: z
    .strictObject({
      name: z.string(),
      message: z.string(),
      code: z.union([z.number(), z.string()]).nullable(),
    })
    .nullable(),
});

async function probe(mode: string) {
  const root = await createTestTempDirectory("rea-artifact-mcp-schema-");
  const target = join(root, "Fixture with spaces 雨.app");
  await mkdir(join(target, "Contents", "Resources"), { recursive: true });
  await writeFile(
    join(target, "Contents", "Info.plist"),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.rea.schema-probe</string></dict></plist>',
  );
  const owner = await createVerifierCommands();
  const { stdout } = await withVerifierCleanup(
    () =>
      owner.exec(
        process.execPath,
        [
          fileURLToPath(
            new URL(
              "../../fixtures/artifactMcpVerifierProbe.mjs",
              import.meta.url,
            ),
          ),
          mode,
          target,
        ],
        { timeout: 25_000 },
      ),
    [() => owner.close()],
  );
  return observationSchema.parse(JSON.parse(stdout));
}

it("rejects a corrupted canonical path in a real resource admission reply", async () => {
  const result = await probe("corrupt");
  expect(result.accepted).toBe(false);
  expect(result.corruptedReplies).toBe(1);
  expect(result.error).toMatchObject({
    name: "ProtocolError",
    code: -32602,
    message: expect.stringMatching(/output schema.*canonical_path/u),
  });
});

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const STATUS = { name: "binary_session", arguments: {} };
const statusTool: Tool = {
  name: STATUS.name,
  inputSchema: { type: "object" },
};

const bindingClient = (tools: readonly Tool[] = [statusTool]) => {
  const client = new Client(
    { name: "artifact-binding-probe", version: "1" },
    { jsonSchemaValidator: schemaValidation },
  );
  const connection = vi.spyOn(client, "getServerVersion");
  const reconnect = () =>
    connection.mockReturnValue({ name: "rea", version: "1" });
  reconnect();
  return {
    client,
    reconnect,
    list: vi
      .spyOn(client, "listTools")
      .mockResolvedValue({ tools: [...tools] }),
    call: vi.spyOn(client, "callTool").mockResolvedValue({ content: [] }),
  };
};

it("shares cold and warm bindings, forwards the timeout and rebinds after reconnect", async () => {
  const { client, reconnect, list, call } = bindingClient();
  await Promise.all([
    artifactMcpCall(client, STATUS, { timeout: 12_345 }),
    artifactMcpCall(client, STATUS),
  ]);
  await artifactMcpCall(client, STATUS);
  expect(list).toHaveBeenCalledTimes(1);
  expect(
    call.mock.calls.map(([, options]) => options?.timeout ?? null).sort(),
  ).toEqual([12_345, null, null]);
  expect(call.mock.calls[0]?.[1]).toMatchObject({
    toolDefinition: { outputSchema: canonicalOutputSchema(STATUS.name) },
  });
  reconnect();
  await artifactMcpCall(client, STATUS);
  expect(list).toHaveBeenCalledTimes(2);
});

it("rejects a supplied schema override before dispatching that call", async () => {
  const { client, call } = bindingClient();
  const options = { timeout: 1000, toolDefinition: statusTool };
  await expect(artifactMcpCall(client, STATUS, options)).rejects.toThrow(
    /owns the advertised schema/u,
  );
  expect(call).not.toHaveBeenCalled();
});

it("rejects a catalog that names one tool twice", async () => {
  const { client, call } = bindingClient([
    statusTool,
    {
      ...statusTool,
      outputSchema: { type: "object", required: ["__rea_wrong_schema"] },
    },
  ]);
  await expect(artifactMcpCall(client, STATUS)).rejects.toThrow(
    /Duplicate MCP tool/u,
  );
  expect(call).not.toHaveBeenCalled();
});

it("preserves cancellation received during final transport cleanup", async () => {
  const result = await probe("cancel-finalization");
  expect(result.accepted).toBe(false);
  expect(result.error?.message).toBe("cancelled during final cleanup");
});

it("retains a work failure when cancellation arrives during cleanup", async () => {
  const result = await probe("failure-cancel-finalization");
  expect(result.accepted).toBe(false);
  expect(result.error?.message).toBe("work failed before cancellation");
});
