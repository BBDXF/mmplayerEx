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
// Render backend - GL texture vs SW frames: mod_mpv can switch mpv's render API to
// MPV_RENDER_API_TYPE_OPENGL; frames are drawn into a GL texture mod_mpv owns and JS
// hands the texture name to dg_node_set_image_gl_texture() (drawgui ABI 0.47) - no
// per-frame CPU copy. The videoRenderer setting (config.json / env MMPLAYER_VIDEO_
// RENDERER) decides: auto|gpu try GL once the first frame has been displayed - the switch
// cycles the video track, so it waits for playback to be past loadfile/VO init instead of
// landing mid-loadfile - and the window reports a GL renderer with a GL context current on
// the UI thread, cpu stays SW. ANY GL failure (CPU presenter,
// create/render/push error, RENDERER_CHANGED degrade) falls back to SW permanently
// for the session - one log line, mpv re-selects the video track (playback position
// preserved, audio never stops); a setting change clears the latch.
//
// EOF stale-frame fix: mpv stops pushing frames when a file ends, so the last frame would
// linger over the next track; hide() and every trackRev change blank the image with a
// 2x2 fully-transparent buffer instead.
import * as ui from "drawgui";
import { dg } from "drawgui";
import * as mpv from "mpv";
import { signal, effect, untrack } from "drawgui/reactive";
import { app, window, ICON, K } from "./ctx.js";
import { DEBUG, ext, fmt, VIDEO } from "./util.js";
import { videoRendererMode } from "./config.js";
import * as P from "./player.js";
import * as Q from "./quality.js";
import * as Swap from "./swap.js";
import { pl } from "./player.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import { chordId } from "./shortcuts.js";
import type { Track } from "./model.js";

export const isVideoPath = (p: string) => VIDEO.has(ext(p));
/** a track shows the video surface: local video file, or an online item of a video plugin */
export const isVideoTrack = (t: Track | null | undefined): boolean => {
  if (!t) return false;
  if (t.online) return S.plugins().find((p) => p.id === t.online!.plugin)?.type === "video";
  return isVideoPath(t.path);
};

// env-gated logging (MMPLAYER_LOG=1 or MMPLAYER_DEBUG); render errors and chord-bind
// failures are diagnostics and always print.
const LOG = ui.env("MMPLAYER_LOG") === "1" || DEBUG;
const log = (...a: unknown[]) => { if (LOG) console.log("[video]", ...a); };

// Fallback render size (normally the surface's own size, see renderSize()).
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

// --- render backend state (GL texture path vs SW frame push; see header) ----------------------
export type Backend = "sw" | "gl";
/** the active mpv render backend + the reason a GL attempt fell back to SW
 * (settings row / about.ts read these; the frame loop in create() drives them) */
export const backendSig = signal<Backend>("sw");
export const fbReasonSig = signal("");
/** the hwdec mode feeding the GL context (mpv "hwdec-current", human form - queried
 * once on the first GL frame; "" = not known yet; about.ts reads it) */
export const hwdecSig = signal("");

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
export interface VideoHost { area: ui.Node }

