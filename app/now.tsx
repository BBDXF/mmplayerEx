// Now-playing page: large cover + track info + lyrics list (synced lines padded with PAD blank rows so the first/last line can sit centred).
// Everything follows signals (vm.ts: track / lyr / lyricLine); the only imperative bits are the recycled lyric rows and scroll-to-centre.
import * as ui from "drawgui";
import { render } from "drawgui/jsx";
import { computed, effect, signal, untrack } from "drawgui/reactive";
import { coverBytes } from "./covers.js";
import * as CV from "./coverview.js";
import * as P from "./player.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import { fullscreen, toggleFullscreen } from "./video.js";
import * as LM from "./lyricmatch.js";
import { ICON } from "./ctx.js";

export const SIZE = 320;
const PAD = 5, ROW = 56, FOLLOW_PAUSE = 3000, CENTRE = 2;

export const showLyrics = signal(true);
const VIDEO_EXT = new Set(["mp4", "mkv", "webm", "avi", "mov", "ts", "flv", "m4v"]);
const isVideoPathNow = () => {
  const p = VM.track()?.path ?? "";
  const i = p.lastIndexOf(".");
  return i >= 0 && VIDEO_EXT.has(p.slice(i + 1).toLowerCase());
};
/** the playing track is a local video: the "now" page then shows the video overlay in the
 * content area (no cover/lyrics) and controls stay in the shared player bar. Derived from
 * the playing track, so a mixed queue switches sources seamlessly. */
export const isVideo = computed(() => isVideoPathNow());

