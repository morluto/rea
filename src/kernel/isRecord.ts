type RecordMembers<T> = Exclude<Extract<T, object>, readonly unknown[]>;

export function isRecord<T>(
  value: T,
): value is ([RecordMembers<T>] extends [never] ? T : RecordMembers<T>) &
  Record<string, unknown>;
export function isRecord(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const asRecord = (value: unknown) =>
  isRecord(value) ? value : undefined;

export const copyOwnRecord = (
  value: unknown,
): Record<string, unknown> | undefined =>
  isRecord(value) ? Object.fromEntries(Object.entries(value)) : undefined;

export const ownField = <Value>(
  record: Readonly<Record<string, Value>>,
  key: string,
): Value | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);
