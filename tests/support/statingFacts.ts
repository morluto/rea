import { expect } from "vitest";

const token = (fact: string): string =>
  `(?<!\\w)${fact.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&")}(?!\\w)`;

export const stating = (...facts: readonly string[]) =>
  expect.stringMatching(
    new RegExp(facts.map((fact) => `(?=[\\s\\S]*${token(fact)})`).join("")),
  );
