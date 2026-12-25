// Plugin manager (data layer, UI-free): scans <exeDir>/plugins and <dataDir>/plugins (*.js), runs each plugin on the native `plugin` module,
// persists enable flags / user variables in plugins.json. Writes only store signals.
import * as sys from "sys";
import * as native from "plugin";
import * as http from "http";
import { configDir, readJson, writeJson, cacheDir, exeDir } from "./config.js";
import { plugins, pluginLogs } from "./store.js";
import type { PluginInfo } from "./model.js";
import { dbg } from "./util.js";

interface Doc { disabled: string[]; enabled?: string[]; env: Record<string, Record<string, string>> }
/** sample plugins (id "example.*") start disabled; "enabled" in plugins.json records that the user switched one on */
const defaultOff = (id: string) => id.startsWith("example.");
const isDisabled = (id: string) => D().disabled.includes(id) || (defaultOff(id) && !(D().enabled ?? []).includes(id));
interface Ent { file: string; hash: string; info: PluginInfo; opened: boolean }

export const pluginsDir = () => configDir() + "/plugins";
export const exePluginsDir = () => exeDir() + "/plugins";
const baseName = (f: string) => f.slice(f.lastIndexOf("/") + 1);
const originOf = (f: string): "exe" | "data" => (f.startsWith(exePluginsDir() + "/") ? "exe" : "data");
const storageDir = () => cacheDir() + "/plugin-storage";
const cfgPath = () => configDir() + "/plugins.json";

let doc: Doc | null = null;
const D = (): Doc => {
  if (!doc) {
    doc = readJson<Doc>(cfgPath(), { disabled: [], env: {} });
    if (!Array.isArray(doc.disabled)) doc.disabled = [];
    if (!Array.isArray(doc.enabled)) doc.enabled = [];
    if (!doc.env || typeof doc.env !== "object") doc.env = {};
  }
  return doc;
};
const saveDoc = () => writeJson(cfgPath(), D(), true);

const ents = new Map<string, Ent>(); // by file name
let scanning = false, rescan = false;
let timer: ReturnType<typeof setInterval> | null = null;
let started = false, closed = false;

// FNV-1a over the source (change detection only)
function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return s.length + ":" + (h >>> 0).toString(16);
}

function log(id: string, level: string, text: string) {
  const a = pluginLogs.peek();
  const n = a.length >= 500 ? a.slice(a.length - 499) : a.slice();
  n.push({ t: Date.now(), id, level, text });
  pluginLogs.set(n);
  if (level === "error") dbg("plugin " + id + ": " + text);
}
native.onLog((id, level, text) => log(id, level, text));

const TYPE_ORDER: Record<string, number> = { music: 0, video: 1, lyrics: 2, hub: 3 };
const publish = () => { const l = [...ents.values()].sort((a, b) => (TYPE_ORDER[a.info.type] ?? 9) - (TYPE_ORDER[b.info.type] ?? 9) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)).map((e) => e.info); plugins.set(l); dbg("plugins: " + l.map((p) => p.id + (p.status !== "ok" ? "(" + p.status + ")" : p.enabled ? "+" : "-")).join(" ")); };
const errInfo = (file: string, msg: string): PluginInfo => ({
  id: baseName(file).replace(/\.js$/, ""), name: baseName(file), version: "", author: "", type: "music", file, origin: originOf(file), enabled: false,
  status: "error", error: msg, description: "", capabilities: [], userVariables: [],
});

function pushEnv(id: string) {
  native.setEnv(id, { ...(D().env[id] ?? {}) });
}

async function openEnt(e: Ent, source: string) {
  const prev = e.info;
  try {
    const m = JSON.parse(await native.open(null, source, { storageDir: storageDir() }));
    const dup = [...ents.values()].find((o) => o !== e && o.opened && o.info.id === m.id);
    if (dup) { // defensive: the native layer already rejects duplicates
      native.close(m.id);
      throw new Error("duplicate plugin id '" + m.id + "'");
    }
    e.opened = true;
    e.info = {
      id: m.id, name: m.name, version: m.version, author: m.author ?? "", type: m.type, file: e.file, origin: originOf(e.file), enabled: true,
      status: "ok", description: String(m.description ?? ""), capabilities: m.capabilities ?? [], userVariables: m.userVariables ?? [], searchTypes: m.searchTypes,
    };
    pushEnv(m.id);
  } catch (err) {
    e.opened = false;
    const msg = (err as Error).message ?? String(err);
    e.info = { ...errInfo(e.file, msg), id: prev.status === "error" ? prev.id : baseName(e.file).replace(/\.js$/, "") };
    log(e.file, "error", "load failed: " + msg);
  }
}

