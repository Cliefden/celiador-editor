#!/usr/bin/env bash
# Celiador: turn the CI's Windows packages into a published release — manifest entry
# [+ publish]. The Windows counterpart of release-linux.sh, with the channel
# handling of release-macos.sh. Authenticode signing happens earlier, in the
# Release (Windows) workflow's build job (on the Windows runner, where signtool
# lives); this script only checks and publishes what that job produced.
#
# Input is the "Collect packages" output of the Release (Windows) workflow for one
# architecture:
#   Celiador-win32-<arch>-<version>.zip              the app folder's contents (VSCode-win32-<arch>/*)
#   Celiador-win32-<arch>-user-setup-<version>.exe   the per-user Inno Setup installer
#
# Produces, in --out (default .build/celiador-release-windows):
#   Celiador-win32-<arch>-<version>-<commit7>.zip              renamed to carry the commit
#   Celiador-win32-<arch>-user-setup-<version>-<commit7>.exe
#   release-<arch>-<commit7>.json                              this build's manifest entry
#   manifest.json                                              the daemon's manifest with this build merged in
#
# The manifest entry's platform is `win32-<arch>-user`, the id an installed
# user-setup Celiador polls (updateService.win32: `win32-${arch}-user`), and its
# `archive` is the user setup .exe: the daemon's update feed hands `archive` to
# the updater as `url`, and the Windows updater downloads that file and runs it
# as an installer (silent /update). The .zip rides `assets.zip` for people who
# want a portable copy. (No system-setup or `-archive` entries yet: those
# installs would poll `win32-<arch>` / `win32-<arch>-archive` and see nothing.)
#
# The app's product.json (read out of the zip) names the channel, which picks the
# environment it is published to, exactly as release-macos.sh does (CHANNELS.md).
#
# --publish rsyncs the files FIRST and manifest.json LAST into the daemon's
# releases dir on the box. Run from a machine with ssh to the box (the
# self-hosted Mac runner does, in the Release (Windows) workflow).
#
# Usage: build/celiador/release-windows.sh --packages <dir> [options]
#   --packages <dir>        where the two packages are (required)
#   --arch <arch>           x64 (default) or arm64
#   --out <dir>             default .build/celiador-release-windows
#   --notes <markdown>      release notes for the manifest entry (or --notes-file <path>)
#   --require-signed        fail unless the workflow recorded the packages as signed
#                           (a `SIGNED` marker file next to them)
#   --publish               rsync to $CELIADOR_RELEASE_HOST:$CELIADOR_RELEASE_DIR
#                           (default cliefden.com, dir per channel: daemon/releases for prod,
#                           envs/<test|dev>/daemon/releases otherwise)
#   --manifest-url <url>    current manifest, merged before writing
#                           (default https://<channel host>/api/releases)
#
# Needs: bash, unzip, node, curl, rsync, and shasum or sha256sum.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PACKAGES=""
ARCH="x64"
OUT="$ROOT/.build/celiador-release-windows"
NOTES=""
PUBLISH=0
REQUIRE_SIGNED=0
MANIFEST_URL="${CELIADOR_MANIFEST_URL:-}"
RELEASE_HOST="${CELIADOR_RELEASE_HOST:-cliefden.com}"
RELEASE_DIR="${CELIADOR_RELEASE_DIR:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --packages) PACKAGES="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --notes) NOTES="$2"; shift 2 ;;
    --notes-file) NOTES="$(cat "$2")"; shift 2 ;;
    --require-signed) REQUIRE_SIGNED=1; shift ;;
    --publish) PUBLISH=1; shift ;;
    --manifest-url) MANIFEST_URL="$2"; shift 2 ;;
    -h|--help) sed -n '/^set -e/q;2,$p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "error: unknown option $1" >&2; exit 2 ;;
  esac
done

log() { printf '\n==> %s\n' "$*"; }
die() { echo "error: $*" >&2; exit 1; }
sha256() {
  if command -v shasum >/dev/null; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi
}

