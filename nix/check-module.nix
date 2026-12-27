{
  nixpkgs,
  pkgs,
  rea,
}:
let
  system = pkgs.stdenv.hostPlatform.system;
  package = rea.packages.${system}.default;
  alternate = pkgs.writeShellScriptBin "rea" "exit 0";
  systemPackages =
    settings:
    (nixpkgs.lib.nixosSystem {
      inherit system;
      modules = [
        rea.nixosModules.default
        {
          system.stateVersion = "26.05";
          programs.rea = settings;
        }
      ];
    }).config.environment.systemPackages;
  homePackages =
    settings:
    (nixpkgs.lib.evalModules {
      specialArgs = { inherit pkgs; };
      modules = [
        rea.homeModules.default
        {
          options.home.packages = pkgs.lib.mkOption {
            type = pkgs.lib.types.listOf pkgs.lib.types.package;
            default = [ ];
          };
          config.programs.rea = settings;
        }
      ];
    }).config.home.packages;
  contains = list: target: builtins.any (p: p.outPath == target.outPath) list;
  check =
    installed:
    let
      disabled = installed { };
      enabled = installed { enable = true; };
      overridden = installed {
        enable = true;
        package = alternate;
      };
    in
    assert !(contains disabled package);
    assert contains enabled package;
    assert contains overridden alternate;
    assert !(contains overridden package);
    true;
in
assert check systemPackages;
assert check homePackages;
pkgs.runCommand "rea-nixos-module-check" { } "touch $out"
