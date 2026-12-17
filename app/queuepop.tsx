// Queue popup (opened from the player bar): scrollable list of the play queue, the playing entry highlighted; click = jump there.
// Works on every page (also the now page / fullscreen-less video) so switching never needs the queue page.
import * as ui from "drawgui";
import { effect, untrack } from "drawgui/reactive";
import * as P from "./player.js";
import * as S from "./store.js";
import { fmt } from "./util.js";

const ROW = 48;

export function QueuePopup({ n }: { n: any }) {
  let list!: ui.List, pop!: ui.Popup;
  const rows = new Map<number, { name: ui.Text; sub: ui.Text }>();
  const bind = (i: number, r: ui.Node) => {
    let st = rows.get(r.handle);
    if (!st) {
      const box = ui.box(r, { class: "row-box", direction: "column", justify: "center", width: "100%", height: ROW, padding_l: 12, padding_r: 12, gap: 2 });
      rows.set(r.handle, (st = { name: ui.text(box, { class: "group-name", width: "100%", text_overflow: "ellipsis" }), sub: ui.text(box, { class: "group-sub", width: "100%", text_overflow: "ellipsis" }) }));
    }
    const t = S.queue.peek()[i];
    r.set("class", "group-row" + (i === S.cur.peek() ? " active" : ""));
    st.name.set("text", t ? (i === S.cur.peek() ? "▶ " : "") + t.title : "");
    st.sub.set("text", t ? [t.artist, t.dur ? fmt(t.dur) : ""].filter(Boolean).join(" · ") : "");
  };
  // refresh when the queue or the playing index changes
  effect(() => { S.queue(); S.cur(); untrack(() => list?.call("refresh")); });
  n.openQueue = (anchor: ui.Node) => {
    pop.set("anchor", anchor);
    pop.call("open");
    setTimeout(() => { list.call("refresh"); try { list.scroll_to(0, Math.max(0, (S.cur.peek() - 3) * ROW)); } catch { /* list gone */ } }, 0);
  };
  return (
    <popup class="dialog" placement="top-end" dismiss ref={(p) => { pop = p; }} direction="column" width={380} max_width="92%" padding_l={8} padding_r={8} padding_t={10} padding_b={8} gap={6}>
      <box direction="row" align="center" width="100%" height={28} padding_l={8} padding_r={4} shrink={0}>
        <text class="dlg-title" grow={1} text={() => "播放队列 · " + S.queue().length + " 项"} />
      </box>
      <list class="group-list" width="100%" height={ROW * 7} shrink={1} min_height={ROW * 3} rowHeight={ROW} ref={(l) => { list = l; }}
        provider={{ count: () => S.queue().length, key: (i: number) => i + 1, bind }}
        onSelect={(e) => { P.jumpTo(e.index); }} />
      <text class="set-note" width="100%" height={22} shrink={0} visible={() => S.queue().length === 0} text="队列为空" />
    </popup>
  );
}
