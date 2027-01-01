# 数据目录

[English](config.md)

mmplayer 会读取**可执行文件同目录**下可选的引导文件 `mmplayer.json`（程序只读取，从不写入）：

```json
{ "dataDir": "." }
```

| `dataDir` | 含义 |
|---|---|
| `"."`（文件或键缺失时的默认值） | 可执行文件所在目录（便携模式） |
| 绝对路径、相对 exe 目录的路径、`~/...` | 该目录（自定义） |
| `"user"` | 操作系统用户目录：配置为 `$XDG_CONFIG_HOME` / `%APPDATA%` / `~/.config` 加 `/mmplayer`，缓存为 `$XDG_CACHE_HOME` / `%LOCALAPPDATA%` / `~/.cache` 加 `/mmplayer` |

## 目录布局（目录 `D`，非 `"user"`）

```
D/config.json queue.json playlists.json plugins.json   设置与状态
D/plugins/*.js                                          通过界面导入的插件
D/cache/                                                标签缓存、歌词、封面、插件存储
```
`"user"` 模式下路径与以往完全一致。
插件还会扫描 `<exe 目录>/plugins/`；两处存在同 id 插件时 exe 目录的优先，另一个显示“duplicate id”错误。

## 回退与旧版规则

- 若 `D` 无法创建或写入（通过临时文件探测），改用用户目录并记录原因（设置页“数据目录”一行显示）。
- 旧用户保护：**没有** `mmplayer.json`、`<exe 目录>/config.json` 不存在、且用户目录已有 `config.json` 时，继续使用用户目录，避免丢失数据。写入 `{"dataDir": "."}` 的 `mmplayer.json` 即可切换（数据不会自动迁移，需要可自行复制）。

## 制作便携版

在可执行文件旁放置内容为 `{"dataDir": "."}` 的 `mmplayer.json`（或者直接放一个空的 `config.json`），并确保该目录可写。

## `mmplayer.json` 里的主题字段与命令行

除 `dataDir` 外，`mmplayer.json` 还接受（都可选；相对路径相对于 exe，支持 `~`）：

| 字段 | 含义 |
|---|---|
| `"themes": ["<目录或zip>", "<含多个主题的文件夹>"]` | 额外的主题位置，会出现在设置页的主题列表里 |
| `"theme": "<路径>"` 或 `[...]` | 额外的主题目录 / zip / `.json` / `.css` 文件，在个人文件之后应用（不进列表） |
| `"css": "<文件>"` 或 `[...]` | 额外的样式表，在个人 `user.css` 之后应用 |

环境变量：`MMPLAYER_THEME`、`MMPLAYER_CSS`（效果同上面的字段）、`MMPLAYER_THEMES`（加入列表）。多个条目用 `:` 分隔（Windows 用 `;`）。命令行（可重复，最后应用）：`--theme <路径>`、`--css <文件>`。顺序与细节见 [theming.zh-CN.md](theming.zh-CN.md)。

## 托盘与 `closeToTray`

`config.json` 选项 `closeToTray`（布尔，默认 `false`，设置页也有开关）。开启且系统托盘创建成功时，点关闭按钮会把窗口隐藏到托盘而不是退出；播放继续，托盘菜单“显示窗口”找回窗口，“退出”则退出（并保存配置）。没有托盘时（无头驱动、缺少 GTK3 + AppIndicator 支持的 Linux 桌面）该选项无效且设置页不显示此行。点击托盘图标无动作（SDL 限制），请用菜单。

设置页“关于”显示版本（CMake `VERSION`，配置时可用 `-DMMPLAYER_VERSION_SUFFIX=-rcN` 或同名环境变量追加后缀）和数据目录；“复制诊断信息”复制简短报告（版本、字体、代理 host:port、主题、视频渲染路径、数据目录模式、托盘、插件数量）。设置 `MMPLAYER_DEBUG=1` 时启动会以 `[dbg]` 前缀打印同一报告。

## 视频渲染路径（`config.json`）

`config.json` 选项 `videoRenderer`（字符串，默认 `"auto"`；设置页“播放与窗口”卡片也有 自动 / GPU / CPU 选项）决定 mpv 的视频帧如何上屏；环境变量 `MMPLAYER_VIDEO_RENDERER`（`auto` / `gpu` / `cpu`）优先于配置。

| 值 | 含义 |
|---|---|
| `auto`（默认） | 有 GL 时用 GL 路径，任一环节失败则本会话永久回退 SW 帧 |
| `gpu` | 显式请求 GL 路径（回退行为与 `auto` 相同） |
| `cpu` | 仅软件帧（`dg_node_set_image_rgba`） |

