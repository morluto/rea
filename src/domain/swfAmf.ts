import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { jsonValueByteLength } from "./jsonValueByteLength.js";
import { Budget } from "./budget.js";
import type {
  SwfAmfPacket,
  SwfAmfValue,
} from "./formatMetadata/swfMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import {
  Amf3Values,
  InvalidPacket,
  type Collection,
  type Packed,
} from "./swfAmf3.js";

class AmfReader {
  #offset = 2;
  readonly #values = new Budget(4096);
  readonly #input: BinaryReader;

  readonly #strings: Budget;

  constructor(bytes: Buffer, maximum: number) {
    this.#strings = new Budget(maximum);
    this.#input = new BinaryReader(bytes, false, "swf");
  }

  #take(size: number) {
    const offset = this.#offset;
    this.#offset += size;
    return offset;
  }

  #byte() {
    return this.#input.u8(this.#take(1));
  }

  #short() {
    return this.#input.u16(this.#take(2));
  }

  #word() {
    return this.#input.u32(this.#take(4));
  }

  #double() {
    const value = this.#input.f64(this.#take(8));
    if (Object.is(value, -0)) return "-0";
    return Number.isFinite(value) ? value : String(value);
  }

  #text(size = this.#short()) {
    const value = decodeUtf8PreservingBomOrNull(
      this.#input.range(this.#take(size), size, "AMF string"),
    );
    if (value === null) throw new InvalidPacket();
    return value;
  }

  #boolean() {
    const value = this.#byte();
    if (value > 1) throw new InvalidPacket();
    return value === 1;
  }

  #body() {
    const size = this.#word();
    const start = this.#offset;
    const values: SwfAmfValue[] = [];
    const refs: number[] = [];
    const amf3 = new Amf3Values({
      byte: () => this.#byte(),
      boolean: () => this.#boolean(),
      double: () => this.#double(),
      text: (length) => this.#text(length),
      hex: (length) => {
        if (length * 2 > this.#strings.remaining) throw new InvalidPacket();
        return this.#input
          .range(this.#take(length), length, "AMF ByteArray")
          .toString("hex");
      },
      available: () => this.#values.remaining,
    });
    const read = (
      parent: number | null,
      key: SwfAmfValue["key"],
      depth: number,
      source: "amf0" | "amf3" | Packed = "amf0",
    ): void => {
      if (depth > 32 || !this.#values.tryCharge(1)) throw new InvalidPacket();
      const index = values.length;
      const marker = source === "amf0" ? this.#byte() : 17;
      const put = (
        kind: SwfAmfValue["kind"],
        value: SwfAmfValue["value"] = null,
        collection?: Collection,
      ) => {
        for (const field of [key, value, collection?.type_name]) {
          if (
            typeof field === "string" &&
            !this.#strings.tryCharge(Buffer.byteLength(field))
          )
            throw new InvalidPacket();
        }
        values.push({
          parent,
          key,
          kind,
          value,
          ...(marker === 17 ? { encoding: 3 as const } : {}),
          ...collection,
        });
      };
      if (source === "int") return put("integer", this.#word() | 0);
      if (source === "uint") return put("integer", this.#word());
      if (source === "double") return put("number", this.#double());
      if (marker === 17)
        return amf3.read(this.#byte(), index, put, (field, packed) =>
          read(index, field, depth + 1, packed ?? "amf3"),
        );
      switch (marker) {
        case 0:
          return put("number", this.#double());
        case 1:
          return put("boolean", this.#boolean());
        case 2:
          return put("string", this.#text());
        case 5:
          return put("null");
        case 6:
          return put("undefined");
        case 7: {
          const target = refs[this.#short()];
          if (target === undefined) throw new InvalidPacket();
          return put("reference", target);
        }
        case 3:
        case 8:
        case 16: {
          refs.push(index);
          if (marker === 16) put("typed-object", this.#text());
          else if (marker === 8) put("ecma-array", this.#word());
          else put("object");
          while (true) {
            const name = this.#text();
            if (!name && this.#input.u8(this.#offset) === 9) {
              this.#offset++;
              return;
            }
            read(index, name, depth + 1);
          }
        }
        case 10: {
          refs.push(index);
          const count = this.#word();
          put("array", count);
          if (count > this.#values.remaining) throw new InvalidPacket();
          for (let i = 0; i < count; i++) read(index, i, depth + 1);
          return;
        }
        case 11: {
          const value = this.#double();
          if (this.#short() !== 0) throw new InvalidPacket();
          return put("date", value);
        }
        case 12:
          return put("string", this.#text(this.#word()));
        case 15:
          return put("xml", this.#text(this.#word()));
        default:
          throw new InvalidPacket();
      }
    };
    read(null, null, 0);
    if (size !== 0xffff_ffff && this.#offset - start !== size)
      throw new InvalidPacket();
    return values;
  }

  #count() {
    const count = this.#short();
    if (count > this.#values.remaining) throw new InvalidPacket();
    return count;
  }

  packet(): SwfAmfPacket {
    const headers = Array.from({ length: this.#count() }, () => ({
      name: this.#text(),
      must_understand: this.#boolean(),
      values: this.#body(),
    }));
    const messages = Array.from({ length: this.#count() }, () => ({
      target_uri: this.#text(),
      response_uri: this.#text(),
      values: this.#body(),
    }));
    if (!messages.length || this.#offset !== this.#input.bytes.length)
      throw new InvalidPacket();
    return { version: this.#input.u8(1) === 3 ? 3 : 0, headers, messages };
  }
}

export const readAmfPacket = (
  bytes: Buffer,
  budget: Budget,
): { amf?: SwfAmfPacket } => {
  if (
    bytes.length < 15 ||
    bytes[0] !== 0 ||
    (bytes[1] !== 0 && bytes[1] !== 3) ||
    bytes.length > budget.remaining
  )
    return {};
  try {
    const amf = new AmfReader(bytes, budget.remaining).packet();
    if (budget.tryCharge(jsonValueByteLength(amf, budget.remaining)))
      return { amf };
  } catch (cause) {
    if (!(
      cause instanceof InvalidPacket || cause instanceof BinaryFormatFailure
    ))
      throw cause;
  }
  return {};
};
