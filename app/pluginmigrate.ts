// One-shot migration of pre-rename plugin ids onto the mm.* / mm.lyrics.* namespace
// (builtin.bilibili -> mm.bilibili, dev.kugou -> mm.kugou, ...; examples/plugins keep their ids).
// main.ts imports this module FIRST and it runs at import time, i.e. before any state module
// reads its persisted files: playlists.json / queue.json / plugins.json / plugin-storage /
// installed plugin scripts / config.json (onlineSource). Idempotent: after the first run no old
// id is left anywhere, so every later run finds nothing to do.
import * as sys from "sys";
import { configDir, cacheDir, readJson, writeJson, cfg } from "./config.js";
import { dbg } from "./util.js";

/** old id -> new id */
const OLD2NEW: Record<string, string> = {
  // the mmplayer-plugins "mm.<type>.<name>" namespace: music plugins live under mm.music.*, lyrics under mm.lyrics.*, video under mm.video.*
  "builtin.bilibili": "mm.music.bilibili",
  "builtin.netease": "mm.music.netease",
  "builtin.radio.cn": "mm.music.radio-cn",
  "builtin.lyrics.netease": "mm.lyrics.netease",
  "builtin.lyrics.qq": "mm.lyrics.qq",
  "builtin.lyrics.kuwo": "mm.lyrics.kuwo",
  "dev.kugou": "mm.music.kugou",
  "dev.qqmusic": "mm.music.qqmusic",
  "dev.kuwo": "mm.music.kuwo",
  "dev.radio": "mm.music.radio-browser",
  "dev.lrclib": "mm.lyrics.lrclib",
  "dev.invidious": "mm.music.invidious",
  "dev.audius": "mm.music.audius",
  "dev.navidrome": "mm.music.navidrome",
  // ids of the previous rename round (mm.<name>) -> the typed namespace
  "mm.bilibili": "mm.music.bilibili",
  "mm.netease": "mm.music.netease",
  "mm.radio-cn": "mm.music.radio-cn",
  "mm.kugou": "mm.music.kugou",
  "mm.qqmusic": "mm.music.qqmusic",
  "mm.kuwo": "mm.music.kuwo",
  "mm.radio-browser": "mm.music.radio-browser",
  "mm.invidious": "mm.music.invidious",
  "mm.audius": "mm.music.audius",
  "mm.navidrome": "mm.music.navidrome",
};

const ONLINE = "online:";
const pluginsDir = () => configDir() + "/plugins";
const storageDir = () => cacheDir() + "/plugin-storage";
const esc = (s: string) => s.replace(/\./g, "\\.");

/** `online:<old>:<song>` -> `online:<new>:<song>`; anything else (incl. local paths) passes through */
function remapKey(k: string): string {
  if (typeof k !== "string" || !k.startsWith(ONLINE)) return k;
  const rest = k.slice(ONLINE.length);
  const i = rest.indexOf(":");
  const id = i < 0 ? rest : rest.slice(0, i);
  const nw = OLD2NEW[id];
  return nw ? ONLINE + nw + rest.slice(id.length) : k;
}

/** track-key list, in place */
function remapKeys(keys: unknown): boolean {
  if (!Array.isArray(keys)) return false;
  let changed = false;
  for (let i = 0; i < keys.length; i++) {
    if (typeof keys[i] !== "string") continue;
    const nk = remapKey(keys[i]);
    if (nk !== keys[i]) { keys[i] = nk; changed = true; }
  }
  return changed;
}

/** online side map, in place: keys and entry.plugin old -> new */
function remapMap(m: unknown): boolean {
  if (!m || typeof m !== "object") return false;
  const map = m as Record<string, { plugin?: string }>;
  let changed = false;
  for (const k of Object.keys(map)) {
    const e = map[k];
    if (e && typeof e === "object" && typeof e.plugin === "string" && e.plugin in OLD2NEW) {
      e.plugin = OLD2NEW[e.plugin];
      changed = true;
    }
    const nk = remapKey(k);
    if (nk !== k) { delete map[k]; map[nk] = e; changed = true; }
  }
  return changed;
}

