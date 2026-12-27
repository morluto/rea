{
  stdenv,
  stdenvNoCC,
  fetchurl,
  autoPatchelfHook,
}:

let
  lock = builtins.fromJSON (builtins.readFile ../package-lock.json);
  arch = stdenv.hostPlatform.node.arch;
  package = lock.packages."node_modules/@tsrs/linux-${arch}-gnu";
in
assert package.version == lock.packages."node_modules/tsrs".version;
stdenvNoCC.mkDerivation {
  pname = "rea-tsrs";
  inherit (package) version;
  src = fetchurl {
    url = package.resolved;
    hash = package.integrity;
  };
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  installPhase = ''
    runHook preInstall
    install -Dm755 tsrs "$out/bin/tsrs"
    install -m644 lib*.d.ts "$out/bin/"
    install -Dm644 -t "$out/share/doc/tsrs" LICENSE NOTICE.txt
    runHook postInstall
  '';
}
