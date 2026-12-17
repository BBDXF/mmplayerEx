// Quality picker for the playing online item: a menu anchored to a button (player bar / fullscreen bar).
import * as ui from "drawgui";
import { signal } from "drawgui/reactive";
import * as P from "./player.js";
import type { Track } from "./model.js";

/** create a menu under `parent`; returns open(anchor) which lists the plugin's qualities for the current track */
export function create(parent: () => ui.NodeLike): (anchor: ui.Node) => void {
  const items = signal<[number, string][]>([]);
  const anchor = signal<ui.Node | undefined>(undefined);
  let qs: { id: string; label: string }[] = [];
  let track: Track | null = null;
  let m: ui.Menu | null = null;
  const mk = () => ui.menu(parent(), { placement: "top-end", items: () => items(), anchor: () => anchor(), onActivate: (e: { key: number }) => {
    const t = track;
    if (!t) return;
    if (e.key === 99) P.setQuality(t, null);
    else if (qs[e.key - 100]) P.setQuality(t, qs[e.key - 100].id);
  } } as any) as ui.Menu;
  return (a) => {
    const t = P.current();
    if (!t || !P.canQuality(t)) return;
    track = t;
    P.listQualities(t).then((list) => {
      if (!list.length) return;
      qs = list;
      const cur = P.qualityOf(t.online!.plugin);
      items.set([[99, (cur === null ? "✓ " : "") + "最高可用（默认）"], ...list.map((q, i): [number, string] => [100 + i, (cur === q.id ? "✓ " : "") + q.label])]);
      anchor.set(a);
      (m ??= mk());
      setTimeout(() => m!.call("open"), 0);
    }, () => {});
  };
}
