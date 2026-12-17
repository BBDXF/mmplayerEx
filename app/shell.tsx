// The window shell: titlebar + sidebar + main (header + page slot) + player bar. Structure only; look = style.ts, behaviour = views.
// JSX + signals: nav / header / search bindings are reactive props over the store + vm; refs collect the named nodes in `n`.
import * as ui from "drawgui";
import { dg } from "drawgui";
import { render } from "drawgui/jsx";
import { app, window, ICON, SYSTEM_FRAME } from "./ctx.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import * as PB from "./playerbar.js";
import * as CV from "./coverview.js";
import * as video from "./video.js";
import { effect, untrack } from "drawgui/reactive";
import * as L from "./library.js";
import { isVideo } from "./util.js";

const NAV: [string, string, string][] = [
  ["all", "全部", "home"], ["audio", "音乐", "music-note"], ["video", "视频", "video"], ["artists", "歌手", "person"], ["albums", "专辑", "album"], ["folders", "文件夹", "folder-open"],
  ["now", "正在播放", "play"], ["queue", "播放队列", "queue-next"], ["online", "在线", "music-note"], ["plugins", "插件", "list"], ["settings", "设置", "settings"],
];
const plain = () => { const k = S.view().kind; return k !== "settings" && k !== "now" && k !== "plugins"; };
/** the global search box filters local lists only */
/** online page without rows: the table box collapses (hiding it would blank the window) and the state box takes the room */
const collapsed = () => S.view().kind === "online" && S.onlineRows().length === 0;
/** playlist pages get the big header (cover + accent play button); the folders page uses a compact one without a cover */
const big = () => S.view().kind === "playlist";
const compact = () => S.view().kind === "online" || !!VM.groupKind();
const local = () => plain() && S.view().kind !== "online";

