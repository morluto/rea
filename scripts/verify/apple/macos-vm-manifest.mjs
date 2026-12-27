export const GUEST_SCRIPT_PRELUDE = String.raw`
set -eu
setopt pipefail
tab=$'\t'
fail() { print -u2 -r -- "$1"; exit 1; }
row() { print -r -- "$1$tab$2"; }
rows() { /usr/bin/awk -v k="$1" -v t="$tab" '{ print k t $0 }'; }
`;

export const APPLE_ID_ACCOUNTS_SCRIPT = String.raw`
plist=$(/usr/bin/defaults export MobileMeAccounts -) || fail "cannot export Apple ID accounts"
accounts=$(print -r -- "$plist" | /usr/bin/plutil -extract Accounts raw -expect array -o - - 2>&1) || {
  case $accounts in
    *"No value at that key path"*) accounts=0 ;;
    *) fail "cannot read Apple ID accounts: $accounts" ;;
  esac
}
row apple_id_accounts "$accounts"
`;

export const GUEST_MANIFEST_SCRIPT = String.raw`${GUEST_SCRIPT_PRELUDE}
collected_at=$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)
row collected_at "$collected_at"
product_version=$(/usr/bin/sw_vers -productVersion)
row product_version "$product_version"
build_version=$(/usr/bin/sw_vers -buildVersion)
row build_version "$build_version"
arch=$(/usr/bin/uname -m)
row arch "$arch"

agent=$(command -v tart-guest-agent || print /opt/homebrew/bin/tart-guest-agent)
version=$("$agent" --version)
row guest_agent_version "$version"

user=$(/usr/bin/id -un)
row user_name "$user"
membership=$(/usr/sbin/dseditgroup -o checkmember -m "$user" admin 2>&1 || true)
case $membership in
  "yes "*) row user_admin true ;;
  "no "*) row user_admin false ;;
  *) fail "cannot determine admin membership: $membership" ;;
esac

${APPLE_ID_ACCOUNTS_SCRIPT}
tcc() {
  local out
  out=$(/usr/bin/sqlite3 -readonly -separator "$tab" "$2" 'select service, client, indirect_object_identifier, auth_value from access order by 1, 2, 3, 4') || fail "cannot read $2; the Tart guest agent needs Full Disk Access"
  if [ -n "$out" ]; then print -r -- "$out" | rows "$1"; fi
}
tcc tcc_user "$HOME/Library/Application Support/com.apple.TCC/TCC.db"
tcc tcc_system "/Library/Application Support/com.apple.TCC/TCC.db"

/usr/bin/security list-keychains -d user | /usr/bin/sed 's/^ *"//; s/"$//' | rows search_list
keychains="$HOME/Library/Keychains"
(cd "$keychains" && /usr/bin/find . -type f) | LC_ALL=C /usr/bin/sort | while IFS= read -r f; do
  sha=$(/usr/bin/shasum -a 256 -- "$keychains/$f" | /usr/bin/cut -d' ' -f1)
  row keychain_file "$f$tab$sha"
done

for d in "$HOME/Downloads" "$HOME/Applications" /Applications; do
  if [ -d "$d" ]; then /usr/bin/find "$d" -xattrname com.apple.quarantine; fi
done | LC_ALL=C /usr/bin/sort | while IFS= read -r p; do
  value=$(/usr/bin/xattr -s -p com.apple.quarantine "$p") || fail "cannot read quarantine of $p"
  row quarantine "$p$tab$value"
done

/sbin/mount | /usr/bin/awk -v t="$tab" '/virtio-?fs/ { print "virtiofs" t $0 }'
print end
`;

const SCALARS = [
  "collected_at",
  "product_version",
  "build_version",
  "arch",
  "guest_agent_version",
  "user_name",
  "user_admin",
  "apple_id_accounts",
];

