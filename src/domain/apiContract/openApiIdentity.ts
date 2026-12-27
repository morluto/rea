import { getManyValues, isMany, none, type Many } from "stream-chain/defs.js";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { MAX_JSON_DEPTH } from "../jsonValue.js";
import { isHostLimitFailure } from "../parseFailure.js";
import { strictUtf8Decoder } from "../strictUtf8.js";

const OPEN_API_VERSION_KEY = "openapi";

export const openApiVersionMatch = (version: string): RegExpExecArray | null =>
  /^3\.([012])\.(?:0|[1-9][0-9]*)$/u.exec(version);

type Tokenize = (input: string | typeof none) => Many<Token> | typeof none;

interface JsonContainer {
  key?: string;
  invalidKeys?: Set<string | undefined>;
}

export class OpenApiJsonIdentity {
  readonly #decoder = strictUtf8Decoder("preserve");
  readonly #containers: JsonContainer[] = [];
  readonly #tokens = jsonParser({
    streamKeys: false,
    packStrings: false,
    streamNumbers: false,
    maxDepth: MAX_JSON_DEPTH + 1,
  }) as Tokenize;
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
      if (token.name === "startObject" || token.name === "startArray") {
        this.#containers.push({});
        continue;
      }
      if (token.name === "endObject" || token.name === "endArray") {
        const child = this.#containers.pop();
        if (child?.invalidKeys?.size) {
          const parent = this.#containers.at(-1);
          if (parent === undefined) return false;
          markInvalid(parent);
        }
        continue;
      }
      const current = this.#containers.at(-1);
      if (current === undefined) return false;
      if (token.name === "keyValue") {
        current.key = token.value;
        current.invalidKeys?.delete(current.key);
      }
      if (
        this.#containers.length > MAX_JSON_DEPTH ||
        (token.name === "numberValue" && !Number.isFinite(Number(token.value)))
      )
        markInvalid(current);
      if (this.#containers.length === 1 && current.key === OPEN_API_VERSION_KEY)
        this.#readVersion(token);
    }
    return true;
  }

  #readVersion(token: Token): void {
    if (token.name === "keyValue") this.#matched = false;
    else if (token.name === "stringChunk") {
      this.#text += token.value;
    } else if (token.name === "endString") {
      this.#matched = openApiVersionMatch(this.#text) !== null;
      this.#text = "";
    }
  }
}

const markInvalid = (container: JsonContainer): void => {
  (container.invalidKeys ??= new Set()).add(container.key);
};
