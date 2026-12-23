{
  lib,
  stdenv,
  buildNpmPackage,
  importNpmLock,
  nodejs,
  autoPatchelfHook,
  procps,
}:

let
  manifest = builtins.fromJSON (builtins.readFile ../package.json);
  packageLock = lib.importJSON ../package-lock.json;
  inherit (stdenv.hostPlatform) node libc;
  accepts =
    target: values:
    let
      entries = lib.toList values;
    in
    entries == [ "any" ]
    || (
      !(builtins.elem "!${target}" entries)
      && (builtins.elem target entries || lib.all (lib.hasPrefix "!") entries)
    );
  incompatible = lib.filterAttrs (
    _: dep:
    (dep.optional or false)
    && !(
      accepts node.platform (dep.os or [ ])
      && accepts node.arch (dep.cpu or [ ])
      && accepts libc (dep.libc or [ ])
    )
  ) packageLock.packages;
  buildConfig = builtins.fromJSON (builtins.readFile ../tsconfig.build.json);
  excludedSuffixes = builtins.filter (suffix: builtins.elem "src/**/*${suffix}" buildConfig.exclude) [
    ".fixture.ts"
    ".test.ts"
  ];
  nodeGyp = "${nodejs}/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js";
  runtimePath = lib.makeBinPath [
    nodejs
    procps
  ];
in
buildNpmPackage {
  pname = manifest.name;
  version = manifest.version;
  inherit nodejs;
  disallowedRequisites = [ nodejs.dev ];
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../.agents/skills/reverse-engineer-anything
      ../.claude-plugin
      ../.codex-plugin
      ../.cursor-plugin
      ../.npmrc
      ../.nvmrc
      ../package.json
      ../package-lock.json
      ../tsconfig.json
      ../tsconfig.build.json
      (lib.fileset.fileFilter (
        file: !(lib.any (suffix: lib.hasSuffix suffix file.name) excludedSuffixes)
      ) ../src)
      (lib.fileset.intersection
        (lib.fileset.difference ../scripts ../scripts/ci)
        (lib.fileset.fileFilter (
          file:
            !(lib.hasPrefix "test-" file.name) && !(lib.hasInfix ".test." file.name)
        ) ../scripts))
      ../bridge
      ../third_party/evmole
      ../third_party/pwntools
      ../third_party/pwndbg
      ../third_party/wabt
      ../licenses
      ../install.sh
      ../assets/rea-plugin.png
      ../mcp.json
      ../website/public/assets/licenses/dinosaur.txt
      ../README.md
      ../DISCLAIMER.md
      ../THIRD_PARTY_NOTICES.md
      ../LICENSE
    ];
  };

  npmDeps = importNpmLock {
    npmRoot = ../.;
    inherit packageLock;
    packageSourceOverrides = lib.mapAttrs (_: _: null) incompatible;
  };
  npmConfigHook = importNpmLock.npmConfigHook.overrideAttrs (previous: {
    inherit nodeGyp;
    nodeSrc = nodejs.dev;
    buildCommand = previous.buildCommand + ''
      substituteInPlace "$out/nix-support/setup-hook" \
        --replace-fail 'npm_config_nodedir=' 'npm_package_config_node_gyp_nodedir='
    '';
  });
  npmFlags = [
    "--ignore-scripts"
    "--no-audit"
    "--no-fund"
  ];
  npmBuildScript = "compile";
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];

  preBuild = ''
    test "$npm_package_config_node_gyp_nodedir" = "${nodejs.dev}"
    test "$npm_config_node_gyp" = "${nodeGyp}"
    test -f "$npm_config_node_gyp"
    node scripts/check-dependency-install.mjs
    rm -rf node_modules/frida node_modules/*-linux-*-musl node_modules/@*/*-linux-*-musl
    autoPatchelf node_modules
  '';

  postBuild = ''
    npm run artifacts:skills --ignore-scripts
    node scripts/generate-skill-metadata.mjs --check
    node scripts/generate-cursor-plugin-skill.mjs --check
  '';

  installPhase = ''
    runHook preInstall
    npm prune --omit=dev --no-save --ignore-scripts --no-audit --no-fund
    rm -rf node_modules/frida node_modules/*-linux-*-musl node_modules/@*/*-linux-*-musl
    archive=$(npm pack --silent --ignore-scripts)
    root="$out/lib/node_modules/rea-agents"
    mkdir -p "$root" "$out/bin"
    tar -xzf "$archive" --strip-components=1 -C "$root"
    cp -r node_modules "$root/node_modules"
    substituteInPlace "$root/scripts/rea.mjs" \
      --replace-fail '#!/usr/bin/env node' '#!${nodejs}/bin/node
    process.env.PATH = ["${runtimePath}", process.env.PATH].filter(Boolean).join(":");'
    chmod +x "$root/scripts/rea.mjs"
    ln -s "$root/scripts/rea.mjs" "$out/bin/rea"
    ln -s "$root/scripts/rea.mjs" "$out/bin/rea-agents"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    node "$out/lib/node_modules/rea-agents/scripts/prepack.mjs"
    for command in rea rea-agents; do
      test "$(PATH=/no-ambient-tools "$out/bin/$command" --version)" = "$version"
    done
    runHook postInstallCheck
  '';

  meta = {
    inherit (manifest) description homepage;
    license = lib.licenses.mit;
    mainProgram = "rea";
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
  };
}