export const parseGuestManifest = (stdout) => {
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.at(-1) !== "end")
    throw new Error("Guest manifest is truncated: missing end marker");
  lines.pop();
  const scalars = new Map();
  const lists = {
    tcc_user: [],
    tcc_system: [],
    search_list: [],
    keychain_file: [],
    quarantine: [],
    virtiofs: [],
  };
  for (const line of lines) {
    const [kind, ...fields] = line.split("\t");
    if (Object.hasOwn(lists, kind)) {
      lists[kind].push(fields);
    } else if (SCALARS.includes(kind) && fields.length === 1) {
      if (scalars.has(kind)) throw new Error(`Guest manifest repeats ${kind}`);
      scalars.set(kind, fields[0]);
    } else {
      throw new Error(`Guest manifest has a malformed line: ${line}`);
    }
  }
  for (const name of SCALARS) {
    if (!scalars.has(name))
      throw new Error(`Guest manifest is missing ${name}`);
    if (scalars.get(name).trim() === "")
      throw new Error(`Guest manifest has a blank ${name}`);
  }
  const exactly = (kind, width) => {
    for (const fields of lists[kind]) {
      if (fields.length !== width)
        throw new Error(`Guest manifest has a malformed ${kind} row`);
      if (fields.some((field) => field.trim() === ""))
        throw new Error(`Guest manifest has a blank ${kind} field`);
    }
    return lists[kind];
  };
  const admin = scalars.get("user_admin");
  const accounts = scalars.get("apple_id_accounts");
  if (!["true", "false"].includes(admin))
    throw new Error(`Guest manifest has an invalid user_admin: ${admin}`);
  if (!/^\d+$/u.test(accounts))
    throw new Error(
      `Guest manifest has an invalid apple_id_accounts: ${accounts}`,
    );
  const tcc = (kind) =>
    exactly(kind, 4).map(([service, client, target, auth_value]) => ({
      service,
      client,
      target,
      auth_value,
    }));
  return {
    collected_at: scalars.get("collected_at"),
    macos: {
      product_version: scalars.get("product_version"),
      build_version: scalars.get("build_version"),
      arch: scalars.get("arch"),
    },
    guest_agent_version: scalars.get("guest_agent_version"),
    user: { name: scalars.get("user_name"), admin: admin === "true" },
    apple_id_accounts: Number(accounts),
    tcc_user: tcc("tcc_user"),
    tcc_system: tcc("tcc_system"),
    keychains: {
      search_list: exactly("search_list", 1).map(([path]) => path),
      files: exactly("keychain_file", 2).map(([name, sha256]) => ({
        name,
        sha256,
      })),
    },
    quarantine: exactly("quarantine", 2).map(([path, value]) => ({
      path,
      value,
    })),
    virtiofs_mounts: exactly("virtiofs", 1).map(([mount]) => mount),
  };
};

export const comparableManifest = ({ collected_at: _collectedAt, ...rest }) =>
  rest;

export const manifestDifferences = (left, right) => {
  const differences = [];
  const walk = (a, b, path) => {
    const isObject = (value) => typeof value === "object" && value !== null;
    if (!isObject(a) || !isObject(b) || Array.isArray(a) !== Array.isArray(b)) {
      if (!Object.is(a, b)) differences.push(path);
      return;
    }
    if (Array.isArray(a) && a.length !== b.length)
      differences.push(`${path}.length`);
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
      walk(a[key], b[key], path === "" ? key : `${path}.${key}`);
  };
  walk(left, right, "");
  return differences.sort();
};

export const assertIsolation = (manifest) => {
  const failures = [];
  if (manifest.user.admin !== false)
    failures.push("guest user is an administrator");
  if (manifest.apple_id_accounts !== 0)
    failures.push(`${manifest.apple_id_accounts} Apple ID account(s) present`);
  if (manifest.virtiofs_mounts.length !== 0)
    failures.push(
      `virtiofs mounts present: ${manifest.virtiofs_mounts.join("; ")}`,
    );
  if (failures.length > 0)
    throw new Error(`Guest isolation violated: ${failures.join(", ")}`);
};
