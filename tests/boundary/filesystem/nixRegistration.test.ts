import { expect, it } from "vitest";
import { removedReaInstallation } from "../../../src/application/InstalledReaPackage.js";

const store = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz";
const node = store + "-rea-nodejs-24.24.0/bin/node";
const app = store + "-rea-agents-7.1.0/bin/rea";

it.each([app, app + "-agents"])(
  "recognizes a collected REA launcher %s",
  (script) => {
    expect(removedReaInstallation(node, script, "linux")).toBe("nix");
  },
);
it.each([
  ["/usr/bin/node", app],
  [node.replace("rea-nodejs", "nodejs"), app],
  [node, app.replace("rea-agents", "other")],
  [node, app.replace("7.1.0", "7")],
  [node, app.replace("7.1.0", "7.1.0-backup")],
  [node, app.replace("abc", "abc\\")],
  [node, app.replace("123", "1234")],
  [node, app.replace("abc", "abe")],
  [node, app.replace("bin/rea", "bin/other")],
  [node, app.replace("bin/rea", "lib/../bin/rea")],
  [node, "/elsewhere" + app],
] as const)("leaves lookalike launcher %# unclaimed", (runtime, script) => {
  expect(removedReaInstallation(runtime, script, "linux")).toBeUndefined();
});
it("keeps the store convention specific to Linux", () => {
  expect(removedReaInstallation(node, app, "darwin")).toBeUndefined();
});
