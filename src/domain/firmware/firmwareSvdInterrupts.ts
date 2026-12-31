import { appendToMapList } from "../appendToMapList.js";
import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { xmlChildrenNamed, xmlFirstChildTrimmedText } from "../xmlDocument.js";
import {
  createSvdExpansionCharge,
  readSvdPeripherals,
  type SvdParseOptions,
} from "./firmwareSvdXml.js";

interface SvdInterruptCandidate {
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

const parseIrqNumber = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = HEX_IRQ_VALUE.test(value)
    ? Number.parseInt(value.slice(2), 16)
    : DECIMAL_IRQ_VALUE.test(value)
      ? Number.parseInt(value, 10)
      : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const unboundInterrupt = (
  peripheral: string,
  name: string | null,
  value: string | null,
  irqNumber: number | null,
): readonly string[] => {
  if (name === null && irqNumber !== null && value !== null)
    return [
      'CMSIS-SVD interrupt with <value> "',
      value,
      '" of peripheral ',
      peripheral,
      " has no <name>; it was not bound.",
    ];
  const subject =
    name === null
      ? [
          "CMSIS-SVD interrupt of peripheral ",
          peripheral,
          " has no <name> and ",
        ]
      : ["CMSIS-SVD interrupt ", name, " of peripheral ", peripheral, " has "];
  if (value === null) return [...subject, "no <value>; it was not bound."];
  return [
    ...subject,
    'value "',
    value,
    '", which is not a non-negative integer; it was not bound.',
  ];
};

const resolveInterruptNames = (
  rawByIrq: ReadonlyMap<number, readonly SvdInterruptCandidate[]>,
): ReadonlyMap<number, SvdIrqLookupEntry> => {
  const lookup = new Map<number, SvdIrqLookupEntry>();
  for (const [irqNumber, candidates] of rawByIrq) {
    const first = candidates[0]!;
    const sharedName = candidates.every(
      (candidate) => candidate.interruptName === first.interruptName,
    );
    lookup.set(irqNumber, {
      irqNumber,
      primaryName: sharedName ? first.interruptName : null,
      primaryPeripheral: candidates.length === 1 ? first.peripheralName : null,
      ambiguousNames: sharedName
        ? []
        : candidates.map(
            ({ peripheralName, interruptName }) =>
              `${peripheralName}:${interruptName}`,
          ),
    });
  }
  return lookup;
};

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

  const rawByIrq = new Map<number, SvdInterruptCandidate[]>();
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
      const irqNumber = parseIrqNumber(valueText);
      if (intName === null || irqNumber === null) {
        const skippedError = appendSkipped(
          unboundInterrupt(periphName, intName, valueText, irqNumber),
        );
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
      appendToMapList(rawByIrq, irqNumber, {
        interruptName: intName,
        peripheralName: periphName,
      });
    }
  }

  return ok({ byIrq: resolveInterruptNames(rawByIrq), skipped });
};
