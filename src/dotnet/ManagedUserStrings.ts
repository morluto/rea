import { isManagedUserStringLoad } from "../domain/managed/managedMemberInstructionFacts.js";
import {
  admitManagedProjection,
  managedDecodeBudget,
} from "../domain/managed/managedDecodeBudget.js";
import type {
  ManagedMemberInspection,
  ManagedParseIssue,
} from "../domain/managed/managedArtifact.js";
import type {
  DecodedMethod,
  ManagedUserString,
} from "../domain/managed/managedMemberInspectorCore.js";
import type { ManagedMetadataLayout } from "../domain/managed/managedMetadataLayout.js";
import {
  readMetadataUserString,
  type MetadataTokenFact,
} from "../domain/managed/managedMetadataHeaps.js";
import { readManagedValue } from "../domain/managed/managedReaderFailure.js";

type UserStringInventory = NonNullable<ManagedMemberInspection["user_strings"]>;

const inventory = (
  literals: ManagedUserString[],
  issues: ManagedParseIssue[],
  scanned: boolean,
): UserStringInventory => ({
  state: issues.length === 0 && scanned ? "complete" : "partial",
  literals,
  issues,
});

const USER_STRING_TOKEN_BYTES = 128;

export const parseUserStrings = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  parsed: {
    readonly methods: readonly DecodedMethod[];
    readonly unscannedMethods: number;
    readonly unreadableSelectedTypes?: number;
  },
): UserStringInventory => {
  const { methods } = parsed;
  const budget = managedDecodeBudget(layout);
  const scanned =
    parsed.unscannedMethods === 0 &&
    (parsed.unreadableSelectedTypes ?? 0) === 0;
  const userStrings: ManagedUserString[] = [];
  const issues: ManagedParseIssue[] = [];
  const declaration = layout.userStrings;
  if (declaration?.issue)
    issues.push(admitManagedProjection(declaration.issue, budget));
  const tokens = new Map<number, MetadataTokenFact>();
  try {
    for (const { tokenInstructions } of methods)
      for (const { opcode, reference } of tokenInstructions)
        if (isManagedUserStringLoad(opcode) && !tokens.has(reference.raw)) {
          budget.admitTransient(USER_STRING_TOKEN_BYTES, null);
          tokens.set(reference.raw, reference);
        }
    const references: MetadataTokenFact[] = [];
    for (const reference of [...tokens.values()].sort(
      (left, right) => left.raw - right.raw,
    )) {
      if (reference.table === 0x70) references.push(reference);
      else
        issues.push(
          admitManagedProjection(
            {
              code: "invalid-heap-index",
              scope: `metadata.#US:${reference.token}`,
              offset: null,
              detail: "ldstr operand does not name an item inside #US",
            },
            budget,
          ),
        );
    }
    if (references.length > 0 && declaration === null) {
      issues.push(
        admitManagedProjection(
          {
            code: "missing-stream",
            scope: "metadata.#US",
            offset: null,
            detail: `${String(references.length)} distinct ldstr operand(s) reference #US, but the metadata has no #US stream`,
          },
          budget,
        ),
      );
      return inventory(userStrings, issues, scanned);
    }
    if (declaration?.kind === "ambiguous")
      return inventory(userStrings, issues, scanned);

    for (const reference of references) {
      const failures: ManagedParseIssue[] = [];
      readManagedValue(() => {
        const {
          offset,
          value,
          issues: observed,
        } = readMetadataUserString(bytes, layout, reference);
        for (const issue of observed) failures.push(issue);
        userStrings.push(
          admitManagedProjection(
            { token: reference.token, offset, value },
            budget,
          ),
        );
      }, failures);
      for (const failure of failures)
        issues.push(admitManagedProjection(failure, budget));
    }
    return inventory(userStrings, issues, scanned);
  } finally {
    budget.releaseTransient();
  }
};
