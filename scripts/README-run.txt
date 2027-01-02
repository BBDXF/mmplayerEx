mmplayer (Linux x86_64)

Run:      ./run.sh ~/Music        (folder optional; otherwise click "Open folder")
Missing libs? On Arch:  sudo pacman -S --needed sdl3 libdecor libpulse pipewire alsa-lib curl
On Debian/Ubuntu (names vary):  sudo apt install libdecor-0-0 libpulse0 libpipewire-0.3-0 libasound2 curl
WSL: also  sudo apt install zenity  (native folder dialog for "Add folder").
(libSDL3 and libdisplay-info are bundled in lib/; libGL / libva / libpulse / libpipewire / libasound / libcurl / libdecor come from the system.)
Needs also: alsa-lib, curl (system).
Licenses: LICENSES/ (mmplayer MIT; libmpv/FFmpeg LGPL - dynamically loaded; drawgui MIT; SDL3 zlib).

Launcher entry (optional): edit Exec= in mmplayer.desktop to the absolute path of run.sh, then
  cp mmplayer.desktop ~/.local/share/applications/
  cp mmplayer.png ~/.local/share/icons/hicolor/256x256/apps/   (mkdir -p first)
