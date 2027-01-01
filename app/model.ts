// Domain types shared by the data layer (store, config, library, player, lyrics, covers, media) and the views.
export type PlayMode = "seq" | "loop" | "one" | "shuffle";

export interface Track {
  path: string;
  root: string; // library folder it was found under ("" for ad-hoc files)
  rel: string; // directory below root
  size: number;
  mtime: number;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNo: number;
  year: string | number;
  dur: number;
  hasCover: boolean;
  tagged: boolean;
  hay: string; // lower-case search text
  // raw tag values / file-name fallbacks (library internals)
  tTitle: string; tArtist: string; tAlbum: string; tTrack: string | number;
  fnArtist: string; fnTitle: string;
  adhoc?: boolean; // not in the library (dropped / restored file)
  /** online song from a music plugin: `path` is the synthetic key `online:<plugin>:<songId>`, `song` the original plugin JSON */
  online?: { plugin: string; song: any };
}

export interface Group {
  key: string;
  label: string;
  tracks: Track[];
  dur: number;
  sub?: string;
}
export type GroupKind = "folders";

export interface Playlist { id: number; name: string; tracks: string[] }
/** side map stored next to track-key lists (queue.json / playlists.json) for online tracks */
export type OnlineMap = Record<string, { plugin: string; song: any }>;

/** Player state (the `pl` object). */
export interface PlayerState {
  queue: Track[]; // play order (shuffled when mode === "shuffle")
  orig: Track[] | null; // order before shuffle
  cur: number;
  mode: PlayMode;
  paused: boolean;
  loaded: boolean; // mpv has the current file
  pos: number;
  duration: number;
  volume: number; // 0..100
  muted: boolean;
  error: string;
  errors: number;
  startAt: number;
}

/** config.json */
/** video render path setting value (config.json `videoRenderer`, env MMPLAYER_VIDEO_RENDERER) */
export type VideoRenderer = "auto" | "gpu" | "cpu";
export interface Config {
  /** http proxy for plugin fetches/streams, e.g. "http://host:port"; "none" = direct (default: env / Windows system proxy) */
  proxy?: string;
  dark: boolean;
  /** drawgui theme: fluent2 | material3 | ant | shadcn */
  theme?: string;
  folders: string[];
  volume: number;
  muted: boolean;
  mode: PlayMode;
  current: number;
  pos: number;
  lastFolder?: string;
  /** close button hides the window to the system tray (only effective while a tray exists) */
  closeToTray?: boolean;
  /** video render path: "auto" = mpv renders into a GL texture when the window has a GL
   * renderer, permanent SW frames otherwise; "gpu" = request GL explicitly; "cpu" = SW only.
   * Env MMPLAYER_VIDEO_RENDERER overrides. */
  videoRenderer?: VideoRenderer;
  [k: string]: unknown;
}
/** queue.json */
export interface QueueDoc { items: string[]; orig: string[] | null; online?: Record<string, { plugin: string; song: any }> }

export interface LyricLine { t: number; text: string; tr?: string }
export interface Lyrics { synced: boolean; lines: LyricLine[] }
export interface FoundLyrics extends Lyrics { src: "lrc" | "embedded" | "plugin" }

export interface LibraryState {
  tracks: Track[];
  byPath: Map<string, Track>;
  scanning: boolean;
  phase: "" | "walk" | "tags";
  done: number;
  total: number;
  version: number;
}

export type ViewKind = "all" | "folders" | "playlist" | "queue" | "settings" | "now" | "plugins" | "online";
export interface View { kind: ViewKind | (string & {}); arg: any }

export interface PluginVar { key: string; name: string; hint?: string; secret?: boolean; multiline?: boolean }
export interface PluginInfo {
  id: string; name: string; version: string; author: string;
  type: "music" | "video" | "lyrics" | "hub";
  /** one-paragraph usage/config text; may be empty */
  description: string;
  /** full path of the plugin script */
  file: string;
  origin: "exe" | "data";
  enabled: boolean;
  status: "ok" | "error";
  error?: string;
  capabilities: string[];
  userVariables: PluginVar[];
  searchTypes?: string[];
}
export interface PluginLog { t: number; id: string; level: string; text: string }
