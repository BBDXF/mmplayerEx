# 主题与自定义

English: [theming.md](theming.md)

**主题** = 一个目录（或 zip），里面有两个可选文件：

| 文件 | 作用 |
|---|---|
| `theme.json` | 颜色 **token 覆盖**。可以只写要改的；`variants` 可以只有 `light` 或只有 `dark`；`base` 可省略。请写上 `"schema_version": 1`（当前 drawgui 要求这个数字）。 |
| `user.css` | 样式表：在 token 之上调整形状、阴影、渐变、字体、图标颜色等。 |

两个文件作为一对一起生效；切换主题会实时替换上一对（颜色和样式无需重启）。

**不支持主题化：** 尺寸 / 间距 / 圆角这类 *token*，以及布局（宽高、位置由程序固定）。主题只改颜色，以及通过下面的类名改元素的外观（圆角、阴影、渐变、字体、图标颜色、边框、透明度）。

## 加载顺序（后者覆盖前者）

1. drawgui 内置 `fluent2` 的 token。
2. mmplayer 默认外观：内置在 exe 里的 `theme-default/user.css`（最低的样式层，下面所有都能覆盖它）。
3. **所选主题**：`theme.json` 的 token + `user.css`（drawgui 的 THEME 层）。
4. 数据目录里的**个人文件**：`<数据目录>/theme.json`（token）和 `<数据目录>/user.css`（APP 层，始终在主题之上）。适合自己的小改动，切换主题后依然有效。
5. **额外文件**，按顺序：`mmplayer.json` 的 `"theme"` / `"css"`、环境变量 `MMPLAYER_THEME` / `MMPLAYER_CSS`（多个用 `:` 分隔，Windows 用 `;`）、命令行 `--theme <路径>` / `--css <文件>`（可重复）。

额外的“theme”可以是目录 / zip（应用其中的 `theme.json` 与 `user.css`），也可以是单个 `.json` / `.css` 文件。路径不存在时静默忽略；文件无效只打印一行 `warning:`，其余照常加载（加 `MMPLAYER_DEBUG=1` 可看到实际应用了什么）。

## 主题从哪里找（设置页列表）

`Fluent 2`（drawgui 内置，始终排第一；选它即清除主题），加上以下位置里找到的所有主题：

1. exe 同级的 `themes/` —— **自带**：`material3`、`ant`、`shadcn`、`vivid`（随发布包提供）；
2. `<数据目录>/themes/` —— 你自己的；与自带主题同名时以你的为准；
3. `mmplayer.json` 的 `"themes": [...]`（主题目录 / zip，或装有多个主题的文件夹）以及环境变量 `MMPLAYER_THEMES`。

`config.json` 保存主题*名字*（临时路径则保存绝对路径）。旧值 `material3` / `ant` / `shadcn` 仍然有效；未知名字回退到 Fluent 2。显示名取 `theme.json` 的 `"name"`，没有则用文件夹名。

### 做自己的主题

```
<数据目录>/themes/mytheme/theme.json
<数据目录>/themes/mytheme/user.css
```

可从 [`examples/theme/`](../examples/theme/)（粉色强调色示例）或 `themes/` 里的自带主题复制开始。也可以用 **zip**：`mytheme.zip` 里放一个顶层文件夹 `mytheme/`，内含这两个文件（文件夹名必须与 zip 名相同）。

```json
{ "schema_version": 1, "name": "我的主题",
  "variants": { "light": { "color.primary": "#E91E63FF" }, "dark": { "color.primary": "#F48FB1FF" } } }
```

颜色写 `#RRGGBB` 或 `#RRGGBBAA`。常用 token：`color.primary`（及 `-hover`、`-pressed`、`-subtle`、`on-primary`、`on-primary-subtle`）、`color.surface` / `surface-alt` / `surface-raised` / `surface-overlay`、`color.on-surface` / `on-surface-muted`、`color.border` / `border-strong`、`color.hover` / `pressed` / `selected`、`color.shadow`，以及状态色 `success`、`warning`、`danger`、`info`（各带 `-hover`、`-pressed`、`-subtle`、`on-…`）。完整列表见 drawgui 的 `themes/schema.toml`。

```css
.accent-btn, .accent { border-radius: 8px; }
.playerbar { background: linear-gradient(180deg, var(--color-surface-raised) 0%, var(--color-surface-alt) 100%); }
.nav-item.active .icon { icon-color: var(--color-primary); }
```

颜色请写成 `var(--color-…)`，这样深浅色切换仍然有效。

## 自带主题

| 主题 | 特点 |
|---|---|
| `material3` | 色调分层的表面、胶囊导航与按钮、大圆角、柔和投影 |
| `ant` | 6px 利落圆角、细线边框、扁平表头、实心主按钮 |
| `shadcn` | 黑白扁平：用边框代替阴影、淡淡的悬停底色、无渐变 |
| `vivid` | 强调色突出、卡片感：粉色实心胶囊、带底色的播放行、大圆角封面 |

## 稳定的类名（支持的自定义入口）

