import { z } from "zod";
import {
  analysisViewCoverageSchema,
  pageViewCoverage,
} from "../analysisView/analysisViewCoverage.js";
import {
  createRowByteBudget,
  WIDEST_VIEW_PAGE_COVERAGE,
  type RowByteBudget,
} from "../analysisView/analysisViewPageBudget.js";
import type { JvmClassMetadata } from "../formatMetadata/jvmClassMetadata.js";
import { JVM_MEMBER_FLAGS, jvmMemberFlagNames } from "./jvmAccessFlags.js";

const unreadableText =
  "Null names or descriptors could not be decoded as JVM modified UTF-8.";
const unresolvedText =
  "Some declarations could not be matched because a selected name or descriptor was undecodable. Omit the filters to inspect those rows.";
const table = z.enum(["fields", "methods"]);
const u16 = z.int().min(0).max(65_535);

export const jvmMemberInputSchema = z.strictObject({
  table,
  name: z.string().exactOptional(),
  descriptor: z.string().exactOptional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(32),
});

const memberSchema = z.strictObject({
  index: u16,
  byte_offset: z.int().nonnegative(),
  byte_length: z.int().positive(),
  name_index: u16.positive(),
  name: z.string().nullable(),
  descriptor_index: u16.positive(),
  descriptor: z.string().nullable(),
  access_flags: u16,
  access_flag_names: z.array(
    z.enum([
      ...new Set(
        Object.values(JVM_MEMBER_FLAGS)
          .flat()
          .map(([, name]) => name),
      ),
    ]),
  ),
  attribute_count: u16,
});

export const jvmMemberResultSchema = z.strictObject({
  internal_name: z.string().nullable(),
  table,
  items: z.array(memberSchema),
  coverage: analysisViewCoverageSchema,
  filter_coverage: z
    .strictObject({ table_total: u16, unresolved: u16 })
    .exactOptional(),
  byte_limited: z.boolean(),
  limitations: z.array(z.string()),
});

type Member = z.infer<typeof memberSchema>;
type Selection = z.infer<typeof jvmMemberInputSchema>;

type ReadText = (index: number) => string | null;

const matchConstant = (expected: string | undefined) => {
  if (expected === undefined) return undefined;
  const results = new Map<number, boolean | null>();
  return (index: number, read: ReadText) => {
    const prior = results.get(index);
    if (prior !== undefined) return prior;
    const text = read(index);
    const match = text === null ? null : text === expected;
    results.set(index, match);
    return match;
  };
};

export class JvmMemberPage {
  private readonly matchesName: ReturnType<typeof matchConstant>;
  private readonly matchesDescriptor: ReturnType<typeof matchConstant>;
  private matches = 0;
  private unresolved = 0;
  private readonly items: Member[] = [];
  private readonly budget: RowByteBudget;
  private byteLimited = false;

  constructor(
    private readonly selection: Selection,
    private readonly identity: JvmClassMetadata,
  ) {
    this.matchesName = matchConstant(selection.name);
    this.matchesDescriptor = matchConstant(selection.descriptor);
    this.budget = createRowByteBudget(
      {
        internal_name: identity.internal_name,
        table: selection.table,
        items: [],
        ...(this.filtered
          ? {
              limitations: [unreadableText, unresolvedText],
              filter_coverage: { table_total: 65_535, unresolved: 65_535 },
            }
          : { limitations: [unreadableText] }),
        coverage: WIDEST_VIEW_PAGE_COVERAGE,
        byte_limited: false,
      },
      "retain",
    );
  }

  private get filtered(): boolean {
    return (
      this.matchesName !== undefined || this.matchesDescriptor !== undefined
    );
  }

  get table(): Selection["table"] {
    return this.selection.table;
  }

  visit(
    facts: Omit<Member, "access_flag_names" | "name" | "descriptor">,
    read: ReadText,
  ): void {
    const name = this.matchesName?.(facts.name_index, read);
    if (name === false) return;
    const descriptor = this.matchesDescriptor?.(facts.descriptor_index, read);
    if (descriptor === false) return;
    if (name === null || descriptor === null) {
      this.unresolved += 1;
      return;
    }
    const position = this.matches++;
    if (
      position < this.selection.offset ||
      this.items.length >= this.selection.limit ||
      this.byteLimited
    )
      return;
    const row = {
      ...facts,
      name: read(facts.name_index),
      descriptor: read(facts.descriptor_index),
      access_flag_names: jvmMemberFlagNames(
        this.table,
        facts.access_flags,
        this.identity.major_version,
      ),
    };
    if (this.budget.admit(row)) this.items.push(row);
    else this.byteLimited = true;
  }

  result(): z.infer<typeof jvmMemberResultSchema> {
    const tableTotal =
      this.table === "fields"
        ? this.identity.field_count
        : this.identity.method_count;
    const undecodable =
      this.identity.internal_name === null ||
      this.items.some((row) => row.name === null || row.descriptor === null);
    return {
      internal_name: this.identity.internal_name,
      table: this.table,
      items: this.items,
      coverage: pageViewCoverage(
        this.selection.offset,
        this.items.length,
        this.matches,
      ),
      ...(this.filtered
        ? {
            filter_coverage: {
              table_total: tableTotal,
              unresolved: this.unresolved,
            },
          }
        : {}),
      byte_limited: this.byteLimited,
      limitations: [
        ...(undecodable ? [unreadableText] : []),
        ...(this.unresolved > 0 ? [unresolvedText] : []),
      ],
    };
  }
}
