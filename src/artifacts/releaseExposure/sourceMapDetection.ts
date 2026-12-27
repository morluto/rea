import { isUtf8 } from "node:buffer";

import { parseJsonWithDuplicatePolicy } from "../../domain/jsonDuplicateMember.js";
import { sourceMapJsonText } from "../../domain/sourceMapEnvelope.js";
import { inspectSourceMap } from "../../domain/sourceMapFormat.js";
import { byteOrderMarkEncoding } from "../../domain/textByteOrderMark.js";
import { isJavaScriptSourceMapName } from "./memberClassification.js";
import { decodeDeclaredText, type MemberText } from "./memberTextDecoding.js";

export interface SourceMapReference {
  readonly location: string;
  readonly kind: "javascript-source-map" | "possible-linker-map";
  readonly genericName?: boolean;
  readonly occurrence?: object;
}

export const namedMapReference = (
  logical: string,
  location: string,
  occurrence?: object,
): SourceMapReference => ({
  location,
  genericName:
    logical.toLowerCase().endsWith(".map") &&
    !isJavaScriptSourceMapName(logical),
  ...(occurrence === undefined ? {} : { occurrence }),
  kind: isJavaScriptSourceMapName(logical)
    ? "javascript-source-map"
    : "possible-linker-map",
});

export const mapText = (bytes: Buffer): MemberText | null => {
  const encoding = byteOrderMarkEncoding(bytes);
  if (encoding === null)
    return { text: bytes.toString("utf8"), complete: isUtf8(bytes) };
  if (encoding === "utf-32") return null;
  return decodeDeclaredText(bytes, encoding);
};

export const isSourceMapJsonObject = (text: string): boolean => {
  const decoded = parseJsonWithDuplicatePolicy(
    sourceMapJsonText(text),
    "last-wins",
  );
  if (!decoded.ok) return false;
  const parsed = decoded.value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return false;
  return (
    "version" in parsed &&
    ("mappings" in parsed || "sources" in parsed || "sections" in parsed)
  );
};

export const parsesAsSourceMap = (bytes: Buffer): boolean => {
  const text = mapText(bytes);
  if (text === null || !text.complete) return false;
  try {
    inspectSourceMap(text.text);
    return true;
  } catch {
    return false;
  }
};
