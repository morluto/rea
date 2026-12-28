import { getManyValues, isMany, none, type Many } from "stream-chain/defs.js";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { MAX_KUBERNETES_AUDIT_LINE_BYTES } from "../artifactReaderLimits.js";
import { isHostLimitFailure } from "../parseFailure.js";

export const KUBERNETES_AUDIT_JSON_DEPTH = 64;
const MAX_OWNED_KEY_CHARS = 64;
const MAX_NUMBER_CHARS = 24;

const ROOT_STRINGS = new Set([
  "apiVersion",
  "auditID",
  "stage",
  "requestURI",
  "verb",
  "userAgent",
  "requestReceivedTimestamp",
  "stageTimestamp",
]);
const OBJECT_REF_STRINGS = new Set([
  "apiGroup",
  "apiVersion",
  "resource",
  "subresource",
  "namespace",
  "name",
]);
const RESPONSE_STATUS_STRINGS = new Set(["status", "reason"]);

type AuditJsonTokenizer = (
  value: string | typeof none,
) => Many<Token> | typeof none;

const LIST_TEXT_BUDGET = 128 * 1024;

type StringList = {
  readonly kind: "strings";
  readonly key: "list:sourceIPs" | "list:groups" | "list:impersonatedGroups";
  readonly values: string[];
  bytes: number;
  invalid: boolean;
  overBudget: boolean;
};
type Frame =
  | { readonly kind: "root" }
  | { readonly kind: "skip" }
  | { readonly kind: "user" }
  | { readonly kind: "impersonatedUser" }
  | { readonly kind: "objectRef" }
  | { readonly kind: "responseStatus" }
  | StringList;

export type KubernetesAuditLineParse =
  | {
      readonly kind: "event";
      readonly borrowedFields: Record<string, unknown>;
      readonly depthLimited: boolean;
      readonly budgetOmitted: boolean;
      readonly auditIdOmitted: boolean;
      readonly timestampOmitted: boolean;
      readonly verbOmitted: boolean;
    }
  | { readonly kind: "syntax" }
  | { readonly kind: "nesting" };

export const isTokenizerDepth = (cause: unknown): boolean =>
  cause instanceof Error &&
  cause.name === "RangeError" &&
  cause.message.includes("maxDepth");

