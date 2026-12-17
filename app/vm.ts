// View model: everything the views derive from the store + data modules (UI-free, signal based).
import { computed, signal } from "drawgui/reactive";
import { coverBytes } from "./covers.js";
import { loadLyrics, lineAt } from "./lyrics.js";
import * as S from "./store.js";
import * as L from "./library.js";
import * as PD from "./playlistdata.js";
import * as P from "./player.js";
import { searchItems } from "./search.js";
import { cmp, isVideo } from "./util.js";
import type { FoundLyrics, Group, GroupKind, Playlist, Track } from "./model.js";

export const GROUPS: Record<GroupKind, string> = { artists: "歌手", albums: "专辑", folders: "文件夹" };
export const TITLES: Record<string, string> = { all: "全部媒体", queue: "播放队列", settings: "设置", plugins: "插件", online: "在线", now: "正在播放", ...GROUPS };

export const kind = () => S.view().kind;
export const groupKind = computed<GroupKind | null>(() => (S.view().kind in GROUPS ? (S.view().kind as GroupKind) : null));
/** groups of the current artists / albums / folders view, filtered by the search box */
export const groups = computed<Group[]>(() => {
  const k = groupKind();
  S.libRev();
  if (!k) return [];
  const all = L.groupsOf(k);
  return searchItems(all, S.search(), (g) => [g.label], true);
});
export const curGroup = computed<Group | undefined>(() => (groupKind() ? groups().find((g) => g.key === S.view().arg) : undefined));
export const curPlaylist = computed<Playlist | undefined>(() => {
  const all = S.playlists();
  return S.view().kind === "playlist" ? all.find((p) => p.id === S.view().arg) : undefined;
});

/** artist narrowing of the music page (null = all artists); lives only while view = all/audio */
export const artistFilter = signal<string | null>(null);
export const isMusicPage = () => S.view().kind === "all" && S.view().arg === "audio";

export type Source =
  | { mode: "lib" | "group" | "queue"; tracks: Track[]; playlist?: undefined }
  | { mode: "online"; tracks: Track[]; playlist?: undefined }
  | { mode: "playlist"; tracks: Track[]; playlist: Playlist | undefined };
export const source = computed<Source>(() => {
  const k = S.view().kind;
  if (k === "queue") return { mode: "queue", tracks: S.queue() };
  if (k === "online") return { mode: "online", tracks: S.onlineRows() };
  if (k === "playlist") { S.playlists(); const p = curPlaylist(); // playlists are edited in place: curPlaylist() keeps its identity, so depend on the list itself
    return { mode: "playlist", playlist: p, tracks: p ? PD.playlistTracks(p) : [] }; }
  if (groupKind()) return { mode: "group", tracks: curGroup()?.tracks ?? [] };
  S.libRev();
  const t = S.view().arg; // "audio" | "video" narrows the all-media list by type
  return { mode: "lib", tracks: t === "video" ? L.lib.tracks.filter((x) => isVideo(x.path)) : t === "audio" ? L.lib.tracks.filter((x) => !isVideo(x.path) && (artistFilter() === null || x.artist === artistFilter())) : L.lib.tracks };
});

// --- sorting (in memory, per source kind: all songs / one group) ---
export interface Sort { c: number; asc: boolean }
export const sorts = signal<Record<string, Sort | null>>({});
export const sortKey = computed<string | null>(() => { const m = source().mode; return m === "lib" ? "all" : m === "group" ? "group" : null; });
export const sortOf = computed<Sort | null>(() => { const k = sortKey(); return k ? sorts()[k] ?? null : null; });
export const setSort = (s: Sort | null) => { const k = sortKey.peek(); if (k) sorts.update((o) => ({ ...o, [k]: s })); };
const KEY: (((t: Track) => string) | null)[] = [null, (t) => t.title, (t) => t.artist, (t) => t.album, null];

/** the rows shown in the songs table */
const shown = computed<{ r: Track[]; idx: number[] | null }>(() => {
  const src = source();
  const s = sortOf();
  if (src.mode === "queue" || src.mode === "playlist") {
    // the user's order is kept (unranked): the hits are a subsequence of the source; idx maps each shown row to its source index
    const q = S.search();
    if (!q) return { r: src.tracks, idx: null };
    const r = L.filterTracks(src.tracks, q, false), idx: number[] = [];
    for (let j = 0, k = 0; k < r.length; k++) { while (src.tracks[j] !== r[k]) j++; idx.push(j++); }
    return { r, idx };
  }
  let r = src.mode === "lib" ? L.filterTracks(src.tracks, S.search(), !(s && s.c > 0)) : src.tracks;
  if (s && s.c > 0) {
    const dir = s.asc ? 1 : -1;
    const key = KEY[s.c];
    r = r.slice(); // sort in place on a copy
    if (s.c === 4) r.sort((a, b) => (a.dur - b.dur) * dir);
    else if (key) r.sort((a, b) => cmp(key(a), key(b)) * dir);
  }
  return { r, idx: null };
});
export const rows = computed<Track[]>(() => shown().r);
/** source index of a shown row (queue / playlist keep the source list; elsewhere the row index) */
export const srcIndex = (row: number): number => shown.peek().idx?.[row] ?? row;

export const title = computed(() => {
  const k = S.view().kind;
  if (groupKind()) return curGroup()?.label || TITLES[k] || ""; // the selected album / artist / folder name
  if (k === "all") return S.view().arg === "video" ? "视频" : S.view().arg === "audio" ? "音乐" : TITLES.all;
  return k === "playlist" ? curPlaylist()?.name ?? "歌单" : TITLES[k] ?? "";
});
export const sub = computed(() => {
  const k = S.view().kind;
  if (k === "settings" || k === "now") return "";
  if (k === "plugins") { const l = S.plugins(); return l.length ? `${l.length} 个插件 · ${l.filter((p) => p.enabled).length} 个已启用` : ""; }
  const c = rows().length;
  if (k === "online") return c ? `${c} 首` : "";
  const gk = groupKind();
  if (gk) { const g = curGroup(); return g ? `${c} 首${g.sub ? " · " + g.sub : ""}` : `${groups().length} 个${GROUPS[gk]} · ${c} 首`; }
  if (k === "queue" || k === "playlist") return S.search() ? `${c} 首匹配` : `${c} 首`;
  S.libRev();
  return L.lib.scanning ? `${c} 项 · 扫描中 ${L.lib.done}/${L.lib.total}` : S.search() ? `${c} 项匹配` : `${c} 项${S.view().arg === "video" ? "视频" : S.view().arg === "audio" ? "音乐" : "媒体"}`;
});

// --- the playing track, its cover and lyrics (player bar + now-playing page) ---
/** the playing Track (changes only when it is another one) */
export const track = computed<Track | null>(() => (S.trackRev(), P.current()));
export const hasCover = computed(() => { S.coverRev(); const t = track(); return !!(t && coverBytes(t)); });
const lyricsRev = signal(0);
/** re-read the lyrics of the playing track (after the .lrc file changed) */
export const reloadLyrics = () => lyricsRev.update((v) => v + 1);
export const lyr = computed<FoundLyrics | null>(() => { lyricsRev(); const t = track(); try { return t ? loadLyrics(t) : null; } catch { return null; } });
/** index of the current synced lyric line (-1: none); only notifies when the line changes */
export const lyricLine = computed(() => { const l = lyr(); return l && l.synced ? lineAt(l.lines, S.pos()) : -1; });
export const lyricText = computed(() => { const l = lyr(), i = lyricLine(); return l && i >= 0 ? l.lines[i].text : ""; });
