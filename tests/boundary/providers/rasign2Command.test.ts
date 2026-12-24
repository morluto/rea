import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { rasign2InputSchema } from "../../../src/domain/reverseEngineering.js";
import {
  RASIGN2_PROVIDER_IDENTITY,
  rasign2Command,
  rasign2CommandRejection,
} from "../../../src/radare2/Rasign2Command.js";

const path = resolve("fixture.bin");

describe("rasign2 command construction", () => {
  it("lists signature candidates with JSON output", () => {
    expect(rasign2Command({ operation: "list_signatures", path })).toEqual([
      "-j",
      path,
    ]);
  });

  it("inspects a FLIRT signature file", () => {
    expect(rasign2Command({ operation: "inspect_flirt", path })).toEqual([
      "-f",
      path,
    ]);
  });

  it("refuses a FLIRT file rasign2 cannot parse instead of an empty listing", () => {
    const rejection = rasign2CommandRejection(
      "ERROR: Invalid flirt version\nERROR: We encountered a problem while parsing the file\n",
    );
    expect(rejection).toBeDefined();
    expect(rejection?.refusal).toMatchObject({
      reason: "parse_failure",
      command: null,
      line: "ERROR: Invalid flirt version",
    });
    expect(rejection?.limitation).toContain(
      "an empty result is not an empty listing",
    );
  });

  it("refuses an unsupported FLIRT signature version the same way", () => {
    const rejection = rasign2CommandRejection(
      "ERROR: Unsupported flirt signature version\nERROR: We encountered a problem while parsing the file\n",
    );
    expect(rejection?.refusal).toMatchObject({
      reason: "parse_failure",
      command: null,
      line: "ERROR: Unsupported flirt signature version",
    });
  });
  it("refuses a signature file rasign2 cannot open", () => {
    const rejection = rasign2CommandRejection(
      "ERROR: Can't slurp /tmp/nope.sig\n",
    );
    expect(rejection?.refusal).toMatchObject({
      reason: "open_failure",
      command: null,
      line: "ERROR: Can't slurp /tmp/nope.sig",
    });
  });

  it("keeps a clean FLIRT inspection complete", () => {
    expect(rasign2CommandRejection("")).toBeUndefined();
    expect(rasign2CommandRejection("unrelated warning\n")).toBeUndefined();
  });
  it("names the rasign2 provider", () => {
    expect(RASIGN2_PROVIDER_IDENTITY).toEqual({
      id: "rasign2",
      name: "Rasign2",
      version: null,
    });
  });

  it("rejects operations outside the read-only set and unknown fields", () => {
    expect(
      rasign2InputSchema.safeParse({ path, operation: "write_database" })
        .success,
    ).toBe(false);
    expect(
      rasign2InputSchema.safeParse({
        path,
        operation: "list_signatures",
        extra: true,
      }).success,
    ).toBe(false);
  });
});
