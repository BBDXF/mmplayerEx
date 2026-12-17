// Track details dialog (right-click a row -> 详细信息): tag / file facts from the Track, plus codec /
// bitrate / sample rate / resolution from mpv when that track is the one loaded.
import * as ui from "drawgui";
import { render } from "drawgui/jsx";
import { signal } from "drawgui/reactive";
import * as mpv from "mpv";
import { ICON } from "./ctx.js";
import * as P from "./player.js";
import * as S from "./store.js";
import { ext, fmt } from "./util.js";
import { isVideoTrack } from "./video.js";
import type { Track } from "./model.js";

const SLOTS = 26;
const safe = <T,>(f: () => T): T | undefined => { try { return f(); } catch { return undefined; } };
const size = (b: number) => (b >= 1073741824 ? (b / 1073741824).toFixed(2) + " GB" : b >= 1048576 ? (b / 1048576).toFixed(1) + " MB" : b >= 1024 ? Math.round(b / 1024) + " KB" : b + " B");
const two = (n: number) => String(n).padStart(2, "0");
const when = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };

function rowsOf(t: Track): [string, string][] {
  const r: [string, string][] = [["标题", t.title], ["类型", t.online ? (isVideoTrack(t) ? "在线视频" : "在线") : isVideoTrack(t) ? "视频" : "音频"]];
  if (!isVideoTrack(t)) r.push(["歌手", t.artist], ["专辑", t.album]);
  if (t.albumArtist) r.push(["专辑艺术家", t.albumArtist]);
  if (t.year) r.push(["年份", String(t.year)]);
  if (t.trackNo) r.push(["曲目号", String(t.trackNo)]);
  if (t.dur) r.push(["时长", fmt(t.dur)]);
  if (t.online) {
    const o = t.online, song = o.song ?? {}, pi = S.plugins.peek().find((p) => p.id === o.plugin);
    r.push(["来源插件", pi ? `${pi.name} ${pi.version}（${o.plugin}）` : o.plugin], ["条目 ID", String(song.id ?? "")]);
    if (song.live === true) r.push(["直播", "是"]);
    if (song.albumRef?.title) r.push([isVideoTrack(t) ? "所属合集" : "所属专辑", String(song.albumRef.title)]);
    if (typeof song.artwork === "string" && song.artwork) r.push(["封面地址", song.artwork]);
    const ex = song.extra && typeof song.extra === "object" ? song.extra : {}; // plugin-private scalars (bvid, cid ...)
    for (const k of Object.keys(ex).slice(0, 4)) { const v = ex[k]; if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") r.push([k, String(v)]); }
    const q = P.qualityOf(o.plugin);
    r.push(["画质 / 音质设置", q === null ? "最高可用（默认）" : q]);
    const m = P.sourceMeta(t);
    if (m) {
      if (m.quality) r.push(["当前画质 / 音质", m.quality]);
      if (m.line) r.push(["当前线路", m.line]);
      if (m.kind) r.push(["媒体类型", m.kind === "video" ? "视频" : m.kind === "audio" ? "音频" : m.kind]);
      if (m.mime) r.push(["MIME", m.mime]);
      if (m.host) r.push(["流服务器", m.host + (m.audioHost ? "（画面 + 独立音轨）" : "") + (m.backups > 0 ? `，备用 ${m.backups}` : "")]);
    }
  } else {
    r.push(["格式", ext(t.path).toUpperCase() || "?"], ["大小", size(t.size)]);
    if (t.mtime) r.push(["修改时间", when(t.mtime)]);
  }
  if (S.loaded.peek() && P.current()?.path === t.path) { // live stream facts, only for the loaded track
    const g = (k: string) => safe(() => mpv.getProperty(k)) as any;
    const ac = g("audio-codec-name"), ab = g("audio-bitrate"), ap = g("audio-params"), vp = g("video-params"), vc = g("video-codec"), fps = g("container-fps");
    if (ac) r.push(["音频编码", String(ac)]);
    if (typeof ab === "number" && ab > 0) r.push(["音频码率", Math.round(ab / 1000) + " kbps"]);
    if (ap && ap.samplerate) r.push(["采样率 / 声道", `${ap.samplerate} Hz / ${ap["channel-count"] ?? "?"} 声道`]);
    if (vp && vp.w) r.push(["视频分辨率", `${vp.w} × ${vp.h}`]);
    if (vc) r.push(["视频编码", String(vc)]);
    if (typeof fps === "number" && fps > 0) r.push(["帧率", fps.toFixed(2) + " fps"]);
  }
  if (!t.online) r.push(["路径", t.path]);
  return r;
}

export function create(parent: ui.Node) {
  const items = signal<[string, string][]>([]);
  let dlg!: ui.Popup;
  const slots = Array.from({ length: SLOTS }, (_, i) => i);
  function open(t: Track) {
    items.set(rowsOf(t).slice(0, SLOTS));
    dlg.call("open");
  }
  render(() => (
    <popup class="dialog" modal ref={(p) => { dlg = p; }} direction="column" width={520} max_width="92%" padding_l={20} padding_r={20} padding_t={16} padding_b={16} gap={6}>
      <text class="dlg-title" width="100%" text="详细信息" />
      {slots.map((i) => (
        <box direction="row" width="100%" gap={12} shrink={0} visible={() => i < items().length}>
          <text class="set-desc" width={96} shrink={0} text={() => items()[i]?.[0] ?? ""} />
          <text class="folder-path" grow={1} shrink={1} min_width={0} text_overflow="ellipsis" tooltip={() => items()[i]?.[1] ?? ""} text={() => items()[i]?.[1] ?? ""} />
        </box>
      ))}
      <box direction="row" justify="end" width="100%" height={36} margin_t={6} shrink={0}>
        <button class="btn" width={88} height={32} icon={ICON.close || undefined} onActivate={() => dlg.call("close")}>关闭</button>
      </box>
    </popup>
  ), parent);
  return { open };
}
