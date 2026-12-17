// Group list (folders): a virtualized <list> of group rows on the left of the songs table. Look: .group-row in style.ts.
import * as ui from "drawgui";
import { render } from "drawgui/jsx";
import { effect, untrack } from "drawgui/reactive";
import * as S from "./store.js";
import * as VM from "./vm.js";
import * as CV from "./coverview.js";
import type { Group } from "./model.js";

interface Row { row: number; img: ui.Image; name: ui.Text; sub: ui.Text }

export function create(parent: ui.NodeLike, { onSelect, onPlay }: { onSelect: (g: Group) => void; onPlay: (g: Group) => void }) {
  const rowsState = new Map<number, Row>(); // row root handle -> nodes
  const groups = () => VM.groups.peek();
  let root!: ui.List;
  const bind = (i: number, r: ui.Node) => {
    let st = rowsState.get(r.handle);
    if (!st) {
      const row = ui.box(r, { class: "row-box", direction: "row", align: "center", width: "100%", height: 56, gap: 10, padding_l: 10, padding_r: 10 });
      const cv = ui.box(row, { class: "cover", width: 40, height: 40, shrink: 0, overflow: "clip" });
      const img = ui.image(cv, { width: 40, height: 40, image_fit: "cover", visible: false });
      const box = ui.box(row, { class: "row-box", direction: "column", justify: "center", grow: 1, shrink: 1, min_width: 0, gap: 2 });
      rowsState.set(r.handle, (st = { row: -1, img, name: ui.text(box, { class: "group-name", width: "100%" }), sub: ui.text(box, { class: "group-sub", width: "100%" }) }));
    }
    st.row = i;
    const g = groups()[i];
    r.set("class", "group-row" + (g && g.key === S.view.peek().arg ? " active" : ""));
    st.name.set("text", g?.label ?? "");
    CV.bind(st.img, g ? g.tracks[0] ?? null : null, 128);
    st.sub.set("text", g ? `${g.tracks.length} 首${g.sub ? " · " + g.sub : ""}` : "");
  };
  render(() => (
    <list class="group-list" width={300} height="100%" shrink={0} rowHeight={56} ref={(n) => { root = n; }}
      visible={() => !!VM.groupKind()}
      provider={{ count: () => groups().length, key: (i: number) => i + 1, bind }}
      onSelect={(e) => { const g = groups()[e.index]; if (g) onSelect(g); }}
      onActivate={(e) => { const g = groups()[e.index]; if (g) onPlay(g); }} />
  ), parent);
  effect(() => { VM.groups(); S.view(); untrack(() => root.call("refresh")); }); // new groups / highlighted group
  return {
    root, list: root,
    rowState: (i: number) => [...rowsState.values()].find((st) => st.row === i),
    groups: VM.groups,
    find: (key: string) => groups().find((g) => g.key === key),
  };
}
