// Songs view: ONE <table> over the rows computed in vm.ts (all songs / group / playlist / queue).
// Virtualized: a provider paints only the visible rows; an effect calls table.refresh when rows / the playing track change.
// Playing entry (queue page only) = title cell class "playing" (look in style.ts). Row buttons (add / up / down / remove) live in the last column.
import * as Swap from "./swap.js";
import * as ui from "drawgui";
import { dg } from "drawgui";
import { render } from "drawgui/jsx";
import { effect, signal, untrack } from "drawgui/reactive";
import { ICON, window } from "./ctx.js";
import { fmt, log } from "./util.js";
import { isVideoTrack } from "./video.js";
import * as PD from "./playlistdata.js";
import * as P from "./player.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import * as CV from "./coverview.js";
import type { Track } from "./model.js";

const BASE_COLUMNS = [
  { title: "#", width: 56, min: 40, resizable: false, align: "right" as const },
  { title: "标题", width: 100, min: 100, flex: 3, sortable: true },
  { title: "歌手", width: 80, min: 80, flex: 2, sortable: true },
  { title: "专辑", width: 80, min: 80, flex: 2, sortable: true },
  { title: "时长", width: 70, min: 56, resizable: false, sortable: true, align: "right" as const },
  { title: "类型", width: 64, min: 56, resizable: false, align: "center" as const },
  { title: "", width: 156, min: 156, resizable: false },
];
/** the 类型 column is redundant on the music / video pages (the filter already says it): collapse it to zero width there */
const COLUMNS = () => {
  const v = S.view(), hide = v.kind === "all" && (v.arg === "audio" || v.arg === "video");
  return hide ? BASE_COLUMNS.map((c, i) => (i === 5 ? { ...c, title: "", width: 0, min: 0 } : c)) : BASE_COLUMNS;
};

interface Cell { cv?: ui.Node; m?: string; row: number; col: number; img?: ui.Image; ph?: ui.Image; text?: ui.Text; add?: ui.Button; up?: ui.Button; down?: ui.Button; rm?: ui.Button; more?: ui.Button }

