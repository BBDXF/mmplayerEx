// Plugin manager page ("插件"): list + enable switch (left), detail / config form / log / delete (right). Data layer = plugins.ts.
// Only reads store signals; the 3 s directory watch runs only while this page is visible.
import * as ui from "drawgui";
import { dg } from "drawgui";
import { render } from "drawgui/jsx";
import * as sys from "sys";
import * as http from "http";
import { computed, effect, signal, untrack } from "drawgui/reactive";
import * as PM from "./plugins.js";
import * as S from "./store.js";
import { ICON } from "./ctx.js";
import type { PluginInfo } from "./model.js";

const SLOTS = 8, LOG_MAX = 200, ROW = 56, LOG_ROW = 20;
const two = (n: number) => (n < 10 ? "0" : "") + n;
const clock = (t: number) => { const d = new Date(t); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };
const TYPE: Record<string, string> = { music: "音乐", video: "视频", lyrics: "歌词" };

// official plugin repository (mmplayer-ex branch): plugins/<type>-<name>.js -> id mm.<type>.<name> (lrclib.js -> mm.lyrics.lrclib)
const REPO_API = "https://api.github.com/repos/BBDXF/mmplayer-plugins/contents/plugins?ref=mmplayer-ex";
interface RepoItem { name: string; url: string; type: string; id: string }
const repoItem = (f: any): RepoItem | null => {
  const name = String(f?.name ?? ""), url = String(f?.download_url ?? "");
  const m = /^(music|video|lyrics)-(.+)\.js$/.exec(name);
  if (!m && name !== "lrclib.js") return null;
  if (!/^https:\/\//.test(url)) return null;
  const type = m ? m[1] : "lyrics", id = "mm." + type + "." + (m ? m[2] : "lrclib");
  return { name, url, type, id };
};

const STATUS = (p: PluginInfo) => (p.status === "error" ? "err" : p.enabled ? "ok" : "off");
const STATUS_TEXT = { err: "出错", ok: "正常", off: "已停用" };

export function create(parent: ui.Node, { confirm, onNote }: { confirm: (t: string, m: string, ok: string, cb: () => void) => void; onNote?: (s: string) => void }) {
  const shown = () => S.view().kind === "plugins";
  const selFile = signal<string | null>(null);
  const sel = computed<PluginInfo | undefined>(() => { const l = S.plugins(); return l.find((p) => p.file === selFile()) ?? l[0]; });
  const logs = computed(() => {
    const p = sel();
    if (!p) return [];
    const all = S.pluginLogs();
    const out = all.filter((l) => l.id === p.id || l.id === p.file);
    return out.length > LOG_MAX ? out.slice(out.length - LOG_MAX) : out;
  });
  const errText = () => "错误：" + (sel()?.error ?? "");
  const descText = () => (sel()?.description ?? "").trim();
  // wrapped text does not grow its box: reserve lines from a conservative width estimate (CJK counts double)
  const wrapH = (s: string) => { let u = 0; for (const c of s) u += c.charCodeAt(0) > 255 ? 2 : 1; return 18 * Math.max(1, Math.ceil(u / 34)); };
  const errH = () => wrapH(errText());
  const descH = () => wrapH(descText());
  const saved = signal("");
  const note = signal("");
  // install section: URL or JS source field
  const busy = signal(false);
  const instMsg = signal("");
  const instErr = signal(false);
  let urlField!: ui.TextField;
  // official repository browser
  const repo = signal<RepoItem[]>([]);
  const repoMsg = signal("");
  let repoDlg!: ui.Popup, repoList!: ui.List;
  const repoRows = new Map<number, { name: ui.Text; sub: ui.Text }>();
  async function openRepo() {
    repoDlg.call("open");
    repoMsg.set("正在读取官方插件列表…");
    try {
      const r = await http.request({ url: REPO_API, as: "text", timeout: 20000, followRedirects: true, headers: { "User-Agent": "mmplayer", Accept: "application/vnd.github+json" } });
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      const arr = JSON.parse(typeof r.body === "string" ? r.body : "[]");
      const items = (Array.isArray(arr) ? arr : []).map(repoItem).filter((x): x is RepoItem => !!x);
      const ord: Record<string, number> = { music: 0, video: 1, lyrics: 2 };
      items.sort((a, b) => ord[a.type] - ord[b.type] || (a.name < b.name ? -1 : 1));
      repo.set(items);
      repoMsg.set(items.length ? "点击一项安装（已安装的会被覆盖更新）。" : "仓库里没有可用插件。");
    } catch (e) { repo.set([]); repoMsg.set("读取失败：" + String((e as Error)?.message ?? e)); }
  }
  async function installRepo(i: number) {
    const it = repo.peek()[i];
    if (!it || busy.peek()) return;
    busy.set(true);
    repoMsg.set("正在安装 " + it.name + "…");
    const r = await PM.importFromUrl(it.url);
    busy.set(false);
    repoMsg.set(r.ok ? "已安装 " + (r.id ?? it.id) : "安装失败：" + r.error);
  }
  let root!: ui.Box, list!: ui.List, logList!: ui.List;
  const slots: { box: ui.Box; label: ui.Text; hint: ui.Text; field: ui.TextField; area: ui.TextArea }[] = [];
  const sl = (i: number) => (slots[i] ??= {} as any);
  /** rows may be destroyed and their handle reused: a cached widget is only valid while its parent is this row */
  const alive = (t: ui.Node) => { try { return dg.dg_node_get_text(t.handle).status >= 0; } catch { return false; } };
  const logRows = new Map<number, ui.Text>();
  const rows = new Map<number, { i: number; dot: ui.Box; name: ui.Text; sub: ui.Text; st: ui.Text; sw: ui.Switch; bind: boolean }>();

  const bindRow = (i: number, r: ui.Node) => {
    let w = rows.get(r.handle);
    if (w && ![w.name, w.sub, w.st].every(alive)) w = undefined; // recycled handle: the widgets died with the old row
    if (!w) {
      const box = ui.box(r, { class: "row-box", direction: "row", align: "center", width: "100%", height: ROW, gap: 10, padding_l: 12, padding_r: 10 });
      const dot = ui.box(box, { width: 8, height: 8, shrink: 0, class: "plg-dot" });
      const col = ui.box(box, { class: "row-box", direction: "column", grow: 1, shrink: 1, min_width: 0, gap: 2 });
      const name = ui.text(col, { class: "group-name", width: "100%", text_overflow: "ellipsis" });
      const sub = ui.text(col, { class: "group-sub", width: "100%", text_overflow: "ellipsis" });
      const st = ui.text(box, { class: "group-sub", shrink: 0 });
      const sw = ui.switch(box, { shrink: 0 });
      w = { i: -1, dot, name, sub, st, sw, bind: false };
      const ww = w;
      sw.on("toggle", () => {
        const p = S.plugins.peek()[ww.i];
        if (ww.bind || !p || p.status !== "ok") return;
        const on = dg.dg_node_get_checked(sw.handle) === 1;
        if (on !== p.enabled) void PM.setEnabled(p.id, on);
      });
      rows.set(r.handle, w);
    }
    const p = S.plugins.peek()[i];
    w.i = i;
    r.set("class", "group-row" + (p && p === sel.peek() ? " active" : ""));
    if (!p) return;
    const s = STATUS(p);
    w.name.set("text", p.name);
    w.sub.set("text", p.status === "error" ? p.file.slice(p.file.lastIndexOf("/") + 1) : `v${p.version} · ${TYPE[p.type] ?? p.type}`);
    w.dot.set("class", "plg-dot " + s);
    w.st.set("text", STATUS_TEXT[s]);
    w.bind = true;
    w.sw.set({ checked: p.enabled, disabled: p.status !== "ok" });
    w.bind = false;
  };

  const bindLog = (i: number, r: ui.Node) => {
    let t = logRows.get(r.handle);
    if (t && !alive(t)) t = undefined;
    if (!t) logRows.set(r.handle, (t = ui.text(r, { class: "plg-log", width: "100%", height: LOG_ROW, padding_l: 8, padding_r: 8 })));
    const l = logs.peek()[i];
    r.set("class", "plg-log-row" + (l && l.level === "error" ? " err" : ""));
    t.set("text", l ? `${clock(l.t)} ${l.level === "error" ? "[错误]" : l.level === "warn" ? "[警告]" : ""} ${l.text}`.replace(/\s+/g, " ") : "");
  };

  const info = (label: string, get: () => string) => (
    <box direction="row" width="100%" gap={8} shrink={0}>
      <text class="page-sub" width={64} shrink={0} text={label} />
      <text class="plg-val" grow={1} shrink={1} min_width={0} text_overflow="ellipsis" tooltip={get} text={get} />
    </box>
  );
  const Slot = (p: { i: number }) => (
    <box direction="column" width="100%" gap={4} shrink={0} visible={false} ref={(b) => { sl(p.i).box = b; }}>
      <text class="group-name" width="100%" ref={(t) => { sl(p.i).label = t; }} />
      <text class="group-sub" width="100%" ref={(t) => { sl(p.i).hint = t; }} />
      <text_field class="search" width="100%" height={34} ref={(f) => { sl(p.i).field = f; }} />
      <text_area class="search" width="100%" height={96} visible={false} ref={(f) => { sl(p.i).area = f; }} />
    </box>
  );

  render(() => (
    <box ref={(b) => { root = b; }} direction="column" width="100%" grow={1} shrink={1} min_height={0} gap={10} padding_t={8} visible={shown}>
      <box direction="row" align="center" width="100%" height={36} gap={8} shrink={0}>
        <button class="btn" width={116} height={34} text="重新扫描" icon={ICON.refresh || undefined} onActivate={() => void PM.scan()} />
        <button class="btn" width={160} height={34} text="打开插件文件夹" tooltip="拖入 .js 文件可直接导入" icon={ICON["folder-open"] || undefined} onActivate={() => open()} />
        <text class="scan-status" grow={1} shrink={1} min_width={0} padding_l={8} text={() => PM.pluginsDir()} />
      </box>
      <text class="scan-status" width="100%" shrink={0} visible={() => note() !== ""} text={note} />
      <popup class="dialog" modal ref={(p) => { repoDlg = p; }} direction="column" width={520} max_width="92%" padding_l={20} padding_r={20} padding_t={16} padding_b={16} gap={10}>
        <text class="dlg-title" width="100%" text="官方插件仓库" />
        <list class="folder-list" width="100%" height={340} shrink={1} min_height={120} rowHeight={48} ref={(l) => { repoList = l; }}
          provider={{
            count: () => repo().length,
            key: (i: number) => i + 1,
            bind: (i: number, r: ui.Node) => {
              let st = repoRows.get(r.handle);
              if (!st) {
                const box = ui.box(r, { class: "row-box", direction: "column", justify: "center", width: "100%", height: 48, padding_l: 12, padding_r: 12, gap: 2 });
                repoRows.set(r.handle, (st = { name: ui.text(box, { class: "group-name", width: "100%", text_overflow: "ellipsis" }), sub: ui.text(box, { class: "group-sub", width: "100%" }) }));
              }
              r.set("class", "group-row");
              const it = repo.peek()[i];
              st.name.set("text", it ? it.name : "");
              st.sub.set("text", it ? TYPE[it.type] + " · " + it.id + (S.plugins.peek().some((p) => p.id === it.id) ? " · 已安装" : "") : "");
            },
          }}
          onSelect={(e) => void installRepo(e.index)} />
        <text class="set-note" width="100%" height={24} shrink={0} text_overflow="ellipsis" text={repoMsg} />
        <box direction="row" justify="end" width="100%" height={36} shrink={0}>
          <button class="btn" width={88} height={32} text="关闭" onActivate={() => repoDlg.call("close")} />
        </box>
      </popup>
      <box direction="column" width="100%" shrink={0} gap={6}>
        <box direction="row" align="center" width="100%" height={28} gap={8} shrink={0}>
          <text class="section-title" grow={1} shrink={1} min_width={0} text="安装插件" />
          <button class="btn" width={136} height={28} shrink={0} text="官方插件仓库" tooltip="BBDXF/mmplayer-plugins（mmplayer-ex 分支）：音乐 / 视频 / 歌词" onActivate={() => void openRepo()} />
        </box>
        <box direction="row" align="center" width="100%" height={36} gap={8} shrink={0}>
          <text_field class="search" grow={1} shrink={1} min_width={160} height={34} placeholder="粘贴插件 URL 或 JS 源码" ref={(f) => { urlField = f; }} onSubmit={() => void install(ui.getText(urlField), true)} />
          <button class="accent-btn" width={88} height={34} shrink={0} text="安装" disabled={() => busy()} onActivate={() => void install(ui.getText(urlField), true)} />
        </box>
        <text class={() => (instErr() ? "plg-err-text" : "scan-status")} width="100%" shrink={0} text_overflow="ellipsis" visible={() => instMsg() !== ""} text={instMsg} />
      </box>
      <box direction="column" width="100%" grow={1} shrink={1} min_height={0} align="center" justify="center" gap={8}
        visible={() => S.plugins().length === 0}>
        <text class="section-title" text="还没有插件" />
        <text class="page-sub" text={() => "粘贴 URL / JS 源码安装，或把插件脚本（.js）放进 " + PM.pluginsDir()} />
        <text class="page-sub" text="也可以直接把 .js 文件拖到本窗口导入，修改后会自动重新加载。" />
      </box>
      <box direction="row" width="100%" grow={1} shrink={1} min_height={0} gap={12} visible={() => S.plugins().length > 0}>
        <list class="folder-list" padding_l={5} padding_r={5} padding_t={5} padding_b={5} width={264} shrink={0} height="100%" ref={(l) => { list = l; }} rowHeight={ROW}
          provider={{ count: () => S.plugins().length, key: (i: number) => i + 1, bind: bindRow }}
          onSelect={(e) => { const p = S.plugins.peek()[e.index]; if (p) selFile.set(p.file); }} />
        <scroll class="folder-list" grow={1} shrink={1} min_width={0} height="100%">
          <box direction="column" width="100%" gap={10} padding_l={16} padding_r={16} padding_t={14} padding_b={14}>
            <text class="section-title" width="100%" text={() => sel()?.name ?? ""} />
            {info("ID", () => sel()?.id ?? "")}
            {info("版本", () => sel()?.version ?? "")}
            {info("作者", () => sel()?.author || "—")}
            {info("类型", () => (sel() ? TYPE[sel()!.type] ?? sel()!.type : ""))}
            {info("来源", () => (sel() ? (sel()!.origin === "exe" ? "程序目录" : "数据目录") : ""))}
            {info("文件", () => sel()?.file ?? "")}
            {info("功能", () => sel()?.capabilities.join("、") || "—")}
            <box class="plg-desc" direction="column" width="100%" padding_l={10} padding_r={10} padding_t={8} padding_b={8} visible={() => descText() !== ""}>
              <text class="plg-desc-text" width="100%" wrap_text height={descH} text={descText} />
            </box>
            <box class="plg-err" direction="column" width="100%" padding_l={10} padding_r={10} padding_t={8} padding_b={8} visible={() => sel()?.status === "error"}>
              <text class="plg-err-text" width="100%" wrap_text height={errH} text={errText} />
            </box>
            <box direction="column" width="100%" gap={10} shrink={0} visible={() => (sel()?.userVariables.length ?? 0) > 0}>
              <text class="section-title" width="100%" margin_t={6} text="配置" />
              {Array.from({ length: SLOTS }, (_, i) => <Slot i={i} />)}
              <box direction="row" align="center" width="100%" height={36} gap={10} shrink={0}>
                <button class="accent-btn" width={88} height={32} text="保存" icon={ICON.save || undefined} onActivate={() => save()} />
                <text class="scan-status" text={saved} />
              </box>
            </box>
            <box direction="row" align="center" width="100%" height={36} gap={10} shrink={0} margin_t={6}>
              <text class="section-title" grow={1} text="日志" />
              <button class="btn" width={72} height={30} text="清空" icon={ICON.close || undefined} onActivate={() => clearLogs()} />
            </box>
            <list class="plg-loglist" width="100%" height={200} shrink={0} ref={(l) => { logList = l; }} rowHeight={LOG_ROW}
              provider={{ count: () => logs().length, key: (i: number) => i + 1, bind: bindLog }} />
            <box direction="row" width="100%" height={36} shrink={0} margin_t={6}>
              <button class="btn" width={96} height={32} text="删除" icon={ICON.delete || undefined} onActivate={() => del()} />
            </box>
          </box>
        </scroll>
      </box>
    </box>
  ), parent);

  function open() {
    sys.mkdir(PM.pluginsDir());
    if (!sys.openPath(PM.pluginsDir())) note.set("无法打开文件夹");
  }
  function save() {
    const p = sel.peek();
    if (!p) return;
    p.userVariables.forEach((v, i) => {
      const s = slots[i];
      if (!s) return;
      const val = ui.getText(v.multiline ? s.area : s.field);
      PM.setEnv(p.id, v.key, val === "" ? null : val);
    });
    saved.set("已保存");
    setTimeout(() => saved.peek() === "已保存" && saved.set(""), 2500);
  }
  function clearLogs() {
    const p = sel.peek();
    if (!p) return;
    S.pluginLogs.set(S.pluginLogs.peek().filter((l) => l.id !== p.id && l.id !== p.file));
  }
  function del() {
    const p = sel.peek();
    if (!p) return;
    confirm("删除插件", `确定删除插件「${p.name}」吗？文件与其配置将被删除，此操作不可撤销。`, "删除", () => void PM.remove(p.id));
  }
  /** install from the field (URL or JS source): no confirm, inline result */
  async function install(input: string, fromField: boolean) {
    if (busy.peek()) return;
    const u = String(input ?? "").trim();
    if (!u) { instErr.set(true); instMsg.set("请粘贴插件 URL 或 JS 源码"); return; }
    busy.set(true);
    instErr.set(false);
    instMsg.set("正在安装…");
    const r = await PM.installText(u);
    busy.set(false);
    if (r.ok) {
      instErr.set(false);
      instMsg.set(`已安装 ${r.id}`);
      if (fromField) ui.setText(urlField, "");
    } else {
      instErr.set(true);
      instMsg.set(`安装失败：${r.error}`);
    }
  }

  /** drop of .js files while visible: import (called by main.ts) */
  async function importFiles(paths: string[]) {
    const js = paths.filter((f) => /\.js$/i.test(f));
    if (!js.length) return false;
    const res: string[] = [];
    for (const f of js) {
      const r = await PM.importFile(f);
      res.push(r.ok ? `已导入 ${r.id}` : `导入失败：${r.error}`);
    }
    note.set(res.join("；"));
    onNote?.(note.peek());
    return true;
  }

  // visibility: watch the folder only while shown
  effect(() => { const on = shown(); untrack(() => { PM.setWatching(on); if (!on) note.set(""); }); });
  effect(() => { repo(); S.plugins(); untrack(() => repoList?.call("refresh")); });
  // list / highlight follow data + selection
  effect(() => { S.plugins(); sel(); untrack(() => list.call("refresh")); });
  // config form: refilled when the selected plugin (or its variable set) changes
  const formKey = computed(() => { const p = sel(); return p ? p.file + "|" + p.id + "|" + JSON.stringify(p.userVariables) : ""; });
  effect(() => {
    formKey();
    untrack(() => {
      const p = sel.peek();
      const env = p ? PM.getEnv(p.id) : {};
      saved.set("");
      slots.forEach((s, i) => {
        const v = p?.userVariables[i];
        s.box.set("visible", !!v);
        if (!v) return;
        s.label.set("text", v.name || v.key);
        s.hint.set("visible", !!v.hint);
        s.hint.set("text", v.hint ?? "");
        s.field.set("visible", !v.multiline);
        s.field.set("mask_char", v.secret ? 8226 : 0);
        s.area.set("visible", !!v.multiline);
        ui.setText(v.multiline ? s.area : s.field, env[v.key] ?? "");
      });
    });
  });
  // logs: newest at the bottom; only while shown
  effect(() => {
    const n = logs().length;
    if (!shown()) return;
    untrack(() => { logList.call("refresh"); if (n) logList.call("scroll_to", n - 1, 2); });
  });
  return { root, list, logList, sel, selFile, logs, slots, rows, save, clearLogs, del, importFiles, install, open };
}