export function migratePluginIds(): void {
  // a. installed plugin scripts: <old>.js -> <new>.js, the id literal inside rewritten
  //    (each plugin file carries its old id exactly once; the first match is the plugin object's)
  for (const old of Object.keys(OLD2NEW)) {
    const nw = OLD2NEW[old];
    const src = pluginsDir() + "/" + old + ".js";
    const dst = pluginsDir() + "/" + nw + ".js";
    if (!sys.exists(src) || sys.exists(dst)) continue; // absent, or already migrated
    let body = sys.readFile(src);
    if (typeof body !== "string") continue;
    const re = new RegExp("id:\\s*'" + esc(old) + "'");
    if (re.test(body)) body = body.replace(re, "id:'" + nw + "'");
    if (sys.writeFile(dst, body)) { sys.remove(src); dbg("migrate: plugin " + old + " -> " + nw); }
  }
  // b. plugins.json: env[old] -> env[new] (value kept), plus the disabled / enabled id lists
  const pjPath = configDir() + "/plugins.json";
  const pj = readJson<Record<string, any>>(pjPath, null as any);
  if (pj && typeof pj === "object") {
    let changed = false;
    const env = pj.env;
    if (env && typeof env === "object") {
      for (const old of Object.keys(env)) {
        const nw = OLD2NEW[old];
        if (!nw) continue;
        if (!(nw in env)) env[nw] = env[old];
        delete env[old];
        changed = true;
      }
    }
    for (const key of ["disabled", "enabled"]) {
      const arr = pj[key];
      if (!Array.isArray(arr)) continue;
      const mapped = arr.map((x: unknown) => (typeof x === "string" && x in OLD2NEW ? OLD2NEW[x] : x));
      if (mapped.some((x: unknown, i: number) => x !== arr[i])) { pj[key] = mapped; changed = true; }
    }
    if (changed) { writeJson(pjPath, pj, true); dbg("migrate: plugins.json"); }
  }
  // c. plugin storage: cacheDir/plugin-storage/<old>.json -> <new>.json
  const sd = storageDir();
  for (const old of Object.keys(OLD2NEW)) {
    const a = sd + "/" + old + ".json", b = sd + "/" + OLD2NEW[old] + ".json";
    if (sys.exists(a) && !sys.exists(b) && sys.rename(a, b)) dbg("migrate: storage " + old);
  }
  // d. online track keys in the persisted playlist / queue documents
  const plPath = configDir() + "/playlists.json";
  const plRaw = sys.readFile(plPath);
  if (typeof plRaw === "string") {
    try {
      const doc = JSON.parse(plRaw);
      let changed = false;
      const lists: any[] = Array.isArray(doc) ? doc : Array.isArray(doc?.playlists) ? doc.playlists : [];
      for (const p of lists) if (p && remapKeys(p.tracks)) changed = true;
      if (!Array.isArray(doc) && doc && remapMap(doc.online)) changed = true;
      if (changed) { writeJson(plPath, doc, true); dbg("migrate: playlists.json"); }
    } catch { /* unreadable / not JSON: leave the file alone */ }
  }
  const q = readJson<Record<string, any>>(configDir() + "/queue.json", null as any);
  if (q && typeof q === "object") {
    // no ||-shortcircuit: items, orig and the side map all need their pass
    const changed = [remapKeys(q.items), remapKeys(q.orig), remapMap(q.online)].some(Boolean);
    if (changed) { writeJson(configDir() + "/queue.json", q); dbg("migrate: queue.json"); }
  }
  // e. the remembered online source (config.json) + its in-memory copy
  const os = cfg.onlineSource;
  if (typeof os === "string" && os in OLD2NEW) {
    cfg.onlineSource = OLD2NEW[os];
    writeJson(configDir() + "/config.json", cfg, true);
    dbg("migrate: onlineSource -> " + OLD2NEW[os]);
  }
}

// runs at import time; main.ts imports this module before everything that reads plugin state
migratePluginIds();