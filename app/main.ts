// mmplayer - desktop music player on drawgui + libmpv. Wiring only: views live in shell/songs/playerbar, look in style.js.
//   mmplayer [folder]   (a folder argument is added to the library)
// Env: MMPLAYER_SYSTEM_FRAME=1 system title bar.
import "./pluginmigrate.js"; // first: one-shot old->new plugin id migration, must run before any state module loads
import * as ui from "drawgui";
import * as plugins from "./plugins.js";
import { dg } from "drawgui";
import * as sys from "sys";
import { norm, isAudio, isVideo, DEBUG } from "./util.js";
import * as A from "./about.js";
import { cfg, saveConfig, cli } from "./config.js";
import { app, window, K, ICON, setVariant } from "./ctx.js";
import * as Themes from "./themes.js";
import * as store from "./store.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import { computed, effect, untrack, bind } from "drawgui/reactive";
import * as shell from "./shell.js";
import * as songs from "./songs.js";
import * as groups from "./groups.js";
import * as playlists from "./playlists.js";
import * as trackinfo from "./trackinfo.js";
import * as L from "./library.js";
import * as PD from "./playlistdata.js";
import * as P from "./player.js";
import * as now from "./now.js";
import * as settings from "./settings.js";
import * as shortcuts from "./shortcuts.js";
import * as video from "./video.js";
import * as media from "./media.js";
import * as lyricsrc from "./lyricsrc.js";
import { loadLyrics, dropLyrics } from "./lyrics.js";
import * as onlinePage from "./onlinepage.js";
import * as pluginsView from "./pluginsview.js";
import * as tray from "./tray.js";

cfg.theme = Themes.canonTheme(cfg.theme);
S.themeId.set(cfg.theme);
Themes.apply(cfg.theme); // default look + selected theme pair + personal / extra files; before the widgets exist (size tokens are read at creation)
const n = shell.build();
const bar = { lyricText: VM.lyricText, reloadLyrics: VM.reloadLyrics };
const grp = groups.create(n.content, {
  onSelect: (g) => store.set({ view: { kind: S.view.peek().kind, arg: g.key } }),
  onPlay: (g) => g.tracks.length && P.playList(g.tracks, 0),
});
const ti = trackinfo.create(n.root);
let onl: ReturnType<typeof onlinePage.create>;
const view = songs.create(n.content, { addTo: (tracks, anchor) => pls.addMenu(tracks, anchor), nearEnd: () => onl?.nearEnd(), more: (t, a) => onl?.more(t, a), info: (t) => ti.open(t), note: (s) => ui.setText(n.sub, s), openVideo: (t) => onl?.openVideo(t) });
const page = settings.create(n.page, { onAdd: () => addFolder(), onTheme: () => toggleTheme(), onPickTheme: (id: string) => pickTheme(id) });
const nowPage = now.create(n.page);
dg.dg_node_set_behaviors(ui.unwrap(n.coverBox), K.DG_BEHAVIOR_PRESSABLE); // a plain box needs the pressable behaviour to receive clicks
ui.on(n.coverBox, "click", () => { if (S.view.peek().kind !== "now") store.set({ view: { kind: "now", arg: null } }); }); // player-bar cover -> Now Playing
const pls = playlists.create(n, {
  onOpen: (p) => store.set({ view: { kind: "playlist", arg: p.id } }),
  onAdded: (p, count) => ui.setText(n.sub, `已添加 ${count} 首到「${p.name}」`),
});
onl = onlinePage.create(n, { addTo: (tracks, anchor) => pls.addMenu(tracks, anchor) });
const plgPage = pluginsView.create(n.page, { confirm: pls.confirm });
// header buttons per view: [label, handler]
type Act = [string, () => void, string];
const acts = computed<Act[]>(() => {
  const k = S.view().kind;
  const gk = VM.groupKind();
  if (gk) {
    const g = VM.curGroup();
    return [["播放全部", () => g && g.tracks.length && P.playList(g.tracks, 0), "play"], ["加入歌单", () => g && pls.addMenu(g.tracks, n.act[1]), "playlist-add"], ["随机播放", () => g && P.playShuffled(g.tracks), "shuffle"]];
  }
  if (k === "queue") {
    // clear / save-as-playlist deliberately act on the WHOLE queue, even while a search filters the shown rows
    return [["清空队列", () => P.clearQueue(), "delete"], ["存为歌单", () => P.pl.queue.length && pls.prompt("存为歌单", PD.uniquePlaylistName("播放队列"), (name) => name && store.set({ view: { kind: "playlist", arg: PD.createPlaylist(name, P.pl.queue.map((t) => t.path)).id } })), "save"]];
  }
  if (k === "playlist") {
    const p = VM.curPlaylist();
    return [["播放", () => p && VM.rows().length && P.playList(VM.rows(), 0), "play"], ["重命名", () => p && pls.rename(p), "edit"], ["删除", () => p && pls.confirm("删除歌单", `确定删除歌单「${p.name}」吗？此操作不可撤销。`, "删除", () => (PD.deletePlaylist(p), store.set({ view: { kind: "all", arg: null } }))), "delete"]];
  }
  if (k === "all") return [["随机播放", () => P.playShuffled(VM.rows()), "shuffle"]];
  return [];
});
n.act.forEach((b: ui.Button, i: number) => {
  ui.on(b, "activate", () => acts.peek()[i]?.[1]());
  bind(b, { class: () => (i === 0 && (!!VM.groupKind() || S.view().kind === "playlist") ? "accent-btn" : acts()[i]?.[2] === "delete" ? "btn danger" : "btn"), visible: () => !!acts()[i], text: () => acts()[i]?.[0] ?? "", icon: () => ICON[acts()[i]?.[2] ?? ""] || undefined });
});
ui.on(n.plAdd, "activate", () => pls.create());