export const parseKubernetesAuditLine = (
  line: string,
  step = 4096,
  replayFrom?: number,
): KubernetesAuditLineParse => {
  const value: Record<string, unknown> = {};
  const user: Record<string, unknown> = {};
  const impersonatedUser: Record<string, unknown> = {};
  const objectRef: Record<string, unknown> = {};
  const responseStatus: Record<string, unknown> = {};
  let sawUser = false;
  let sawImpersonatedUser = false;
  let sawObject = false;
  let sawStatus = false;
  const stack: Frame[] = [];
  let pendingKey: string | undefined;
  let capture: "key" | "string" | "number" | undefined;
  let text = "";
  let keyTooLong = false;
  let numberNegative = false;
  let numberSawSign = false;
  let numberSawDigit = false;
  let numberSawDot = false;
  let numberSawExp = false;
  let numberExpSign = 1;
  let numberExp = 0;
  let numberExpDigits = 0;
  let numberScale = 0;
  let numberDroppedZeros = 0;
  let numberInexact = false;
  let numberDigits = "";
  let stringOverflow = false;
  const budgetOmittedFields = new Set<string>();
  const REQUEST_OMISSION_KEYS = new Set([
    "root:requestURI",
    "root:verb",
    "root:userAgent",
    "user:username",
    "list:groups",
    "impersonatedUser:username",
    "list:impersonatedGroups",
    "list:sourceIPs",
    "object:apiGroup",
    "object:apiVersion",
    "object:resource",
    "object:subresource",
    "object:namespace",
    "object:name",
    "responseStatus:status",
    "responseStatus:reason",
  ]);
  const omissions = () => ({
    auditIdOmitted: budgetOmittedFields.has("root:auditID"),
    budgetOmitted: [...budgetOmittedFields].some((key) =>
      REQUEST_OMISSION_KEYS.has(key),
    ),
    timestampOmitted:
      budgetOmittedFields.has("root:requestReceivedTimestamp") ||
      budgetOmittedFields.has("root:stageTimestamp"),
    verbOmitted: budgetOmittedFields.has("root:verb"),
  });
  const listKeyOf = (
    frame: Frame | undefined,
  ): StringList["key"] | undefined => {
    if (frame?.kind === "root" && pendingKey === "sourceIPs")
      return "list:sourceIPs";
    if (frame?.kind === "user" && pendingKey === "groups") return "list:groups";
    if (frame?.kind === "impersonatedUser" && pendingKey === "groups")
      return "list:impersonatedGroups";
    return undefined;
  };
  const setList = (key: StringList["key"], list: string[] | null): void => {
    if (key === "list:sourceIPs") value.sourceIPs = list;
    else if (key === "list:groups") {
      sawUser = true;
      user.groups = list;
    } else {
      sawImpersonatedUser = true;
      impersonatedUser.groups = list;
    }
  };
  const fieldKey = (): string | undefined => {
    const frame = top();
    if (frame?.kind === "strings") return frame.key;
    const listKey = listKeyOf(frame);
    if (listKey !== undefined) return listKey;
    if (frame?.kind === "root") return `root:${pendingKey}`;
    if (frame?.kind === "user" && pendingKey === "username")
      return "user:username";
    if (frame?.kind === "impersonatedUser" && pendingKey === "username")
      return "impersonatedUser:username";
    if (frame?.kind === "objectRef" && pendingKey !== undefined)
      return `object:${pendingKey}`;
    if (
      frame?.kind === "responseStatus" &&
      pendingKey !== undefined &&
      RESPONSE_STATUS_STRINGS.has(pendingKey)
    )
      return `responseStatus:${pendingKey}`;
    return undefined;
  };
  const forgetOmission = (): void => {
    const key = fieldKey();
    if (key !== undefined) budgetOmittedFields.delete(key);
  };

  const top = (): Frame | undefined => stack.at(-1);
  const skipping = (): boolean => top()?.kind === "skip";

  const ownedString = (): boolean => {
    const frame = top();
    if (frame === undefined || frame.kind === "skip") return false;
    if (frame.kind === "strings") return !frame.invalid;
    if (frame.kind === "root")
      return pendingKey !== undefined && ROOT_STRINGS.has(pendingKey);
    if (frame.kind === "user") return pendingKey === "username";
    if (frame.kind === "impersonatedUser") return pendingKey === "username";
    if (frame.kind === "objectRef")
      return pendingKey !== undefined && OBJECT_REF_STRINGS.has(pendingKey);
    if (frame.kind === "responseStatus")
      return (
        pendingKey !== undefined && RESPONSE_STATUS_STRINGS.has(pendingKey)
      );
    return false;
  };

  const takeString = (entry: string): void => {
    const frame = top();
    if (frame?.kind === "strings") {
      if (frame.invalid) return;
      const cost = 2 * entry.length + 32;
      if (frame.bytes + cost > LIST_TEXT_BUDGET) {
        frame.invalid = true;
        frame.overBudget = true;
        frame.values.length = 0;
        frame.bytes = 0;
        return;
      }
      frame.bytes += cost;
      frame.values.push(entry);
      return;
    }
    if (frame?.kind === "root" && pendingKey !== undefined)
      value[pendingKey] = entry;
    else if (frame?.kind === "user" && pendingKey === "username") {
      sawUser = true;
      user.username = entry;
    } else if (
      frame?.kind === "impersonatedUser" &&
      pendingKey === "username"
    ) {
      sawImpersonatedUser = true;
      impersonatedUser.username = entry;
    } else if (
      frame?.kind === "objectRef" &&
      pendingKey !== undefined &&
      OBJECT_REF_STRINGS.has(pendingKey)
    ) {
      sawObject = true;
      objectRef[pendingKey] = entry;
    } else if (
      frame?.kind === "responseStatus" &&
      pendingKey !== undefined &&
      RESPONSE_STATUS_STRINGS.has(pendingKey)
    ) {
      sawStatus = true;
      responseStatus[pendingKey] = entry;
    }
  };

  const resetRootObject = (key: string | undefined, present: boolean) => {
    switch (key) {
      case "user":
        sawUser = present;
        for (const field of Object.keys(user)) delete user[field];
        budgetOmittedFields.delete("user:username");
        budgetOmittedFields.delete("list:groups");
        return key;
      case "impersonatedUser":
        sawImpersonatedUser = present;
        for (const field of Object.keys(impersonatedUser))
          delete impersonatedUser[field];
        budgetOmittedFields.delete("impersonatedUser:username");
        budgetOmittedFields.delete("list:impersonatedGroups");
        return key;
      case "objectRef":
        sawObject = present;
        for (const field of Object.keys(objectRef)) delete objectRef[field];
        budgetOmittedFields.delete("object:apiGroup");
        budgetOmittedFields.delete("object:apiVersion");
        budgetOmittedFields.delete("object:resource");
        budgetOmittedFields.delete("object:subresource");
        budgetOmittedFields.delete("object:namespace");
        budgetOmittedFields.delete("object:name");
        return key;
      case "responseStatus":
        sawStatus = present;
        for (const field of Object.keys(responseStatus))
          delete responseStatus[field];
        budgetOmittedFields.delete("responseStatus:status");
        budgetOmittedFields.delete("responseStatus:reason");
        return key;
      default:
        return undefined;
    }
  };

  const rejectValue = (kind: "scalar" | "container"): void => {
    const frame = top();
    if (frame?.kind === "strings") {
      frame.invalid = true;
      if (kind === "container") {
        frame.values.length = 0;
        frame.bytes = 0;
      }
      return;
    }
    if (
      frame?.kind === "root" &&
      resetRootObject(pendingKey, false) !== undefined
    )
      return;
    const listKey = listKeyOf(frame);
    if (listKey !== undefined) {
      setList(listKey, null);
      budgetOmittedFields.delete(listKey);
      return;
    }
    if (frame?.kind === "root" && pendingKey !== undefined) {
      if (ROOT_STRINGS.has(pendingKey)) value[pendingKey] = null;
      else if (kind === "scalar") delete value[pendingKey];
    } else if (frame?.kind === "user" && pendingKey === "username") {
      sawUser = true;
      user.username = null;
    } else if (
      frame?.kind === "impersonatedUser" &&
      pendingKey === "username"
    ) {
      sawImpersonatedUser = true;
      impersonatedUser.username = null;
    } else if (
      frame?.kind === "objectRef" &&
      pendingKey !== undefined &&
      OBJECT_REF_STRINGS.has(pendingKey)
    ) {
      sawObject = true;
      objectRef[pendingKey] = null;
    } else if (frame?.kind === "responseStatus") {
      if (pendingKey === "code") {
        sawStatus = true;
        responseStatus.code = null;
      } else if (
        pendingKey !== undefined &&
        RESPONSE_STATUS_STRINGS.has(pendingKey)
      ) {
        sawStatus = true;
        responseStatus[pendingKey] = null;
      }
    }
    forgetOmission();
  };

  const pushValue = (token: "object" | "array"): void => {
    const frame = top();
    if (frame === undefined) {
      stack.push(token === "object" ? { kind: "root" } : { kind: "skip" });
      pendingKey = undefined;
      return;
    }
    const listKey = token === "array" ? listKeyOf(frame) : undefined;
    if (token === "object" && frame.kind === "root") {
      const kind = resetRootObject(pendingKey, true);
      if (kind !== undefined) stack.push({ kind });
      else {
        rejectValue("container");
        stack.push({ kind: "skip" });
      }
    } else if (listKey !== undefined) {
      setList(listKey, null);
      budgetOmittedFields.delete(listKey);
      stack.push({
        kind: "strings",
        key: listKey,
        values: [],
        bytes: 0,
        invalid: false,
        overBudget: false,
      });
    } else {
      rejectValue("container");
      stack.push({ kind: "skip" });
    }
    pendingKey = undefined;
    capture = undefined;
  };

  const finishList = (frame: StringList): void => {
    if (frame.overBudget) budgetOmittedFields.add(frame.key);
    else budgetOmittedFields.delete(frame.key);
    setList(frame.key, frame.invalid ? null : frame.values);
  };

  const statusCode = (): number | null => {
    if (
      numberInexact ||
      !numberSawDigit ||
      (numberSawExp && numberExpDigits === 0)
    )
      return null;
    if (numberDigits.length === 0) return 0;
    const shift = numberExpSign * numberExp - numberScale + numberDroppedZeros;
    if (shift > 20 || shift < -numberDigits.length) return null;
    const magnitude = BigInt(numberDigits);
    const divisor = 10n ** BigInt(Math.abs(shift));
    const resolved =
      shift >= 0
        ? magnitude * divisor
        : magnitude % divisor === 0n
          ? magnitude / divisor
          : null;
    if (resolved === null || resolved > BigInt(Number.MAX_SAFE_INTEGER))
      return null;
    const code = Number(resolved);
    return numberNegative ? -code : code;
  };

  const consume = (token: Token): void => {
    if (token.name === "startObject") {
      pushValue("object");
      return;
    }
    if (token.name === "startArray") {
      pushValue("array");
      return;
    }
    if (token.name === "endObject" || token.name === "endArray") {
      const frame = stack.pop();
      if (frame?.kind === "strings") finishList(frame);
      pendingKey = undefined;
      capture = undefined;
      return;
    }
    if (skipping()) return;
    switch (token.name) {
      case "startKey":
        capture = "key";
        text = "";
        keyTooLong = false;
        break;
      case "endKey":
        pendingKey = keyTooLong ? undefined : text;
        capture = undefined;
        break;
      case "startString":
        if (ownedString()) {
          capture = "string";
          text = "";
        } else rejectValue("scalar");
        break;
      case "stringChunk":
        if (capture === "key" && text.length <= MAX_OWNED_KEY_CHARS) {
          const room = MAX_OWNED_KEY_CHARS + 1 - text.length;
          text += token.value.slice(0, room);
          if (text.length > MAX_OWNED_KEY_CHARS) keyTooLong = true;
        } else if (capture === "string" && text.length <= LIST_TEXT_BUDGET) {
          const room = LIST_TEXT_BUDGET + 1 - text.length;
          text += token.value.slice(0, room);
          if (text.length > LIST_TEXT_BUDGET) stringOverflow = true;
        }
        break;
      case "endString":
        if (capture === "string" && stringOverflow) {
          rejectValue("scalar");
          const key = fieldKey();
          if (key !== undefined) budgetOmittedFields.add(key);
          const list = top();
          if (list?.kind === "strings") {
            list.invalid = true;
            list.overBudget = true;
            list.values.length = 0;
          }
        } else if (capture === "string") {
          const key = fieldKey();
          takeString(text);
          if (key !== undefined) budgetOmittedFields.delete(key);
        }
        stringOverflow = false;
        capture = undefined;
        pendingKey = undefined;
        break;
      case "startNumber":
        if (top()?.kind === "responseStatus" && pendingKey === "code") {
          capture = "number";
          numberNegative = false;
          numberSawSign = false;
          numberSawDigit = false;
          numberSawDot = false;
          numberSawExp = false;
          numberExpSign = 1;
          numberExp = 0;
          numberExpDigits = 0;
          numberScale = 0;
          numberDroppedZeros = 0;
          numberInexact = false;
          numberDigits = "";
        } else rejectValue("scalar");
        break;
      case "numberChunk":
        if (capture !== "number" || numberInexact) break;
        for (const char of token.value) {
          if (numberSawExp) {
            if (
              (char === "+" || char === "-") &&
              numberExpDigits === 0 &&
              numberExp === 0
            ) {
              numberExpSign = char === "-" ? -1 : 1;
              continue;
            }
            if (char < "0" || char > "9") {
              numberInexact = true;
              break;
            }
            numberExpDigits += 1;
            numberExp = numberExp * 10 + (char.charCodeAt(0) - 48);
            if (numberExp > MAX_KUBERNETES_AUDIT_LINE_BYTES) {
              numberInexact = true;
              break;
            }
            continue;
          }
          if (
            char === "-" &&
            !numberSawDigit &&
            !numberSawDot &&
            !numberSawSign
          ) {
            numberNegative = true;
            numberSawSign = true;
            continue;
          }
          if (char === "." && !numberSawDot) {
            numberSawDot = true;
            continue;
          }
          if ((char === "e" || char === "E") && numberSawDigit) {
            numberSawExp = true;
            continue;
          }
          if (char < "0" || char > "9") {
            numberInexact = true;
            break;
          }
          numberSawDigit = true;
          if (numberSawDot) numberScale += 1;
          if (char === "0" && numberDigits.length === 0) continue;
          if (numberDigits.length >= MAX_NUMBER_CHARS) {
            if (char === "0") numberDroppedZeros += 1;
            else {
              numberInexact = true;
              break;
            }
            continue;
          }
          numberDigits += char;
        }
        break;
      case "endNumber":
        if (capture === "number") {
          sawStatus = true;
          responseStatus.code = statusCode();
        }
        capture = undefined;
        pendingKey = undefined;
        break;
      case "nullValue":
      case "trueValue":
      case "falseValue":
        rejectValue("scalar");
        pendingKey = undefined;
        break;
      case "keyValue":
      case "numberValue":
      case "stringValue":
      case "whitespace":
        break;
    }
  };

  const publish = (): Record<string, unknown> => {
    if (sawUser) value.user = { ...user };
    if (sawImpersonatedUser) value.impersonatedUser = { ...impersonatedUser };
    if (sawObject) value.objectRef = { ...objectRef };
    if (sawStatus) value.responseStatus = { ...responseStatus };
    return value;
  };

  const tokens = jsonParser({
    packValues: false,
    packKeys: false,
    packStrings: false,
    packNumbers: false,
    streamValues: false,
    jsonStreaming: false,
    maxDepth: KUBERNETES_AUDIT_JSON_DEPTH,
  }) as AuditJsonTokenizer;
  const feed = (chunk: string | typeof none): void => {
    const produced = tokens(chunk);
    if (isMany(produced))
      for (const token of getManyValues(produced)) consume(token);
  };
  const partial = (): KubernetesAuditLineParse => {
    const omitted = omissions();
    return (typeof value.auditID === "string" || omitted.auditIdOmitted) &&
      typeof value.stage === "string"
      ? {
          kind: "event",
          borrowedFields: publish(),
          depthLimited: true,
          ...omitted,
        }
      : { kind: "nesting" };
  };
  try {
    if (replayFrom === undefined) {
      let offset = 0;
      while (offset < line.length) {
        const end = Math.min(line.length, offset + step);
        try {
          feed(line.slice(offset, end));
        } catch (cause: unknown) {
          if (isHostLimitFailure(cause)) throw cause;
          if (!isTokenizerDepth(cause) || step === 1) throw cause;
          return parseKubernetesAuditLine(line, 1, offset);
        }
        offset = end;
      }
    } else {
      let offset = 0;
      while (offset < replayFrom) {
        const end = Math.min(replayFrom, offset + 4096);
        feed(line.slice(offset, end));
        offset = end;
      }
      const badEnd = Math.min(line.length, replayFrom + 4096);
      for (let index = replayFrom; index < badEnd; index += 1)
        feed(line.charAt(index));
    }
    feed(none);
  } catch (cause: unknown) {
    if (isHostLimitFailure(cause)) throw cause;
    if (!isTokenizerDepth(cause)) return { kind: "syntax" };
    return partial();
  }
  return {
    kind: "event",
    borrowedFields: publish(),
    depthLimited: false,
    ...omissions(),
  };
};
