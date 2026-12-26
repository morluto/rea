import {
  MAX_NATIVE_INITIALIZER_NAME_BYTES,
  MAX_NATIVE_INITIALIZER_NOTES,
} from "../../domain/native/nativeInitializers.js";

const TALLY_TEXT = {
  "long-symbol-name": (count: number) =>
    `${String(count)} symbol name(s) exceeded the ${String(MAX_NATIVE_INITIALIZER_NAME_BYTES)}-byte name budget and were not used.`,
  "unreadable-symbol-name": (count: number) =>
    `${String(count)} symbol name(s) could not be read because the string table is missing or the name offset is outside it.`,
  "unverified-symbol-terminator": (count: number) =>
    `${String(count)} symbol name(s) had no verified string-table terminator.`,
  "relocation-entry-size": (count: number) =>
    `${String(count)} relocation section(s) had an unexpected entry size and were not applied.`,
} as const;
export type InitializerTally = keyof typeof TALLY_TEXT;
const TALLIES = Object.keys(TALLY_TEXT) as InitializerTally[];

export class InitializerNotes {
  private readonly messages: string[] = [];
  private readonly tallies = new Map<InitializerTally, number>();
  private omitted = 0;
  recorded = 0;

  add(message: string): void {
    this.recorded += 1;
    if (this.messages.includes(message)) return;
    if (this.messages.length >= MAX_NATIVE_INITIALIZER_NOTES) {
      this.omitted += 1;
      return;
    }
    this.messages.push(message);
  }

  tally(reason: InitializerTally): void {
    this.recorded += 1;
    this.tallies.set(reason, (this.tallies.get(reason) ?? 0) + 1);
  }

  list(): string[] {
    return [
      ...this.messages,
      ...TALLIES.flatMap((reason) => {
        const count = this.tallies.get(reason);
        return count === undefined ? [] : [TALLY_TEXT[reason](count)];
      }),
      ...(this.omitted === 0
        ? []
        : [
            `${String(this.omitted)} further observation(s), repeats included, were not listed after the ${String(MAX_NATIVE_INITIALIZER_NOTES)}-note budget.`,
          ]),
    ];
  }
}
