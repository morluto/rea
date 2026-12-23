{
  nixpkgs,
  pkgs,
  rea,
}:
let
  system = pkgs.stdenv.hostPlatform.system;
  package = rea.packages.${system}.default;
  alternate = pkgs.writeShellScriptBin "rea" "exit 0";
  installed =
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
  disabled = installed { };
  enabled = installed { enable = true; };
  overridden = installed {
    enable = true;
    package = alternate;
  };
  contains = list: target: builtins.any (p: p.outPath == target.outPath) list;
in
assert !(contains disabled package);
assert contains enabled package;
assert contains overridden alternate;
assert !(contains overridden package);
pkgs.runCommand "rea-nixos-module-check" { } "touch $out"
