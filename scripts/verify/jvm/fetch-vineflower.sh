#!/usr/bin/env bash
set -euo pipefail

jar="${1:?expected destination JAR}"
curl --proto '=https' --proto-redir '=https' --location --fail --silent \
  --show-error --retry 3 --max-time 60 \
  https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar \
  -o "$jar"

node -e '
  const bytes = require("node:fs").readFileSync(process.argv[1]);
  const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  require("node:assert/strict").equal(digest, "1dfcfe974395734fa467ce620661c7623d05ba83670de0529b1fbd63ff548b9d");
' "$jar"
