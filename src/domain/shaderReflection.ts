import { Budget } from "./budget.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "./parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export const SHADER_RECORD_LIMIT = "shader-reflection-records";
export const SHADER_TEXT_LIMIT = "shader-reflection-text";

export class ShaderReflection {
  readonly #records = new Budget(4096);
  readonly #text = new Budget(1024 * 1024);
  constructor(readonly format: "dxbc" | "spirv") {}
  records(count: number, offset: number): void {
    this.#records.charge(count, () =>
      decodeLimit(
        this.format,
        "Shader reflection exceeds the retained record allowance",
        {
          name: SHADER_RECORD_LIMIT,
          maximum: this.#records.maximum,
          required: this.#records.used + count,
        },
        { offset, field: "records" },
      ),
    );
  }
  text(bytes: Buffer, offset: number, field: string): string {
    this.#text.charge(bytes.length, () =>
      decodeLimit(
        this.format,
        "Shader names exceed the retained UTF-8 allowance",
        {
          name: SHADER_TEXT_LIMIT,
          maximum: this.#text.maximum,
          required: this.#text.used + bytes.length,
        },
        { offset, field },
      ),
    );
    const decoded = decodeUtf8PreservingBomOrNull(bytes);
    if (decoded === null)
      throw malformedInput(this.format, `Invalid UTF-8 in ${field}`, {
        offset,
        field,
      });
    return decoded;
  }
}

export const shaderLimitation = (error: ParseFailureError): string => {
  if (error.kind === "limit") throw error;
  const { format, kind, offset, detail } = error.failure;
  return `${format} ${kind} at byte ${String(offset)}: ${detail}`;
};