export function create(parent: ui.Node) {
  const lines = () => VM.lyr()?.lines ?? [];
  const pad = () => (VM.lyr()?.synced ? PAD : 0);
  // the now page is "active" for either source: audio (cover + lyrics) or video (the
  // overlay is in the content area; this page's boxes hide, leaving the page slot clear)
  const active = () => S.view().kind === "now";
  let pausedUntil = 0; // manual scrolling pauses auto-follow
  let match!: ReturnType<typeof LM.create>;
  let root!: ui.Box, img!: ui.Image, list!: ui.List;
  const rowsState = new Map<number, { root: ui.Node; row: number; text: ui.Text; tr: ui.Text }>(); // row root handle -> row widgets

  const bindRow = (row: number, r: ui.Node) => {
    let st = rowsState.get(r.handle);
    if (!st) {
      const box = ui.box(r, { class: "row-box", direction: "column", justify: "center", width: "100%", height: ROW, padding_l: 16, padding_r: 16, gap: 2 });
      rowsState.set(r.handle, (st = { root: r, row, text: ui.text(box, { class: "lyr-text", width: "100%" }), tr: ui.text(box, { class: "lyr-tr", width: "100%" }) }));
    }
    st.row = row;
    const synced = !!VM.lyr()?.synced, cur = VM.lyricLine.peek();
    const i = row - pad();
    const l = lines()[i];
    r.set("class", "lyr-row" + (synced && i === cur ? " cur" : "") + (synced && l && i < cur ? " past" : ""));
    st.text.set("text", l ? l.text : "");
    st.tr.set("text", l && l.tr ? l.tr : "");
    st.tr.set("visible", !!(l && l.tr));
  };

  render(() => (
    <box class="now-view" ref={(b) => { root = b; }} direction="row" align="center" justify="center" width="100%" height="100%" gap={() => (showLyrics() ? 56 : 0)}
      visible={() => active() && !isVideoPathNow()}>
      <box class="now-side" direction="column" align="start" justify="center" width={SIZE} shrink={0} gap={20}>
        <box class="cover now-cover" width={SIZE} height={SIZE} shrink={0} overflow="clip">
          <image width={SIZE} height={SIZE} image_fit="cover" visible={false} ref={(i) => { img = i; }} />
          <text class="cover-note-big" width={SIZE} height={SIZE} text_align="center" text="♪" visible={() => !VM.hasCover()} />
        </box>
        <box class="now-info" direction="column" justify="center" width={SIZE} shrink={1} gap={6}>
          <text class="now-title" width="100%" text={() => VM.track()?.title ?? "未在播放"} />
          <text class="now-artist" width="100%" text={() => VM.track()?.artist ?? ""} />
          <text class="page-sub" width="100%" text={() => VM.track()?.album ?? ""} />
        </box>
      </box>
      <box class="now-lyrics" direction="column" grow={1} shrink={1} min_width={0} height="100%" visible={showLyrics}>
        <box direction="row" justify="end" width="100%" height={36} shrink={0} visible={() => !!VM.track()}>
          <button class="ghost" height={32} padding_l={10} padding_r={10} icon={ICON["chevron-up"] || undefined}
            text={() => (isVideoPathNow() ? (fullscreen() ? "退出全屏" : "全屏") : "")} visible={() => isVideoPathNow()}
            tooltip={() => (fullscreen() ? "退出全屏（Esc）" : "全屏")} onActivate={() => toggleFullscreen()} />
          <button class="ghost" height={32} padding_l={10} padding_r={10} text="匹配歌词" tooltip="手动搜索并选择歌词 / Match lyrics manually" icon={ICON.lyrics || undefined} onActivate={() => match.open()} />
        </box>
        <text class="lyr-empty" width="100%" grow={1} text_align="center" text="暂无歌词" visible={() => !VM.lyr()} />
        <list class="lyr-list" width="100%" grow={1} shrink={1} min_height={0} visible={() => !!VM.lyr()} ref={(l) => { list = l; }}
          rowHeight={ROW}
          provider={{
            count: () => { const l = VM.lyr(); return l ? l.lines.length + 2 * pad() : 0; },
            key: (i: number) => i + 1,
            bind: bindRow,
          }}
          onScroll={() => (pausedUntil = Date.now() + FOLLOW_PAUSE)}
          onSelect={(e) => {
            const l = VM.lyr()?.synced ? lines()[e.index - PAD] : null;
            if (!l) return;
            pausedUntil = 0;
            if (P.current()) P.seekTo(l.t);
          }} />
      </box>
    </box>
  ), parent);
  match = LM.create(parent);

  // cover: decoded only while the page is shown
  effect(() => {
    if (!active() || isVideoPathNow()) return;
    const t = VM.track();
    CV.bind(img, VM.hasCover() && t ? t : null, SIZE * 2);
  });
  // lyrics: repaint rows when the lyrics / current line change; keep the current line centred (unless the user scrolled; a new track / page forces it)
  let lastLyr: unknown = null, wasShown = false;
  effect(() => {
    const l = VM.lyr(), i = VM.lyricLine(), shown = showLyrics() && active() && !isVideoPathNow();
    untrack(() => {
      const force = l !== lastLyr || shown !== wasShown;
      if (l !== lastLyr) pausedUntil = 0;
      lastLyr = l;
      wasShown = shown;
      list.call("refresh");
      if (shown && l?.synced && i >= 0 && (force || Date.now() >= pausedUntil)) list.call("scroll_to", i + PAD, CENTRE); // drawgui defers it until the list is laid out
    });
  });

  return {
    root, img, match, list, listNode: list,
    rowNode: (i: number) => [...rowsState.values()].find((st) => st.row === i)?.root,
    range() { let first = 1e9, last = -1; for (const st of rowsState.values()) if (st.row >= 0) (first = Math.min(first, st.row), (last = Math.max(last, st.row))); return { first: last < 0 ? -1 : first, last }; },
    lyrics: () => { const l = VM.lyr(); return { shown: showLyrics.peek(), synced: !!l?.synced, cur: VM.lyricLine.peek(), count: lines().length, has: !!l, pausedUntil }; },
    isShown: () => showLyrics.peek(),
    setLyrics: (v: boolean) => showLyrics.set(v),
  };
}
