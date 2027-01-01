// Settings page: library folders (add / remove / rescan + scan progress) and theme. Look lives in style.ts.
import * as ui from "drawgui";
import { render } from "drawgui/jsx";
import { effect, untrack } from "drawgui/reactive";
import * as L from "./library.js";
import { dataDirInfo, cfg, saveConfigSoon, videoRendererMode } from "./config.js";
import { THEMES } from "./themes.js";
import * as S from "./store.js";
import { ICON, app } from "./ctx.js";
import { dg } from "drawgui";
import * as tray from "./tray.js";
import * as sys from "sys";
import { signal } from "drawgui/reactive";
import * as A from "./about.js";
import * as V from "./video.js";

export function create(parent: ui.Node, { onAdd, onTheme, onPickTheme }: { onAdd: () => void; onTheme: () => void; onPickTheme: (id: string) => void }) {
  let root!: ui.Box, folders!: ui.List, add!: ui.Button, rescan!: ui.Button, theme!: ui.Button, progress!: ui.Text;
  const rowsState = new Map<number, { i: number; row: number; path: ui.Text; rm: ui.Button }>(); // row root handle -> widgets
  const removeAt = (i: number) => {
    const all = S.folders.peek();
    if (i >= 0 && i < all.length) L.setFolders(all.filter((_, k) => k !== i));
  };
  const bindFolder = (i: number, r: ui.Node) => {
    let st = rowsState.get(r.handle);
    if (!st) {
      r.set("class", "folder-row");
      const box = ui.box(r, { class: "row-box", direction: "row", align: "center", width: "100%", height: 40, gap: 8, padding_l: 12, padding_r: 8 });
      const w = { i: -1, row: -1, path: ui.text(box, { class: "folder-path", grow: 1, shrink: 1, min_width: 0, text_overflow: "ellipsis" }), rm: ui.button(box, { class: "btn", width: 64, height: 28, text: "移除" }) };
      w.rm.on("activate", () => removeAt(w.i));
      rowsState.set(r.handle, (st = w));
    }
    st.i = st.row = i;
    st.path.set("text", S.folders.peek()[i] ?? "");
  };
  const copied = signal("");
  const lic = signal(""); // licences folder, resolved when the page is shown
  // video render path (cfg.videoRenderer): chips write the config; video.ts polls the
  // setting per frame tick, so a change takes effect on the next frame (and clears its
  // GL fallback latch). The row's desc reads the frame loop's own state (signals).
  const rendSig = signal(videoRendererMode());
  const setRenderer = (m: "auto" | "gpu" | "cpu") => { cfg.videoRenderer = m; saveConfigSoon(); rendSig.set(m); };
  effect(() => { if (S.view().kind === "settings") lic.set(A.licensesPath()); });
  const sw = (title: string, desc: any, ctl: any, vis?: () => boolean) => (
    <box class="set-row" direction="row" align="center" width="100%" min_height={56} gap={16} padding_l={16} padding_r={16} padding_t={8} padding_b={8} shrink={0} visible={vis}>
      <box class="set-label" direction="column" grow={1} shrink={1} min_width={0} gap={2}>
        <text class="set-title" width="100%" text={title} text_overflow="ellipsis" />
        {desc ? <text class="set-desc" width="100%" text={desc} text_overflow="ellipsis" /> : null}
      </box>
      {ctl}
    </box>
  );
  const div = (vis?: () => boolean) => <box class="set-div" width="100%" height={1} shrink={0} visible={vis} />;
  const kv = (k: string, v: any) => (
    <box direction="row" width="100%" gap={12} shrink={0}>
      <text class="set-key" width={96} shrink={0} text={k} />
      <text class="set-val" grow={1} shrink={1} min_width={0} text={v} text_overflow="ellipsis" />
    </box>
  );
  render(() => (
    <box ref={(b) => { root = b; }} class="settings" direction="column" width="100%" grow={1} shrink={1} visible={() => S.view().kind === "settings"}>
      <scroll width="100%" grow={1} shrink={1} min_height={0}>
      <box direction="column" align="center" width="100%" padding_t={12} padding_b={24} padding_l={4} padding_r={4}>
      <box class="set-page" direction="column" width="100%" max_width={720} gap={20}>
        <box class="set-card" direction="column" width="100%" shrink={0}>
          <box class="set-head" direction="row" align="center" width="100%" height={56} gap={8} padding_l={16} padding_r={12} shrink={0}>
            <box direction="column" grow={1} shrink={1} min_width={0} gap={2}>
              <text class="section-title" width="100%" text="音乐库" />
              <text class="scan-status" width="100%" ref={(t) => { progress = t; }} text_overflow="ellipsis"
                text={() => { S.libRev(); return L.lib.scanning ? `扫描中 ${L.lib.done}/${L.lib.total}` : `${S.folders().length} 个文件夹 · ${L.lib.tracks.length} 首歌曲`; }} />
            </box>
            <button class="btn" width={112} height={32} shrink={0} text="重新扫描" icon={ICON.refresh || undefined} ref={(b) => { rescan = b; }} onActivate={() => L.scan()} />
            <button class="btn" width={124} height={32} shrink={0} text="添加文件夹" icon={ICON["folder-open"] || undefined} ref={(b) => { add = b; }} onActivate={onAdd} />
          </box>
          {div()}
          <list class="folder-list" padding_t={4} padding_b={4} width="100%" height={168} shrink={0} ref={(l) => { folders = l; }}
            rowHeight={40} provider={{ count: () => S.folders().length, key: (i: number) => i + 1, bind: bindFolder }} />
        </box>

        <box class="set-card" direction="column" width="100%" shrink={0} visible={() => tray.available()}>
          <text class="section-title set-head" width="100%" padding_l={16} padding_t={16} padding_b={4} text="播放与窗口" />
          {sw("关闭窗口时最小化到托盘", () => (tray.closeOn() ? "已开启：关闭窗口后继续在托盘播放，可用托盘菜单“显示窗口”找回" : "已关闭：关闭窗口即退出"),
            <switch shrink={0} checked={() => tray.closeOn()} onToggle={() => tray.setCloseToTray(!tray.closeOn.peek())} />)}
          {div()}
          {sw("视频渲染路径", () => (V.backendSig() === "gl"
            ? "GPU：mpv 将视频帧直接渲染进 GL 纹理（零拷贝）"
            : "CPU：mpv 软件渲染帧" + (V.fbReasonSig() ? "（GL 回退：" + V.fbReasonSig() + "）" : "")),
            <box class="set-seg" direction="row" gap={8} shrink={0}>
              <button class={() => "chip" + (rendSig() === "auto" ? " on" : "")} height={30} padding_l={14} padding_r={14} shrink={0} text="自动" onActivate={() => setRenderer("auto")} />
              <button class={() => "chip" + (rendSig() === "gpu" ? " on" : "")} height={30} padding_l={14} padding_r={14} shrink={0} text="GPU" onActivate={() => setRenderer("gpu")} />
              <button class={() => "chip" + (rendSig() === "cpu" ? " on" : "")} height={30} padding_l={14} padding_r={14} shrink={0} text="CPU" onActivate={() => setRenderer("cpu")} />
            </box>)}
        </box>

        <box class="set-card" direction="column" width="100%" shrink={0}>
          <text class="section-title set-head" width="100%" padding_l={16} padding_t={16} padding_b={4} text="外观" />
          {sw("颜色模式", "浅色或深色", (
            <box class="set-seg" direction="row" gap={8} shrink={0}>
              <button class={() => "chip" + (!S.dark() ? " on" : "")} height={30} padding_l={14} padding_r={14} text="浅色" onActivate={() => { if (S.dark.peek()) onTheme(); }} />
              <button class={() => "chip" + (S.dark() ? " on" : "")} height={30} padding_l={14} padding_r={14} text="深色" ref={(b) => { theme = b; }} onActivate={() => { if (!S.dark.peek()) onTheme(); }} />
            </box>))}
          {div()}
          {sw("主题", "颜色立即生效；部分控件尺寸需重启后完全生效", null)}
          <box class="theme-chips" direction="row" width="100%" gap={8} padding_l={16} padding_r={16} padding_b={16} shrink={0}>
            {THEMES.map((t) => <button class={() => "chip" + (S.themeId() === t.id ? " on" : "")} height={30} padding_l={14} padding_r={14} shrink={0} text={t.name} onActivate={() => onPickTheme(t.id)} />)}
          </box>
        </box>

        <box class="set-card" direction="column" width="100%" shrink={0}>
          <box class="set-head" direction="column" width="100%" gap={2} padding_l={16} padding_r={16} padding_t={16} padding_b={12} shrink={0}>
            <text class="section-title" width="100%" text={() => "mmplayer " + A.VERSION} />
            <text class="scan-status" width="100%" text="便携音乐 + 视频播放器（drawgui + libmpv）" />
          </box>
          {div()}
          <box class="set-kv" direction="column" width="100%" gap={6} padding_l={16} padding_r={16} padding_t={12} padding_b={12} shrink={0}>
            {["drawgui ABI", "libmpv", "FFmpeg"].map((k) => kv(k, () => { S.view(); return A.components().find((c) => c[0] === k)?.[1] ?? "—"; }))}
            {kv("数据目录", dataDirInfo.dir + " (" + dataDirInfo.mode + (dataDirInfo.reason ? "，回退：" + dataDirInfo.reason : "") + ")")}
            {kv("项目主页", A.PROJECT_URL)}
            {kv("插件规范", A.PLUGIN_SPEC_URL)}
            {kv("插件示例", A.PLUGIN_EXAMPLES_URL)}
          </box>
          {div()}
          <box class="set-actions" direction="row" align="center" width="100%" gap={8} padding_l={16} padding_r={16} padding_t={12} padding_b={12} shrink={0}>
            <button class="btn" height={32} padding_l={12} padding_r={12} shrink={0} text="打开数据目录" onActivate={() => sys.openPath(dataDirInfo.dir)} />
            <button class="btn" height={32} padding_l={12} padding_r={12} shrink={0} text="许可证文件夹" visible={() => lic() !== ""} onActivate={() => sys.openPath(lic.peek())} />
            <button class="btn" height={32} padding_l={12} padding_r={12} shrink={0} text="复制诊断信息" onActivate={() => { copied.set(dg.dg_app_set_clipboard_text(app, A.diagnostics()) === 0 ? "已复制到剪贴板" : "复制失败"); }} />
            <button class="btn" height={32} padding_l={12} padding_r={12} shrink={0} text="项目主页" onActivate={() => sys.openPath(A.PROJECT_URL)} />
            <button class="btn" height={32} padding_l={12} padding_r={12} shrink={0} text="插件规范" onActivate={() => sys.openPath(A.PLUGIN_SPEC_URL)} />
            <text class="scan-status" grow={1} shrink={1} min_width={0} text={() => copied()} />
          </box>
          {div()}
          <text class="set-note" width="100%" padding_l={16} padding_r={16} padding_t={12} padding_b={4} text="许可：mmplayer 为 MIT；第三方组件遵循各自许可（libmpv/FFmpeg LGPL，drawgui/QuickJS MIT，libcurl，SDL3 zlib 等）。" />
          <text class="set-note" width="100%" padding_l={16} padding_r={16} padding_b={16} text="插件可能调用第三方非官方接口，不稳定、可能随时失效，使用风险与合规由使用者自行负责。" />
        </box>
      </box>
      </box>
      </scroll>
    </box>
  ), parent);
  effect(() => { S.folders(); untrack(() => folders.call("refresh")); });
  return { rowState: (i: number) => [...rowsState.values()].find((st) => st.row === i), root, folders, add, rescan, progress, theme, removeAt };
}
