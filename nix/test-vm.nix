{ pkgs, rea }:
let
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

    cp /run/current-system/sw/bin/ls sample-elf
    rea inspect-artifact ./sample-elf --json > elf.json
    jq -e '.normalized_result.substeps[0].evidence.normalized_result.manifest.root_format == "elf"' elf.json
    if rea update --json > update.json; then exit 1; fi
    jq -e '.reason == "managed-installation"' update.json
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
in
pkgs.testers.runNixOSTest {
  name = "rea";
  requiredFeatures.kvm = false;
  globalTimeout = 1200;
  nodes.machine = {
    imports = [ rea.nixosModules.default ];
    programs.rea.enable = true;
    users.users.tester.isNormalUser = true;
    users.users.profileuser = {
      isNormalUser = true;
      packages = [ rea.packages.${pkgs.stdenv.hostPlatform.system}.default ];
    };
    networking.useDHCP = false;
    environment.systemPackages = [ pkgs.jq ];
    virtualisation = {
      additionalPaths = [
        smoke
        userSmoke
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
    machine.succeed("su - profileuser -c ${userSmoke}", timeout=timedelta(minutes=5))
    machine.succeed("test ! -e /root/.claude.json")
  '';
}
