import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { xmlChildrenNamed, xmlFirstChildTrimmedText } from "../xmlDocument.js";
import {
  createSvdExpansionCharge,
  readSvdPeripherals,
  type SvdParseOptions,
} from "./firmwareSvdXml.js";

export interface SvdInterruptCandidate {
  readonly irqNumber: number;
  readonly interruptName: string;
  readonly peripheralName: string;
}

export interface SvdIrqLookupEntry {
  readonly irqNumber: number;
  readonly primaryName: string | null;
  readonly primaryPeripheral: string | null;
  readonly ambiguousNames: readonly string[];
}

export interface SvdInterruptMap {
  readonly byIrq: ReadonlyMap<number, SvdIrqLookupEntry>;
  readonly skipped: readonly string[];
}

export type SvdInterruptParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

const HEX_IRQ_VALUE = /^0[xX][0-9a-fA-F]+$/u;
const DECIMAL_IRQ_VALUE = /^\+?[0-9]+$/u;

const parseIrqNumber = (raw: string): number | null => {
  const normalized = raw.trim();
  const parsed = HEX_IRQ_VALUE.test(normalized)
    ? Number.parseInt(normalized.slice(2), 16)
    : DECIMAL_IRQ_VALUE.test(normalized)
      ? Number.parseInt(normalized, 10)
      : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : null;
};

interface IrqCandidateAccumulator {
  readonly items: SvdInterruptCandidate[];
}

export const parseSvdInterruptMap = (
  svdXml: string,
  options?: SvdParseOptions,
): Result<SvdInterruptMap, SvdInterruptParseError> => {
  const parsed = readSvdPeripherals(svdXml, options);
  if (!parsed.ok) return parsed;
  const { peripheralsEl, maxExpandedChars } = parsed.value;
  const skipped: string[] = [];
  if (peripheralsEl === undefined) {
    return ok({ byIrq: new Map(), skipped });
  }

  const rawByIrq = new Map<number, IrqCandidateAccumulator>();
  const boundByPeripheral = new Map<string, Map<number, Set<string>>>();
  const chargeExpandedChars = createSvdExpansionCharge(
    maxExpandedChars,
    () =>
      `CMSIS-SVD interrupt metadata expands beyond ${String(maxExpandedChars)} characters`,
  );

  const appendSkipped = (
    parts: readonly string[],
  ): SvdInterruptParseError | null => {
    let messageChars = 0;
    for (const part of parts) messageChars += part.length;
    const limitError = chargeExpandedChars(messageChars);
    if (limitError !== null) return limitError;
    skipped.push(parts.join(""));
    return null;
  };

  for (const [periphIndex, periphEl] of xmlChildrenNamed(
    peripheralsEl,
    "peripheral",
  ).entries()) {
    const periphName = xmlFirstChildTrimmedText(periphEl, "name");
    const interrupts = xmlChildrenNamed(periphEl, "interrupt");
    if (periphName === null) {
      if (interrupts.length > 0) {
        const skippedError = appendSkipped([
          "CMSIS-SVD peripheral ",
          String(periphIndex),
          " has no <name>; its ",
          String(interrupts.length),
          " interrupt declaration(s) were not bound.",
        ]);
        if (skippedError !== null) return err(skippedError);
      }
      continue;
    }
    let boundByIrq = boundByPeripheral.get(periphName);
    if (boundByIrq === undefined) {
      boundByIrq = new Map();
      boundByPeripheral.set(periphName, boundByIrq);
    }
    for (const intEl of interrupts) {
      const intName = xmlFirstChildTrimmedText(intEl, "name");
      const valueText = xmlFirstChildTrimmedText(intEl, "value");
      const irqNumber = valueText === null ? null : parseIrqNumber(valueText);
      if (intName === null) {
        const skippedError =
          valueText === null
            ? appendSkipped([
                "CMSIS-SVD interrupt of peripheral ",
                periphName,
                " has no <name> and no <value>; it was not bound.",
              ])
            : irqNumber === null
              ? appendSkipped([
                  "CMSIS-SVD interrupt of peripheral ",
                  periphName,
                  ' has no <name> and value "',
                  valueText,
                  '", which is not a non-negative integer; it was not bound.',
                ])
              : appendSkipped([
                  'CMSIS-SVD interrupt with <value> "',
                  valueText,
                  '" of peripheral ',
                  periphName,
                  " has no <name>; it was not bound.",
                ]);
        if (skippedError !== null) return err(skippedError);
        continue;
      }
      if (irqNumber === null) {
        const skippedError =
          valueText === null
            ? appendSkipped([
                "CMSIS-SVD interrupt ",
                intName,
                " of peripheral ",
                periphName,
                " has no <value>; it was not bound.",
              ])
            : appendSkipped([
                "CMSIS-SVD interrupt ",
                intName,
                " of peripheral ",
                periphName,
                ' has value "',
                valueText,
                '", which is not a non-negative integer; it was not bound.',
              ]);
        if (skippedError !== null) return err(skippedError);
        continue;
      }

      let boundNames = boundByIrq.get(irqNumber);
      if (boundNames?.has(intName) === true) continue;

      const entryChars = periphName.length + 1 + intName.length;
      const limitError = chargeExpandedChars(entryChars);
      if (limitError !== null) return err(limitError);

      if (boundNames === undefined) {
        boundNames = new Set();
        boundByIrq.set(irqNumber, boundNames);
      }
      boundNames.add(intName);
      let acc = rawByIrq.get(irqNumber);
      if (acc === undefined) {
        acc = {
          items: [
            {
              irqNumber,
              interruptName: intName,
              peripheralName: periphName,
            },
          ],
        };
        rawByIrq.set(irqNumber, acc);
      } else {
        acc.items.push({
          irqNumber,
          interruptName: intName,
          peripheralName: periphName,
        });
      }
    }
  }

  const lookup = new Map<number, SvdIrqLookupEntry>();
  for (const [irqNumber, acc] of rawByIrq.entries()) {
    const first = acc.items[0]!;
    if (acc.items.every((c) => c.interruptName === first.interruptName)) {
      lookup.set(irqNumber, {
        irqNumber,
        primaryName: first.interruptName,
        primaryPeripheral: acc.items.length === 1 ? first.peripheralName : null,
        ambiguousNames: [],
      });
    } else {
      lookup.set(irqNumber, {
        irqNumber,
        primaryName: null,
        primaryPeripheral: null,
        ambiguousNames: acc.items.map(
          (c) => `${c.peripheralName}:${c.interruptName}`,
        ),
      });
    }
  }
  return ok({ byIrq: lookup, skipped });
};