function closeEnt(e: Ent) {
  if (e.opened) { try { native.close(e.info.id); } catch {} }
  e.opened = false;
}

/** disabled ids: not opened; shown with their last-known metadata */
async function load(e: Ent, source: string) {
  await openEnt(e, source);
  if (e.opened && isDisabled(e.info.id)) {
    // Metadata is needed for the list, so the plugin was opened to learn the id; close it again (no thread kept).
    native.close(e.info.id);
    e.opened = false;
    e.info = { ...e.info, enabled: false };
  }
}

const sources = new Map<string, string>(); // file -> source of files that are currently disabled (to re-enable cheaply)

export async function scan(): Promise<void> {
  if (closed) return;
  if (scanning) { rescan = true; return; }
  scanning = true;
  try {
    sys.mkdir(pluginsDir());
    const dirs = [exePluginsDir()];
    if (pluginsDir() !== exePluginsDir()) dirs.push(pluginsDir());
    const files: string[] = [];
    for (const d of dirs) {
      const list: any[] = sys.readdir(d) || [];
      for (const x of list.filter((x) => !x.dir && /\.js$/i.test(x.name) && !x.name.startsWith(".")).sort((a, b) => (a.name < b.name ? -1 : 1))) files.push(d + "/" + x.name);
    }
    let changed = false;
    for (const f of [...ents.keys()]) {
      if (!files.includes(f)) { closeEnt(ents.get(f)!); ents.delete(f); sources.delete(f); changed = true; }
    }
    for (const f of files) {
      const src = sys.readFile(f);
      const text = typeof src === "string" ? src : "";
      const h = hash(text);
      let e = ents.get(f);
      if (e && e.hash === h && !(e.info.status === "error" && /^duplicate/.test(e.info.error ?? ""))) continue;
      if (e) closeEnt(e);
      else { e = { file: f, hash: h, info: errInfo(f, "loading"), opened: false }; ents.set(f, e); }
      e.hash = h;
      sources.set(f, text);
      await load(e, text);
      changed = true;
    }
    if (changed) publish();
  } finally {
    scanning = false;
    if (rescan) { rescan = false; scan(); }
  }
}

/** called by the manager page: poll every 3 s while visible */
export function setWatching(on: boolean) {
  if (on && !timer) { timer = setInterval(() => void scan(), 3000); void scan(); }
  else if (!on && timer) { clearInterval(timer); timer = null; }
}

/** first scan on a short timer so startup is never delayed */
export function start() {
  if (started) return;
  started = true;
  setTimeout(() => void scan(), 300);
}

/** close every plugin (quit) */
export function closeAll() {
  closed = true;
  setWatching(false);
  for (const e of ents.values()) closeEnt(e);
}

const find = (id: string) => [...ents.values()].find((e) => e.info.id === id);

export async function setEnabled(id: string, on: boolean) {
  const e = find(id);
  const d = D();
  d.disabled = d.disabled.filter((x) => x !== id);
  d.enabled = (d.enabled ?? []).filter((x) => x !== id);
  if (!on) d.disabled.push(id);
  else if (defaultOff(id)) d.enabled.push(id);
  saveDoc();
  if (!e) return;
  if (!on) { closeEnt(e); e.info = { ...e.info, enabled: false }; }
  else if (!e.opened) { await openEnt(e, sources.get(e.file) ?? sys.readFile(e.file) ?? ""); }
  publish();
}

export const getEnv = (id: string): Record<string, string> => ({ ...(D().env[id] ?? {}) });

export function setEnv(id: string, key: string, value: string | null) {
  const d = D();
  const m = (d.env[id] ??= {});
  if (value === null) delete m[key]; else m[key] = value;
  if (!Object.keys(m).length) delete d.env[id];
  saveDoc();
  const e = find(id);
  if (e?.opened) {
    pushEnv(id);
    if (e.info.capabilities.includes("onConfigChanged")) call(id, "onConfigChanged", key).catch(() => {});
  }
}

export async function remove(id: string) {
  const e = find(id);
  const d = D();
  delete d.env[id];
  d.disabled = d.disabled.filter((x) => x !== id);
  d.enabled = (d.enabled ?? []).filter((x) => x !== id);
  saveDoc();
  sys.remove(storageDir() + "/" + id + ".json");
  if (e) {
    closeEnt(e);
    sys.remove(e.file);
    ents.delete(e.file);
    sources.delete(e.file);
    publish();
  }
}

