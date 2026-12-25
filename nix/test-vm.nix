{
  pkgs,
  rea,
  nodejs,
}:
let
  package = rea.packages.${pkgs.stdenv.hostPlatform.system}.default;
  inherit
    (pkgs.callPackage ./next-profile.nix {
      inherit nodejs;
      rea = package;
    })
    nextRea
    ;
  verifyMcp = ''
    started=$SECONDS
    env -i HOME="$HOME" PATH=/no-ambient-tools REA_MCP_DOCTOR_DEADLINE_MS=300000 \
      "''${command[@]}" doctor --json > mcp.json || {
      status=$?
      echo "Guest MCP doctor exited $status after $((SECONDS - started)) seconds" >&2
      jq -c '.checks[]? | select(.ok == false) | {name, detail: .detail[:320]}' mcp.json >&2 || true
      exit "$status"
    }
    echo "Guest MCP doctor passed in $((SECONDS - started)) seconds" >&2
    jq -e '
      .healthy and .adapter == "production-stdio"
      and .inventory.tools.observed > 0
      and .inventory.tools.expected == .inventory.tools.observed
    ' mcp.json
  '';
  smoke = pkgs.writeShellScript "rea-user-check" ''
    set -euo pipefail
    trap 'echo "REA guest check failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    test ! -e "$HOME/.claude.json"
    test "$(command -v rea)" = /run/current-system/sw/bin/rea
    test "$(rea --version)" = "$(rea-agents --version)"
    rea doctor --json > host.json || test -s host.json
    jq -e '.checks[] | select(.name == "host") | .ok and (.detail | contains("nixos"))' host.json

    rea setup --client claude_code --yes --json > setup.json
    jq -e '.status == "ready"' setup.json
    jq -e '.mcpServers.rea | .command == "/run/current-system/sw/bin/rea" and .args == ["mcp"]' .claude.json
    cp .claude.json before.json
    rea setup --client claude_code --yes --json > again.json
    jq -e '.status == "ready" and .appliedActions == []' again.json
    cmp before.json .claude.json

    mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)
    ${verifyMcp}

    cp /run/current-system/sw/bin/ls sample-elf
    rea inspect-artifact ./sample-elf --json > elf.json
    jq -e '.normalized_result.substeps[0].evidence.normalized_result.manifest.root_format == "elf"' elf.json
    if rea update --json > update.json; then exit 1; fi
    jq -e '.reason == "managed-installation"' update.json
  '';
  systemCheck = pkgs.writeShellScript "rea-system-switch" ''
    set -euo pipefail
    trap 'echo "REA system switch check failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    cmp before.json .claude.json
    mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)
    test "''${command[0]}" -ef "$1/bin/rea"
    test "$(command -v rea-agents)" -ef "$1/bin/rea-agents"
    ${verifyMcp}
    cmp before.json .claude.json
  '';
  userSmoke = pkgs.writeShellScript "rea-profile-check" ''
    set -euo pipefail
    test ! -e "$HOME/.claude.json"
    test "$(command -v rea)" = /etc/profiles/per-user/profileuser/bin/rea
    rea setup --client claude_code --yes --json > setup.json
    jq -e '.status == "ready"' setup.json
    jq -e '.mcpServers.rea | .command == "/etc/profiles/per-user/profileuser/bin/rea" and .args == ["mcp"]' .claude.json
    cp .claude.json user.json
    /run/current-system/sw/bin/rea setup --client claude_code --yes --json > system.json
    jq -e '.status == "ready"' system.json
    jq -e '.mcpServers.rea.command == "/run/current-system/sw/bin/rea"' .claude.json
    rea setup --client claude_code --yes --json > restored.json
    jq -e '.status == "ready"' restored.json
    cmp user.json .claude.json
    test -s "$HOME/.claude/skills/reverse-engineer-anything/SKILL.md"
  '';
  localRelease =
    selected:
    pkgs.writeText "rea-profile-flake.nix" ''
      {
        outputs = { self }: {
          packages.${pkgs.stdenv.hostPlatform.system}.default = derivation {
            name = "rea";
            system = "${pkgs.stdenv.hostPlatform.system}";
            builder = builtins.storePath "${pkgs.bash}" + "/bin/bash";
            args = [ "-ec" "exec $core/bin/ln -s $selected $out" ];
            core = builtins.storePath "${pkgs.coreutils}";
            selected = builtins.storePath "${selected}";
          };
        };
      }
    '';
  generations = pkgs.writeShellScript "rea-generations" ''
    set -euo pipefail
    trap 'echo "REA profile generation check failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    profile() {
      nix --offline --extra-experimental-features "nix-command flakes" profile "$@"
    }
    mkdir rea
    cat ${localRelease package} > rea/flake.nix
    profile add --impure "path:$HOME/rea"
    profile list --json | jq -e '.elements | keys == ["rea"]'
    cli="$HOME/.nix-profile/bin/rea"
    test "$cli" -ef ${package}/bin/rea
    mkdir -p .local/bin
    ln -s ../../.nix-profile/bin/rea .local/bin/selected
    setup() {
      env -i HOME="$HOME" PATH=/no-ambient-tools "$1" setup \
        --client claude_code --client codex --client cursor --skill=false --yes --json
    }
    setup "$HOME/.local/bin/selected" > setup.json
    unlink .local/bin/selected
    jq -e '.status == "ready"' setup.json
    for file in .claude.json .cursor/mcp.json; do
      jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' "$file"
    done
    grep -Fx "command = \"$cli\"" .codex/config.toml
    grep -Fx 'args = ["mcp"]' .codex/config.toml
    sha256sum .claude.json .cursor/mcp.json .codex/config.toml > configs
    mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)

    verify() {
      test "$cli" -ef "$1/bin/rea"
      ${verifyMcp}
      setup "$cli" > again.json
      jq -e '.status == "ready" and .appliedActions == []' again.json
      sha256sum -c configs
    }
    cat ${localRelease nextRea} > rea/flake.nix
    profile upgrade --impure rea
    profile list --json | jq -e '.elements | keys == ["rea"]'
    verify ${nextRea}
    profile rollback
    verify ${package}
  '';
  removal = pkgs.writeShellScript "rea-profile-removal" ''
    set -euo pipefail
    trap 'echo "REA profile removal failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    export XDG_STATE_HOME="$HOME/profile state"
    profile() {
      nix --offline --extra-experimental-features "nix-command flakes" \
        --option use-xdg-base-directories true profile "$@"
    }
    run() {
      env -i HOME="$HOME" XDG_STATE_HOME="$XDG_STATE_HOME" PATH=/no-ambient-tools "$@"
    }
    profile add ${package}
    profile list --json | jq -e '.elements | keys == ["rea-agents"]'
    cli="$XDG_STATE_HOME/nix/profile/bin/rea-agents"
    test "$cli" -ef ${package}/bin/rea-agents
    echo '{"mcpServers":{"other":{"command":"other-tool","args":["keep"]}}}' > .claude.json
    mkdir -p .codex .cursor
    cp .claude.json .cursor/mcp.json
    printf '%s\n' '[mcp_servers.other]' 'command = "other-tool"' > .codex/config.toml
    run "$cli" setup --client claude_code --client codex --client cursor --skill=false --yes --json > setup.json
    jq -e '.status == "ready"' setup.json
    for file in .claude.json .cursor/mcp.json; do
      jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' "$file"
    done
    grep -Fx "command = \"$cli\"" .codex/config.toml
    sha256sum .claude.json .codex/config.toml .cursor/mcp.json > configs
    uninstall() {
      run "$1" uninstall --json > removal.json
      jq -e --arg status "$2" '
        .status == "complete" and
        ([.items[] | select(.name == "claude_code" or .name == "codex" or .name == "cursor")
          | select(.status == $status) | .name] | sort) == ["claude_code", "codex", "cursor"]
      ' removal.json
    }

    profile remove rea-agents
    test ! -e "$cli"
    uninstall ${package}/bin/rea retained
    sha256sum -c configs
    profile rollback
    test "$cli" -ef ${package}/bin/rea-agents
    uninstall "$cli" removed
    for file in .claude.json .cursor/mcp.json; do
      jq -e '.mcpServers == {other: {command: "other-tool", args: ["keep"]}}' "$file"
    done
    grep -Fx '[mcp_servers.other]' .codex/config.toml
    grep -Fx 'command = "other-tool"' .codex/config.toml
    if grep -Fq '[mcp_servers.rea]' .codex/config.toml; then exit 1; fi
    uninstall "$cli" skipped
    profile remove rea-agents
    test ! -e "$cli"
  '';