export function create(host: VideoHost): VideoUi {
  const fsSig = fsState; // mirror of DG_WINDOW_STATE_FULLSCREEN (events are the source of truth)
  const activeSig = signal(false); // a local video track is the current one (player show/hide)
  // Visible only while a video track is active AND the "now" page is current: the player bar
  // keeps playing underneath on other pages. Fullscreen keeps the surface here (shell.tsx
  // hides the app chrome so the now page, and this surface with it, fills the whole window).
  const visible = () => activeSig() && S.view().kind === "now";
  let broken = false; // libmpv without the render API: log once, stop the loop
  let timer: ReturnType<typeof setInterval> | null = null;

  // --- GL texture backend vs SW frame push (see header) ------------------------------------
  // backendSig IS the state (a local mirror would go stale across closures / trip tsc's
  // narrowing); the signals also feed the settings row + about diagnostics.
  let fbLatched = false; // a GL attempt failed: permanent SW for the session (a setting change clears it)
  let modeAt = videoRendererMode(); // setting value modeAt was last evaluated with
  let sawFrame = false; // a frame was displayed at least once: the GL switch waits for it (tick())
  let glFrameLogged = false; // the first frame of the active GL activation was logged

  // GL -> SW. clearFrame() runs FIRST so drawgui releases the borrowed GL texture slot
  // (its release callback) before mod_mpv deletes the texture on the switch; then
  // setRenderBackend("sw") frees the GL context and re-selects the video track (mpv
  // keeps the position; audio never stopped). Idempotent / no-op-safe when the GL
  // context was never created (probe failures): mod_mpv answers {ok:true, backend:"sw"}.
  function toSw(why: string, latch = true) {
    console.log("[video] video render: SW fallback - " + why);
    fbReasonSig.set(why);
    hwdecSig.set("");  // the GL context (and its hwdec query) is gone
    if (latch) fbLatched = true;
    clearFrame();
    try { mpv.setRenderBackend("sw"); } catch (e) { log("setRenderBackend(sw) threw: " + (e as Error).message); }
    backendSig.set("sw");
  }

  // One GL attempt, from tick() while the setting allows GL and nothing is latched:
  // window renderer GL? -> GL context current on this thread? -> mpv.setRenderBackend("gl").
  function tryGl() {
    const gi = dg.dg_window_gl_info(window);
    if (gi.status !== 0 || gi.out.backend !== K.DG_GL_BACKEND_GL) {
      // CPU presenter (SDL dummy / no GL, or degraded): GL is impossible -> permanent SW.
      toSw("window renderer is CPU" + (gi.status !== 0 ? " (dg_window_gl_info " + gi.status + ")" : ""));
      return;
    }
    // No current GL context yet (window not presented since startup): retry next tick -
    // a null probe is "not ready", not a failure (mpv's GL create needs a current context).
    if (dg.dg_gl_get_proc_address("glGetString") === null) return;
    let r: ReturnType<typeof mpv.setRenderBackend>;
    try { r = mpv.setRenderBackend("gl"); } catch (e) { toSw("setRenderBackend: " + (e as Error).message); return; }
    if (!r.ok) { toSw(r.error ?? "setRenderBackend(gl) failed"); return; }
    backendSig.set("gl");
    glFrameLogged = false;
    log("GL render backend active");
  }

  const statusText = () =>
    S.loaded() ? (S.duration() > 0 && S.pos() >= S.duration() - 0.3 ? "播放结束" : "") : "加载中…";

  // --- tree: surface(stack) > [ image(100%), bars(100%, column) > [top, status, ctrl] ] ---
  // The surface is a normal flow child of the now page's content area (now.tsx passes the
  // area as `host.area`): 100% x 100%, so it always covers the content area - sidebar on the
  // left, page header above, player bar below.
  // Fullscreen does NOT move the node (the window root is a column whose other children fill
  // it; a reparented node would be crowded by/over the app chrome). Instead the app chrome
  // is hidden while fullscreen (shell.tsx `chromeHidden`): titlebar, sidebar, page header and
  // player bar collapse, the page area grows to the whole window and the surface with it.
  // toggleFs() switches to the "now" page first, so fullscreen entered from any other page
  // still has the surface on screen.
  const pageArea = host.area;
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
  const qBtn = ui.button(row, fx<ui.ButtonProps>({
    class: "ghost video-btn",
    width: 36,
    height: 36,
    icon: ico("quality"),
    tooltip: "选择画质（立即生效）",
    visible: () => P.canQuality(VM.track()),
    onActivate: () => openQ(qBtn),
  }));
  const openQ = Q.create(() => row);
  const sBtn = ui.button(row, fx<ui.ButtonProps>({
    class: "ghost video-btn",
    width: 36,
    height: 36,
    icon: ico("swap"),
    tooltip: "换源（在其他插件 / 来源找同名，仅换这一次播放）",
    visible: () => !!VM.track()?.online,
    onActivate: () => { const t = VM.track(); if (t) openS(t, sBtn); },
  }));
  const openS = Swap.create(() => row);
  const lBtn = ui.button(row, fx<ui.ButtonProps>({
    class: "ghost video-btn",
    width: 36,
    height: 36,
    icon: ico("lines"),
    tooltip: "线路（切换后在当前位置重新加载）",
    visible: () => P.canLines(VM.track()),
    onActivate: () => openL(lBtn),
  }));
  const openL = Q.createLines(() => row);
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
    // entering fullscreen only makes sense with the now page shown: the surface lives in
    // the now page's flow (shell.tsx hides the chrome, the page then fills the window), so
    // from any other page the fullscreen button switches to "now" first.
    if (!fsSig() && S.view.peek().kind !== "now") S.set({ view: { kind: "now", arg: null } });
    const r = dg.dg_window_set_fullscreen(window, fsSig() ? 0 : 1);
    if (r < 0) console.log("[video] dg_window_set_fullscreen failed: " + dg.dg_last_error());
  }
  // action ids for the video chords (>= DG_USER_ACTION_BASE, not in shortcuts.ts byId)
  ui.on(null, "action", (e) => {
    const a = (e as any).action_id;
    if (a === A_TOGGLE) P.togglePause();
    else if (a === A_BACK) P.seekTo(Math.max(0, S.pos() - 10));
    else if (a === A_FWD) P.seekTo(S.duration() > 0 ? Math.min(S.duration() - 0.5, S.pos() + 10) : S.pos() + 10);
    else if (a === A_HIDE) { if (fsSig()) dg.dg_window_set_fullscreen(window, 0); }
  });
  // safety net: if the window is no longer fullscreen (a WM-side exit that skipped the
  // events), the chrome comes back; depth 1 = ignore a resize during the transition itself
  let resizes = 0;
  ui.on(window, "window_resized", () => {
    if (!fsSig() || ++resizes < 2) return;
    if ((dg.dg_window_get_state(window) & K.DG_WINDOW_STATE_FULLSCREEN) === 0) fsSig.set(false);
  });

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

  // audio tracks can go fullscreen too (cover + lyrics fill the window, no controls): the video
  // chords are not bound then, so Esc is bound just for the duration of the fullscreen
  effect(() => {
    const fs = fsSig();
    untrack(() => {
      if (visible()) return; // the video surface owns the chords while shown
      if (fs) addChord("Escape", A_HIDE);
      else dg.dg_app_remove_shortcut(app, "Escape");
    });
  });

  // --- frame loop -----------------------------------------------------------------------
  function clearFrame() { image.setImageRGBA(BLANK, 2, 2, 8, FMT_RGBA8888); }
  effect(() => { S.trackRev(); clearFrame(); }); // new track: blank until its first frame arrives

  // render at the surface's on-screen size (mpv scales/letterboxes into it), capped at 1080p
  function renderSize(): { w: number; h: number } {
    try {
      const r: any = dg.dg_node_get_rect(node.handle);
      if (r && r.status === 0 && r.w > 0 && r.h > 0) {
        const k = Math.min(1, 1920 / r.w, 1080 / r.h);
        return { w: Math.max(2, Math.round(r.w * k) & ~1), h: Math.max(2, Math.round(r.h * k) & ~1) };
      }
    } catch { /* fall through */ }
    return { w: VW, h: VH };
  }

  function tickSw() {
    let f: any;
    try {
      f = mpv.renderVideoFrame(renderSize());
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
    sawFrame = true;
  }

  function tickGl() {
    let f: any;
    try {
      f = mpv.renderVideoFrameGL(renderSize());
    } catch (e) {
      toSw("renderVideoFrameGL: " + (e as Error).message);
      return;
    }
    if (!f) return;
    if (f.frame === false) {
      if (f.error) toSw("renderVideoFrameGL: " + f.error);
      return; // no new frame: the texture keeps the last one, nothing to re-push
    }
    // Hand the texture to drawgui (it borrows it; mod_mpv owns deletion) - re-pushing the
    // same id re-wraps cheaply. TOP_LEFT: without FLIP_Y mpv renders "normally" (first memory row = top of the picture; FLIP_Y is for the default framebuffer).
    const r = dg.dg_node_set_image_gl_texture(node.handle, f.tex, f.w, f.h, K.DG_GL_ORIGIN_TOP_LEFT);
    if (r < 0) toSw("dg_node_set_image_gl_texture: " + dg.dg_last_error());
    else if (!glFrameLogged) {
      glFrameLogged = true;
      log("GL frame " + f.w + "x" + f.h + " pushed"); // frame-flow proof for the GL path
      // One line: the decode path feeding this GL context (hwdec-current is final by
      // now - the frame just rendered went through the re-selected decoder).
      const m = mpv.hwdecMode();
      hwdecSig.set(m.label);
      log("hwdec: " + m.label);
    }
  }

  function tick() {
    if (broken) return;
    // setting changed while running: clear the fallback latch; "cpu" demotes an active
    // GL path right away (auto/gpu retry GL on the next tick)
    const m = videoRendererMode();
    if (m !== modeAt) {
      modeAt = m;
      fbLatched = false;
      fbReasonSig.set("");
      if (m === "cpu" && backendSig() === "gl") { toSw("videoRenderer=cpu", false); return; }
    }
    if (backendSig() === "gl") { tickGl(); return; }
    // GL attempt: gated on the first displayed frame - the switch cycles the video track
    // (set vid no/auto), and on the first GL-capable tick that would land mid-loadfile
    // (track selection, per-file options, the first audio open all in flight); after the
    // first frame the re-select runs against settled playback (one SW frame in between).
    if (m !== "cpu" && !fbLatched && sawFrame) {
      tryGl();
      if (backendSig() === "gl") { tickGl(); return; } // GL just came up: first frame (if any) this tick
    }
    tickSw();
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
  ui.on(window, "window_fullscreen_entered", () => fsSig.set(true));
  ui.on(window, "window_fullscreen_left", () => fsSig.set(false));
  // GL -> CPU degrade mid-playback: the image node went BLANK and its texture slot was
  // released; fall back to SW frames permanently (same path as a render error). A GL ->
  // GL / SW -> GL change needs nothing here (tryGl() polls dg_window_gl_info() anyway).
  ui.on(window, "renderer_changed", () => {
    if (backendSig() === "gl") toSw("renderer changed to CPU");
    else log("renderer_changed while on SW (ignored)");
  });

  ctrl = v;
  return v;
}
