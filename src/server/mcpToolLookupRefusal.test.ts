import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { expect, it, onTestFinished, vi } from "vitest";
import { EvidenceMcpServerCore } from "./EvidenceMcpServerCore.js";
import {
  type ExcludedToolFamily,
  excludedFamilyRecovery,
} from "./mcpToolLookupRefusal.js";
import { createToolResultDelivery } from "./toolResult.js";

const fixture = async () => {
  const server = new EvidenceMcpServerCore(
    { name: "lookup", version: "1" },
    {},
    undefined,
    createToolResultDelivery(16_384),
  );
  server.registerTool("binary_session", {}, () => ({ content: [] }));
  server.registerTool("hidden_probe", {}, () => ({ content: [] }));
  server.enableProgressiveCatalog();
  const dispatch = vi.fn(() => {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "No such operation.",
    );
  });
  server.server.setRequestHandler("tools/call", dispatch);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "lookup-client", version: "1" });
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  });
  await server.connect(remote);
  await client.connect(local);
  return {
    client,
    dispatch,
    call: (name: string) => client.callTool({ name, arguments: {} }),
  };
};

it.each([
  ["missing_probe", "not advertised"],
  ["hidden_probe", "Call discover_tools"],
])(
  "rejects %s from the connection catalog before SDK dispatch",
  async (name, action) => {
    const { call, dispatch } = await fixture();
    await expect(call(name)).rejects.toMatchObject({
      code: ProtocolErrorCode.InvalidParams,
      message: expect.stringContaining(action),
    });
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it.each([
  {
    code: ProtocolErrorCode.InvalidRequest,
    message: "Tool binary_session disabled",
  },
  { code: ProtocolErrorCode.InvalidParams, message: "Tool beta disabled" },
  {
    code: ProtocolErrorCode.InvalidParams,
    message: "Tool binary_session not found in input",
  },
  {
    code: ProtocolErrorCode.InvalidParams,
    message: "Tool binary_session not found",
  },
])(
  "preserves a protocol error from a loaded tool ($message)",
  async (error) => {
    const { call, dispatch } = await fixture();
    dispatch.mockImplementationOnce(() => {
      throw new ProtocolError(error.code, error.message);
    });
    await expect(call("binary_session")).rejects.toMatchObject(error);
    expect(dispatch).toHaveBeenCalledTimes(1);
  },
);

it("preserves SDK validation for malformed calls to unavailable tools", async () => {
  const { client, dispatch } = await fixture();
  const malformed = async (name: string) => {
    try {
      await client.request({
        method: "tools/call",
        params: { name, arguments: [] },
      });
    } catch (cause) {
      if (!(cause instanceof ProtocolError)) throw cause;
      return { code: cause.code, message: cause.message };
    }
    throw new Error("Expected invalid tool arguments");
  };
  const control = await malformed("binary_session");
  expect(control).toMatchObject({
    code: ProtocolErrorCode.InvalidParams,
    message: expect.stringContaining("arguments"),
  });
  expect(await malformed("missing_probe")).toEqual(control);
  expect(await malformed("hidden_probe")).toEqual(control);
  expect(dispatch).not.toHaveBeenCalled();
});

const excluded = (
  selected: string,
  family: ExcludedToolFamily["family"],
  selector: ExcludedToolFamily["selector"] = family,
): ExcludedToolFamily => ({
  kind: "excluded",
  family,
  selector,
  selected: new Set(selected.split(",")),
});

it.each([
  [
    excluded("session", "application", "views"),
    "--tool-families session,views",
  ],
  [excluded("application", "session"), "--tool-pack evidence"],
  [excluded("session", "artifact"), "--tool-pack files"],
  [
    excluded("native,session", "artifact"),
    "--tool-families native,session,artifact",
  ],
  [
    excluded("views,session", "application"),
    "--tool-families session,application",
  ],
])("keeps the selected families when recommending %o", (missing, option) => {
  expect(excludedFamilyRecovery(missing)).toContain(
    `setup --client <id> ${option}.`,
  );
});

it("recommends application once for a mixed request for views and settings", () => {
  const view = excluded("managed", "application", "views");
  const settings = excluded("managed", "application");
  for (const [first, other] of [
    [view, settings],
    [settings, view],
  ] as const)
    expect(excludedFamilyRecovery(first, [other])).toContain(
      "--tool-families managed,application.",
    );
});
