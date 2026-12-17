// Pickers for the playing online item, anchored to a button (player bar / fullscreen bar):
//  - quality: the plugin's getQualities (stored per plugin, passed as getMediaSource's 2nd argument)
//  - line (线路): the plugin's getLines (chosen per item, passed as the 3rd argument)
// Both reload the playing item at the current position.
import * as ui from "drawgui";
import { signal } from "drawgui/reactive";
import * as P from "./player.js";
import type { Track } from "./model.js";

type Entry = { id: string; label: string };
function picker(parent: () => ui.NodeLike, list: (t: Track) => Promise<Entry[]>, allowed: (t: Track | null) => boolean, cur: (t: Track) => string | null, auto: string, choose: (t: Track, id: string | null) => void): (anchor: ui.Node) => void {
  const items = signal<[number, string][]>([]);
  const anchor = signal<ui.Node | undefined>(undefined);
  let qs: Entry[] = [];
  let track: Track | null = null;
  let m: ui.Menu | null = null;
  const mk = () => ui.menu(parent(), { placement: "top-end", items: () => items(), anchor: () => anchor(), onActivate: (e: { key: number }) => {
    const t = track;
    if (!t) return;
    if (e.key === 99) choose(t, null);
    else if (qs[e.key - 100]) choose(t, qs[e.key - 100].id);
  } } as any) as ui.Menu;
  return (a) => {
    const t = P.current();
    if (!t || !allowed(t)) return;
    track = t;
    list(t).then((ls) => {
      if (!ls.length) return;
      qs = ls;
      const c = cur(t);
      items.set([...(auto ? [[99, (c === null ? "✓ " : "") + auto] as [number, string]] : []), ...ls.map((q, i): [number, string] => [100 + i, (c === q.id || (c === null && !auto && i === 0) ? "✓ " : "") + q.label])]);
      anchor.set(a);
      (m ??= mk());
      setTimeout(() => m!.call("open"), 0);
    }, () => {});
  };
}

/** create a quality menu under `parent()`; returns open(anchor) */
export const create = (parent: () => ui.NodeLike) =>
  picker(parent, P.listQualities, P.canQuality, (t) => P.qualityOf(t.online!.plugin), "最高可用（默认）", (t, id) => P.setQuality(t, id));

/** create a line menu under `parent()`; returns open(anchor) */
export const createLines = (parent: () => ui.NodeLike) =>
  picker(parent, P.listLines, P.canLines, (t) => P.lineOf(t), "", (t, id) => { if (id !== null) P.setLine(t, id); });
