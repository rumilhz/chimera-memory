#!/usr/bin/env bash
# Install chimera-memory (cloud edition) into a DSH home directory.
# Idempotent: safe to run twice. Never deletes memory data.
#   ./scripts/install.sh [--profile <name>] [--memory-dir <dir>] [--dsh-home <dir>] [--no-extract] [--source-dir <dir>]
set -euo pipefail

PROFILE="desktop"
MEMORY_DIR=""
DSH_HOME_PARAM=""
NO_EXTRACT=0
SOURCE_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --profile=*) PROFILE="${1#--profile=}"; shift ;;
    --memory-dir) MEMORY_DIR="$2"; shift 2 ;;
    --memory-dir=*) MEMORY_DIR="${1#--memory-dir=}"; shift ;;
    --dsh-home) DSH_HOME_PARAM="$2"; shift 2 ;;
    --dsh-home=*) DSH_HOME_PARAM="${1#--dsh-home=}"; shift ;;
    --source-dir) SOURCE_DIR="$2"; shift 2 ;;
    --source-dir=*) SOURCE_DIR="${1#--source-dir=}"; shift ;;
    --no-extract) NO_EXTRACT=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

DSH_HOME_RESOLVED="${DSH_HOME_PARAM:-${DSH_HOME:-$HOME/.dsh}}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -z "$SOURCE_DIR" ]; then SOURCE_DIR="$(dirname "$SCRIPT_DIR")"; fi
INSTALL_ROOT="$DSH_HOME_RESOLVED/plugins/chimera-memory"
PROFILE_DIR="$DSH_HOME_RESOLVED/profiles/$PROFILE"
if [ -z "$MEMORY_DIR" ]; then MEMORY_DIR="$DSH_HOME_RESOLVED/memory"; fi
DB_PATH="$MEMORY_DIR/index.sqlite"
HOST_ID="$(hostname)"
PANEL_DIR="$INSTALL_ROOT/panel"
ENTRY_PATH="$INSTALL_ROOT/src/hook/plugin-entry.js"

echo "DSH home   : $DSH_HOME_RESOLVED"
echo "Profile    : $PROFILE ($PROFILE_DIR)"
echo "Install to : $INSTALL_ROOT"
echo "Memory dir : $MEMORY_DIR"

if [ ! -f "$SOURCE_DIR/src/hook/plugin-entry.js" ]; then
  echo "error: source dir does not look like a chimera-memory package root: $SOURCE_DIR" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "error: node (>=24) is required on PATH to edit the profile files" >&2
  exit 1
fi

mkdir -p "$INSTALL_ROOT" "$PROFILE_DIR" "$MEMORY_DIR"
if [ "$SOURCE_DIR" != "$INSTALL_ROOT" ]; then
  cp -R "$SOURCE_DIR"/. "$INSTALL_ROOT"/
fi

sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }
ENTRY_URL="$(node -e "console.log(require('url').pathToFileURL(process.argv[1]).href)" "$ENTRY_PATH")"
EXTRACT_ENABLED="true"
if [ "$NO_EXTRACT" = "1" ]; then EXTRACT_ENABLED="false"; fi

BLOCK_FILE="$(mktemp)"
trap 'rm -f "$BLOCK_FILE"' EXIT
{
  echo "- insert:"
  echo "    - id: chimera-memory"
  echo "      name: $(sq "$ENTRY_URL")"
  echo "      config:"
  echo "        dbPath: $(sq "$DB_PATH")"
  echo "        memoryRoot: $(sq "$MEMORY_DIR")"
  echo "        judgeProvider: cloud"
  echo "        judgeApiKeyEnv: DEEPSEEK_API_KEY"
  echo "        judgeApiModel: deepseek-chat"
  echo "        embedProvider: glm"
  echo "        embedApiBase: 'https://open.bigmodel.cn/api/paas/v4'"
  echo "        embedApiModel: embedding-2"
  echo "        embedApiKeyEnv: GLM_API_KEY"
  echo "        embedTimeoutMs: 2500"
  echo "        extract:"
  echo "          enabled: $EXTRACT_ENABLED"
  echo "          reconcileMode: v2"
  echo "          maxTokens: 16384"
  echo "          timeoutMs: 90000"
  echo "          maxInputChars: 12000"
  echo "          maxOpsPerJob: 6"
  echo "        localServers: true"
  echo "        prewarm: true"
  echo "        hostId: $(sq "$HOST_ID")"
} > "$BLOCK_FILE"

