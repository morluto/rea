export const JAVA_5_MAJOR_VERSION = 49;

const MAX_ARRAY_DIMENSIONS = 255;

const PRIMITIVE_FIELD_TYPES = new Set(["B", "C", "D", "F", "I", "J", "S", "Z"]);

const isUnqualifiedName = (name: string, className: boolean): boolean => {
  if (name.length === 0) return false;
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i]!;
    if (ch === "." || ch === ";" || ch === "[") return false;
    if (ch === "/") {
      if (!className || i === 0 || i === name.length - 1) return false;
      if (name[i + 1] === "/") return false;
    }
  }
  return true;
};

const isAsciiLetter = (ch: string): boolean =>
  (ch >= "a" && ch <= "z") ||
  (ch >= "A" && ch <= "Z") ||
  ch === "_" ||
  ch === "$";

const isLegacyIdentifier = (name: string, className: boolean): boolean => {
  if (name.length === 0) return false;
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i]!;
    if (ch.charCodeAt(0) >= 0x80 || isAsciiLetter(ch)) continue;
    if (i > 0 && ch >= "0" && ch <= "9") continue;
    if (className && ch === "/") {
      if (i === 0 || i === name.length - 1 || name[i - 1] === "/") return false;
      continue;
    }
    return false;
  }
  return true;
};

export const isLegalFieldName = (name: string, majorVersion: number): boolean =>
  majorVersion >= JAVA_5_MAJOR_VERSION
    ? isUnqualifiedName(name, false)
    : isLegacyIdentifier(name, false);

export const isLegalFieldDescriptor = (
  descriptor: string,
  majorVersion: number,
): boolean => {
  let at = 0;
  while (descriptor[at] === "[") at += 1;
  if (at > MAX_ARRAY_DIMENSIONS) return false;
  const tag = descriptor[at];
  if (tag !== undefined && PRIMITIVE_FIELD_TYPES.has(tag))
    return at + 1 === descriptor.length;
  if (tag !== "L") return false;
  const end = descriptor.indexOf(";", at + 1);
  if (end !== descriptor.length - 1) return false;
  const className = descriptor.slice(at + 1, end);
  return majorVersion >= JAVA_5_MAJOR_VERSION
    ? isUnqualifiedName(className, true)
    : isLegacyIdentifier(className, true);
};
