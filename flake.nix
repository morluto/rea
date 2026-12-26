{
  description = "REA CLI and MCP server";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs, ... }:
    let
      forLinux = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
      ];
      withToolchain =
        build:
        forLinux (
          system:
          let
            pkgs = nixpkgs.legacyPackages.${system};
            nodejs = pkgs.callPackage ./nix/toolchain.nix { };
          in
          build pkgs nodejs
        );
    in
    {
      nixosModules.default = import ./nix/module.nix self [
        "environment"
        "systemPackages"
      ];
      homeModules.default = import ./nix/module.nix self [
        "home"
        "packages"
      ];

      packages = withToolchain (
        pkgs: nodejs: rec {
          rea = pkgs.callPackage ./nix/package.nix { inherit nodejs; };
          default = rea;
          nixos-test = import ./nix/test-vm.nix {
            inherit pkgs nodejs;
            rea = self;
          };
        }
      );

      apps = forLinux (system: rec {
        rea = {
          type = "app";
          program = "${self.packages.${system}.rea}/bin/rea";
          meta.description = self.packages.${system}.rea.meta.description;
        };
        default = rea;
      });

      formatter = forLinux (system: nixpkgs.legacyPackages.${system}.nixfmt);

      devShells = withToolchain (
        pkgs: nodejs: {
          default = pkgs.mkShell {
            TSRS_BINARY = "${pkgs.callPackage ./nix/tsrs.nix { }}/bin/tsrs";
            packages = [
              nodejs
              pkgs.git
              pkgs.python3
              pkgs.procps
              pkgs.pkg-config
              pkgs.patchelf
            ];
            npm_package_config_node_gyp_nodedir = "${nodejs.dev}";
          };
        }
      );

      checks = withToolchain (
        pkgs: nodejs: {
          development = pkgs.callPackage ./nix/check-development.nix {
            shell = self.devShells.${pkgs.stdenv.hostPlatform.system}.default;
            inherit (self.packages.${pkgs.stdenv.hostPlatform.system}.rea) npmDeps;
          };
          formatting =
            pkgs.runCommand "rea-nix-format-check"
              {
                nativeBuildInputs = [ self.formatter.${pkgs.stdenv.hostPlatform.system} ];
              }
              ''
                nixfmt --check ${./flake.nix} ${./nix}/*.nix
                touch "$out"
              '';
          native-addon = pkgs.callPackage ./nix/check-addon.nix {
            inherit nodejs;
            shell = self.devShells.${pkgs.stdenv.hostPlatform.system}.default;
          };
          installed = pkgs.callPackage ./nix/installed.nix {
            inherit nodejs;
            rea = self.packages.${pkgs.stdenv.hostPlatform.system}.rea;
          };
          toolchain =
            pkgs.runCommand "rea-toolchain-check"
              {
                inherit (self.devShells.${pkgs.stdenv.hostPlatform.system}.default)
                  nativeBuildInputs
                  TSRS_BINARY
                  ;
              }
              ''
                for tool in node npm; do
                  if [ "$(command -v "$tool")" != "${nodejs}/bin/$tool" ]; then
                    echo "Expected the pinned $tool in the REA development shell" >&2
                    exit 1
                  fi
                done
                test "$(node --version)" = "v$(cat ${./.nvmrc})"
                test "npm@$(npm --version)" = "$(node -p 'require("${./package.json}").packageManager')"
                for tool in git python3 ps pkg-config patchelf; do
                  "$tool" --version
                done
                echo 'const values: Array<string> = ["rea"];' > sample.ts
                "$TSRS_BINARY" --noEmit sample.ts
                touch "$out"
              '';
          profile = pkgs.callPackage ./nix/check-profile.nix {
            inherit nodejs;
            rea = self.packages.${pkgs.stdenv.hostPlatform.system}.rea;
          };
          nixos = import ./nix/check-module.nix {
            inherit nixpkgs pkgs;
            rea = self;
          };
        }
      );
    };
}
