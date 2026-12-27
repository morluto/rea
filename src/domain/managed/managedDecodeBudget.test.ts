import { describe, expect, it } from "vitest";

import {
  admitManagedProjection,
  ManagedDecodeBudget,
} from "./managedDecodeBudget.js";
import { ManagedReaderFailure } from "./managedReaderFailure.js";
import { InternalInvariantError } from "../internalInvariant.js";

describe("managed projection admission", () => {
  it("charges escaped and multibyte strings by their exact JSON byte length", () => {
    for (const text of [
      "plain ASCII",
      "\u0001",
      "€",
      '\u0001"\\€😀\ud800\udc00\ud800',
    ]) {
      const length = Buffer.byteLength(JSON.stringify(text));
      expect(
        admitManagedProjection(text, new ManagedDecodeBudget(length)),
      ).toBe(text);
      expect(() =>
        admitManagedProjection(text, new ManagedDecodeBudget(length - 1)),
      ).toThrow(ManagedReaderFailure);
    }
  });

  it("spends a record's prepaid charge once across and within containing projections", () => {
    const record = { name: "a".repeat(60) };
    const budget = new ManagedDecodeBudget(120);
    admitManagedProjection(record, budget);

    expect(admitManagedProjection({ records: [record] }, budget)).toEqual({
      records: [record],
    });
    expect(() => admitManagedProjection({ records: [record] }, budget)).toThrow(
      ManagedReaderFailure,
    );

    const repeated = new ManagedDecodeBudget(120);
    admitManagedProjection(record, repeated);
    expect(() =>
      admitManagedProjection({ records: [record, record] }, repeated),
    ).toThrow(ManagedReaderFailure);
  });
});

describe("managed decoding bounds", () => {
  it("bounds new row identities without charging lookup replay or merging tables", () => {
    const budget = new ManagedDecodeBudget();
    budget.reserve(64 * 1024 * 1024 - 512, null);
    budget.reserveRow(2, 1, 100);
    budget.reserveRow(12, 1, 200);

    expect(() => budget.reserveRow(2, 1, 100)).not.toThrow();
    expect(() => budget.reserveRow(2, 2, 300)).toThrow(ManagedReaderFailure);
    expect(() => budget.reserveRow(2, 2, 300)).toThrow(ManagedReaderFailure);
  });

  it("keeps concurrent decoding bounds within one budget until released", () => {
    const budget = new ManagedDecodeBudget();
    const bound = 40 * 1024 * 1024;

    budget.admitTransient(bound, null);
    expect(() => budget.admitTransient(bound, null)).toThrow(
      ManagedReaderFailure,
    );
    expect(() => budget.reserve(bound, null)).toThrow(ManagedReaderFailure);
    budget.releaseTransient();
    expect(() => budget.admitTransient(bound, null)).not.toThrow();
  });

  it("keeps an outer transient charge live across a nested transient scope", () => {
    const budget = new ManagedDecodeBudget(1000);

    budget.admitTransient(600, null);
    budget.withTransientScope(() => {
      budget.admitTransient(300, null);
      expect(() => budget.admitTransient(200, null)).toThrow(
        ManagedReaderFailure,
      );
      budget.reserve(100, null);
    });

    expect(() => budget.admitTransient(400, null)).toThrow(
      ManagedReaderFailure,
    );
    expect(() => budget.admitTransient(300, null)).not.toThrow();

    budget.releaseTransient();
    expect(() => budget.reserve(900, null)).not.toThrow();
    expect(() => budget.reserve(1, null)).toThrow(ManagedReaderFailure);
  });

  it("refunds interrupted scan charges and preserves the outer transient charge", () => {
    const budget = new ManagedDecodeBudget(1000);
    budget.admitTransient(600, null);

    const steps = budget.withTransientScopeSteps(function* () {
      budget.admitTransient(300, null);
      yield;
    });
    expect(steps.next().done).toBe(false);
    expect(() => budget.reserve(101, null)).toThrow(ManagedReaderFailure);
    expect(steps.return(undefined).done).toBe(true);
    expect(() => budget.admitTransient(401, null)).toThrow(
      ManagedReaderFailure,
    );
    expect(() => budget.admitTransient(400, null)).not.toThrow();

    budget.releaseTransient();
    expect(() => budget.reserve(1000, null)).not.toThrow();
  });
});

it.each([0, -1, 1.5])(
  "reports a %s representation allowance as a broken internal assumption",
  (maximumBytes) => {
    expect(() => new ManagedDecodeBudget(maximumBytes)).toThrow(
      InternalInvariantError,
    );
  },
);
