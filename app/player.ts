// Playback (libmpv) + play queue + play modes + persisted playback state.
import * as ui from "drawgui";
import * as mpv from "mpv";
import * as sys from "sys";
import { dbg, DEBUG, base, shuffleInPlace, log } from "./util.js";
import type { PlayerState, PlayMode, Track } from "./model.js";
import { cfg, saveConfigSoon, loadQueue, saveQueueSoon, saveConfig, saveQueue, videoRendererMode } from "./config.js";
import { ensureTrack } from "./library.js";
import { isOnline, onlineTrack, onlineMapOf, loadOnlineMap } from "./online.js";
import * as video from "./video.js";
import * as plugins from "./plugins.js";
import * as S from "./store.js";
import { batch } from "drawgui/reactive";

export const MODES: PlayMode[] = ["seq", "loop", "one", "shuffle"];
export const MODE_NAME: Record<PlayMode, string> = { seq: "顺序播放", loop: "列表循环", one: "单曲循环", shuffle: "随机播放" };

// `pl` is a facade: scalar fields are backed by signals (S.*), so reads inside effects / JSX getters track them.
// queue edits are in place through S.queue.mutate().
S.mode.set(MODES.includes(cfg.mode) ? cfg.mode : "seq");
S.volume.set(cfg.volume ?? 100);
S.muted.set(!!cfg.muted);
const plPlain = {
  orig: null as Track[] | null, // queue order before shuffle (restored when leaving shuffle)
  errors: 0,
  startAt: 0, // restore position applied on the first play after a restart
};
export const pl = plPlain as unknown as PlayerState;
const sigs: Record<string, S.Sig> = { cur: S.cur, paused: S.paused, loaded: S.loaded, pos: S.pos, duration: S.duration, volume: S.volume, muted: S.muted, mode: S.mode, error: S.error, queue: S.queue };
for (const k of Object.keys(sigs)) {
  const sg = sigs[k];
  Object.defineProperty(pl, k, {
    enumerable: true,
    get: () => sg(),
    set: (v) => sg.set(v),
  });
}
const touchTrack = () => S.trackRev.update((n) => n + 1);
export const current = () => pl.queue[pl.cur] ?? null;

let lastMpvError = "";
export function init() {
  const ao = ui.env("MMPLAYER_AO"); // e.g. "null" for headless runs
  const dump = ui.env("MMPLAYER_VIDEO_DUMP");
  const vopt: Record<string, string> = {};
  if (ao) vopt["ao"] = ao;
  if (dump) { vopt["vid"] = "auto"; vopt["vo"] = "libmpv"; } // dump probe: select a video track and route it to the SW render API
  // GL render path: allow hardware decode - vo_libmpv's GL backend consumes hw frames
  // directly (mpv falls back to copy on its own if the interop fails). cpu/SW keeps
  // mod_mpv's platform default (*-copy: the SW render VO needs CPU-side frames).
  if (videoRendererMode() !== "cpu") vopt["hwdec"] = "auto-safe";
  mpv.create(vopt);
  mpv.setProperty("volume", pl.volume);
  mpv.setProperty("mute", pl.muted);
  // network resilience (local files unaffected); unsupported options are only logged
  const tune: [string, any][] = [
    ["cache", "yes"], ["demuxer-max-bytes", "32MiB"], ["demuxer-readahead-secs", 30], ["cache-secs", 60],
    ["network-timeout", 20],
    ["stream-lavf-o", "reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=10"],
  ];
  for (const [k, v] of tune) { try { mpv.setProperty(k, v); } catch (e) { dbg("unsupported " + k + ": " + (e as Error).message); } }
  mpv.onEvent(onMpv);
  for (const p of ["time-pos", "duration", "pause"]) mpv.observe(p);
}