[[ -n "$PACKAGES" && -d "$PACKAGES" ]] || die "--packages <dir> is required (the workflow's Collect packages output)"
[[ "$ARCH" == x64 || "$ARCH" == arm64 ]] || die "--arch must be x64 or arm64"
for tool in unzip node curl rsync; do
  command -v "$tool" >/dev/null || die "$tool not found"
done
command -v shasum >/dev/null || command -v sha256sum >/dev/null || die "shasum or sha256sum not found"

ZIP="$(ls "$PACKAGES"/Celiador-win32-"$ARCH"-[0-9]*.zip 2>/dev/null | head -1 || true)"
SETUP="$(ls "$PACKAGES"/Celiador-win32-"$ARCH"-user-setup-*.exe 2>/dev/null | head -1 || true)"
[[ -f "$ZIP" ]] || die "no Celiador-win32-$ARCH-<version>.zip in $PACKAGES"
[[ -f "$SETUP" ]] || die "no Celiador-win32-$ARCH-user-setup-*.exe in $PACKAGES"
if [[ $REQUIRE_SIGNED -eq 1 && ! -f "$PACKAGES/SIGNED" ]]; then
  die "the packages were built unsigned (no SIGNED marker in $PACKAGES); refusing (drop --require-signed to publish anyway)"
fi

# ── What we're releasing: the app's own product.json is the source of truth ────
PRODUCT_JSON="$(unzip -p "$ZIP" resources/app/product.json 2>/dev/null || true)"
[[ -n "$PRODUCT_JSON" ]] || die "$ZIP has no resources/app/product.json (not a gulp -min build?)"
read -r COMMIT VERSION QUALITY BUILD_TS BUILD_NO CHANNEL < <(PRODUCT_JSON="$PRODUCT_JSON" node -e '
  const p = JSON.parse(process.env.PRODUCT_JSON);
  const ts = Date.parse(p.date || "") || Date.now();
  console.log(p.commit, p.version, p.quality || "stable", ts, p.celiadorBuild || "-", p.celiadorChannel || "prod");
')
case "$CHANNEL" in
  prod) CHANNEL_HOST=celiador.ai;      CHANNEL_DIR=daemon/releases ;;
  test) CHANNEL_HOST=test.celiador.ai; CHANNEL_DIR=envs/test/daemon/releases ;;
  dev)  CHANNEL_HOST=dev.celiador.ai;  CHANNEL_DIR=envs/dev/daemon/releases ;;
  *) die "product.json names an unknown celiadorChannel \"$CHANNEL\"" ;;
esac
MANIFEST_URL="${MANIFEST_URL:-https://$CHANNEL_HOST/api/releases}"
RELEASE_DIR="${RELEASE_DIR:-$CHANNEL_DIR}"
PRODUCT_VERSION="$VERSION"
[[ "$BUILD_NO" != "-" ]] && PRODUCT_VERSION="$VERSION (build $BUILD_NO)"
if [[ "$BUILD_NO" != "-" && "$BUILD_NO" -lt 1000 ]]; then
  die "build number $BUILD_NO is implausibly small — the app was built from a shallow checkout (fetch-depth: 0, then rebuild)"
fi
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "product.json has no commit (is this a gulp -min build?)"
# Same guard as macOS and Linux: never ship an editor with no AI layer.
unzip -l "$ZIP" resources/app/extensions/celiador-ai/out/extension.js >/dev/null 2>&1 \
  || die "the package has no compiled celiador-ai extension — the build must compile it first"
SHORT="${COMMIT:0:7}"
PLATFORM="win32-$ARCH-user"
ZIP_NAME="Celiador-win32-$ARCH-$VERSION-$SHORT.zip"
SETUP_NAME="Celiador-win32-$ARCH-user-setup-$VERSION-$SHORT.exe"
log "Releasing Celiador $PRODUCT_VERSION ($SHORT, $QUALITY) for $PLATFORM"
echo "    channel:  $CHANNEL → $MANIFEST_URL"
echo "    packages: $PACKAGES"
echo "    out:      $OUT"

