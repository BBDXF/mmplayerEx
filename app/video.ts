// Video overlay + fullscreen controls (video.ts): while a local video file plays, mpv's SW
// render pushes RGBA frames into an IMAGE node that sits in the page content area (behind
// the usual app chrome: sidebar / header / player bar). Normal-mode transport (play, seek,
// volume, mode ...) is the shared player bar at the bottom - this overlay adds only a title
// bar and a click-to-pause surface in windowed mode, and its own bottom control bar while
// in true fullscreen (dg_window_set_fullscreen).
//
// Layout: the overlay is a popup on the window root (out of flow, so it covers the app
// content). Windowed mode confines it to the content area (page bounds from the layout
// dump, sidebar/titlebar/playerbar excluded); true fullscreen lets it cover the whole
// window. Inside, the popup is a STACK: the frame image fills it and a second full-size
// column (bars) holds the title bar / status text / (fullscreen only) control bar - stack
// children all sit at (0,0), so the "overlay" comes from the image being 100%x100%
// underneath; left/top props need a kAbsolute parent, which a stack child never has.
//
// Frame loop: setInterval(33ms) -> mpv.renderVideoFrame({w,h}) -> image.setImageRGBA.
// Keyboard while shown (app-level chords replace shortcuts.ts's Space/Enter/Left/Right/Esc
// and are restored on hide): Space/Enter toggle pause, Left/Right seek +-10 s, Esc leaves
// fullscreen (keeps playing) or, in normal mode, does nothing (the shared player bar and
// page are still there; the overlay closes when the track changes/stops).
//
// EOF stale-frame fix: mpv stops pushing frames when a file ends, so the last frame would
// linger over the next track (or the black background); hide()/show() and every trackRev
// change blank the image with a 2x2 fully-transparent buffer instead.
import * as ui from "drawgui";
import { dg } from "drawgui";
import * as mpv from "mpv";
import { signal, effect } from "drawgui/reactive";
import { app, window, ICON, K, SYSTEM_FRAME } from "./ctx.js";
import { DEBUG, ext, fmt, VIDEO } from "./util.js";
import * as P from "./player.js";
import { pl } from "./player.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import { chordId } from "./shortcuts.js";
import type { Track } from "./model.js";

export const isVideoPath = (p: string) => VIDEO.has(ext(p));

// env-gated logging (MMPLAYER_LOG=1 or MMPLAYER_DEBUG); render errors and chord-bind
// failures are diagnostics and always print.
const LOG = ui.env("MMPLAYER_LOG") === "1" || DEBUG;
const log = (...a: unknown[]) => { if (LOG) console.log("[video]", ...a); };

// Fixed render size: mpv scales the video to it, image_fit=contain keeps the aspect.
const VW = 960;
const VH = 540;
const FRAME_MS = 33;
// mpv "rgb0" = RGBA straight alpha -> drawgui setImageRGBA format 2 (RGBA8888); 1 = BGRA8888.
const FMT_RGBA8888 = 2;

// Overlay-only action ids (>= DG_USER_ACTION_BASE 32800; shortcuts.ts lives at 32770+).
const A_HIDE = 32810;
const A_TOGGLE = 32811;
const A_BACK = 32812;
const A_FWD = 32813;

// Fallback geometry when the layout dump cannot be parsed (shell.tsx constants):
// sidebar 232, playerbar 88, titlebar = theme size.titlebar-height.
const SIDEBAR_W = 232;
const PLAYERBAR_H = 88;
const TITLEBAR_H = 36;

const MODE_ICON: Record<string, string> = { seq: "list", loop: "repeat", one: "repeat-one", shuffle: "shuffle" };
const ico = (name: string) => ICON[name] || undefined;

// 2x2 zeroed RGBA = fully transparent: setImageRGBA(this) blanks the frame node.
const BLANK = new ArrayBuffer(2 * 2 * 4);

/** The typed ui.<kind> factories model plain prop values only, but create()/Node.set bind
 * function-valued props natively (drawgui.js bind(): isReactive = fn && not onXxx), so the
 * reactive UI works imperatively - fx() just tells tsc the getters are deliberate. */
