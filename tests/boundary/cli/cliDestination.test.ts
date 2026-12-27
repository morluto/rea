import { afterEach, expect, it } from "vitest";

import { cliResultDestination } from "../../../src/cli/cliDestination.js";

const original = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
afterEach(() => {
  if (original === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
  else Object.defineProperty(process.stdout, "isTTY", original);
});

it.each([true, false])(
  "keeps the terminal presentation (isTTY %s) for captured output",
  async (tty) => {
    Object.defineProperty(process.stdout, "isTTY", {
      value: tty,
      configurable: true,
    });
    const written: string[] = [];
    const destination = cliResultDestination((text) => written.push(text));
    expect((destination as { isTTY?: boolean }).isTTY).toBe(tty);
    await new Promise<void>((resolve, reject) =>
      destination.write("document", (cause) =>
        cause == null ? resolve() : reject(cause),
      ),
    );
    expect(written).toEqual(["document"]);
  },
);

it("writes to the process stream when nothing captures output", () => {
  expect(cliResultDestination(undefined)).toBe(process.stdout);
});

it.each([
  {
    name: "the original Error",
    createFailure: () => new Error("capture failed"),
    wrap: false,
  },
  {
    name: "an unprintable value",
    wrap: true,
    createFailure: () => Object.create(null) as object,
  },
  {
    name: "a value with an unreadable prototype",
    wrap: true,
    createFailure: () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    },
  },
])("reports $name through the stream", async ({ createFailure, wrap }) => {
  const failure = createFailure();
  const destination = cliResultDestination(() => {
    throw failure;
  });
  const error = new Promise<Error>((resolve) =>
    destination.once("error", resolve),
  );
  const result = new Promise<Error | null | undefined>((resolve) => {
    destination.write("document", resolve);
  });
  const reported = await result;
  if (wrap) {
    expect(reported?.message).toBe("Unable to describe the error");
    expect(reported?.cause).toBe(failure);
  } else expect(reported).toBe(failure);
  expect(await error).toBe(reported);
  expect(destination.destroyed).toBe(true);
});
