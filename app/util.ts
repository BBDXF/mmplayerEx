// Small shared helpers: paths, formatting, environment flags.
import * as ui from "drawgui";
import * as sys from "sys";

export const DEBUG = !!ui.env("MMPLAYER_DEBUG") && ui.env("MMPLAYER_DEBUG") !== "0";
export const dbg = (m: string) => DEBUG && console.log("[dbg] " + m);
// Key-event log switch, independent of DEBUG: MMPLAYER_LOG=1 turns on lifecycle tracing
// (player end-file/onEnded, video overlay show/hide ...). `dbg` stays the verbose debug tap.
export const LOG = !!ui.env("MMPLAYER_LOG") && ui.env("MMPLAYER_LOG") !== "0";
export const log = (m: string) => LOG && console.log("[log] " + m);
export const IS_WIN = ui.env("OS") === "Windows_NT";
export const AUDIO = new Set(["mp3", "flac", "ogg", "oga", "opus", "m4a", "aac", "wav", "ape", "wv", "mka", "wma", "aiff", "aif", "mp4"]);
// Video containers played through the fullscreen overlay (video.ts). mp4/m4v can also be
// audio-only; the library scan accepts the union of both sets, so a video file is never
// filtered out just because its extension is not an audio one.
export const VIDEO = new Set(["mp4", "mkv", "webm", "avi", "mov", "ts", "flv", "m4v"]);

export const norm = (p: string) => {
  p = p.replace(/\\/g, "/").replace(/\/+/g, "/");
  return p.length > 1 && !/^[A-Za-z]:\/$/.test(p) ? p.replace(/\/$/, "") : p;
};
export const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const ext = (n: string) => (n.includes(".") ? n.split(".").pop()!.toLowerCase() : "");
export const stem = (n: string) => (n.includes(".") ? n.slice(0, n.lastIndexOf(".")) : n);
export const isAudio = (n: string) => AUDIO.has(ext(n));
export const isVideo = (n: string) => VIDEO.has(ext(n));
export const home = () => norm(sys.getenv("HOME") ?? sys.getenv("USERPROFILE") ?? "/");
export function parentOf(p: string) {
  p = norm(p);
  if (p === "/" || /^[A-Za-z]:\/?$/.test(p)) return p;
  const i = p.lastIndexOf("/");
  if (i <= 0) return p.startsWith("/") ? "/" : p;
  const up = p.slice(0, i);
  return /^[A-Za-z]:$/.test(up) ? up + "/" : up;
}
export const join = (d: string, n: string) => (d.endsWith("/") ? d + n : d + "/" + n);

export const fmt = (s: number) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
};
export const fmtLong = (s: number) => {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h} 小时 ${m} 分钟` : `${m} 分钟`;
};
// natural, case-insensitive compare that is cheap enough for 5000+ rows
export const cmp = (a: string | undefined | null, b: string | undefined | null) => {
  a = (a ?? "").toLowerCase();
  b = (b ?? "").toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
};
export const debounce = <A extends unknown[]>(fn: (...a: A) => void, ms: number) => {
  let t: ReturnType<typeof setTimeout> | null = null;
  const f = (...a: A) => {
    if (t !== null) clearTimeout(t);
    t = setTimeout(() => ((t = null), fn(...a)), ms);
  };
  f.flush = () => {
    if (t !== null) {
      clearTimeout(t);
      t = null;
      (fn as () => void)();
    }
  };
  return f;
};
export function shuffleInPlace<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
