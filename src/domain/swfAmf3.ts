import type { SwfAmfValue } from "./formatMetadata/swfMetadata.js";

export class InvalidPacket extends Error {}

interface Trait {
  readonly name: string;
  readonly keys: string[];
  readonly dynamic: boolean;
}

interface Cursor {
  byte(): number;
  double(): number | string;
  text(length: number): string;
  hex(length: number): string;
  available(): number;
}

export class Amf3Values {
  readonly #strings: string[] = [];
  readonly #objects: { marker: number; index: number }[] = [];
  readonly #traits: Trait[] = [];

  constructor(private readonly input: Cursor) {}

  #uint() {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.input.byte();
      value = value * 128 + (b & 127);
      if (b < 128) return value;
    }
    return value * 256 + this.input.byte();
  }

  #string() {
    const header = this.#uint();
    if (!(header & 1)) {
      const stored = this.#strings[header >> 1];
      if (stored === undefined) throw new InvalidPacket();
      return stored;
    }
    if (header === 1) return "";
    const value = this.input.text(header >> 1);
    this.#strings.push(value);
    return value;
  }

  #trait(header: number) {
    if (!(header & 2)) {
      const stored = this.#traits[header >> 2];
      if (!stored) throw new InvalidPacket();
      return stored;
    }
    if (header & 4) throw new InvalidPacket();
    const count = header >> 4;
    if (count > this.input.available()) throw new InvalidPacket();
    const trait = {
      name: this.#string(),
      dynamic: Boolean(header & 8),
      keys: Array.from({ length: count }, () => this.#string()),
    };
    this.#traits.push(trait);
    return trait;
  }

  read(
    marker: number,
    index: number,
    put: (kind: SwfAmfValue["kind"], value?: SwfAmfValue["value"]) => void,
    child: (key: string | number) => void,
  ): void {
    switch (marker) {
      case 0:
        return put("undefined");
      case 1:
        return put("null");
      case 2:
      case 3:
        return put("boolean", marker === 3);
      case 4: {
        const value = this.#uint();
        return put(
          "integer",
          value >= 0x1000_0000 ? value - 0x2000_0000 : value,
        );
      }
      case 5:
        return put("number", this.input.double());
      case 6:
        return put("string", this.#string());
    }
    if (marker > 12) throw new InvalidPacket();
    const header = this.#uint();
    const count = header >> 1;
    if (!(header & 1)) {
      const entry = this.#objects[count];
      if (entry?.marker !== marker) throw new InvalidPacket();
      return put("reference", entry.index);
    }
    this.#objects.push({ marker, index });
    const dynamic = () => {
      for (let key = this.#string(); key; key = this.#string()) child(key);
    };
    switch (marker) {
      case 7:
      case 11:
        return put(
          marker === 7 ? "xml-document" : "xml",
          this.input.text(count),
        );
      case 8:
        if (count) throw new InvalidPacket();
        return put("date", this.input.double());
      case 9:
        if (count > this.input.available()) throw new InvalidPacket();
        put("array", count);
        dynamic();
        for (let i = 0; i < count; i++) child(i);
        return;
      case 10: {
        const trait = this.#trait(header);
        if (trait.name) put("typed-object", trait.name);
        else put("object");
        for (const key of trait.keys) child(key);
        if (trait.dynamic) dynamic();
        return;
      }
      case 12:
        return put("byte-array", this.input.hex(count));
      default:
        throw new InvalidPacket();
    }
  }
}
