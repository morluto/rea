import { describe, expect, it } from "vitest";

import {
  isAppImageHeader,
  ownershipCandidates,
  packageFromPath,
  parseAptPolicyOrigins,
  parseAptPolicyPackageSources,
  parseAptPolicySources,
  parseDpkgOwners,
  parseDpkgStatus,
} from "./linuxPackages.js";

describe("dpkg output", () => {
  it("adds merged-/usr ownership candidates only for merged system directories", () => {
    const paths = [
      "/usr/bin/editor",
      "/sbin/helper",
      "/usr/lib/x86_64-linux-gnu/libexample.so",
      "/lib64/ld-linux-x86-64.so.2",
      "/usr/lib32/libexample.so",
      "/libx32/libexample.so",
      "/usr/libo32/libexample.so",
      "/opt/vendor/app",
      "/home/ada/bin/app",
      "/usr/share/applications/app.desktop",
      "/usr/local/bin/app",
    ];
    expect(ownershipCandidates(paths)).toEqual([
      "/usr/bin/editor",
      "/bin/editor",
      "/sbin/helper",
      "/usr/sbin/helper",
      "/usr/lib/x86_64-linux-gnu/libexample.so",
      "/lib/x86_64-linux-gnu/libexample.so",
      "/lib64/ld-linux-x86-64.so.2",
      "/usr/lib64/ld-linux-x86-64.so.2",
      "/usr/lib32/libexample.so",
      "/lib32/libexample.so",
      "/libx32/libexample.so",
      "/usr/libx32/libexample.so",
      "/usr/libo32/libexample.so",
      "/libo32/libexample.so",
      "/opt/vendor/app",
      "/home/ada/bin/app",
      "/usr/share/applications/app.desktop",
      "/usr/local/bin/app",
    ]);
  });

  it("reads full owner rows and exact paths, and skips both kinds of diversion", () => {
    const editor = "/usr/bin/editor";
    const nested = "/opt/catalog: /usr/bin/editor";
    const missing = "/usr/bin/absent";
    expect(
      parseDpkgOwners(
        [
          "local diversion from: /usr/bin/editor",
          "local diversion to: /usr/bin/editor.old",
          "diversion by other from: /usr/bin/editor",
          "editor-common, editor:amd64: /usr/bin/editor",
          "other: /opt/catalog: /usr/bin/editor",
        ].join("\n"),
        [editor, nested, missing],
      ),
    ).toEqual({
      complete: true,
      owners: new Map([
        [editor, ["editor-common", "editor:amd64"]],
        [nested, ["other"]],
        [missing, []],
      ]),
    });
  });

  it("reads one status line", () => {
    expect(
      parseDpkgStatus("mousepad\t0.6.1-1build2\tamd64\tinstalled\n"),
    ).toEqual({
      name: "mousepad",
      version: "0.6.1-1build2",
      architecture: "amd64",
      status: "installed",
    });
    expect(parseDpkgStatus("")).toBeUndefined();
  });
});

