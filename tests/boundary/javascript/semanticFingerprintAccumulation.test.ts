import { smallStackTest } from "../../support/process/smallStackTest.js";

smallStackTest(
  "retains a fingerprint list wider than call arguments allow, projected directly or transferred",
  new URL("./semanticFingerprintAccumulation.fixture.ts", import.meta.url),
);
