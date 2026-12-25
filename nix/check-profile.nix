{
  runCommand,
  buildEnv,
  jq,
  rea,
  nodejs,
}:

let
  profile = buildEnv {
    name = "profile";
    paths = [ rea ];
  };
  inherit (import ./next-profile.nix { inherit runCommand rea nodejs; }) nextNode nextRea;
  homePath = buildEnv {
    name = "home-manager-path";
    paths = [ nextRea ];
  };
  systemPath = buildEnv {
    name = "system-path";
    paths = [ nextRea ];
  };
in
runCommand "rea-profile-check" { nativeBuildInputs = [ jq ]; } ''
  export HOME="$TMPDIR/home"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${profile} .nix-profile
  cli="$HOME/.nix-profile/bin/rea"
  setup() {
    env -i HOME="$HOME" PATH=/no-ambient-tools "$cli" setup --client claude_code --json "$@"
  }
  mkdir -p .local/bin
  ln -s ../../.nix-profile/bin/rea .local/bin/rea
  cli="$HOME/.local/bin/rea" setup --yes > setup.json
  jq -e '.status == "ready"' setup.json
  jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
  cp .claude.json before.json

  editorCli="$HOME/.nix-profile/bin/rea-agents"
  setupEditors() {
    env -i HOME="$HOME" PATH=/no-ambient-tools "$1" setup --client codex --client cursor --skill=false --yes --json
  }
  ln -s "$editorCli" .local/bin/rea-agents
  ln -s rea-agents .local/bin/selected
  setupEditors "$HOME/.local/bin/selected" > editors.json
  unlink .local/bin/selected
  unlink .local/bin/rea-agents
  unlink .local/bin/rea
  jq -e '.status == "ready"' editors.json
  cp .codex/config.toml before.toml
  cp .cursor/mcp.json cursor.json
  jq -e --arg cli "$editorCli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' cursor.json
  ${nodejs}/bin/node - "$editorCli" <<'JS'
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const cli = process.argv[2];
  const { parse } = require("node:module").createRequire(fs.realpathSync(cli))("smol-toml");
  const saved = parse(fs.readFileSync("before.toml", "utf8")).mcp_servers.rea;
  assert.equal(saved.command, cli);
  assert.deepEqual(saved.args, ["mcp"]);
  JS

  mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)
  cat > record.cjs <<'JS'
  const fs = require("node:fs");
  if (process.argv[2] === "mcp" && process.argv[3] === "doctor") {
    fs.writeFileSync(process.env.HOME + "/selected", [process.execPath, fs.realpathSync(process.argv[1])].join("\n") + "\n");
  }
  JS
  checkGeneration() {
    printf '%s\n' "$1/bin/node" "$2/lib/node_modules/rea-agents/scripts/rea.mjs" > expected
    rm -f selected
    env -i HOME="$HOME" PATH=/no-ambient-tools NODE_OPTIONS="--require=$HOME/record.cjs" \
      "''${command[@]}" doctor --json > mcp.json
    cmp expected selected
    jq -e '.healthy and .inventory.tools.observed > 0' mcp.json
    cmp before.json .claude.json
    if ! test "$editorCli" -ef "$cli"; then
      echo "Profile launchers must select the same REA script" >&2
      exit 1
    fi
    setupEditors "$cli" > editors-again.json
    jq -e '.status == "ready" and .appliedActions == []' editors-again.json
    cmp before.toml .codex/config.toml
    cmp cursor.json .cursor/mcp.json
  }
  cli=${rea}/bin/rea-agents setup --yes > same.json
  jq -e '.status == "ready" and .appliedActions == []' same.json
  cmp before.json .claude.json
  cli=${nextRea}/bin/rea setup --dry-run > other.json
  jq -e 'any(.plannedActions[]; .kind == "configure_client")' other.json
  cmp before.json .claude.json

  checkGeneration ${nodejs} ${rea}
  ln -s ${homePath} home-path
  ln -sfn home-path .nix-profile
  checkGeneration ${nextNode} ${nextRea}
  setup --yes > home-manager.json
  jq -e '.status == "ready" and .appliedActions == []' home-manager.json
  cmp before.json .claude.json
  ln -sfn ${systemPath} .nix-profile
  checkGeneration ${nextNode} ${nextRea}
  ln -sfn ${profile} .nix-profile
  checkGeneration ${nodejs} ${rea}
  setup --yes > second.json
  jq -e '.status == "ready" and .appliedActions == []' second.json
  cmp before.json .claude.json

  ln -s ${profile} "other profile"
  old="$HOME/.nix-profile/bin"
  selected="$HOME/other profile/bin/rea-agents"
  choose() {
    env -i HOME="$HOME" PATH="$old" "$selected" setup --client claude_code --json "$@"
  }
  env -i HOME="$HOME" PATH="$old" "$selected" doctor --json > doctor.json || test -s doctor.json
  jq -e --arg selected "'$selected' setup" '
    .identity.registrations[] | select(.client == "claude_code")
    | .state == "stale" and (.remediation | contains($selected))
  ' doctor.json
  choose --dry-run > plan-switch.json
  jq -e 'any(.plannedActions[]; .kind == "configure_client")' plan-switch.json
  cmp before.json .claude.json
  choose --yes > switched.json
  jq -e --arg selected "$selected" '.mcpServers.rea | .command == $selected and .args == ["mcp"]' .claude.json
  cp .claude.json selected.json
  selected="$HOME/other profile/bin/rea"
  choose --yes > same-profile.json
  jq -e '.appliedActions == []' same-profile.json
  env -i HOME="$HOME" PATH="$old" ${rea}/bin/rea setup --client claude_code --yes --json > store.json
  cmp selected.json .claude.json
  setup --yes > returned.json
  cmp before.json .claude.json

  mkdir session
  ln -s ${profile} session/temporary
  env -i HOME="$HOME" PATH="$old" XDG_RUNTIME_DIR="$HOME/session" \
    "$HOME/session/temporary/bin/rea" setup --client claude_code --yes --json > temporary.json
  jq -e '.status == "ready" and .appliedActions == []' temporary.json
  cmp before.json .claude.json

  pinLauncher() {
    jq --arg node "${nodejs}/bin/node" --arg cli "$1" '
      .mcpServers.rea.command = $node | .mcpServers.rea.args = [$cli, "mcp"]
    ' before.json > .claude.json
    cp .claude.json pinned.json
  }
  refreshLauncher() {
    setup --dry-run > plan.json
    jq -e 'any(.plannedActions[]; .kind == "configure_client")' plan.json
    cmp pinned.json .claude.json
    setup --yes > refreshed.json
    jq -e '.status == "ready"' refreshed.json
    jq -e --slurp '.[0].mcpServers.rea == .[1].mcpServers.rea' before.json .claude.json
  }
  pinLauncher "$cli"
  refreshLauncher
  pinLauncher /nix/store/00000000000000000000000000000000-rea-agents-0.0.0/bin/rea
  refreshLauncher

  pinLauncher "$HOME/legacy/bin/rea"
  if setup --yes > unresolved.json; then exit 1; fi
  jq -e '.status == "needs_human" and .appliedActions == []' unresolved.json
  cmp pinned.json .claude.json
  mkdir legacy
  ln -s ../.nix-profile/bin legacy/bin
  refreshLauncher
  unlink legacy/bin
  cp .claude.json repaired.json
  setup --yes > repeated.json
  jq -e '.status == "ready" and .appliedActions == []' repeated.json
  cmp repaired.json .claude.json

  jq '.mcpServers.other = {command: "other-tool", args: ["keep"]}' .claude.json > shared.json
  cp shared.json .claude.json
  mkdir -p .claude/skills/other
  echo keep > .claude/skills/other/README.md
  test -s .claude/skills/reverse-engineer-anything/SKILL.md
  uninstall() {
    env -i HOME="$HOME" PATH=/no-ambient-tools "$1" uninstall --json > removal.json
    jq -e --arg status "$2" '
      .status == "complete" and
      ([.items[] | select(.name == "claude_code" or .name == "codex" or .name == "cursor")
        | select(.status == $status) | .name] | sort) == ["claude_code", "codex", "cursor"]
    ' removal.json
  }
  unlink .nix-profile
  uninstall ${rea}/bin/rea retained
  cmp shared.json .claude.json
  cmp before.toml .codex/config.toml
  cmp cursor.json .cursor/mcp.json
  test ! -e .claude/skills/reverse-engineer-anything
  ln -s ${profile} .nix-profile
  uninstall "$cli" removed
  jq -e '.mcpServers == {other: {command: "other-tool", args: ["keep"]}}' .claude.json
  test "$(cat .claude/skills/other/README.md)" = keep
  test -x "$editorCli"
  uninstall "$editorCli" skipped

  export HOME="$TMPDIR/prerelease"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${homePath} .nix-profile
  cli="$HOME/.nix-profile/bin/rea-agents"
  setup --skill=false --yes > prerelease.json
  jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
  cp .claude.json prerelease-client.json
  ln -sfn ${profile} .nix-profile
  setup --skill=false --yes > rollback.json
  jq -e '.status == "ready" and .appliedActions == []' rollback.json
  cmp prerelease-client.json .claude.json

  export HOME="$TMPDIR/other"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${rea} result
  cli="$HOME/result/bin/rea"
  setup --yes > local.json
  jq -e --arg node "${nodejs}/bin/node" --arg cli "${rea}/bin/rea" '
    .mcpServers.rea | .command == $node and .args == [$cli, "mcp"]
  ' .claude.json
  unlink result
  export HOME="$TMPDIR/directory-link"
  mkdir -p "$HOME/dotfiles/tools"
  cd "$HOME"
  ln -s ${profile} .nix-profile
  ln -s dotfiles/tools .local
  ln -s ../../.nix-profile/bin .local/bin
  cli="$HOME/.local/bin/rea" setup --skill=false --yes > setup.json
  setupEditors "$HOME/.local/bin/rea-agents" > editors.json
  unlink .local/bin
  cli="$HOME/.nix-profile/bin/rea"
  editorCli="$HOME/.nix-profile/bin/rea-agents"
  jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
  jq -e --arg cli "$editorCli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .cursor/mcp.json
  grep -Fx "command = \"$editorCli\"" .codex/config.toml
  ln -sfn ${homePath} .nix-profile
  setup --skill=false --yes > again.json
  setupEditors "$editorCli" > editors-again.json
  for file in again.json editors-again.json; do
    jq -e '.status == "ready" and .appliedActions == []' "$file"
  done

  export HOME="$TMPDIR/numbered"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${rea} selected
  ln -s selected result-2
  cli="$HOME/result-2/bin/rea-agents"
  setup --yes > numbered.json
  jq -e --arg node "${nodejs}/bin/node" --arg cli "${rea}/bin/rea-agents" '
    .mcpServers.rea | .command == $node and .args == [$cli, "mcp"]
  ' .claude.json
  export HOME="$TMPDIR/custom"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${rea} result-local
  cli="$HOME/result-local/bin/rea"
  setup --yes > custom.json
  jq -e --arg node "${nodejs}/bin/node" --arg cli "$cli" '
    .mcpServers.rea | .command == $node and .args == [$cli, "mcp"]
  ' .claude.json
  touch "$out"
''
