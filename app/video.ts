// Fullscreen video overlay (MVP): while a local video file plays, mpv's SW render
// pushes RGBA frames into an IMAGE node that covers the whole window. Frame loop:
// setInterval(33ms) -> mpv.renderVideoFrame({w,h}) -> image.setImageRGBA(buf,w,h,stride,fmt).
// Controls while shown (app-level shortcuts; Space/Left/Right replace shortcuts.ts's
// chords while the overlay is up and are restored on hide): Space/Enter toggle pause,
// Left/Right seek +-10 s, Esc exits fullscreen.
import * as ui from "drawgui";
import { dg } from "drawgui";
import * as mpv from "mpv";
import { app } from "./ctx.js";
import { ext } from "./util.js";
import * as P from "./player.js";
import { pl } from "./player.js";
import { chordId } from "./shortcuts.js";
import type { Track } from "./model.js";

const VIDEO_EXT = new Set(["mp4", "mkv", "webm", "avi", "mov", "ts", "flv", "m4v"]);
export const isVideoPath = (p: string) => VIDEO_EXT.has(ext(p));

// Fixed render size: mpv scales the video to it, image_fit=contain keeps the aspect.
const VW = 960;
const VH = 540;
const FRAME_MS = 33;
// mpv "rgb0" = RGBA straight alpha -> drawgui setImageRGBA format 2 (RGBA8888); 1 = BGRA8888.
const FMT_RGBA8888 = 2;

// Overlay-only action ids (>= DG_USER_ACTION_BASE).
const A_HIDE = 32810;
const A_TOGGLE = 32811;
const A_BACK = 32812;
const A_FWD = 32813;

export interface VideoUi {
  node: ui.Popup;
  image: ui.Image;
  show(t?: Track): void;
  hide(): void;
  shown(): boolean;
}

// Module singleton (created once in main.ts); player.ts calls show/hide through these.
let ctrl: VideoUi | null = null;
export const show = (t?: Track) => ctrl?.show(t);
export const hide = () => ctrl?.hide();

export function create(n: { root: ui.Node }): VideoUi {
  // Full-window popup on the window's overlay layer. The root is a column flex,
  // so a plain appended box would sit BELOW the app content and overflow; a
  // popup hangs out of flow instead, and with no anchor it centres in the
  // window - at 100% x 100% that is (0,0), i.e. the whole window. dismiss:false
  // keeps Esc ours (the popup's Esc-to-close key tap only fires on dismissible
  // popups). Opaque black BOX + IMAGE child (contain fit) on top.
  const node = ui.popup(n.root, {
    width: "100%",
    height: "100%",
    padding_l: 0,
    padding_r: 0,
    padding_t: 0,
    padding_b: 0,
    backgroundColor: "#000000",
    dismiss: false,
  });
  const image = ui.image(node, { width: "100%", height: "100%", image_fit: "contain" });

  let timer: ReturnType<typeof setInterval> | null = null;
  let visible = false;
  let broken = false; // libmpv without the render API: log once, stop the loop

  function tick() {
    if (broken) return;
    let f: any;
    try {
      f = mpv.renderVideoFrame({ w: VW, h: VH });
    } catch (e) {
      broken = true;
      console.log("video overlay: renderVideoFrame failed: " + (e as Error).message);
      return;
    }
    if (!f) return;
    if (f.frame === false) {
      if (f.error) { broken = true; console.log("video overlay: renderVideoFrame error: " + f.error); }
      return; // no frame yet (decoder starting / audio-only track) or a hard render error
    }
    image.setImageRGBA(f.buf, f.w, f.h, f.w * 4, FMT_RGBA8888);
  }

  // The overlay owns Space/Left/Right/Esc/Enter while shown; shortcuts.ts owns
  // Space/Left/Right again on hide (a chord rebind replaces the previous one).
  function bindChords() {
    dg.dg_app_add_shortcut(app, "Space", A_TOGGLE);
    dg.dg_app_add_shortcut(app, "Enter", A_TOGGLE);
    dg.dg_app_add_shortcut(app, "Left", A_BACK);
    dg.dg_app_add_shortcut(app, "Right", A_FWD);
    dg.dg_app_add_shortcut(app, "Esc", A_HIDE);
  }
  function restoreChords() {
    dg.dg_app_add_shortcut(app, "Space", chordId("Space"));
    dg.dg_app_add_shortcut(app, "Left", chordId("Left"));
    dg.dg_app_add_shortcut(app, "Right", chordId("Right"));
    dg.dg_app_remove_shortcut(app, "Enter");
    dg.dg_app_remove_shortcut(app, "Esc");
  }

  const v: VideoUi = {
    node,
    image,
    show(_t?: Track) {
      if (visible) return; // video -> video switch: the loop keeps running, frames just flow
      visible = true;
      node.open(); // overlay layer, centred -> (0,0) at 100% x 100%; open() shows it
      bindChords();
      if (!timer) timer = setInterval(tick, FRAME_MS);
    },
    hide() {
      if (!visible) return;
      visible = false;
      node.close();
      restoreChords();
      if (timer) { clearInterval(timer); timer = null; }
    },
    shown: () => visible,
  };

  ui.on(null, "action", (e) => {
    if (!visible) return;
    if (e.action_id === A_HIDE) v.hide();
    else if (e.action_id === A_TOGGLE) P.togglePause();
    else if (e.action_id === A_BACK) P.seekTo(Math.max(0, pl.pos - 10));
    else if (e.action_id === A_FWD) P.seekTo(pl.duration > 0 ? Math.min(pl.duration - 0.5, pl.pos + 10) : pl.pos + 10);
  });

  ctrl = v;
  return v;
}