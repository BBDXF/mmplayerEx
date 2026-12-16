// Music library: folder scan (incremental, time-sliced), tag cache, groups, user playlists.
import { searchItems, warmItems } from "./search.js";
import * as sys from "sys";
import * as tags from "tags";
import { norm, base, stem, join, isAudio, isVideo, cmp, dbg, debounce } from "./util.js";
import type { Track, LibraryState, Group, GroupKind } from "./model.js";
import * as S from "./store.js";
import { libRev } from "./store.js";
import { ensureOnline, isOnlineKey } from "./online.js";
import { cfg, cacheDir, configDir, readJson, writeJson } from "./config.js";

export const lib: LibraryState = {
  tracks: [], // Track[] in scan order
  byPath: new Map<string, Track>(),
  scanning: false,
  phase: "", // "walk" | "tags" | ""
  done: 0, total: 0,
  version: 0, // bumps whenever tracks/tags change (views cache on it)
};
let notifyT: ReturnType<typeof setTimeout> | null = null;
function notify(now = false) {
  lib.version++;
  if (now) return void libRev.set(lib.version);
  if (notifyT !== null) return;
  notifyT = setTimeout(() => ((notifyT = null), libRev.set(lib.version)), 250);
}

const UNKNOWN_ARTIST = "未知歌手", UNKNOWN_ALBUM = "未知专辑";

// --- tracks ---------------------------------------------------------------------------------------
// Track: {path, root, rel (dir below root), title, artist, album, albumArtist, track, year, dur, hasCover, mtime, size, tagged, hay}
function fromFilename(t: Track) {
  const name = stem(base(t.path));
  const m = /^(.+?)\s+[-－–—]\s+(.+)$/.exec(name);
  if (m) {
    t.fnArtist = m[1].trim();
    t.fnTitle = m[2].trim();
  } else {
    t.fnArtist = "";
    t.fnTitle = name;
  }
}
function finish(t: Track) {
  t.title = t.tTitle || t.fnTitle;
  t.artist = t.tArtist || t.fnArtist || UNKNOWN_ARTIST;
  t.album = t.tAlbum || UNKNOWN_ALBUM;
  t.trackNo = parseInt(String(t.tTrack), 10) || 0;
  t.hay = (t.title + " " + t.artist + " " + t.album + " " + base(t.path)).toLowerCase();
  return t;
}
function applyTags(t: Track, r: any) {
  t.tTitle = r.title ?? "";
  t.tArtist = r.artist || r.albumArtist || "";
  t.tAlbum = r.album ?? "";
  t.albumArtist = r.albumArtist ?? "";
  t.tTrack = r.track ?? "";
  t.year = r.year ?? "";
  t.dur = r.duration || 0;
  t.hasCover = !!r.hasCover;
  t.tagged = true;
  return finish(t);
}
function newTrack(path: string, root: string, rel: string, size: number, mtime: number) {
  const t: Track = { title: "", artist: "", album: "", trackNo: 0, hay: "", fnArtist: "", fnTitle: "", path, root, rel, size, mtime, tTitle: "", tArtist: "", tAlbum: "", tTrack: "", albumArtist: "", year: "", dur: 0, hasCover: false, tagged: false };
  fromFilename(t);
  return finish(t);
}

// --- tag cache: cacheDir/library.json  {v, t: {path: [mtime,size,title,artist,album,albumArtist,track,year,dur,cover]}} --
const cachePath = () => cacheDir() + "/library.json";
type CacheRow = [number, number, string, string, string, string, string | number, string | number, number, number];
type TagCache = { v: number; t: Record<string, CacheRow> };
let cache: TagCache = { v: 1, t: {} };
const saveCache = debounce(() => {
  const t: TagCache["t"] = {};
  for (const x of lib.tracks) if (x.tagged) t[x.path] = [x.mtime, x.size, x.tTitle, x.tArtist, x.tAlbum, x.albumArtist, x.tTrack, x.year, x.dur, x.hasCover ? 1 : 0];
  cache = { v: 1, t };
  writeJson(cachePath(), cache);
}, 500);
const fromCache = (t: Track, c: CacheRow) => {
  t.tTitle = c[2]; t.tArtist = c[3]; t.tAlbum = c[4]; t.albumArtist = c[5]; t.tTrack = c[6]; t.year = c[7]; t.dur = c[8]; t.hasCover = c[9] === 1; t.tagged = true;
  return finish(t);
};
const rootOf = (path: string) => {
  let best = "";
  for (const r of cfg.folders) if ((path === r || path.startsWith(r + "/")) && r.length > best.length) best = r;
  return best;
};
const relOf = (path: string, root: string) => {
  const d = path.slice(0, path.lastIndexOf("/"));
  return root && d.length > root.length ? d.slice(root.length + 1) : "";
};

