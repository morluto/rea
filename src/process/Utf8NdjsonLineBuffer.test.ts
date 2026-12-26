import { describe, expect, it, vi } from "vitest";

import { ok } from "../domain/result.js";
import {
  Utf8NdjsonLineBuffer,
  Utf8NdjsonOversizeError,
} from "./Utf8NdjsonLineBuffer.js";

const texts = (lines: Iterable<{ ok: boolean; value?: string }>): string[] =>
  Array.from(lines, (line) => {
    if (!line.ok || line.value === undefined)
      throw new Error("expected a decoded line");
    return line.value;
  });

describe("UTF-8 NDJSON line buffer", () => {
  it("resumes buffered lines on empty or nonempty input and discards them on reset", () => {
    const lines = new Utf8NdjsonLineBuffer(() => 128);
    const consumeFirst = (chunk: string, wanted: string) => {
      const iterator = lines.push(Buffer.from(chunk));
      expect(iterator.next()).toEqual({ value: ok(wanted), done: false });
      iterator.return(undefined);
    };

    consumeFirst("first\nsecond\nthird\npartial", "first");
    expect(texts(lines.push(Buffer.alloc(0)))).toEqual(["second", "third"]);
    consumeFirst(" line\nkeep\n", "partial line");
    expect(texts(lines.push(Buffer.from("new\n")))).toEqual(["keep", "new"]);

    consumeFirst("discard me\nqueued\nand partial", "discard me");
    lines.reset();
    expect(texts(lines.push(Buffer.from("after reset\n")))).toEqual([
      "after reset",
    ]);
  });

  it.each([
    { projection: "bridge", expected: ["é", "second"] },
    { projection: "raw", expected: ["\uFEFF é ", " \t", " second "] },
  ] as const)(
    "preserves the $projection whitespace policy across fragments",
    ({ projection, expected }) => {
      const lines = new Utf8NdjsonLineBuffer(() => 64);
      const encoded = Buffer.from("\uFEFF é \n \t\n second \n unfinished");
      const cut = encoded.indexOf(0xc3) + 1;
      const push = (chunk: Buffer) =>
        projection === "bridge" ? lines.push(chunk) : lines.pushRaw(chunk);
      expect(texts(push(encoded.subarray(0, cut)))).toEqual([]);
      expect(texts(push(encoded.subarray(cut)))).toEqual(expected);
      expect(texts(push(Buffer.from(" line\n")))).toEqual(
        projection === "bridge" ? ["unfinished line"] : [" unfinished line"],
      );
    },
  );

  it("preserves an unexpected decoder failure without classifying it as malformed UTF-8", () => {
    const failure = new RangeError("controlled decoder failure");
    const decode = vi
      .spyOn(TextDecoder.prototype, "decode")
      .mockImplementationOnce(() => {
        throw failure;
      });
    try {
      const lines = new Utf8NdjsonLineBuffer(() => 1024 * 1024);
      let observed;
      try {
        Array.from(lines.push(Buffer.from("valid\n")));
      } catch (cause: unknown) {
        observed = cause;
      }
      expect(observed).toBe(failure);
    } finally {
      decode.mockRestore();
    }
  });

  it("keeps completed lines when malformed UTF-8 stops a frame or EOF validation", () => {
    const lines = new Utf8NdjsonLineBuffer(() => 64);
    const malformed = { kind: "malformed", format: "ndjson" };
    const yielded = [
      ...lines.push(Buffer.from([0x61, 0x0a, 0xff, 0x0a, 0x62, 0x0a, 0xff])),
    ];
    expect(yielded).toMatchObject([
      ok("a"),
      { ok: false, error: { failure: malformed } },
    ]);
    expect(texts(lines.push(Buffer.alloc(0)))).toEqual(["b"]);
    expect(lines.finish()).toMatchObject({
      ok: false,
      error: { failure: malformed },
    });

    lines.reset();
    expect(lines.finish()).toEqual(ok(null));
  });

  it.each(["", "partial"])(
    "releases a drained full frame with tail %j",
    (tail) => {
      const bytes = 64 * 1024;
      const lines = new Utf8NdjsonLineBuffer(() => bytes);
      expect(texts(lines.push(Buffer.alloc(bytes, 0x78)))).toEqual([]);
      const iterator = lines.push(Buffer.from(`\n${tail}`));
      expect(iterator.next()).toEqual({
        done: false,
        value: ok("x".repeat(bytes)),
      });
      if (tail === "") iterator.return(undefined);
      else expect(iterator.next().done).toBe(true);

      const retained = lines.retainedTail();
      expect(retained.pendingBytes).toBe(tail.length);
      expect(retained.backingBytes).toBeLessThanOrEqual(
        tail.length === 0 ? 0 : Buffer.poolSize,
      );
      if (tail !== "") {
        expect(texts(lines.push(Buffer.from(" line\n")))).toEqual([
          "partial line",
        ]);
      }
    },
  );

  it.each([
    { boundary: "tail", ending: "y" },
    { boundary: "line", ending: "y\n" },
  ] as const)(
    "discards a $boundary above the newly reduced byte ceiling",
    ({ boundary, ending }) => {
      let maximumBytes = 17;
      const lines = new Utf8NdjsonLineBuffer(() => maximumBytes);
      const prefix = Buffer.alloc(16, 0x78);
      expect([...lines.push(prefix)]).toEqual([]);

      maximumBytes = 16;
      const refused = [...lines.push(Buffer.from(ending))];
      expect(refused).toHaveLength(1);
      const refusal = refused[0]?.ok ? undefined : refused[0]?.error;
      expect(refusal).toBeInstanceOf(Utf8NdjsonOversizeError);
      expect(refusal).toMatchObject({
        maximumBytes: 16,
        observedBytes: 17,
        boundary,
        failure: {
          kind: "limit",
          format: "ndjson",
          limit: { name: "ndjson-line-bytes", maximum: 16 },
        },
      });
      expect(lines.retainedTail()).toEqual({
        pendingBytes: 0,
        backingBytes: 0,
      });

      maximumBytes = 17;
      expect(
        texts(lines.push(Buffer.concat([prefix, Buffer.from("y\n")]))),
      ).toEqual(["x".repeat(16) + "y"]);
    },
  );
});