function onMpv(e: any) {
  if (e.event === "file-loaded") {
    // Video-frame dump probe (MMPLAYER_VIDEO_DUMP=path renders one SW frame after load).
    const dump = ui.env("MMPLAYER_VIDEO_DUMP");
    if (dump) {
      setTimeout(() => {
        try {
          const r = mpv.renderToFile({ w: 320, h: 180, path: dump });
          if ("frame" in r) console.log(`video-dump-failed: ${r.error ?? "no video frame (audio track?)"}`);
          else console.log(`video-frame: ${dump} ${r.bytes} bytes`);
        } catch (err) { console.log(`video-dump-failed: ${(err as Error).message}`); }
      }, 600); // let the decoder produce the first frame
    }
    return;
  }
  if (e.event === "log") {
    if (DEBUG) console.log(`mpv[${e.prefix}] ${e.level}: ${e.text.trimEnd()}`);
    if (e.level === "error" || e.level === "fatal") lastMpvError = e.text.trim();
    return;
  }
  if (e.event === "property-change") {
    if (e.name === "time-pos" && e.value !== null) {
      pl.pos = e.value;
      posSaveTick();
    } else if (e.name === "duration" && e.value !== null) {
      pl.duration = e.value;
      const t = current();
      if (t && !t.dur) t.dur = e.value;
    } else if (e.name === "pause") {
      pl.paused = e.value === true;
    }
  } else if (e.event === "end-file" && (e.reason === "eof" || e.reason === "error") && tryRecover(e.reason)) {
    log("player: end-file reason=" + e.reason + " tryRecover=true (return)");
    return;
  } else if (e.event === "end-file" && e.reason === "eof") {
    log("player: end-file eof -> onEnded()");
    onEnded();
  } else if (e.event === "end-file" && e.reason === "error") {
    if (tryBackup()) return;
    const t = current();
    const why = (e.error ?? "error") + (lastMpvError ? " (" + lastMpvError + ")" : "");
    if (t && isOnline(t) && nextLine(t, why)) return; // the plugin has other lines for this item: try the next one
    pl.error = "无法播放 " + (t ? t.title : "") + "：" + why;
    pl.errors++;
    pl.loaded = false;
    skipAfterError();
  }
}
// online auto-recovery: live streams restart (re-resolved URL, backoff, 5 tries, counter reset after 30 s of playback);
// non-live songs retry once from the current position after a mid-play error
let recTries = 0;
let recPlayAt = 0;
let recOnceGen = -1;
function tryRecover(reason: string): boolean {
  const t = current();
  const s = srcState;
  if (!t || !isOnline(t) || !s || s.gen !== playGen || !pl.loaded) return false;
  const g = playGen;
  if (eff(t).song?.live === true) {
    if (Date.now() - recPlayAt > 30000) recTries = 0;
    if (recTries >= 5) { pl.error = "直播中断，重试失败：" + t.title; pl.loaded = false; pl.paused = true; return true; }
    const delay = 1000 * 2 ** recTries++;
    dbg(`live ${reason}: retry ${recTries} in ${delay}ms`);
    setTimeout(() => {
      if (g !== playGen) return;
      recPlayAt = Date.now();
      startOnline(t, 0, g);
    }, delay);
    return true;
  }
  if (reason === "error" && recOnceGen !== g && s.i + 1 >= s.urls.length && pl.pos > 0) {
    recOnceGen = g;
    dbg("retry once at " + pl.pos);
    startOnline(t, pl.pos, g);
    return true;
  }
  return false;
}
// skip broken files, but not forever (3 in a row), and only if the user did not start something else meanwhile
function skipAfterError() {
  const g = playGen;
  if (pl.errors < 3 && pl.cur + 1 < pl.queue.length) setTimeout(() => g === playGen && next(true), 300);
}

