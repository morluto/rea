import { appendToMapList } from "../appendToMapList.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import type { JsonValue } from "../jsonValue.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import { literalSubstringPredicate } from "../analysisSearch.js";
import { normalizedFieldName } from "../environment/environmentStateWords.js";
import {
  directionOf,
  orderRole,
} from "../environment/environmentStateOrderParameters.js";
import {
  evaluatePostgrestFilter,
  parsePostgrestFilter,
  parsePostgrestOrder,
  supportsPostgrestFilter,
  type PostgrestFilter,
  type PostgrestObservedType,
} from "./postgrestQuery.js";
import {
  ownMember,
  isObject,
  recordedItemCount,
  formatItemCount,
  renderStateList,
  scalarText,
  type JsonObject,
  type StateEntity,
  type StateListView,
} from "./environmentStateRules.js";
import { counterAt, withCounter } from "./environmentStateCounters.js";

export type QueryParameter =
  | {
      readonly role: "filter";
      readonly field: string;
      readonly syntax?: "postgrest";
      readonly observed_types?: PostgrestObservedType[];
    }
  | { readonly role: "search"; readonly fields: string[] }
  | { readonly role: "sort"; readonly syntax?: "postgrest" }
  | { readonly role: "direction" }
  | { readonly role: "limit" }
  | { readonly role: "offset" }
  | { readonly role: "page"; readonly first: number }
  | { readonly role: "inert"; readonly values: string[] };

export interface ListQuery {
  readonly parameters: Record<string, QueryParameter>;
  readonly record_ordinals: number[];
  readonly totals: string[];
}

export interface QueryLine {
  readonly ordinal: number;
  readonly values: ReadonlyMap<string, string>;
  readonly listed: readonly string[];
  readonly choices: readonly (readonly [string, readonly QueryParameter[]])[];
  readonly entities: readonly StateEntity[];
}

const LIMIT = new Set([
  "count",
  "itemsperpage",
  "limit",
  "max_results",
  "maxresults",
  "maxsize",
  "page_size",
  "pagesize",
  "per_page",
  "perpage",
  "size",
  "take",
]);
const OFFSET = new Set(["_start", "offset", "skip", "start"]);

export const pagingRole = (
  name: string,
): "limit" | "offset" | "page" | undefined => {
  const key = name.toLowerCase();
  if (LIMIT.has(key)) return "limit";
  if (OFFSET.has(key)) return "offset";
  return key === "page" ? "page" : undefined;
};

const SEARCH = new Set([
  "keyword",
  "keywords",
  "q",
  "query",
  "search",
  "search_term",
  "searchterm",
  "term",
]);
const IDENTIFYING = ["id", "slug", "name"];
const MAX_COMBINATIONS = 256;
const MAX_QUERY_NAMES = 12;

