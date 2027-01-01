// Native modules registered by the C++ host (src/mod_*.cpp, src/main.cpp).
declare module "mpv" {
  export function create(opts?: Record<string, any>): any;
  export function command(args: any): any;
  export function setProperty(name: string, value: any): any;
  export function getProperty(name: string): any;
  export function observe(name: string): any;
  export function onEvent(cb: (ev: any) => void): void;
  /** one SW-rendered frame as raw RGBA to `path`; {bytes} | {frame:false, error?} when none is ready */
  export function renderToFile(o: { w: number; h: number; format?: string; path: string }): { bytes: number } | { frame: false; error?: string };
  /** one SW-rendered frame: {buf, w, h}, or {frame: false} when no frame is ready yet */
  export function renderVideoFrame(o: { w: number; h: number; format?: string }): { buf: ArrayBuffer; w: number; h: number } | { frame: false };
  /** switch the mpv render context: "gl" renders into a GL texture (needs a current GL
   * context - the drawgui UI thread after the first present), "sw" the software path.
   * Frees the old context and re-selects the video track (playback position preserved).
   * {ok: true, backend} | {ok: false, error} */
  export function setRenderBackend(mode: "gl" | "sw"): { ok: boolean; backend?: string; error?: string; sw_restore_failed?: boolean };
  /** one GL-rendered frame: {frame: true, tex, w, h} (hand `tex` to
   * dg_node_set_image_gl_texture with DG_GL_ORIGIN_BOTTOM_LEFT), or {frame: false} when
   * no new frame is ready (the texture keeps the last one - no re-push needed) */
  export function renderVideoFrameGL(o: { w: number; h: number }): { frame: true; tex: number; w: number; h: number } | { frame: false; error?: string };
  /** the active render backend: "gl" | "sw" | null when none is created */
  export function renderBackend(): string | null;
  /** which decode path the video decoder selected: {mode, label} - mode is mpv's
   * "hwdec-current" ("no" = software / nothing decoded yet), label the human form
   * ("zero-copy (vaapi)" | "copy (vaapi-copy)" | "software") */
  export function hwdecMode(): { mode: string; label: string };
  export function destroy(): void;
}
declare module "http" {
  export interface HttpResponse { status: number; headers: Record<string, string>; body: any }
  export function request(opts: {
    method?: string; url: string; headers?: Record<string, string>; body?: any;
    timeout?: number; as?: "text" | "arraybuffer"; followRedirects?: boolean;
  }): Promise<HttpResponse> & { cancel(): void };
}
declare module "sys" {
  export function readdir(path: string): any;
  export function writeFile(path: string, data: any): any;
  export function mkdir(path: string): any;
  export function exists(path: string): boolean;
  export function cpuMs(): number;
  export function tmpdir(): string;
  export function exeDir(): string;
  export function rename(from: string, to: string): any;
  export function readBytes(path: string, ...rest: any[]): any;
  export function remove(path: string): any;
  export function getenv(name: string): string | undefined;
  export function readFile(path: string): any;
  export function isDir(path: string): boolean;
  /** open a file/folder with the OS (xdg-open / ShellExecute / open); fire and forget */
  export function openPath(path: string): boolean;
  /** config.json "proxy" (empty = unset, "none" = direct) */
  export function setProxy(v: string): void;
  /** explicit/system (non-PAC) proxy for streaming this URL through mpv, or "" */
  export function proxyFor(url: string): string;
}
declare module "tags" {
  export function read(path: string, ...rest: any[]): any;
  export function decodeText(buf: any): string;
}
declare module "media" {
  export function init(): any;
  export function setMetadata(m: any): void;
  export function setState(s: any): void;
  export function seeked(pos: number): void;
  export function onCommand(cb: (cmd: any) => void): void;
}
declare module "plugin" {
  /** Evaluates an andyplayer-compatible plugin script on its own thread; resolves to metadata JSON: id,name,version,author,type,description,userVariables,searchTypes,capabilities. */
  /** `id` may be null: the id is then taken from the script's plugin.id (duplicates of an already open id reject). */
  export function open(id: string | null, source: string, opts: { storageDir: string }): Promise<string>;
  /** Calls plugin[fn](...JSON.parse(argsJson)); resolves to the JSON result string (or null). */
  export function call(id: string, fn: string, argsJson: string): Promise<string | null>;
  export function setEnv(id: string, env: Record<string, string>): void;
  export function close(id: string): void;
  export function onLog(cb: (id: string, level: "log" | "warn" | "error", text: string) => void): void;
}
