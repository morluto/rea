import { concatBytes as concat } from "../../tests/fixtures/bufferConcat.js";
import { uint32BE } from "../native/BinaryInteger.fixture.js";

const pad4 = (bytes: Buffer): Buffer => {
  const pad = (4 - (bytes.length % 4)) % 4;
  return pad === 0 ? bytes : concat(bytes, Buffer.alloc(pad));
};

const chunk = (name: string, payload: Buffer): Buffer =>
  concat(Buffer.from(name, "latin1"), uint32BE(payload.length), pad4(payload));

const encodeAtoms = (names: readonly string[], utf8 = true): Buffer =>
  concat(
    uint32BE(names.length),
    ...names.map((name) => {
      const encoded = Buffer.from(name, utf8 ? "utf8" : "latin1");
      return concat(Buffer.from([encoded.length]), encoded);
    }),
  );

const encodeRows = (rows: readonly (readonly number[])[]): Buffer =>
  concat(uint32BE(rows.length), ...rows.flatMap((row) => row.map(uint32BE)));

/** Inert structural container with exact chunk payloads, not executable code. */
export const erlangBeamChunksFixture = (
  chunks: readonly (readonly [name: string, payload: Buffer])[],
): Buffer => {
  const form = concat(
    Buffer.from("BEAM", "latin1"),
    ...chunks.map(([name, payload]) => chunk(name, payload)),
  );
  return concat(Buffer.from("FOR1", "latin1"), uint32BE(form.length), form);
};

/** Legacy atom/export container, with an optional exact AtU8 alternate payload. */
export const erlangBeamLegacyAtomsFixture = (utf8Payload?: Buffer): Buffer => {
  return erlangBeamChunksFixture([
    ["Atom", encodeAtoms(["demo", "ÿ"], false)],
    ...(utf8Payload === undefined ? [] : [["AtU8", utf8Payload] as const]),
    ["ExpT", encodeRows([[2, 0, 1]])],
  ]);
};

/** Hand-authored BEAM IFF with AtU8, Code, ExpT, ImpT and FunT chunks. */
export const erlangBeamFixture = (module = "beam_fixture"): Buffer => {
  const atomNames = [
    module,
    "module_info",
    "start",
    "erlang",
    "get_module_info",
  ];
  const codeHeader = concat(
    uint32BE(16),
    uint32BE(0),
    uint32BE(169),
    uint32BE(4),
    uint32BE(2),
    Buffer.from("code"),
  );
  return erlangBeamChunksFixture([
    ["AtU8", encodeAtoms(atomNames)],
    ["Code", codeHeader],
    [
      "ExpT",
      encodeRows([
        [3, 0, 2],
        [2, 0, 1],
        [2, 1, 3],
      ]),
    ],
    ["ImpT", encodeRows([[4, 5, 1]])],
    ["FunT", encodeRows([[3, 1, 4, 0, 0, 42]])],
  ]);
};

/** BEAM form that declares table counts and does not store row bodies. */
export const erlangBeamDeclaredRowsFixture = (
  counts: readonly (readonly [string, number])[],
): Buffer =>
  erlangBeamChunksFixture(
    counts.map(([name, count]) => [name, uint32BE(count)]),
  );

/** BEAM table frames with all declared fixed-width row bytes present. */
export const erlangBeamRowsFixture = (
  counts: readonly (readonly ["ExpT" | "ImpT" | "LocT" | "FunT", number])[],
): Buffer =>
  erlangBeamChunksFixture(
    counts.map(([name, count]) => {
      const payload = Buffer.alloc(4 + count * (name === "FunT" ? 24 : 12));
      payload.writeUInt32BE(count);
      return [name, payload] as const;
    }),
  );

/**
 * Compiler-produced BEAM: `erlc +deterministic` from Erlang/OTP 29 (compiler
 * 10.0.2), which writes the OTP 28+ compact AtU8 layout. Source:
 *
 *     -module(rea_beam_fixture).
 *     -export([hello/1]).
 *     hello(Name) -> lists:reverse(Name).
 */
export const erlangBeamOtp29Fixture = (): Buffer =>
  Buffer.from(
    [
      "Rk9SMQAAAixCRUFNQXRVOAAAAE3////5CBByZWFfYmVhbV9maXh0dXJlUGhlbGxv",
      "UGxpc3RzcHJldmVyc2WwbW9kdWxlX2luZm9gZXJsYW5n8GdldF9tb2R1bGVfaW5m",
      "bwAAAENvZGUAAABFAAAAEAAAAAAAAAC1AAAABwAAAAMBEJkQAhIiEAEgThAAATCZ",
      "AAISUgABQEASA04QEAFQmQACElIQAWBAAxNAEgNOICADAAAAU3RyVAAAAABJbXBU",
      "AAAAKAAAAAMAAAADAAAABAAAAAEAAAAGAAAABwAAAAEAAAAGAAAABwAAAAJFeHBU",
      "AAAAKAAAAAMAAAAFAAAAAQAAAAYAAAAFAAAAAAAAAAQAAAACAAAAAQAAAAJNZXRh",
      "AAAALYNsAAAAAWgCdxBlbmFibGVkX2ZlYXR1cmVzbAAAAAF3Cm1heWJlX2V4cHJq",
      "agAAAExvY1QAAAAEAAAAAEF0dHIAAAAng2wAAAABaAJ3A3ZzbmwAAAABbhAAVsr2",
      "2jNBkgUGfacAt0GWcGpqAENJbmYAAAAbg2wAAAABaAJ3B3ZlcnNpb25rAAYxMC4w",
      "LjJqAERiZ2kAAABCg2gDdw1kZWJ1Z19pbmZvX3YxdxFlcmxfYWJzdHJhY3RfY29k",
      "ZWgCdwRub25lbAAAAAF3DWRldGVybWluaXN0aWNqAABMaW5lAAAAFQAAAAAAAAAA",
      "AAAAAwAAAAEAAAAAMQAAAFR5cGUAAAAKAAAABAAAAAEf/wAA",
    ].join(""),
    "base64",
  );
