import { describe, expect, it } from "vitest";
import { z } from "zod";

import { refusedAt } from "../../../tests/support/issueFacts.js";
import { PACKAGE_METADATA } from "../../generatedPackageMetadata.js";
import {
  BUILD_NODE_VERSION,
  buildSourceSchema,
  extraPackagesOf,
  renderBuildBundle,
} from "./appBuild.js";
import {
  request,
  localPayload,
  text,
  DRAWIO_URL,
  DRAWIO_SHA256,
  NOTES_URL,
  appImageRequest,
  tarballRequest,
} from "./appBuild.fixture.js";

describe("build bundle renderer", () => {
  it("installs an archive package, opens it on demand and adds REA in a build-only layer", () => {
    const bundle = renderBuildBundle(
      request({ kind: "archive", package: "mousepad", extra_packages: [] }),
      localPayload,
    );
    expect(bundle.name).toBe("mousepad");
    expect(bundle.files.map((file) => file.path)).toEqual([
      "envs/mousepad/env.toml",
      "envs/mousepad/mousepad_app.py",
      "envs/mousepad/install-rea.sh",
      "envs/mousepad/rea-payload.tar",
      "tasks/smoke.json",
    ]);
    expect(
      bundle.files.find((file) => file.path.endsWith("rea-payload.tar"))
        ?.content,
    ).toEqual({ copyFrom: "/builds/rea-prod.tar.xz" });
    const module = text(bundle.files, "envs/mousepad/mousepad_app.py");
    expect(module).toContain(
      'packages=Packages(apt=["mousepad", "libgtk-3-bin", "dconf-cli"])',
    );
    expect(module).toContain(
      `launch=Launch(at="demand", command=["sh", "-c", "cd \\"$HOME\\" 2>/dev/null; exec gtk-launch 'org.xfce.mousepad'"]),`,
    );
    expect(module).toContain('"arch": ["amd64", "arm64"]');
    expect(module).toContain(
      `Download(url="https://nodejs.org/dist/v${BUILD_NODE_VERSION}/node-v${BUILD_NODE_VERSION}-linux-x64.tar.xz", sha256="e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17", to="node-amd64.tar.xz", arch="amd64")`,
    );
    expect(module).toContain(
      'sha256="1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31", to="node-arm64.tar.xz", arch="arm64"',
    );
    expect(module).toContain('run=[RunScript(script="install-rea.sh")]');
    expect(module).not.toMatch(/paths=|@add_data|@get_data|@reset_data/u);
    expect(text(bundle.files, "envs/mousepad/env.toml")).toContain(
      'module = "mousepad_app.py:Mousepad"',
    );
    expect(JSON.parse(text(bundle.files, "tasks/smoke.json"))).toEqual([
      { id: "env", type: "deploy_env", env_id: "mousepad" },
    ]);
    const script = text(bundle.files, "envs/mousepad/install-rea.sh");
    expect(script).toContain('ln -sfn "$launcher" /opt/rea/rea.mjs');
    expect(script).toContain(
      `/opt/rea/node-v${BUILD_NODE_VERSION}-linux-*/bin/node`,
    );
    expect(script).toContain("exec /usr/local/bin/node /opt/rea/rea.mjs");
  });

  it("pins the Node.js release REA itself pins", () => {
    expect(BUILD_NODE_VERSION).toBe(PACKAGE_METADATA.pinnedNodeVersion);
  });
});

