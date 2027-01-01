// About / diagnostics data (UI-free): component versions read at runtime, and the plain-text report for "复制诊断信息".
import * as sys from "sys";
import * as mpv from "mpv";
import { dg } from "drawgui";
import { VERSION } from "./version.js";
import { IS_WIN } from "./util.js";
import { cfg, dataDirInfo, exeDir, videoRendererMode } from "./config.js";
import { fontInfo } from "./ctx.js";
import * as S from "./store.js";
import * as tray from "./tray.js";
import * as V from "./video.js";

export const PROJECT_URL = "https://github.com/BBDXF/mmplayer";
/** plugin spec (audio / video / lyrics) and runnable examples, maintained in the plugin repository */
export const PLUGIN_SPEC_URL = "https://github.com/BBDXF/mmplayer-plugins/blob/main/PLUGIN-SPEC.md";
export const PLUGIN_EXAMPLES_URL = "https://github.com/BBDXF/mmplayer-plugins/tree/main/examples";
export { VERSION };

const safe = <T,>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

let mpvReady = false;
/** call once libmpv is created (P.init) */
export const setMpvReady = () => { mpvReady = true; };

/** component versions that are available (never throws) */
export function components(): [string, string][] {
  const out: [string, string][] = [];
  const abi = safe(() => dg.dg_abi_version());
  if (abi !== undefined) out.push(["drawgui ABI", String(abi)]);
  const mv = !mpvReady ? undefined : str(safe(() => mpv.getProperty("mpv-version")));
  if (mv) out.push(["libmpv", mv.replace(/^mpv\s+/, "")]);
  const fv = !mpvReady ? undefined : str(safe(() => mpv.getProperty("ffmpeg-version")));
  if (fv) out.push(["FFmpeg", fv]);
  return out;
}

/** licences folder next to the exe (Linux package: ../LICENSES, Windows: LICENSE[S] beside the exe), or "" */
export function licensesPath(): string {
  const e = exeDir();
  for (const p of [e + "/../LICENSES", e + "/LICENSES", e + "/LICENSE", e + "/licenses"]) if (safe(() => sys.exists(p))) return p;
  return "";
}

function proxyMode(): string {
  const c = typeof cfg.proxy === "string" ? cfg.proxy.trim() : "";
  const mode = c === "none" ? "config: none (direct)" : c ? "config: explicit" : sys.getenv("MMPLAYER_PROXY") ? "env MMPLAYER_PROXY" : "system/none";
  const hp = (safe(() => sys.proxyFor("https://example.com")) ?? "").replace(/^[a-z0-9+.-]+:\/\//i, "").replace(/^[^@/]*@/, "").split("/")[0];
  return mode + (hp ? ", " + hp : ", no proxy in effect");
}

export function diagnostics(): string {
  const pl = S.plugins.peek();
  const l = [
    "mmplayer " + VERSION,
    "OS: " + (IS_WIN ? "Windows" : "Linux/Unix") + " " + (safe(() => sys.getenv("PROCESSOR_ARCHITECTURE") ?? sys.getenv("HOSTTYPE")) ?? "?"),
    ...components().map(([k, v]) => k + ": " + v),
    "Font: " + fontInfo.pref + (fontInfo.ok ? "" : " (unavailable, OS default used)"),
    "Proxy: " + proxyMode(),
    "Theme: " + S.themeId() + " (" + (S.dark() ? "dark" : "light") + ")",
    "Video: renderer=" + videoRendererMode() + ", path=" + (V.backendSig() === "gl" ? "GL texture" : "SW frames") +
      (V.hwdecSig() ? ", hwdec=" + V.hwdecSig() : "") +
      (V.fbReasonSig() ? " (fallback: " + V.fbReasonSig() + ")" : ""),
    "Data dir mode: " + dataDirInfo.mode + (dataDirInfo.reason ? " (fallback)" : ""),
    "Tray: " + (tray.available() ? "available" : "unavailable") + ", closeToTray=" + (tray.closeOn() ? "on" : "off"),
    "Plugins: " + pl.length + " (enabled " + pl.filter((p) => p.enabled).length + ", failed " + pl.filter((p) => p.status === "error").length + ")",
  ];
  return l.join("\n");
}
