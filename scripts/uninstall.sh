#!/usr/bin/env bash
# Remove chimera-memory registration from a DSH profile and delete the install dir.
# Memory data (~/.dsh/memory) is kept unless --purge-data is given AND confirmed.
#   ./scripts/uninstall.sh [--profile <name>] [--memory-dir <dir>] [--dsh-home <dir>] [--purge-data]
set -euo pipefail

PROFILE="desktop"
MEMORY_DIR=""
DSH_HOME_PARAM=""
PURGE_DATA=0

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --profile=*) PROFILE="${1#--profile=}"; shift ;;
    --memory-dir) MEMORY_DIR="$2"; shift 2 ;;
    --memory-dir=*) MEMORY_DIR="${1#--memory-dir=}"; shift ;;
    --dsh-home) DSH_HOME_PARAM="$2"; shift 2 ;;
    --dsh-home=*) DSH_HOME_PARAM="${1#--dsh-home=}"; shift ;;
    --purge-data) PURGE_DATA=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

DSH_HOME_RESOLVED="${DSH_HOME_PARAM:-${DSH_HOME:-$HOME/.dsh}}"
PROFILE_DIR="$DSH_HOME_RESOLVED/profiles/$PROFILE"
INSTALL_ROOT="$DSH_HOME_RESOLVED/plugins/chimera-memory"
if [ -z "$MEMORY_DIR" ]; then MEMORY_DIR="$DSH_HOME_RESOLVED/memory"; fi

echo "DSH home   : $DSH_HOME_RESOLVED"
echo "Profile    : $PROFILE ($PROFILE_DIR)"

if ! command -v node >/dev/null 2>&1; then
  echo "error: node (>=24) is required on PATH to edit the profile files" >&2
  exit 1
fi

CORDIS_PATH="$PROFILE_DIR/cordis.patch.yml"
if [ -f "$CORDIS_PATH" ]; then
  cp "$CORDIS_PATH" "$CORDIS_PATH.bak-$(date +%Y%m%d-%H%M%S)"
  CORDIS_PATH="$CORDIS_PATH" node <<'NODE'
const fs = require('fs');
const p = process.env.CORDIS_PATH;
const text = fs.readFileSync(p, 'utf8');
const lines = text === '' ? [] : text.replace(/\s+$/, '').split(/\r?\n/);
let start = -1; let end = lines.length;
for (let i = 0; i < lines.length; i++) {
  if (/^\s*-\s*id:\s*chimera-memory\s*$/.test(lines[i])) {
    start = i > 0 && /^\s*-\s*insert:\s*$/.test(lines[i - 1]) ? i - 1 : i;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^- /.test(lines[j])) { end = j; break; }
    }
    break;
  }
}
if (start >= 0) {
  const out = [...lines.slice(0, start), ...lines.slice(end)];
  fs.writeFileSync(p, out.length ? out.join('\n') + '\n' : '');
  console.log('Removed    : chimera-memory block from cordis.patch.yml');
} else {
  console.log('Cordis     : no chimera-memory block found (skipped)');
}
NODE
else
  echo "Cordis     : file not found (skipped)"
fi

PKG_PATH="$PROFILE_DIR/package.json"
if [ -f "$PKG_PATH" ] && [ -s "$PKG_PATH" ]; then
  cp "$PKG_PATH" "$PKG_PATH.bak-$(date +%Y%m%d-%H%M%S)"
  PKG_PATH="$PKG_PATH" node <<'NODE'
const fs = require('fs');
const p = process.env.PKG_PATH;
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
let changed = false;
if (j.dependencies && '@local/chimera-memory-panel' in j.dependencies) {
  delete j.dependencies['@local/chimera-memory-panel'];
  changed = true;
}
const bundles = j.dsh && j.dsh.profile && j.dsh.profile.bundles;
if (Array.isArray(bundles)) {
  const after = bundles.filter((b) => b !== '@local/chimera-memory-panel');
  if (after.length !== bundles.length) {
    j.dsh.profile.bundles = after;
    changed = true;
  }
}
if (changed) {
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
  console.log('Removed    : panel dependency/bundle from package.json');
} else {
  console.log('Package    : no chimera panel entry found (skipped)');
}
NODE
else
  echo "Package    : file not found (skipped)"
fi

LINK_PATH="$PROFILE_DIR/node_modules/@local/chimera-memory-panel"
if [ -L "$LINK_PATH" ]; then
  rm "$LINK_PATH"
  echo "Removed    : panel symlink"
elif [ -e "$LINK_PATH" ]; then
  echo "WARNING: panel path exists but is not a symlink; left untouched: $LINK_PATH"
else
  echo "Link       : not present (skipped)"
fi

case "$INSTALL_ROOT" in
  "$DSH_HOME_RESOLVED"/plugins/chimera-memory)
    if [ -e "$INSTALL_ROOT" ]; then
      rm -rf "$INSTALL_ROOT"
      echo "Removed    : $INSTALL_ROOT"
    else
      echo "Install    : already absent (skipped)"
    fi
    ;;
  *)
    echo "error: refusing to delete unexpected path: $INSTALL_ROOT" >&2
    exit 1
    ;;
esac

if [ "$PURGE_DATA" = "1" ]; then
  echo ""
  echo "WARNING: --purge-data given. This will permanently delete the memory dir:"
  echo "  $MEMORY_DIR"
  printf 'Type PURGE to confirm deletion: '
  read -r answer
  if [ "$answer" = "PURGE" ]; then
    if [ -e "$MEMORY_DIR" ]; then
      rm -rf "$MEMORY_DIR"
      echo "Purged     : memory dir deleted"
    else
      echo "Purge      : memory dir already absent"
    fi
  else
    echo "Purge      : not confirmed, memory data kept"
  fi
else
  echo "Memory     : kept (use --purge-data to delete $MEMORY_DIR)"
fi

echo "Uninstall complete. Restart DSH to unload the plugin."