// --- online songs: the media URL is resolved at play time (never stored) ------------------------------------------
let playGen = 0; // bumps on every play request: a late resolve of an older request is dropped
let resolving = false;
let srcState: { gen: number; urls: string[]; i: number; opts: string[]; hs: string[]; startAt: number; meta: SourceMeta } | null = null;
/** facts the plugin reported for the resolved stream (details dialog) */
export interface SourceMeta { key: string; line?: string; kind?: string; quality?: string; mime?: string; host?: string; audioHost?: boolean; backups: number }
const hostOf = (u: unknown) => (typeof u === "string" ? u.replace(/^[a-z]+:\/\/([^\/?#]+).*$/i, "$1") : undefined);
/** stream facts of the online item that is currently resolved (null for anything else) */
export const sourceMeta = (t: Track): SourceMeta | null => (srcState && srcState.meta.key === t.path ? srcState.meta : null);
const u8len = (s: string) => unescape(encodeURIComponent(s)).length;
const opt = (k: string, v: string) => `${k}=%${u8len(v)}%${v}`; // mpv option syntax with explicit byte length (no escaping issues)
const okUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\/\S+$/i.test(u);

// http-header-fields is a global string list (values may hold commas): set it with change-list before every loadfile, cleared for everything else
function setHeaders(hs: string[]) {
  try {
    mpv.command(["change-list", "http-header-fields", "clr", ""]);
    for (const h of hs) mpv.command(["change-list", "http-header-fields", "append", h]);
  } catch (e) { dbg("http-header-fields: " + (e as Error).message); }
}
function loadUrl(url: string, opts: string[], startAt: number, hs: string[]) {
  setHeaders(hs);
  const o = opts.slice();
  dbg("loadfile " + url.replace(/^(https?:\/\/[^\/?#]+).*$/i, "$1") + " headers=" + hs.length + " opts=" + opts.length + " startAt=" + startAt);
  try { const px = sys.proxyFor(url); dbg("mpv proxy: " + (px || "none")); if (px) o.push(opt("http-proxy", /^[a-z]+:\/\//i.test(px) ? px : "http://" + px)); } catch (e) { dbg("proxyFor: " + (e as Error).message); }
  if (startAt > 0) o.push("start=" + startAt);
  mpv.command(["loadfile", url, "replace", "-1", o.join(",")]);
}
function tryBackup(): boolean {
  const s = srcState;
  if (!s || s.gen !== playGen || s.i + 1 >= s.urls.length) return false;
  s.i++;
  dbg("backup url " + s.i);
  try { loadUrl(s.urls[s.i], s.opts, s.startAt, s.hs); return true; } catch { return false; }
}
function failPlay(t: Track, msg: string) {
  pl.error = "无法播放 " + t.title + "：" + msg;
  pl.errors++;
  pl.loaded = false;
  pl.paused = true;
  skipAfterError();
}
function startOnline(t: Track, startAt: number, gen: number) {
  const o = eff(t);
  const info = S.plugins.peek().find((p) => p.id === o.plugin);
  if (!info || (info.type !== "music" && info.type !== "video") || info.status !== "ok" || !info.enabled) return failPlay(t, `插件 ${o.plugin} 不可用`);
  resolving = true;
  const lid = lineSel.get(t.path);
  plugins.call<any>(o.plugin, "getMediaSource", o.song, ((cfg.onlineQuality as Record<string, string> | undefined) ?? {})[o.plugin] ?? null, lid ?? null).then((r) => {
    if (gen !== playGen) return; // user moved on
    resolving = false;
    if (r?.line && typeof r.line === "object" && r.line.id != null) lineTried(gen).add(String(r.line.id));
    else if (lid) lineTried(gen).add(lid);
    dbg("getMediaSource ok: " + (okUrl(r?.url) ? "url" : "no url") + ", backups=" + (Array.isArray(r?.backupUrls) ? r.backupUrls.length : 0));
    const urls = [r?.url, ...(Array.isArray(r?.backupUrls) ? r.backupUrls.slice(0, 8) : [])].filter(okUrl);
    if (!okUrl(r?.url) || !urls.length) return batch(() => { if (!nextLine(t, "插件没有返回有效的 http(s) 地址")) failPlay(t, "插件没有返回有效的 http(s) 地址"); });
    const opts: string[] = [];
    const hs: string[] = [];
    const h = r.headers && typeof r.headers === "object" ? r.headers : {};
    for (const k of Object.keys(h)) {
      const v = String(h[k]);
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k) || /[\r\n]/.test(v)) continue;
      const lk = k.toLowerCase();
      if (lk === "user-agent") opts.push(opt("user-agent", v));
      else if (lk === "referer" || lk === "referrer") opts.push(opt("referrer", v));
      else hs.push(`${k}: ${v}`);
    }
    if (okUrl(r.audioUrl)) opts.push(opt("audio-file", r.audioUrl)); // separate audio stream of a DASH-style video
    batch(() => {
      lastMpvError = "";
      const q = r.quality && typeof r.quality === "object" ? r.quality : null;
      srcState = { gen, urls, i: 0, opts, hs, startAt: o.song?.live === true ? 0 : startAt, meta: { key: t.path, line: r.line && typeof r.line === "object" ? String(r.line.label ?? r.line.id ?? "") || undefined : undefined, kind: typeof r.kind === "string" ? r.kind : undefined, quality: q ? String(q.label ?? q.id ?? "") || undefined : undefined, mime: typeof r.mime === "string" ? r.mime : undefined, host: hostOf(r.url), audioHost: okUrl(r.audioUrl), backups: urls.length - 1 } };
      try {
        loadUrl(urls[0], opts, srcState.startAt, hs);
        mpv.setProperty("pause", false);
        pl.paused = false;
        pl.loaded = true;
      } catch (err) { failPlay(t, (err as Error).message); }
      touchTrack();
    });
  }, (err) => {
    if (gen !== playGen) return;
    resolving = false;
    dbg("getMediaSource failed: " + String((err as Error)?.message ?? err));
    const msg = String((err as Error)?.message ?? err);
    batch(() => { if (!nextLine(t, msg)) failPlay(t, msg); touchTrack(); });
  });
}

// --- source swap (换源): play a same-named item from another plugin / source instead, for this item only (memory only) ---
const swapSel = new Map<string, { plugin: string; song: any }>(); // item key -> the replacement the user chose
/** what actually plays for the track: the swapped-in item, else its own */
export const eff = (t: Track): { plugin: string; song: any } => swapSel.get(t.path) ?? t.online!;
export const swapOf = (t: Track): { plugin: string; song: any } | null => swapSel.get(t.path) ?? null;
/** pick a replacement (null = back to the original); the playing item reloads at the current position */
export function setSwap(t: Track, to: { plugin: string; song: any } | null) {
  if (!t.online) return;
  if (to) swapSel.set(t.path, to); else swapSel.delete(t.path);
  lineSel.delete(t.path);
  if (current() === t && S.started.peek()) {
    const g = ++playGen;
    srcState = null;
    try { mpv.command(["stop"]); } catch (e) {}
    pl.loaded = false;
    startOnline(t, pl.pos, g);
  }
}

// --- lines (线路): other ways to get the SAME item from the same plugin (getLines / getMediaSource's 3rd argument) ---
const lineSel = new Map<string, string>(); // item key -> chosen line id (memory only)
let lineTriedState: { gen: number; ids: Set<string> } = { gen: -1, ids: new Set() };
const lineTried = (gen: number) => (lineTriedState.gen === gen ? lineTriedState.ids : (lineTriedState = { gen, ids: new Set() }).ids);
/** the item belongs to a plugin that implements getLines */
export const canLines = (t: Track | null | undefined): boolean =>
  !!t && !!t.online && !!S.plugins().find((p) => p.id === eff(t).plugin)?.capabilities.includes("getLines");
export async function listLines(t: Track): Promise<{ id: string; label: string }[]> {
  const ls: any = await plugins.call(eff(t).plugin, "getLines", eff(t).song);
  return (Array.isArray(ls) ? ls : []).filter((l: any) => l && l.id != null).map((l: any) => ({ id: String(l.id), label: String(l.label ?? l.id) }));
}
export const lineOf = (t: Track): string | null => lineSel.get(t.path) ?? null;
/** pick a line; the playing item reloads at the current position */
export function setLine(t: Track, id: string) {
  lineSel.set(t.path, id);
  if (current() === t && S.started.peek()) {
    const g = ++playGen;
    srcState = null;
    try { mpv.command(["stop"]); } catch (e) {}
    pl.loaded = false;
    startOnline(t, pl.pos, g);
  }
}
/** preset the line of items that are not playing yet (no reload): the online video detail page picks the
 *  line before the episode queue is built; startOnline reads lineSel by track path when each item starts */
export function preselectLine(path: string, id: string) { lineSel.set(path, id); }
/** the current line failed: ask the plugin for its lines and start the next untried one; false = this plugin has no lines (caller fails the item) */
function nextLine(t: Track, why: string): boolean {
  if (!canLines(t)) return false;
  const g = playGen, tried = lineTried(g);
  listLines(t).then((ls) => {
    if (g !== playGen) return;
    const cur = lineSel.get(t.path) ?? ls[0]?.id;
    if (cur) tried.add(cur);
    const nx = ls.find((l) => !tried.has(l.id));
    if (!nx) return batch(() => failPlay(t, why));
    dbg("next line: " + nx.id);
    batch(() => { lineSel.set(t.path, nx.id); startOnline(t, pl.pos, g); });
  }, () => batch(() => failPlay(t, why)));
  return true;
}

function onEnded() {
  pl.errors = 0;
  log("player: onEnded() mode=" + pl.mode + " cur=" + pl.cur + " queueLen=" + pl.queue.length);
  // Work out what plays next BEFORE touching the overlay: playIndex0() shows/hides it
  // itself (video -> video keeps the overlay open and show() early-returns; an audio
  // track hides it), so a blind video.hide() here would close + reopen the popup on
  // every loop and can flash the last frame during the rebuild.
  let next = -1; // -1 = seq reached the end of the queue: playback stops
  if (pl.mode === "one") next = pl.cur;
  else if (pl.cur + 1 < pl.queue.length) next = pl.cur + 1;
  else if (pl.mode === "loop" || pl.mode === "shuffle") {
    if (pl.mode === "shuffle" && pl.queue.length > 1) reshuffle(false);
    next = 0;
  }
  const nt = next >= 0 ? pl.queue[next] : null;
  const nextIsVideo = !!nt && video.isVideoTrack(nt);
  log("player: onEnded() next=" + next + " nextIsVideo=" + nextIsVideo);
  if (!nextIsVideo) video.hide(); // seq end, or the next track is audio/online: nothing re-shows it
  if (next < 0) {
    pl.paused = true;
    pl.loaded = false;
    pl.pos = 0;
    return;
  }
  playIndex(next);
}

// --- playing --------------------------------------------------------------------------------------------
function playIndex0(i: number, startAt = 0) {
  if (i < 0 || i >= pl.queue.length) return;
  S.started.set(true);
  const gen = ++playGen;
  resolving = false;
  srcState = null;
  recTries = 0;
  recPlayAt = Date.now();
  pl.cur = i;
  pl.pos = startAt;
  pl.duration = pl.queue[i].dur || 0;
  pl.error = "";
  lastMpvError = "";
  const t = pl.queue[i];
  if (isOnline(t)) {
    try { mpv.command(["stop"]); } catch (e) {}
    if (video.isVideoTrack(t)) video.show(t); else video.hide();
    pl.loaded = false;
    dbg("resolve " + t.path);
    startOnline(t, startAt, gen);
    touchTrack();
    persist();
    return;
  }
  dbg("loadfile " + t.path);
  setHeaders([]);
  // local video files get the fullscreen overlay; anything else hides it
  // (online sources: MVP is audio-only)
  if (video.isVideoPath(t.path)) { log("player: video.show() " + base(t.path)); video.show(t); }
  else { log("player: video.hide() (audio track)"); video.hide(); }
  try {
    mpv.command(startAt > 0 ? ["loadfile", t.path, "replace", "-1", "start=" + startAt] : ["loadfile", t.path]);
    mpv.setProperty("pause", false);
    pl.paused = false; // the pause observer does not fire when mpv's property did not change
    pl.loaded = true;
  } catch (err) {
    pl.error = "无法播放 " + t.title + "：" + (err as Error).message;
  }
  touchTrack();
  persist();
}

// Replace the queue with `tracks` and start at `index` (shuffle mode: starts there, rest shuffled).
export function playList(tracks: Track[], index = 0) {
  if (!tracks.length) return;
  const first = tracks[index];
  pl.orig = null;
  pl.queue = tracks.slice();
  if (pl.mode === "shuffle") {
    pl.orig = tracks.slice();
    shuffleKeep(first);
    index = 0;
  }
  playIndex(index);
}
export function playShuffled(tracks: Track[]) {
  if (!tracks.length) return;
  setMode("shuffle");
  playList(tracks, Math.floor(Math.random() * tracks.length));
}
function shuffleKeep(first: Track | null) {
  const rest = pl.queue.filter((t) => t !== first);
  shuffleInPlace(rest);
  pl.queue = first ? [first, ...rest] : rest;
  pl.cur = first ? 0 : pl.cur;
}
function reshuffle(keepCurrent: boolean) {
  const t = current();
  if (keepCurrent && t) shuffleKeep(t);
  else {
    S.queue.mutate((q) => shuffleInPlace(q));
    pl.cur = -1;
  }
}

export function togglePause() {
  if (pl.cur < 0) return pl.queue.length ? playIndex(0) : undefined;
  if (resolving) return;
  if (!pl.loaded) return playIndex(pl.cur, pl.startAt || (pl.pos > 1 ? pl.pos : 0)), (pl.startAt = 0);
  mpv.setProperty("pause", !pl.paused);
}
export function next(auto = false) {
  if (!pl.queue.length) return;
  if (pl.cur + 1 < pl.queue.length) return playIndex(pl.cur + 1);
  if (pl.mode === "loop" || pl.mode === "shuffle" || pl.mode === "one") {
    if (pl.mode === "shuffle" && pl.queue.length > 1) reshuffle(false);
    return playIndex(0);
  }
}
export function prev() {
  if (!pl.queue.length) return;
  if (pl.pos > 3 && pl.loaded) return seekTo(0);
  playIndex(pl.cur > 0 ? pl.cur - 1 : pl.mode === "seq" ? 0 : pl.queue.length - 1);
}
export function seekTo(sec: number) {
  sec = Math.max(0, sec);
  if (current()?.online?.song?.live === true) return; // live streams have no timeline
  if (!pl.loaded) {
    pl.startAt = sec;
    pl.pos = sec;
    return;
  }
  try { mpv.command(["seek", String(sec), "absolute"]); } catch (e) { dbg("seek: " + (e as Error).message); } // nothing loaded (e.g. the stream failed to open): not fatal
}
export const seekFrac = (f: number) => pl.duration > 0 && seekTo(f * pl.duration);
export function setVolume(frac: number) {
  pl.volume = Math.round(Math.max(0, Math.min(1, frac)) * 100);
  mpv.setProperty("volume", pl.volume);
  cfg.volume = pl.volume;
  saveConfigSoon();
}
export function toggleMute() {
  pl.muted = !pl.muted;
  mpv.setProperty("mute", pl.muted);
  cfg.muted = pl.muted;
  saveConfigSoon();
}

// --- modes ---------------------------------------------------------------------------------------------------
function setMode0(m: PlayMode) {
  if (m === pl.mode) return;
  const was = pl.mode;
  pl.mode = m;
  if (m === "shuffle") {
    pl.orig = pl.queue.slice();
    if (pl.queue.length > 1) shuffleKeep(current());
  } else if (was === "shuffle" && pl.orig) {
    const cur = current();
    const set = new Set(pl.queue);
    const keep = pl.orig.filter((t) => set.has(t));
    for (const t of pl.queue) if (!keep.includes(t)) keep.push(t); // tracks added while shuffled
    pl.queue = keep;
    pl.cur = cur ? keep.indexOf(cur) : -1;
    pl.orig = null;
  }
  cfg.mode = m;
  saveConfigSoon();
  persist();
}
export const cycleMode = () => setMode(MODES[(MODES.indexOf(pl.mode) + 1) % MODES.length]);

// --- queue editing ---------------------------------------------------------------------------------------------
export function enqueue(tracks: Track[]) {
  if (!tracks.length) return;
  S.queue.mutate((q) => q.push(...tracks));
  if (pl.orig) pl.orig.push(...tracks);
  if (pl.cur < 0) pl.cur = 0;
  persist();
}
export function playNext(tracks: Track[]) {
  if (!tracks.length) return;
  if (!pl.queue.length) return enqueue(tracks);
  S.queue.mutate((q) => q.splice(pl.cur + 1, 0, ...tracks));
  if (pl.orig) pl.orig.push(...tracks);
  persist();
}
export function removeAt(i: number) {
  if (i < 0 || i >= pl.queue.length) return;
  const [t] = S.queue.mutate((q) => q.splice(i, 1));
  if (pl.orig) pl.orig.splice(pl.orig.indexOf(t!), 1);
  if (i < pl.cur) pl.cur--;
  else if (i === pl.cur) {
    if (pl.cur >= pl.queue.length) pl.cur = pl.queue.length - 1;
    if (pl.queue.length) playIndex(pl.cur);
    else stop();
  }
  persist();
}
export function move(i: number, d: number) {
  const j = i + d;
  if (i < 0 || j < 0 || i >= pl.queue.length || j >= pl.queue.length) return i;
  S.queue.mutate((q) => ([q[i], q[j]] = [q[j], q[i]]));
  if (pl.cur === i) pl.cur = j;
  else if (pl.cur === j) pl.cur = i;
  persist();
  return j;
}
export function clearQueue() {
  stop();
  pl.queue = [];
  pl.orig = null;
  pl.cur = -1;
  persist();
  touchTrack();
}
function stop0() {
  log("player: stop() video.hide()");
  video.hide();
  try { mpv.command(["stop"]); } catch (e) {}
  S.started.set(false);
  pl.loaded = false;
  pl.paused = true;
  pl.pos = 0;
  pl.duration = 0;
}
export function jumpTo(i: number) {
  playIndex(i);
}

// --- persistence ------------------------------------------------------------------------------------------------------
const queueDoc = () => {
  const items = pl.queue.map((t) => t.path), orig = pl.orig ? pl.orig.map((t) => t.path) : null;
  const online = onlineMapOf(orig ? [...items, ...orig] : items); // only referenced entries
  return online ? { items, orig, online } : { items, orig };
};
function persist() {
  cfg.current = pl.cur;
  saveConfigSoon();
  saveQueueSoon(queueDoc);
}
let lastPosSave = 0;
function posSaveTick() {
  const now = Date.now();
  if (now - lastPosSave < 5000) return;
  lastPosSave = now;
  cfg.pos = pl.pos;
  saveConfigSoon();
}
export function flush() {
  cfg.current = pl.cur;
  cfg.pos = pl.pos;
  cfg.mode = pl.mode;
  saveConfig();
  saveQueue(queueDoc());
}
// restore the saved queue paused: nothing is loaded into mpv until the user presses play
function restore0() {
  const q = loadQueue();
  loadOnlineMap(q.online);
  pl.queue = (q.items ?? []).map(ensureTrack);
  pl.orig = pl.mode === "shuffle" && q.orig ? q.orig.map(ensureTrack) : null;
  if (pl.mode === "shuffle" && !pl.orig) pl.orig = pl.queue.slice();
  pl.cur = Number.isInteger(cfg.current) && cfg.current < pl.queue.length ? cfg.current : -1;
  pl.pos = pl.cur >= 0 ? cfg.pos || 0 : 0;
  pl.startAt = pl.pos;
  pl.duration = current()?.dur || 0;
  pl.loaded = false;
  touchTrack();
}

export const playIndex = (i: number, startAt = 0) => batch(() => playIndex0(i, startAt));

export const setMode = (m: PlayMode) => batch(() => setMode0(m));

export const stop = () => batch(() => stop0());

export const restore = () => batch(() => restore0());

// --- API for online browsing (songs come from music plugin `pluginId`) -------------------------------------------------------
const tracksOf = (songs: any[], pluginId: string) => songs.filter((s) => s && s.id != null && s.id !== "").map((s) => onlineTrack(pluginId, s));
/** replace the queue with `songs` and start at `index` (like playList for library lists) */
export function playOnline(songs: any[], index: number, pluginId: string) {
  const tracks = tracksOf(songs, pluginId);
  if (tracks.length) playList(dedupe(tracks), Math.max(0, Math.min(index, tracks.length - 1)));
}
/** append (or insert after the current track with `next`); `play` replaces the queue and starts the first */
export function addOnline(songs: any[], pluginId: string, o: { play?: boolean; next?: boolean } = {}) {
  const tracks = dedupe(tracksOf(songs, pluginId));
  if (o.play) return playList(tracks, 0);
  if (o.next) return playNext(tracks.filter((t) => !pl.queue.includes(t)));
  enqueue(tracks.filter((t) => !pl.queue.includes(t)));
}
const dedupe = (ts: Track[]) => [...new Set(ts)];
/** append tracks to the queue (same as enqueue) */
export const queueAdd = enqueue;

// --- quality of the current online item (plugin getQualities / getMediaSource(song, qualityId)) ---------------
/** the track is an online non-live item of a plugin that can list qualities */
export const canQuality = (t: Track | null | undefined): boolean =>
  !!t && !!t.online && eff(t).song?.live !== true && !!S.plugins().find((p) => p.id === eff(t).plugin)?.capabilities.includes("getQualities");
export const qualityOf = (pluginId: string): string | null => {
  const m = cfg.onlineQuality as Record<string, string> | undefined;
  return m && typeof m[pluginId] === "string" ? m[pluginId] : null;
};
export async function listQualities(t: Track): Promise<{ id: string; label: string }[]> {
  const qs: any = await plugins.call(eff(t).plugin, "getQualities", eff(t).song);
  return (Array.isArray(qs) ? qs : []).filter((q: any) => q && q.id != null).map((q: any) => ({ id: String(q.id), label: String(q.label ?? q.id) }));
}
/** store the choice per plugin (null = highest available); the playing item reloads at the current position */
export function setQuality(t: Track, id: string | null) {
  const m = { ...((cfg.onlineQuality as Record<string, string>) ?? {}) };
  if (id === null) delete m[eff(t).plugin]; else m[eff(t).plugin] = id;
  cfg.onlineQuality = m;
  saveConfig();
  if (current() === t && S.started.peek()) {
    const g = ++playGen;
    srcState = null;
    try { mpv.command(["stop"]); } catch (e) {}
    pl.loaded = false;
    startOnline(t, pl.pos, g);
  }
}
