#!/usr/bin/env bash
set -euo pipefail
export GIT_NO_LAZY_FETCH=1

if ancestor=$(git merge-base --all "${BASE_SHA:?}" "${HEAD_SHA:?}") &&
  [[ "$ancestor" != *$'\n'* ]] &&
  roots=$(git rev-list --max-parents=0 "$BASE_SHA" "$HEAD_SHA" "^$ancestor") &&
  [[ -z "$roots" ]]; then
  echo "complete=true"
else
  echo "complete=false"
fi
