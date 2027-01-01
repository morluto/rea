import { invariantViolation } from "./internalInvariant.js";

const isAmount = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

export class Budget {
  #used = 0;

  constructor(readonly maximum: number) {
    if (!isAmount(maximum))
      throw invariantViolation(
        `Budget maximum must be a non-negative safe integer, got ${String(maximum)}`,
      );
  }

  get used(): number {
    return this.#used;
  }

  get remaining(): number {
    return Math.max(0, this.maximum - this.#used);
  }

  get overCommitted(): number {
    return Math.max(0, this.#used - this.maximum);
  }

  tryCharge(amount: number): boolean {
    if (!isAmount(amount) || amount > this.remaining) return false;
    this.#used += amount;
    return true;
  }

  charge(amount: number, exhausted: () => Error): void {
    if (!this.tryCharge(amount)) throw exhausted();
  }

  chargeOverCommitting(amount: number): number {
    if (!isAmount(amount))
      throw invariantViolation(
        `Budget charge must be a non-negative safe integer, got ${String(amount)}`,
      );
    if (amount > Number.MAX_SAFE_INTEGER - this.#used)
      throw invariantViolation(
        "Budget charge would exceed safe integer accounting",
      );
    const shortfall = Math.max(0, amount - this.remaining);
    this.#used += amount;
    return shortfall;
  }

  chargeEvicting(amount: number, evict: () => number | undefined): boolean {
    if (!isAmount(amount) || amount > this.maximum) return false;
    while (amount > this.remaining) {
      const freed = evict();
      if (freed === undefined) return false;
      this.refund(freed);
    }
    return this.tryCharge(amount);
  }

  restore(mark: number): number {
    const released = Math.max(0, this.#used - mark);
    this.refund(released);
    return released;
  }

  refund(amount: number): void {
    if (!isAmount(amount))
      throw invariantViolation(
        `Budget refund must be a non-negative safe integer, got ${String(amount)}`,
      );
    this.#used = Math.max(0, this.#used - amount);
  }
}
