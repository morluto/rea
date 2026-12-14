import { WasmAdmissionError } from "./WasmAdmissionError.js";
import { parseWatInterface } from "./WatInterface.js";
import { watStringEnd } from "./WatString.js";
import { watCommentEnd } from "./WatComment.js";

const CUSTOM_SECTION_FAILURE = ";; failed to parse custom section ";

export const parseWatModule = (
  text: string,
  maximumInterfaceBytes?: number,
) => {
  if (!/^\(module(?:\s|\))/u.test(text))
    throw new WasmAdmissionError("unsupported_module_prefix");
  const forms: string[] = [];
  const imports: string[] = [];
  const exports: string[] = [];
  const customSectionWarnings: string[] = [];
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
      if (depth === 1 && text.startsWith(CUSTOM_SECTION_FAILURE, index))
        customSectionWarnings.push(text.slice(index + 3, commentEnd).trimEnd());
      index = commentEnd - 1;
      continue;
    }
    if (char === '"') {
      if (depth === 0) throw new WasmAdmissionError("unexpected_string");
      index = watStringEnd(text, index + 1) - 1;
      continue;
    }
    if (char === "(") {
      if (closed) throw new WasmAdmissionError("unexpected_second_module");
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
      }
      if (--depth < 0) throw new WasmAdmissionError("unbalanced_output");
      if (depth === 0) closed = true;
    } else if (depth === 0 && char !== undefined && !/\s/u.test(char))
      throw new WasmAdmissionError("unexpected_text");
  }
  if (depth !== 0) throw new WasmAdmissionError("incomplete_output");
  return {
    imports,
    exports,
    customSectionWarnings,
    interface: parseWatInterface(forms, maximumInterfaceBytes),
  };
};
