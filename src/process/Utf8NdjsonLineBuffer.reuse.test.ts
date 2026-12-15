import { expect, it } from "vitest";
import { Utf8NdjsonLineBuffer } from "./Utf8NdjsonLineBuffer.js";

for (const prefix of ["", "0\n"]) {
  it("owns partial records after draining " + JSON.stringify(prefix), () => {
    const lines = new Utf8NdjsonLineBuffer(() => 128);
    const input = Buffer.from(prefix + "12");
    const complete = [...lines.pushRaw(input)];
    expect(complete).toHaveLength(prefix === "" ? 0 : 1);
    input.fill(57);
    expect([...lines.pushRaw(Buffer.from("3\n"))]).toEqual([
      { ok: true, value: "123" },
    ]);
  });
}