/** Builds the tree under the window root; returns the named nodes. */
export function build() {
  const n: any = { nav: {}, act: [] };
  let phPage: ui.Image;
  // Fullscreen hides the app chrome (titlebar, sidebar, page header, player bar) and drops
  // the page padding so the now page's video surface fills the entire window; everything
  // returns on exit (controls live in the surface's own fullscreen control bar).
  const chromeHidden = () => video.fullscreen();
  const pagePad = (p: number) => () => (chromeHidden() ? 0 : p);
  const rootHandle = dg.dg_node_create(app, dg.constants.DG_NODE_TYPE_BOX)!;
  ui.check(dg.dg_window_set_root(window, rootHandle), "window root");
  n.root = ui.wrap(rootHandle);
  n.root.set({ direction: "column", width: "100%", height: "100%", class: "app-root" });
  // "all" / "audio" / "video" are one view (kind "all") narrowed by arg: the media-type filter
  const target = (k: string) => (k === "audio" || k === "video" ? { kind: "all", arg: k } : { kind: k, arg: null });
  const isOn = (k: string) => { const v = S.view(), t = target(k); return v.kind === t.kind && (t.kind !== "all" || (v.arg ?? null) === t.arg); };
  const NavBtn = (p: { k: string; label: string; icon: string }) => (
    <button class={() => "nav-item" + (isOn(p.k) ? " active" : "")} width="100%" height={38} shrink={0} text={p.label} icon={() => (isOn(p.k) ? ICON[p.icon + "-f"] : ICON[p.icon]) || undefined}
      ref={(b) => { n.nav[p.k] = b; }} onActivate={() => S.set({ view: target(p.k) })} />
  );
  const nav = (k: string) => { const [, label, icon] = NAV.find((x) => x[0] === k)!; return <NavBtn k={k} label={label} icon={icon} />; };
  render(() => (
    <>
      {SYSTEM_FRAME ? null : <titlebar title="mmplayer" visible={() => !chromeHidden()} ref={(t) => { n.titlebar = t; }} />}
      <box direction="row" width="100%" grow={1} shrink={1}>
        <box class="sidebar" direction="column" width={232} height="100%" shrink={0} padding_l={16} padding_r={16} padding_t={16} padding_b={16} gap={2}
          visible={() => !chromeHidden()}>
          <text class="nav-title" width="100%" padding_l={14} text="媒体库" />
          {nav("all")}{nav("audio")}{nav("video")}{nav("folders")}
          <box class="nav-sep" width="100%" height={1} shrink={0} margin_t={8} margin_b={8} />
          <text class="nav-title" width="100%" padding_l={14} text="播放" />
          <box class="nav-group nav-group-play" direction="column" width="100%" shrink={0} padding_l={0} padding_r={0} padding_t={0} padding_b={0} gap={2}>
            {nav("now")}{nav("queue")}
          </box>
          <text class="nav-title" width="100%" padding_l={14} margin_t={8} text="在线" />
          <box class="nav-group nav-group-online" direction="column" width="100%" shrink={0} padding_l={0} padding_r={0} padding_t={0} padding_b={0} gap={2}>
            {nav("online")}
          </box>
          <box class="nav-sep" width="100%" height={1} shrink={0} margin_t={8} />
          <box class="nav-head" direction="row" align="center" width="100%" height={32} shrink={0} margin_t={6}>
            <text class="nav-title" grow={1} padding_l={14} text="歌单" />
            <button class="ghost btn-new-playlist" width={26} height={28} icon={ICON.add || undefined} tooltip="新建歌单" ref={(b) => { n.plAdd = b; }} />
          </box>
          <list class="pl-list" width="100%" grow={1} shrink={1} min_height={96} ref={(l) => { n.plList = l; }} />
          <box class="nav-sep" width="100%" height={1} shrink={0} margin_t={4} margin_b={4} />
          {nav("plugins")}{nav("settings")}
        </box>
        <box class="main" direction="column" grow={1} shrink={1} height="100%" min_width={0} ref={(m) => { n.main = m; }}>
          <box class="page-head" direction="row" align="center" width="100%" height={() => (big() ? 184 : compact() ? 64 : 92)} padding_l={32} padding_r={32} gap={24} shrink={0}
            visible={() => !chromeHidden()}>
            <box class="cover page-cover" direction="column" align="center" justify="center" width={136} height={136} shrink={0} overflow="clip" visible={big}>
              <image width={64} height={64} image_fit="contain" ref={(i) => { phPage = i; }} />
              <image width={136} height={136} image_fit="contain" visible={false} ref={(i) => { effect(() => { const t = big() ? VM.rows()[0] ?? null : null; CV.bind(i, t, 256, { node: phPage, video: !!t && isVideo(t.path) }); }); }} />
            </box>
            <box class="page-titles" direction="column" grow={1} shrink={1} min_width={0} gap={2}>
              <text class="page-title" width="100%" text={VM.title} ref={(t) => { n.title = t; }} />
              <text class="page-sub" width="100%" text={VM.sub} ref={(t) => { n.sub = t; }} />
            </box>
            <dropdown class="dg-dropdown artist-dd" width={168} height={34} shrink={0} tooltip="按歌手筛选" visible={VM.isMusicPage}
              ref={(d) => {
                let keys: (string | null)[] = [null];
                effect(() => {
                  S.libRev();
                  const gs = VM.isMusicPage() ? L.artists().filter((g) => g.tracks.some((t) => !isVideo(t.path))) : [];
                  untrack(() => {
                    keys = [null, ...gs.map((g) => g.key as string)];
                    d.set("items", [[1, "全部歌手"], ...gs.map((g, i) => [i + 2, g.label])]);
                    const cur = VM.artistFilter.peek(), i = cur === null ? 0 : keys.indexOf(cur);
                    if (i < 0) VM.artistFilter.set(null);
                    d.select(i < 0 ? 1 : i + 1);
                  });
                });
                n.artistDd = d;
                ui.on(d, "select", (e: any) => VM.artistFilter.set(keys[e.key - 1] ?? null));
              }} />
            <text_field class="search" width={240} height={34} visible={local} placeholder={() => { const g = VM.groupKind(); return g ? "搜索" + VM.GROUPS[g] : "搜索歌曲、歌手、专辑，支持拼音"; }}
              ref={(t) => { n.search = t; }} />
            {[0, 1, 2].map((i) => <button class="btn" width={112} height={34} visible={false} ref={(b) => { n.act[i] = b; }} />)}
            <button class="btn btn-add-folder" width={128} height={34} text="添加文件夹" icon={ICON["folder-open"] || undefined} visible={() => S.view().kind === "all" && !S.view().arg} ref={(b) => { n.addFolder = b; }} />
          </box>
          <box class="page" direction="column" width="100%" grow={1} shrink={1} padding_l={pagePad(32)} padding_r={pagePad(32)} padding_b={pagePad(16)} min_height={0} ref={(p) => { n.page = p; }}>
            <box class="online-head" direction="column" width="100%" shrink={0} visible={() => S.view().kind === "online"} ref={(o) => { n.onlineHead = o; }} />
            <box class="list-page" direction="row" width="100%" grow={() => (collapsed() ? 0 : 1)} shrink={() => (collapsed() ? 0 : 1)} height={() => (collapsed() ? 1 : "auto")} min_height={0} gap={12} visible={plain} ref={(c) => { n.content = c; }} />
          </box>
        </box>
      </box>
      <PB.PlayerBar n={n} hidden={chromeHidden} />
    </>
  ), n.root);
  if (n.titlebar) {
    dg.dg_titlebar_set_icon(n.titlebar.handle, ICON.brandLight);
    n.theme = ui.button(n.titlebar.part("slot"), { class: "ghost btn-variant", width: 36, height: 28 });
  }
  ui.run(app);
  return n;
}
