import { expect, it } from "vitest";

import { buildCpioOdc } from "./MacosPkg.fixture.js";
import { inventoryCompressedArchive } from "./CpioOdc.js";

it("rejects cpio member names with bytes after their NUL terminator", () => {
  const archive = buildCpioOdc([
    {
      name: "ignored",
      nameBytes: Buffer.from("safe.txt\0hidden.txt", "latin1"),
      mode: 0o100644,
      data: Buffer.from("x"),
    },
  ]);
  expect(inventoryCompressedArchive(archive)).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { format: "macos-pkg", field: "name" },
    },
  });
});