/** hooks: addTo(tracks, anchorNode) opens the "add to playlist" menu; nearEnd() = a row near the end of the online list was bound (load the next page); note(text) = status line. */
export function create(parent: ui.NodeLike, { addTo, nearEnd, note, more, info, openVideo }: { info?: (t: Track) => void; addTo: (tracks: Track[], anchor: ui.Node) => void; nearEnd?: () => void; note?: (s: string) => void; more?: (t: Track, anchor: ui.Node) => void; openVideo?: (t: Track) => void }) {
  let selectedRow = -1;
  let binds = 0; // provider cell calls
  const rows = () => VM.rows.peek();
  const isCur = (r: number) => (VM.source.peek().mode === "queue" ? VM.srcIndex(r) === P.pl.cur : rows()[r]?.path === (P.current()?.path ?? "\0"));
  let table!: ui.Table;
  const act = (name: string, row: number, node: ui.Node) => {
    const src = VM.source.peek(), r = rows();
    if (row < 0 || row >= r.length) return;
    if (name === "add") return addTo([r[row]], node);
    if (name === "more") return more?.(r[row], node);
    if (src.mode === "online") { // up / down buttons = add to queue / play next
      const t = r[row];
      if (!t.online) return;
      P.addOnline([t.online.song], t.online.plugin, name === "down" ? { next: true } : {});
      return note?.(name === "down" ? "已设为下一首播放" : "已加入播放队列");
    }
    const d = name === "up" ? -1 : 1;
    if (name === "rm") {
      const si = VM.srcIndex(row);
      if (src.mode === "queue") P.removeAt(si);
      else if (src.mode === "playlist" && src.playlist) PD.removeFromPlaylist(src.playlist, si);
      return; // the data signals refresh the table
    }
    if (S.search()) return; // moving while filtered is ambiguous (buttons are hidden then)
    const j = src.mode === "queue" ? P.move(row, d) : src.mode === "playlist" && src.playlist ? PD.movePlaylistTrack(src.playlist, row, d) : row;
    if (j === row) return;
    selectedRow = j;
    table.set("selected", j);
  };

  // --- cells: built once per recycled cell box (state kept per handle), rebound on every row bind ---
  const cells = new Map<number, Cell>();
  const owner = new Map<number, Cell>(); // child node handle -> its cell
  const label = (cell: ui.Node, props: ui.TextProps) => ui.text(cell, { grow: 1, shrink: 1, min_width: 0, ...props });
  function build(col: number, cell: ui.Node): Cell {
    const st: Cell = { row: -1, col };
    if (col === 1) {
      const cv = st.cv = ui.box(cell, { class: "cover cover-row", direction: "column", align: "center", justify: "center", width: 44, height: 44, shrink: 0, overflow: "clip", margin_r: 12 });
      st.ph = ui.image(cv, { width: 22, height: 22, image_fit: "contain" });
      st.img = ui.image(cv, { width: 44, height: 44, image_fit: "cover", visible: false });
      st.text = label(cell, {});
    } else if (col === 6) {
      const mkb = (name: string, icon: string) => {
        const b = ui.button(cell, { class: name === "rm" ? "ghost row-btn danger" : "ghost row-btn", width: 32, height: 30, icon: ICON[icon] || undefined });
        b.on("activate", () => act(name, st.row, b));
        return b;
      };
      st.add = mkb("add", "playlist-add");
      st.up = mkb("up", "chevron-up");
      st.down = mkb("down", "chevron-down");
      st.rm = mkb("rm", "close");
      st.more = mkb("more", "list");
    } else {
      st.text = label(cell, col === 0 || col === 4 ? { text_align: "right" } : col === 5 ? { text_align: "center" } : {});
    }
    return st;
  }
  const textOf = (col: number, r: number) => {
    const t = rows()[r];
    return col === 0 ? String(VM.srcIndex(r) + 1) : col === 2 ? t?.artist || "未知歌手" : col === 3 ? t?.album || "未知专辑" : col === 4 ? (t?.dur ? fmt(t.dur) : "") : col === 5 ? (t?.online ? (isVideoTrack(t) ? "在线视频" : "在线") : isVideoTrack(t) ? "视频" : "音频") : (t?.online?.song?.live === true ? "[直播] " : "") + (t?.title ?? "");
  };
  const cell = (r: number, col: number, node: ui.Node) => {
    let st = cells.get(node.handle);
    if (!st) {
      cells.set(node.handle, (st = build(col, node)));
      for (const h of [st.text, st.img, st.ph, st.cv]) if (h) owner.set(h.handle, st); // any node of the cell (a right-click lands on the nearest one)
    }
    st.row = r;
    binds++;
    // only the title of the playing entry is highlighted, and only in the queue page
    const m = VM.source.peek().mode;
    const cur = isCur(r);
    node.set("class", "tc" + (col >= 2 && col <= 5 ? " sec" : "") + (cur ? (col === 1 ? " playing" : " cur") : ""));
    if (col === 0 && m === "online" && r >= rows().length - 8 && nearEnd) setTimeout(nearEnd, 0); // auto paging
    if (col === 6) {
      const q = m === "queue" || m === "playlist", on = m === "online";
      st.add!.set("visible", !q);
      st.more!.set("visible", on);
      for (const k of ["up", "down", "rm"] as const) st[k]!.set("visible", on ? k !== "rm" : q && (k === "rm" || !S.search.peek()));
      if (st.m !== (on ? "o" : "l")) { // the up / down buttons mean "add to queue / play next" on the online page
        st.m = on ? "o" : "l";
        st.up!.set({ icon: ICON[on ? "queue-next" : "chevron-up"] || undefined });
        st.down!.set({ icon: ICON[on ? "next" : "chevron-down"] || undefined });
      }
      return;
    }
    st.text!.set("text", textOf(col, r));
    if (col === 1) { const tr = rows()[r] ?? null; CV.bind(st.img!, tr, 128, { node: st.ph!, video: isVideoTrack(tr) }); }
  };

  render(() => (
    <table class="song-table" rowHeight={56} headerHeight={32} grow={1} columns={COLUMNS} ref={(n) => { table = n; }}
      provider={{ count: () => rows().length, key: (i: number) => i + 1, cell }}
      onSort={(e) => VM.sortKey.peek() && VM.setSort({ c: e.index, asc: e.value !== 0 })}
      onSelect={(e) => { selectedRow = e.index; }}
      onActivate={(e) => {
        const r = rows();
        if (!r[e.index]) return;
        if (VM.source.peek().mode === "queue") P.jumpTo(VM.srcIndex(e.index));
        else if (VM.source.peek().mode === "online") {
          const t = r[e.index];
          // an online video series opens its detail page (lines + episodes at once) instead of playing
          // blind; single videos / live channels still play on activation (right-click 播放 always plays directly)
          if (openVideo && isVideoTrack(t) && t.online?.song?.albumRef) openVideo(t);
          else P.playOnline(r.map((x) => x.online!.song), e.index, t.online!.plugin);
        }
        else P.playList(r, e.index);
        // starting a track means "now playing": jump to that page (the video overlay only
        // opens while it is current, and an audio track has nowhere else to show itself)
        S.set({ view: { kind: "now", arg: null } });
      }} />
  ), parent);

  // right-click a row: play / add to playlist / details
  const ctxItems = signal<[number, string][]>([]);
  const ctxAnchor = signal<ui.Node | undefined>(undefined);
  let ctxMenu!: ui.Menu, ctxRow = -1;
  const openSwap = Swap.create(() => parent, "bottom-start");
  render(() => (
    <menu class="menu" ref={(m) => { ctxMenu = m; }} items={ctxItems} anchor={ctxAnchor}
      onActivate={(e) => {
        const t = rows()[ctxRow];
        if (!t) return;
        if (e.key === 1) { const src = VM.source.peek(); if (src.mode === "queue") P.jumpTo(VM.srcIndex(ctxRow)); else if (src.mode === "online") P.playOnline(rows().map((x) => x.online!.song), ctxRow, t.online!.plugin); else P.playList(rows(), ctxRow); S.set({ view: { kind: "now", arg: null } }); }
        else if (e.key === 2) setTimeout(() => addTo([t], ctxAnchor.peek() ?? (table as ui.Node)), 0);
        else if (e.key === 3) info?.(t);
        else if (e.key === 4) setTimeout(() => openSwap(t, ctxAnchor.peek() ?? (table as ui.Node)), 0);
      }} />
  ), parent);
  // The event is delivered to the nearest node with a handle under the pointer (a cell inside the row, not the table), so listen
  // on the window and keep only table hits (a LIST row has column -1; sidebar playlists are a list).
  ui.on(window, "context_click", (e: any) => {
    log("context_click item=" + e.item + " column=" + e.column + " node=" + (e.node ? "yes" : "no"));
    // the event node is a node inside a cell (item stays -1 then): the cell tells the row
    let row = typeof e.item === "number" ? e.item : -1;
    if (row < 0 && e.node) { const h = ui.wrap(e.node)?.handle ?? -1; const c = cells.get(h) ?? owner.get(h); if (c) row = c.row; }
    if (row < 0) return;
    const k = S.view.peek().kind;
    if (k === "settings" || k === "now" || k === "plugins") return; // no table on screen
    const t = rows()[row];
    if (!t) return;
    ctxRow = row;
    selectedRow = row;
    table.set("selected", row);
    const on = VM.source.peek().mode === "online";
    ctxItems.set([[1, "播放"], ...(on ? [] : [[2, "加入歌单…"] as [number, string]]), [3, "详细信息"], ...(t.online ? [[4, "换源…"] as [number, string]] : [])]);
    ctxAnchor.set((e.node ? ui.wrap(e.node) : null) ?? (table as ui.Node));
    ctxMenu.call("open");
  });

  // reactive: new rows / playing track -> repaint the visible rows
  effect(() => { VM.rows(); S.cur(); S.search(); S.trackRev(); untrack(() => table.call("refresh")); });
  // sort indicator follows the sort state (programmatic sort_by emits no event)
  effect(() => {
    const s = VM.sortKey() ? VM.sortOf() : null;
    untrack(() => (s && s.c > 0 ? table.sort_by(s.c, s.asc) : table.sort_by(-1)));
  });

  const body = table.part("body");
  /** the table's live state through public calls */
  const probe = {
    body, header: table.part("header"),
    selected: () => selectedRow,
    binds: () => binds,
    widths() { const t = dg.dg_get_columns(table.handle).text.split("\t"); return t.slice(3).map(Number); },
    viewportWidth: () => Number(dg.dg_get_columns(table.handle).text.split("\t")[0]),
    scrollOffset: () => dg.dg_node_get_scroll_offset(body!.handle).y,
    range() { let first = 1e9, last = -1; for (const st of cells.values()) if (st.col === 0 && st.row >= 0) (first = Math.min(first, st.row), (last = Math.max(last, st.row))); return { first: last < 0 ? -1 : first, last }; },
    cell(row: number, col: number) { let r: Cell | null = null; for (const st of cells.values()) if (st.col === col && st.row === row) r = st; return r; },
  };
  return { table, probe, rows: VM.rows, mode: () => VM.source.peek().mode, indexOf: (path: string) => rows().findIndex((t) => t.path === path), act };
}
