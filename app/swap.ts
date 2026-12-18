// 换源 (switch source): find the same item at other plugins / other sources of a plugin and play that instead,
// for this queue entry only. Works for music, video and live: the host searches by name through the plugins'
// existing `search(keyword, page, type, sourceId)` (sourceId only for plugins that list `getSources`), scores the
// results and lists the best match per source; picking one calls P.setSwap.
import * as ui from "drawgui";
import { signal } from "drawgui/reactive";
import * as P from "./player.js";
import * as plugins from "./plugins.js";
import * as S from "./store.js";
import { log } from "./util.js";
import type { Track } from "./model.js";

interface Cand { plugin: string; pname: string; source: string; song: any; score: number }

/** normalized comparison text: lower-case, no spaces / punctuation / bracketed suffixes */
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[\(（\[【].*?[\)）\]】]/g, "").replace(/[\s\u3000·•・:：,，.。!！?？'"“”‘’\-_~&/]+/g, "");
/** score a result against the item being replaced; <= 0 means "not the same item" */
function score(want: { title: string; artist: string; dur: number; live: boolean; kind: string }, c: any): number {
  const t = norm(want.title), ct = norm(c.title);
  if (!t || !ct) return 0;
  let sc = ct === t ? 100 : ct.startsWith(t) || t.startsWith(ct) ? 70 : ct.includes(t) || t.includes(ct) ? 40 : 0;
  if (sc === 0) return 0;
  if (want.kind === "music") {
    const a = norm(want.artist), ca = norm(c.artist);
    if (a && ca) sc += ca.includes(a) || a.includes(ca) ? 30 : -30;
    const d = Number(c.duration) || 0;
    if (want.dur > 0 && d > 0) { const diff = Math.abs(d - want.dur); if (diff <= 3000) sc += 20; else if (diff > 15000) sc -= 60; }
  }
  return sc;
}

/** search every other plugin / source for `t`; `onFound` is called as results arrive, `done` when all searches ended */
export async function findCandidates(t: Track, onFound: (c: Cand[]) => void, pending: (n: number) => void): Promise<void> {
  const cur = P.eff(t);
  const own = S.plugins.peek().find((p) => p.id === cur.plugin);
  const kind = own?.type ?? "music";
  const song = cur.song ?? {};
  const live = song.live === true;
  const want = { title: String(song.query ?? song.title ?? t.title), artist: String(song.artist ?? t.artist ?? ""), dur: Number(song.duration) || 0, live, kind };
  // Search seeds (spec v3.1): the current plugin may offer deterministic keyword variants for the
  // item (douban title without the season suffix, an alternative name, ...). Tried in order per
  // source, early exit on the first keyword that yields a candidate; <= 2 extra keywords.
  const kws = [want.title];
  if (own && own.capabilities.includes("getSearchSeeds")) {
    try {
      const r = await plugins.call<unknown>(cur.plugin, "getSearchSeeds", song);
      const arr = Array.isArray(r) ? r : Array.isArray((r as { seeds?: unknown[] })?.seeds) ? (r as { seeds: unknown[] }).seeds : [];
      for (const s of arr) {
        const v = String(s ?? "").trim();
        if (v && v !== want.title && kws.indexOf(v) < 0 && kws.length < 3) kws.push(v);
      }
    } catch (e) { log("swap: getSearchSeeds failed: " + String((e as Error)?.message ?? e)); }
  }
  const jobs: { id: string; pname: string; sid?: string; sname: string }[] = [];
  for (const p of S.plugins.peek()) {
    if (p.type !== kind || p.status !== "ok" || !p.enabled || !p.capabilities.includes("search")) continue;
    if (p.capabilities.includes("getSources")) {
      let srcs: any[] = [];
      try { srcs = (await plugins.call<any[]>(p.id, "getSources")) ?? []; } catch (e) { continue; }
      for (const s of srcs) if (s && s.id != null) jobs.push({ id: p.id, pname: p.name, sid: String(s.id), sname: String(s.label ?? s.id) });
    } else if (p.id !== cur.plugin) jobs.push({ id: p.id, pname: p.name, sname: "" });
  }
  let left = jobs.length;
  pending(left);
  const found: Cand[] = [];
  await Promise.all(jobs.map(async (j) => {
    try {
      let best: Cand | null = null;
      for (const kw0 of kws) {
        const kw = kind === "music" && want.artist ? kw0 + " " + want.artist : kw0;
        const r: any = await plugins.call(j.id, "search", kw, 1, "song", j.sid);
        for (const it of Array.isArray(r?.items) ? r.items : []) {
          if (j.id === cur.plugin && String(it.id) === String(cur.song?.id)) continue; // the item itself
          const sc = score(want, it);
          if (sc > 0 && (!best || sc > best.score)) best = { plugin: j.id, pname: j.pname, source: j.sname, song: it, score: sc };
        }
        if (best) break; // a keyword found something: this source is done
      }
      if (best && best.score >= (kind === "music" ? 60 : 40)) { found.push(best); found.sort((a, b) => b.score - a.score); onFound(found.slice()); }
    } catch (e) { log("swap: " + j.id + " search failed: " + String((e as Error)?.message ?? e)); }
    pending(--left);
  }));
}

const fmt = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/** a menu listing the candidates for a track; returns open(track, anchor) */
export function create(parent: () => ui.NodeLike, placement = "top-end"): (t: Track, anchor: ui.Node) => void {
  const items = signal<[number, string][]>([]);
  const anchor = signal<ui.Node | undefined>(undefined);
  let cands: Cand[] = [], track: Track | null = null, gen = 0, hasSwap = false, busy = 0;
  let m: ui.Menu | null = null;
  const render = () => {
    const out: [number, string][] = [];
    if (hasSwap) out.push([98, "恢复原来源"]);
    if (busy > 0 && !cands.length) out.push([97, "正在搜索 " + busy + " 个来源…"]);
    else if (!cands.length) out.push([97, "没有找到可换的来源"]);
    cands.forEach((c, i) => out.push([100 + i, (c.pname + (c.source ? " · " + c.source : "")) + "：" + c.song.title + (c.song.artist ? " - " + c.song.artist : "") + (c.song.duration ? " (" + fmt(Number(c.song.duration)) + ")" : "") + (busy > 0 && i === cands.length - 1 ? "  …" : "")]));
    items.set(out);
  };
  return (t, a) => {
    if (!t.online) return;
    track = t; cands = []; hasSwap = !!P.swapOf(t); anchor.set(a);
    const g = ++gen;
    render();
    m ??= ui.menu(parent(), { placement, items: () => items(), anchor: () => anchor(), onActivate: (e: { key: number }) => {
      const tr = track;
      if (!tr) return;
      if (e.key === 98) P.setSwap(tr, null);
      else if (cands[e.key - 100]) { const c = cands[e.key - 100]; P.setSwap(tr, { plugin: c.plugin, song: c.song }); }
    } } as any) as ui.Menu;
    setTimeout(() => m!.call("open"), 0);
    void findCandidates(t, (c) => { if (g === gen) { cands = c; render(); } }, (n) => { if (g === gen) { busy = n; render(); } });
  };
}
