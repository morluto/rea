import { smallStackTest } from "../../support/process/smallStackTest.js";

smallStackTest(
  "keeps source facts from lists and alias chains too large for the call stack",
  new URL("./wideSourceLists.fixture.ts", import.meta.url),
);
