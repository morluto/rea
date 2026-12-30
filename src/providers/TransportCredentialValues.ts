import { isTransportCredentialHeader } from "../domain/explicitSensitiveValues.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";

const basicPayloads = (payload: string): readonly string[] => {
  if (!/^[A-Za-z\d+/]+={0,2}$/u.test(payload)) return [];
  const octets = Buffer.from(payload, "base64");
  const canonical = octets.toString("base64");
  if (
    canonical.replace(/=+$/u, "") !== payload.replace(/=+$/u, "") ||
    octets.indexOf(0x3a) < 0
  )
    return [];
  if (octets.some((value) => value < 0x20 || value === 0x7f)) return [];
  const candidates = [octets.toString("latin1")];
  try {
    candidates.push(decodeStrictUtf8(octets, "preserve"));
  } catch {}
  return [
    canonical,
    canonical.replace(/=+$/u, ""),
    ...candidates.flatMap((pair) => {
      const separator = pair.indexOf(":");
      return [pair, pair.slice(separator + 1)].filter(
        (value) => value.length > 0,
      );
    }),
  ];
};

const authorizationPayloads = (header: string): readonly string[] => {
  const credentials = header.match(
    /^([!#$%&'*+.^_`|~\dA-Za-z-]+)[ \t]+([\s\S]+)$/u,
  );
  const payload = credentials?.[2];
  if (payload === undefined) return [];
  if (credentials?.[1]?.toLowerCase() === "basic")
    return [payload, ...basicPayloads(payload)];
  const values = [payload];
  const parameter =
    /[ \t,]*[!#$%&'*+.^_`|~\dA-Za-z-]+[ \t]*=[ \t]*("(?:[^"\\\r\n]|\\[^\r\n])*"|[!#$%&'*+.^_`|~\dA-Za-z-]+)[ \t]*(?:,|$)/uy;
  let cursor = 0;
  while (cursor < payload.length) {
    parameter.lastIndex = cursor;
    const match = parameter.exec(payload);
    if (match === null) break;
    cursor = parameter.lastIndex;
    const value = match[1] ?? "";
    if (!value.startsWith('"')) {
      values.push(value);
      continue;
    }
    const quoted = value.slice(1, -1);
    if (quoted.length > 0)
      values.push(value, quoted, quoted.replace(/\\([^\r\n])/gu, "$1"));
  }
  return values;
};

const cookiePayloads = (header: string): readonly string[] =>
  header.split(";").flatMap((pair) => {
    const value = pair.match(
      /^[ \t]*[!#$%&'*+.^_`|~\dA-Za-z-]+[ \t]*=[ \t]*(.*?)[ \t]*$/u,
    )?.[1];
    if (value === undefined) return [];
    const payload =
      value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
    if (!/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u.test(payload))
      return [];
    return [value, payload];
  });

export const transportCredentialValues = (
  headers: Iterable<readonly [string, string]>,
): readonly string[] =>
  [...headers].flatMap(([name, value]) => {
    if (!isTransportCredentialHeader(name)) return [];
    const normalized = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/gu, "");
    if (normalized.length === 0) return [];
    const field = name.toLowerCase();
    return [
      value,
      normalized,
      ...(field === "cookie"
        ? cookiePayloads(normalized)
        : field === "set-cookie"
          ? cookiePayloads(normalized.split(";", 1)[0] ?? "")
          : authorizationPayloads(normalized)),
    ];
  });