CORDIS_PATH="$PROFILE_DIR/cordis.patch.yml"
touch "$CORDIS_PATH"
cp "$CORDIS_PATH" "$CORDIS_PATH.bak-$(date +%Y%m%d-%H%M%S)"
CORDIS_PATH="$CORDIS_PATH" BLOCK_FILE="$BLOCK_FILE" node <<'NODE'
const fs = require('fs');
const cordisPath = process.env.CORDIS_PATH;
const block = fs.readFileSync(process.env.BLOCK_FILE, 'utf8').replace(/\s+$/, '').split(/\r?\n/);
const existing = fs.existsSync(cordisPath) ? fs.readFileSync(cordisPath, 'utf8') : '';
const lines = existing === '' ? [] : existing.replace(/\s+$/, '').split(/\r?\n/);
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
let out;
if (start >= 0) out = [...lines.slice(0, start), ...block, ...lines.slice(end)];
else out = [...lines, ...block];
fs.writeFileSync(cordisPath, out.join('\n') + '\n');
NODE
echo "Updated    : $CORDIS_PATH (chimera-memory block)"

PKG_PATH="$PROFILE_DIR/package.json"
if [ ! -f "$PKG_PATH" ] || [ ! -s "$PKG_PATH" ]; then
  printf '%s\n' '{"name":"profile","private":true,"dependencies":{},"dsh":{"profile":{"bundles":[]}}}' > "$PKG_PATH"
fi
cp "$PKG_PATH" "$PKG_PATH.bak-$(date +%Y%m%d-%H%M%S)"
PKG_PATH="$PKG_PATH" LINK_SPEC="link:$PANEL_DIR" node <<'NODE'
const fs = require('fs');
const p = process.env.PKG_PATH;
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
if (!j.dependencies || typeof j.dependencies !== 'object') j.dependencies = {};
j.dependencies['@local/chimera-memory-panel'] = process.env.LINK_SPEC;
if (!j.dsh || typeof j.dsh !== 'object') j.dsh = {};
if (!j.dsh.profile || typeof j.dsh.profile !== 'object') j.dsh.profile = {};
if (!Array.isArray(j.dsh.profile.bundles)) j.dsh.profile.bundles = [];
if (!j.dsh.profile.bundles.includes('@local/chimera-memory-panel')) {
  j.dsh.profile.bundles.push('@local/chimera-memory-panel');
}
fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
NODE
echo "Updated    : $PKG_PATH (panel dependency + bundle)"

LOCAL_DIR="$PROFILE_DIR/node_modules/@local"
mkdir -p "$LOCAL_DIR"
LINK_PATH="$LOCAL_DIR/chimera-memory-panel"
if [ -L "$LINK_PATH" ] || [ ! -e "$LINK_PATH" ]; then
  ln -sfn "$PANEL_DIR" "$LINK_PATH"
  echo "Link       : panel symlink ready"
elif [ -e "$LINK_PATH" ]; then
  echo "error: panel link path exists and is not a symlink (remove it manually first): $LINK_PATH" >&2
  exit 1
fi

missing=""
check_key() {
  local name="$1"
  if [ -n "${!name:-}" ]; then return 0; fi
  local cred="$DSH_HOME_RESOLVED/.credentials.yaml"
  if [ -f "$cred" ] && grep -Eq "^[[:space:]]*${name}[[:space:]]*:[[:space:]]*[^[:space:]]+" "$cred"; then return 0; fi
  return 1
}
if ! check_key DEEPSEEK_API_KEY; then missing="$missing DEEPSEEK_API_KEY"; fi
if ! check_key GLM_API_KEY; then missing="$missing GLM_API_KEY"; fi
if [ -n "$missing" ]; then
  echo ""
  echo "NOTE: default preset keys not found yet:$missing (no values were read or printed)."
  echo "If using the default preset, set environment variables or add them to $DSH_HOME_RESOLVED/.credentials.yaml:"
  echo "  DEEPSEEK_API_KEY: <your-key>"
  echo "  GLM_API_KEY: <your-key>"
  echo "To use any other OpenAI-compatible LLM, HTTP Reranker, embedding API, or keyless local server (Ollama/vLLM),"
  echo "edit judgeProvider / embedProvider / *ApiBase / *ApiModel / *ApiKeyEnv in $CORDIS_PATH."
else
  echo "API keys   : default preset keys present (values not shown)"
fi

echo ""
echo "Install complete. Restart DSH to load the plugin, then optionally run:"
echo "  node $INSTALL_ROOT/scripts/verify.mjs --offline --dsh-home $DSH_HOME_RESOLVED"
