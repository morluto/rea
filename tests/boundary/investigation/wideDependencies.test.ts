import { smallStackTest } from "../../support/process/smallStackTest.js";

smallStackTest(
  "keeps Unknown dependencies too many or too deep for the call stack",
  new URL("./wideDependencies.fixture.ts", import.meta.url),
);
