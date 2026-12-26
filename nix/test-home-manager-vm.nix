{
  pkgs,
  rea,
  source,
  configure,
  enabled,
  disabled,
  selected,
}:

let
  nodejs = pkgs.callPackage ./toolchain.nix { };
  inherit
    (pkgs.callPackage ./next-profile.nix {
      inherit nodejs;
      rea = selected;
    })
    nextRea
    nextNode
    ;
  replacement = configure {
    enable = true;
    package = nextRea;
  };
  client = ''
    setup() {
      env -i HOME="$HOME" PATH=/no-ambient-tools "$cli" setup --client claude_code --skill=false --yes --json
    }
    saveCommand() {
      test ! -e "$HOME/.claude.json"
      setup > setup.json
      jq -e '.status == "ready"' setup.json
      jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
      cp .claude.json before.json
    }
  '';
  checkCommand = ''
    cmp before.json .claude.json
    mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)
    env -i HOME="$HOME" PATH=/no-ambient-tools REA_MCP_DOCTOR_DEADLINE_MS=300000 \
      "''${command[@]}" doctor --json > mcp.json || {
      status=$?
      jq -c '.checks[]? | select(.ok == false) | {name, detail: .detail[:320]}' mcp.json >&2 || true
      exit "$status"
    }
    jq -e '
      .healthy and .adapter == "production-stdio"
      and .inventory.tools.observed > 0
      and .inventory.tools.expected == .inventory.tools.observed
    ' mcp.json
    setup > again.json
    jq -e '.status == "ready" and .appliedActions == []' again.json
    cmp before.json .claude.json
  '';
  activate = pkgs.writeShellScript "rea-home-activation" ''
    set -euo pipefail
    trap 'echo "Home Manager guest check failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    test ! -e "$HOME/.claude.json"
    cli="$HOME/.nix-profile/bin/rea"

    ${enabled}/activate
    test "$cli" -ef ${selected}/bin/rea
    test "$HOME/.nix-profile/bin/rea-agents" -ef ${selected}/bin/rea-agents
    ${client}
    saveCommand

    ${disabled}/activate
    test ! -e "$cli"
    test ! -e "$HOME/.nix-profile/bin/rea-agents"
    cmp before.json .claude.json

    switchAndCheck() {
      "$1/activate"
      test "$cli" -ef "$2/bin/rea"
      test "$HOME/.nix-profile/bin/rea-agents" -ef "$2/bin/rea-agents"
      test "$(head -n 1 "$cli")" = "#!$3/bin/node"
      ${checkCommand}
    }
    switchAndCheck ${enabled} ${selected} ${nodejs}
    switchAndCheck ${replacement} ${nextRea} ${nextNode}
    switchAndCheck ${enabled} ${selected} ${nodejs}
  '';
  integrated = pkgs.writeShellScript "rea-home-user-packages" ''
    set -euo pipefail
    test "$(id -u)" != 0
    bin=/etc/profiles/per-user/managed/bin
    if test "$3" = removed; then
      for name in rea rea-agents; do
        test ! -e "$bin/$name"
        test ! -L "$bin/$name"
        test "$(command -v "$name")" = "/run/current-system/sw/bin/$name"
        test "/run/current-system/sw/bin/$name" -ef "$1/bin/$name"
      done
      cmp before.json .claude.json
      exit 0
    fi
    cli="$bin/rea"
    test "$(command -v rea)" = "$cli"
    test "$cli" -ef "$1/bin/rea"
    test "$(command -v rea-agents)" -ef "$1/bin/rea-agents"
    test "$(head -n 1 "$cli")" = "#!$2/bin/node"
    if test "$3" = mixed; then
      test /run/current-system/sw/bin/rea -ef ${selected}/bin/rea
    else
      test ! -e /run/current-system/sw/bin/rea
    fi
    ${client}
    if test "$3" = initial; then saveCommand; fi
    ${checkCommand}
  '';
in
pkgs.testers.runNixOSTest {
  name = "rea-home-manager";
  requiredFeatures.kvm = false;
  globalTimeout = 3000;
  nodes.machine = {
    imports = [
      "${source}/nixos"
      rea.nixosModules.default
    ];
    specialisation.mixed.configuration = {
      programs.rea.enable = true;
      home-manager.users.managed.programs.rea.package = nextRea;
    };
    specialisation.removed.configuration = {
      programs.rea.enable = true;
      home-manager.users.managed.programs.rea.enable = pkgs.lib.mkForce false;
    };
    users.users.tester.isNormalUser = true;
    users.users.managed.isNormalUser = true;
    home-manager = {
      useGlobalPkgs = true;
      useUserPackages = true;
      users.managed = {
        imports = [ rea.homeModules.default ];
        home.stateVersion = "26.05";
        programs.rea.enable = true;
      };
    };
    networking.useDHCP = false;
    environment.systemPackages = [ pkgs.jq ];
    virtualisation = {
      additionalPaths = [
        activate
        integrated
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
    for phase, system, package, node in [
        ("initial", None, "${selected}", "${nodejs}"),
        ("mixed", "/run/booted-system/specialisation/mixed", "${nextRea}", "${nextNode}"),
        ("removed", "/run/booted-system/specialisation/removed", "${selected}", "${nodejs}"),
        ("restored", "/run/booted-system", "${selected}", "${nodejs}"),
    ]:
        if system is not None:
            machine.succeed(f"{system}/bin/switch-to-configuration test", timeout=timedelta(minutes=5))
        machine.wait_for_unit("home-manager-managed.service")
        command = f"${integrated} {package} {node} {phase}"
        machine.succeed(f"su - managed -c '{command}'", timeout=timedelta(minutes=10))
    machine.succeed("su - tester -c ${activate}", timeout=timedelta(minutes=20))
    machine.succeed("test ! -e /root/.claude.json")
  '';
}
