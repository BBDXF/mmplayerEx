// Cover thumbnails on image nodes of recycled rows / player bar / now-playing, via drawgui's shared image API (ABI 0.15):
//  * one decode per (album, size): dg_app_load_image_ex(bytes, max_dimension, DG_IMAGE_LOAD_ASYNC) -> DG_EVENT_IMAGE_LOADED
//    (item = image id); every node showing that album then just does dg_node_set_image_id (shared bitmap, no per-node decode);
//  * bind(node, track) is cheap and safe on every row bind; the node is hidden until its picture is ready;
//  * art is read from disk at most PER_TICK albums per timer turn (smooth scrolling);
//  * a recycled node re-bound to another album never shows the old picture (want is checked on every step);
//  * we hold one caller reference per cached image (LRU of MAX_IMAGES, released on eviction); nodes hold their own.
import * as ui from "drawgui";
import { dg } from "drawgui";
import { K, app, ICON } from "./ctx.js";
import { coverKey, peek, coverBytes, onReady } from "./covers.js";

const PER_TICK = 2, MAX_IMAGES = 600;
const want = new Map(); // node -> {key, t, max} | null
const shown = new Map(); // node -> key currently visible
const imgs = new Map(); // key -> {id, req, nodes:Set} (id 0 = pending; -1 = failed); Map order = LRU
const reqs = new Map(); // request id -> key
const queue: ui.NodeLike[] = [];
let timer: ReturnType<typeof setTimeout> | null = null, listening = false;
export const stats = { reads: 0, decodes: 0, loaded: 0 };

const phs = new Map<any, any>(); // cover node -> its default-glyph sibling (visible while no picture is shown)
function hide(node: any) {
  ui.setProp(node, "visible", false);
  shown.delete(node);
  const ph = phs.get(node);
  if (ph) ui.setProp(ph, "visible", true);
}
function show(node: any, key: string, e: any) {
  try {
    dg.dg_node_set_image_id(ui.unwrap(node), e.id);
    ui.setProp(node, "visible", true);
    shown.set(node, key);
    const ph = phs.get(node);
    if (ph) ui.setProp(ph, "visible", false);
  } catch (err) { want.delete(node); shown.delete(node); } // node destroyed before the async load finished
}
function evict() {
  for (const [k, e] of imgs) {
    if (imgs.size <= MAX_IMAGES) break;
    if (e.id === 0) continue;
    imgs.delete(k);
    if (e.id > 0) dg.dg_app_release_image(app, e.id);
  }
}
function onLoaded(e: any) {
  const key = reqs.get(Number(e.item_key));
  if (key === undefined) return;
  reqs.delete(Number(e.item_key));
  const ent = imgs.get(key);
  if (!ent) return;
  ent.id = e.x === 0 && e.item > 0 ? e.item : -1;
  stats.loaded++;
  const nodes = [...ent.nodes];
  ent.nodes.clear();
  if (ent.id > 0) for (const n of nodes) { const w = want.get(n); if (w && w.key === key) show(n, key, ent); }
  evict();
}
function request(node: any, w: any, data: any) {
  let ent = imgs.get(w.key);
  if (!ent) {
    stats.decodes++;
    const r = dg.dg_app_load_image_ex(app, data, 0, w.max, K.DG_IMAGE_LOAD_ASYNC);
    ent = { id: r < 0 ? -1 : 0, nodes: new Set() };
    imgs.set(w.key, ent);
    if (r > 0) reqs.set(r, w.key);
  } else { imgs.delete(w.key); imgs.set(w.key, ent); } // touch
  if (ent.id > 0) show(node, w.key, ent);
  else if (ent.id === 0) ent.nodes.add(node);
}
function pump() {
  timer = null;
  for (let i = 0; i < PER_TICK && queue.length; ) {
    const node = queue.shift();
    const w = want.get(node);
    if (!w || shown.get(node) === w.key) continue;
    const had = peek(w.t) !== undefined;
    const data = coverBytes(w.t);
    if (!had) (stats.reads++, i++);
    if (data) request(node, w, data);
  }
  if (queue.length) timer = setTimeout(pump, 0);
}
// an online cover arrived: re-queue the nodes that want it
onReady((k) => {
  for (const [node, w] of want) if (w && w.key.startsWith(k + "\0") && shown.get(node) !== w.key) queue.push(node);
  if (queue.length && timer === null) timer = setTimeout(pump, 0);
});
/** `max`: longest side in px to keep (≈2x the shown size; use the same value for the same album to share one decode). t = null clears the node. */
export function bind(node: any, t: any, max = 128, ph?: { node: any; video?: boolean }) {
  node = ui.unwrap(node); // key the maps by the raw handle
  if (ph) {
    if (phs.get(node) !== ph.node) phs.set(node, ph.node);
    try { dg.dg_node_set_image_id(ui.unwrap(ph.node), ph.video ? ICON.phVideo : ICON.phMusic); } catch { /* node gone */ }
    ui.setProp(ph.node, "visible", !shown.has(node));
  }
  if (!listening) { listening = true; ui.on(null, "image_loaded", onLoaded); }
  if (!t) { want.set(node, null); return hide(node); }
  const key = coverKey(t) + "\0" + max;
  const w = want.get(node);
  if (w && w.key === key && shown.get(node) === key) return; // unchanged row: keep
  want.set(node, { key, t, max });
  if (shown.has(node)) hide(node);
  const ent = imgs.get(key);
  if (ent && ent.id !== -1) return request(node, want.get(node), null);
  const hit = peek(t);
  if (hit === null || ent) return; // known: no art / failed decode
  if (hit) return request(node, want.get(node), hit);
  queue.push(node);
  if (timer === null) timer = setTimeout(pump, 0);
}
export const isShown = (node: any) => shown.has(ui.unwrap(node));
