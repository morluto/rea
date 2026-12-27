{
  runCommand,
  rea,
  nodejs,
}:

let
  nextNode = runCommand "rea-nodejs-${nodejs.version}" { } ''
    install -Dm755 ${nodejs}/bin/node "$out/bin/node"
  '';
  nextRea = runCommand "rea-agents-0.0.0-rc.1" { } ''
    base=${rea}/lib/node_modules/rea-agents
    root="$out/lib/node_modules/rea-agents"
    mkdir -p "$out/bin" "$root/scripts"
    for entry in "$base"/*; do
      if [ "$entry" != "$base/scripts" ]; then ln -s "$entry" "$root/"; fi
    done
    ln -s "$base/scripts/lib" "$root/scripts/lib"
    substitute "$base/scripts/rea.mjs" "$root/scripts/rea.mjs" \
      --replace-fail "${nodejs}/bin" "${nextNode}/bin"
    chmod +x "$root/scripts/rea.mjs"
    ln -s "$root/scripts/rea.mjs" "$out/bin/rea"
    ln -s "$root/scripts/rea.mjs" "$out/bin/rea-agents"
  '';
in
{
  inherit nextNode nextRea;
}