// --- reactive wiring: the views follow the store; no manual reload ------------------------------------------------------------
// a group view always has a selected group
effect(() => {
  const gk = VM.groupKind(), g = VM.groups();
  if (gk && g.length && !VM.curGroup()) untrack(() => store.set({ view: { kind: gk, arg: g[0].key } }));
});

// --- theme: a variant switch; the stylesheet follows through tokens -----------------------------------------------------------
effect(() => {
  const d = S.dark();
  setVariant(d);
  n.root.set("class", "app-root " + (d ? "dark" : "light")); // hooks for themes: .dark .x / .light .x
  if (n.titlebar) dg.dg_titlebar_set_icon(n.titlebar.handle, d ? ICON.brandDark : ICON.brandLight);
  if (n.theme) n.theme.set({ icon: ICON[d ? "light-theme" : "dark-theme"] || undefined, tooltip: d ? "浅色模式" : "深色模式" });
});
export function toggleTheme() {
  cfg.dark = !S.dark.peek();
  store.set({ dark: cfg.dark });
  saveConfig();
}
if (n.theme) ui.on(n.theme, "activate", toggleTheme);
export function pickTheme(id: string) {
  if (id === S.themeId.peek()) return;
  cfg.theme = id;
  Themes.apply(id); // before the signal: chip classes changed ahead of the restyle keep their old look
  S.themeId.set(id);
  saveConfig();
}

// --- search ---------------------------------------------------------------------------------------------------------------
let searchT: ReturnType<typeof setTimeout> | null = null;
const goAll = () => S.view.peek().kind !== "all" && store.set({ view: { kind: "all", arg: null } });
function toggleLyrics() {
  if (S.view.peek().kind !== "now") (nowPage.setLyrics(true), store.set({ view: { kind: "now", arg: null } }));
  else nowPage.setLyrics(!nowPage.isShown());
}
const run = shortcuts.init({ searchNode: n.search, goAll, toggleLyrics });
// video surface: lives in the now page's content area (nowPage.area); fullscreen hides the
// app chrome so the page fills the window. player.ts drives show/hide per track.
video.create({ area: nowPage.area });
ui.on(n.search, "text_changed", () => {
  if (searchT !== null) clearTimeout(searchT);
  searchT = setTimeout(() => ((searchT = null), store.set({ search: ui.getText(n.search).trim() })), 60);
});

// the search is per page: leaving the page (or opening another playlist) clears the condition and the box
const pageOf = (v: { kind: string; arg: unknown }) => (v.kind === "playlist" ? "playlist|" + v.arg : v.kind);
let lastPage = pageOf(S.view.peek());
effect(() => {
  const page = pageOf(S.view());
  untrack(() => {
    if (page === lastPage) return;
    lastPage = page;
    if (searchT !== null) (clearTimeout(searchT), (searchT = null));
    if (ui.getText(n.search) !== "") ui.setText(n.search, "");
    if (S.search.peek() !== "") store.set({ search: "" });
  });
});