GL 路径：mpv 渲染 API（`MPV_RENDER_API_TYPE_OPENGL`）把帧画进 `mod_mpv` 持有的 GL 纹理；`video.ts` 用 `DG_GL_ORIGIN_BOTTOM_LEFT` 把纹理名交给 `dg_node_set_image_gl_texture()`（drawgui ABI 0.47），由 drawgui 在 GPU 上采样——每帧不再有 CPU 拷贝。切换在帧循环里懒触发：窗口报告 GL 渲染器（`dg_window_gl_info()`）且 UI 线程有当前 GL 上下文后才尝试；`auto`/`gpu` 在 `mpv.create` 时请求 `hwdec=auto-safe`（GL 渲染 VO 可直接消费硬解帧，互操作失败时 mpv 自行回退 copy）；`cpu` 保持平台 `*-copy` 硬解默认。

回退：任一 GL 失败——CPU 呈现器、渲染上下文创建/渲染错误、纹理推送错误、`renderer_changed`（GL→CPU）降级——打印一行 `[video]` 日志（“SW fallback - <原因>”）并把渲染上下文切回 SW；mpv 重新选回视频轨道（异步 `set vid auto`，排在上下文切换的异步 VO kill 之后），播放位置保留、音频不中断，本会话保持 SW 直到设置变更。改设置（选项 chip）即清除回退闩，下一帧生效；`cpu` 会立即把活动 GL 路径降为 SW。设置行与“复制诊断信息”报告都显示当前路径与回退原因。

构建：GL 路径需要 drawgui ABI ≥ 0.47（`dg_node_set_image_gl_texture()` / `dg_window_gl_info()` / `dg_gl_get_proc_address()`）；所链 drawgui 更旧时 CMake 直接报错并提示。`-DMMPLAYER_DRAWGUI_LOCAL=<安装前缀>`（cmake 选项或环境变量）让构建使用本地 drawgui 安装而非固定包。

## 在线页选项（`config.json`）

| 键 | 含义 |
|---|---|
| `onlineCategory` | `"music"`（默认）\| `"video"` \| `"lyrics"`：在线页的分类下拉 |
| `onlineHub` | 在线页当前选中的 `hub` 插件 id（`""` 为普通分类模式）；hub 显示其 `getHome()` 首页和聚合搜索 |
| `onlineSource` | 所选插件的 id（跨分类保留；不在当前分类时回退到该分类第一个已启用的插件） |
| `onlineQuality` | `{pluginId: qualityId}`：行内“更多”菜单选的音质，播放时作为 `getMediaSource` 第 2 参数 |

## 网络代理(在线插件 / 串流)

插件的 HTTP 由主程序用 libcurl 发起,在线歌曲由 libmpv 播放。代理按以下顺序选择,先命中者生效:

1. `config.json` 的 `"proxy"`(如 `"http://host:port"`;`"none"` 强制直连)或环境变量 `MMPLAYER_PROXY`(优先于配置)。
2. 标准环境变量 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`(由 curl 处理)。
3. 仅 Windows:当前用户的系统代理(Internet 选项):自动检测(WPAD)、PAC 脚本、或手动代理及其例外列表(`*.corp.com;<local>`)。结果按主机缓存 60 秒。串流(mpv)按每个播放地址解析并使用同样的代理(含 PAC 结果)。

Windows 下 TLS 使用系统证书库(吊销检查为尽力而为),因此已装入系统的企业 TLS 检查根证书(如 Zscaler)可用。不提供关闭证书校验的选项。

插件报错现在会写明主机、curl 阶段/错误码与所用代理,例如 `http: api.bilibili.com: network timeout [curl 28, os 0, no proxy]`。`plugin call timed out` 表示整次调用预算(15 秒)耗尽,括号内是最后一次失败的请求。

排查(Windows):
- 在 cmd 运行 `curl -v https://api.bilibili.com/`,看不走代理是否可通;`netsh winhttp show proxy` 查看 WinHTTP 代理;Internet 选项里查看用户代理 / PAC 地址。
- 在 `config.json` 写 `"proxy": "http://host:port"`(或 `set MMPLAYER_PROXY=http://host:port`)手动指定。
- `set MMPLAYER_DEBUG=1` 后在 cmd 中运行 `mmplayer.exe`,可看到 `[mmplayer] plugin http ...` 日志(所选代理 host:port 与 curl 错误)。
- 网络慢:`set MMPLAYER_PLUGIN_TIMEOUT_MS=60000`(整次调用预算;单个请求上限仍为 12 秒)。
- 需要登录认证的代理(NTLM/Kerberos)不受支持;若接受 Basic 认证可写 `http://user:pass@host:port`。