describe("build bundle install sources", () => {
  it("declares a vendor apt repository with its key file in the environment folder", () => {
    const key = Buffer.from(
      "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nAAAA\n-----END PGP PUBLIC KEY BLOCK-----\n",
    );
    const bundle = renderBuildBundle(
      {
        ...request({
          kind: "apt_repository",
          package: "geany",
          uri: "https://ppa.launchpadcontent.net/geany-dev/ppa/ubuntu",
          suite: "noble",
          components: ["main"],
          key_file: "/keys/geany.asc",
        }),
        desktop_entry: "geany",
        window_class: "Geany",
      },
      localPayload,
      key,
    );
    const module = text(bundle.files, "envs/geany/geany_app.py");
    expect(module).toContain(
      'sources=[AptSource(apt="https://ppa.launchpadcontent.net/geany-dev/ppa/ubuntu", suite="noble", components=["main"], key="apt-keys/geany.asc")],',
    );
    expect(module).toContain(
      'window={"class": "Geany"}, ready=Ready(window=True)',
    );
    const copied = bundle.files.find(
      (file) => file.path === "envs/geany/apt-keys/geany.asc",
    )?.content;
    expect(copied instanceof Uint8Array && key.equals(copied)).toBe(true);
  });

  it("installs an archive package's extra packages beside it", () => {
    const bundle = renderBuildBundle(
      request({
        kind: "archive",
        package: "freeplane",
        extra_packages: ["openjdk-17-jre"],
      }),
      localPayload,
    );
    expect(text(bundle.files, "envs/mousepad/mousepad_app.py")).toContain(
      'packages=Packages(apt=["freeplane", "openjdk-17-jre", "libgtk-3-bin", "dconf-cli"])',
    );
  });

  it("downloads a .deb for its architecture and installs it after its dependencies", () => {
    const sha256 = "a".repeat(64);
    const bundle = renderBuildBundle(
      request({
        kind: "package_file",
        url: "https://downloads.example.com/varicad.deb",
        sha256,
        architecture: "amd64",
        dependencies: ["libgl1"],
      }),
      {
        kind: "download",
        url: "https://releases.example.com/rea.tar.xz",
        sha256: "b".repeat(64),
      },
    );
    const module = text(bundle.files, "envs/mousepad/mousepad_app.py");
    expect(module).toContain(
      'packages=Packages(apt=["libgl1", "libgtk-3-bin", "dconf-cli"])',
    );
    expect(module).toContain(
      `Download(url="https://downloads.example.com/varicad.deb", sha256="${sha256}", to="vendor/package.deb", arch="amd64")`,
    );
    expect(module).toContain(
      `Download(url="https://releases.example.com/rea.tar.xz", sha256="${"b".repeat(64)}", to="rea-payload.tar")`,
    );
    expect(module).toContain('"arch": ["amd64"]');
    expect(module).not.toContain('to="node-arm64.tar.xz"');
    expect(module).toContain(
      'run=[RunScript(script="install-rea.sh"), RunScript(script="install-package.sh")]',
    );
    expect(text(bundle.files, "envs/mousepad/install-rea.sh")).toContain(
      "cp vendor/package.deb /opt/rea/package.deb",
    );
    expect(text(bundle.files, "envs/mousepad/install-package.sh")).toContain(
      "dpkg -i 'vendor/package.deb'",
    );
    expect(
      bundle.files.some((file) => file.path.endsWith("rea-payload.tar")),
    ).toBe(false);
  });
});

describe("build bundle download installs", () => {
  it("downloads an AppImage for its architecture and extracts it after REA's layer and before the Electron rewrite", () => {
    const source = appImageRequest("drawio");
    const bundle = renderBuildBundle(source, localPayload);
    const module = text(bundle.files, "envs/drawio/drawio_app.py");
    expect(module).toContain(
      'packages=Packages(apt=["libasound2t64", "libgtk-3-bin", "dconf-cli"])',
    );
    expect(module).toContain(
      `Download(url="${DRAWIO_URL}", sha256="${DRAWIO_SHA256}", to="vendor/app.AppImage", arch="arm64")`,
    );
    expect(module).toContain('"arch": ["arm64"]');
    expect(module).not.toContain('to="node-amd64.tar.xz"');
    expect(module).toContain(
      'run=[RunScript(script="install-rea.sh"), RunScript(script="install-download.sh"), RunScript(script="prepare-electron-launch.sh")]',
    );
    expect(module).toContain("exec gtk-launch 'drawio'");
    expect(text(bundle.files, "envs/drawio/install-download.sh")).toContain(
      "--appimage-extract",
    );
    expect(extraPackagesOf(source)).toEqual(["libasound2t64"]);
  });

  it("downloads a tarball and ships the desktop entry REA writes for its program", () => {
    const bundle = renderBuildBundle(
      tarballRequest("notes-2.0/bin/notes"),
      localPayload,
    );
    expect(text(bundle.files, "envs/notes/notes_app.py")).toContain(
      `Download(url="${NOTES_URL}", sha256="${"c".repeat(64)}", to="vendor/app.tar", arch="arm64")`,
    );
    expect(
      text(bundle.files, "envs/notes/applications/org.example.Notes.desktop"),
    ).toBe(
      "[Desktop Entry]\nType=Application\nName=Example Notes\nExec=/opt/rea-apps/org.example.Notes/notes-2.0/bin/notes %F\nTerminal=false\n",
    );
  });
});

