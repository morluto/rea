import { expect, it } from "vitest";

import { CdpMalformedReply } from "./protocol/CdpCommands.js";
import { CdpCommandRejection } from "./CdpCommandRejection.js";
import { optionalCdpCommand } from "./CdpOptionalCommand.js";

it("reports an unavailable optional method once across repeated reads", async () => {
  const connection = {
    send: async (method: string) => {
      throw new CdpCommandRejection(
        "inspect_web_page",
        method,
        -32_601,
        "Method not found",
      );
    },
  };
  const limitations = ["existing observation"];
  for (const isLocalStorage of [true, false])
    expect(
      await optionalCdpCommand(
        { connection, sessionId: undefined },
        "DOMStorage.getDOMStorageItems",
        {
          storageId: {
            securityOrigin: "https://allowed.test",
            isLocalStorage,
          },
        },
        limitations,
      ),
    ).toEqual({ ok: false, error: { _tag: "CdpCommandUnavailable" } });
  await optionalCdpCommand(
    { connection, sessionId: undefined },
    "Browser.getVersion",
    {},
    limitations,
  );
  expect(limitations).toEqual([
    "existing observation",
    "DOMStorage.getDOMStorageItems was unavailable from this browser target.",
    "Browser.getVersion was unavailable from this browser target.",
  ]);
});

it("preserves each malformed reply and propagates other failures without repeating the limitation", async () => {
  const method = "Browser.getVersion";
  const limitations: string[] = [];
  const read = (cause: Error) =>
    optionalCdpCommand(
      {
        connection: {
          send: async () => {
            throw cause;
          },
        },
        sessionId: undefined,
      },
      method,
      {},
      limitations,
    );
  for (const pointer of ["/product", "/protocolVersion"]) {
    const reply = new CdpMalformedReply("inspect_web_page", {
      command: method,
      pointer,
      issue: "expected a string",
    });
    const result = await read(reply);
    if (result.ok || result.error._tag !== "CdpMalformedReply")
      throw new Error("Expected a malformed reply");
    expect(result.error.reply).toBe(reply);
  }
  const failure = new CdpCommandRejection(
    "inspect_web_page",
    method,
    -32_602,
    "Invalid params",
  );
  await expect(read(failure)).rejects.toBe(failure);
  expect(limitations).toEqual([
    "Browser.getVersion returned a malformed result; the section that reads it is incomplete.",
  ]);
});
