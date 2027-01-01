// Persistent settings (config dir) and caches (cache dir), JSON written atomically.
import * as sys from "sys";
import type { Config, QueueDoc, VideoRenderer } from "./model.js";
import * as ui from "drawgui";
import { norm, home, debounce, dbg } from "./util.js";

const userConfigDir = () => norm(sys.getenv("XDG_CONFIG_HOME") ?? sys.getenv("APPDATA") ?? home() + "/.config") + "/mmplayer";
const userCacheDir = () => {
  const c = sys.getenv("XDG_CACHE_HOME") ?? sys.getenv("LOCALAPPDATA");
  return norm(c ?? home() + "/.cache") + "/mmplayer";
};

export interface DataDirInfo { dir: string; mode: "exe" | "custom" | "user"; reason?: string }

/** <exeDir>/mmplayer.json (read only): dataDir, themes (extra theme locations), theme / css (extra files applied after the personal ones). */
export const bootDoc: { dataDir?: unknown; themes?: unknown; theme?: unknown; css?: unknown } = (() => {
  try {
    const t = sys.readFile(norm(sys.exeDir()) + "/mmplayer.json");
    const d = typeof t === "string" ? JSON.parse(t) : null;
    return d && typeof d === "object" ? d : {};
  } catch { return {}; }
})();

/** Data dir from the bootstrap file: { "dataDir": "." | "<path>" | "user" } */
function resolveDataDir(): { info: DataDirInfo; cfg: string; cache: string } {
  const exe = norm(sys.exeDir());
  const user = (reason?: string) => ({ info: { dir: userConfigDir(), mode: "user" as const, reason }, cfg: userConfigDir(), cache: userCacheDir() });
  let want = ".", hasBoot = false;
  const txt = sys.readFile(exe + "/mmplayer.json");
  if (typeof txt === "string") {
    hasBoot = true;
    const d = bootDoc.dataDir;
    if (typeof d === "string" && d.trim()) want = d.trim();
  }
  if (want === "user") return user();
  if (!hasBoot && !sys.exists(exe + "/config.json") && sys.exists(userConfigDir() + "/config.json")) return user(); // legacy install keeps its data
  let dir: string, mode: "exe" | "custom" = "custom";
  if (want === ".") { dir = exe; mode = "exe"; }
  else if (want === "~" || want.startsWith("~/") || want.startsWith("~\\")) dir = norm(home() + want.slice(1));
  else if (want.startsWith("/") || want.startsWith("\\") || /^[A-Za-z]:/.test(want)) dir = norm(want);
  else { dir = norm(exe + "/" + want); }
  dir = norm(dir.replace(/(^|\/)\.(?=\/|$)/g, "$1")) || exe;
  if (want !== "." && dir === exe) mode = "exe";
  const probe = dir + "/.mmplayer-write-test-" + Date.now();
  if (!(sys.mkdir(dir) || sys.exists(dir)) || !sys.writeFile(probe, "x")) return user("cannot write " + dir);
  sys.remove(probe);
  return { info: { dir, mode }, cfg: dir, cache: dir + "/cache" };
}
const resolved = resolveDataDir();
export const dataDirInfo: DataDirInfo = resolved.info;
export const configDir = () => resolved.cfg;
export const cacheDir = () => resolved.cache;
export const exeDir = () => norm(sys.exeDir());

export function readJson<T>(path: string, dflt: T): T {
  try {
    const t = sys.readFile(path);
    return t ? JSON.parse(t) ?? dflt : dflt;
  } catch (e) {
    dbg("bad json " + path + ": " + (e as Error).message);
    return dflt;
  }
}
export function writeJson(path: string, obj: unknown, pretty = false) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  sys.mkdir(dir);
  const tmp = path + ".tmp";
  if (!sys.writeFile(tmp, JSON.stringify(obj, null, pretty ? 2 : 0))) return false;
  return sys.rename(tmp, path) || sys.writeFile(path, JSON.stringify(obj));
}

const DEFAULTS: Config = {
  dark: false, theme: "fluent2", folders: [], volume: 100, muted: false, mode: "seq",
  current: -1, pos: 0, lastFolder: "", videoRenderer: "auto",
};
export const cfg: Config = { ...DEFAULTS, ...readJson(configDir() + "/config.json", {}) };
if (typeof cfg.proxy === "string") sys.setProxy(cfg.proxy.trim());
if (typeof cfg.theme !== "string" || !cfg.theme) cfg.theme = "fluent2"; // validated against the theme list in themes.ts
if (!Array.isArray(cfg.folders)) cfg.folders = [];
if (cfg.lastFolder && !cfg.folders.length) cfg.folders = [cfg.lastFolder]; // migrate the old single folder
delete cfg.lastFolder;
for (const k of ["win", "view", "sort", "cols", "scroll"]) delete cfg[k]; // UI layout is no longer persisted (older config files)

/** effective video render path: env MMPLAYER_VIDEO_RENDERER overrides the setting (like
 * MMPLAYER_AO); an invalid value falls back to "auto". Read live (the settings row can
 * change it while running); video.ts polls it per frame tick and resets its GL fallback
 * latch when it changes. */
const RENDERER_ENV = (sys.getenv("MMPLAYER_VIDEO_RENDERER") ?? "").trim().toLowerCase();
export const videoRendererMode = (): VideoRenderer =>
  RENDERER_ENV === "gpu" || RENDERER_ENV === "cpu" ? RENDERER_ENV
    : cfg.videoRenderer === "gpu" || cfg.videoRenderer === "cpu" ? cfg.videoRenderer
      : "auto";

export const saveConfig = () => writeJson(configDir() + "/config.json", cfg, true);
export const saveConfigSoon = debounce(saveConfig, 800);

// queue.json: the play queue (paths) - kept apart so config.json stays small
export const loadQueue = () => readJson<QueueDoc>(configDir() + "/queue.json", { items: [], orig: null });
export const saveQueue = (q: QueueDoc) => writeJson(configDir() + "/queue.json", q);
export const saveQueueSoon = (() => {
  let get: (() => QueueDoc) | null = null;
  const d = debounce(() => get && saveQueue(get()), 600);
  return (getter: () => QueueDoc) => ((get = getter), d());
})();

/** command line: --theme <path> / --css <file> (repeatable, also --x=value); `rest` = the other arguments (argv[0] dropped) */
export const cli: { themes: string[]; css: string[]; rest: string[] } = (() => {
  const out = { themes: [] as string[], css: [] as string[], rest: [] as string[] };
  const a = (ui.argv ?? []).slice(1);
  for (let i = 0; i < a.length; i++) {
    const m = /^--(theme|css)(?:=(.*))?$/.exec(a[i]);
    if (!m) { out.rest.push(a[i]); continue; }
    const v = m[2] ?? a[++i];
    if (v) (m[1] === "theme" ? out.themes : out.css).push(v);
  }
  return out;
})();
