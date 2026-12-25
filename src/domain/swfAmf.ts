import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { jsonValueByteLength } from "./jsonValueByteLength.js";
import { Budget } from "./budget.js";
import type {
  SwfAmfPacket,
  SwfAmfValue,
} from "./formatMetadata/swfMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

class InvalidPacket extends Error {}

class AmfReader {
  #offset = 2;
  readonly #values = new Budget(4096);
  readonly #input: BinaryReader;

  constructor(bytes: Buffer) {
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
    const read = (
      parent: number | null,
      key: SwfAmfValue["key"],
      depth: number,
    ): void => {
      if (depth > 32 || !this.#values.tryCharge(1)) throw new InvalidPacket();
      const index = values.length;
      const put = (
        kind: SwfAmfValue["kind"],
        value: SwfAmfValue["value"] = null,
      ) => {
        values.push({ parent, key, kind, value });
      };
      const marker = this.#byte();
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
          put("date", this.#double());
          this.#short();
          return;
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
    return { version: 0, headers, messages };
  }
}

export const readAmfPacket = (
  bytes: Buffer,
  budget: Budget,
): { amf?: SwfAmfPacket } => {
  if (
    bytes.length < 15 ||
    bytes[0] !== 0 ||
    bytes[1] !== 0 ||
    bytes.length > budget.remaining
  )
    return {};
  try {
    const amf = new AmfReader(bytes).packet();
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
