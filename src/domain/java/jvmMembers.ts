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
const table = z.enum(["fields", "methods"]);
const u16 = z.int().min(0).max(65_535);

export const jvmMemberInputSchema = z.strictObject({
  table,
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
  byte_limited: z.boolean(),
  limitations: z.array(z.string()),
});

type Member = z.infer<typeof memberSchema>;
type Selection = z.infer<typeof jvmMemberInputSchema>;

export class JvmMemberPage {
  private readonly items: Member[] = [];
  private readonly budget: RowByteBudget;
  private byteLimited = false;

  constructor(
    private readonly selection: Selection,
    private readonly identity: JvmClassMetadata,
  ) {
    this.budget = createRowByteBudget(
      {
        internal_name: identity.internal_name,
        table: selection.table,
        items: [],
        limitations: [unreadableText],
        coverage: WIDEST_VIEW_PAGE_COVERAGE,
        byte_limited: false,
      },
      "retain",
    );
  }

  get table(): Selection["table"] {
    return this.selection.table;
  }

  wants(index: number): boolean {
    return (
      index >= this.selection.offset &&
      this.items.length < this.selection.limit &&
      !this.byteLimited
    );
  }

  add(facts: Omit<Member, "access_flag_names">): void {
    const row = {
      ...facts,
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
    const total =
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
        total,
      ),
      byte_limited: this.byteLimited,
      limitations: undecodable ? [unreadableText] : [],
    };
  }
}
