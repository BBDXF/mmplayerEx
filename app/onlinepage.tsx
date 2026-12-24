// Online page ("在线"): source dropdown + search box + recommendation categories above the shared songs table (rows = S.onlineRows).
// Data: plugins.call (search / recommend / getRecommendCategories). Results are cached per (plugin, category|keyword) while the app runs;
// a generation counter drops responses of a query that was left. Nothing runs while the page is hidden (no timers, no polling).
// Type "hub" plugins add a homepage: a chip per hub in front of the category chips shows its getHome() sections; clicking an item
// calls homeAction(action) and executes the returned directive (play / album / video / search / text). A hub search fans out over
// other plugins; its results tag every item with extra.plugin, used here to build tracks / open albums against the source plugin.
import * as ui from "drawgui";
import { render, For, Show } from "drawgui/jsx";
import { computed, effect, signal, untrack } from "drawgui/reactive";
import * as PM from "./plugins.js";
import * as S from "./store.js";
import { cfg, saveConfig } from "./config.js";
import * as P from "./player.js";
import * as CV from "./coverview.js";
import { onlineTrack, trackFromSong } from "./online.js";
import * as LS from "./lyricsrc.js";
import { dropLyrics } from "./lyrics.js";
import * as VM from "./vm.js";
import type { PluginInfo, Track } from "./model.js";

const CAP = 1000, CAP_ALBUM = 2000, MAX_ENTRIES = 24;
const TYPE_LABEL: Record<string, string> = { song: "歌曲", album: "专辑", playlist: "歌单" };
const URL_RE = /^(https?:\/\/|BV|ml\d|mid:)/i;
interface Cat { id: string; name: string; children?: Cat[] }
interface CatState { status: "loading" | "ok" | "error"; error: string; list: Cat[]; group: string; leaf: string }
interface Entry {
  key: string; pid: string; sid: string; page: number; hasMore: boolean; status: "idle" | "loading" | "error"; error: string; loaded: boolean; note: string;
  seen: Set<string>; tracks: Track[]; albums: any[]; seenA: Set<string>; pane: "" | "songs" | "albums"; stype: string;
  album?: any; cap: number; truncated: boolean; pending?: Promise<void>;
  lines?: { id: string; label: string }[]; line?: string; // video detail: getLines of the first episode + the picked line
}
const newEntry = (key: string, pid: string, stype = "song", album?: any, sid = ""): Entry => ({ key, pid, sid, page: 1, hasMore: true, status: "idle", error: "", loaded: false, note: "", seen: new Set(), tracks: [], albums: [], seenA: new Set(), pane: "", stype, album, cap: album ? CAP_ALBUM : CAP, truncated: false });
const cnt = (e: Entry | null | undefined) => (e ? e.tracks.length + e.albums.length : 0);

const errMsg = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error:\s*/, "");

