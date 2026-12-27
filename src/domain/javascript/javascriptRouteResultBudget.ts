import { jsonValueByteLength } from "../jsonValueByteLength.js";
import type { JsonValue } from "../jsonValue.js";
import type { JavaScriptRouteSourceFacts } from "./javascriptRouteFacts.js";

export const fitJavaScriptRouteSourceFacts = (
  facts: JavaScriptRouteSourceFacts,
  availableBytes: number,
): JavaScriptRouteSourceFacts | undefined => {
  if (availableBytes <= 0) return undefined;
  if (jsonValueByteLength(facts, availableBytes) <= availableBytes)
    return facts;
  const result: JavaScriptRouteSourceFacts = {
    candidates: [],
    unresolved: [],
    capacity: {
      kind: "result-bytes",
      limit_bytes: availableBytes,
      preceding_work_capacity:
        facts.capacity === null
          ? null
          : facts.capacity.kind === "route-work-or-facts"
            ? facts.capacity
            : facts.capacity.preceding_work_capacity,
    },
  };
  let bytes = jsonValueByteLength(result, availableBytes);
  if (bytes > availableBytes) return undefined;
  const append = <T extends JsonValue>(
    source: readonly T[],
    output: T[],
  ): void => {
    for (const fact of source) {
      const added =
        jsonValueByteLength(fact, availableBytes - bytes) +
        (output.length === 0 ? 0 : 1);
      if (bytes + added > availableBytes) break;
      output.push(fact);
      bytes += added;
    }
  };
  append(facts.unresolved, result.unresolved);
  append(facts.candidates, result.candidates);
  return result;
};
