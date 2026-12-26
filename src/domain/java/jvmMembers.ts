import { z } from "zod";
import { requirePresence } from "../schemaConstraints.js";
import { digestSchema } from "../digests.js";
import { matchUtf8Constant, type ReadUtf8Constant } from "./jvmModifiedUtf8.js";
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
  "Some rows could not be matched because a selected owner, name or descriptor was undecodable. Omit the filters to inspect those rows.";
const unavailableCode =
  "Some requested method bytecode is unavailable. The affected rows retain the declaration and a reason.";
const declarationTables = ["fields", "methods"] as const;
const declarations = z.enum(declarationTables);
const descriptorTables = [...declarationTables, "references"] as const;
const classNameTables = z.enum(["interfaces", "class_constants"]);
const table = z.enum([...descriptorTables, ...classNameTables.options]);
const u16 = z.int().min(0).max(65_535);

export const jvmMemberInputSchema = requirePresence(
  z.strictObject({
    table,
    owner: z.string().exactOptional(),
    name: z.string().exactOptional(),
    descriptor: z.string().exactOptional(),
    include_bytecode: z.boolean().exactOptional(),
    offset: z.int().nonnegative().default(0),
    limit: z.int().positive().default(32),
  }),
  [
    {
      when: "descriptor",
      requires: "table",
      requiresValue: descriptorTables,
      message:
        'Select "fields", "methods" or "references" to filter by descriptor.',
    },
    {
      when: "owner",
      requires: "table",
      requiresValue: "references",
      message: 'Select table "references" to filter by symbolic owner.',
    },
    {
      when: "include_bytecode",
      equals: true,
      requires: "table",
      requiresValue: "methods",
      message: 'Select table "methods" to include original JVM bytecode.',
    },
  ],
);

const jvmBytecodeSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("present"),
    byte_offset: z.int().nonnegative(),
    byte_length: u16.positive(),
    max_stack: u16,
    max_locals: u16,
    exception_count: u16,
    attribute_count: u16,
    sha256: digestSchema,
    bytes_hex: z.string().regex(/^(?:[0-9a-f]{2})+$/u),
  }),
  z.strictObject({ status: z.literal("absent") }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: z.enum([
      "duplicate-code",
      "malformed-code",
      "unreadable-attribute-name",
    ]),
  }),
]);
export type JvmBytecode = z.infer<typeof jvmBytecodeSchema>;

const namedEntry = {
  index: u16,
  byte_offset: z.int().nonnegative(),
  byte_length: z.int().positive(),
  name_index: u16.positive(),
  name: z.string().nullable(),
} as const;
const memberIdentity = {
  ...namedEntry,
  descriptor_index: u16.positive(),
  descriptor: z.string().nullable(),
} as const;

const classNameEntrySchema = z.strictObject({
  ...namedEntry,
  class_index: u16.positive(),
});

const memberSchema = z.strictObject({
  ...memberIdentity,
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
  bytecode: jvmBytecodeSchema.exactOptional(),
});

const referenceSchema = z.strictObject({
  ...memberIdentity,
  constant_pool_index: u16.positive(),
  kind: z.enum(["field", "method", "interface-method"]),
  class_index: u16.positive(),
  owner_index: u16.positive(),
  owner: z.string().nullable(),
  name_and_type_index: u16.positive(),
});

const resultFacts = {
  internal_name: z.string().nullable(),
  coverage: analysisViewCoverageSchema,
  filter_coverage: z
    .strictObject({ table_total: u16, unresolved: u16 })
    .exactOptional(),
  byte_limited: z.boolean(),
  limitations: z.array(z.string()),
};

export const jvmMemberResultSchema = z.discriminatedUnion("table", [
  z.strictObject({
    ...resultFacts,
    table: classNameTables,
    items: z.array(classNameEntrySchema),
  }),
  z.strictObject({
    ...resultFacts,
    table: declarations,
    items: z.array(memberSchema),
  }),
  z.strictObject({
    ...resultFacts,
    table: z.literal("references"),
    items: z.array(referenceSchema),
  }),
]);

type Reference = z.infer<typeof referenceSchema>;
type ClassNameEntry = z.infer<typeof classNameEntrySchema>;
type Member = z.infer<typeof memberSchema>;
type Selection = z.infer<typeof jvmMemberInputSchema>;

class MemberPage<
  Table extends Selection["table"],
  Row extends Member | Reference | ClassNameEntry,