/** Validate a plugin script by opening it, then copy it to <plugins dir>/<id>.js (replacing the same id). */
export async function importFile(srcPath: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  const src = sys.readFile(srcPath);
  if (typeof src !== "string") return { ok: false, error: "cannot read " + srcPath };
  let id: string;
  try {
    // probe under the adopted id; refused if that id is already running -> close the installed copy first
    const probe = async () => JSON.parse(await native.open(null, src, { storageDir: storageDir() }));
    let m;
    try { m = await probe(); }
    catch (err) {
      const mm = /duplicate plugin id '([^']+)'/.exec((err as Error).message);
      if (!mm) throw err;
      const cur = find(mm[1]);
      if (cur) closeEnt(cur);
      m = await probe();
    }
    id = m.id;
    native.close(id);
  } catch (err) {
    await scan();
    return { ok: false, error: (err as Error).message };
  }
  sys.mkdir(pluginsDir());
  const old = find(id);
  const dst = pluginsDir() + "/" + id + ".js";
  if (old && old.file !== dst && originOf(old.file) === "data") { sys.remove(old.file); ents.delete(old.file); }
  if (!sys.writeFile(dst, src)) return { ok: false, error: "cannot write plugin file" };
  await scan();
  return { ok: true, id };
}

// --- install from URL / pasted source ---------------------------------------------------------------
const MAX_PLUGIN_SRC = 1024 * 1024; // 1 MB is far above any real plugin
const TMP_INSTALL = "mmplayer-plugin-install.js";
/** github.com/<owner>/<repo>/blob/<ref>/<path> -> raw.githubusercontent.com/...; raw / gist URLs pass through */
const GH_BLOB = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i;

export function rawPluginUrl(input: string): string {
  const m = GH_BLOB.exec(String(input ?? "").trim());
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}` : String(input ?? "").trim();
}

/** Download a plugin script (30 s timeout, <= 1 MB) and hand it to importFile via a temp file. */
export async function importFromUrl(url: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  const u = String(url ?? "").trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: "下载地址须以 http:// 或 https:// 开头" };
  let body: string;
  try {
    const r = await http.request({ url: rawPluginUrl(u), as: "text", timeout: 30000, followRedirects: true });
    if (r.status !== 200) return { ok: false, error: `下载失败：HTTP ${r.status}` };
    body = typeof r.body === "string" ? r.body : "";
    if (!body.trim()) return { ok: false, error: "下载内容为空" };
    if (body.length > MAX_PLUGIN_SRC) return { ok: false, error: "插件文件过大（上限 1 MB）" };
  } catch (err) {
    const e = err as Error & { name?: string };
    if (e.name === "TimeoutError") return { ok: false, error: "下载超时（30 秒）" };
    if (e.name === "AbortError") return { ok: false, error: "下载已取消" };
    return { ok: false, error: "下载失败：" + (e.message ?? String(err)) };
  }
  const tmp = sys.tmpdir() + "/" + TMP_INSTALL;
  if (!sys.writeFile(tmp, body)) return { ok: false, error: "无法写入临时文件 " + tmp };
  try {
    return await importFile(tmp);
  } finally {
    sys.remove(tmp);
  }
}

const TMP_PASTE = "mmplayer-plugin-paste.js";
/** Install entry for the plugins page field: `http(s)://...` is downloaded, anything else is taken as plugin JS source. */
export async function installText(input: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  const t = String(input ?? "").trim();
  if (!t) return { ok: false, error: "请粘贴插件 URL 或 JS 源码" };
  if (/^https?:\/\//i.test(t)) return importFromUrl(t);
  if (t.length > MAX_PLUGIN_SRC) return { ok: false, error: "插件文件过大（上限 1 MB）" };
  const tmp = sys.tmpdir() + "/" + TMP_PASTE;
  if (!sys.writeFile(tmp, t)) return { ok: false, error: "无法写入临时文件 " + tmp };
  try {
    return await importFile(tmp);
  } finally {
    sys.remove(tmp);
  }
}

export async function call<T = unknown>(id: string, fn: string, ...args: unknown[]): Promise<T> {
  const e = find(id);
  if (!e || !e.opened || e.info.status !== "ok" || !e.info.enabled) throw new Error("plugin '" + id + "' is not available");
  try {
    const r = await native.call(id, fn, JSON.stringify(args));
    return (r == null ? null : JSON.parse(r)) as T;
  } catch (err) {
    log(id, "error", fn + ": " + ((err as Error).message ?? err));
    throw err;
  }
}

/** ids of ok + enabled plugins of a type, file-name order */
export const enabledOf = (type: "music" | "video" | "lyrics" | "hub"): string[] =>
  plugins.peek().filter((p) => p.type === type && p.status === "ok" && p.enabled).map((p) => p.id);