# ── Stage: rename the packages to carry the commit, hash them ────────────────
mkdir -p "$OUT"
rm -f "$OUT/$ZIP_NAME" "$OUT/$SETUP_NAME"
cp "$ZIP" "$OUT/$ZIP_NAME"
cp "$SETUP" "$OUT/$SETUP_NAME"
ZIP_SHA="$(sha256 "$OUT/$ZIP_NAME")"
SETUP_SHA="$(sha256 "$OUT/$SETUP_NAME")"
echo "    $SETUP_NAME  $SETUP_SHA"
echo "    $ZIP_NAME  $ZIP_SHA"

# ── Manifest: this build's entry, merged into the current published manifest ─
log "Writing manifest"
# A failed fetch is an error, never "no releases yet" — publishing a manifest
# built from an empty list would drop every other release from the feed.
CURRENT="$(curl -fsS --max-time 20 --retry 3 --retry-all-errors "$MANIFEST_URL")" \
  || die "couldn't fetch the published manifest from $MANIFEST_URL; not writing one that would drop the other releases"
CURRENT="$CURRENT" NOTES="$NOTES" node - "$OUT" "$PLATFORM" "$QUALITY" "$COMMIT" "$PRODUCT_VERSION" "$BUILD_TS" "$SETUP_NAME" "$SETUP_SHA" "$ZIP_NAME" "$ZIP_SHA" "$ARCH-$SHORT" <<'JS'
const fs = require("fs");
const [out, platform, quality, version, productVersion, ts, setup, setupSha, zip, zipSha, tag] = process.argv.slice(2);
const entry = {
  platform, quality, version, productVersion, timestamp: Number(ts),
  // The updater downloads and runs `archive`, so for a user-setup install it is the installer.
  archive: setup, archiveSha256: setupSha,
  assets: { zip: { file: zip, sha256: zipSha } },
  ...(process.env.NOTES ? { notes: process.env.NOTES } : {}),
};
const current = JSON.parse(process.env.CURRENT).releases;
if (!Array.isArray(current)) {
  throw new Error("the published manifest has no releases list; not writing one that would drop the other releases");
}
// The site's listing adds absolute URLs; the manifest on disk stores names only.
const strip = ({ archiveUrl, dmgUrl, assetUrls, ...rest }) => rest;
const releases = [entry, ...current.map(strip).filter(e => !(e.platform === platform && e.quality === quality && e.version === version))]
  .sort((a, b) => b.timestamp - a.timestamp);
fs.writeFileSync(`${out}/release-${tag}.json`, JSON.stringify(entry, null, 2) + "\n");
fs.writeFileSync(`${out}/manifest.json`, JSON.stringify({ releases }, null, 2) + "\n");
const mine = releases.filter(e => e.platform === platform);
console.log(`    manifest.json: ${releases.length} release(s), ${mine.length} for ${platform}, newest ${mine[0].productVersion} (${mine[0].version.slice(0, 7)})`);
JS

# ── Publish ────────────────────────────────────────────────────────────────
if [[ $PUBLISH -eq 1 ]]; then
  log "Publishing to $RELEASE_HOST:$RELEASE_DIR"
  ssh "$RELEASE_HOST" "mkdir -p '$RELEASE_DIR'"
  rsync -a "$OUT/$SETUP_NAME" "$OUT/$ZIP_NAME" "$RELEASE_HOST:$RELEASE_DIR/"
  # Manifest last: until it lands, nobody is offered an artifact that isn't uploaded.
  rsync -a "$OUT/manifest.json" "$RELEASE_HOST:$RELEASE_DIR/manifest.json"
  echo "    live: $MANIFEST_URL/latest/$PLATFORM/$QUALITY"
fi

log "Done: $OUT"
ls -la "$OUT"
