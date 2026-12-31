import { smallStackTest } from "../../support/process/smallStackTest.js";

smallStackTest(
  "follows long alias chains without a call per link",
  new URL("./longAliasChains.fixture.ts", import.meta.url),
);