| 区域 | 类名 |
|---|---|
| 窗口 / 表面 | `.app-root`（同时带 `.dark` / `.light`，如 `.dark .page-head {…}`）、`.main`、`.page`、`.list-page`、`.online-head` |
| 侧边栏 | `.sidebar`、`.nav-head`、`.nav-title`、`.nav-sep`（分割线）、`.nav-group`（含 `.nav-group-play` / `.nav-group-online`，带底色的分组框）、`.nav-item`（`.active` = 选中）、`.pl-list`、`.btn-new-playlist` |
| 页头 | `.page-head`、`.page-titles`、`.page-title`、`.page-sub`、`.page-cover`（文件夹 / 歌单页）、`.search`、`.btn-add-folder`（在线页的下拉框：分类 `.dg-dropdown.cat-dd`——默认主色实心——和来源 `.dg-dropdown.source-dd`，样式与 `.search` 一致并带主色边框） |
| 按钮 | `.btn`、`.ghost`（`.on` = 激活）、`.accent`、`.accent-btn`、`.chip`（`.on`）、状态修饰 `.danger`（如 `.btn.danger`）、`.btn-variant`（深浅色） |
| 歌曲表格 | `.song-table`（`border: none` 可去掉表格外框）、`.header` / `.header .cell`、单元格 `.tc`（`.sec` = 歌手/专辑/时长，`.cur` = 正在播放的行，`.playing` = 正在播放的标题）、`.cover-row`、`.row-btn` |
| 分组 | `.group-list`、`.group-row`（`.active`）、`.group-name`、`.group-sub`、`.row-box` |
| 播放栏 | `.playerbar`、`.bar-track`、`.bar-center`、`.bar-transport`、`.bar-progress`、`.bar-volume`、`.bar-sec`、`.cover` + `.cover-click`、`.cover-note`、`.track-title`、`.track-sub`、`.bar-lyric`、`.time`、`.btn-mode`（`.on`）、`.btn-prev`、`.btn-play`、`.btn-next`、`.btn-mute`、`.seek`、`.volume`（细轨道 / 滑块可用 `.dg-slider .track`、`.dg-slider .thumb` 设置高度、宽度和颜色；`.dg-slider:hover .thumb` 控制悬停时显示滑块） |
| 正在播放 | `.now-page`、`.now-view`（音频）、`.now-idle`（无播放）、`.now-video`（视频区域）、`.now-side`、`.now-info`、`.now-lyrics`、`.now-cover`、`.now-title`、`.now-artist`、`.cover-note-big` |
| 视频 | `.video-surface`、`.video-bar`、`.video-top`、`.video-title`、`.video-sub`、`.video-ctrl`、`.video-row`、`.video-time`、`.video-seek`、`.video-btn`、`.video-play`、`.video-status`（画面区域与全屏控制栏） |
| 歌词 | `.lyr-list`、`.lyr-row`（`.cur`、`.past`）、`.lyr-text`、`.lyr-tr`、`.lyr-empty` |
| 设置页 | `.settings`、`.set-page`、`.set-card`、`.set-head`、`.set-row`、`.set-label`、`.set-title`、`.set-desc`、`.set-div`、`.set-seg`、`.set-kv`、`.set-key`、`.set-val`、`.set-actions`、`.set-note`、`.section-title`、`.folder-list`、`.folder-row`、`.folder-path`、`.scan-status`、`.theme-chips` |
| 对话框 / 菜单 | `.dialog`（`.name-dialog`、`.confirm-dialog`）、`.menu`、`.dlg-title` |
| 插件页 | `.plg-dot`（`.ok` / `.err`）、`.plg-val`、`.plg-err`、`.plg-err-text`、`.plg-loglist`、`.plg-log-row`、`.plg-log` |

其他类名属于内部实现，可能变动。按钮里的图标是 `.icon` 部件：`.nav-item.active .icon { icon-color: … }`。

## 支持的 CSS

样式表引擎支持 CSS 的一个子集，确切的选择器与属性清单见 drawgui 参考文档：[stylesheet.md](https://github.com/BBDXF/drawgui/blob/master/doc/reference/stylesheet.md)。简单说：类 / 类型 / `#id` 选择器、后代组合、状态伪类（`:hover :active :focus :focus-visible :focus-within :checked :selected :disabled`）和 `var(--token)` 颜色。也支持**祖先**带状态的规则：`.nav-item:hover .icon { icon-color: var(--color-primary); }`（祖先上可用 `:hover :active :focus :focus-visible :checked :selected`，不支持 `:disabled`）。这类规则在状态变化时会让 drawgui 重新匹配整棵子树，请少用并写具体（用在一行或一个按钮上，不要用在页面或窗口根节点上）。

不支持（该规则会被跳过并给出警告，其余照常加载）：`@media` / `@import` 等 at-rule、`calc()`、属性选择器、`+` / `~`、`:not()`、`:first-child` 等、伪元素（`::before`）、同一复合选择器上的两个伪类（`:checked:hover`）、`!important`。属性请查参考文档。

## 需要了解的 drawgui 限制

普通 box 现在**默认透明**（与 Web CSS 一致；窗口根节点用 `color.surface` 清屏，控件、弹层和 list/table/tree 主体保留各自的填充）。需要自带底色的区域要显式写 `background-color: var(--color-...)`；内置布局已经这样做了，所以你自己加的背景会在透明的 class 处透出来。`.search:focus-within` 用于高亮获得焦点的输入框。

样式表语法是子集：没有 `@media`、`calc()`、`::before` / `::after`、属性选择器、`!important`，也没有 `.parent:hover .child`。`background: none` 不被接受，去掉渐变请用 `background-image: none`。样式表里的布局 / 尺寸属性不属于支持的入口。

**字体。** drawgui 启动时注册 OS 默认界面字体；mmplayer 在其上给出偏好（Windows：Microsoft YaHei；Linux：装了则用 Noto Sans CJK SC），缺失时回退到 OS 默认字体，并在 stderr 打印一行警告。可用环境变量 `DG_FONT_FAMILY` 覆盖（一个字体族或逗号分隔的候选列表）。`user.css` 里可对任意 class 写 `font-family: "A", "B"`；drawgui 的字符串 token `font.family` / `font.family-mono`（写在 `theme.json`）可通过 `var(--font-family)` / `var(--font-family-mono)` 引用。字体文件可用 drawgui 的 `dg_app_add_font_file` 加载（见 drawgui 文本指南）。
