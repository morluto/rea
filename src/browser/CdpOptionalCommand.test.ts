import { expect, it } from "vitest";

import type { CdpConnection } from "./CdpConnection.js";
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
  } as unknown as CdpConnection;
  const limitations: string[] = [];
  for (const isLocalStorage of [true, false])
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
    );
  expect(limitations).toEqual([
    "DOMStorage.getDOMStorageItems was unavailable from this browser target.",
  ]);
});
