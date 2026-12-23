{
  runCommandCC,
  nodejs,
  python3,
  shell,
}:

runCommandCC "rea-node-addon-check"
  {
    nativeBuildInputs = [
      nodejs
      python3
    ];
    inherit (shell) npm_package_config_node_gyp_nodedir;
  }
  ''
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    test -s "$npm_package_config_node_gyp_nodedir/include/node/node_api.h"
    cat > binding.gyp <<'EOF'
    {"targets":[{"target_name":"sample","sources":["sample.c"]}]}
    EOF
    cat > sample.c <<'EOF'
    #include <node_api.h>
    NAPI_MODULE_INIT() {
      napi_value n;
      if (napi_create_int32(env, 42, &n) != napi_ok) return NULL;
      return n;
    }
    EOF
    node ${nodejs}/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild
    node -e 'require("node:assert/strict").equal(require("./build/Release/sample.node"), 42)'
    touch "$out"
  ''