// --- adding folders: native dialog -------------------------------------------------------------------------------------------------
let pendingDialog = -1;
export function addFolder() {
    const start = cfg.folders.length ? cfg.folders[cfg.folders.length - 1] : "";
  const r = dg.dg_window_show_open_folder_dialog(window, 0, start && sys.isDir(start) ? start : "");
  if (r.status < 0) return console.log("native folder dialog unavailable: " + dg.dg_last_error());
  pendingDialog = r.out_request_id;
}
ui.on(n.addFolder, "activate", addFolder);
ui.on(window, "file_dialog", (e) => {
  if (e.x !== pendingDialog && pendingDialog !== -1) return;
  pendingDialog = -1;
  if (e.y === 2) { // the platform has no file-dialog backend (no xdg portal / zenity, e.g. WSL): type the path instead
    const start = cfg.folders.length ? cfg.folders[cfg.folders.length - 1] : "";
    return pls.prompt("添加文件夹：输入完整路径（也可直接把文件夹拖入窗口）", start, (path) => {
      const q = norm(path.trim());
      if (q && sys.isDir(q)) addLibraryFolder(q);
      else ui.setText(n.sub, "不是有效的文件夹：" + path);
    });
  }
  if (e.y !== K.DG_FILE_DIALOG_OK || e.item < 0) return;
  const t = dg.dg_event_get_text(app, e.item_key, 0);
  if (t.status >= 0) addLibraryFolder(t.text);
});
export function addLibraryFolder(p: string) {
  p = norm(p);
  if (!cfg.folders.includes(p)) L.setFolders([...cfg.folders, p]);
  else L.scan();
}

// --- drag and drop: folders join the library, audio/video files play ---------------------------------------------------------------
let dropped: string[] = [];
ui.on(window, "drop_begin", () => (dropped = []));
ui.on(window, "drop_file", (e) => {
  const t = dg.dg_event_get_text(app, e.item_key, 0);
  if (t.status >= 0) dropped.push(t.text.replace(/^file:\/\//, ""));
});
export function handleDrop(paths: string[]) {
  if (S.view.peek().kind === "plugins") { void plgPage.importFiles(paths); return; }
  const dirs = paths.filter((p) => sys.isDir(p));
  const files = paths.filter((p) => !sys.isDir(p) && (isAudio(p) || isVideo(p)));
  if (dirs.length) dirs.forEach(addLibraryFolder);
  else if (files.length) P.playList(files.map((f) => L.ensureTrack(norm(f))), 0);
}
ui.on(window, "drop_complete", () => handleDrop(dropped.splice(0)));

/** the one exit path: window closed, tray "退出" and (with its own variant below) signals / MPRIS quit */
let quitting = false;
function shutdown() {
  if (quitting) return;
  quitting = true;
  tray.destroy();
  media.cleanup();
  plugins.closeAll();
  P.flush();
  PD.flushPlaylists();
  saveConfig();
  ui.quit(0);
}
ui.on(window, "window_closed", shutdown);
tray.init({ quit: shutdown });
// clean shutdown on SIGTERM/SIGINT (stray processes would keep the MPRIS bus name)
(globalThis as any).__mmOnSignal = () => {
  if (quitting) return;
  quitting = true;
  media.cleanup();
  plugins.closeAll();
  P.flush();
  PD.flushPlaylists();
  saveConfig();
  ui.quit(0);
};

// --- startup -----------------------------------------------------------------------------------------------------------------------
P.init();
A.setMpvReady();
{
  const arg = cli.rest[0];
  if (arg && sys.isDir(norm(arg)) && !cfg.folders.includes(norm(arg))) S.folders.mutate((f) => f.push(norm(arg)));
}
L.loadCached();
L.warmSearch();
P.restore();
if (cfg.folders.length) L.scan();
plugins.start();
if (DEBUG) console.log("[dbg] diagnostics:\n" + A.diagnostics());
lyricsrc.watch(P.current, (t) => !!loadLyrics(t), (t) => (dropLyrics(t.path), VM.reloadLyrics()));
media.init({ raise: () => tray.showWindow(), quit: () => shutdown() });
