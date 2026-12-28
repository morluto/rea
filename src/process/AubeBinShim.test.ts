import { expect, it } from "vitest";
import {
  aubeShimRegistration,
  registeredAubeShim,
  selectAubeWrapper,
} from "./AubeBinShim.js";

const nix = [
  "/run/current-system/sw/bin/dirname",
  "/run/current-system/sw/bin/readlink",
];
const usual = ["/bin/dirname", "/usr/bin/readlink"];

it.each([
  ["linux", nix, "nixos"],
  ["linux", usual, "adaptive"],
  ["linux", [...nix, ...usual], "adaptive"],
  ["linux", [nix[0]!], undefined],
  ["linux", [nix[1]!], undefined],
  ["linux", ["/opt/bin/readlink", "/opt/bin/dirname"], undefined],
  ["darwin", nix, undefined],
  ["darwin", usual, "adaptive"],
] as const)(
  "selects a complete set of system helpers on %s, case %#",
  (platform, paths, wrapper) => {
    const available = new Set<string>(paths);
    expect(selectAubeWrapper(platform, (path) => available.has(path))).toBe(
      wrapper,
    );
  },
);

it("recognizes only the complete NixOS wrapper", () => {
  const selected = {
    shim: "/opt/tools/rea",
    fallbackRuntime: "/opt/node/bin/node",
    wrapper: "nixos",
  } as const;
  const command = aubeShimRegistration(selected);
  expect(registeredAubeShim(command)).toEqual(selected);
  for (const helper of nix) {
    expect(command[2]).toContain(helper);
    const edited = command.map((s) =>
      s.replace(helper, helper.split("/").at(-1)!),
    );
    expect(registeredAubeShim(edited)).toBeUndefined();
  }
});
