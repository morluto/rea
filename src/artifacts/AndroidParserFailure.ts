import type { ParseFailureError } from "../domain/parseFailure.js";
import { artifactParseFailure } from "../resources/ArtifactFileOperation.js";
import { artifactFixedLimitFailure } from "../resources/ArtifactReader.js";

/** Project fixed parser limits without replacing the parser's reported maximum or cause. */
export const androidParserFailure =
  (
    limits: ReadonlyMap<
      string,
      { readonly name: string; readonly unit: string }
    >,
  ) =>
  (failure: Pick<ParseFailureError, "failure" | "message">): unknown => {
    const facts = failure.failure;
    if (facts.kind === "limit") {
      const ceiling = limits.get(facts.limit.name);
      if (ceiling !== undefined)
        return artifactFixedLimitFailure(
          {
            name: ceiling.name,
            kind: "parser",
            limit: facts.limit.maximum,
            unit: ceiling.unit,
          },
          failure.message,
          "capacity",
          { cause: failure },
        );
    }
    return artifactParseFailure(failure, undefined, () => "capacity");
  };
