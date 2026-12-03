#!/usr/bin/env bash
# Install axui from a GitHub release (or a local tarball) without sudo.
#
# Usage:
#   bash scripts/install.sh
#   curl -fsSL https://raw.githubusercontent.com/SklUpp/axui/main/scripts/install.sh | bash
#
# Environment:
#   AXUI_VERSION=v0.1.0    tag to install (default: latest GitHub release)
#   AXUI_TARBALL=/path     install this .tgz instead of downloading (offline)
#   AXUI_APK=/path         use this APK instead of downloading one
#   AXUI_SKIP_APK=1        do not download the APK
#   AXUI_REPO=owner/repo   repository override (default: SklUpp/axui)
#   AXUI_BASE_URL=url      release download base (mirror); default is the GitHub release URL
#   AXUI_SHA256=<hex>      expected SHA-256 of AXUI_TARBALL (local mode)
#   AXUI_OPEN_APK=1        on Termux, run termux-open on the APK after install
#
# Never writes the axui config or a token: an existing
# ~/.config/axui/config.json is left untouched.
set -euo pipefail

repo="${AXUI_REPO:-SklUpp/axui}"
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/axui"
bun_bin_dir="${BUN_INSTALL:-$HOME/.bun}/bin"

die() { printf 'axui install: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

# --- shell prerequisites -----------------------------------------------------

need() {
  command -v "$1" >/dev/null 2>&1 || die "missing '$1'; install it and retry"
}

command -v bun >/dev/null 2>&1 || die "bun is not installed; install Bun 1.2+ first:
  curl -fsSL https://bun.sh/install | bash     # Linux/macOS
  pkg install bun                             # Termux"

bun_version="$(bun --version 2>/dev/null || true)"
case "$bun_version" in
  '' | *[!0-9.]*) die "cannot read 'bun --version'; need Bun >= 1.2" ;;
esac
if ! awk -v v="$bun_version" 'BEGIN { split(v, p, "."); exit !(p[1] > 1 || (p[1] == 1 && p[2] + 0 >= 2)) }'; then
  die "bun $bun_version is too old; need Bun >= 1.2 (https://bun.sh/docs/installation)"
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    die "no sha256sum or shasum on PATH; cannot verify downloads"
  fi
}

# Atomic download: write to a temp file in the destination directory and rename
# only after curl succeeds, so a killed/failed transfer never leaves a partial
# file at the final path.
download() { # <url> <dest-file>
  local url="$1" dest="$2" tmp
  tmp="$(mktemp "${dest}.part.XXXXXX")" || die "cannot create a temp file next to $dest"
  if ! curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 300 -o "$tmp" "$url"; then
    rm -f "$tmp"
    die "download failed: $url"
  fi
  mv -f "$tmp" "$dest" || { rm -f "$tmp"; die "cannot move download into $dest"; }
}

# Checksum against a SHA256SUMS-style file. Removes the bad file before failing.
verify_asset() { # <file> <asset-name> <sums-file>
  local file="$1" name="$2" sums="$3" expected actual
  [ -f "$sums" ] || die "release has no SHA256SUMS; refusing to install an unverified download"
  expected="$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1; exit }' "$sums")"
  [ -n "$expected" ] || die "SHA256SUMS has no entry for $name"
  actual="$(sha256_of "$file")" || { rm -f "$file"; die "cannot hash $file"; }
  if [ "$actual" != "$expected" ]; then
    rm -f "$file"
    die "checksum mismatch for $name (expected $expected, got $actual); removed the download"
  fi
}

# --- resolve release ---------------------------------------------------------

tag=""
version=""
tarball=""
apk=""

if [ -n "${AXUI_TARBALL:-}" ]; then
  # Offline/local mode: trust the caller's file. No network at all.
  tarball="$AXUI_TARBALL"
  [ -f "$tarball" ] || die "AXUI_TARBALL does not exist: $tarball"
  [ -r "$tarball" ] || die "AXUI_TARBALL is not readable: $tarball"
  if [ -n "${AXUI_SHA256:-}" ]; then
    actual="$(sha256_of "$tarball")"
    [ "$actual" = "$AXUI_SHA256" ] || die "checksum mismatch for $tarball (expected $AXUI_SHA256, got $actual)"
  else
    say "note: local tarball, no checksum requested (set AXUI_SHA256 to verify)"
  fi
  apk="${AXUI_APK:-}"
  if [ -n "$apk" ] && [ ! -r "$apk" ]; then
    die "AXUI_APK is not readable: $apk"
  fi
  version="local"
