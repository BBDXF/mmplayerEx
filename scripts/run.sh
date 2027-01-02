#!/usr/bin/env bash
# mmplayer launcher: checks shared libs, sets defaults, runs the player.
# usage: ./run.sh [music-folder]
HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
export LD_LIBRARY_PATH="$HERE/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
miss="$({ ldd "$HERE/bin/mmplayer"; for f in "$HERE"/lib/lib*.so*; do [ -e "$f" ] && ldd "$f"; done; } 2>/dev/null | awk '/not found/{print $1}' | sort -u)"
if [ -n "$miss" ]; then
  echo "mmplayer: missing shared libraries:" >&2
  echo "$miss" | sed 's/^/  /' >&2
  if echo "$miss" | grep -qE 'libpulse|libpipewire|libGL|libdecor|libva'; then
    echo >&2
    echo "Arch Linux fix (run yourself):  sudo pacman -S --needed libgl libdecor libpulse pipewire alsa-lib libva libva-mesa-driver curl" >&2
    echo "Debian/Ubuntu (names vary):    sudo apt install libgl1 libdecor-0-0 libpulse0 libpipewire-0.3-0 libasound2 libva2 libva-drm2 curl" >&2
  else
    echo "Install the packages providing the libraries above, then retry." >&2
  fi
  exit 1
fi
export MMPLAYER_LIBMPV="${MMPLAYER_LIBMPV:-$HERE/lib/libmpv.so.2}"
# WSLg: PulseAudio lives on a unix socket that is not always exported to the shell
if [ -z "${PULSE_SERVER:-}" ] && [ -S /mnt/wslg/PulseServer ]; then
  export PULSE_SERVER=unix:/mnt/wslg/PulseServer
fi
# debugging: MMPLAYER_DEBUG=1 ./run.sh ... logs UI events, mpv commands and mpv log to stderr/stdout
# mpv audio output: unset = auto (pipewire/pulse/alsa); override with MMPLAYER_AO=alsa
exec "$HERE/bin/mmplayer" "$@"
