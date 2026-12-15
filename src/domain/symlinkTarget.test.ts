import { expect, it } from "vitest";

import { observedSymlinkTarget } from "./symlinkTarget.js";

it("decodes a UTF-8 target as text and keeps its stored bytes as hex", () => {
  expect(observedSymlinkTarget(Buffer.from("target/file", "utf8"))).toEqual({
    text: "target/file",
    hex: Buffer.from("target/file", "utf8").toString("hex"),
  });
});

it("leaves an undecodable target without invented text and keeps the bytes", () => {
  // 0xff is not a valid UTF-8 lead byte, so no text spelling is proposed.
  const raw = Buffer.from([0x74, 0xff, 0x2f]);
  expect(observedSymlinkTarget(raw)).toEqual({
    text: null,
    hex: "74ff2f",
  });
});
