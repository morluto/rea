import type { ObjcListMembership } from "../domain/native/objcSwiftMetadata.js";

/**
 * Membership of an image's own Objective-C class or protocol list, kept apart
 * from which records were decoded and in what order. Any list slot that
 * resolves to an address establishes it, whether that address was first
 * reached through the list or otherwise.
 */
export class ObjcListMemberships<
  Row extends { list_membership?: ObjcListMembership | undefined },
> {
  readonly #membership = new Map<bigint, ObjcListMembership>();
  readonly #rows = new Map<bigint, Row>();

  /** A list slot names `address`, established or not. */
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

  /** The record decoded at `address` takes the membership its slots gave it. */
  decoded(address: bigint, row: Row): void {
    const membership = this.#membership.get(address);
    if (membership !== undefined) row.list_membership = membership;
    this.#rows.set(address, row);
  }
}