// Show the cached library immediately (no disk walk); scan() then verifies it.
export function loadCached() {
  cache = readJson<TagCache>(cachePath(), { v: 1, t: {} });
  if (cache.v !== 1 || !cache.t) cache = { v: 1, t: {} };
  const out: Track[] = [];
  for (const p of Object.keys(cache.t)) {
    const root = rootOf(p);
    if (!root) continue;
    const c = cache.t[p];
    out.push(fromCache(newTrack(p, root, relOf(p, root), c[1], c[0]), c));
  }
  out.sort((a, b) => (a.path < b.path ? -1 : 1));
  setTracks(out);
  notify(true);
  return out.length;
}
function setTracks(arr: Track[]) {
  const byPath = new Map();
  // keep object identity of tracks already known (queue/playlists hold them)
  lib.tracks = arr.map((t) => {
    const old = lib.byPath.get(t.path);
    if (old && old.mtime === t.mtime && old.size === t.size) {
      old.root = t.root; old.rel = t.rel;
      byPath.set(t.path, old);
      return old;
    }
    byPath.set(t.path, t);
    return t;
  });
  for (const [p, t] of lib.byPath) if (!byPath.has(p) && t.adhoc) byPath.set(p, t);
  lib.byPath = byPath;
}

// Track for any path (queue restore, dropped file): library entry, or a one-off with tags read right away.
export function ensureTrack(path: string): Track {
  if (isOnlineKey(path)) return ensureOnline(path); // online songs never touch the library / tag code
  path = norm(path);
  let t = lib.byPath.get(path);
  if (t) return t;
  const root = rootOf(path);
  t = newTrack(path, root, relOf(path, root), 0, 0);
  const r = tags.read(path, false);
  if (r) applyTags(t, r);
  t.adhoc = true;
  lib.byPath.set(path, t);
  return t;
}

