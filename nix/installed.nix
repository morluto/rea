{
  runCommand,
  jq,
  nodejs,
  procps,
  rea,
}:

runCommand "rea-installed-check" { nativeBuildInputs = [ jq ]; } ''
  packageSource=${rea.src}
  test -s "$packageSource/src/cli.ts"
  test -s "$packageSource/scripts/rea.mjs"
  test ! -e "$packageSource/scripts/ci"
  jq -s 'map(.packages)' "$packageSource/package-lock.json" ${rea.npmDeps}/package-lock.json \
    | ${nodejs}/bin/node ${./check-npm-sources.mjs}
  excluded=$(find "$packageSource/src" \( -name '*.test.ts' -o -name '*.fixture.ts' \) -print -quit)
  test -z "$excluded"
  excluded=$(find "$packageSource/scripts" \( -name 'test-*' -o -name '*.test.*' \) -print -quit)
  test -z "$excluded"

  export HOME="$TMPDIR/home"
  mkdir "$HOME"
  cli=${rea}/bin/rea
  fromClient() {
    env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH=/no-ambient-tools "$@"
  }

  if fromClient "$cli" update --json > update.json; then
    echo "The Nix installation must decline in-place updates" >&2
    exit 1
  fi
  jq -e '.reason == "managed-installation" and .latestVersion == null' update.json
  test -z "$(ls -A "$HOME")"

  fromClient "$cli" setup --client claude_code --dry-run --json > plan.json
  jq -e '
    .status == "planned" and .appliedActions == []
    and any(.plannedActions[]; .kind == "configure_client")
    and any(.plannedActions[]; .kind == "install_skill")
  ' plan.json
  test -z "$(ls -A "$HOME")"

  fromClient "$cli" setup --client claude_code --yes --json > setup.json
  jq -e '.status == "ready"' setup.json
  config="$HOME/.claude.json"
  test -s "$HOME/.claude/skills/reverse-engineer-anything/SKILL.md"
  jq -e --arg node "${nodejs}/bin/node" --arg cli "$cli" '
    .mcpServers.rea | .command == $node and .args == [$cli, "mcp"]
  ' "$config"
  cp "$config" before.json
  fromClient "$cli" setup --client claude_code --yes --json > repeated.json
  cmp before.json "$config"
  jq -e '.status == "ready" and .appliedActions == []' repeated.json

  missing=/nix/store/0123456789abcdfghijklmnpqrsvwxyz
  oldNode=$missing-rea-nodejs-24.23.0/bin/node
  oldRea=$missing-rea-agents-7.0.0/bin/rea
  for missingPart in package runtime both; do
    jq --arg part "$missingPart" --arg node "$oldNode" --arg cli "$oldRea" '
      if $part != "package" then .mcpServers.rea.command = $node else . end |
      if $part != "runtime" then .mcpServers.rea.args[0] = $cli else . end
    ' before.json > "$config"
    cp "$config" stale.json
    fromClient "$cli" setup --client claude_code --dry-run --json > refresh.json
    cmp stale.json "$config"
    jq -e '.status == "planned" and any(.plannedActions[]; .kind == "configure_client")' refresh.json
    fromClient "$cli" setup --client claude_code --yes --json > repaired.json
    jq -e '.status == "ready"' repaired.json
    if [ "$missingPart" = package ]; then cmp stale.json "$config.rea.backup"; fi
    jq -e --slurp '.[0].mcpServers.rea == .[1].mcpServers.rea' before.json "$config"
  done

  jq --arg other "$missing-other-7.0.0/bin/rea" '.mcpServers.rea.args[0] = $other' before.json > "$config"
  cp "$config" foreign.json
  if fromClient "$cli" setup --client claude_code --yes --json > refused.json; then exit 1; fi
  jq -e '.status == "needs_human" and .appliedActions == []' refused.json
  cmp foreign.json "$config"
  cp before.json "$config"

  ln -s ${rea} result-1
  link="$PWD/result-1/bin/rea"
  jq --arg link "$link" '.mcpServers.rea.args[0] = $link' before.json > "$config"
  cp "$config" linked.json
  fromClient "$link" setup --client claude_code --dry-run --json > relink.json
  cmp linked.json "$config"
  jq -e '.status == "planned" and any(.plannedActions[]; .kind == "configure_client")' relink.json
  fromClient "$link" setup --client claude_code --yes --json > relinked.json
  jq -e '.status == "ready"' relinked.json
  jq -e --slurp '.[0].mcpServers.rea == .[1].mcpServers.rea' before.json "$config"
  unlink result-1

  mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' "$config")
  fromClient "''${command[@]}" doctor --json > doctor.json
  jq -e '
    .healthy and .adapter == "production-stdio"
    and .inventory.tools.observed > 0
    and .inventory.tools.expected == .inventory.tools.observed
  ' doctor.json
  fromClient "$cli" inspect-artifact ${procps}/bin/ps --json > elf.json
  jq -e '
    .normalized_result.substeps[0].evidence.normalized_result
    | .manifest.root_format == "elf" and .coverage.status == "complete"
  ' elf.json
  fromClient ${nodejs}/bin/node ${./terminal.mjs} ${rea}
  echo 'WldTDR8AAAAhAAAAXQAAgAAAGzKLioQgZhpCdWWh2npUPQGXJWTy2tlLiGb///5HoAA=' | base64 --decode > avm1.swf
  echo 'Q1dTDdgAAAB4nDWOva4BURRGv2/v7WyVTETkNrdTy6k8AMVQaZXmMtdPJqYwUSk8jregVh1vJBJWsuq1Ro/z9fJD3Hp3fMgwBMm2T4qmqOpNmP/ty1UTjmVVrhof13VVFgfdHRo71bu1/VfFRvqgO+kUpzrN2XIGQwC+smW4OEghQCWUoJBGGEi1kGKaIce7Lqop5oAIIZ0U10uJS1ngd8scUIpaluKzG4ABMwEGMn3PvwAPzh7O' | base64 --decode > abc.swf
  checkMovie() {
    local kind="$1" signature="$2" extension="$3"
    fromClient "$cli" inspect-artifact "$kind.swf" --detail complete --json > "$kind-inventory.json"
    jq -e --arg signature "$signature" --arg extension "$extension" '
      .normalized_result.substeps[0].evidence.normalized_result
      | select(.coverage.status == "complete" and .occurrences[0].format_metadata.signature == $signature)
      | .occurrences[1] | select(.logical_path == ("scripts/1." + $extension))
      | select((.source_location != null) == ($signature == "FWS"))
    ' "$kind-inventory.json" > "$kind.json"
    fromClient "$cli" extract-artifact "$kind.swf" --occurrence-id "$(jq -er .occurrence_id "$kind.json")" \
      --output-root "$PWD/extracted-$kind" --json > "$kind-extraction.json"
  }
  checkMovie avm1 ZWS avm1
  jq -e '.format_metadata.reconstruction == {status:"inferred", source:"trace(\"ok\");"}' avm1.json
  printf '\x96\x04\x00\x00ok\x00\x26\x00' > expected.avm1
  cmp expected.avm1 extracted-avm1/scripts/1.avm1
  checkMovie abc CWS abc
  jq -e '
    .format_metadata.abc
    | .status == "decoded" and .classes[0].name == "Catalog"
      and .classes[0].instance_traits[0].name == "select"
      and .classes[0].instance_traits[0].method_index == 3
      and .methods[2].reconstruction.source == "class Catalog extends Object"
      and .methods[3].parameters[0].declared_type == "Boolean"
      and .methods[3].return_type == "int"
      and .methods[3].reconstruction == {status:"inferred", source:"return (flag ? 1 : 2);"}
    ' abc.json
  echo 'd1e0353ad83ac9772af2aa672ad563274d6dac0754f585c850db0653bd3732d4  extracted-abc/scripts/1.abc' | sha256sum -c -
  fromClient ${nodejs}/bin/node --input-type=module <<'JS'
  import { readFileSync, writeFileSync } from "node:fs";
  import { inflateSync } from "node:zlib";
  const packed = readFileSync("abc.swf");
  const header = Buffer.from(packed.subarray(0, 8));
  header.write("FWS");
  writeFileSync("plain.swf", Buffer.concat([header, inflateSync(packed.subarray(8))]));
  JS
  checkMovie plain FWS abc
  cmp extracted-plain/scripts/1.abc extracted-abc/scripts/1.abc
  echo 'RldTCl4AAABwAAyAAAB9AAAYAQA4CCkAcAAMgAAAfQABABRktP8AEBXAyASxsK8PHwrwDhPErw8KiDx1EAXD6AyB4EsHiGQeG1B4+cAAigMrADgDAAAAAID/QAAAAA==' | base64 --decode > media.swf
  fromClient "$cli" inspect-artifact media.swf --detail complete --json > media-inventory.json
  fromClient "$cli" extract-artifact media.swf --output-root "$PWD/extracted-media" --json > media-extraction.json
  fromClient ${nodejs}/bin/node ${./installed-mcp.mjs} ${rea}
  cmp before.json "$config"
  touch "$out"
''