it("owns unread lines and partial bytes when the consumer returns the input slab", () => {
  const lines = new Utf8NdjsonLineBuffer(() => 128);
  const chunk = Buffer.from("1\n2\n3");
  const iterator = lines.pushRaw(chunk);
  expect(iterator.next().value).toEqual(ok("1"));
  iterator.return(undefined);
  chunk.fill(0x39);
  expect(texts(lines.pushRaw(Buffer.from("4\n")))).toEqual(["2", "34"]);
});
it("releases a large slab after early return with a short unread line", () => {
  const lines = new Utf8NdjsonLineBuffer(() => Buffer.poolSize * 4);
  const chunk = Buffer.alloc(Buffer.poolSize * 4, 0x61);
  chunk.write("\nx\n", chunk.length - 3);
  const iterator = lines.push(chunk);
  iterator.next();
  iterator.return(undefined);
  expect(lines.retainedTail().backingBytes).toBeLessThanOrEqual(
    Buffer.poolSize,
  );
  expect(texts(lines.push(Buffer.alloc(0)))).toEqual(["x"]);
});

it.each(["exact", "trimmed"] as const)(
  "preserves the next frame while a malformed %s frame is yielded",
  (mode) => {
    const lines = new Utf8NdjsonLineBuffer(() => 128);
    const chunk = Buffer.from([0xff, 10, 0x32, 10]);
    const iterator =
      mode === "exact" ? lines.pushRaw(chunk) : lines.push(chunk);
    expect(iterator.next().value).toMatchObject({ ok: false });
    chunk.fill(0);
    expect(iterator.next().done).toBe(true);
    expect(texts(lines.pushRaw(Buffer.alloc(0)))).toEqual(["2"]);
  },
);

it("releases the backing allocation of an empty input view", () => {
  const lines = new Utf8NdjsonLineBuffer(() => 128);
  const empty = Buffer.allocUnsafeSlow(65536).subarray(0, 0);
  expect(texts(lines.push(empty))).toEqual([]);
  expect(lines.retainedTail()).toEqual({ pendingBytes: 0, backingBytes: 0 });
});

it("releases a large backing store while awaiting a split character", () => {
  const bytes = Buffer.alloc(Buffer.poolSize * 4);
  const encoded = Buffer.from("界\n");
  encoded.copy(bytes, 0, 0, 2);
  const lines = new Utf8NdjsonLineBuffer(() => 4);
  expect([...lines.push(bytes.subarray(0, 2))]).toEqual([]);
  expect(lines.retainedTail().pendingBytes).toBe(2);
  expect(lines.retainedTail().backingBytes).toBeLessThanOrEqual(
    Buffer.poolSize,
  );
  expect(texts(lines.push(encoded.subarray(2)))).toEqual(["界"]);
});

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

it("bounds storage for thousands of one-byte fragments and preserves their order", () => {
  const count = 32768;
  const lines = new Utf8NdjsonLineBuffer(() => count);
  const byte = Buffer.alloc(1);
  for (let index = 0; index < count; index++) {
    byte[0] = index % 2 === 0 ? 97 : 98;
    for (const line of lines.pushRaw(byte))
      throw new Error(JSON.stringify(line));
  }
  expect(lines.retainedTail().backingBytes).toBeLessThanOrEqual(count * 2);
  expect(texts(lines.push(Buffer.from("\n")))).toEqual([
    "ab".repeat(count / 2),
  ]);
  expect(lines.retainedTail()).toEqual({ pendingBytes: 0, backingBytes: 0 });
});

it.each([
  { label: "complete", bytes: Buffer.from("abcé"), result: ok(null) },
  {
    label: "split",
    bytes: Buffer.from("abcé").subarray(0, -1),
    result: {
      ok: false,
      error: { failure: { kind: "malformed", format: "ndjson" } },
    },
  },
])(
  "decodes only used bytes at EOF with a $label UTF-8 tail",
  ({ bytes, result }) => {
    const lines = new Utf8NdjsonLineBuffer(() => 32);
    expect(texts(lines.pushRaw(bytes.subarray(0, 3)))).toEqual([]);
    expect(texts(lines.pushRaw(bytes.subarray(3)))).toEqual([]);
    expect(lines.retainedTail().backingBytes).toBeGreaterThan(bytes.length);

    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      const finished = lines.finish();
      expect(decode).toHaveBeenCalledTimes(1);
      const [input] = decode.mock.calls[0]!;
      expect(input?.byteLength).toBe(bytes.length);
      expect(input).toEqual(bytes);
      expect(finished).toMatchObject(result);
    } finally {
      decode.mockRestore();
    }
  },
);
