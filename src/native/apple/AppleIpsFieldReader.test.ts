import { expect, it } from "vitest";

import { InternalInvariantError } from "../../domain/internalInvariant.js";
import { FieldReader } from "./AppleIpsFieldReader.js";

it("reports another reader's integer fact as a broken internal assumption", () => {
  const read = new FieldReader(1024);
  const foreign = new FieldReader(1024).recordedInteger("2");
  expect(() => read.add(read.recordedInteger("40"), foreign)).toThrow(
    InternalInvariantError,
  );
});
