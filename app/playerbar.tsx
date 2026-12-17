// Bottom player bar: cover + title, transport, seek, time, volume. JSX with reactive props over the player signals; actions go to player.ts.
import * as ui from "drawgui";
import { effect } from "drawgui/reactive";
import { ICON } from "./ctx.js";
import { fmt } from "./util.js";
import * as P from "./player.js";
import * as S from "./store.js";
import * as VM from "./vm.js";
import * as CV from "./coverview.js";
import * as video from "./video.js";
import * as Q from "./quality.js";
import type { Track } from "./model.js";
import * as Swap from "./swap.js";
import { QueuePopup } from "./queuepop.js";

const MODE_ICON: Record<string, string> = { seq: "list", loop: "repeat", one: "repeat-one", shuffle: "shuffle" };
const ico = (name: string) => ICON[name] || undefined;

const { track, hasCover, lyricText } = VM;

const volText = () => Math.round(S.muted() ? 0 : S.volume()) + "%";
/** the playing track is a local video: the bar's cover slot shows a play glyph instead of
 * the art, adds a fullscreen toggle, and works whether the "now" page or the video
 * overlay is on screen. */
const isVideo = () => video.isVideoTrack(track());

export function PlayerBar({ n, hidden }: { n: any; hidden?: () => boolean }) {
  let ph!: ui.Image;
  let openQ: ((a: ui.Node) => void) | null = null;
  let qBtn!: ui.Node;
  let openL: ((a: ui.Node) => void) | null = null;
  let lBtn!: ui.Node;
  let openS: ((t: Track, a: ui.Node) => void) | null = null;
  let sBtn!: ui.Node;
  let queueBtn!: ui.Node;
  return (
    <box class="playerbar" direction="row" align="center" width="100%" height={88} shrink={0} padding_l={24} padding_r={24} gap={16}
      visible={() => !(hidden && hidden())} ref={(b) => { n.bar = b; }}>
      <box class="bar-sec bar-track" direction="row" align="center" grow={1} shrink={1} basis={0} min_width={0} gap={12}>
        <box class="cover cover-click" direction="column" align="center" justify="center" width={56} height={56} shrink={0} overflow="clip" tooltip="正在播放" ref={(b) => { n.coverBox = b; }}>
          <image width={28} height={28} image_fit="contain" ref={(i) => { ph = i; }} />
          <image width={56} height={56} image_fit="cover" visible={false} ref={(i) => { n.coverImg = i; effect(() => { const t = track(); CV.bind(i, hasCover() && !isVideo() ? t : null, 128, { node: ph, video: isVideo() }); }); }} />
        </box>
        <box class="bar-sec" direction="column" grow={1} shrink={1} min_width={0} gap={2}>
          <text class="track-title" width="100%" text={() => { const t = track(); return t ? t.title : S.error() ? "" : "未在播放"; }} />
          <text class="track-sub" width="100%" text={() => { const t = track(); return S.error() ? S.error() : t ? `${t.artist || "未知歌手"} · ${t.album || "未知专辑"}` : ""; }} />
          <text class="bar-lyric" width="100%" text={lyricText} ref={(t) => { n.blyric = t; }} />
        </box>
      </box>
      <box class="bar-sec bar-center" direction="column" align="center" grow={0} shrink={1} width={420} min_width={0} gap={6}>
        <box class="bar-sec bar-transport" direction="row" align="center" justify="center" gap={10} height={40}>
          <button class={() => (S.mode() === "seq" ? "ghost btn-mode" : "ghost btn-mode on")} width={36} height={36} icon={() => ico(MODE_ICON[S.mode()])}
            tooltip={() => P.MODE_NAME[S.mode()] + "（Ctrl+M 切换）"} ref={(b) => { n.mode = b; }} onActivate={() => P.cycleMode()} />
          <button class="ghost btn-prev" width={36} height={36} icon={ico("previous")} tooltip="上一首" ref={(b) => { n.prev = b; }} onActivate={() => P.prev()} />
          <button class="accent btn-play" width={40} height={40} icon={() => ico(S.paused() || !S.loaded() ? "play" : "pause")} tooltip={() => (S.paused() ? "播放" : "暂停")}
            ref={(b) => { n.play = b; }} onActivate={() => P.togglePause()} />
          <button class="ghost btn-next" width={36} height={36} icon={ico("next")} tooltip="下一首" ref={(b) => { n.next = b; }} onActivate={() => P.next()} />
        </box>
        <box class="bar-sec bar-progress" direction="row" align="center" width="100%" gap={6} height={22}>
          <text class="time" width={40} text_align="right" text={() => fmt(S.pos())} />
          <slider class="seek" grow={1} height={22} min={0} max={1} step={0.001} value={() => (S.duration() > 0 ? Math.min(1, S.pos() / S.duration()) : 0)}
            ref={(s) => { n.seek = s; }} onChange={(e) => P.seekFrac(e.value)} />
          <text class="time" width={40} text={() => (S.duration() > 0 ? fmt(S.duration()) : "0:00")} />
        </box>
      </box>
      <box class="bar-sec bar-volume" direction="row" align="center" justify="end" grow={1} shrink={1} basis={0} min_width={0} gap={8}>
        <button class="ghost btn-swap" width={36} height={36} icon={ico("swap")} visible={() => !!track()?.online} tooltip="换源（在其他插件 / 来源找同名，仅换这一次播放）"
          ref={(b) => { sBtn = b; openS = Swap.create(() => n.bar); }} onActivate={() => { const t = track(); if (t) openS?.(t, sBtn); }} />
        <button class="ghost btn-lines" width={36} height={36} icon={ico("lines")} visible={() => P.canLines(track())} tooltip="线路（切换后在当前位置重新加载）"
          ref={(b) => { lBtn = b; openL = Q.createLines(() => n.bar); }} onActivate={() => openL?.(lBtn)} />
        <button class="ghost btn-quality" width={36} height={36} icon={ico("quality")} visible={() => P.canQuality(track())} tooltip={() => (video.isVideoTrack(track()) ? "画质" : "音质") + "（立即生效）"}
          ref={(b) => { qBtn = b; openQ = Q.create(() => n.bar); }} onActivate={() => openQ?.(qBtn)} />
        <button class="ghost btn-queue" width={36} height={36} icon={ico("queue-next")} tooltip="播放队列" ref={(b) => { queueBtn = b; }} onActivate={() => n.openQueue?.(queueBtn)} />
        <button class="ghost btn-fs-bar" width={36} height={36} visible={() => !!track() && S.started()} icon={() => ico(video.fullscreen() ? "full-screen-minimize" : "full-screen-maximize")}
          tooltip={() => (video.fullscreen() ? "退出全屏（Esc）" : "全屏")} ref={(b) => { n.fsBar = b; }} onActivate={() => video.toggleFullscreen()} />
        <button class="ghost btn-mute" width={36} height={36} icon={() => ico(S.muted() || S.volume() === 0 ? "mute" : "volume")} ref={(b) => { n.mute = b; }} onActivate={() => P.toggleMute()} />
        <slider class="volume" width={100} height={22} min={0} max={1} step={0.01} value={() => (S.muted() ? 0 : S.volume() / 100)} ref={(s) => { n.vol = s; }} onChange={(e) => P.setVolume(e.value)} />
        <text class="time" width={36} text_align="right" tooltip={() => "音量 " + volText()} text={() => (S.muted() ? "静音" : volText())} />
      </box>
      <QueuePopup n={n} />
    </box>
  );
}