describe("parseAptPolicySources", () => {
  it("lists the archives offering the installed version", () => {
    expect(
      parseAptPolicySources(
        [
          "mousepad:",
          "  Installed: 0.6.1-1build2",
          "  Candidate: 0.6.2-1",
          "  Version table:",
          "     0.6.2-1 500",
          "        500 http://archive.ubuntu.com/ubuntu oracular/universe amd64 Packages",
          " *** 0.6.1-1build2 500",
          "        500 http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages",
          "        100 /var/lib/dpkg/status",
        ].join("\n"),
      ),
    ).toEqual([
      "http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages",
    ]);
  });

  it("returns nothing for a version known only to dpkg", () => {
    expect(
      parseAptPolicySources(
        [
          "joplin:",
          "  Installed: 3.0.15",
          "  Candidate: 3.0.15",
          "  Version table:",
          " *** 3.0.15 100",
          "        100 /var/lib/dpkg/status",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("reads phased versions and priority padding in both policy modes", () => {
    const installed = "https://example.org/apt noble/main amd64 Packages";
    const alternate =
      "https://example.org/apt noble-updates/main amd64 Packages";
    const disabled = "https://example.org/apt experimental/main amd64 Packages";
    const versions = [
      "mousepad:",
      "  Version table:",
      "     0.6.3-1 500",
      `        500 ${alternate}`,
      " *** 0.6.2-1 1000 (phasenweise 40%)",
      `       1000 ${installed}`,
      `         -1 ${disabled}`,
      "        100 /var/lib/dpkg/status",
    ].join("\n");
    const origins = [
      "Package files:",
      `1000 ${installed}`,
      "     release o=Vendor,a=noble",
      `  -1 ${disabled}`,
      "     release o=Experimental,a=experimental",
      "Pinned packages:",
    ].join("\n");

    expect(parseAptPolicySources(versions)).toEqual([installed, disabled]);
    expect(parseAptPolicyPackageSources(versions).get("mousepad")).toEqual([
      alternate,
      installed,
      disabled,
    ]);
    expect(parseAptPolicyOrigins(origins)).toEqual(
      new Map([
        [installed, "Vendor"],
        [disabled, "Experimental"],
      ]),
    );
  });
});

describe("parseAptPolicyOrigins", () => {
  const policy = [
    "Package files:",
    " 100 /var/lib/dpkg/status",
    "     release a=now",
    " 500 http://ppa.launchpad.net/mozillateam/ppa/ubuntu noble/main arm64 Packages",
    "     release v=24.04,o=LP-PPA-mozillateam,a=noble,n=noble,l=Firefox ESR and security updates,c=main,b=arm64",
    "     origin ppa.launchpad.net",
    " 500 https://packages.example.com/apt stable/main arm64 Packages",
    "     release a=stable,c=main,b=arm64",
    "     origin packages.example.com",
    " 500 http://mirror.example.edu/ubuntu-ports noble-updates/universe arm64 Packages",
    "     release v=24.04,o=Ubuntu,a=noble-updates,n=noble,l=Ubuntu,c=universe,b=arm64",
    "     origin mirror.example.edu",
    " 500 http://ports.ubuntu.com/ubuntu-ports noble/universe arm64 Packages",
    "     release v=24.04,o=Ubuntu,a=noble,n=noble,l=Ubuntu,c=universe,b=arm64",
    "     origin ports.ubuntu.com",
    "Pinned packages:",
    "     firefox -> 128.5.0esr+build1-0ubuntu0.24.04.1~mt1 with priority 1001",
  ].join("\n");

  it("reads the origin apt reports for each package file", () => {
    expect(Object.fromEntries(parseAptPolicyOrigins(policy))).toEqual({
      "/var/lib/dpkg/status": null,
      "http://ppa.launchpad.net/mozillateam/ppa/ubuntu noble/main arm64 Packages":
        "LP-PPA-mozillateam",
      "https://packages.example.com/apt stable/main arm64 Packages": null,
      "http://mirror.example.edu/ubuntu-ports noble-updates/universe arm64 Packages":
        "Ubuntu",
      "http://ports.ubuntu.com/ubuntu-ports noble/universe arm64 Packages":
        "Ubuntu",
    });
  });

  it("keys origins by the source text the package policy lists", () => {
    const [source] = parseAptPolicySources(
      [
        "mousepad:",
        "  Installed: 0.6.1-1build2",
        "  Candidate: 0.6.1-1build2",
        "  Version table:",
        " *** 0.6.1-1build2 500",
        "        500 http://ports.ubuntu.com/ubuntu-ports noble/universe arm64 Packages",
        "        100 /var/lib/dpkg/status",
      ].join("\n"),
    );
    expect(parseAptPolicyOrigins(policy).get(source ?? "")).toBe("Ubuntu");
  });

  it("keeps a configured status filename intact before reading the next row", () => {
    const repository = "https://example.org/apt main amd64 Packages";
    const statusFile = `/custom/installed\n 500 ${repository}`;
    expect(
      parseAptPolicyOrigins(
        [
          "Package files:",
          ` 100 ${statusFile}`,
          "     release a=now",
          ` 500 ${repository}`,
          "     release o=Vendor",
        ].join("\n"),
        statusFile,
      ),
    ).toEqual(
      new Map([
        [statusFile, null],
        [repository, "Vendor"],
      ]),
    );
  });
});

describe("parseAptPolicyPackageSources", () => {
  it("resets source deduplication for each package header", () => {
    const shared = "https://apt.example.test/shared stable/main amd64 Packages";
    const old = "https://apt.example.test/old stable/main amd64 Packages";
    const latest = "https://apt.example.test/new stable/main amd64 Packages";
    const output = [
      "package-a:",
      `        500 ${shared}`,
      `        500 ${old}`,
      "package-b:",
      `        500 ${shared}`,
      "package-a:",
      `        500 ${shared}`,
      `        500 ${latest}`,
      `        500 ${shared}`,
    ].join("\n");

    expect([...parseAptPolicyPackageSources(output)]).toEqual([
      ["package-a", [shared, latest]],
      ["package-b", [shared]],
    ]);
  });

  it.each([
    "/var/lib/dpkg/status",
    "/custom/installed status",
    "/custom/installed status ",
    "/custom/installed\nstatus",
  ])(
    "lists every version's sources of each package, excluding status database %j",
    (statusFile) => {
      const updates =
        "http://ports.ubuntu.com/ubuntu-ports noble-updates/main arm64 Packages";
      const security =
        "http://ports.ubuntu.com/ubuntu-ports noble-security/main arm64 Packages";
      const noble =
        "http://ports.ubuntu.com/ubuntu-ports noble/main arm64 Packages";
      const typora = "https://downloads.typora.io/linux ./ Packages";
      // `apt-cache policy libnss3 typora nosuchpkg`; apt prints nothing for an unknown name.
      const output = [
        "libnss3:",
        "  Installed: 2:3.98-1ubuntu0.3",
        "  Candidate: 2:3.98-1ubuntu0.3",
        "  Version table:",
        " *** 2:3.98-1ubuntu0.3 500",
        `        500 ${updates}`,
        `        500 ${security}`,
        `       1000 ${statusFile}`,
        "     2:3.98-1build1 500",
        `        500 ${noble}`,
        "typora:",
        "  Installed: 1.14.9-1",
        "  Candidate: 1.14.9-1",
        "  Version table:",
        " *** 1.14.9-1 500",
        `        500 ${typora}`,
        `          1 ${statusFile}`,
        "     1.14.8-1 500",
        `        500 ${typora}`,
        "",
      ].join("\n");

      expect(parseAptPolicyPackageSources(output, statusFile)).toEqual(
        new Map([
          ["libnss3", [updates, security, noble]],
          ["typora", [typora]],
        ]),
      );
    },
  );
});

describe("packageFromPath", () => {
  it("recognises snaps, flatpaks and AppImages by location", () => {
    expect(
      packageFromPath("/snap/firefox/4793/usr/lib/firefox/firefox"),
    ).toEqual({ kind: "snap", name: "firefox", revision: "4793" });
    expect(packageFromPath("/snap/bin/firefox")).toEqual({
      kind: "snap",
      name: "firefox",
      revision: null,
    });
    expect(
      packageFromPath(
        "/var/lib/flatpak/app/org.gnucash.GnuCash/x86_64/stable/active/files/bin/gnucash",
      ),
    ).toEqual({ kind: "flatpak", name: "org.gnucash.GnuCash" });
    expect(
      packageFromPath("/var/lib/flatpak/exports/bin/org.gnucash.GnuCash"),
    ).toEqual({ kind: "flatpak", name: "org.gnucash.GnuCash" });
    expect(packageFromPath("/home/ada/Apps/Joplin-3.0.15.AppImage")).toEqual({
      kind: "appimage",
    });
    expect(packageFromPath("/usr/bin/mousepad")).toBeUndefined();
  });

  it("recognises the AppImage magic in an ELF header", () => {
    const header = Uint8Array.from([
      0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0x41, 0x49, 0x02,
    ]);
    expect(isAppImageHeader(header)).toBe(true);
    expect(isAppImageHeader(header.with(10, 0x03))).toBe(false);
    expect(isAppImageHeader(header.subarray(0, 8))).toBe(false);
  });
});

describe("credentials in apt-cache policy", () => {
  it("leaves out a user name and password apt prints in a source's URI", () => {
    const printed =
      "https://rea-user:p@ss@apt.example.com/repo stable/main amd64 Packages";
    const clean = "https://apt.example.com/repo stable/main amd64 Packages";
    const versions = [
      "typora:",
      "  Version table:",
      " *** 1.0-1 500",
      `        500 ${printed}`,
      "        100 /var/lib/dpkg/status",
    ].join("\n");

    expect(parseAptPolicySources(versions)).toEqual([clean]);
    expect(parseAptPolicyPackageSources(versions).get("typora")).toEqual([
      clean,
    ]);
    expect([
      ...parseAptPolicyOrigins(
        [
          "Package files:",
          ` 500 ${printed}`,
          "     release o=Example,a=stable,c=main,b=amd64",
        ].join("\n"),
      ).keys(),
    ]).toEqual([clean]);
  });
});
