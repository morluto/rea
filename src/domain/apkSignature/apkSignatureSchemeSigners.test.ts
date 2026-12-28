import { u32 } from "../../../tests/fixtures/apkSignature/integers.js";
import { expect, it } from "vitest";

import { decodeSigners } from "./apkSignatureSchemes.js";

it.each(["v2", "v3", "v3.1"] as const)(
  "refuses a %s scheme block that declares no signers",
  (version) => {
    expect(decodeSigners(Uint8Array.from(u32(0)), version)).toMatchObject({
      ok: false,
      error: {
        kind: "malformed-signer",
        detail: expect.stringContaining("no signers") as string,
      },
    });
  },
);