const plainSearch = (value: string): boolean =>
  !/[:#"()[\]{}<>|*?\\]/u.test(value) &&
  !/(?:^|\s)(?:AND|OR|NOT)(?:\s|$)/u.test(value) &&
  !/(?:^|\s)[+-]\S/u.test(value);

const textOf = (value: JsonValue | undefined): string | undefined =>
  typeof value === "boolean" ? String(value) : scalarText(value);

const holds = (field: JsonValue | undefined, value: string): boolean => {
  const names = (item: JsonValue | undefined) =>
    isObject(item) &&
    IDENTIFYING.some((key) => textOf(ownMember(item, key)) === value);
  return Array.isArray(field)
    ? field.some((item) => textOf(item) === value || names(item))
    : textOf(field) === value || names(field);
};

const contains = (
  fields: readonly string[],
  term: string,
): ((entity: StateEntity) => boolean) => {
  if (term === "") return () => true;
  const matches = literalSubstringPredicate(term, false);
  return (entity) =>
    fields.some((field) => {
      const value = ownMember(entity.fields, field);
      return typeof value === "string" && matches(value);
    });
};

const sortKey = (
  value: string,
  names: readonly string[],
):
  | {
      readonly field: string;
      readonly descending: boolean;
      readonly nulls?: "first" | "last";
    }
  | undefined => {
  const field = (spelled: string) => {
    if (names.includes(spelled)) return spelled;
    const found = names.filter(
      (name) => normalizedFieldName(name) === normalizedFieldName(spelled),
    );
    return found.length === 1 ? found[0] : undefined;
  };
  if (names.includes(value)) return { field: value, descending: false };
  if (value.startsWith("-")) {
    const named = field(value.slice(1));
    return named === undefined ? undefined : { field: named, descending: true };
  }
  const whole = field(value);
  if (whole !== undefined) return { field: whole, descending: false };
  const postgrestOrder = parsePostgrestOrder(value);
  if (postgrestOrder !== undefined) {
    const named = field(postgrestOrder.column);
    if (named !== undefined)
      return {
        field: named,
        descending: postgrestOrder.descending,
        ...(postgrestOrder.nulls === undefined
          ? {}
          : { nulls: postgrestOrder.nulls }),
      };
  }
  const suffixed = /^(.+?)[\s:_-](asc|desc)$/iu.exec(value);
  const named = suffixed === null ? undefined : field(suffixed[1]!);
  return named === undefined
    ? undefined
    : { field: named, descending: suffixed![2]!.toLowerCase() === "desc" };
};

type SortKey =
  | { readonly absent: true }
  | { readonly absent: false; readonly number: number }
  | { readonly absent: false; readonly text: string };

const sortKeyOf = (value: JsonValue | undefined): SortKey => {
  if (value === undefined || value === null) return { absent: true };
  if (typeof value === "number") return { absent: false, number: value };
  const text = textOf(value) ?? JSON.stringify(value) ?? "";
  return { absent: false, text: text.toLowerCase() };
};

const compareSortKeys = (
  left: SortKey,
  right: SortKey,
  descending: boolean,
  nulls?: "first" | "last",
): number => {
  if (left.absent || right.absent) {
    if (left.absent && right.absent) return 0;
    const effectiveNulls = nulls ?? (descending ? "first" : "last");
    return left.absent
      ? effectiveNulls === "first"
        ? -1
        : 1
      : effectiveNulls === "first"
        ? 1
        : -1;
  }
  if ("number" in left && "number" in right)
    return (descending ? -1 : 1) * (left.number - right.number);
  const a = "text" in left ? left.text : String(left.number);
  const b = "text" in right ? right.text : String(right.number);
  return (descending ? -1 : 1) * compare(a, b);
};

const integer = (value: string): number | undefined => {
  const number = Number(value);
  return /^-?\d+$/u.test(value) && Number.isSafeInteger(number)
    ? number
    : undefined;
};

interface QueryCall {
  readonly selections: ((entity: StateEntity) => boolean)[];
  readonly postgrestFilters: {
    readonly field: string;
    readonly filter: PostgrestFilter;
    readonly observedTypes: readonly PostgrestObservedType[];
  }[];
  sort?: string;
  sortSyntax?: "postgrest" | undefined;
  direction?: string;
  limit?: number | undefined;
  offset: number;
  page?: { readonly index: number; readonly first: number };
}

const PAGING_ROLES = new Set(["sort", "direction", "limit", "offset", "page"]);

const readCall = (
  parameters: Readonly<Record<string, QueryParameter>>,
  values: ReadonlyMap<string, string>,
): QueryCall | undefined => {
  const call: QueryCall = { selections: [], postgrestFilters: [], offset: 0 };
  const taken = new Set<string>();
  for (const [name, value] of values) {
    const parameter = Object.hasOwn(parameters, name)
      ? parameters[name]
      : undefined;
    const number = integer(value);
    if (parameter === undefined || taken.has(parameter.role)) return undefined;
    if (PAGING_ROLES.has(parameter.role)) taken.add(parameter.role);
    if (parameter.role === "filter") {
      if (parameter.syntax === "postgrest") {
        const parsed = parsePostgrestFilter(value);
        if (parsed === undefined) return undefined;
        call.postgrestFilters.push({
          field: parameter.field,
          filter: parsed,
          observedTypes: parameter.observed_types ?? [],
        });
        call.selections.push(
          (entity) =>
            evaluatePostgrestFilter(
              parsed,
              ownMember(entity.fields, parameter.field),
            ) === true,
        );
      } else {
        call.selections.push((entity) =>
          holds(ownMember(entity.fields, parameter.field), value),
        );
      }
    } else if (parameter.role === "search") {
      if (!plainSearch(value)) return undefined;
      call.selections.push(contains(parameter.fields, value));
    } else if (parameter.role === "sort") {
      call.sort = value;
      call.sortSyntax = parameter.syntax;
    } else if (parameter.role === "direction") {
      const direction = directionOf(value);
      if (direction === undefined) return undefined;
      call.direction = direction;
    } else if (parameter.role === "inert") {
      if (!parameter.values.includes(value)) return undefined;
    } else if (number === undefined) return undefined;
    else if (parameter.role === "limit")
      call.limit = number > 0 ? number : undefined;
    else if (parameter.role === "offset" && number >= 0) call.offset = number;
    else if (parameter.role === "page" && number >= parameter.first)
      call.page = { index: number, first: parameter.first };
    else return undefined;
  }
  return call.direction !== undefined && call.sort === undefined
    ? undefined
    : call;
};

type QueryPage = {
  readonly page: StateEntity[];
  readonly total: number;
  readonly positional: readonly StateEntity[] | "all";
};

const sorted = (
  matched: StateEntity[],
  entities: readonly StateEntity[],
  call: QueryCall,
):
  | {
      readonly entities: StateEntity[];
      readonly positional: QueryPage["positional"];
    }
  | undefined => {
  if (call.sort === undefined || matched.length === 0)
    return { entities: matched, positional: "all" };
  const names = new Set<string>();
  for (const entity of entities)
    for (const name of Object.keys(entity.fields)) names.add(name);
  const order =
    call.sortSyntax === "postgrest"
      ? parsePostgrestOrder(call.sort)
      : undefined;
  const key =
    call.sortSyntax === "postgrest"
      ? order !== undefined && names.has(order.column)
        ? {
            field: order.column,
            descending: order.descending,
            ...(order.nulls === undefined ? {} : { nulls: order.nulls }),
          }
        : undefined
      : sortKey(call.sort, [...names]);
  if (key === undefined) return undefined;
  if (
    call.sortSyntax === "postgrest" &&
    entities.some((entity) => {
      const value = ownMember(entity.fields, key.field);
      return value !== undefined && value !== null && typeof value !== "number";
    })
  )
    return undefined;
  const descending =
    call.direction === undefined ? key.descending : call.direction === "desc";
  const decorated = matched.map((entity) => ({
    entity,
    sortKey: sortKeyOf(ownMember(entity.fields, key.field)),
  }));
  if (decorated.some(({ sortKey }) => "text" in sortKey)) {
    for (const entry of decorated) {
      if ("number" in entry.sortKey)
        entry.sortKey = { absent: false, text: String(entry.sortKey.number) };
    }
  }
  decorated.sort((left, right) =>
    compareSortKeys(left.sortKey, right.sortKey, descending, key.nulls),
  );
  for (const [index, { entity }] of decorated.entries())
    matched[index] = entity;
  const tied = (left: SortKey | undefined, right: SortKey | undefined) =>
    left !== undefined &&
    right !== undefined &&
    compareSortKeys(left, right, descending, key.nulls) === 0;
  return {
    entities: matched,
    positional: decorated
      .filter(
        ({ sortKey }, index) =>
          tied(decorated[index - 1]?.sortKey, sortKey) ||
          tied(sortKey, decorated[index + 1]?.sortKey),
      )
      .map(({ entity }) => entity),
  };
};

export const evaluateQuery = (
  parameters: Readonly<Record<string, QueryParameter>>,
  values: ReadonlyMap<string, string>,
  entities: readonly StateEntity[],
): QueryPage | undefined => {
  const call = readCall(parameters, values);
  if (call === undefined) return undefined;
  for (const { field, filter, observedTypes } of call.postgrestFilters)
    if (
      !supportsPostgrestFilter(
        filter,
        entities.map((entity) => ownMember(entity.fields, field)),
        observedTypes,
      )
    )
      return undefined;
  const selection = sorted(
    entities.filter((entity) =>
      call.selections.every((selects) => selects(entity)),
    ),
    entities,
    call,
  );
  if (selection === undefined) return undefined;
  const matched = selection.entities;
  let { offset } = call;
  const { limit, page } = call;
  if (page !== undefined && page.index > page.first) {
    if (limit === undefined) return undefined;
    offset += (page.index - page.first) * limit;
  }
  return {
    page: matched.slice(
      offset,
      limit === undefined ? undefined : offset + limit,
    ),
    total: matched.length,
    positional: selection.positional,
  };
};

export const answerQuery = (
  query: Pick<ListQuery, "parameters">,
  values: ReadonlyMap<string, string>,
  entities: readonly StateEntity[],
): (QueryPage & { readonly whole: boolean }) | undefined => {
  const result = evaluateQuery(query.parameters, values, entities);
  return result === undefined
    ? undefined
    : {
        ...result,
        whole:
          result.page.length === result.total &&
          [...values.keys()].every((name) =>
            PAGING_ROLES.has(query.parameters[name]!.role),
          ),
      };
};

const filterFields = (
  items: readonly JsonObject[],
  name: string,
  value: string,
  preferPostgrest = false,
): { readonly field: string; readonly syntax?: "postgrest" }[] => {
  if (items.length === 0) return [];
  const byNameSimilarity = (left: string, right: string) =>
    Number(normalizedFieldName(right) === normalizedFieldName(name)) -
    Number(normalizedFieldName(left) === normalizedFieldName(name));
  const literal = Object.keys(items[0]!)
    .filter((field) =>
      items.every((item) => holds(ownMember(item, field), value)),
    )
    .sort(byNameSimilarity)
    .slice(0, 4)
    .map((field) => ({ field }));
  const postgrest = parsePostgrestFilter(value);
  const operators =
    postgrest === undefined
      ? []
      : Object.keys(items[0]!)
          .filter((field) =>
            items.every(
              (item) =>
                evaluatePostgrestFilter(postgrest, ownMember(item, field)) ===
                true,
            ),
          )
          .sort(byNameSimilarity)
          .slice(0, 4)
          .map((field) => ({ field, syntax: "postgrest" as const }));
  return preferPostgrest
    ? [...operators, ...literal]
    : [...literal, ...operators];
};

const isUrl = (value: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\//iu.test(value);

const searchFields = (items: readonly JsonObject[], term: string): string[] => {
  if (term === "") return [];
  const matchesTerm = literalSubstringPredicate(term, false);
  const fields = new Set<string>();
  for (const item of items) {
    const matching = Object.keys(item).filter((field) => {
      const value = item[field];
      return typeof value === "string" && matchesTerm(value);
    });
    const plain = matching.filter((field) => !isUrl(item[field] as string));
    for (const field of plain.length > 0 ? plain : matching) fields.add(field);
  }
  return [...fields].sort(compare);
};

export const postgrestColumnFilter = (
  columns: ReadonlySet<string>,
  name: string,
  value: string,
): QueryParameter | undefined =>
  columns.has(name) && parsePostgrestFilter(value) !== undefined
    ? { role: "filter", field: name, syntax: "postgrest" }
    : undefined;

const choicesFor = (
  name: string,
  value: string,
  items: readonly JsonObject[],
  postgrestColumns?: ReadonlySet<string>,
): QueryParameter[] => {
  const preferPostgrest = postgrestColumns !== undefined;
  const key = name.toLowerCase();
  const choices: QueryParameter[] = [];
  const number = integer(value);
  const paging = pagingRole(name);
  if (
    (paging !== undefined &&
      (number === undefined || (paging !== "limit" && number < 0))) ||
    (SEARCH.has(key) && !plainSearch(value))
  )
    return [];
  const order = orderRole(name, value);
  if (order !== undefined) {
    if (order === "none") return [];
    if (order === "sort" && preferPostgrest)
      return parsePostgrestOrder(value) === undefined
        ? []
        : [{ role: "sort", syntax: "postgrest" }];
    return [{ role: order }];
  }
  const columnFilter =
    postgrestColumns && postgrestColumnFilter(postgrestColumns, name, value);
  if (columnFilter !== undefined) return [columnFilter];
  if (paging === "limit" || paging === "offset") choices.push({ role: paging });
  else if (paging === "page")
    choices.push({ role: "page", first: 1 }, { role: "page", first: 0 });
  else if (SEARCH.has(key)) {
    const fields = searchFields(items, value);
    if (fields.length > 0) choices.push({ role: "search", fields });
  }
  if (choices.length === 0 || SEARCH.has(key))
    for (const candidate of filterFields(items, name, value, preferPostgrest))
      choices.push(
        candidate.syntax === undefined
          ? { role: "filter", field: candidate.field }
          : {
              role: "filter",
              field: candidate.field,
              syntax: candidate.syntax,
            },
      );
  choices.push({ role: "inert", values: [value] });
  return choices;
};

export const lineChoices = (
  values: ReadonlyMap<string, string>,
  items: readonly JsonObject[],
  postgrestColumns?: ReadonlySet<string>,
): [string, QueryParameter[]][] =>
  values.size > MAX_QUERY_NAMES
    ? []
    : [...values].map(([name, value]) => [
        name,
        choicesFor(name, value, items, postgrestColumns),
      ]);

const listsAsRecorded = (
  line: QueryLine,
  parameters: Readonly<Record<string, QueryParameter>>,
): boolean => {
  const result = evaluateQuery(parameters, line.values, line.entities);
  return (
    result !== undefined &&
    result.page.length === line.listed.length &&
    result.page.every((entity, index) => entity.id === line.listed[index])
  );
};

const withoutIdleFilters = (
  line: QueryLine,
  chosen: Record<string, QueryParameter>,
): Record<string, QueryParameter> =>
  Object.fromEntries(
    Object.entries(chosen).map(([name, role]) => {
      const value = line.values.get(name)!;
      if (role.role !== "filter") return [name, role];
      if (role.syntax === "postgrest") {
        const parsed = parsePostgrestFilter(value);
        if (parsed !== undefined && namedLike(role.field, name))
          return [name, role];
        return parsed !== undefined &&
          line.entities.every(
            (entity) =>
              evaluatePostgrestFilter(
                parsed,
                ownMember(entity.fields, role.field),
              ) === true,
          )
          ? [name, { role: "inert", values: [value] }]
          : [name, role];
      }
      return line.entities.every((entity) =>
        holds(ownMember(entity.fields, role.field), value),
      )
        ? [name, { role: "inert", values: [value] }]
        : [name, role];
    }),
  );

export const explainLine = (
  line: QueryLine,
): Record<string, QueryParameter> | undefined => {
  const options = line.choices;
  let tried = 0;
  const search = (
    index: number,
    chosen: Record<string, QueryParameter>,
  ): Record<string, QueryParameter> | undefined => {
    if (index === options.length) {
      tried += 1;
      return listsAsRecorded(line, chosen)
        ? withoutIdleFilters(line, chosen)
        : undefined;
    }
    const [name, choices] = options[index]!;
    for (const choice of choices) {
      if (tried >= MAX_COMBINATIONS) return undefined;
      const found = search(index + 1, { ...chosen, [name]: choice });
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const found = search(0, {});
  if (found === undefined) return undefined;
  for (const [name, role] of Object.entries(found)) {
    if (role.role !== "page") continue;
    for (const candidate of line.choices.find(([key]) => key === name)?.[1] ??
      []) {
      if (candidate.role !== "page" || candidate.first === role.first) continue;
      if (tried >= MAX_COMBINATIONS) return undefined;
      tried++;
      if (listsAsRecorded(line, { ...found, [name]: candidate }))
        return undefined;
    }
  }
  return found;
};

const mergeRoles = (
  explained: readonly Record<string, QueryParameter>[],
): Record<string, QueryParameter> => {
  const roles = new Map<string, QueryParameter[]>();
  for (const parameters of explained)
    for (const [name, role] of Object.entries(parameters)) {
      appendToMapList(roles, name, role);
    }
  const merged: [string, QueryParameter][] = [];
  for (const [name, seen] of roles) {
    if (seen.every((role) => role.role === "inert")) {
      merged.push([
        name,
        {
          role: "inert",
          values: uniqueSorted(seen.flatMap((role) => role.values)),
        },
      ]);
      continue;
    }
    const active = seen.filter((role) => role.role !== "inert");
    const [first] = active;
    if (first!.role === "search") {
      if (active.every((role) => role.role === "search"))
        merged.push([
          name,
          {
            role: "search",
            fields: uniqueSorted(active.flatMap((role) => role.fields)),
          },
        ]);
      continue;
    }
    const firstJson = JSON.stringify(first);
    if (active.every((role) => JSON.stringify(role) === firstJson))
      merged.push([name, first!]);
  }
  return Object.fromEntries(merged);
};

const namedLike = (field: string, name: string): boolean => {
  const [left, right] = [normalizedFieldName(field), normalizedFieldName(name)];
  return left === right || right === `${left}id` || left === `${right}id`;
};

const trustedRoles = (
  parameters: Record<string, QueryParameter>,
  explained: readonly {
    readonly line: QueryLine;
    readonly parameters: Record<string, QueryParameter>;
  }[],
): Record<string, QueryParameter> =>
  Object.fromEntries(
    Object.entries(parameters).filter(([name, role]) => {
      if (role.role !== "filter" || namedLike(role.field, name)) return true;
      const values = new Set(
        explained
          .filter(
            (entry) => ownMember(entry.parameters, name)?.role === "filter",
          )
          .map((entry) => entry.line.values.get(name)),
      );
      return values.size >= 2;
    }),
  );

export const learnQuery = (
  lines: readonly QueryLine[],
): Pick<ListQuery, "parameters" | "record_ordinals"> | undefined => {
  const explained = lines.flatMap((line) => {
    const parameters = explainLine(line);
    return parameters === undefined ? [] : [{ line, parameters }];
  });
  if (explained.length === 0) return undefined;
  const parameters = trustedRoles(
    mergeRoles(explained.map((entry) => entry.parameters)),
    explained,
  );
  const record_ordinals = lines
    .filter((line) => listsAsRecorded(line, parameters))
    .map((line) => line.ordinal);
  return record_ordinals.length === 0
    ? undefined
    : { parameters, record_ordinals };
};

export const queryTotalCount = (
  value: JsonValue | undefined,
): number | undefined => {
  const count = recordedItemCount(value);
  return count !== undefined &&
    (typeof value !== "string" || String(count) === value)
    ? count
    : undefined;
};

export const renderQueryList = (
  view: Pick<StateListView, "pointer" | "counters" | "listed_ids"> & {
    readonly query: Pick<ListQuery, "totals">;
  },
  base: JsonValue,
  items: readonly JsonObject[],
  total: number,
): JsonValue =>
  view.query.totals.reduce(
    (body, name) => {
      const recorded = counterAt(base, name);
      return queryTotalCount(recorded) === undefined
        ? body
        : withCounter(body, name, formatItemCount(total, recorded!));
    },
    renderStateList(view, base, items, total === items.length),
  );
