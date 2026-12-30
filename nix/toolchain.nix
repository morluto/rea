{
  lib,
  stdenvNoCC,
  stdenv,
  fetchurl,
  python3,
  autoPatchelfHook,
}:

let
  version = lib.removeSuffix "\n" (builtins.readFile ../.nvmrc);
  manifest = builtins.fromJSON (builtins.readFile ../package.json);
  npmVersion = lib.removePrefix "npm@" manifest.packageManager;
  arch = stdenv.hostPlatform.node.arch;
  archive = "node-v${version}-linux-${arch}.tar.xz";
  hashes = builtins.fromJSON (builtins.readFile ./node-archives.json);
  npm = fetchurl {
    url = "https://registry.npmjs.org/npm/-/npm-${npmVersion}.tgz";
    hash = (builtins.fromJSON (builtins.readFile ../scripts/ci/npm-toolchain-integrity.json)).integrity;
  };
in
stdenvNoCC.mkDerivation {
  pname = "rea-nodejs";
  inherit version;
  outputs = [
    "out"
    "dev"
  ];
  src = fetchurl {
    url = "https://nodejs.org/dist/v${version}/${archive}";
    hash = hashes.${archive} or (throw "Missing checksum for ${archive} in nix/node-archives.json");
  };
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  passthru.python = python3;
  installPhase = ''
    runHook preInstall
    install -Dm755 bin/node "$out/bin/node"
    install -Dm644 LICENSE "$out/share/doc/node/LICENSE"
    install -d "$dev"
    cp -r include "$dev/"
    mkdir -p "$out/lib/node_modules/npm"
    tar -xzf ${npm} --strip-components=1 -C "$out/lib/node_modules/npm"
    for tool in npm npx; do
      substituteInPlace "$out/lib/node_modules/npm/bin/$tool-cli.js" \
        --replace-fail '#!/usr/bin/env node' "#!$out/bin/node"
      ln -s "../lib/node_modules/npm/bin/$tool-cli.js" "$out/bin/$tool"
    done
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    test -s "$dev/include/node/node_api.h"
    test -s "$dev/include/node/common.gypi"
    test ! -e "$out/include"
    for tool in npm npx; do
      test "$(PATH=/no-ambient-tools "$out/bin/$tool" --version)" = "${npmVersion}"
    done
    runHook postInstallCheck
  '';
  meta.platforms = [
    "x86_64-linux"
    "aarch64-linux"
  ];
}
