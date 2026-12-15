import type { RegexConfigurationSnapshot } from "../process/RegexMatcher.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
  isAborted,
} from "../domain/analysisErrorCore.js";
import {
  analysisSearchPredicate,
  type AnalysisSearchQuery,
} from "../domain/analysisSearch.js";
import { extractRequiredRegexLiteral } from "../domain/regexLiteralCandidate.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import { normalizeKunaAddress } from "./KunaAddress.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import { KunaSessionScan, type KunaQueryWork } from "./KunaQueryWork.js";
import { kunaQueryFailureForCaller } from "./KunaQueryErrors.js";
import { KUNA_STRING_MIN_LENGTH } from "./KunaLimits.js";
import {
  KunaStringInventoryReader,
  kunaStringsAtAddress,
  type KunaStringInventory,
  type KunaStringItem,
} from "./KunaStringInventory.js";

/** One validated scan shared by literal, regex and exact-address queries. */
export class KunaStringQueries {
  readonly #inventory: KunaSessionScan<KunaStringInventory>;

  constructor(private readonly work: KunaQueryWork) {
    this.#inventory = new KunaSessionScan(work, {
      operation: "kuna:strings",
      arguments: (input) => [
        "strings",
        input,
        "--json",
        "--encoding",
        "all",
        "--min-length",
        String(KUNA_STRING_MIN_LENGTH),
        "--termination",
        "any",
        "--no-xrefs",
      ],
      reader: () => new KunaStringInventoryReader(),
    });
  }

  async execute(
    operation: "list_strings" | "search_strings",
    parameters: Readonly<Record<string, JsonValue>>,
    installation: KunaInstallation,
    signal: AbortSignal | undefined,
    query: AnalysisSearchQuery | undefined,
    regex: RegexConfigurationSnapshot | undefined,
  ): Promise<
    Result<
      { readonly result: JsonValue; readonly source: JsonValue },
      AnalysisError
    >
  > {
    if (signal?.aborted === true) return err(cancelledBy(operation, signal));
    const address =
      operation === "list_strings" && parameters.address !== undefined
        ? normalizeKunaAddress(parameters.address)
        : undefined;
    if (
      operation === "list_strings" &&
      parameters.address !== undefined &&
      address === undefined
    )
      return err(
        new AnalysisInputError(
          operation,
          { userMessage: "Use an explicit hexadecimal u64 string address." },
          [{ path: ["address"], reason: "invalid_format" }],
        ),
      );
    const inventory = await this.#inventory.load(
      installation,
      operation,
      signal,
    );
    if (!inventory.ok)
      return err(kunaQueryFailureForCaller(inventory.error, operation));
    if (isAborted(signal)) return err(cancelledBy(operation, signal));
    const available = inventory.value.items;
    let items: KunaStringItem[] | undefined;
    if (address !== undefined)
      items = kunaStringsAtAddress(inventory.value, address);
    if (query !== undefined) {
      if (query.mode === "regex") {
        const requiredLiteral = extractRequiredRegexLiteral(
          query.pattern,
          query.case_sensitive,
        );
        const prefilter =
          requiredLiteral === undefined
            ? undefined
            : analysisSearchPredicate({
                pattern: requiredLiteral,
                mode: "literal",
                case_sensitive: query.case_sensitive,
              });
        let candidates = available;
        const matched = await this.work.match({
          operation,
          pattern: query.pattern,
          caseSensitive: query.case_sensitive,
          values: () => {
            if (prefilter !== undefined)
              candidates = available.filter((item) => prefilter(item.value));
            return candidates.map((item) => item.value);
          },
          signal,
          ...regex,
        });
        if (!matched.ok) return matched;
        items = matched.value.map((index) => candidates[index]!);
      } else {
        const predicate = analysisSearchPredicate(query);
        items = available.filter((item) => predicate(item.value));
      }
    }
    const selected = items ?? [...available];
    return ok({
      result: selected,
      source: {
        kind: "kuna-string-inventory",
        sha256: inventory.value.sha256,
        bytes: inventory.value.bytes,
        scanned: inventory.value.scanned,
        encoding: "all",
        min_length: KUNA_STRING_MIN_LENGTH,
        termination: "any",
        xrefs: false,
        inventory_count: inventory.value.items.length,
        selected_count: selected.length,
      },
    });
  }

  /** Called only after session-owned work has drained. */
  clear(): void {
    this.#inventory.clear();
  }
}
