import * as t from "@babel/types";

import { htmlUrlText } from "../artifactPathSyntax.js";
import {
  isObjectPrototypeSetter,
  objectDataPropertyValue,
  primitiveOwnKeys,
  readExactJavaScriptLiteral,
  stringValue,
  staticObjectPropertyReader,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";

/** RFC 9110 `token`, the grammar of methods, header names and subprotocols. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);

const WEBSOCKET_SCHEMES = new Set(["ws:", "wss:", "http:", "https:"]);

const hasUrlCredentials = (url: URL | null): boolean =>
  url !== null && (url.username !== "" || url.password !== "");

const explicitAuthorityUrl = (url: string): URL | null | undefined => {
  const text = htmlUrlText(url);
  const special =
    /^(?:[hH][tT][tT][pP][sS]?|[wW][sS][sS]?):[\x2F\x5C]{2}/u.test(text);
  if (!special && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(text))
    return undefined;
  if (!URL.canParse(text)) return special ? null : undefined;
  return new URL(text);
};

const carriesCredentials = (url: string): boolean => {
  const parsedText = url
    .replace(/^[\u0000- ]+|[\u0000- ]+$/gu, "")
    .replace(/[\t\n\r]/gu, "");
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u.exec(parsedText);
  const authority = parsedText.slice(scheme?.[0].length ?? 0);
  if (!/^[\\/]{2}/u.test(authority)) return false;
  if (scheme !== null) return hasUrlCredentials(URL.parse(parsedText));
  return (
    hasUrlCredentials(URL.parse(parsedText, "https://base.invalid/")) &&
    hasUrlCredentials(URL.parse(parsedText, "extension://base.invalid/")) &&
    URL.parse(parsedText, "file:///base/") === null
  );
};

const recordHeaderNames = (
  record: t.ObjectExpression,
): readonly string[] | undefined => {
  const names: string[] = [];
  for (const property of record.properties) {
    if (
      t.isSpreadElement(property) ||
      property.computed ||
      objectDataPropertyValue(property) === undefined
    )
      return undefined;
    const { key } = property;
    const name = t.isIdentifier(key)
      ? key.name
      : t.isStringLiteral(key)
        ? key.value
        : t.isNumericLiteral(key)
          ? String(key.value)
          : undefined;
    if (name === undefined || name === "__proto__") return undefined;
    names.push(name);
  }
  return names;
};

const provenBody = (node: t.Node): boolean => {
  const value = unwrapJavaScriptExpression(node).node;
  const literal = readExactJavaScriptLiteral(value);
  if (literal.found) return literal.value !== null;
  return (
    t.isTemplateLiteral(value) ||
    t.isObjectExpression(value) ||
    t.isArrayExpression(value) ||
    t.isNewExpression(value) ||
    t.isNumericLiteral(value) ||
    t.isBigIntLiteral(value) ||
    t.isRegExpLiteral(value)
  );
};

const fetchRefused = (node: t.Node): boolean => {
  if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node))
    return false;
  const [input, init] = node.arguments;
  if (input === undefined || t.isSpreadElement(input)) return false;
  const url = stringValue(input);
  if (url !== undefined) {
    const absolute = explicitAuthorityUrl(url);
    if (
      absolute === null ||
      (absolute !== undefined && hasUrlCredentials(absolute)) ||
      carriesCredentials(url)
    )
      return true;
  }
  if (init === undefined || t.isSpreadElement(init)) return false;
  const options = unwrapJavaScriptExpression(init).node;
  if (!t.isObjectExpression(options)) return false;
  if (
    options.properties.some(
      (property) =>
        (t.isObjectMethod(property) && property.kind !== "method") ||
        (t.isObjectProperty(property) &&
          isObjectPrototypeSetter(property) &&
          primitiveOwnKeys(property.value) === null),
    )
  )
    return false;
  const readOption = staticObjectPropertyReader(options);
  const methodMember = readOption("method");
  const method =
    methodMember.status === "explicit"
      ? stringValue(methodMember.value)
      : methodMember.status === "missing" && url !== undefined
        ? "GET"
        : undefined;
  if (method !== undefined) {
    if (!TOKEN.test(method)) return true;
    const upper = method.toUpperCase();
    if (FORBIDDEN_METHODS.has(upper)) return true;
    const body = readOption("body");
    if (
      (upper === "GET" || upper === "HEAD") &&
      body.status === "explicit" &&
      provenBody(body.value)
    )
      return true;
  }
  const headers = readOption("headers");
  if (headers.status !== "explicit") return false;
  const record = unwrapJavaScriptExpression(headers.value).node;
  if (!t.isObjectExpression(record)) return false;
  const names = recordHeaderNames(record);
  return names !== undefined && names.some((name) => !TOKEN.test(name));
};

const webSocketRefused = (node: t.Node): boolean => {
  if (!t.isNewExpression(node)) return false;
  const [target, protocols] = node.arguments;
  if (target === undefined || t.isSpreadElement(target)) return false;
  const url = stringValue(target);
  if (url !== undefined) {
    if (url.includes("#")) return true;
    if (explicitAuthorityUrl(url) === null) return true;
    if (URL.canParse(url) && !WEBSOCKET_SCHEMES.has(new URL(url).protocol))
      return true;
  }
  if (protocols === undefined || t.isSpreadElement(protocols)) return false;
  const value = unwrapJavaScriptExpression(protocols).node;
  const single = stringValue(value);
  if (single !== undefined) return !TOKEN.test(single);
  if (!t.isArrayExpression(value)) return false;
  const known = value.elements.flatMap((element) => {
    const name = stringValue(element ?? undefined);
    return name === undefined ? [] : [name];
  });
  return (
    known.some((name) => !TOKEN.test(name)) ||
    new Set(known).size !== known.length
  );
};

export const hostRefusesJavaScriptRequest = (
  node: t.Node,
  method: string,
): boolean =>
  method === "fetch"
    ? fetchRefused(node)
    : method === "WebSocket"
      ? webSocketRefused(node)
      : false;
