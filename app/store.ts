// Reactive state (drawgui/reactive signals). Data modules write the slices, views read them inside effects / JSX getters.
// Logic modules stay UI-free: they only import this file (and drawgui/reactive), never ctx or drawgui nodes.
import { signal, batch } from "drawgui/reactive";
import { cfg } from "./config.js";
import type { PluginInfo, PluginLog, Playlist, PlayMode, Track, View } from "./model.js";

// --- UI state ---
/** kind: all | folders (arg = group key) | playlist (arg = id) | queue | settings | now */
export const view = signal<View>({ kind: "all", arg: null });
export const search = signal("");
/** library folders (mirrors cfg.folders; library.setFolders keeps both in step) */
export const folders = signal<string[]>(cfg.folders);
export const dark = signal(cfg.dark === true);
export const themeId = signal(cfg.theme ?? "fluent2");

// --- player slices (player.ts owns the writes; `pl` there is a facade over these) ---
export const cur = signal(-1);
export const paused = signal(true);
export const loaded = signal(false);
/** a track was started this session (false for a restored queue entry nobody pressed play on, and after stop) */
export const started = signal(false);
export const pos = signal(0);
export const duration = signal(0);
export const volume = signal(100);
export const muted = signal(false);
export const mode = signal<PlayMode>("seq");
export const error = signal("");
export const queue = signal<Track[]>([]);
/** bumps on every (re)start of a track, even the same index: lyrics / cover reload */
export const trackRev = signal(0);
/** bumps when an online cover finished loading (or failed) */
export const coverRev = signal(0);

// --- data versions ---
export const libRev = signal(0); // library tracks / tags / scan progress changed (throttled while scanning)
/** user playlists; edited in place through playlists.mutate() */
export const playlists = signal<Playlist[]>([]);

/** set several UI slices at once (one effect flush). */
export function set(patch: { view?: View; search?: string; dark?: boolean }) {
  batch(() => {
    if (patch.view !== undefined) view.set(patch.view);
    if (patch.search !== undefined) search.set(patch.search);
    if (patch.dark !== undefined) dark.set(patch.dark);
  });
}
/** any signal (for lookup tables) */
export type Sig = ReturnType<typeof signal<any>>;

/** rows of the online page (tracks of the current query; onlinepage.tsx owns the writes) */
export const onlineRows = signal<Track[]>([]);

// --- plugins (plugins.ts owns the writes) ---
export const plugins = signal<PluginInfo[]>([]);
/** ring of the last 500 plugin log lines, newest last */
export const pluginLogs = signal<PluginLog[]>([]);
