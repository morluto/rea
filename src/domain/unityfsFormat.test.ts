import { expect, it } from "vitest";
import { buildUnityFs } from "../../tests/fixtures/unityfs.js";
import {
  observeUnityFsHeader,
  readUnityFsHeaderFacts,
} from "./unityfsFormat.js";

const header = (bytes: Uint8Array) => observeUnityFsHeader(bytes);

it("observes complete header facts and delegates from the facts reader", () => {
  const bundle = buildUnityFs([{ path: "data", data: "x" }]);
  const observed = header(bundle);
  expect(observed).toMatchObject({
    state: "complete",
    facts: {
      formatVersion: 8,
      playerVersion: "5.x.x",
      engineVersion: "2021.3.32f1c1",
      declaredSize: BigInt(bundle.length),
      afterFixed: 52,
    },
  });
  expect(readUnityFsHeaderFacts(bundle)).toMatchObject({
    formatVersion: 8,
    engineVersion: "2021.3.32f1c1",
  });
});

it.each([1, 2, 3, 4, 5, 6, 7])(
  "reports a UnityFS signature cut after %i bytes as truncated",
  (availableBytes) => {
    expect(
      header(Buffer.from("UnityFS\0", "latin1").subarray(0, availableBytes)),
    ).toEqual({
      state: "truncated",
      availableBytes,
      requiredBytes: 8,
      lowerBound: false,
    });
  },
);

it("ignores bytes without the UnityFS signature", () => {
  expect(header(Buffer.alloc(0))).toBeUndefined();
});

it.each([
  [8, 34],
  [12, 34],
  [20, 41],
  [30, 51],
])(
  "reports a %i-byte UnityFS header cut inside a version string as truncated",
  (availableBytes, requiredBytes) => {
    const bundle = buildUnityFs([{ path: "data", data: "x" }]);
    expect(header(bundle.subarray(0, availableBytes))).toEqual({
      state: "truncated",
      availableBytes,
      requiredBytes,
      lowerBound: true,
    });
    expect(readUnityFsHeaderFacts(bundle.subarray(0, availableBytes))).toBe(
      undefined,
    );
  },
);

it("reports a header cut inside its fixed fields with the exact extent", () => {
  const bundle = buildUnityFs([{ path: "data", data: "x" }]);
  expect(header(bundle.subarray(0, 51))).toEqual({
    state: "truncated",
    availableBytes: 51,
    requiredBytes: 52,
    lowerBound: false,
  });
});

it.each([
  [
    "an unterminated string",
    Buffer.alloc(1025, 0x61),
    "player version is not NUL-terminated within 1024 bytes",
  ],
  [
    "invalid UTF-8",
    Buffer.from([0xff, 0]),
    "player version is not valid UTF-8",
  ],
] as const)(
  "reports a malformed player version with %s",
  (_, version, detail) => {
    const bytes = Buffer.concat([
      Buffer.from("UnityFS\0", "latin1"),
      Buffer.alloc(4),
      version,
    ]);
    expect(header(bytes)).toEqual({ state: "malformed", detail });
    expect(readUnityFsHeaderFacts(bytes)).toBeUndefined();
  },
);

it("reports malformed engine version bytes", () => {
  const bytes = Buffer.concat([
    Buffer.from("UnityFS\0", "latin1"),
    Buffer.alloc(4),
    Buffer.from("5.x.x\0", "latin1"),
    Buffer.alloc(1025, 0x61),
  ]);
  expect(header(bytes)).toEqual({
    state: "malformed",
    detail: "engine version is not NUL-terminated within 1024 bytes",
  });
});