function fx<T>(props: Record<string, unknown>): T {
  return props as unknown as T;
}

interface Rect { x: number; y: number; w: number; h: number }
/** One node of dg_dump_layout_tree's JSON (type/bounds/parent_data/children; no class names). */
interface DumpNode {
  bounds?: { x?: number; y?: number; w?: number; h?: number };
  children?: DumpNode[];
}

export interface VideoUi {
  node: ui.Popup;
  image: ui.Image;
  show(t?: Track): void;
  hide(): void;
  shown(): boolean;
  toggleFullscreen(): void;
}

// Module singleton (created once in main.ts); player.ts calls show/hide through these and
// the shared player bar drives the fullscreen toggle / reads its state.
let ctrl: VideoUi | null = null;
export const show = (t?: Track) => ctrl?.show(t);
export const hide = () => ctrl?.hide();
const fsState = signal(false);
export const fullscreen = () => fsState();
export const toggleFullscreen = () => ctrl?.toggleFullscreen();

export function create(n: { root: ui.Node }): VideoUi {
  const fsSig = fsState; // mirror of DG_WINDOW_STATE_FULLSCREEN (events are the source of truth)
  const activeSig = signal(false); // a local video track is the current one (player show/hide)
  const visible = () => activeSig(); // overlay is shown only while the "now" page is current too
  let broken = false; // libmpv without the render API: log once, stop the loop
  let timer: ReturnType<typeof setInterval> | null = null;

  // Declared before the tree: the reactive binds run their getters immediately at create().
  const statusText = () =>
    S.loaded() ? (S.duration() > 0 && S.pos() >= S.duration() - 0.3 ? "播放结束" : "") : "加载中…";

  // --- tree: popup(stack) > [ image(100%), bars(100%, column) > [top, status, ctrl(fs only)] ] ---
  const node = ui.popup(n.root, {
    class: "video-overlay",
    direction: "stack",
    width: "100%",
    height: "100%",
    padding_l: 0,
    padding_r: 0,
    padding_t: 0,
    padding_b: 0,
    backgroundColor: "#000000",
    offset: 0,      // open(x, y) is the exact top-left: the default 4px gap would offset it
    dismiss: false, // outside-click and Esc stay ours (key_tap only eats Esc on dismissible popups)
  });
  const image = ui.image(node, { width: "100%", height: "100%", image_fit: "contain" });

  // The bars column floats over the image; a click on its empty space (the video itself)
  // toggles play/pause - buttons and sliders are deeper hit targets and win.
  const bars = ui.box(node, fx<ui.BoxProps>({
    width: "100%",
    height: "100%",
    direction: "column",
    onClick: () => P.togglePause(),
  }));

  // top bar: title + artist · album (always, over the video)
  const top = ui.box(bars, fx<ui.BoxProps>({
    class: "video-top video-bar",
    width: "100%",
    height: 64,
    direction: "row",
    align: "center",
    padding_l: 16,
    padding_r: 16,
    gap: 12,
  }));
  const titles = ui.box(top, fx<ui.BoxProps>({ grow: 1, direction: "column", gap: 2 }));
  ui.text(titles, fx<ui.TextProps>({ class: "video-title", width: "100%", text: () => VM.track()?.title ?? "" }));
  ui.text(titles, fx<ui.TextProps>({
    class: "video-sub",
    width: "100%",
    text: () => {
      const t = VM.track();
      return t ? `${t.artist || "未知歌手"} · ${t.album || "未知专辑"}` : "";
    },
  }));

  // centred status text (loading / ended); grow=1 centres it between the two bars. The box
  // must stay in the layout even while the text is empty: layout drops !visible children,
  // and losing the grow space would pull the fullscreen control bar up right under the top
  // bar. The text getter renders nothing while empty, so there is nothing to hide.
  // onClick mirrors the bars wrapper's: while this box is visible it is the hit target
  // over the video, and clicks do not bubble to ancestors.
  const status = ui.box(bars, fx<ui.BoxProps>({
    grow: 1,
    width: "100%",
    direction: "row",
    justify: "center",
    align: "center",
    onClick: () => P.togglePause(),
  }));
  ui.text(status, fx<ui.TextProps>({ class: "video-status", text: () => statusText() }));

  // fullscreen-only control bar: seek row + transport/volume/fullscreen (windowed mode
  // uses the shared player bar at the bottom of the app instead). visible() toggles.
  const ctrlBar = ui.box(bars, fx<ui.BoxProps>({
    class: "video-ctrl video-bar",
    width: "100%",
    height: 64,
    direction: "column",
    justify: "center",
    padding_l: 12,
    padding_r: 16,
    visible: () => fsSig(),
  }));
  const row = ui.box(ctrlBar, fx<ui.BoxProps>({ class: "video-row", width: "100%", direction: "row", align: "center", gap: 8 }));
  ui.text(row, fx<ui.TextProps>({ class: "video-time", width: 44, text_align: "right", text: () => fmt(S.pos()) }));
  ui.slider(row, fx<ui.SliderProps>({
    class: "video-seek",
    grow: 1,
    height: 22,
    min: 0,
    max: 1,
    step: 0.001,
    value: () => (S.duration() > 0 ? Math.min(1, S.pos() / S.duration()) : 0),
    onChange: (e: ui.ChangePayload) => P.seekFrac(e.value),
  }));
  ui.text(row, fx<ui.TextProps>({ class: "video-time", width: 44, text: () => (S.duration() > 0 ? fmt(S.duration()) : "0:00") }));
  ui.button(row, fx<ui.ButtonProps>({ class: "ghost video-btn", width: 36, height: 36, icon: ico("previous"), tooltip: "上一个", onActivate: () => P.prev() }));
  ui.button(row, fx<ui.ButtonProps>({
    class: "video-btn video-play",
    width: 44,
    height: 44,
    icon: () => ico(S.paused() || !S.loaded() ? "play" : "pause"),
    tooltip: () => (S.paused() || !S.loaded() ? "播放" : "暂停"),
    onActivate: () => P.togglePause(),
  }));
  ui.button(row, fx<ui.ButtonProps>({ class: "ghost video-btn", width: 36, height: 36, icon: ico("next"), tooltip: "下一个", onActivate: () => P.next() }));
  ui.button(row, fx<ui.ButtonProps>({
    class: () => "ghost video-btn" + (S.mode() === "seq" ? "" : " on"),
    width: 36,
    height: 36,
    icon: () => ico(MODE_ICON[S.mode()]),
    tooltip: () => P.MODE_NAME[S.mode()],
    onActivate: () => P.cycleMode(),
  }));
  ui.button(row, fx<ui.ButtonProps>({
    class: "ghost video-btn",
    width: 36,
    height: 36,
    icon: () => ico(S.muted() || S.volume() === 0 ? "mute" : "volume"),
    tooltip: () => (S.muted() ? "取消静音" : "静音"),
    onActivate: () => P.toggleMute(),
  }));
  ui.slider(row, fx<ui.SliderProps>({
    width: 84,
    height: 22,
    min: 0,
    max: 1,
    step: 0.01,
    value: () => (S.muted() ? 0 : S.volume() / 100),
    onChange: (e: ui.ChangePayload) => P.setVolume(e.value),
  }));
  ui.text(row, fx<ui.TextProps>({ class: "video-time", width: 40, text: () => Math.round(S.muted() ? 0 : S.volume()) + "%" }));
  ui.button(row, fx<ui.ButtonProps>({
    class: "ghost video-btn",
    width: 36,
    height: 36,
    icon: ico("full-screen-minimize"),
    tooltip: "退出全屏（Esc）",
    onActivate: () => toggleFs(),
  }));

  // --- geometry: content rect from the layout dump, constants fallback ---------------
  // Root children (add order): [titlebar?] [row] [playerbar] [backdrop?] [popup?] - the
  // content row is the first child big enough to be it (the 36/88 px strips are not; the
  // popup's modal backdrop and the popup itself are raised to the end). row > [sidebar,
  // main]; main > [page-head?] [page]; page bounds = the content rect. Bounds are absolute
  // (window-relative) and carry no class names, so navigation is structural.
  function dumpContent(): Rect | null {
    let s: string | null;
    try { s = dg.dg_dump_layout_tree(ui.unwrap(n.root)); } catch { return null; }
    if (!s) return null;
    let tree: DumpNode;
    try { tree = JSON.parse(s) as DumpNode; } catch { return null; }
    const wb = tree.bounds;
    if (!wb || !wb.w || !wb.h) return null;
    let rowN: DumpNode | undefined;
    for (const k of tree.children ?? []) {
      const b = k.bounds;
      if (b && b.w && b.h && b.w > wb.w * 0.3 && b.h > wb.h * 0.3) { rowN = k; break; }
    }
    if (!rowN) return null;
    const sized = (ks: DumpNode[]) => ks.filter((k) => k.bounds && k.bounds.w && k.bounds.h);
    const rk = sized(rowN.children ?? []);
    const main = rk.length >= 2 ? rk[rk.length - 1] : rk[0]; // [sidebar, main]
    if (!main || !main.bounds) return null;
    const mk = sized(main.children ?? []);
    const page = mk.length ? mk[mk.length - 1] : main; // [page-head?] [page]
    const b = page.bounds;
    if (!b || !b.w || !b.h || b.x == null || b.y == null) return null;
    if (b.x < 0 || b.y < 0 || b.x + b.w > wb.w + 2 || b.y + b.h > wb.h + 2) return null;
    // page has padding (shell.tsx: 32/32/16) -> the video area is the padded rect
    return { x: b.x, y: b.y, w: b.w, h: b.h };
  }

  function contentRect(): Rect {
    const d = dumpContent();
    if (d) return d;
    log("contentRect: layout dump unusable, falling back to constants");
    const sz = dg.dg_window_get_size(window);
    const W = sz.width > 0 ? sz.width : 1120;
    const H = sz.height > 0 ? sz.height : 720;
    const t = SYSTEM_FRAME ? 0 : TITLEBAR_H;
    return { x: SIDEBAR_W, y: t, w: Math.max(240, W - SIDEBAR_W), h: Math.max(160, H - t - PLAYERBAR_H) };
  }

  // Size + place the popup for the current mode. open(x, y) while already open just moves
  // the placement point; tick_popup (every dg_wait_events) re-places with the new size.
  // Guarded on `visible`: a WM-driven fullscreen/resize event must not open the popup
  // while it is hidden (show() sets `visible` before calling this).
  function applyGeometry() {
    if (!visible()) return;
    if (fsSig()) {
      node.set({ width: "100%", height: "100%" });
      node.open(0, 0);
    } else {
      const r = contentRect();
      node.set({ width: r.w, height: r.h });
      node.open(r.x, r.y);
    }
  }

  // --- fullscreen / chords -------------------------------------------------------------
  function toggleFs() {
    const r = dg.dg_window_set_fullscreen(window, fsSig() ? 0 : 1);
    if (r < 0) console.log("[video] dg_window_set_fullscreen failed: " + dg.dg_last_error());
  }
  // Esc: fullscreen -> leave fullscreen only (keep playing); windowed -> nothing (the
  // shared player bar and page remain; the overlay closes on track change / stop).
  function onEscape() {
    if (fsSig()) dg.dg_window_set_fullscreen(window, 0);
  }

  function addChord(chord: string, id: number) {
    const r = dg.dg_app_add_shortcut(app, chord, id);
    if (r < 0) console.log("[video] dg_app_add_shortcut(" + chord + ") failed: " + dg.dg_last_error());
  }
  // The overlay owns Space/Enter/Left/Right/Esc while shown; shortcuts.ts owns
  // Space/Left/Right again on hide (a chord rebind replaces the previous one).
  function bindChords() {
    addChord("Space", A_TOGGLE);
    addChord("Enter", A_TOGGLE);
    addChord("Left", A_BACK);
    addChord("Right", A_FWD);
    addChord("Escape", A_HIDE);
  }
  function restoreChords() {
    addChord("Space", chordId("Space"));
    addChord("Left", chordId("Left"));
    addChord("Right", chordId("Right"));
    dg.dg_app_remove_shortcut(app, "Enter");
    dg.dg_app_remove_shortcut(app, "Escape");
  }

  // --- frame loop -----------------------------------------------------------------------
  function clearFrame() { image.setImageRGBA(BLANK, 2, 2, 8, FMT_RGBA8888); }
  effect(() => { S.trackRev(); clearFrame(); }); // new track: blank until its first frame arrives

  function tick() {
    if (broken) return;
    let f: any;
    try {
      f = mpv.renderVideoFrame({ w: VW, h: VH });
    } catch (e) {
      broken = true;
      console.log("[video] renderVideoFrame failed: " + (e as Error).message);
      return;
    }
    if (!f) return;
    if (f.frame === false) {
      if (f.error) { broken = true; console.log("[video] renderVideoFrame error: " + f.error); }
      return; // no frame yet (decoder starting / audio-only track) or a hard render error
    }
    image.setImageRGBA(f.buf, f.w, f.h, f.w * 4, FMT_RGBA8888);
  }

  const v: VideoUi = {
    node,
    image,
    show(_t?: Track) {
      if (visible()) return; // video -> video switch: the loop keeps running, frames just flow
      activeSig.set(true);
      fsSig.set((dg.dg_window_get_state(window) & K.DG_WINDOW_STATE_FULLSCREEN) !== 0);
      bindChords();
      image.set("visible", true); // hide() blanks the frame node; restore it, or a video
      // reached after an audio track (prev/next back, EOF chain) would render frames into a
      // hidden node and show nothing.
      clearFrame();
      if (!timer) timer = setInterval(tick, FRAME_MS);
      log("show() node=" + node.handle + " fullscreen=" + fsSig());
    },
    hide() {
      if (!visible()) { log("hide() skipped (already hidden)"); return; }
      activeSig.set(false);
      if (fsSig()) toggleFs(); // closing the overlay must not leave the window fullscreen
      node.close();
      restoreChords();
      if (timer) { clearInterval(timer); timer = null; }
      image.set("visible", false);
      clearFrame();
      log("hide() done");
    },
    shown: () => visible(),
    toggleFullscreen: () => toggleFs(),
  };

  // --- events ---------------------------------------------------------------------------
  ui.on(window, "window_fullscreen_entered", () => { fsSig.set(true); applyGeometry(); log("fullscreen entered"); });
  ui.on(window, "window_fullscreen_left", () => { fsSig.set(false); applyGeometry(); log("fullscreen left"); });
  ui.on(window, "window_resized", () => { if (visible()) applyGeometry(); });
  // The overlay is the "now playing" view for a local video: open it only while a video
  // track is active AND the "now" page is current. On any other page the popup is closed
  // so browsing is unobstructed; the video (and the player bar) keep playing underneath.
  effect(() => {
    if (activeSig() && S.view().kind === "now") {
      applyGeometry();
    } else {
      node.close();
    }
  });
  // OPEN is dispatched after tick_popup's focus_first_in (the tick runs inside
  // dg_wait_events, the JS handler after it returns), so this clear wins.
  ui.on(node, "open", () => { dg.dg_window_clear_focus(window); });

  ui.on(null, "action", (e) => {
    if (!visible()) return;
    if (e.action_id === A_HIDE) onEscape();
    else if (e.action_id === A_TOGGLE) P.togglePause();
    else if (e.action_id === A_BACK) P.seekTo(Math.max(0, pl.pos - 10));
    else if (e.action_id === A_FWD) P.seekTo(pl.duration > 0 ? Math.min(pl.duration - 0.5, pl.pos + 10) : pl.pos + 10);
  });

  ctrl = v;
  return v;
}