in
pkgs.testers.runNixOSTest {
  name = "rea";
  requiredFeatures.kvm = false;
  globalTimeout = 3000;
  nodes.machine = {
    imports = [ rea.nixosModules.default ];
    programs.rea.enable = true;
    specialisation.preview.configuration.programs.rea.package = nextRea;
    users.users.tester.isNormalUser = true;
    users.users.profileuser = {
      isNormalUser = true;
      packages = [ package ];
    };
    users.users.generationuser.isNormalUser = true;
    users.users.removaluser.isNormalUser = true;
    networking.useDHCP = false;
    environment.systemPackages = [ pkgs.jq ];
    virtualisation = {
      additionalPaths = [
        smoke
        systemCheck
        userSmoke
        generations
        removal
      ];
      cores = 3;
      memorySize = 3072;
      useNixStoreImage = true;
      writableStore = true;
      writableStoreUseTmpfs = true;
      vlans = [ ];
      qemu.networkingOptions = pkgs.lib.mkForce [ "-nic none" ];
    };
  };
  testScript = ''
    from datetime import timedelta

    machine.wait_for_unit("multi-user.target")
    machine.succeed("su - tester -c ${smoke}", timeout=timedelta(minutes=15))
    for system, package in [
        ("/run/booted-system/specialisation/preview", "${nextRea}"),
        ("/run/booted-system", "${package}"),
    ]:
        machine.succeed(f"{system}/bin/switch-to-configuration test", timeout=timedelta(minutes=5))
        machine.succeed(f"su - tester -c '${systemCheck} {package}'", timeout=timedelta(minutes=8))
    machine.succeed("su - profileuser -c ${userSmoke}", timeout=timedelta(minutes=5))
    machine.succeed("su - generationuser -c ${generations}", timeout=timedelta(minutes=15))
    machine.succeed("su - removaluser -c ${removal}", timeout=timedelta(minutes=8))
    machine.succeed("test ! -e /root/.claude.json")
  '';
}
