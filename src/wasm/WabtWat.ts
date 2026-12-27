import { readLeb128, ULEB32 } from "../domain/leb128.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { WabtAdmissionError } from "./WabtAdmissionError.js";
import { parseWabtInterface } from "./WabtInterface.js";
import { watString, watStringEnd } from "./WabtString.js";
import { watCommentEnd } from "./WabtComment.js";
import { err, ok, type Result } from "../domain/result.js";

const LAST_WABT_NAME_MAP_SUBSECTION = 11;

interface WabtNameMetadataFailure {
  readonly _tag: "WabtNameMetadataFailure";
  readonly reason: string;
  readonly partial: readonly string[];
}

const moduleNames = (
  bytes: Uint8Array,
): Result<readonly string[], WabtNameMetadataFailure> => {
  const names: string[] = [];
  let offset = 0;
  const uint32 = (end: number): number => {
    const read = readLeb128(bytes, offset, end, ULEB32);
    if ("failure" in read)
      throw new WabtAdmissionError("incomplete_name_metadata");
    offset = read.next;
    return Number(read.value);
  };
  try {
    let previousType = -1;
    while (offset < bytes.length) {
      const type = uint32(bytes.length);
      if (type <= previousType)
        throw new WabtAdmissionError("name_subsection_order");
      previousType = type;
      const size = uint32(bytes.length);
      const end = offset + size;
      if (end > bytes.length)
        throw new WabtAdmissionError("incomplete_name_metadata");
      if (type === 0) {
        const length = uint32(end);
        const nameEnd = offset + length;
        if (nameEnd > end)
          throw new WabtAdmissionError("incomplete_module_name");
        names.push(
          decodeStrictUtf8(bytes.subarray(offset, nameEnd), "preserve"),
        );
        if (nameEnd !== end)
          throw new WabtAdmissionError("unfinished_module_name");
      } else if (type <= LAST_WABT_NAME_MAP_SUBSECTION) {
        uint32(end);
      }
      offset = end;
    }
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    return err({
      _tag: "WabtNameMetadataFailure",
      reason: cause.message,
      partial: names,
    });
  }
  return ok(names);
};

export const parseWabtWat = (text: string, maximumInterfaceBytes?: number) => {
  if (!/^\(module(?:\s|\))/u.test(text))
    throw new WabtAdmissionError("unsupported_module_prefix");
  const forms: string[] = [];
  const imports: string[] = [];
  const exports: string[] = [];
  const customSectionNames: string[] = [];
  const debugModuleNames: string[] = [];
  let debugNameMetadata: "not-present" | "complete" | "uninterpretable" =
    "not-present";
  let depth = 0;
  let start = 0;
  let closed = false;
  const boundaries = /[()";]/gu;
  for (let index = 0; index < text.length; index++) {
    if (depth > 0) {
      boundaries.lastIndex = index;
      const boundary = boundaries.exec(text);
      if (boundary === null) break;
      index = boundary.index;
    }
    const char = text[index];
    const commentEnd = watCommentEnd(text, index);
    if (commentEnd !== undefined) {
      index = commentEnd - 1;
      continue;
    }
    if (char === '"') {
      if (depth === 0) throw new WabtAdmissionError("unexpected_string");
      index = watStringEnd(text, index + 1) - 1;
      continue;
    }
    if (char === "(") {
      if (closed) throw new WabtAdmissionError("unexpected_second_module");
      depth++;
      if (depth === 2) start = index;
    } else if (char === ")") {
      if (depth === 2) {
        const form = text.slice(start, index + 1);
        if (
          /^\((?:type|rec|import|export|func|table|memory|global|tag)\s/u.test(
            form,
          )
        )
          forms.push(form);
        if (/^\(import\s/u.test(form)) imports.push(form);
        else if (/^\(export\s/u.test(form)) exports.push(form);
        else if (/^\(@custom\s/u.test(form)) {
          const prefix = /^\(@custom\s+"/u.exec(form);
          if (prefix === null)
            throw new WabtAdmissionError("unsupported_custom_name");
          const nameString = watString(form, prefix[0].length);
          const name = decodeStrictUtf8(nameString.bytes, "preserve");
          customSectionNames.push(name);
          if (name === "name") {
            const payloadPrefix = /^\s+"/u.exec(form.slice(nameString.end));
            if (payloadPrefix === null)
              throw new WabtAdmissionError("unsupported_name_payload");
            const payload = watString(
              form,
              nameString.end + payloadPrefix[0].length,
            );
            const names = moduleNames(payload.bytes);
            debugModuleNames.push(
              ...(names.ok ? names.value : names.error.partial),
            );
            if (!names.ok) {
              debugNameMetadata = "uninterpretable";
            } else if (debugNameMetadata !== "uninterpretable") {
              debugNameMetadata = "complete";
            }
          }
        }
      }
      if (--depth < 0) throw new WabtAdmissionError("unbalanced_output");
      if (depth === 0) closed = true;
    } else if (depth === 0 && char !== undefined && !/\s/u.test(char))
      throw new WabtAdmissionError("unexpected_text");
  }
  if (depth !== 0) throw new WabtAdmissionError("incomplete_output");
  return {
    imports,
    exports,
    customSectionNames,
    debugModuleNames,
    debugNameMetadata,
    interface: parseWabtInterface(forms, maximumInterfaceBytes),
  };
};
