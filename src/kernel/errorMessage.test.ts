import { expect, it } from "vitest";

import { errorMessage } from "./errorMessage.js";

it("uses an Error's message and stringifies any other caught value", () => {
  expect(errorMessage(new TypeError("bad input"))).toBe("bad input");
  expect(errorMessage("plain text")).toBe("plain text");
  expect(errorMessage(42)).toBe("42");
  expect(errorMessage(undefined)).toBe("undefined");
});

it("keeps diagnostics available when conversion itself throws", () => {
  expect(errorMessage({ toString: null })).toBe("Unprintable error");
  const failure = new Error();
  Object.defineProperty(failure, "message", {
    get() {
      throw new Error("message unavailable");
    },
  });
  expect(errorMessage(failure)).toBe("Unprintable error");
});
