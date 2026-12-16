// App-wide keyboard shortcuts via dg_app_add_shortcut (lowest router level: a focused text field gets bare keys first).
import * as ui from "drawgui";
import { dg } from "drawgui";
import { app, window } from "./ctx.js";
import * as P from "./player.js";
import { pl } from "./player.js";

const BASE = 32770;
const KEYS = [
  ["Space", "toggle", true], ["Ctrl+Left", "prev"], ["Ctrl+Right", "next"], ["Left", "back5", true], ["Right", "fwd5", true],
  ["Ctrl+Up", "volup"], ["Ctrl+Down", "voldown"], ["Ctrl+F", "search"], ["M", "mute", true], ["L", "lyrics", true], ["Ctrl+M", "mode"],
];
export const SHORTCUTS = KEYS.map((k) => k[0]);
/** action id of a chord by name (-1 when unknown). Chord names parse via drawgui's
 * parse_user_chord ("Ctrl" = Mod, key names from the logical key table); all chords
 * used here are valid. The fullscreen video overlay rebinds Space/Enter/Left/Right/Esc
 * while shown and restores Space/Left/Right on hide (video.ts); its overlay action ids
 * are >= DG_USER_ACTION_BASE (32800) and have no byId entry, so the "action" listener
 * below ignores them. */
export const chordId = (chord: string) => {
  const i = KEYS.findIndex((k) => k[0] === chord);
  return i < 0 ? -1 : BASE + i;
};

/** ctx: {searchNode, goAll()}. Returns run(name). */
export function init({ searchNode, goAll, toggleLyrics }: { searchNode: ui.TextField; goAll: () => void; toggleLyrics: () => void }) {
  const act: Record<string, () => unknown> = {
    toggle: () => P.togglePause(),
    prev: () => P.prev(),
    next: () => P.next(),
    back5: () => pl.cur >= 0 && P.seekTo(Math.max(0, pl.pos - 5)),
    fwd5: () => pl.cur >= 0 && P.seekTo(pl.duration > 0 ? Math.min(pl.duration - 0.5, pl.pos + 5) : pl.pos + 5),
    volup: () => P.setVolume(Math.min(1, (pl.muted ? 0 : pl.volume) / 100 + 0.05)),
    voldown: () => P.setVolume(Math.max(0, pl.volume / 100 - 0.05)),
    mute: () => P.toggleMute(),
    mode: () => P.cycleMode(),
    lyrics: () => toggleLyrics(),
    search: () => { goAll(); const f = () => searchNode.call("focus"); try { f(); } catch { setTimeout(() => { try { f(); } catch {} }, 0); } },
  };
  const byId = new Map();
  KEYS.forEach(([chord, name, bare], i) => {
    byId.set(BASE + i, { name, bare: !!bare });
    if (dg.dg_app_add_shortcut(app, chord as string, BASE + i) < 0) console.log("shortcut " + chord + " failed: " + dg.dg_last_error());
  });
  ui.on(null, "action", (e) => {
    if (ui.env("MMPLAYER_DBG")) console.log("action " + JSON.stringify(e));
    const a = byId.get(e.action_id);
    if (!a) return;
    if (a.bare && dg.dg_window_get_focus(window) === searchNode.handle) return;
    act[a.name]();
  });
  return (name: string) => act[name]();
}
