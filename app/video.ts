// Video surface + fullscreen controls (video.ts): while a local video file plays, mpv's SW
// render pushes RGBA frames into an IMAGE node that sits in the "now playing" page's
// content area (now.tsx), alongside the audio cover/lyrics. Normal-mode transport (play,
// seek, volume, mode ...) is the shared player bar at the bottom - the surface itself is
// only the frame plus a click-to-pause hit area; in true fullscreen
// (dg_window_set_fullscreen) it covers the whole window and shows its own control bar.
//
// Frame loop: setInterval(33ms) -> mpv.renderVideoFrame({w,h}) -> image.setImageRGBA.
// Keyboard while a video is current (app-level chords replace shortcuts.ts's
// Space/Enter/Left/Right/Esc and are restored on hide): Space/Enter toggle pause,
// Left/Right seek +-10 s, Esc leaves fullscreen (keeps playing) or, in windowed mode,
// does nothing (the player bar and page stay; the surface hides on track change/stop).
//
// EOF stale-frame fix: mpv stops pushing frames when a file ends, so the last frame would
// linger over the next track; hide() and every trackRev change blank the image with a
// 2x2 fully-transparent buffer instead.
import * as ui from "drawgui";
import { dg } from "drawgui";
import * as mpv from "mpv";
import { signal, effect } from "drawgui/reactive";
import { app, window, ICON, K } from "./ctx.js";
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

export interface VideoUi {
  /** the surface node (always a child of the window root; it leaves the layout flow) */
  node: ui.Box;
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

/** a box in the page content area that the surface must cover (now.tsx) */
export interface VideoHost { root: ui.Node; area: ui.Node }

export function create(host: VideoHost): VideoUi {
  const fsSig = fsState; // mirror of DG_WINDOW_STATE_FULLSCREEN (events are the source of truth)
  const activeSig = signal(false); // a local video track is the current one (player show/hide)
  // visible (and running) only while a video track is active AND the "now" page is current:
  // the player bar keeps playing underneath on other pages.
  const visible = () => activeSig() && S.view().kind === "now";
  let broken = false; // libmpv without the render API: log once, stop the loop
  let timer: ReturnType<typeof setInterval> | null = null;

  const statusText = () =>
    S.loaded() ? (S.duration() > 0 && S.pos() >= S.duration() - 0.3 ? "播放结束" : "") : "加载中…";

  // --- tree: surface(stack) > [ image(100%), bars(100%, column) > [top, status, ctrl] ] ---
  // The surface is a child of the page content box (now.tsx passes the area as `host.area`),
  // NOT a popup: it is in normal layout flow, so no geometry dump / placement at all.
  // Windowed: the now page shows ONLY the surface (the header/page slot stays), so the
  // video takes the whole content area; the shared player bar stays at the bottom.
  // Fullscreen: it is moved (dg_node_insert_before keeps identity) to the window root as
  // the last child and covers the whole window; the bottom control bar appears.
  const pageArea = host.area;
  let mountedOn: "page" | "root" = "page";
  // dg_node_insert_before moves a live node, keeping its identity/state: the same image and
  // buttons survive the trip to the root and back.
  function mount(where: "page" | "root") {
    if (mountedOn === where) return;
    mountedOn = where;
    try {
      const parent = where === "root" ? ui.unwrap(host.root) : ui.unwrap(pageArea);
      dg.dg_node_insert_before(parent, node.handle, null); // appended: last child (above the app chrome in fullscreen)
    } catch (e) { log("reparent failed: " + (e as Error).message); }
  }
  const node = ui.box(pageArea, fx<ui.BoxProps>({
    class: "video-surface",
    direction: "stack",
    width: "100%",
    height: "100%",
    shrink: 1,
    min_width: 0,
    min_height: 0,
    padding_l: 0,
    padding_r: 0,
    padding_t: 0,
    padding_b: 0,
    backgroundColor: "#000000",
    visible: () => visible(),
  }));
  const image = ui.image(node, { width: "100%", height: "100%", image_fit: "contain" });

  // The bars column floats over the image; a click on its empty space (the video itself)
  // toggles play/pause - buttons and sliders are deeper hit targets and win.
  const bars = ui.box(node, fx<ui.BoxProps>({
    width: "100%",
    height: "100%",
    direction: "column",
    onClick: () => P.togglePause(),
  }));

  // top bar: title + artist · album (fullscreen only; windowed mode has the page header
  // and the shared player bar)
  const top = ui.box(bars, fx<ui.BoxProps>({
    class: "video-top video-bar",
    width: "100%",
    height: 64,
    direction: "row",
    align: "center",
    padding_l: 16,
    padding_r: 16,
    gap: 12,
    visible: () => fsSig(),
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

  // spacer + centred status text (loading / ended). The spacer must stay in the layout even
  // while the text is empty: layout drops !visible children, and losing the grow space
  // would pull the fullscreen control bar up right under the top bar.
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

  // --- fullscreen / chords -------------------------------------------------------------
  function toggleFs() {
    const r = dg.dg_window_set_fullscreen(window, fsSig() ? 0 : 1);
    if (r < 0) console.log("[video] dg_window_set_fullscreen failed: " + dg.dg_last_error());
  }
  function onEscape() {
    if (fsSig()) dg.dg_window_set_fullscreen(window, 0);
  }

  function addChord(chord: string, id: number) {
    const r = dg.dg_app_add_shortcut(app, chord, id);
    if (r < 0) console.log("[video] dg_app_add_shortcut(" + chord + ") failed: " + dg.dg_last_error());
  }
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
      if (fsSig()) toggleFs(); // closing the surface must not leave the window fullscreen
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
  ui.on(window, "window_fullscreen_entered", () => { fsSig.set(true); log("fullscreen entered"); });
  ui.on(window, "window_fullscreen_left", () => { fsSig.set(false); log("fullscreen left"); });
  // A local video is "the now playing view": visible only while a video track is active
  // AND the "now" page is current (other pages hide it; the player bar keeps playing).
  // Fullscreen moves the node to the window root (last child: covers the whole window);
  // leaving fullscreen (or hiding) moves it back into the now page's content area.
  effect(() => {
    const fs = fsSig(), shown = visible();
    if (!shown) { if (mountedOn === "root") mount("page"); return; }
    mount(fs ? "root" : "page");
  });

  ctrl = v;
  return v;
}
