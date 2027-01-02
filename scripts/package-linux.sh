#!/usr/bin/env bash
# Build a relocatable Linux package: dist/mmplayer-linux-x64{,.tar.gz}
# Env: BUILD_DIR (default build), SDL3_LIB_DIR (dir holding libSDL3.so.0 to bundle;
#      default: first of $SDL3_PREFIX/lib, ~/.local/opt/sdl3-*/lib, system).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
B="${BUILD_DIR:-$ROOT/build}"
OUT="$ROOT/dist/mmplayer-linux-x64"
[ -x "$B/bin/mmplayer" ] || { echo "build first: cmake --build $B" >&2; exit 1; }

DG="${DRAWGUI_PREFIX:-$(echo "$B"/deps/drawgui-pkg/*)}"  # DRAWGUI_PREFIX: package against a local drawgui install (MMPLAYER_DRAWGUI_LOCAL builds)
MP="$(echo "$B"/deps/libmmpv/*)"                         # pinned libmmpv package (video-<target>); glob so the profile/target never goes stale

find_sdl() {
  local d
  for d in "${SDL3_LIB_DIR:-}" ${SDL3_PREFIX:+"$SDL3_PREFIX/lib"} "$HOME"/.local/opt/sdl3-*/lib /usr/local/lib /usr/local/lib64 /usr/lib /usr/lib64 /usr/lib/x86_64-linux-gnu; do
    [ -n "$d" ] && [ -e "$d/libSDL3.so.0" ] && { echo "$d"; return; }
  done
  return 1
}
SDL="$(find_sdl)" || { echo "libSDL3.so.0 not found; set SDL3_LIB_DIR" >&2; exit 1; }

rm -rf "$OUT" "$OUT.tar.gz"
mkdir -p "$OUT"/{bin,lib,LICENSES}
cp "$B/bin/mmplayer" "$OUT/bin/"
if command -v patchelf >/dev/null; then
  patchelf --set-rpath '$ORIGIN/../lib' "$OUT/bin/mmplayer"
else
  # no patchelf: chrpath-free fallback via python (rewrites DT_RUNPATH in place when it fits)
  python3 "$ROOT/scripts/set_runpath.py" "$OUT/bin/mmplayer" '$ORIGIN/../lib'
fi
cp -a "$DG"/lib/libdrawgui.so* "$DG"/lib/libdrawgui_js.so* "$OUT/lib/"
cp -a "$MP"/lib/libmpv.so* "$OUT/lib/"
# libmmpv's Linux video package bundles libdisplay-info (sonames differ across distros)
for f in "$MP"/lib/libdisplay-info.so*; do [ -e "$f" ] && cp -a "$f" "$OUT/lib/"; done
cp -aL "$SDL/libSDL3.so.0" "$OUT/lib/libSDL3.so.0"
chmod 755 "$OUT"/lib/*.so.*
cp -a "$MP"/LICENSES/. "$OUT/LICENSES/"
cp "$ROOT/LICENSE" "$OUT/LICENSES/mmplayer_LICENSE"
if [ -f "$DG/LICENSE" ]; then cp "$DG/LICENSE" "$OUT/LICENSES/drawgui_LICENSE"; fi
[ -f "$DG/share/drawgui/licenses/quickjs-ng_LICENSE" ] && cp "$DG/share/drawgui/licenses/quickjs-ng_LICENSE" "$OUT/LICENSES/quickjs-ng_LICENSE"
[ -f "$DG/LICENSE_SKIA" ] && cp "$DG/LICENSE_SKIA" "$OUT/LICENSES/skia_LICENSE"
for f in "$SDL"/../share/licenses/*/LICENSE.txt "$SDL"/../LICENSE.txt \
         "$SDL"/../../share/licenses/*/LICENSE.txt "$SDL"/../../share/doc/*/copyright; do
  [ -f "$f" ] && { cp "$f" "$OUT/LICENSES/SDL3_LICENSE.txt"; break; }
done
mkdir -p "$OUT/bin/themes"
cp -r "$ROOT"/themes/. "$OUT/bin/themes/"   # bundled themes (theme.json + user.css), listed on the settings page
cp "$ROOT/scripts/run.sh" "$OUT/run.sh"; chmod +x "$OUT/run.sh"
cp "$ROOT/scripts/README-run.txt" "$OUT/README-run.txt"
cp "$ROOT/assets/icon-256.png" "$OUT/mmplayer.png"
cat > "$OUT/mmplayer.desktop" <<'D'
[Desktop Entry]
Type=Application
Name=mmplayer
Comment=Portable music player
Exec=/path/to/mmplayer-linux-x64/run.sh %U
Icon=mmplayer
Terminal=false
Categories=AudioVideo;Audio;Player;
D
tar -C "$ROOT/dist" -czf "$OUT.tar.gz" mmplayer-linux-x64
echo "packaged: $OUT  ($OUT.tar.gz)"