else
  need curl
  mkdir -p "$cache_dir" || die "cannot create cache directory $cache_dir"
  if [ -n "${AXUI_VERSION:-}" ]; then
    tag="v${AXUI_VERSION#v}"
  else
    api="https://api.github.com/repos/$repo/releases/latest"
    release_json="$(curl -fsSL --connect-timeout 20 --max-time 60 \
      -H 'Accept: application/vnd.github+json' "$api" 2>/dev/null)" \
      || die "cannot reach the GitHub releases API for $repo (rate limit or no network).
Set AXUI_VERSION=vX.Y.Z to skip the lookup, or AXUI_TARBALL=/path/axui-X.Y.Z.tgz for offline installs."
    tag="$(printf '%s' "$release_json" \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
    [ -n "$tag" ] || die "GitHub returned no tag_name for the latest $repo release"
  fi
  version="${tag#v}"
  base="${AXUI_BASE_URL:-https://github.com/$repo/releases/download/$tag}"
  tarball_name="axui-$version.tgz"
  apk_name="axbridge-release.apk"

  say "fetching axui $tag"
  download "$base/SHA256SUMS" "$cache_dir/SHA256SUMS"
  download "$base/$tarball_name" "$cache_dir/$tarball_name"
  verify_asset "$cache_dir/$tarball_name" "$tarball_name" "$cache_dir/SHA256SUMS"
  tarball="$cache_dir/$tarball_name"

  if [ "${AXUI_SKIP_APK:-0}" = "1" ]; then
    say "note: AXUI_SKIP_APK=1, APK not downloaded"
  else
    download "$base/$apk_name" "$cache_dir/$apk_name"
    verify_asset "$cache_dir/$apk_name" "$apk_name" "$cache_dir/SHA256SUMS"
    apk="$cache_dir/$apk_name"
  fi
fi

# --- global install ----------------------------------------------------------

path_ok=0
case ":$PATH:" in
  *":$bun_bin_dir:"*) path_ok=1 ;;
esac
# Append: a stale bun binary in the global bin dir must not shadow a working system Bun.
export PATH="$PATH:$bun_bin_dir"
if [ -x "$bun_bin_dir/ax" ]; then
  say "replacing existing axui install in $bun_bin_dir"
fi

bun install -g "$tarball" \
  || die "bun install -g failed; see the error above"

if [ -x "$bun_bin_dir/ax" ]; then
  ax_cmd="$bun_bin_dir/ax"
  mcp_cmd="$bun_bin_dir/ax-mcp"
elif command -v ax >/dev/null 2>&1; then
  ax_cmd="$(command -v ax)"
  mcp_cmd="$(command -v ax-mcp)"
else
  die "bun install -g reported success but ax is not on PATH.
Add Bun's global bin directory for this shell:
  export PATH=\"$bun_bin_dir:\$PATH\"
To persist it, append that export to ~/.bashrc (Termux) or ~/.zshrc/~/.profile."
fi

"$ax_cmd" help >/dev/null || die "installed ax cannot run; try: bun install -g $tarball"

# --- report ------------------------------------------------------------------

say ""
if [ "$version" = "local" ]; then
  say "installed axui from $tarball"
else
  say "installed axui $version"
fi
say "  cli  $ax_cmd"
say "  mcp  $mcp_cmd"
if [ "$path_ok" = "0" ]; then
  say ""
  say "note: $bun_bin_dir is not on PATH for this shell. Add it now:"
  say "  export PATH=\"$bun_bin_dir:\$PATH\""
  say "Persist it in ~/.bashrc (Termux) or ~/.zshrc/~/.profile."
fi
if [ -n "$apk" ]; then
  say "  apk  $apk"
fi
say ""
is_termux=0
case "${TERMUX_VERSION:-}:${PREFIX:-}" in
  *termux*) is_termux=1 ;;
esac
if [ -n "$apk" ]; then
  if [ "$is_termux" = "1" ]; then
    say "Termux cannot adb-install. Install the APK by tapping it, or run:"
    say "  termux-open \"$apk\""
    say ""
    say "next: open axbridge, enable its accessibility service, then:"
    say "  ax pair <token>     # 16-hex token shown in axbridge"
    say "  ax connect"
    if [ "${AXUI_OPEN_APK:-0}" = "1" ] && command -v termux-open >/dev/null 2>&1; then
      termux-open "$apk"
    fi
  else
    if command -v adb >/dev/null 2>&1; then
      say "PC with adb detected. Install/update the APK with:"
      say "  adb install -r \"$apk\""
    else
      say "Install the APK from: $apk"
    fi
    say ""
    say "next: open axbridge, enable its accessibility service, then:"
    say "  ax connect"
  fi
  say ""
else
  say "next: install the APK, open axbridge, enable its accessibility service, then:"
  say "  ax connect"
  say ""
fi
say "existing config/token left untouched (~/.config/axui/config.json)"
