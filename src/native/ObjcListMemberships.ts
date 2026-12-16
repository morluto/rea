import type { ObjcListMembership } from "../domain/native/objcSwiftMetadata.js";

export class ObjcListMemberships<
  Row extends { list_membership?: ObjcListMembership | undefined },
> {
  readonly #membership = new Map<bigint, ObjcListMembership>();
  readonly #rows = new Map<bigint, Row>();

  listed(address: bigint, membership: ObjcListMembership): void {
    const merged =
      this.#membership.get(address) === "established" ||
      membership === "established"
        ? "established"
        : "unresolved";
    this.#membership.set(address, merged);
    const row = this.#rows.get(address);
    if (row !== undefined) row.list_membership = merged;
  }

  decoded(address: bigint, row: Row): void {
    const membership = this.#membership.get(address);
    if (membership !== undefined) row.list_membership = membership;
    this.#rows.set(address, row);
  }
}
