# mmplayer

[English](README.md)

便携桌面音乐 + 视频播放器：[drawgui](https://github.com/BBDXF/drawgui) 界面 + QuickJS（JS 应用逻辑）+ libmpv（[libmmpv](https://github.com/BBDXF/libmmpv)）。
状态：**v1.6.1**，见 [docs/plan.md](docs/plan.md)。许可证：MIT。

## 功能
- 本地**音乐与视频**库：多文件夹、增量扫描、标签/封面/时长缓存；侧栏 全部 / 音乐 / 视频 筛选（音乐页另有歌手下拉）、文件夹分组、歌单；“类型”列标记音频 / 视频（封面位置在真实图片加载前显示默认的音乐 / 视频图标）；行上右键：播放 / 加入歌单 / 详细信息（标签、文件信息，已加载曲目还有编码 / 码率 / 分辨率）；播放队列与四种播放模式；搜索（支持拼音与首字母）。
- libmpv 播放音频与本地视频（视频帧按画面区域大小渲染，最高 1080p）；歌词（本地 LRC、内嵌、插件）；封面（内嵌 / 文件夹）。“正在播放”页：音频显示封面 + 歌词，视频显示画面，无播放时显示提示页。全屏（视频，以及音频的封面 + 歌词）会隐藏应用界面，Esc 退出。
- 亮 / 暗模式；主题：Fluent 2 内置，Material 3 / Ant Design / shadcn 放在 `themes/` 目录，也可以自己做（一个含 `theme.json` + `user.css` 的文件夹或 zip，见 [docs/theming.zh-CN.md](docs/theming.zh-CN.md)）。
- 队列弹窗：播放栏右侧的队列按钮弹出可滚动的播放队列（高亮当前曲目，点击即切换），任何页面都能用。
- 插件：支持**音乐、视频、歌词**插件（兼容 andyplayer 格式，id 带类型 `mm.music.* / mm.video.* / mm.lyrics.*`），带插件管理页（含官方插件仓库安装）和在线页（分类 音乐 / 视频 / 歌词 → 来源 → 推荐；搜索只查所选来源；歌词可搜索、预览并应用到正在播放的歌曲）。插件规范与 demo 见[插件仓库](https://github.com/BBDXF/mmplayer-plugins)。已支持在线视频播放；**hub** 插件（类型 `hub`）提供在线页首页与跨来源聚合搜索，桥接为单跳、函数白名单隔离。
- 数据目录由 `mmplayer.json` 决定（默认便携）；状态记忆、拖放、全局快捷键。
- 系统托盘（仅菜单：显示窗口 / 播放-暂停 / 上一首 / 下一首 / 退出，点击图标无动作）与设置页可选的“关闭窗口时最小化到托盘”开关（`config.json` 的 `closeToTray`，默认关闭；窗口隐藏后继续播放）。Linux 需要 GTK3 与桌面环境的 AppIndicator 支持（原版 GNOME 需 AppIndicator 扩展）；没有托盘时该功能不出现。需要 drawgui ≥ ABI 0.44。
- 设置页底部“关于”：版本、组件版本（drawgui、libmpv、FFmpeg）、许可、项目主页与插件规范 / 示例链接、打开数据/许可证文件夹、复制诊断信息（不含音乐路径与令牌）。

平台：Linux x64、Windows x64（Windows 基本功能已在真机验证）。“添加文件夹”用系统文件夹对话框；平台没有对话框后端时（如没有 portal / zenity 的 WSL）改为在文本框里输入路径，拖入文件夹始终可用。

## WSL（WSLg）
- **“添加文件夹”失败**（没有对话框）：WSL 通常既没有 xdg portal 也没有 `zenity`。安装后重启即可：`sudo apt install zenity`（Debian/Ubuntu）/ `sudo pacman -S zenity`（Arch）。不装时该按钮会退化为输入路径的文本框，把文件夹拖进窗口也始终可用。（[#1](https://github.com/BBDXF/mmplayerEx/issues/1)）
- **安装发布包后无法打开**：全新的 WSL 发行版常缺系统运行库。先用 `LD_LIBRARY_PATH=lib ldd bin/mmplayer lib/libmpv.so | grep "not found"` 看缺哪些，再安装：Arch `sudo pacman -S --needed sdl3 libdecor libpulse pipewire alsa-lib curl`；Debian/Ubuntu（包名因版本而异）`sudo apt install libdecor-0-0 libpulse0 libpipewire-0.3-0 libasound2 curl`。`run.sh` 会列出缺失的库，并在 WSLg 下自动设置 `PULSE_SERVER`。（[#2](https://github.com/BBDXF/mmplayerEx/issues/2)）

## 构建（Linux）
需要：cmake ≥ 3.20、ninja/make、g++（C++20）、libcurl 开发包（`libcurl4-openssl-dev`）、python3、SDL3 ≥ 3.2（`libsdl3-dev`，或用 `CMAKE_PREFIX_PATH` + `LD_LIBRARY_PATH` 指向自编译版本；发布包在 CI 中从源码编译 SDL3 并随包附带），以及 libmpv 需要的 libpulse/libpipewire 运行库。video profile 的 libmpv 运行时另需 libva/libva-drm（VA-API 硬件解码；主流桌面发行版均有）。libdisplay-info 随 libmpv 附带（各发行版 soname 不同），无需系统安装。
```
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build
build/bin/mmplayer ~/Music
```
依赖（drawgui、libmmpv、quickjs-ng）会下载到 `build/deps` 并校验 SHA256。

## Linux 打包
构建后运行 `scripts/package-linux.sh`，生成 `dist/mmplayer-linux-x64{,.tar.gz}`（RPATH `$ORIGIN/../lib`，包含 libdrawgui、libdrawgui_js、libmpv、libdisplay-info、libSDL3、许可证、`run.sh`）。若找不到 `libSDL3.so.0`，设置 `SDL3_LIB_DIR`。发布包在 Debian 12（glibc 2.36）上构建，SDL3 3.4.22 从源码编译，可运行于 Debian 12/13、Ubuntu 24.04+、Arch 等现代 glibc 发行版（Ubuntu 22.04 为 glibc 2.35，不支持）。包根目录另含 `mmplayer.desktop` 与 `mmplayer.png`（修改 `Exec=` 后复制到 `~/.local/share/applications` 与 `~/.local/share/icons/hicolor/256x256/apps`）。图标资源在 `assets/`，用 `tools/make_icons.py` 重新生成；Windows exe 为 GUI 子系统（无黑窗口）并内嵌图标（可用 `tools/check_pe.py` 检查）。

## 构建（Windows，MSVC + vcpkg）
```
vcpkg install curl:x64-windows-static-md
cmake -S . -B build -DCMAKE_TOOLCHAIN_FILE=%VCPKG_ROOT%/scripts/buildsystems/vcpkg.cmake -DVCPKG_TARGET_TRIPLET=x64-windows-static-md
cmake --build build --config Release
```
`libmpv-2.dll`（mingw）运行时通过 `LoadLibrary` 加载，无需导入库。

## 插件与数据目录
插件脚本（兼容 andyplayer）：[docs/plugins.zh-CN.md](docs/plugins.zh-CN.md) / [English](docs/plugins.md)。最小示例在 `examples/plugins/`（发布包不含插件，可复制到 `<数据目录>/plugins` 试用）。插件可能使用不稳定的第三方接口。
数据目录 / 便携模式（`mmplayer.json`）：[docs/config.zh-CN.md](docs/config.zh-CN.md) / [English](docs/config.md)。 主题与自定义：[docs/theming.zh-CN.md](docs/theming.zh-CN.md) / [English](docs/theming.md)。

## 使用本地 drawgui 开发
默认构建下载固定版本并校验的 drawgui（`cmake/Deps.cmake`）。要使用本地 drawgui 安装，设置 `MMPLAYER_DRAWGUI_LOCAL`（cmake 选项或环境变量）：
```sh
cmake -S . -B build -DMMPLAYER_DRAWGUI_LOCAL=$HOME/drawgui/build/install
```
应用为 TypeScript（`app/*.ts`，构建时由 esbuild 打包；设置 `DRAWGUI_ESBUILD` 或让 `esbuild` 在 PATH 中）。类型检查：`npx -y -p typescript tsc --noEmit -p app`。

## 许可证
mmplayer 自身代码为 MIT（见 `LICENSE`，© 2026 BBDXF）。第三方组件：libmpv / FFmpeg（LGPL，动态加载，随二进制附带其 `LICENSES`）、drawgui（MIT）、quickjs-ng（MIT）、SDL3（zlib）、libcurl（curl 许可证）、mozillazg/pinyin-data（MIT，拼音搜索数据）。