export function create(n: any, hooks: { addTo: (tracks: Track[], anchor: ui.Node) => void } = { addTo: () => {} }) {
  const shown = () => S.view().kind === "online";
  // category: 音乐 / 视频 / 歌词 - picks the plugin type the source dropdown lists
  const cat = signal<"music" | "video" | "lyrics">(cfg.onlineCategory === "video" || cfg.onlineCategory === "lyrics" ? cfg.onlineCategory : "music");
  const CAT_NAME = { music: "音乐", video: "视频", lyrics: "歌词" } as const;
  const srcs = computed<PluginInfo[]>(() => S.plugins().filter((p) => p.type === cat() && p.status === "ok" && p.enabled));
  const srcKey = computed(() => srcs().map((p) => p.id).join("\n"));
  const pid = signal<string>(typeof cfg.onlineSource === "string" ? cfg.onlineSource : "");
  const kw = signal("");
  const rev = signal(0); // bumps on every change of the current entry / category state
  const cats = new Map<string, CatState>();
  const entries = new Map<string, Entry>();
  const curEntry = signal<Entry | null>(null);
  let gen = 0;
  let field!: ui.TextField;

  // sub-sources of a plugin (its getSources: CMS sites, live lists, ...): a second dropdown picks one; it is passed to
  // getRecommendCategories / recommend / search as the last argument and is part of every cache key
  interface Sub { id: string; label: string }
  const subs = signal<Record<string, Sub[]>>({});
  const subSel = signal<Record<string, string>>(cfg.onlineSub && typeof cfg.onlineSub === "object" ? { ...(cfg.onlineSub as Record<string, string>) } : {});
  const subsOf = (id: string): Sub[] | undefined => subs.peek()[id];
  const effSid = (id = effPid()): string => { const l = subsOf(id); if (!l || !l.length) return ""; const c = subSel.peek()[id]; return l.some((x) => x.id === c) ? c : l[0].id; };
  const effPid = (): string => { const l = srcs.peek(); return l.some((p) => p.id === pid.peek()) ? pid.peek() : l[0]?.id ?? ""; };
  const info = (id: string) => srcs.peek().find((p) => p.id === id);
  const has = (id: string, cap: string) => !!info(id)?.capabilities.includes(cap);

  // --- hub: type "hub" plugins provide the homepage. getHome() returns sections of clickable items; clicking an
  // item calls homeAction(action), whose result is a directive the host executes. hubMode replaces the recommendation
  // browsing below with the homepage; the search box then runs the hub's own aggregate search instead. ---
  const hubs = computed<PluginInfo[]>(() => S.plugins().filter((p) => p.type === "hub" && p.status === "ok" && p.enabled));
  const hubSel = signal<string>(typeof cfg.onlineHub === "string" ? cfg.onlineHub : "");
  const hubMode = computed(() => hubSel() !== "" && hubs().some((h) => h.id === hubSel()));
  interface HomeItem { id: string; title: string; sub: string; tag: string; artwork: string; action: any }
  interface HomeSection { id: string; title: string; items: HomeItem[] }
  const home = signal<{ status: "idle" | "loading" | "ok" | "error"; error: string; sections: HomeSection[] }>({ status: "idle", error: "", sections: [] });
  let homeGen = 0;
  async function loadHome() {
    const id = hubSel.peek();
    if (!id) return;
    const g = ++homeGen;
    home.set({ status: "loading", error: "", sections: [] });
    try {
      const r: any = await PM.call(id, "getHome");
      if (g !== homeGen) return;
      const sections: HomeSection[] = (Array.isArray(r?.sections) ? r.sections : [])
        .filter((s: any) => s && s.id != null).slice(0, 12)
        .map((s: any) => ({
          id: String(s.id), title: String(s.title ?? ""),
          items: (Array.isArray(s.items) ? s.items : []).filter((x: any) => x && x.id != null).slice(0, 30)
            .map((x: any) => ({ id: String(x.id), title: String(x.title ?? ""), sub: String(x.sub ?? ""), tag: String(x.tag ?? ""), artwork: String(x.artwork ?? ""), action: x.action ?? null })),
        }))
        .filter((s: HomeSection) => s.items.length > 0);
      home.set({ status: "ok", error: "", sections });
    } catch (e) { if (g === homeGen) home.set({ status: "error", error: errMsg(e), sections: [] }); }
  }
  const homeSections = computed<HomeSection[]>(() => (hubMode() && kw() === "" && home().status === "ok" ? home().sections : []));
  // flattened section headers + items for the homepage list (uniform row structure, class switched per kind)
  interface HRow { kind: "sec" | "item"; title: string; sub: string; tag: string; artwork: string; secId: string; itemId: string; action: any }
  const homeRows = computed<HRow[]>(() => {
    const out: HRow[] = [];
    for (const s of homeSections()) {
      out.push({ kind: "sec", title: s.title, sub: "", tag: "", artwork: "", secId: s.id, itemId: "", action: null });
      for (const x of s.items) out.push({ kind: "item", title: x.title, sub: x.sub, tag: x.tag, artwork: x.artwork, secId: s.id, itemId: x.id, action: x.action });
    }
    return out;
  });
  /** execute a homeAction directive returned by the hub; returns false when the directive is unusable (the caller
   *  shows a message so a broken hub is not silently dead) */
  function execDir(d: any): boolean {
    const id = hubSel.peek();
    if (!d || typeof d !== "object") return false;
    const pOf = (o: any) => String(o?.plugin ?? id);
    if (d.play && d.play.song) { P.playOnline([d.play.song], 0, pOf(d.play)); S.set({ view: { kind: "now", arg: null } }); return true; }
    if (d.album) { const a = d.album.album ?? d.album; if (okAlbum(a)) { openAlbum(pOf(d.album), a); return true; } return false; }
    if (d.video && d.video.song) {
      const p = pOf(d.video), s = d.video.song;
      if (s.albumRef && okAlbum(s.albumRef)) openAlbum(p, s.albumRef);
      else { P.playOnline([s], 0, p); S.set({ view: { kind: "now", arg: null } }); }
      return true;
    }
    if (typeof d.search === "string") { const s = d.search.trim(); if (!s) return false; kw.set(s); if (field) ui.setText(field, s); sync(); return true; }
    if (typeof d.text === "string") { const t = d.text.trim(); if (!t) return false; bulkMsg.set(t); return true; }
    return false;
  }
  async function hubAct(action: any) {
    const id = hubSel.peek();
    if (!id) return;
    bulkMsg.set("");
    try { if (!execDir(await PM.call(id, "homeAction", action ?? {}))) bulkMsg.set("首页操作无法识别（该 hub 返回的指令无效）"); }
    catch (e) { bulkMsg.set("首页操作失败：" + errMsg(e)); }
  }

  // --- categories ---
  const leavesOf = (c: CatState): Cat[] => {
    const two = c.list.some((x) => x.children?.length);
    if (!two) return c.list;
    const g = c.list.find((x) => x.id === c.group) ?? c.list[0];
    return g?.children?.length ? g.children : g ? [g] : [];
  };
  const normCats = (raw: unknown): Cat[] => {
    const one = (x: any): Cat | null => (x && x.id != null ? { id: String(x.id), name: String(x.name ?? x.id), children: Array.isArray(x.children) ? x.children.map(one).filter((c: Cat | null): c is Cat => !!c) : undefined } : null);
    return (Array.isArray(raw) ? raw : []).map(one).filter((c): c is Cat => !!c);
  };
  async function loadCats(id: string) {
    const sd = effSid(id);
    const c: CatState = { status: "loading", error: "", list: [], group: "", leaf: "" };
    cats.set(id + "@" + sd, c);
    rev.update((v) => v + 1);
    try {
      c.list = normCats(await PM.call(id, "getRecommendCategories", sd || undefined));
      c.group = c.list[0]?.id ?? "";
      c.leaf = leavesOf(c)[0]?.id ?? "";
      c.status = "ok";
    } catch (e) { c.status = "error"; c.error = errMsg(e); }
    rev.update((v) => v + 1);
    if (shown() && effPid() === id && kw.peek() === "") sync();
  }
  const catOf = (id: string, sd = effSid(id)) => cats.get(id + "@" + sd);
  async function loadSubs(id: string) {
    if (subsOf(id) !== undefined || loadingSubs.has(id)) return;
    loadingSubs.add(id);
    let l: Sub[] = [];
    try { const r: any = await PM.call(id, "getSources"); l = (Array.isArray(r) ? r : []).filter((x: any) => x && x.id != null).map((x: any) => ({ id: String(x.id), label: String(x.label ?? x.id) })); } catch (e) { /* no sources: single */ }
    loadingSubs.delete(id);
    subs.set({ ...subs.peek(), [id]: l });
    if (shown() && effPid() === id) sync();
  }
  const loadingSubs = new Set<string>();

  // --- entries ---
  // `base` = the query entry (search / category); `stack` = album detail entries opened on top of it (back pops). curEntry = top of the stack, else base.
  let base: Entry | null = null;
  const stack: Entry[] = [];
  const albumRows = signal<any[]>([]);
  const bulkMsg = signal("");
  let bulkBusy = false;
  const stype = signal("song");
  const types = computed<string[]>(() => { rev(); pid(); srcKey(); hubSel(); const t = hubMode() ? hubs().find((h) => h.id === hubSel())?.searchTypes : info(effPid())?.searchTypes; return t && t.length ? t : ["song"]; });
  const stypeEff = computed(() => (types().includes(stype()) ? stype() : types()[0]));
  const depth = computed(() => (rev(), stack.length));
  const topE = computed<Entry | null>(() => (rev(), curEntry()));
  const paneOf = (e: Entry | null): "songs" | "albums" => (e && (e.pane === "albums" || (e.pane !== "songs" && !e.tracks.length && e.albums.length)) ? "albums" : "songs");

  function publish() {
    const e = curEntry.peek();
    const pane = paneOf(e);
    S.onlineRows.set(e && pane === "songs" ? e.tracks.slice() : []);
    albumRows.set(e && pane === "albums" ? e.albums.slice() : []);
    rev.update((v) => v + 1);
  }
  const setCur = () => curEntry.set(stack.length ? stack[stack.length - 1] : base);
  /** resolve the current query to an entry and show it (loads page 1 when new) */
  function sync() {
    gen++;
    for (const x of [base, ...stack]) if (x && x.status === "loading") x.status = "idle"; // in-flight responses are dropped by the generation check
    stack.length = 0;
    bulkMsg.set("");
    if (hubMode()) {
      // hub mode: empty query = the hub homepage (loaded here), keyword = the hub's aggregate search
      const hid = hubSel.peek(), k = kw.peek();
      let e: Entry | null = null;
      if (k) {
        const st = stypeEff.peek(), key = hid + "|s|" + st + "|" + k;
        e = entries.get(key) ?? null;
        if (!e) {
          if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
          e = newEntry(key, hid, st);
          entries.set(key, e);
        }
      }
      base = e;
      setCur();
      publish();
      if (e) { if (!e.loaded && e.status === "idle") void loadMore(e); }
      else void loadHome();
      return;
    }
    const id = cat.peek() === "lyrics" ? "" : effPid(); // lyrics plugins have no browsable list: that category only describes them
    let e: Entry | null = null;
    if (id && has(id, "getSources") && subsOf(id) === undefined) void loadSubs(id); // sync() runs again when they arrive
    else if (id) {
      const k = kw.peek(), st = stypeEff.peek(), sd = effSid(id), pre = id + (sd ? "@" + sd : "");
      let key = "";
      if (k) key = pre + "|s|" + st + "|" + k;
      else if (has(id, "getRecommendCategories")) {
        const c = catOf(id);
        if (!c) void loadCats(id);
        else if (c.status === "ok") key = pre + "|c|" + c.leaf;
      } else key = pre + "|c|";
      if (key) {
        e = entries.get(key) ?? null;
        if (!e) {
          if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
          e = newEntry(key, id, st, undefined, sd);
          const ts = info(id)?.searchTypes;
          if (k && ts && ts.length && !ts.includes(st)) { e.loaded = true; e.hasMore = false; e.note = "该插件不支持这种搜索"; }
          entries.set(key, e);
        }
      }
    }
    base = e;
    setCur();
    publish();
    if (e && !e.loaded && e.status === "idle") void loadMore(e);
  }
  const okAlbum = (a: any) => a && a.id != null && a.id !== "" && a.title != null && String(a.title) !== "";
  function loadMore(e: Entry): Promise<void> {
    if (e.status === "loading" || !e.hasMore || curEntry.peek() !== e) return e.pending ?? Promise.resolve();
    const p = run(e);
    e.pending = p;
    return p;
  }
  async function run(e: Entry) {
    const g = gen, k = kw.peek();
    e.status = "loading";
    rev.update((v) => v + 1);
    try {
      let r: any, songsOut: any[] = [], albumsOut: any[] = [];
      if (e.album) {
        r = await PM.call(e.pid, "getAlbumInfo", e.album, e.page);
        if (okAlbum(r?.album)) e.album = { ...e.album, ...r.album };
        songsOut = Array.isArray(r?.items) ? r.items : [];
        albumsOut = Array.isArray(r?.albums) ? r.albums : [];
      } else {
        const c = catOf(e.pid, e.sid), sv = e.sid || undefined;
        r = k ? await PM.call(e.pid, "search", k, e.page, e.stype, sv) : await PM.call(e.pid, "recommend", e.page, c && c.status === "ok" ? c.leaf : undefined, sv);
        const items: any[] = Array.isArray(r?.items) ? r.items : [], albs: any[] = Array.isArray(r?.albums) ? r.albums : [];
        if (k && e.stype !== "song") albumsOut = items.concat(albs); else { songsOut = items; albumsOut = albs; }
      }
      if (g !== gen) return; // left this query meanwhile
      let added = 0;
      for (const s of songsOut) {
        if (!s || s.id == null || s.id === "") continue;
        const id = String(s.id);
        if (e.seen.has(id) || e.tracks.length >= e.cap) continue;
        e.seen.add(id);
        e.tracks.push(onlineTrack(String(s.extra?.plugin ?? e.pid), s)); // hub search results carry extra.plugin: the originating plugin
        added++;
      }
      for (const a of albumsOut) {
        if (!okAlbum(a)) continue;
        const id = String(a.extra?.plugin ?? e.pid) + ":" + a.id; // plugin-prefixed: the same album id from two sources is two albums
        if (e.seenA.has(id) || e.albums.length >= e.cap) continue;
        e.seenA.add(id);
        e.albums.push(a);
        added++;
      }
      if (e.line) for (const t of e.tracks) P.preselectLine(t.path, e.line); // the picked line applies to every episode, later pages included
      e.page++;
      const more = !!r?.hasMore && added > 0;
      e.truncated = more && cnt(e) >= e.cap;
      e.hasMore = more && cnt(e) < e.cap;
      e.loaded = true;
      e.status = "idle";
      if (!e.pane || (e.pane === "songs" && !e.tracks.length && e.albums.length)) e.pane = e.tracks.length ? "songs" : "albums";
      // video detail: fetch the lines once from the first episode (chips above the episode list;
      // spec v3 getLines -- the plugin returns them preferred-first). Empty result = no line menu.
      if (e.album && e.lines === undefined && e.page === 2 && songsOut.length && S.plugins().find((p) => p.id === e.pid)?.capabilities.includes("getLines")) {
        PM.call(e.pid, "getLines", songsOut[0]).then((ls: any) => {
          const arr = (Array.isArray(ls) ? ls : []).filter((l: any) => l && l.id != null).map((l: any) => ({ id: String(l.id), label: String(l.label ?? l.id) }));
          if (entries.get(e.key) === e) { e.lines = arr; rev.update((v) => v + 1); if (curEntry.peek() === e) publish(); }
        }, () => { if (entries.get(e.key) === e) e.lines = []; });
      }
    } catch (err) {
      if (g !== gen) return;
      e.status = "error";
      e.error = errMsg(err);
    }
    if (curEntry.peek() === e) publish();
  }
  const retry = () => {
    if (hubMode() && kw.peek() === "") return void loadHome();
    if (cat.peek() === "lyrics") return void lyricSearch(kw.peek());
    const e = curEntry.peek();
    if (e) { e.status = "idle"; void loadMore(e); return; }
    const id = effPid(), c = catOf(id);
    if (id && c?.status === "error") { cats.delete(id + "@" + effSid(id)); sync(); }
  };

  // --- album detail (navigation stack) ---
  function openAlbum(pId: string, album: any) {
    if (!okAlbum(album)) return;
    bulkMsg.set("");
    const d = newEntry("d|" + pId + "|" + String(album.id) + "|" + stack.length, pId, "song", album);
    stack.push(d);
    setCur();
    publish();
    void loadMore(d);
  }
  function back() {
    if (!stack.length) return;
    const d = stack.pop()!;
    if (d.status === "loading") d.status = "idle";
    bulkMsg.set("");
    setCur();
    publish();
    const e = curEntry.peek();
    if (e && !e.loaded && e.status === "idle") void loadMore(e);
  }
  /** online-table activation of a video row: a series (albumRef) opens the detail page -- lines +
   *  episodes at once, pick one and play; a single video / live channel plays directly. The
   *  right-click 播放 still plays a series row blind (preferred line, first episode). */
  function openVideo(t: Track) {
    const o = t.online;
    if (!o) return;
    if (o.song?.albumRef && okAlbum(o.song.albumRef)) openAlbum(o.plugin, o.song.albumRef);
    else { P.playOnline([o.song], 0, o.plugin); S.set({ view: { kind: "now", arg: null } }); }
  }
  // --- video detail: line chips (getLines of the first episode; the pick is preset on every episode) ---
  const lineChips = computed<{ id: string; label: string }[]>(() => (rev(), curEntry()?.lines ?? []));
  function pickLine(id: string) {
    const e = curEntry.peek();
    if (!e || e.line === id) return;
    e.line = id;
    for (const t of e.tracks) { if (P.current() === t) P.setLine(t, id); else P.preselectLine(t.path, id); }
    rev.update((v) => v + 1);
    publish();
  }
  /** read every remaining page of a detail (cap CAP_ALBUM); null = failed / left the page */
  async function loadAll(e: Entry): Promise<boolean> {
    let last = -1;
    while (e.hasMore) {
      if (curEntry.peek() !== e) return false;
      bulkMsg.set(`正在读取全部歌曲… 已 ${e.tracks.length} 首`);
      if (e.status === "loading") await e.pending;
      else { e.status = "idle"; await loadMore(e); }
      if ((e.status as string) === "error") { bulkMsg.set("读取失败：" + e.error + "，未执行操作"); return false; }
      if (e.tracks.length === last && e.hasMore && e.status === "idle" && curEntry.peek() === e && last >= 0 && e.page > 400) return false;
      last = e.tracks.length;
    }
    return curEntry.peek() === e;
  }
  let addAllBtn: ui.Node | undefined;
  async function bulk(kind: "play" | "queue" | "list") {
    const e = curEntry.peek();
    if (!e || !e.album || bulkBusy) return;
    bulkBusy = true;
    try {
      if (!(await loadAll(e))) { if (!bulkMsg.peek().includes("失败")) bulkMsg.set(""); return; }
      if (!e.tracks.length) return bulkMsg.set("没有可处理的歌曲");
      const tail = e.truncated ? `（歌曲超过 ${e.cap} 首，仅处理前 ${e.cap} 首）` : "";
      const songs = e.tracks.map((t) => t.online!.song);
      if (kind === "play") { P.playOnline(songs, 0, e.pid); bulkMsg.set(`正在播放 ${songs.length} 首${tail}`); }
      else if (kind === "queue") { P.addOnline(songs, e.pid); bulkMsg.set(`已加入播放队列 ${songs.length} 首${tail}`); }
      else { bulkMsg.set(tail); if (addAllBtn) hooks.addTo(e.tracks.slice(), addAllBtn); }
    } finally { bulkBusy = false; }
  }

  // --- resolveUrl: a URL / BV / ml / mid: typed into the search box ---
  /** plugins that may resolve a pasted link in the current mode: the picked source, or (hub mode) every enabled
   *  plugin of the hub's search category that implements resolveUrl */
  function resolveCandidates(): string[] {
    if (hubMode()) {
      const cat = cfg.onlineCategory === "video" || cfg.onlineCategory === "lyrics" ? cfg.onlineCategory : "music";
      return S.plugins().filter((p) => p.type === cat && p.status === "ok" && p.enabled && p.capabilities.includes("resolveUrl")).map((p) => p.id);
    }
    const id = effPid();
    return id && has(id, "resolveUrl") ? [id] : [];
  }
  async function tryResolve(text: string): Promise<boolean> {
    const ids = resolveCandidates();
    if (!ids.length || !URL_RE.test(text)) return false;
    const g = ++gen;
    for (const x of [base, ...stack]) if (x && x.status === "loading") x.status = "idle";
    stack.length = 0;
    // one plugin knows the link: reuse its entry (still cached across attempts)
    let id = "", r: any = null;
    for (const cand of ids) {
      const k = cand + "@" + effSid(cand) + "|u|" + text;
      const prev = entries.get(k);
      if (prev?.loaded) { id = cand; break; }
    }
    if (!id) {
      for (const cand of ids) {
        try {
          const res: any = await PM.call(cand, "resolveUrl", text);
          if (g !== gen) return true;
          if ((res?.kind === "song" && res.song && res.song.id != null && res.song.id !== "") || (res?.kind === "album" && okAlbum(res.album))) { id = cand; r = res; break; }
        } catch (err) { /* not this plugin's link: try the next */ }
      }
    }
    if (!id) return false; // not a link any plugin understands: fall back to the normal search
    const key = id + "@" + effSid(id) + "|u|" + text;
    let e = entries.get(key) ?? null;
    if (!e) {
      e = newEntry(key, id, "song", undefined, effSid(id));
      e.hasMore = false;
      e.status = "loading";
      entries.set(key, e);
    }
    base = e;
    setCur();
    publish();
    if (e.loaded) return true;
    try {
      if (!r) r = await PM.call(id, "resolveUrl", text);
      if (g !== gen) return true;
      if (r?.kind === "song" && r.song && r.song.id != null && r.song.id !== "") { e.tracks.push(onlineTrack(id, r.song)); e.pane = "songs"; }
      else if (r?.kind === "album" && okAlbum(r.album)) { e.status = "idle"; e.loaded = true; publish(); openAlbum(id, r.album); return true; }
      else throw new Error("无法识别的链接");
      e.loaded = true;
      e.status = "idle";
    } catch (err) {
      if (g !== gen) return true;
      entries.delete(key);
      return false; // not a link this plugin understands: fall back to the normal search
    }
    publish();
    return true;
  }

  // --- song row menu: open album / quality ---
  const menuItems = signal<[number, string][]>([]);
  const menuAnchor = signal<ui.Node | undefined>(undefined);
  let menu!: ui.Menu;
  let mctx: { t: Track; qs: { id: string; label: string }[] } | null = null;
  const qOf = (pId: string): string | null => { const m = cfg.onlineQuality as Record<string, string> | undefined; return m && typeof m[pId] === "string" ? m[pId] : null; };
  function more(t: Track, anchor: ui.Node) {
    const o = t.online;
    if (!o) return;
    const items: [number, string][] = [];
    if (o.song?.albumRef) items.push([1, "打开专辑"]);
    if (o.song?.live !== true && info(o.plugin)?.capabilities.includes("getQualities")) items.push([2, "音质 / 画质…"]);
    if (!items.length) { ui.setText(n.sub, "这首歌没有可用的操作"); return; }
    mctx = { t, qs: [] };
    menuItems.set(items);
    menuAnchor.set(anchor);
    menu.call("open");
  }
  async function onMenu(e: { key: number }) {
    const c = mctx;
    if (!c) return;
    const o = c.t.online!;
    if (e.key === 1) { mctx = null; return openAlbum(o.plugin, o.song.albumRef); }
    if (e.key === 2) {
      try {
        const qs: any = await PM.call(o.plugin, "getQualities", o.song);
        c.qs = (Array.isArray(qs) ? qs : []).filter((q: any) => q && q.id != null).map((q: any) => ({ id: String(q.id), label: String(q.label ?? q.id) }));
      } catch (err) { mctx = null; return ui.setText(n.sub, "获取音质失败：" + errMsg(err)); }
      if (!c.qs.length) { mctx = null; return ui.setText(n.sub, "没有可选的音质"); }
      const cur = qOf(o.plugin);
      menuItems.set([[99, (cur === null ? "✓ " : "") + "最高可用（默认）"], ...c.qs.map((q, i): [number, string] => [100 + i, (cur === q.id ? "✓ " : "") + q.label])]);
      setTimeout(() => menu.call("open"), 0);
      return;
    }
    mctx = null;
    const m = { ...((cfg.onlineQuality as Record<string, string>) ?? {}) };
    if (e.key === 99) delete m[o.plugin];
    else if (c.qs[e.key - 100]) m[o.plugin] = c.qs[e.key - 100].id;
    else return;
    cfg.onlineQuality = m;
    saveConfig();
    ui.setText(n.sub, e.key === 99 ? "音质：最高可用（下次播放生效）" : `音质：${c.qs[e.key - 100].label}（下次播放生效）`);
  }

  // --- actions ---
  // --- lyrics category: search ONE lyrics plugin (the source dropdown), preview a result, apply it to the playing track ---
  const lyr = signal<{ status: "idle" | "loading" | "ok" | "empty" | "error"; items: LS.Cand[]; error: string; pid: string }>({ status: "idle", items: [], error: "", pid: "" });
  let lyrGen = 0, lyrList!: ui.List, lyrDlg!: ui.Popup;
  const prev = signal<{ title: string; text: string; busy: boolean; msg: string }>({ title: "", text: "", busy: false, msg: "" });
  let prevCand: { pid: string; c: LS.Cand; lrc: string } | null = null;
  async function lyricSearch(text: string) {
    const id = effPid(), g = ++lyrGen;
    if (!id || !text.trim()) { lyr.set({ status: "idle", items: [], error: "", pid: id }); return; }
    lyr.set({ status: "loading", items: [], error: "", pid: id });
    try {
      const items = await LS.searchOne(id, text);
      if (g === lyrGen) lyr.set({ status: items.length ? "ok" : "empty", items, error: "", pid: id });
    } catch (e) { if (g === lyrGen) lyr.set({ status: "error", items: [], error: errMsg(e), pid: id }); }
  }
  async function openLyric(i: number) {
    const l = lyr.peek(), c = l.items[i];
    if (!c) return;
    prevCand = null;
    prev.set({ title: c.title + (c.artist ? " - " + c.artist : ""), text: "", busy: true, msg: "正在获取歌词…" });
    lyrDlg.call("open");
    try {
      const lrc = await LS.fetchLrc(l.pid, c);
      prevCand = { pid: l.pid, c, lrc };
      prev.set({ title: prev.peek().title, text: lrc.replace(/\[[^\]]*\]/g, "").replace(/\n{3,}/g, "\n\n").trim(), busy: false, msg: "" });
    } catch (e) { prev.set({ title: prev.peek().title, text: "", busy: false, msg: "获取失败：" + errMsg(e) }); }
  }
  function applyLyric() {
    const t = P.current();
    if (!t || !prevCand) return;
    LS.applyText(t, prevCand.lrc);
    dropLyrics(t.path);
    VM.reloadLyrics();
    prev.set({ ...prev.peek(), msg: "已应用到：" + t.title });
  }
  const pickCat = (c: "music" | "video" | "lyrics") => { if (c === cat.peek() && !hubMode()) return; hubSel.set(""); cfg.onlineHub = ""; cat.set(c); cfg.onlineCategory = c; saveConfig(); kw.set(""); if (field) ui.setText(field, ""); lyrGen++; lyr.set({ status: "idle", items: [], error: "", pid: "" }); sync(); };
  const pickHub = (id: string) => { if (id === hubSel.peek()) return void loadHome(); hubSel.set(id); cfg.onlineHub = id; saveConfig(); kw.set(""); if (field) ui.setText(field, ""); lyrGen++; lyr.set({ status: "idle", items: [], error: "", pid: "" }); sync(); };
  const pickSub = (sid: string) => { const id = effPid(); if (!id || sid === effSid(id)) return; const m = { ...subSel.peek(), [id]: sid }; subSel.set(m); cfg.onlineSub = m; saveConfig(); sync(); };
  const pick = (id: string) => { if (id === effPid()) return; pid.set(id); cfg.onlineSource = id; saveConfig(); sync(); };
  const search = () => {
    const text = ui.getText(field).trim();
    kw.set(text);
    if (hubMode()) {
      // a pasted link / BV / ml id: let the source plugins of the hub's categories try resolveUrl first (the hub itself
      // has no resolveUrl); a non-link or an unrecognised link falls through to the hub's aggregate search
      if (text && URL_RE.test(text)) { void tryResolve(text).then((ok) => { if (!ok) sync(); }); return; }
      return void sync(); // the hub's own search fans out over the other plugins
    }
    if (cat.peek() === "lyrics") return void lyricSearch(text);
    if (text && URL_RE.test(text) && has(effPid(), "resolveUrl")) void tryResolve(text).then((ok) => { if (!ok) sync(); });
    else sync();
  };
  const pickType = (t: string) => { stype.set(t); sync(); };
  const pickPane = (p: "songs" | "albums") => { const e = curEntry.peek(); if (!e) return; e.pane = p; publish(); };
  const pickGroup = (id: string) => { const c = catOf(effPid()); if (!c) return; c.group = id; c.leaf = leavesOf(c)[0]?.id ?? ""; rev.update((v) => v + 1); sync(); };
  const pickLeaf = (id: string) => { const c = catOf(effPid()); if (!c) return; c.leaf = id; rev.update((v) => v + 1); sync(); };

  // --- derived view state ---
  const cs = computed(() => (rev(), pid(), srcKey(), subs(), subSel(), catOf(effPid())));
  const twoLevel = computed(() => (rev(), !!cs()?.list.some((x) => x.children?.length) && kw() === "" && depth() === 0));
  const groupList = computed(() => (rev(), kw() === "" && twoLevel() ? cs()!.list : []));
  const leafList = computed(() => { rev(); const c = cs(); return kw() === "" && depth() === 0 && c && c.status === "ok" ? leavesOf(c) : []; });
  const rows = () => S.onlineRows();
  const hasItems = computed(() => (rev(), cat() === "lyrics" ? lyr().items.length > 0 : cnt(curEntry()) > 0));
  const albumsShown = computed(() => (rev(), albumRows().length > 0));
  const phase = computed<string>(() => {
    rev(); curEntry();
    if (hubMode() && kw() === "") { const s = home().status; return s === "loading" ? "loading" : s === "error" ? "error" : home().sections.length ? "home" : "empty"; }
    if (!srcs().length) return "noplugin";
    if (cat() === "lyrics") { const s = lyr().status; return s === "idle" ? "lyrics" : s === "ok" ? "lyrics-ok" : s; }
    const e = curEntry.peek(), c = cs();
    if (!e) return kw() === "" ? (c?.status === "error" ? "error" : has(effPid(), "getRecommendCategories") || !has(effPid(), "recommend") && !has(effPid(), "getRecommendCategories") ? (c?.status === "loading" || !c ? "loading" : "empty") : "loading") : "empty";
    if (cnt(e)) return e.status === "loading" ? "more" : e.status === "error" ? "moreerr" : "ok";
    return e.status === "loading" ? "loading" : e.status === "error" ? "error" : e.note ? "note" : e.loaded ? "empty" : "loading";
  });
  const bigTitle = computed(() => {
    switch (phase()) {
      case "noplugin": return "还没有可用的" + CAT_NAME[cat()] + "插件";
      case "lyrics": return "搜索歌词";
      case "loading": return "加载中…";
      case "error": return "加载失败";
      case "home": return "";
      case "note": return curEntry()?.note ?? "";
      case "empty": return hubMode() && kw() === "" ? "这个首页没有内容" : kw() === "" && !curEntry() ? "该插件没有推荐内容，请输入关键词搜索" : "没有结果";
      default: return "";
    }
  });
  const bigSub = computed(() => {
    const p = phase();
    if (p === "noplugin") return "把" + CAT_NAME[cat()] + "插件（.js）放进插件文件夹并启用，或打开「插件」页查看。";
    if (p === "lyrics") return "输入歌名 / 歌手，搜索当前来源的歌词；点击结果可预览，并可应用到正在播放的歌曲。歌词也会在播放时自动匹配。";
    if (p === "error" && cat() === "lyrics") return lyr().error;
    if (p === "error" && hubMode() && kw() === "") return home().error;
    if (p === "error") { rev(); return curEntry()?.error || cs()?.error || ""; }
    return "";
  });
  const subH = () => { let u = 0; for (const ch of bigSub()) u += ch.charCodeAt(0) > 255 ? 2 : 1; return 18 * Math.max(1, Math.min(4, Math.ceil(u / 56))); };
  const footer = computed(() => {
    const p = phase();
    if (p === "more") return "加载中…";
    if (p === "moreerr") return "加载失败：" + (curEntry()?.error ?? "");
    if (p === "lyrics-ok") return `${lyr().items.length} 条歌词`;
    if (p === "ok") { const e = curEntry(); return e ? (!e.hasMore ? (e.truncated || cnt(e) >= e.cap ? `已显示前 ${cnt(e)} 项` : `共 ${cnt(e)} 项 · 没有更多了`) : `已加载 ${cnt(e)} 项`) : ""; }
    return "";
  });
  const detailSub = computed(() => {
    const e = topE();
    if (!e?.album) return "";
    const a = e.album;
    return [a.artist, a.count ? `${a.count} 首` : "", a.description].filter((x) => x != null && String(x).trim() !== "").map(String).join(" · ");
  });
  const kindTag = (a: any) => { const k = a?.extra?.kind; return k === "playlist" ? "歌单" : k === "album" ? "专辑" : k === "favorite" ? "收藏夹" : k === "season" ? "合集" : k === "video" ? "视频" : ""; };

  // --- album rows (look = groups.tsx rows) ---
  interface ARow { row: number; img: ui.Image; ph: ui.Image; name: ui.Text; sub: ui.Text }
  const arows = new Map<number, ARow>();
  let alist!: ui.List;
  interface HRowState { img: ui.Image; ph: ui.Image; cv: ui.Node; name: ui.Text; sub: ui.Text }
  const hrows = new Map<number, HRowState>();
  let hlist!: ui.List;
  const lrows = new Map<number, { name: ui.Text; sub: ui.Text }>();
  const fmtMs = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const bindAlbum = (i: number, r: ui.Node) => {
    let st = arows.get(r.handle);
    if (!st) {
      const row = ui.box(r, { class: "row-box", direction: "row", align: "center", width: "100%", height: 56, gap: 10, padding_l: 10, padding_r: 10 });
      const cv = ui.box(row, { class: "cover", direction: "column", align: "center", justify: "center", width: 40, height: 40, shrink: 0, overflow: "clip" });
      const ph = ui.image(cv, { width: 20, height: 20, image_fit: "contain" });
      const img = ui.image(cv, { width: 40, height: 40, image_fit: "cover", visible: false });
      const box = ui.box(row, { class: "row-box", direction: "column", justify: "center", grow: 1, shrink: 1, min_width: 0, gap: 2 });
      arows.set(r.handle, (st = { row: -1, img, ph, name: ui.text(box, { class: "group-name", width: "100%" }), sub: ui.text(box, { class: "group-sub", width: "100%" }) }));
    }
    st.row = i;
    const a = albumRows.peek()[i];
    r.set("class", "group-row");
    st.name.set("text", a ? String(a.title) : "");
    st.sub.set("text", a ? [kindTag(a), a.artist, a.count ? `${a.count} 首` : ""].filter((x) => x != null && String(x).trim() !== "").map(String).join(" · ") : "");
    CV.bind(st.img, a ? trackFromSong(String(a.extra?.plugin ?? (hubMode() ? hubSel.peek() : effPid())), { id: "album:" + String(a.id), title: String(a.title), artwork: a.artwork }) : null, 128, { node: st.ph, video: kindTag(a) === "视频" });
    if (a && i >= albumRows.peek().length - 6) setTimeout(() => { const e = curEntry.peek(); if (e && shown()) void loadMore(e); }, 0);
  };
  // homepage rows: section headers (plain row, section-title text, cover hidden) + items (group-row, cover + name/sub)
  const bindH = (i: number, r: ui.Node) => {
    let st = hrows.get(r.handle);
    if (!st) {
      const row = ui.box(r, { class: "row-box", direction: "row", align: "center", width: "100%", height: 56, gap: 10, padding_l: 10, padding_r: 10 });
      const cv = ui.box(row, { class: "cover", direction: "column", align: "center", justify: "center", width: 40, height: 40, shrink: 0, overflow: "clip" });
      const ph = ui.image(cv, { width: 20, height: 20, image_fit: "contain" });
      const img = ui.image(cv, { width: 40, height: 40, image_fit: "cover", visible: false });
      const box = ui.box(row, { class: "row-box", direction: "column", justify: "center", grow: 1, shrink: 1, min_width: 0, gap: 2 });
      hrows.set(r.handle, (st = { img, ph, cv, name: ui.text(box, { class: "group-name", width: "100%" }), sub: ui.text(box, { class: "group-sub", width: "100%" }) }));
    }
    const x = homeRows.peek()[i];
    const sec = !!x && x.kind === "sec";
    r.set("class", sec ? "" : "group-row");
    ui.setProp(st.name, "class", sec ? "section-title" : "group-name");
    ui.setProp(st.sub, "class", "group-sub");
    ui.setProp(st.cv, "visible", !!x && !sec);
    st.name.set("text", x ? x.title : "");
    st.sub.set("text", x && !sec ? [x.tag, x.sub].filter((z) => z !== "").join(" · ") : "");
    CV.bind(st.img, x && !sec && x.artwork ? trackFromSong(hubSel.peek(), { id: "home:" + x.secId + ":" + x.itemId, title: x.title, artwork: x.artwork }) : null, 128, { node: st.ph });
  };

  const Chip = (p: { label: any; on: () => boolean; onClick: () => void; visible?: () => boolean }) => (
    <button class={() => "chip" + (p.on() ? " on" : "")} height={30} padding_l={14} padding_r={14} shrink={0} text={p.label} visible={p.visible} onActivate={p.onClick} />
  );
  let hdrImg: ui.Image | undefined, srcDd!: ui.Dropdown, subDd!: ui.Dropdown;

  render(() => (
    <>
      <box direction="row" align="center" width="100%" height={46} gap={8} shrink={0}>
        <box class="cat-chips" direction="row" align="center" gap={4} shrink={0} margin_r={4}>
          <For each={hubs} key={(h: PluginInfo) => h.id}>
            {(h: PluginInfo) => <Chip label={h.name} on={() => hubSel() === h.id} onClick={() => pickHub(h.id)} />}
          </For>
          <Chip label="音乐" on={() => !hubMode() && cat() === "music"} onClick={() => pickCat("music")} />
          <Chip label="视频" on={() => !hubMode() && cat() === "video"} onClick={() => pickCat("video")} />
          <Chip label="歌词" on={() => !hubMode() && cat() === "lyrics"} onClick={() => pickCat("lyrics")} />
        </box>
        <dropdown class="dg-dropdown source-dd" width={176} height={34} shrink={0} tooltip="来源（插件）" visible={() => srcs().length > 0} ref={(d) => { srcDd = d; }}
          onSelect={(e) => { const p = srcs.peek()[e.key - 1]; if (p) pick(p.id); }} />
        <dropdown class="dg-dropdown source-dd" width={150} height={34} shrink={0} tooltip="站点 / 平台（该插件的子来源）" visible={() => (subs()[effPid()]?.length ?? 0) > 1} ref={(d) => { subDd = d; }}
          onSelect={(e) => { const l = subsOf(effPid()); const x = l?.[e.key - 1]; if (x) pickSub(x.id); }} />
        <text_field class="search" grow={1} shrink={1} min_width={120} height={34} visible={() => srcs().length > 0 || hubMode()} placeholder={() => (hubMode() ? "搜索：Hub 聚合各来源；留空显示首页" : cat() === "lyrics" ? "搜索歌词：歌名 歌手" : cat() === "video" ? "搜索当前来源的视频；留空显示推荐" : "搜索当前来源的歌曲；留空显示推荐；可粘贴链接 / BV 号")} ref={(f) => { field = f; }} onSubmit={() => search()} />
        <button class="btn" width={88} height={34} shrink={0} text="搜索" visible={() => srcs().length > 0 || hubMode()} onActivate={() => search()} />
        <button class="btn" width={64} height={34} shrink={0} text="刷新" visible={() => hubMode()} onActivate={() => loadHome()} />
      </box>
      <box direction="row" align="center" gap={6} width="100%" height={36} shrink={0} overflow="clip" visible={() => kw() !== "" && depth() === 0 && types().length > 1}>
        <For each={types} key={(t: string) => t}>
          {(t: string) => <Chip label={TYPE_LABEL[t] ?? t} on={() => stypeEff() === t} onClick={() => pickType(t)} />}
        </For>
      </box>
      <box direction="column" width="100%" shrink={0} gap={6} padding_b={6} visible={() => groupList().length > 0 || leafList().length > 1}>
        <box direction="row" align="center" gap={6} width="100%" height={32} shrink={0} overflow="clip" visible={() => groupList().length > 0}>
          <For each={groupList} key={(c: Cat) => c.id}>
            {(c: Cat) => <Chip label={c.name} on={() => (rev(), cs()?.group === c.id)} onClick={() => pickGroup(c.id)} />}
          </For>
        </box>
        <box direction="row" align="center" gap={6} width="100%" height={32} shrink={0} overflow="clip" visible={() => leafList().length > 1}>
          <For each={leafList} key={(c: Cat) => c.id}>
            {(c: Cat) => <Chip label={c.name} on={() => (rev(), cs()?.leaf === c.id)} onClick={() => pickLeaf(c.id)} />}
          </For>
        </box>
      </box>
      <box direction="row" align="center" width="100%" height={84} gap={12} shrink={0} padding_b={6} visible={() => depth() > 0}>
        <button class="btn" width={72} height={34} shrink={0} text="返回" onActivate={() => back()} />
        <box class="cover" width={64} height={64} shrink={0} overflow="clip" ref={(b) => { hdrImg = ui.image(b, { width: 64, height: 64, image_fit: "cover", visible: false }); }} />
        <box direction="column" grow={1} shrink={1} min_width={0} gap={2}>
          <text class="section-title" width="100%" text_overflow="ellipsis" text={() => (rev(), topE()?.album?.title ?? "")} />
          <text class="page-sub" width="100%" text_overflow="ellipsis" text={detailSub} />
          <text class="scan-status" width="100%" text_overflow="ellipsis" text={bulkMsg} visible={() => bulkMsg() !== ""} />
        </box>
        <button class="btn" width={96} height={34} shrink={0} text="播放全部" visible={() => (rev(), (topE()?.tracks.length ?? 0) > 0 || !!topE()?.hasMore)} onActivate={() => void bulk("play")} />
        <button class="btn" width={132} height={34} shrink={0} text="添加全部到队列" visible={() => (rev(), (topE()?.tracks.length ?? 0) > 0 || !!topE()?.hasMore)} onActivate={() => void bulk("queue")} />
        <button class="btn" width={132} height={34} shrink={0} text="添加全部到歌单" visible={() => (rev(), (topE()?.tracks.length ?? 0) > 0 || !!topE()?.hasMore)} ref={(b) => { addAllBtn = b; }} onActivate={() => void bulk("list")} />
      </box>
      <box direction="row" align="center" gap={6} width="100%" height={32} shrink={0} overflow="clip" visible={() => (rev(), depth() > 0 && lineChips().length > 0)}>
        <text class="page-sub" shrink={0} text="线路" />
        <For each={lineChips} key={(l: { id: string; label: string }) => l.id}>
          {(l: { id: string; label: string }) => <Chip label={l.label} on={() => curEntry()?.line === l.id} onClick={() => pickLine(l.id)} />}
        </For>
      </box>
      <box direction="row" align="center" gap={6} width="100%" height={36} shrink={0} overflow="clip" visible={() => (rev(), (topE()?.tracks.length ?? 0) > 0 && (topE()?.albums.length ?? 0) > 0)}>
        <Chip label={() => "歌曲 (" + (rev(), topE()?.tracks.length ?? 0) + ")"} on={() => (rev(), paneOf(topE()) === "songs")} onClick={() => pickPane("songs")} />
        <Chip label={() => (depth() > 0 ? "合集 / 专辑 (" : "专辑 / 歌单 (") + (rev(), topE()?.albums.length ?? 0) + ")"} on={() => (rev(), paneOf(topE()) === "albums")} onClick={() => pickPane("albums")} />
      </box>
      <menu ref={(m) => { menu = m; }} items={menuItems} anchor={menuAnchor} onActivate={(e) => void onMenu(e)} />
    </>
  ), n.onlineHead);

  render(() => (
    <>
      <list class="group-list" width="100%" grow={1} shrink={1} min_height={0} rowHeight={56} ref={(l) => { hlist = l; }}
        visible={() => shown() && homeRows().length > 0}
        provider={{ count: () => homeRows().length, key: (i: number) => i + 1, bind: bindH }}
        onSelect={(e) => { const x = homeRows.peek()[e.index]; if (x && x.kind === "item") void hubAct(x.action); }} />
      <list class="group-list" width="100%" grow={1} shrink={1} min_height={0} rowHeight={56} ref={(l) => { alist = l; }}
        visible={() => shown() && albumsShown()}
        provider={{ count: () => albumRows().length, key: (i: number) => i + 1, bind: bindAlbum }}
        onSelect={(e) => { const a = albumRows.peek()[e.index]; if (a) openAlbum(String(a.extra?.plugin ?? (hubMode() ? hubSel.peek() : effPid())), a); }} />
      <list class="group-list" width="100%" grow={1} shrink={1} min_height={0} rowHeight={56} ref={(l) => { lyrList = l; }}
        visible={() => shown() && cat() === "lyrics" && lyr().items.length > 0}
        provider={{
          count: () => lyr().items.length,
          key: (i: number) => i + 1,
          bind: (i: number, r: ui.Node) => {
            let st = lrows.get(r.handle);
            if (!st) {
              const box = ui.box(r, { class: "row-box", direction: "column", justify: "center", width: "100%", height: 56, padding_l: 14, padding_r: 14, gap: 2 });
              lrows.set(r.handle, (st = { name: ui.text(box, { class: "group-name", width: "100%", text_overflow: "ellipsis" }), sub: ui.text(box, { class: "group-sub", width: "100%", text_overflow: "ellipsis" }) }));
            }
            r.set("class", "group-row");
            const c = lyr.peek().items[i];
            st.name.set("text", c ? c.title : "");
            st.sub.set("text", c ? [c.artist, c.album, c.durationMs ? fmtMs(c.durationMs) : ""].filter(Boolean).join(" · ") : "");
          },
        }}
        onSelect={(e) => void openLyric(e.index)} />
      <popup class="dialog" modal ref={(p) => { lyrDlg = p; }} direction="column" width={520} max_width="92%" padding_l={20} padding_r={20} padding_t={16} padding_b={16} gap={10}>
        <text class="dlg-title" width="100%" text_overflow="ellipsis" text={() => prev().title} />
        <scroll class="folder-list" width="100%" height={300} shrink={1} min_height={120}>
          <text class="set-desc" width="100%" wrap_text height={() => 20 * Math.max(1, prev().text.split("\n").length)} text={() => prev().text} />
        </scroll>
        <text class="set-note" width="100%" height={24} shrink={0} text_overflow="ellipsis" text={() => prev().msg} />
        <box direction="row" justify="end" width="100%" height={36} gap={8} shrink={0}>
          <button class="accent-btn" height={32} padding_l={14} padding_r={14} text="应用到当前播放" visible={() => !!P.current() && !prev().busy && prev().text !== ""} onActivate={() => applyLyric()} />
          <button class="btn" width={88} height={32} text="关闭" onActivate={() => lyrDlg.call("close")} />
        </box>
      </popup>
      <box direction="row" align="center" width="100%" height={30} shrink={0} gap={10} padding_l={4}
        visible={() => shown() && (hasItems() || bulkMsg() !== "") && (footer() !== "" || (hubMode() && bulkMsg() !== ""))}>
        <text class="scan-status" shrink={1} min_width={0} text_overflow="ellipsis" text={() => (hubMode() && bulkMsg() !== "" ? bulkMsg() : footer())} />
        <button class="btn" width={64} height={26} shrink={0} text="重试" visible={() => phase() === "moreerr"} onActivate={() => retry()} />
      </box>
      <box direction="column" width="100%" grow={1} shrink={1} min_height={0} align="center" justify="center" gap={10}
        visible={() => shown() && !hasItems() && homeSections().length === 0}>
        <text class="section-title" text={bigTitle} />
        <text class="page-sub" width={440} wrap_text height={subH} text_align="center" visible={() => bigSub() !== ""} text={bigSub} />
        <button class="btn" width={112} height={34} text="重试" visible={() => phase() === "error"} onActivate={() => retry()} />
        <button class="btn" width={140} height={34} text="打开插件页" visible={() => phase() === "noplugin"} onActivate={() => S.set({ view: { kind: "plugins", arg: null } })} />
      </box>
    </>
  ), n.page);

  // album list refresh + header cover follow the current entry
  effect(() => { albumRows(); untrack(() => alist?.call("refresh")); });
  effect(() => { homeRows(); untrack(() => hlist?.call("refresh")); });
  effect(() => { lyr(); untrack(() => lyrList?.call("refresh")); });
  // source dropdown: items follow the enabled music plugins (key = index + 1), selection follows the effective plugin
  effect(() => {
    const l = srcs(), cur = effPid();
    untrack(() => { srcDd.set("items", l.map((p, i) => [i + 1, p.name])); const i = l.findIndex((p) => p.id === cur); if (i >= 0) srcDd.select(i + 1); });
  });
  effect(() => {
    const id = effPid(), l = subs()[id] ?? [], cur = (subSel(), effSid(id));
    untrack(() => { subDd.set("items", l.map((x, i) => [i + 1, x.label])); const i = l.findIndex((x) => x.id === cur); if (i >= 0) subDd.select(i + 1); });
  });
  effect(() => {
    rev();
    const a = topE()?.album;
    untrack(() => { if (hdrImg) CV.bind(hdrImg, a ? trackFromSong(effPid(), { id: "album:" + String(a.id), title: String(a.title), artwork: a.artwork }) : null, 192); });
  });
  // the page follows visibility and the plugin set; hidden = nothing is loaded
  effect(() => {
    const on = shown();
    srcKey(); hubs();
    untrack(() => { if (on) sync(); else { gen++; homeGen++; } });
  });
  // first launch with a hub present (no stored choice yet): open its homepage; a stored hub that is gone falls back to normal browsing
  effect(() => {
    const on = shown();
    hubs();
    untrack(() => {
      if (!on || !hubs().length) return;
      const cur = hubSel.peek();
      if (cur !== "") { if (!hubs().some((h) => h.id === cur)) hubSel.set(""); return; }
      if (cfg.onlineHub === undefined) pickHub(hubs()[0].id);
    });
  });
  return { sync, retry, search, pick, pickGroup, pickLeaf, more, back, openAlbum, openVideo, nearEnd: () => { const e = curEntry.peek(); if (e && shown()) void loadMore(e); }, entries, curEntry, phase, field: () => field };
}
