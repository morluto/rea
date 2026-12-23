{
  runCommand,
  jq,
  nodejs,
  procps,
  rea,
}:

runCommand "rea-installed-check" { nativeBuildInputs = [ jq ]; } ''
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
  echo 'WldTDR8AAAAhAAAAXQAAgAAAGzKLioQgZhpCdWWh2npUPQGXJWTy2tlLiGb///5HoAA=' | base64 --decode > sample.swf
  printf '\x96\x04\x00\x00ok\x00\x26\x00' > expected.avm1
  fromClient "$cli" inspect-artifact sample.swf --detail complete --json > swf.json
  jq -e '
    .normalized_result.substeps[0].evidence.normalized_result.occurrences
    | .[0].format_metadata.signature == "ZWS"
      and .[1].format_metadata.reconstruction == {status:"inferred", source:"trace(\"ok\");"}
    ' swf.json
  jq -e '.normalized_result.substeps[0].evidence.normalized_result.occurrences[1]' swf.json > script.json
  fromClient "$cli" extract-artifact sample.swf --occurrence-id "$(jq -er .occurrence_id script.json)" \
    --output-root "$PWD/extracted" --json > extraction.json
  cmp expected.avm1 "extracted/$(jq -er .logical_path script.json)"
  cmp before.json "$config"
  fromClient ${nodejs}/bin/node ${./installed-mcp.mjs} ${rea}
  touch "$out"
''