> {
  private readonly matchesOwner: ReturnType<typeof matchUtf8Constant>;
  private readonly matchesName: ReturnType<typeof matchUtf8Constant>;
  private readonly matchesDescriptor: ReturnType<typeof matchUtf8Constant>;
  private matches = 0;
  private unresolved = 0;
  private tableTotal = 0;
  private readonly items: Row[] = [];
  private readonly budget: RowByteBudget;
  private byteLimited = false;

  constructor(
    private readonly selection: Selection & { table: Table },
    protected readonly identity: JvmClassMetadata,
  ) {
    this.matchesOwner = matchUtf8Constant(selection.owner);
    this.matchesName = matchUtf8Constant(selection.name);
    this.matchesDescriptor = matchUtf8Constant(selection.descriptor);
    this.budget = createRowByteBudget(
      {
        internal_name: identity.internal_name,
        table: selection.table,
        items: [],
        limitations: [
          unreadableText,
          ...(this.filtered ? [unresolvedText] : []),
          ...(this.includeBytecode ? [unavailableCode] : []),
        ],
        ...(this.filtered
          ? { filter_coverage: { table_total: 65_535, unresolved: 65_535 } }
          : {}),
        coverage: WIDEST_VIEW_PAGE_COVERAGE,
        byte_limited: false,
      },
      "retain",
    );
  }

  private get filtered(): boolean {
    return (
      this.matchesOwner !== undefined ||
      this.matchesName !== undefined ||
      this.matchesDescriptor !== undefined
    );
  }

  get table(): Table {
    return this.selection.table;
  }

  get includeBytecode(): boolean {
    return this.table === "methods" && this.selection.include_bytecode === true;
  }

  select(
    nameIndex: number,
    descriptorIndex: number | undefined,
    read: ReadUtf8Constant,
    ownerIndex?: number,
  ): boolean {
    this.tableTotal += 1;
    const owner =
      ownerIndex === undefined
        ? undefined
        : this.matchesOwner?.(ownerIndex, read);
    if (owner === false) return false;
    const name = this.matchesName?.(nameIndex, read);
    if (name === false) return false;
    const descriptor =
      descriptorIndex === undefined
        ? undefined
        : this.matchesDescriptor?.(descriptorIndex, read);
    if (descriptor === false) return false;
    if (owner === null || name === null || descriptor === null) {
      this.unresolved += 1;
      return false;
    }
    const position = this.matches++;
    return (
      position >= this.selection.offset &&
      this.items.length < this.selection.limit &&
      !this.byteLimited
    );
  }

  protected admit(row: Row): void {
    if (this.budget.admit(row)) this.items.push(row);
    else this.byteLimited = true;
  }

  result() {
    const undecodable =
      this.identity.internal_name === null ||
      this.items.some(
        (row) =>
          row.name === null ||
          ("descriptor" in row && row.descriptor === null) ||
          ("owner" in row && row.owner === null),
      );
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
              table_total: this.tableTotal,
              unresolved: this.unresolved,
            },
          }
        : {}),
      byte_limited: this.byteLimited,
      limitations: [
        ...(undecodable ? [unreadableText] : []),
        ...(this.unresolved > 0 ? [unresolvedText] : []),
        ...(this.items.some(
          (row) => "bytecode" in row && row.bytecode?.status === "unavailable",
        )
          ? [unavailableCode]
          : []),
      ],
    };
  }
}

export class JvmClassNamePage extends MemberPage<
  z.infer<typeof classNameTables>,
  ClassNameEntry
> {
  add(facts: Omit<ClassNameEntry, "name">, read: ReadUtf8Constant): void {
    if (this.select(facts.name_index, undefined, read))
      this.admit({ ...facts, name: read(facts.name_index) });
  }
}

export class JvmMemberPage extends MemberPage<
  z.infer<typeof declarations>,
  Member
> {
  add(
    facts: Omit<Member, "access_flag_names" | "name" | "descriptor">,
    read: ReadUtf8Constant,
  ): void {
    this.admit({
      ...facts,
      name: read(facts.name_index),
      descriptor: read(facts.descriptor_index),
      access_flag_names: jvmMemberFlagNames(
        this.table,
        facts.access_flags,
        this.identity.major_version,
      ),
    });
  }
}

export class JvmReferencePage extends MemberPage<"references", Reference> {
  add(
    facts: Omit<Reference, "name" | "owner" | "descriptor">,
    read: ReadUtf8Constant,
  ): void {
    this.admit({
      ...facts,
      name: read(facts.name_index),
      owner: read(facts.owner_index),
      descriptor: read(facts.descriptor_index),
    });
  }
}