describe("Electron launch rendering", () => {
  it("rewrites an Electron desktop command with the shared launch policy", async () => {
    const bundle = renderBuildBundle(
      {
        ...request({ kind: "archive", package: "typora", extra_packages: [] }),
        desktop_entry: "typora.desktop",
        electron: true,
      },
      localPayload,
    );
    expect(bundle.files.map((file) => file.path).sort()).toContain(
      "envs/typora/prepare-electron-launch.sh",
    );
    const module = text(bundle.files, "envs/typora/typora_app.py");
    expect(module).toContain(
      `launch=Launch(at="demand", command=["sh", "-c", "cd \\"$HOME\\" 2>/dev/null; exec gtk-launch 'typora'"]),`,
    );
    expect(module).toContain(
      'run=[RunScript(script="install-rea.sh"), RunScript(script="prepare-electron-launch.sh")]',
    );
    const plain = renderBuildBundle(
      {
        ...request({ kind: "archive", package: "typora", extra_packages: [] }),
        desktop_entry: "typora",
        electron: false,
      },
      localPayload,
    );
    expect(
      plain.files.some((file) =>
        file.path.endsWith("prepare-electron-launch.sh"),
      ),
    ).toBe(false);
  });
});

const packageFile = {
  kind: "package_file",
  url: "https://example.com/a.deb",
  sha256: "a".repeat(64),
  architecture: "amd64",
};
const aptRepository = {
  kind: "apt_repository",
  package: "geany",
  uri: "https://example.com/ubuntu",
  suite: "noble",
  key_file: "/keys/geany.gpg",
};
const tarball = tarballRequest("notes-2.0/bin/notes").install;
const appImage = appImageRequest("drawio").install;
const installs = (install: object) => ({
  kind: "request",
  desktop_entry: "mousepad",
  install,
});
const bundled = (fields: object) => ({
  kind: "bundle",
  path: "/tmp/bundle",
  ...fields,
});

describe("build source admission", () => {
  it.each<[string, unknown, string[]]>([
    ["a package file", installs(packageFile), []],
    ["an apt repository", installs(aptRepository), []],
    ["a tarball", installs(tarball), []],
    ["an AppImage", installs(appImage), []],
    ["a bundle", bundled({}), []],
    ["a setting", bundled({ settings: { REA_EXTRA_SETTING: "handle" } }), []],
    [
      "a desktop entry outside its folder",
      { ...installs(packageFile), desktop_entry: "../evil" },
      ["desktop_entry"],
    ],
    [
      "a URL with a user name",
      installs({ ...packageFile, url: "https://user@example.com/a.deb" }),
      ["install.url"],
    ],
    [
      "a URL with only a password",
      installs({ ...appImage, url: "https://:secret@example.com/a.AppImage" }),
      ["install.url"],
    ],
    [
      "an ftp repository",
      installs({ ...aptRepository, uri: "ftp://example.com/ubuntu" }),
      ["install.uri"],
    ],
    ["a relative bundle", bundled({ path: "relative/bundle" }), ["path"]],
    ...["not-a-url", "https://", "ftp://example.com/notes.tar.xz"].map(
      (url): [string, unknown, string[]] => [
        `the URL ${url}`,
        installs({ ...tarball, url }),
        ["install.url"],
      ],
    ),
    ...["../bin/sh", "/usr/bin/notes", "notes//notes"].map(
      (program): [string, unknown, string[]] => [
        `the program ${program}`,
        installs({ ...tarball, program }),
        ["install.program"],
      ],
    ),
    [
      "an uppercase digest",
      installs({ ...tarball, sha256: "C".repeat(64) }),
      ["install.sha256"],
    ],
    [
      "a name of two lines",
      installs({ ...tarball, name: "Notes\nExec=/bin/sh" }),
      ["install.name"],
    ],
    [
      "an unknown architecture",
      installs({ ...tarball, architecture: "armhf" }),
      ["install.architecture"],
    ],
    ...[
      "REA_AGENT_ENV_COMMAND",
      "REA_DOCKER_COMMAND",
      "REA_BUILD_COMPUTER_REA_ARCHIVE",
    ].map((name): [string, unknown, string[]] => [
      `the reserved setting ${name}`,
      bundled({ settings: { [name]: "handle" } }),
      [`settings.${name}`],
    ]),
  ])("judges %s", (_source, value, refused) => {
    expect(refusedAt(buildSourceSchema, value)).toEqual(refused);
  });

  it("advertises the reserved settings without look-around", () => {
    const advertised = JSON.stringify(z.toJSONSchema(buildSourceSchema));
    expect(advertised).not.toMatch(/\(\?<?[=!]/u);
    expect(advertised).toContain('"not":{"enum":["REA_AGENT_ENV_COMMAND"');
  });
});
