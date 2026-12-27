import { boundedList } from "../../domain/boundedList.js";
import type { ComputerAction } from "../../domain/desktop/computerActions.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { utf8HeadExcerpt } from "../../domain/utf8HeadExcerpt.js";

export const LOGGED_TEXT_BYTES = 1024;
export const LOGGED_LIST_ITEMS = 64;
export const LOGGED_ACTIONS = 256;
export const LOGGED_BYTES = 256 * 1024;

type Outcome = "pending" | "applied" | "refused" | "failed";

export interface BuildComputerAction {
  readonly index: number;
  readonly action: ComputerAction;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, JsonValue>>;
  readonly truncated_arguments?: readonly string[];
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly outcome: Outcome;
}

type Redact = (text: string) => string;

const bounded = (
  value: JsonValue,
  redact: Redact,
): { readonly value: JsonValue; readonly cut: boolean } => {
  if (typeof value === "string") {
    const { text, truncated } = utf8HeadExcerpt(
      redact(value),
      LOGGED_TEXT_BYTES,
    );
    return { value: text, cut: truncated };
  }
  if (Array.isArray(value)) {
    const kept = boundedList(value, LOGGED_LIST_ITEMS);
    const items = kept.items.map((item) => bounded(item, redact));
    return {
      value: items.map((item) => item.value),
      cut: kept.omitted > 0 || items.some((item) => item.cut),
    };
  }
  if (value === null || typeof value !== "object") return { value, cut: false };
  const fields = Object.entries(value).map(
    ([name, field]) => [redact(name), bounded(field, redact)] as const,
  );
  return {
    value: Object.fromEntries(
      fields.map(([name, field]) => [name, field.value]),
    ),
    cut: fields.some(([, field]) => field.cut),
  };
};

const jsonBytes = (entry: BuildComputerAction): number =>
  Buffer.byteLength(JSON.stringify(entry));

export class BuildComputerActionLog {
  readonly #kept: { entry: BuildComputerAction; bytes: number }[] = [];
  readonly #lastApplied: Partial<Record<ComputerAction, number>> = {};
  readonly #lastUnsettled: Partial<Record<ComputerAction, number>> = {};
  #total = 0;
  #bytes = 0;

  constructor(private readonly redact: Redact = (text) => text) {}

  get total(): number {
    return this.#total;
  }

  get dropped(): number {
    return this.#total - this.#kept.length;
  }

  get entries(): readonly BuildComputerAction[] {
    return this.#kept.map(({ entry }) => entry);
  }

  get lastApplied(): Readonly<Partial<Record<ComputerAction, number>>> {
    return { ...this.#lastApplied };
  }

  get lastUnsettled(): Readonly<Partial<Record<ComputerAction, number>>> {
    return { ...this.#lastUnsettled };
  }

  begin(
    action: ComputerAction,
    tool: string,
    args: Readonly<Record<string, JsonValue>>,
  ): {
    readonly index: number;
    readonly settle: (
      outcome: Exclude<Outcome, "pending">,
      observation?: { readonly unsettled?: boolean },
    ) => void;
  } {
    const index = this.#total;
    const fields = Object.entries(args).map(
      ([name, value]) => [name, bounded(value, this.redact)] as const,
    );
    const truncated = fields.flatMap(([name, field]) =>
      field.cut ? [name] : [],
    );
    const entry: BuildComputerAction = {
      index,
      action,
      tool,
      arguments: Object.fromEntries(
        fields.map(([name, field]) => [name, field.value]),
      ),
      ...(truncated.length === 0 ? {} : { truncated_arguments: truncated }),
      started_at: new Date().toISOString(),
      ended_at: null,
      outcome: "pending",
    };
    this.#total += 1;
    this.#keep(this.#kept.length, entry);
    return {
      index,
      settle: (outcome, observation) => {
        if (outcome === "applied")
          this.#lastApplied[action] = Math.max(
            index,
            this.#lastApplied[action] ?? index,
          );
        if (observation?.unsettled === true)
          this.#lastUnsettled[action] = Math.max(
            index,
            this.#lastUnsettled[action] ?? index,
          );
        const slot = index - this.dropped;
        if (this.#kept[slot] !== undefined)
          this.#keep(slot, {
            ...entry,
            outcome,
            ended_at: new Date().toISOString(),
          });
      },
    };
  }

  #keep(slot: number, entry: BuildComputerAction): void {
    const bytes = jsonBytes(entry);
    this.#bytes += bytes - (this.#kept[slot]?.bytes ?? 0);
    this.#kept[slot] = { entry, bytes };
    while (this.#kept.length > LOGGED_ACTIONS || this.#bytes > LOGGED_BYTES)
      this.#bytes -= this.#kept.shift()?.bytes ?? 0;
  }
}

export type ReadonlyActionLog = Pick<
  BuildComputerActionLog,
  "total" | "dropped" | "entries" | "lastApplied" | "lastUnsettled"
>;
