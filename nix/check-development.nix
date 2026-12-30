{
  runCommand,
  shell,
  npmDeps,
}:

runCommand "rea-development-check"
  {
    inherit (shell) nativeBuildInputs TSRS_BINARY npm_package_config_node_gyp_nodedir;
  }
  ''
    export HOME="$TMPDIR/home" TURBO_TELEMETRY_DISABLED=1
    export npm_config_offline=true npm_config_update_notifier=false
    mkdir -p "$HOME" scripts src/kernel tests/boundary/filesystem nix
    cp ${npmDeps}/{package.json,package-lock.json} .
    cp ${../.npmrc} .npmrc
    cp ${../.oxfmtrc.json} .oxfmtrc.json
    cp ${../.nvmrc} .nvmrc
    cp ${./node-archives.json} nix/node-archives.json
    cp ${./toolchain.nix} nix/toolchain.nix
    cp ${../scripts/check-dependency-install.mjs} scripts/check-dependency-install.mjs
    cp ${../src/kernel/isRecord.ts} src/kernel/isRecord.ts
    cp ${../tests/boundary/filesystem/nixToolchain.test.ts} tests/boundary/filesystem/nixToolchain.test.ts

    npm ci --include=dev --ignore-scripts --no-audit --no-fund
    cp --remove-destination ${../package.json} package.json
    cp --remove-destination ${../package-lock.json} package-lock.json
    npm run deps:check
    node_modules/.bin/turbo --version
    node_modules/.bin/oxfmt --check src/kernel/isRecord.ts
    node_modules/.bin/oxlint src/kernel/isRecord.ts
    node_modules/.bin/tsrs --noEmit --skipLibCheck --target es2023 src/kernel/isRecord.ts
    node_modules/.bin/vitest run tests/boundary/filesystem/nixToolchain.test.ts
    touch "$out"
  ''
