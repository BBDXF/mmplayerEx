// Lyrics from plugins (andyplayer format): cache + parallel searchLyrics + host-side scoring + getLyricById.
// Data layer only; the caller (watch) reloads the lyric view when a lyric arrives.
import * as sys from "sys";
import { effect, untrack } from "drawgui/reactive";
import { cacheDir } from "./config.js";
import { enabledOf, call } from "./plugins.js";
import * as S from "./store.js";
import type { Track } from "./model.js";
import { stem, base, dbg } from "./util.js";

const NEG_MS = 3 * 24 * 3600 * 1000;
const THRESHOLD = 0.72;

export interface Cand { id: string; title: string; artist: string; album?: string; durationMs?: number }
interface Query { keyword: string; title: string; artist: string; durationMs: number }

// ---- cache ----
function h32(s: string, seed: number) {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}
const keyOf = (title: string, artist: string) => {
  const s = norm(title) + "\u0001" + norm(artist);
  return h32(s, 0x811c9dc5) + h32(s, 0x1234567) + h32(s.split("").reverse().join(""), 0x9e3779b1);
};
const dir = () => cacheDir() + "/lyrics";
const nameOf = (t: Track) => ({ title: (t.title || stem(base(t.path))).trim(), artist: (t.artist || "").trim() });
const fileOf = (t: Track) => {
  if (t.online) { const k = t.path; return dir() + "/o" + h32(k, 0x811c9dc5) + h32(k, 0x1234567) + h32(k.split("").reverse().join(""), 0x9e3779b1); } // plugin + song id
  const n = nameOf(t);
  return dir() + "/" + keyOf(n.title, n.artist);
};
const isLrc = (s: unknown): s is string => typeof s === "string" && /\[\d{1,3}:\d{1,2}/.test(s);

/** cached plugin lyric text for a track, or "" */
export function cachedText(t: Track): string {
  try {
    const f = fileOf(t) + ".lrc";
    if (!sys.exists(f)) return "";
    const s = sys.readFile(f);
    return isLrc(s) ? s : "";
  } catch { return ""; }
}
/** Manual match: `<file>.manual` marks that the cached `.lrc` was picked by the user.
 *  Precedence (lyrics.ts find): manual pick > local .lrc > embedded tag > automatic plugin cache. */
export function manualText(t: Track): string {
  try { return sys.exists(fileOf(t) + ".manual") ? cachedText(t) : ""; } catch { return ""; }
}
function negFresh(t: Track) {
  try {
    const f = fileOf(t) + ".none";
    if (!sys.exists(f)) return false;
    const ts = parseInt(String(sys.readFile(f)), 10);
    return Number.isFinite(ts) && Date.now() - ts < NEG_MS;
  } catch { return false; }
}

// ---- matching ----
const VERSION_RE = /live|现场|演唱会|伴奏|instrumental|inst\.?|karaoke|remix|cover|翻唱|demo|acoustic|dj|纯音乐|off vocal/i;
const PROMO_RE = /完整版|无损|高清|hd|mv|官方|official|audio|lyrics?|歌词版/gi;

/** lowercase, NFKC, no punctuation / whitespace (CJK kept) */
function norm(s: string) {
  let r = String(s ?? "");
  try { r = r.normalize("NFKC"); } catch {}
  return r.toLowerCase().replace(/[\s\p{P}\p{S}_]+/gu, "");
}
/** split into base title and the set of version words found in brackets */
function splitTitle(s: string): { base: string; ver: string } {
  let ver = "";
  const raw = String(s ?? "").replace(PROMO_RE, " ");
  const base = raw.replace(/[(（\[【][^)）\]】]*[)）\]】]/g, (m) => { const mm = VERSION_RE.exec(m); if (mm) ver += mm[0].toLowerCase() + ","; return " "; });
  return { base: norm(base) || norm(raw), ver: ver.split(",").filter(Boolean).sort().join(",") };
}
function editSim(a: string, b: string) {
  const x = Array.from(a), y = Array.from(b);
  if (!x.length && !y.length) return 1;
  if (!x.length || !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[y.length] / Math.max(x.length, y.length);
}
const artistSet = (s: string) => new Set(String(s ?? "").split(/[\/,，、&;；]|\s+(?:feat\.?|ft\.?|x|and)\s+|\s{2,}/i).map(norm).filter(Boolean));
function artistScore(a: string, b: string) {
  const x = artistSet(a), y = artistSet(b);
  if (!x.size || !y.size) return 0.5;
  let n = 0;
  for (const v of x) if (y.has(v)) n++;
  return n / Math.max(x.size, y.size);
}

/** score in [-0.2, 1], or -1 when rejected */
export function scoreCand(c: Cand, q: { title: string; artist: string; durationMs: number; raw?: string }): number {
  const qt = splitTitle(q.title), ct = splitTitle(c.title);
  const cd = Number(c.durationMs) || 0, qd = q.durationMs || 0;
  let dur = 0.5;
  if (cd > 0 && qd > 0) {
    const d = Math.abs(cd - qd);
    if (d > 10000) return -1;
    dur = 1 - d / 10000;
  }
  let s = 0.6 * editSim(qt.base, ct.base) + 0.3 * artistScore(q.artist, c.artist) + 0.1 * dur;
  const raw = norm(q.raw ?? "");
  const nt = norm(c.title), na = norm(c.artist);
  if (raw && nt.length >= 2 && na.length >= 2 && raw.includes(nt) && raw.includes(na)) s = Math.max(s, 0.9 + 0.1 * dur);
  if (qt.ver !== ct.ver) s -= 0.2;
  return s;
}

// ---- lookup ----
async function searchRound(ids: string[], q: Query, state: { errored: boolean }): Promise<{ pid: string; c: Cand }[]> {
  const res = await Promise.all(ids.map(async (pid) => {
    try {
      const r = await call<unknown>(pid, "searchLyrics", q);
      if (!Array.isArray(r)) return [];
      return r.slice(0, 50).filter((x: any) => x && x.id != null && x.id !== "").map((x: any) => ({
        pid, c: { id: String(x.id), title: String(x.title ?? ""), artist: String(x.artist ?? ""), album: x.album, durationMs: Number(x.durationMs) || 0 } as Cand,
      }));
    } catch (e) {
      state.errored = true;
      // plugins.call() already wrote the error to pluginLogs
      return [];
    }
  }));
  return res.flat();
}

const inflight = new Map<string, Promise<string>>();

/** Look the lyric up through the lyrics plugins; resolves to LRC text ("" when none). Writes the cache / negative marker. */
export function lookup(t: Track): Promise<string> {
  const f = fileOf(t);
  let p = inflight.get(f);
  if (!p) {
    p = doLookup(t).catch((e) => { dbg("lyric lookup: " + e); return ""; }).finally(() => inflight.delete(f));
    inflight.set(f, p);
  }
  return p;
}

async function doLookup(t: Track): Promise<string> {
  const cached = cachedText(t);
  if (cached) return cached;
  const state = { errored: false };
  if (t.online) {
    const o = t.online;
    if (o.song?.live === true) return "";
    // the music plugin's own getLyric(song) first (only when it has that capability)
    const info = S.plugins.peek().find((p) => p.id === o.plugin);
    if (info && info.enabled && info.status === "ok" && info.capabilities.includes("getLyric")) {
      try {
        const lrc = await call<unknown>(o.plugin, "getLyric", { ...o.song, durationMs: Number(o.song?.duration) || 0 });
        if (isLrc(lrc)) { sys.mkdir(dir()); sys.writeFile(fileOf(t) + ".lrc", lrc); return lrc; }
      } catch (e) { state.errored = true; }
    }
  }
  const ids = enabledOf("lyrics");
  if (!ids.length) return "";
  if (negFresh(t)) return "";
  const { title, artist } = nameOf(t);
  const durationMs = t.dur > 0 ? Math.round(t.dur * 1000) : t.online ? Number(t.online.song?.duration) || 0 : 0;
  const rawName = t.online ? title : stem(base(t.path));
  const kws: string[] = [];
  for (const k of [(title + " " + artist).trim(), title, rawName]) if (k && !kws.includes(k)) kws.push(k);
  const tried = new Set<string>();
  for (const keyword of kws) {
    const cs = await searchRound(ids, { keyword, title, artist, durationMs }, state);
    const scored = cs
      .map((x, i) => ({ ...x, i, s: scoreCand(x.c, { title, artist, durationMs, raw: keyword === rawName ? rawName : keyword }) }))
      .filter((x) => x.s >= THRESHOLD)
      .sort((a, b) => (Math.abs(b.s - a.s) <= 0.02 ? ids.indexOf(a.pid) - ids.indexOf(b.pid) || a.i - b.i : b.s - a.s));
    if (!scored.length) continue;
    let n = 0;
    for (const x of scored) {
      const k = x.pid + "\u0000" + x.c.id;
      if (tried.has(k)) continue;
      if (n++ >= 3) break;
      tried.add(k);
      try {
        const lrc = await call<unknown>(x.pid, "getLyricById", x.c.id);
        if (isLrc(lrc)) {
          sys.mkdir(dir());
          sys.writeFile(fileOf(t) + ".lrc", lrc);
          return lrc;
        }
      } catch (e) {
        state.errored = true;
      }
    }
    break; // an acceptable candidate existed in this round: do not change keyword
  }
  if (!state.errored) { sys.mkdir(dir()); sys.writeFile(fileOf(t) + ".none", String(Date.now())); }
  return "";
}

// ---- manual matching (Now Playing "match lyrics") ----
export interface Scored { pid: string; plugin: string; c: Cand; score: number }
export interface SearchResult { items: Scored[]; errors: { pid: string; plugin: string; msg: string }[]; plugins: number }
const pluginName = (pid: string) => S.plugins.peek().find((p) => p.id === pid)?.name || pid;
/** default search text for a track */
export const defaultKeyword = (t: Track) => { const n = nameOf(t); return (n.title + " " + n.artist).trim(); };
const durOf = (t: Track) => (t.dur > 0 ? Math.round(t.dur * 1000) : t.online ? Number(t.online.song?.duration) || 0 : 0);

/** Search all enabled lyrics plugins with `keyword`; no threshold, sorted by score (duration-rejected ones last). */
export async function searchCandidates(t: Track, keyword: string): Promise<SearchResult> {
  const ids = enabledOf("lyrics");
  const { title, artist } = nameOf(t), durationMs = durOf(t);
  const kw = keyword.trim() || defaultKeyword(t);
  const out: SearchResult = { items: [], errors: [], plugins: ids.length };
  await Promise.all(ids.map(async (pid) => {
    try {
      const r = await call<unknown>(pid, "searchLyrics", { keyword: kw, title, artist, durationMs });
      if (!Array.isArray(r)) return;
      for (const x of r.slice(0, 50)) {
        if (!x || x.id == null || x.id === "") continue;
        const c: Cand = { id: String(x.id), title: String(x.title ?? ""), artist: String(x.artist ?? ""), album: x.album ? String(x.album) : undefined, durationMs: Number(x.durationMs) || 0 };
        out.items.push({ pid, plugin: pluginName(pid), c, score: scoreCand(c, { title, artist, durationMs, raw: kw }) });
      }
    } catch (e) {
      out.errors.push({ pid, plugin: pluginName(pid), msg: String((e as Error)?.message ?? e).replace(/^Error:\s*/, "") });
    }
  }));
  const order = (pid: string) => ids.indexOf(pid);
  out.items.sort((a, b) => (a.score < 0) !== (b.score < 0) ? (a.score < 0 ? 1 : -1) : b.score - a.score || order(a.pid) - order(b.pid));
  return out;
}

/** Search ONE lyrics plugin (the online page's lyrics category). */
export async function searchOne(pid: string, keyword: string): Promise<Cand[]> {
  const kw = keyword.trim();
  const r = await call<unknown>(pid, "searchLyrics", { keyword: kw, title: kw, artist: "", durationMs: 0 });
  const out: Cand[] = [];
  if (Array.isArray(r)) for (const x of r.slice(0, 50)) {
    if (!x || x.id == null || x.id === "") continue;
    out.push({ id: String(x.id), title: String(x.title ?? ""), artist: String(x.artist ?? ""), album: x.album ? String(x.album) : undefined, durationMs: Number(x.durationMs) || 0 });
  }
  return out;
}
/** The LRC text of a candidate (throws a readable Error when there is none). */
export async function fetchLrc(pid: string, c: Cand): Promise<string> {
  const lrc = await call<unknown>(pid, "getLyricById", c.id);
  if (!isLrc(lrc)) throw new Error("该歌词没有时间轴或为空");
  return lrc;
}

/** Fetch the chosen lyric and store it as the track's manual lyric. Resolves to the LRC text; throws a readable Error. */
export async function applyCandidate(t: Track, pid: string, c: Cand): Promise<string> {
  return applyText(t, await fetchLrc(pid, c));
}
export function applyText(t: Track, lrc: string): string {
  const f = fileOf(t);
  sys.mkdir(dir());
  sys.writeFile(f + ".lrc", lrc);
  sys.writeFile(f + ".manual", String(Date.now()));
  try { sys.remove(f + ".none"); } catch {}
  return lrc;
}

/** Whether the track has a manual pick */
export const hasManual = (t: Track) => { try { return sys.exists(fileOf(t) + ".manual"); } catch { return false; } };

/** Drop the manual pick (and the cached plugin lyric); automatic lookup may run again. No negative marker is written. */
export function clearManual(t: Track) {
  const f = fileOf(t);
  for (const x of [".lrc", ".manual", ".none"]) { try { if (sys.exists(f + x)) sys.remove(f + x); } catch {} }
}

/** Start a background lookup whenever the playing track has no lyric; `have(t)` tells whether it does, `done` reloads the view. */
export function watch(current: () => Track | null, have: (t: Track) => boolean, done: (t: Track) => void) {
  effect(() => {
    S.trackRev();
    S.plugins(); // plugins load shortly after start
    untrack(() => {
      const t = current();
      if (!t) return;
      setTimeout(() => {
        if (current() !== t || have(t)) return;
        lookup(t).then((txt) => { if (txt && current() === t) done(t); });
      }, 50);
    });
  });
}
