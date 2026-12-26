import type {
  ManagedMembersViewRequest,
  ManagedCountCollection,
} from "./managedMemberViewSchemas.js";
import { selectViewRows } from "./selectViewRows.js";
import type { ManagedMemberInspection } from "../managed/managedArtifact.js";
import { cachedImmutableJsonIndex } from "../immutableJson.js";
import { incrementCount } from "../valueCounts.js";

const indexFor = <T extends object, U>(build: (source: T) => U) => {
  const cached = cachedImmutableJsonIndex(build);
  return (source: T) => cached(source) ?? build(source);
};

const namespaceCounts = indexFor((types: ManagedMemberInspection["types"]) => {
  const counts = new Map<string, number>();
  for (const { namespace } of types) incrementCount(counts, namespace);
  return [...counts].sort(([, left], [, right]) => right - left);
});

type Literals = NonNullable<
  ManagedMemberInspection["user_strings"]
>["literals"];

const userStringLengths = indexFor((literals: Literals) => {
  const counts = new Map<number, number>();
  for (const { value } of literals) incrementCount(counts, value.length);
  return [...counts].sort(([left], [right]) => left - right);
});

const typeMemberCounts = indexFor((report: ManagedMemberInspection) => {
  const rows = report.types.map(({ token, row_offset, full_name }) => ({
    token,
    row_offset,
    full_name,
    field_count: 0,
    method_count: 0,
    member_count: 0,
  }));
  const owners = new Map<string, (typeof rows)[number] | null>();
  for (const row of rows)
    owners.set(row.token, owners.has(row.token) ? null : row);
  const assign = (
    members: readonly { readonly declaring_type_token: string | null }[],
    field: "field_count" | "method_count",
  ) => {
    let unassigned = 0;
    for (const { declaring_type_token } of members) {
      const owner =
        declaring_type_token === null ? null : owners.get(declaring_type_token);
      if (owner == null) {
        unassigned++;
        continue;
      }
      owner[field]++;
      owner.member_count++;
    }
    return unassigned;
  };
  const unassigned_fields = assign(report.fields, "field_count");
  const unassigned_methods = assign(report.methods, "method_count");
  rows.sort((left, right) => right.member_count - left.member_count);
  return { rows, unassigned_fields, unassigned_methods };
});

export const managedMemberCountPage = (
  report: ManagedMemberInspection,
  view: Extract<
    ManagedMembersViewRequest,
    { collection: ManagedCountCollection }
  >,
) => {
  const { collection } = view;
  switch (collection) {
    case "namespace_counts": {
      const { rows, total } = selectViewRows(
        namespaceCounts(report.types),
        view,
        undefined,
        ([namespace, type_count]) => ({ namespace, type_count }),
      );
      return {
        page: { collection, source_count: report.types.length, rows },
        total,
      };
    }
    case "type_member_counts": {
      const counts = typeMemberCounts(report);
      const { rows, total } = selectViewRows(
        counts.rows,
        view,
        undefined,
        (row) => ({ ...row }),
      );
      return {
        page: {
          collection,
          source_count: report.types.length,
          unassigned_fields: counts.unassigned_fields,
          unassigned_methods: counts.unassigned_methods,
          rows,
        },
        total,
      };
    }
    case "user_string_lengths": {
      if (report.user_strings === null) return null;
      const { literals } = report.user_strings;
      const { rows, total } = selectViewRows(
        userStringLengths(literals),
        view,
        undefined,
        ([utf16_code_units, literal_count]) => ({
          utf16_code_units,
          literal_count,
        }),
      );
      return {
        page: { collection, source_count: literals.length, rows },
        total,
      };
    }
  }
};
