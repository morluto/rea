import { Budget } from "../budget.js";
import { getManyValues, isMany, none, type Many } from "stream-chain/defs.js";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { MAX_JSON_DEPTH } from "../jsonValue.js";
import { isHostLimitFailure } from "../parseFailure.js";
import { strictUtf8Decoder } from "../strictUtf8.js";

const OPEN_API_VERSION_KEY = "openapi";

export const openApiVersionMatch = (version: string): RegExpExecArray | null =>
  /^3\.([012])\.(?:0|[1-9][0-9]*)$/u.exec(version);

type Tokenize = (input: string | typeof none) => Many<Token> | typeof none;

export class OpenApiJsonIdentity {
  readonly #decoder = strictUtf8Decoder("preserve");
  readonly #containers = new Budget(MAX_JSON_DEPTH + 1);
  readonly #tokens = jsonParser({
    streamKeys: false,
    packStrings: false,
    streamNumbers: false,
    maxDepth: this.#containers.maximum,
  }) as Tokenize;
  #version = false;
  #matched = false;
  #text = "";

  write(bytes: Uint8Array): boolean {
    for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
      const chunk = bytes.subarray(offset, offset + 64 * 1024);
      if (!this.#accept(chunk)) return false;
    }
    return true;
  }

  finish(): boolean {
    return this.#accept() && this.#matched;
  }

  #accept(bytes?: Uint8Array): boolean {
    try {
      const text = this.#decoder.decode(bytes, { stream: bytes !== undefined });
      return this.#feed(text) && (bytes !== undefined || this.#feed(none));
    } catch (cause: unknown) {
      if (isHostLimitFailure(cause)) throw cause;
      return false;
    }
  }

  #feed(value: string | typeof none): boolean {
    const tokens = this.#tokens(value);
    if (!isMany(tokens)) return true;
    for (const token of getManyValues(tokens)) {
      if (token.name === "endObject" || token.name === "endArray") {
        this.#containers.refund(1);
        continue;
      }
      if (token.name === "numberValue" && !Number.isFinite(Number(token.value)))
        return false;
      if (token.name === "startObject" || token.name === "startArray") {
        if (!this.#containers.tryCharge(1)) return false;
      } else if (this.#containers.remaining === 0) return false;
      else if (this.#containers.used === 1) this.#readRoot(token);
    }
    return true;
  }

  #readRoot(token: Token): void {
    if (token.name === "keyValue") {
      this.#version = token.value === OPEN_API_VERSION_KEY;
      if (this.#version) this.#matched = false;
    } else if (this.#version && token.name === "stringChunk") {
      this.#text += token.value;
    } else if (this.#version && token.name === "endString") {
      this.#matched = openApiVersionMatch(this.#text) !== null;
      this.#text = "";
    }
  }
}
