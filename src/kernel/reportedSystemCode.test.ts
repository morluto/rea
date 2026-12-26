import { expect, it } from "vitest";
import {
  reportedSystemCode,
  systemCodeFromError,
} from "./reportedSystemCode.js";

it("reads a reported code once and preserves an empty string", () => {
  let reads = 0;
  const cause = {
    get code() {
      return ++reads === 1 ? "" : undefined;
    },
  };
  expect(reportedSystemCode(cause)).toBe("");
  expect(reads).toBe(1);
});

it("requires an Error only at Error-specific boundaries", () => {
  const record = { code: "EPIPE" };
  expect(reportedSystemCode(record)).toBe("EPIPE");
  expect(systemCodeFromError(record)).toBeUndefined();
  expect(systemCodeFromError(Object.assign(new Error(), record))).toBe("EPIPE");
});

it("leaves an unreadable system code unknown without replacing the failure", () => {
  const failure = Object.defineProperty(new Error("read failed"), "code", {
    get() {
      throw new Error("code unavailable");
    },
  });
  const { proxy, revoke } = Proxy.revocable(failure, {});
  for (const read of [reportedSystemCode, systemCodeFromError])
    expect(read(failure)).toBeUndefined();
  revoke();
  for (const read of [reportedSystemCode, systemCodeFromError])
    expect(read(proxy)).toBeUndefined();
});