// --- scan ---------------------------------------------------------------------------------------------
let token = 0;
const slice = (fn: () => void) => setTimeout(fn, 0);
export function scan(roots = cfg.folders) {
  const my = ++token;
  roots = roots.filter((r) => sys.isDir(r));
  lib.scanning = true;
  lib.phase = "walk";
  lib.done = lib.total = 0;
  const stack: { dir: string; root: string; rel: string }[] = roots.slice().reverse().map((r) => ({ dir: r, root: r, rel: "" }));
  const found: { path: string; root: string; rel: string; size: number; mtime: number }[] = [];
  const walk = () => {
    if (my !== token) return;
    const t0 = Date.now();
    while (stack.length && Date.now() - t0 < 8) {
      const d = stack.pop()!;
      const ents = sys.readdir(d.dir);
      if (!ents) continue;
      const subs: typeof stack = [];
      for (const e of ents) {
        if (e.name.startsWith(".")) continue;
        if (e.dir) subs.push({ dir: join(d.dir, e.name), root: d.root, rel: d.rel ? d.rel + "/" + e.name : e.name });
        else if (isAudio(e.name) || isVideo(e.name)) found.push({ path: join(d.dir, e.name), root: d.root, rel: d.rel, size: e.size, mtime: e.mtime });
      }
      for (let i = subs.length - 1; i >= 0; i--) stack.push(subs[i]);
    }
    lib.total = found.length;
    if (stack.length) return void slice(walk);
    // walk done: build the track list (cache hits are complete, misses use the file name until tagged)
    const todo: Track[] = [];
    const arr = found.map((f) => {
      const c = cache.t[f.path];
      const t = newTrack(f.path, f.root, f.rel, f.size, f.mtime);
      if (c && c[0] === f.mtime && c[1] === f.size) fromCache(t, c);
      else todo.push(t);
      return t;
    });
    setTracks(arr);
    // tracks that kept identity but changed on disk must be re-read
    for (let i = 0; i < arr.length; i++) {
      const t = lib.tracks[i];
      if (t !== arr[i] && !t.tagged) todo.push(t);
    }
    lib.phase = "tags";
    lib.total = todo.length;
    lib.done = 0;
    let idx = 0, changed = 0;
    notify(true);
    const tagStep = () => {
      if (my !== token) return;
      const t1 = Date.now();
      while (idx < todo.length && Date.now() - t1 < 10) {
        const t = todo[idx++];
        const r = tags.read(t.path, false);
        if (r) applyTags(t, r);
        else t.tagged = true;
        lib.done = idx;
        changed++;
      }
      if (idx < todo.length) {
        if (changed) notify();
        return void slice(tagStep);
      }
      lib.scanning = false;
      lib.phase = "";
      const removed = Object.keys(cache.t).length;
      notify(true);
      warmSearch();
      if (todo.length || removed !== lib.tracks.length) saveCache();
      dbg(`scan done: ${lib.tracks.length} tracks, ${todo.length} tagged`);
    };
    tagStep();
  };
  walk();
}
export const cancelScan = () => {
  token++;
  lib.scanning = false;
  lib.phase = "";
};
export function setFolders(list: string[]) {
  cfg.folders = list;
  S.folders.set(list);
  setTracks(lib.tracks.filter((t) => rootOf(t.path)));
  for (const t of lib.tracks) {
    t.root = rootOf(t.path);
    t.rel = relOf(t.path, t.root);
  }
  notify(true);
  scan();
}

// --- groups (artists / albums / folders) ------------------------------------------------------------------
const groupCache: Record<string, { v: number; list: Group[] }> = {};
function groupBy(kind: string, keyOf: (t: Track) => string, labelOf: (t: Track, k: string) => string): Group[] {
  const c = groupCache[kind];
  if (c && c.v === lib.version) return c.list;
  const m = new Map<string, Group>();
  for (const t of lib.tracks) {
    const k = keyOf(t);
    let g = m.get(k);
    if (!g) m.set(k, (g = { key: k, label: labelOf(t, k), tracks: [], dur: 0 }));
    g.tracks.push(t);
    g.dur += t.dur;
  }
  const list = [...m.values()].sort((a, b) => cmp(a.label, b.label));
  groupCache[kind] = { v: lib.version, list };
  return list;
}
export const artists = () => groupBy("artist", (t) => t.artist, (t) => t.artist);
export const albums = () =>
  groupBy("album", (t) => t.album + "\u0001" + (t.album === UNKNOWN_ALBUM ? "" : t.albumArtist || ""), (t) => t.album).map((g) => {
    g.sub = [...new Set(g.tracks.map((t) => t.albumArtist || t.artist))].slice(0, 2).join(" / ");
    g.tracks.sort((a, b) => a.trackNo - b.trackNo || (a.path < b.path ? -1 : 1));
    return g;
  });
export const folders = () => groupBy("folder", (t) => t.root + "\u0001" + t.rel, (t) => (t.rel ? t.rel : base(t.root) || t.root));
export function groupsOf(kind: GroupKind | string) {
  return kind === "artists" ? artists() : kind === "albums" ? albums() : folders();
}
export const UNKNOWN = { artist: UNKNOWN_ARTIST, album: UNKNOWN_ALBUM };

// --- search: see search.ts (pinyin / initials / mixed / fuzzy, AND over whitespace-separated terms) ---
const searchFields = (t: Track) => [t.title, t.artist, t.album, stem(base(t.path))];
export const warmSearch = () => warmItems(lib.tracks, searchFields);
export function filterTracks(tracks: Track[], q: string, ranked = false) {
  return searchItems(tracks, q, searchFields, ranked);
}
