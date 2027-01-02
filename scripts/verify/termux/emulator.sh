#!/usr/bin/env bash
set -euo pipefail

staging="${RUNNER_TEMP:?}/rea-termux"
app_home=/data/data/com.termux/files/home
prefix=/data/data/com.termux/files/usr
mkdir -p "$staging/diagnostics"
collect_diagnostics() {
  adb logcat -d > "$staging/diagnostics/logcat.txt" 2>&1 || true
  adb exec-out cat "$app_home/rea-ci/run.log" > "$staging/diagnostics/termux.log" 2>&1 || true
  adb exec-out cat "$app_home/rea-ci/status" > "$staging/diagnostics/status.txt" 2>&1 || true
}
trap collect_diagnostics EXIT

adb root
adb wait-for-device
adb install "$staging/termux-app_v0.118.3+github-debug_x86_64.apk"
adb shell am start -n com.termux/.app.TermuxActivity
deadline=$((SECONDS + 180))
until adb shell test -x "$prefix/bin/bash"; do
  if (( SECONDS >= deadline )); then
    echo 'Termux bootstrap did not finish within 180 seconds' >&2
    exit 1
  fi
  sleep 2
done

bash scripts/ci/archive-build-sources.sh termux > "$staging/source.tar"
app_script=scripts/verify/termux/in-app.sh
if [[ "${VERIFY_JVM:-false}" == true ]]; then
  app_script=scripts/verify/termux/jvm-in-app.sh
  mkdir -p "$staging/jvm"
  for release in 8 21; do
    mkdir -p "$staging/jvm/$release"
    "${JAVA_HOME_21_X64:?missing JDK 21}/bin/javac" -proc:none --release "$release" \
      -d "$staging/jvm/$release" tests/fixtures/jvm/Probe.java
  done
  (cd "$staging/jvm" && sha256sum {8,21}/fixtures/Probe.class > SHA256SUMS)
  tar --append --file "$staging/source.tar" dist -C "$staging" jvm
fi
adb push "$staging/source.tar" /data/local/tmp/rea-source.tar
adb push "$app_script" /data/local/tmp/rea-in-app.sh
adb shell chmod 644 /data/local/tmp/rea-source.tar /data/local/tmp/rea-in-app.sh
app_uid=$(adb shell stat -c %u /data/data/com.termux | tr -d '\r')
[[ "$app_uid" =~ ^[0-9]+$ && "$app_uid" != 0 ]]
adb shell mkdir -p "$app_home/rea-ci" "$app_home/.termux"
adb shell "echo allow-external-apps=true > $app_home/.termux/termux.properties"
adb shell cp /data/local/tmp/rea-in-app.sh "$app_home/rea-ci/in-app.sh"
adb shell cp /data/local/tmp/rea-source.tar "$app_home/rea-ci/source.tar"
adb shell chown -R "$app_uid:$app_uid" "$app_home/rea-ci" "$app_home/.termux"
adb shell restorecon -RF "$app_home/rea-ci" "$app_home/.termux"
adb shell am force-stop com.termux
launch=$(adb shell am start -W -n com.termux/.app.TermuxActivity)
printf '%s\n' "$launch"
if ! grep -Fxq 'Status: ok' <<< "${launch//$'\r'/}"; then
  echo 'Termux did not finish launching after reloading its settings' >&2
  exit 1
fi
adb shell am startservice \
  -n com.termux/.app.RunCommandService \
  -a com.termux.RUN_COMMAND \
  --es com.termux.RUN_COMMAND_PATH "$prefix/bin/bash" \
  --esa com.termux.RUN_COMMAND_ARGUMENTS "-l,$app_home/rea-ci/in-app.sh" \
  --es com.termux.RUN_COMMAND_WORKDIR "$app_home" \
  --ez com.termux.RUN_COMMAND_BACKGROUND true

deadline=$((SECONDS + 2100))
until adb shell test -f "$app_home/rea-ci/status"; do
  if (( SECONDS >= deadline )); then
    echo 'Termux verification exceeded 35 minutes' >&2
    exit 1
  fi
  sleep 5
done
adb exec-out cat "$app_home/rea-ci/run.log" | tee "$staging/diagnostics/termux.log"
status=$(adb shell cat "$app_home/rea-ci/status" | tr -d '\r')
[[ "$status" == 0 ]]
if [[ "${VERIFY_JVM:-false}" == true ]]; then
  grep -Fx "PASS Termux JVM class inspection" "$staging/diagnostics/termux.log"
fi
