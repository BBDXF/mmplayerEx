// Native module "mpv": a single libmpv client for the JS app.
//
// libmpv is loaded at runtime (dlopen / LoadLibrary) from MMPLAYER_LIBMPV, the
// exe directory, or the system search path. include/mpv/client.h (+ render.h /
// render_gl.h for the render API) is needed at build time; no import library, so
// MSVC can use the mingw-built libmpv-2.dll without any .lib generation.
//
//   mpv.create({opt: value, ...})   set options, mpv_initialize
//   mpv.command([ "loadfile", path ])
//   mpv.setProperty(name, value)    string | number | boolean
//   mpv.getProperty(name)           JS value (via MPV_FORMAT_NODE), null when unavailable
//   mpv.observe(name)               property-change events for it
//   mpv.onEvent(fn)                 fn({event, ...}) on the main thread
//   mpv.renderToFile({w,h,format,path})   dump one SW-rendered frame (raw RGBA)
//                                        (-> {bytes} | {frame:false, error?})
//   mpv.renderVideoFrame({w,h,format})    one SW frame as {buf:ArrayBuffer,w,h}
//                                        ({frame:false} when no video frame is ready)
//   mpv.setRenderBackend("gl"|"sw")      switch the mpv render context: "gl" renders
//                                        into a GL texture via the render API (needs a
//                                        current GL context - the drawgui UI thread
//                                        after the first present); frees the old
//                                        context and re-selects the video track
//                                        (-> {ok, backend} | {ok:false, error})
//   mpv.renderVideoFrameGL({w,h})        one GL-rendered frame: {frame:true, tex, w, h}
//                                        (tex = the GL_TEXTURE_2D mpv drew into; hand it
//                                        to dg_node_set_image_gl_texture) | {frame:false}
//   mpv.renderBackend()                "gl" | "sw" | null (diagnostics)
//   mpv.hwdecMode()                    {mode, label}: which decode path the video decoder
//                                        selected (mode = mpv's "hwdec-current", "no" when
//                                        software / nothing decoded yet; label = the human
//                                        form "zero-copy (vaapi)" / "copy (vaapi-copy)" /
//                                        "software")
//   mpv.destroy()
// Events: {event:"property-change", name, value} | {event:"end-file", reason, error?}
//         | {event:"file-loaded"|"start-file"|"idle"|"shutdown"|"seek"|"playback-restart"}
// mpv's wakeup callback only calls dg_wake(); the loop then drains
// mpv_wait_event(0) on the main thread (pump_mpv). "time-pos" is throttled to 4 Hz.
//
// GL texture video path (ABI 0.47 drawgui): mod_mpv owns the GL side - the texture
// and FBO are created with dg_gl_get_proc_address()-loaded entry points (the same
// context drawgui's GL presenter makes current), mpv renders into the FBO, and JS
// pushes the texture id to dg_node_set_image_gl_texture(). drawgui borrows the
// texture (never deletes it); mod_mpv owns deletion (backend switch / destroy).
//
// hwdec on the GL switch: the create passes the native display params mpv's VAAPI
// backend opens its VADisplay from (MPV_RENDER_PARAM_X11_DISPLAY / WL_DISPLAY /
// DRM_DISPLAY_V2 - see acquire_gl_native()), and the hwdec option becomes the
// ordered fallback chain "vaapi,vaapi-copy" (direct zero-copy first, decoder-side
// copy next, mpv's built-in software fallback last). After the first GL frame JS
// queries hwdec-current via hwdecMode() and logs one line (video.ts).
#include <clocale>
#include <mpv/client.h>
#include <mpv/render.h>   // render API; symbols optional (video profile), header ships with every profile
#include <mpv/render_gl.h>  // GL backend params (mpv_opengl_init_params / mpv_opengl_fbo)


#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "modules.h"

#ifdef _WIN32
#include <windows.h>
#else
#include <dirent.h>  // opendir()/readdir() — /dev/dri renderD* scan (acquire_gl_native)
#include <dlfcn.h>
#include <fcntl.h>   // open(), O_RDWR/O_RDONLY/O_CLOEXEC — DRM render node
#include <unistd.h>  // access(), F_OK — /dev/dxg probe in setup_hwdec_env()
#endif

namespace mm {
namespace {

struct Api {
  decltype(&mpv_create) create;
  decltype(&mpv_initialize) initialize;
  decltype(&mpv_terminate_destroy) terminate_destroy;
  decltype(&mpv_command) command;
  decltype(&mpv_command_async) command_async;
  decltype(&mpv_set_option_string) set_option_string;
  decltype(&mpv_set_property_string) set_property_string;
  decltype(&mpv_get_property) get_property;
  decltype(&mpv_free_node_contents) free_node_contents;
  decltype(&mpv_observe_property) observe_property;
  decltype(&mpv_wait_event) wait_event;
  decltype(&mpv_set_wakeup_callback) set_wakeup_callback;
  decltype(&mpv_error_string) error_string;
  decltype(&mpv_event_name) event_name;
  decltype(&mpv_request_log_messages) request_log_messages;
  // render API — dlopen'd from a video-profile libmpv; null on audio-only builds.
  decltype(&mpv_render_context_create) render_context_create;
  decltype(&mpv_render_context_update) render_context_update;
  decltype(&mpv_render_context_render) render_context_render;
  decltype(&mpv_render_context_free) render_context_free;
  decltype(&mpv_render_context_report_swap) render_context_report_swap;  // optional: better video timing when called consistently
};

Api g_api{};
bool g_loaded = false;
std::string g_load_error;

#ifdef _WIN32
using Lib = HMODULE;
Lib open_lib(const std::string& p) { return LoadLibraryExA(p.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH); }
void* sym(Lib l, const char* n) { return reinterpret_cast<void*>(GetProcAddress(l, n)); }
const char* kDefaultName = "libmpv-2.dll";
#else
using Lib = void*;
Lib open_lib(const std::string& p) { return dlopen(p.c_str(), RTLD_LAZY | RTLD_LOCAL); }
void* sym(Lib l, const char* n) { return dlsym(l, n); }
const char* kDefaultName = "libmpv.so.2";
#endif

bool load_api() {
  if (g_loaded) return true;
  std::vector<std::string> cands;
  if (const char* e = std::getenv("MMPLAYER_LIBMPV")) cands.emplace_back(e);
  cands.push_back(exe_dir() + "/" + kDefaultName);
  cands.emplace_back(kDefaultName);
  Lib lib = nullptr;
  for (const auto& c : cands) {
    lib = open_lib(c);
    if (lib) break;
#ifndef _WIN32
    if (g_load_error.size() < 600) g_load_error += std::string(dlerror()) + "; ";
#endif
  }
  if (!lib) {
    if (g_load_error.empty()) g_load_error = "not found";
    return false;
  }
#define LOADSYM(field, name)                                                         \
  g_api.field = reinterpret_cast<decltype(g_api.field)>(sym(lib, name));             \
  if (!g_api.field) {                                                                \
    g_load_error = std::string("missing symbol ") + name;                            \
    return false;                                                                    \
  }
  LOADSYM(create, "mpv_create")
  LOADSYM(initialize, "mpv_initialize")
  LOADSYM(terminate_destroy, "mpv_terminate_destroy")
  LOADSYM(command, "mpv_command")
  LOADSYM(command_async, "mpv_command_async")
  LOADSYM(set_option_string, "mpv_set_option_string")
  LOADSYM(set_property_string, "mpv_set_property_string")
  LOADSYM(get_property, "mpv_get_property")
  LOADSYM(free_node_contents, "mpv_free_node_contents")
  LOADSYM(observe_property, "mpv_observe_property")
  LOADSYM(wait_event, "mpv_wait_event")
  LOADSYM(set_wakeup_callback, "mpv_set_wakeup_callback")
  LOADSYM(error_string, "mpv_error_string")
  LOADSYM(event_name, "mpv_event_name")
  LOADSYM(request_log_messages, "mpv_request_log_messages")
#undef LOADSYM
  // render API symbols are optional: only video-profile libmpv (or audio+render) exports them.
  g_api.render_context_create = reinterpret_cast<decltype(g_api.render_context_create)>(sym(lib, "mpv_render_context_create"));
  g_api.render_context_update = reinterpret_cast<decltype(g_api.render_context_update)>(sym(lib, "mpv_render_context_update"));
  g_api.render_context_render = reinterpret_cast<decltype(g_api.render_context_render)>(sym(lib, "mpv_render_context_render"));
  g_api.render_context_free = reinterpret_cast<decltype(g_api.render_context_free)>(sym(lib, "mpv_render_context_free"));
  g_api.render_context_report_swap = reinterpret_cast<decltype(g_api.render_context_report_swap)>(sym(lib, "mpv_render_context_report_swap"));
  g_loaded = true;
  return true;
}

// Pick the VAAPI backend for hardware decode before libmpv loads. libmpv's vaapi
// backend dlopen's libva lazily, which selects its driver from LIBVA_DRIVER_NAME.
// On WSL2 there is no /dev/dri; the only VAAPI path to the GPU is the Mesa d3d12
// backend over /dev/dxg (D3D passthrough), so point libva at it. overwrite=0 lets an
// explicit LIBVA_DRIVER_NAME from the user/environment win. Plain Linux (Intel/AMD
// iGPU) and Windows are untouched — libva / d3d11va resolve their own driver.
//
// The dlopen()s below are a WSL crash workaround, not backend selection: the first
// video frame makes the vaapi chain (libva -> libva-drm -> d3d12_drv_video [Mesa
// gallium] -> libd3d12 -> libd3d12core) initialize on mpv's core thread, which
// registers a thread-exit pthread key whose destructor — and the vtables it dispatches
// through — live in the chain's images. At exit mpv_terminate_destroy() tears the
// chain down (dlclose) *before* joining that thread, so glibc's destructor dispatch
// jumps into an already-unmapped image — SIGSEGV on quit after any video playback
// (dmesg: ip == fault address inside the unmapped image; or ip inside the still-
// mapped libd3d12core reading a vtable page that is already gone). Pin every image
// with a reference kept open + RTLD_NODELETE: our handles hold the refcount above 0,
// so the chain's dlcloses become no-ops and nothing is unmapped until process exit.
// RTLD_LOCAL — this is a refcount pin, not a symbol export (gallium's va* exports
// must not interpose libmpv's). Best-effort, WSL2 only; libva/libva-drm go by soname
// (ld.so cache, distro-agnostic), the rest are access-gated absolute paths.
void setup_hwdec_env() {
#ifdef _WIN32
  (void)0;  // d3d11va/dxva2 need no LIBVA_DRIVER_NAME.
#else
  if (::access("/dev/dxg", F_OK) != 0) return;  // WSL2 D3D passthrough only.
  if (!std::getenv("LIBVA_DRIVER_NAME")) ::setenv("LIBVA_DRIVER_NAME", "d3d12", 0);
  for (const char* lib : {"libva.so.2",
                          "libva-drm.so.2",
                          "/usr/lib/dri/d3d12_drv_video.so",
                          "/usr/lib/wsl/lib/libd3d12.so",
                          "/usr/lib/wsl/lib/libd3d12core.so"}) {
    if (lib[0] != '/' || ::access(lib, F_OK) == 0) ::dlopen(lib, RTLD_NOW | RTLD_LOCAL | RTLD_NODELETE);
  }
#endif
}

constexpr double kTimePosIntervalMs = 250;  // <= 4 Hz

struct State {
  mpv_handle* h = nullptr;
  JSValue handler = JS_UNDEFINED;
  std::atomic<dg_app_t*> wake_app{nullptr};
  double last_timepos = -1e9;
  bool timepos_pending = false;
  double pending_value = 0;
  bool has_pending = false;
  uint64_t next_ud = 1;
  mpv_render_context* render = nullptr;  // current render context (SW or GL backend; owned, freed on switch/destroy)
  bool render_is_gl = false;              // render is the GL backend (vs SW) - JS checks this to pick the frame function
  uint32_t gl_tex = 0;                    // GL_TEXTURE_2D mpv renders into (owned; drawgui borrows it per frame)
  uint32_t gl_fbo = 0;                    // its FBO
  int gl_tex_w = 0, gl_tex_h = 0;
  std::vector<unsigned char> video_buf;  // persistent frame buffer for renderVideoFrame (resized, reused)
};
State g;

// --- GL texture render path (drawgui ABI 0.47) ------------------------------------------------
//
// mod_mpv owns the GL side of mpv's render API GL backend: the FBO + texture are created
// with entry points loaded through dg_gl_get_proc_address() - the drawgui GL presenter's
// resolver, so WSLg's libGL dispatch works too - and mpv renders into the FBO on the UI
// thread (the context drawgui's presenter makes current). drawgui borrows the texture for
// the image node and never deletes it; mod_mpv owns deletion (backend switch / destroy).
// Everything here runs on the JS main thread - the only thread that sees a current GL
// context (dg_gl_get_proc_address() returns null otherwise, which doubles as the probe).
constexpr uint32_t GL_TEXTURE_2D = 0x0DE1, GL_RGBA = 0x1908, GL_UNSIGNED_BYTE = 0x1401;
constexpr uint32_t GL_RGBA8 = 0x8058, GL_LINEAR = 0x2801;
constexpr uint32_t GL_TEXTURE_MIN_FILTER = 0x2801, GL_TEXTURE_MAG_FILTER = 0x2800;
constexpr uint32_t GL_FRAMEBUFFER = 0x8D40, GL_COLOR_ATTACHMENT0 = 0x8CE0, GL_FRAMEBUFFER_COMPLETE = 0x8CD5;

// Minimal entry point set (GL 2.1 / GLES2 core + framebuffer objects); same loader shape
// as drawgui's examples/11_gl_texture (pointer casts via dg_gl_get_proc_address).
using PFN_glGenTextures = void (*)(int32_t, uint32_t*);
using PFN_glDeleteTextures = void (*)(int32_t, const uint32_t*);
using PFN_glBindTexture = void (*)(uint32_t, uint32_t);
using PFN_glTexParameteri = void (*)(uint32_t, uint32_t, int32_t);
using PFN_glTexImage2D = void (*)(uint32_t, int32_t, int32_t, int32_t, int32_t, int32_t, uint32_t, uint32_t, const void*);
using PFN_glGenFramebuffers = void (*)(int32_t, uint32_t*);
using PFN_glDeleteFramebuffers = void (*)(int32_t, const uint32_t*);
using PFN_glBindFramebuffer = void (*)(uint32_t, uint32_t);
using PFN_glFramebufferTexture2D = void (*)(uint32_t, uint32_t, uint32_t, uint32_t, int32_t);
using PFN_glCheckFramebufferStatus = uint32_t (*)(uint32_t);

struct GlFns {
  PFN_glGenTextures gen_textures = nullptr;
  PFN_glDeleteTextures delete_textures = nullptr;
  PFN_glBindTexture bind_texture = nullptr;
  PFN_glTexParameteri tex_parameteri = nullptr;
  PFN_glTexImage2D tex_image_2d = nullptr;
  PFN_glGenFramebuffers gen_framebuffers = nullptr;
  PFN_glDeleteFramebuffers delete_framebuffers = nullptr;
  PFN_glBindFramebuffer bind_framebuffer = nullptr;
  PFN_glFramebufferTexture2D framebuffer_texture_2d = nullptr;
  PFN_glCheckFramebufferStatus check_framebuffer_status = nullptr;
};
GlFns g_gl;

// mpv_opengl_init_params callback: mpv resolves its GL functions through this.
void* gl_proc_address(void*, const char* name) { return dg_gl_get_proc_address(name); }

template <typename T> T gl_fn(const char* name) {
  return reinterpret_cast<T>(dg_gl_get_proc_address(name));
}

// Load the entry points; false when no GL context is current (or one is missing).
bool load_gl_fns() {
  if (g_gl.gen_textures) return true;
  g_gl.gen_textures = gl_fn<PFN_glGenTextures>("glGenTextures");
  g_gl.delete_textures = gl_fn<PFN_glDeleteTextures>("glDeleteTextures");
  g_gl.bind_texture = gl_fn<PFN_glBindTexture>("glBindTexture");
  g_gl.tex_parameteri = gl_fn<PFN_glTexParameteri>("glTexParameteri");
  g_gl.tex_image_2d = gl_fn<PFN_glTexImage2D>("glTexImage2D");
  g_gl.gen_framebuffers = gl_fn<PFN_glGenFramebuffers>("glGenFramebuffers");
  g_gl.delete_framebuffers = gl_fn<PFN_glDeleteFramebuffers>("glDeleteFramebuffers");
  g_gl.bind_framebuffer = gl_fn<PFN_glBindFramebuffer>("glBindFramebuffer");
  g_gl.framebuffer_texture_2d = gl_fn<PFN_glFramebufferTexture2D>("glFramebufferTexture2D");
  g_gl.check_framebuffer_status = gl_fn<PFN_glCheckFramebufferStatus>("glCheckFramebufferStatus");
  return g_gl.gen_textures && g_gl.delete_textures && g_gl.bind_texture && g_gl.tex_parameteri &&
         g_gl.tex_image_2d && g_gl.gen_framebuffers && g_gl.delete_framebuffers &&
         g_gl.bind_framebuffer && g_gl.framebuffer_texture_2d && g_gl.check_framebuffer_status;
}

void gl_delete_video_texture() {
  if (g.gl_fbo && g_gl.delete_framebuffers) g_gl.delete_framebuffers(1, &g.gl_fbo);
  if (g.gl_tex && g_gl.delete_textures) g_gl.delete_textures(1, &g.gl_tex);
  g.gl_fbo = g.gl_tex = 0;
  g.gl_tex_w = g.gl_tex_h = 0;
}

// (Re)create the FBO + RGBA8 texture at (w,h) when the size changed; false + err on failure.
bool gl_ensure_texture(int w, int h, std::string& err) {
  if (g.gl_tex && g.gl_tex_w == w && g.gl_tex_h == h) return true;
  gl_delete_video_texture();
  uint32_t tex = 0, fbo = 0;
  g_gl.gen_textures(1, &tex);
  if (!tex) { err = "glGenTextures returned 0"; return false; }
  g_gl.bind_texture(GL_TEXTURE_2D, tex);
  g_gl.tex_parameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, int32_t(GL_LINEAR));
  g_gl.tex_parameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, int32_t(GL_LINEAR));
  g_gl.tex_image_2d(GL_TEXTURE_2D, 0, int32_t(GL_RGBA8), w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
  g_gl.gen_framebuffers(1, &fbo);
  if (!fbo) { g_gl.delete_textures(1, &tex); err = "glGenFramebuffers returned 0"; return false; }
  g_gl.bind_framebuffer(GL_FRAMEBUFFER, fbo);
  g_gl.framebuffer_texture_2d(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
  const uint32_t st = g_gl.check_framebuffer_status(GL_FRAMEBUFFER);
  g_gl.bind_framebuffer(GL_FRAMEBUFFER, 0);
  if (st != GL_FRAMEBUFFER_COMPLETE) {
    g_gl.delete_framebuffers(1, &fbo);
    g_gl.delete_textures(1, &tex);
    char hx[16];
    std::snprintf(hx, sizeof hx, "0x%04X", st);
    err = std::string("FBO incomplete (status ") + hx + ")";
    return false;
  }
  g.gl_tex = tex;
  g.gl_fbo = fbo;
  g.gl_tex_w = w;
  g.gl_tex_h = h;
  return true;
}

void wakeup_cb(void*) {
  if (dg_app_t* a = g.wake_app.load()) dg_wake(a);
}

JSValue throw_mpv(JSContext* ctx, const char* what, int err) {
  return JS_ThrowInternalError(ctx, "mpv %s failed: %s (%d)", what, g_api.error_string(err), err);
}

JSValue node_to_js(JSContext* ctx, const mpv_node* n) {
  switch (n->format) {
    case MPV_FORMAT_STRING:
    case MPV_FORMAT_OSD_STRING:
      return JS_NewString(ctx, n->u.string);
    case MPV_FORMAT_FLAG:
      return JS_NewBool(ctx, n->u.flag != 0);
    case MPV_FORMAT_INT64:
      return JS_NewInt64(ctx, n->u.int64);
    case MPV_FORMAT_DOUBLE:
      return JS_NewFloat64(ctx, n->u.double_);
    case MPV_FORMAT_NODE_ARRAY: {
      JSValue a = JS_NewArray(ctx);
      for (int i = 0; i < n->u.list->num; ++i) JS_SetPropertyUint32(ctx, a, static_cast<uint32_t>(i), node_to_js(ctx, &n->u.list->values[i]));
      return a;
    }
    case MPV_FORMAT_NODE_MAP: {
      JSValue o = JS_NewObject(ctx);
      for (int i = 0; i < n->u.list->num; ++i) JS_SetPropertyStr(ctx, o, n->u.list->keys[i], node_to_js(ctx, &n->u.list->values[i]));
      return o;
    }
    default:
      return JS_NULL;
  }
}

// Calls the JS handler; false = exception pending.
bool emit(JSContext* ctx, JSValue ev) {
  if (!JS_IsFunction(ctx, g.handler)) {
    JS_FreeValue(ctx, ev);
    return true;
  }
  JSValue r = JS_Call(ctx, g.handler, JS_UNDEFINED, 1, &ev);
  JS_FreeValue(ctx, ev);
  const bool bad = JS_IsException(r);
  JS_FreeValue(ctx, r);
  return !bad;
}

JSValue make_prop_event(JSContext* ctx, const char* name, double v) {
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "event", JS_NewString(ctx, "property-change"));
  JS_SetPropertyStr(ctx, o, "name", JS_NewString(ctx, name));
  JS_SetPropertyStr(ctx, o, "value", JS_NewFloat64(ctx, v));
  return o;
}

JSValue js_create(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  setup_hwdec_env();  // before libmpv/libva load (lazy dlopen): pick the VAAPI backend on WSL
  if (g.h) return JS_ThrowInternalError(ctx, "mpv already created");
  if (!load_api()) return JS_ThrowInternalError(ctx, "cannot load libmpv: %s", g_load_error.c_str());
  dg_app_t* app = host_app();
  if (!app) return JS_ThrowInternalError(ctx, "mpv.create: call ui.run(app) first (events need the app loop)");
  // libmpv refuses to start (and aborts) unless LC_NUMERIC is "C". A UTF-8 desktop locale (LANG=zh_CN.UTF-8 ...)
  // is applied by SDL / the toolkit libs, so reset it right before creating the handle.
  std::setlocale(LC_NUMERIC, "C");
  mpv_handle* h = g_api.create();
  if (!h) return JS_ThrowInternalError(ctx, "mpv_create failed");
#ifdef _WIN32
  // d3d11va is the primary hwdec path on Windows; -copy = FFmpeg copyback to system
  // RAM so the SW render VO stays valid. (nvdec-copy = the NVIDIA alternative.)
  const char* kHwdec = "d3d11va-copy";
#else
  // VAAPI on Linux; -copy likewise. On WSL2 the d3d12 VAAPI backend is chosen via
  // LIBVA_DRIVER_NAME=d3d12 (setup_hwdec_env()). JS opts below can still override hwdec.
  const char* kHwdec = "vaapi-copy";
#endif
  std::vector<std::pair<std::string, std::string>> opts = {
      {"config", "no"},          {"terminal", "no"},        {"idle", "yes"}, {"vid", "auto"},
      {"vo", "libmpv"},          {"audio-display", "no"},   {"input-default-bindings", "no"}, {"input-vo-keyboard", "no"},
      {"hwdec", kHwdec}};
  // vid=auto + vo=libmpv: the SW render VO is always ready (video frames for the fullscreen
  // overlay); audio tracks have no video stream so they are unaffected (aud/ao are independent).
  // mpv.create() opts from JS still override (env / MMPLAYER_VIDEO_DUMP probes).
  if (argc > 0 && JS_IsObject(argv[0])) {
    JSPropertyEnum* tab = nullptr;
    uint32_t n = 0;
    if (JS_GetOwnPropertyNames(ctx, &tab, &n, argv[0], JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
      for (uint32_t i = 0; i < n; ++i) {
        const char* k = JS_AtomToCString(ctx, tab[i].atom);
        JSValue v = JS_GetProperty(ctx, argv[0], tab[i].atom);
        const char* vs = nullptr;
        std::string sv;
        if (JS_IsBool(v)) sv = JS_ToBool(ctx, v) ? "yes" : "no";
        else if ((vs = JS_ToCString(ctx, v))) sv = vs;
        if (vs) JS_FreeCString(ctx, vs);
        if (k) {
          bool replaced = false;
          for (auto& o : opts) {
            if (o.first == k) { o.second = sv; replaced = true; }
          }
          if (!replaced) opts.emplace_back(k, sv);
          JS_FreeCString(ctx, k);
        }
        JS_FreeValue(ctx, v);
        JS_FreeAtom(ctx, tab[i].atom);
      }
      js_free(ctx, tab);
    }
  }
  // "ao" is deferred to right after mpv_initialize() - see the comment there.
  std::string ao_value;
  for (auto& [k, v] : opts) {
    if (k == "ao") { ao_value = v; continue; }
    const int e = g_api.set_option_string(h, k.c_str(), v.c_str());
    if (e < 0) {
      g_api.terminate_destroy(h);
      return JS_ThrowInternalError(ctx, "mpv option %s=%s: %s", k.c_str(), v.c_str(), g_api.error_string(e));
    }
  }
  const int e = g_api.initialize(h);
  if (e < 0) {
    g_api.terminate_destroy(h);
    return throw_mpv(ctx, "initialize", e);
  }
  if (!ao_value.empty()) {
    // "ao" is the one create option living in a sub-option group (ao_conf, audio/out/ao.c)
    // instead of the root MPOpts - and a pre-initialize mpv_set_option() write to it proved
    // unreliable: the set returned 0, yet the first audio frame later found an empty driver
    // list and probed for a driver despite it (observed once lost and once honored with identical code
    // - a race in the initialize window, not a deterministic rule; pre-initialize sets also
    // fire no option-change callback - mpv_initialize is what registers it). A post-initialize
    // write is always honored, and ao only matters when the first audio frame opens the
    // output, so deferring it past initialize - still before any loadfile - costs nothing.
    const int e2 = g_api.set_option_string(h, "ao", ao_value.c_str());
    if (e2 < 0) {
      g_api.terminate_destroy(h);
      return JS_ThrowInternalError(ctx, "mpv option ao=%s: %s", ao_value.c_str(), g_api.error_string(e2));
    }
  }
  g.h = h;
  g.wake_app = app;
  // Create the SW render context right away: vo=libmpv fails to initialize
  // ("No render context set") when the context only appears after the VO starts.
  // renderToFile / renderVideoFrame reuse it via ensure_render_ctx(); a libmpv
  // without the render symbols (audio-only profile) keeps g.render null and the
  // two render functions report the gap when called.
  if (g_api.render_context_create) {
    const char* api = "sw";  // MPV_RENDER_API_TYPE_SW
    mpv_render_param create_params[] = {
        {MPV_RENDER_PARAM_API_TYPE, const_cast<char*>(api)},
        {MPV_RENDER_PARAM_INVALID, nullptr},
    };
    const int e = g_api.render_context_create(&g.render, g.h, create_params);
    if (e < 0 || !g.render) g.render = nullptr;  // non-fatal: reported by renderToFile / renderVideoFrame
  }
  if (const char* dbg = std::getenv("MMPLAYER_DEBUG"); dbg && *dbg && std::strcmp(dbg, "0") != 0) g_api.request_log_messages(h, "v"); // verbose under MMPLAYER_DEBUG: shows the network open / proxy / TLS steps
  else g_api.request_log_messages(h, "warn");
  g_api.set_wakeup_callback(h, wakeup_cb, nullptr);
  return JS_TRUE;
}

JSValue js_command(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (argc < 1 || !JS_IsArray(argv[0])) return JS_ThrowTypeError(ctx, "mpv.command(array of strings)");
  JSValue lenv = JS_GetPropertyStr(ctx, argv[0], "length");
  uint32_t n = 0;
  JS_ToUint32(ctx, &n, lenv);
  JS_FreeValue(ctx, lenv);
  std::vector<const char*> args;
  for (uint32_t i = 0; i < n; ++i) {
    JSValue v = JS_GetPropertyUint32(ctx, argv[0], i);
    const char* s = JS_ToCString(ctx, v);
    JS_FreeValue(ctx, v);
    if (!s) {
      for (auto* a : args) JS_FreeCString(ctx, a);
      return JS_EXCEPTION;
    }
    args.push_back(s);
  }
  args.push_back(nullptr);
  const int e = g_api.command(g.h, args.data());
  for (size_t i = 0; i + 1 < args.size(); ++i) JS_FreeCString(ctx, args[i]);
  if (e < 0) return throw_mpv(ctx, "command", e);
  return JS_UNDEFINED;
}

JSValue js_set_property(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (argc < 2) return JS_ThrowTypeError(ctx, "mpv.setProperty(name, value)");
  const char* name = JS_ToCString(ctx, argv[0]);
  if (!name) return JS_EXCEPTION;
  std::string val;
  if (JS_IsBool(argv[1])) {
    val = JS_ToBool(ctx, argv[1]) ? "yes" : "no";
  } else {
    const char* s = JS_ToCString(ctx, argv[1]);
    if (!s) {
      JS_FreeCString(ctx, name);
      return JS_EXCEPTION;
    }
    val = s;
    JS_FreeCString(ctx, s);
  }
  const int e = g_api.set_property_string(g.h, name, val.c_str());
  JSValue r = e < 0 ? throw_mpv(ctx, name, e) : JS_UNDEFINED;
  JS_FreeCString(ctx, name);
  return r;
}

JSValue js_get_property(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (argc < 1) return JS_ThrowTypeError(ctx, "mpv.getProperty(name)");
  const char* name = JS_ToCString(ctx, argv[0]);
  if (!name) return JS_EXCEPTION;
  mpv_node node{};
  const int e = g_api.get_property(g.h, name, MPV_FORMAT_NODE, &node);
  JSValue r;
  if (e == MPV_ERROR_PROPERTY_UNAVAILABLE) {
    r = JS_NULL;
  } else if (e < 0) {
    r = throw_mpv(ctx, name, e);
  } else {
    r = node_to_js(ctx, &node);
    g_api.free_node_contents(&node);
  }
  JS_FreeCString(ctx, name);
  return r;
}

JSValue js_observe(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (argc < 1) return JS_ThrowTypeError(ctx, "mpv.observe(name)");
  const char* name = JS_ToCString(ctx, argv[0]);
  if (!name) return JS_EXCEPTION;
  const int e = g_api.observe_property(g.h, g.next_ud++, name, MPV_FORMAT_NODE);
  JSValue r = e < 0 ? throw_mpv(ctx, name, e) : JS_UNDEFINED;
  JS_FreeCString(ctx, name);
  return r;
}

JSValue js_on_event(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  JS_FreeValue(ctx, g.handler);
  g.handler = (argc > 0 && JS_IsFunction(ctx, argv[0])) ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
  return JS_UNDEFINED;
}

void destroy_player() {
  if (!g.h) return;
  g_api.set_wakeup_callback(g.h, nullptr, nullptr);
  g.wake_app = nullptr;
  if (g.render && g_api.render_context_free) { g_api.render_context_free(g.render); g.render = nullptr; }
  gl_delete_video_texture();  // GL backend: we own the texture (drawgui only borrows it)
  g.render_is_gl = false;
  g.video_buf.clear();
  g.video_buf.shrink_to_fit();
  mpv_handle* h = g.h;
  g.h = nullptr;
  g_api.terminate_destroy(h);
  g.has_pending = false;
}

// Create the SW render context once, on the main thread, before the VO is created.
// Shared by renderToFile / renderVideoFrame; lives until destroy_player().
// JS_UNDEFINED = ok, exception value = failure.
JSValue ensure_render_ctx(JSContext* ctx) {
  if (g.render) return JS_UNDEFINED;
  const char* api = "sw";  // MPV_RENDER_API_TYPE_SW
  mpv_render_param create_params[] = {
      {MPV_RENDER_PARAM_API_TYPE, const_cast<char*>(api)},
      {MPV_RENDER_PARAM_INVALID, nullptr},
  };
  const int e = g_api.render_context_create(&g.render, g.h, create_params);
  if (e < 0 || !g.render) return throw_mpv(ctx, "render_context_create", e);
  return JS_UNDEFINED;
}

// String property (optional or required): returns a newly allocated C string
// (free with JS_FreeCString) or null when absent. JS_ToCString(JS_UNDEFINED)
// yields "undefined" rather than null, so guard undefined/null explicitly.
const char* js_opt_cstr(JSContext* ctx, JSValueConst obj, const char* name) {
  JSValue v = JS_GetPropertyStr(ctx, obj, name);
  const char* s = nullptr;
  if (!JS_IsUndefined(v) && !JS_IsNull(v)) s = JS_ToCString(ctx, v);
  JS_FreeValue(ctx, v);
  return s;
}

JSValue js_render_to_file(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (!g_api.render_context_render)
    return JS_ThrowInternalError(ctx, "render not available: libmpv has no video (SW render) support");
  if (!g_api.render_context_update)
    return JS_ThrowInternalError(ctx, "render not available: libmpv has no mpv_render_context_update");
  if (g.render_is_gl)
    return JS_ThrowInternalError(ctx, "renderToFile: the GL render backend is active (setRenderBackend(\"sw\") for SW frames)");
  if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(ctx, "mpv.renderToFile({w,h,format,path})");
  int w = 0, h = 0;
  std::string path;
  JSValue vw = JS_GetPropertyStr(ctx, argv[0], "w");
  JSValue vh = JS_GetPropertyStr(ctx, argv[0], "h");
  JS_ToInt32(ctx, &w, vw);
  JS_ToInt32(ctx, &h, vh);
  JS_FreeValue(ctx, vw);
  JS_FreeValue(ctx, vh);
  const char* fmt_alloc = js_opt_cstr(ctx, argv[0], "format");
  std::string fmt_s = fmt_alloc ? fmt_alloc : "rgb0";  // "rgb0" | "bgr0" | "0bgr" | "0rgb"
  if (fmt_alloc) JS_FreeCString(ctx, fmt_alloc);
  const char* path_alloc = js_opt_cstr(ctx, argv[0], "path");
  if (path_alloc) { path = path_alloc; JS_FreeCString(ctx, path_alloc); }
  const char* format = fmt_s.c_str();  // fmt_s outlives render_params (same scope)
  if (w <= 0 || h <= 0 || path.empty())
    return JS_ThrowTypeError(ctx, "mpv.renderToFile needs positive {w,h} and a path");
  const int bpp = 4;
  const int stride = w * bpp;
  std::vector<unsigned char> buf(static_cast<size_t>(w) * static_cast<size_t>(h) * static_cast<size_t>(bpp));

  // Create the SW render context once, on the main thread, before the VO is created.
  if (JS_IsException(ensure_render_ctx(ctx))) return JS_EXCEPTION;
  int sz[2] = {w, h};
  size_t str = static_cast<size_t>(stride);
  int block = 0;  // BLOCK_FOR_TARGET_TIME=0: don't wait on audio clock inside render
  mpv_render_param render_params[] = {
      {MPV_RENDER_PARAM_SW_SIZE, sz},
      {MPV_RENDER_PARAM_SW_FORMAT, const_cast<char*>(format)},
      {MPV_RENDER_PARAM_SW_STRIDE, &str},
      {MPV_RENDER_PARAM_SW_POINTER, buf.data()},
      {MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, &block},
      {MPV_RENDER_PARAM_INVALID, nullptr},
  };
  // Poll the render context until a video frame is ready (SW render requires update()).
  // Bounded (400 rounds) so a stalled/audio-only track fails fast instead of hanging;
  // wait_event(0) drains mpv events between rounds so the VO can deliver frames and a
  // concurrent VO teardown does not race the poll. No-frame / render failures are
  // reported in-band: JS_ThrowInternalError is uncatchable in quickjs-ng 0.18 and an
  // escaping one crashes the runtime on the next callback (see js_render_video_frame).
  bool got_frame = false;
  const char* render_err = nullptr;
  for (int i = 0; i < 400 && !got_frame; ++i) {
    const uint64_t flags = g_api.render_context_update(g.render);
    if (flags & MPV_RENDER_UPDATE_FRAME) {
      const int re = g_api.render_context_render(g.render, render_params);
      if (re < 0) {
        render_err = g_api.error_string(re);
        break;
      }
      got_frame = true;
      break;
    }
    g_api.wait_event(g.h, 0);
  }
  if (!got_frame) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "frame", JS_NewBool(ctx, 0));
    if (render_err) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, render_err));
    return o;
  }

  // Write raw RGBA (per format) to the file.
  std::string out = path;
  {
    FILE* f = std::fopen(out.c_str(), "wb");
    if (!f) return JS_ThrowInternalError(ctx, "renderToFile: cannot write %s", out.c_str());
    std::fwrite(buf.data(), 1, buf.size(), f);
    std::fclose(f);
  }
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "bytes", JS_NewInt64(ctx, static_cast<int64_t>(buf.size())));
  return o;
}

// mpv.renderVideoFrame({w,h,format?}) -> {buf: ArrayBuffer, w, h} | {frame: false}
// One SW-rendered frame of the currently loaded video into the persistent
// g.video_buf (copied out, so the caller may keep / reuse the buffer). Called
// from the main-thread frame loop (~30 Hz) while the fullscreen overlay is up.
// {frame:false} = no frame ready yet (audio track, or decoder still starting);
// only real render errors throw.
JSValue js_render_video_frame(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (!g_api.render_context_render)
    return JS_ThrowInternalError(ctx, "render not available: libmpv has no video (SW render) support");
  if (!g_api.render_context_update)
    return JS_ThrowInternalError(ctx, "render not available: libmpv has no mpv_render_context_update");
  if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(ctx, "mpv.renderVideoFrame({w,h,format?})");
  int w = 0, h = 0;
  JSValue vw = JS_GetPropertyStr(ctx, argv[0], "w");
  JSValue vh = JS_GetPropertyStr(ctx, argv[0], "h");
  JS_ToInt32(ctx, &w, vw);
  JS_ToInt32(ctx, &h, vh);
  JS_FreeValue(ctx, vw);
  JS_FreeValue(ctx, vh);
  const char* fmt_alloc = js_opt_cstr(ctx, argv[0], "format");
  std::string fmt_s = fmt_alloc ? fmt_alloc : "rgb0";  // "rgb0" (RGBA) | "bgr0" | "0bgr" | "0rgb"
  if (fmt_alloc) JS_FreeCString(ctx, fmt_alloc);
  const char* format = fmt_s.c_str();  // fmt_s outlives render_params (same scope)
  if (w <= 0 || h <= 0) return JS_ThrowTypeError(ctx, "mpv.renderVideoFrame needs positive {w,h}");
  if (g.render_is_gl) {
    // GL backend active: in-band error like the render failures below (video.ts picks
    // renderVideoFrameGL when it switched the backend, so this is a caller bug).
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "frame", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, "GL render backend active (use renderVideoFrameGL)"));
    return o;
  }
  if (JS_IsException(ensure_render_ctx(ctx))) return JS_EXCEPTION;
  const size_t len = static_cast<size_t>(w) * static_cast<size_t>(h) * 4;
  g.video_buf.resize(len);  // persistent; resized in place across frames
  int sz[2] = {w, h};
  size_t str = static_cast<size_t>(w) * 4;
  int block = 0;  // BLOCK_FOR_TARGET_TIME=0: don't wait on the audio clock inside render
  mpv_render_param render_params[] = {
      {MPV_RENDER_PARAM_SW_SIZE, sz},
      {MPV_RENDER_PARAM_SW_FORMAT, const_cast<char*>(format)},
      {MPV_RENDER_PARAM_SW_STRIDE, &str},
      {MPV_RENDER_PARAM_SW_POINTER, g.video_buf.data()},
      {MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, &block},
      {MPV_RENDER_PARAM_INVALID, nullptr},
  };
  // Poll until a frame is ready (bounded ~40 rounds; the main loop also pumps
  // mpv events between calls). No wait_event() drain here on purpose: the mpv
  // event queue belongs to pump_mpv, and draining it inside this call steals
  // events (file-loaded, end-file, ...) from the host's dispatch - a frame
  // that becomes ready within the round window is simply caught by the next
  // update(), the core decodes on its own threads.
  bool got_frame = false;
  const char* render_err = nullptr;
  for (int i = 0; i < 40 && !got_frame; ++i) {
    const uint64_t flags = g_api.render_context_update(g.render);
    if (flags & MPV_RENDER_UPDATE_FRAME) {
      const int re = g_api.render_context_render(g.render, render_params);
      if (re < 0) {
        // Do NOT throw: JS_ThrowInternalError is uncatchable in quickjs-ng 0.18
        // (quickjs.h:859) and would escape video.ts's tick() try/catch and kill the
        // whole app. Report the error in-band so the frame loop can stop cleanly.
        render_err = g_api.error_string(re);
        break;
      }
      got_frame = true;
      break;
    }
  }
  JSValue o = JS_NewObject(ctx);
  if (got_frame) {
    // Zero-copy bridge: the persistent video_buf goes to JS as an external ArrayBuffer
    // (realloc_func null - quickjs never frees or resizes it). The only consumer copies
    // synchronously - video.ts hands it to setImageRGBA in this same tick and drawgui's
    // image catalog copies on set - so the buffer may be resized/overwritten by the next
    // render (>= one tick later) while no JS side still reads it.
    JS_SetPropertyStr(ctx, o, "buf",
        JS_NewArrayBuffer(ctx, g.video_buf.data(), len, 0, nullptr, nullptr, false));
    JS_SetPropertyStr(ctx, o, "w", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, o, "h", JS_NewInt32(ctx, h));
  } else {
    JS_SetPropertyStr(ctx, o, "frame", JS_NewBool(ctx, 0));
    if (render_err) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, render_err));
  }
  return o;
}

JSValue js_destroy(JSContext*, JSValueConst, int, JSValueConst*) {
  destroy_player();
  return JS_UNDEFINED;
}

// --- GL render backend ------------------------------------------------------------------------

// Video-track handling around a render-backend switch.
//
// mpv_render_context_free() while the VO holds the context disables video forcefully
// (vo_libmpv.c): the VO is destroyed (async, via kill_video_async) and the video track
// ends up deselected ("Video: no video"; audio keeps playing, a video-only file ends).
// The track is then re-selected so vo_libmpv re-initializes with the new context and
// video resumes at the current position.
//
// Why "set vid no" + "set vid auto" instead of a lone "set vid auto": the switch happens
// while the selection is already "auto" (-1), and "set vid X" only reaches
// update_track_switch() when the value changes - m_config_cache_write_opt() reports the
// change and an unchanged value fires no option-change callback (m_config_frontend.c).
// A lone "set vid auto" parses fine ("Set property: vid=auto -> 1") but silently does
// nothing. Cycling "no" first forces both changes:
//   set vid no   (-1 -> -2): mp_switch_track_n(NULL) -> uninit_video_chain - a clean
//       deselect: no error_on_track, so it does not trip the !audio && !video ->
//       PT_ERROR stop in error_on_track (a video-only file survives the switch); it
//       also releases the render context before the free() below, so the free's async
//       VO kill becomes a no-op.
//   set vid auto (-2 -> -1): select_default_track + mark_track_selection(-1) - the VO
//       re-initializes with the new render context at the current position.
// Both are async on mpctx->dispatch (the same FIFO as the free's kill_video_async), so
// they run on the playback thread; a blocking mpv_command() would take the core lock on
// the UI thread instead. "no" is queued before the context free, "auto" after the new
// context is in place (so the VO re-init acquires the new context). The COMMAND_REPLY
// events are swallowed by pump_mpv's default case. No-ops when idle / no video track.
void queue_vid_command(const char* value) {
  if (!g.h || !g_api.command_async) return;
  const char* args[] = {"set", "vid", value, nullptr};
  g_api.command_async(g.h, 0, args);
}

void free_render_ctx() {
  if (g.render && g_api.render_context_free) g_api.render_context_free(g.render);
  g.render = nullptr;
}

// --- native display for the GL render context (hwdec) ------------------------------------------------
//
// mpv's VAAPI backend takes its VADisplay from the render context's native display
// params (libmpv_gpu.c native_resource_map): MPV_RENDER_PARAM_X11_DISPLAY /
// MPV_RENDER_PARAM_WL_DISPLAY store the Display* / wl_display* pointer as-is,
// MPV_RENDER_PARAM_DRM_DISPLAY_V2 copies the struct at create; hwdec_vaapi.c's
// create_native_va_display() tries them in that order (x11 -> wayland -> drm render
// fd). The pinned libmpv build (video-linux-x86_64) has x11/wayland/egl disabled and
// only the DRM branch compiled, so today only the render fd is consumed; the others
// are passed anyway - an unused native resource is inert, and they are what vaapi
// zero-copy needs on builds with vaapi-x11/-wayland and an egl-enabled GL renderer.
//
// Detection runs on the UI thread at GL-context create time (a current GL context is
// the precondition there - same assumption as load_gl_fns()):
//   - eglGetCurrentDisplay() (dg_gl_get_proc_address() first, dlopen("libEGL.so.1")
//     as fallback - SDL's GL loader need not export EGL symbols) non-null = an EGL
//     context is current -> pass the platform display: Wayland when WAYLAND_DISPLAY
//     is set (SDL_VIDEODRIVER=x11 overrides), else X11. drawgui exposes no
//     SDL_Window*, so the SDL pointer-property route has no handle to query;
//     XOpenDisplay(NULL) is the least invasive way to a Display* (precedent:
//     main.cpp dlopens libX11 for the error handler).
//   - no current EGL context (GLX or none): the X11/WL params are skipped; the DRM
//     render fd is platform-independent and always attempted.
// Handles stay open for the process lifetime: XCloseDisplay / wl_display_disconnect /
// close() would have to track the render-context lifetime, and one handle/fd each is
// cheaper than the bookkeeping (same convention as the WSL dlopen pins above).
struct GlNative {
  void* x11 = nullptr;  // Display* (XOpenDisplay; never closed)
  void* wl = nullptr;   // wl_display* (wl_display_connect; never disconnected)
  int drm_fd = -1;      // /dev/dri/renderD* fd (never closed)
};
GlNative g_gl_native;

#ifndef _WIN32
using FnEglGetCurrentDisplay = void *(*)();
using FnXOpenDisplay = void *(*)(const char *);
using FnWlDisplayConnect = void *(*)(const char *);

void *egl_current_display() {
  void *p = dg_gl_get_proc_address("eglGetCurrentDisplay");
  if (!p) {
    static void *egl = dlopen("libEGL.so.1", RTLD_NOW | RTLD_LOCAL);
    if (egl) p = dlsym(egl, "eglGetCurrentDisplay");
  }
  if (!p) return nullptr;
  return reinterpret_cast<FnEglGetCurrentDisplay>(p)();
}

void *x11_open_display() {
  static void *x11 = dlopen("libX11.so.6", RTLD_NOW | RTLD_LOCAL);  // handle pins the lib
  if (!x11) return nullptr;
  auto fn = reinterpret_cast<FnXOpenDisplay>(dlsym(x11, "XOpenDisplay"));
  return fn ? fn(nullptr) : nullptr;  // null when $DISPLAY is unset / unreachable
}

void *wl_open_display() {
  static void *wl = dlopen("libwayland-client.so.0", RTLD_NOW | RTLD_LOCAL);
  if (!wl) return nullptr;
  auto fn = reinterpret_cast<FnWlDisplayConnect>(dlsym(wl, "wl_display_connect"));
  return fn ? fn(nullptr) : nullptr;  // null when $WAYLAND_DISPLAY / $XDG_RUNTIME_DIR unusable
}

int open_drm_render_node() {
  int fd = ::open("/dev/dri/renderD128", O_RDWR | O_CLOEXEC);
  if (fd < 0) fd = ::open("/dev/dri/renderD128", O_RDONLY | O_CLOEXEC);
  if (fd >= 0) return fd;
  DIR *d = ::opendir("/dev/dri");  // other render nodes (multi-GPU boxes)
  if (!d) return -1;
  int out = -1;
  while (out < 0) {
    struct dirent *de = ::readdir(d);
    if (!de) break;
    if (std::strncmp(de->d_name, "renderD", 7) != 0) continue;
    char path[300];  // "/dev/dri/" + d_name[256] worst case
    std::snprintf(path, sizeof path, "/dev/dri/%s", de->d_name);
    out = ::open(path, O_RDWR | O_CLOEXEC);
    if (out < 0) out = ::open(path, O_RDONLY | O_CLOEXEC);
  }
  ::closedir(d);
  return out;
}

// Fill g_gl_native once (first GL switch; the handles are kept for the process
// lifetime - see the comment above).
void acquire_gl_native() {
  static bool done = false;
  if (done) return;
  done = true;
  g_gl_native.drm_fd = open_drm_render_node();
  if (!egl_current_display()) return;  // no current EGL context: GLX or none -> DRM fd only
  const char *vdrv = std::getenv("SDL_VIDEODRIVER");
  const bool wl_pref = (!vdrv || std::strcmp(vdrv, "x11") != 0) && std::getenv("WAYLAND_DISPLAY");
  if (wl_pref) {
    g_gl_native.wl = wl_open_display();
    if (g_gl_native.wl) return;
  }
  g_gl_native.x11 = x11_open_display();
}
#endif  // !_WIN32

// mpv.setRenderBackend("gl"|"sw") -> {ok:true, backend} | {ok:false, error}
// Switches the mpv render context. "gl" needs a current GL context on this thread (the
// drawgui UI thread after the first window present) - dg_gl_get_proc_address() returning
// null is the probe. Freeing the old context kills an active VO; the video track is
// re-selected afterwards (see queue_vid_command()). Idempotent when already on the
// backend with a context. On a GL create failure the SW context is re-created so the
// session keeps playing.
JSValue js_set_render_backend(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (!g_api.render_context_create || !g_api.render_context_free)
    return JS_ThrowInternalError(ctx, "render not available: libmpv has no render API support");
  if (argc < 1) return JS_ThrowTypeError(ctx, "mpv.setRenderBackend(\"gl\"|\"sw\")");
  const char* m = JS_ToCString(ctx, argv[0]);
  if (!m) return JS_EXCEPTION;
  const bool want_gl = std::strcmp(m, "gl") == 0;
  const bool valid = want_gl || std::strcmp(m, "sw") == 0;
  JS_FreeCString(ctx, m);
  if (!valid) return JS_ThrowTypeError(ctx, "mpv.setRenderBackend(\"gl\"|\"sw\")");
  const bool was_gl = g.render_is_gl;
  if (want_gl == was_gl && g.render) {  // idempotent
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "ok", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, o, "backend", JS_NewString(ctx, was_gl ? "gl" : "sw"));
    return o;
  }
  if (want_gl) {
    if (!load_gl_fns()) {
      // No current GL context (window not presented yet / CPU presenter) or an entry
      // point is missing: report in-band, the caller keeps the SW context.
      JSValue o = JS_NewObject(ctx);
      JS_SetPropertyStr(ctx, o, "ok", JS_NewBool(ctx, 0));
      JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, "no current GL context / GL entry points missing"));
      return o;
    }
    queue_vid_command("no");  // clean deselect before the free (see queue_vid_command)
    free_render_ctx();  // kills an active VO; usually already down after the deselect
#ifndef _WIN32
    acquire_gl_native();  // hwdec native display params (see acquire_gl_native)
#endif
    mpv_opengl_init_params init{gl_proc_address, nullptr};
#ifndef _WIN32
    mpv_opengl_drm_params_v2 drm{};
    drm.fd = -1;
    drm.crtc_id = -1;
    drm.connector_id = -1;
    drm.atomic_request_ptr = nullptr;  // no atomic renderloop; vaapi only reads render_fd
    drm.render_fd = g_gl_native.drm_fd;
    mpv_render_param create_params[6];
    int np = 0;
    create_params[np++] = {MPV_RENDER_PARAM_API_TYPE, const_cast<char*>(MPV_RENDER_API_TYPE_OPENGL)};
    create_params[np++] = {MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &init};
    if (g_gl_native.x11) create_params[np++] = {MPV_RENDER_PARAM_X11_DISPLAY, g_gl_native.x11};
    if (g_gl_native.wl) create_params[np++] = {MPV_RENDER_PARAM_WL_DISPLAY, g_gl_native.wl};
    if (g_gl_native.drm_fd >= 0) create_params[np++] = {MPV_RENDER_PARAM_DRM_DISPLAY_V2, &drm};
    create_params[np++] = {MPV_RENDER_PARAM_INVALID, nullptr};
#else
    mpv_render_param create_params[] = {
        {MPV_RENDER_PARAM_API_TYPE, const_cast<char*>(MPV_RENDER_API_TYPE_OPENGL)},
        {MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &init},
        {MPV_RENDER_PARAM_INVALID, nullptr},
    };
#endif
    const int e = g_api.render_context_create(&g.render, g.h, create_params);
    if (e < 0 || !g.render) {
      // Restore the SW context so playback survives the failed GL attempt. The kill and
      // deselect already happened above, so re-select on the restored context (without
      // this the track would stay dead: JS's setRenderBackend("sw") demotion hits the
      // idempotent early return below - mod_mpv is already on SW here).
      const char* api = MPV_RENDER_API_TYPE_SW;
      mpv_render_param sw_params[] = {
          {MPV_RENDER_PARAM_API_TYPE, const_cast<char*>(api)},
          {MPV_RENDER_PARAM_INVALID, nullptr},
      };
      const int e2 = g_api.render_context_create(&g.render, g.h, sw_params);
      g.render_is_gl = false;
      gl_delete_video_texture();
      queue_vid_command("auto");
      JSValue o = JS_NewObject(ctx);
      JS_SetPropertyStr(ctx, o, "ok", JS_NewBool(ctx, 0));
      JS_SetPropertyStr(ctx, o, "error",
          JS_NewString(ctx, g_api.error_string(e < 0 ? e : MPV_ERROR_GENERIC)));
      if (e2 < 0) JS_SetPropertyStr(ctx, o, "sw_restore_failed", JS_NewBool(ctx, 1));
      return o;
    }
    g.render_is_gl = true;
#ifndef _WIN32
    // hwdec chain for the GL render context: "vaapi" (direct - zero-copy when the
    // context registered a VAAPI device), then "vaapi-copy" (decoder-side device,
    // no VO device needed), then mpv's built-in software fallback
    // (hwdec-software-fallback). A comma list is an ordered fallback
    // (vd_lavc.c select_and_set_hwdec iterates it in order); the "vid auto" re-select
    // below re-inits the decoder, which re-reads the option. Set after the create so
    // a failed GL attempt leaves the option untouched; the chain stays valid on the
    // SW context too (vaapi direct just fails there - no device - and vaapi-copy
    // still decodes), so no restore is needed on a later "sw" switch.
    g_api.set_option_string(g.h, "hwdec", "vaapi,vaapi-copy");
#endif
    queue_vid_command("auto");
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "ok", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, o, "backend", JS_NewString(ctx, "gl"));
    return o;
  }
  // sw: free the GL context (kills an active VO), delete our texture (drawgui's borrowed
  // slot is released by the caller's next dg_node_set_image_rgba() push - no present can
  // happen between the two calls, both run on the UI thread), then re-create SW.
  queue_vid_command("no");  // clean deselect before the free (see queue_vid_command)
  free_render_ctx();
  gl_delete_video_texture();
  const char* api = MPV_RENDER_API_TYPE_SW;
  mpv_render_param create_params[] = {
      {MPV_RENDER_PARAM_API_TYPE, const_cast<char*>(api)},
      {MPV_RENDER_PARAM_INVALID, nullptr},
  };
  const int e = g_api.render_context_create(&g.render, g.h, create_params);
  g.render_is_gl = false;
  if (e < 0 || !g.render) {
    // No re-select here: g.render stays null, so the caller's setRenderBackend("sw")
    // retry is not idempotent and re-runs this path (deselect + create + re-select).
    g.render = nullptr;
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "ok", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, g_api.error_string(e < 0 ? e : MPV_ERROR_GENERIC)));
    return o;
  }
  queue_vid_command("auto");
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "ok", JS_NewBool(ctx, 1));
  JS_SetPropertyStr(ctx, o, "backend", JS_NewString(ctx, "sw"));
  return o;
}

// mpv.renderVideoFrameGL({w,h}) -> {frame:true, tex, w, h} | {frame:false, error?}
// One GL-rendered frame: mpv renders into the FBO-backed texture (created/recreated at
// the requested size) and JS hands `tex` to dg_node_set_image_gl_texture() with
// DG_GL_ORIGIN_TOP_LEFT (mpv renders "normally": first row = top; the image was upside down with BOTTOM_LEFT). Only renders when
// mpv_render_context_update() reports MPV_RENDER_UPDATE_FRAME; without a new frame the
// texture keeps the last one, so {frame:false} needs no re-push. Same in-band error
// convention as the SW path (JS_ThrowInternalError is uncatchable in quickjs-ng 0.18).
JSValue js_render_video_frame_gl(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (!g.h) return JS_ThrowInternalError(ctx, "mpv not created");
  if (!g.render_is_gl || !g.render) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "frame", JS_NewBool(ctx, 0));
    JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, "GL render backend not active"));
    return o;
  }
  if (!g_api.render_context_render || !g_api.render_context_update)
    return JS_ThrowInternalError(ctx, "render not available: libmpv has no render API support");
  if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(ctx, "mpv.renderVideoFrameGL({w,h})");
  int w = 0, h = 0;
  JSValue vw = JS_GetPropertyStr(ctx, argv[0], "w");
  JSValue vh = JS_GetPropertyStr(ctx, argv[0], "h");
  JS_ToInt32(ctx, &w, vw);
  JS_ToInt32(ctx, &h, vh);
  JS_FreeValue(ctx, vw);
  JS_FreeValue(ctx, vh);
  if (w <= 0 || h <= 0) return JS_ThrowTypeError(ctx, "mpv.renderVideoFrameGL needs positive {w,h}");
  // Poll until a frame is ready (bounded ~40 rounds, same convention as the SW path:
  // update() only drains the render context's dispatch queue, no mpv event stealing).
  bool got_frame = false;
  std::string render_err;
  for (int i = 0; i < 40 && !got_frame; ++i) {
    const uint64_t flags = g_api.render_context_update(g.render);
    if (flags & MPV_RENDER_UPDATE_FRAME) {
      if (!gl_ensure_texture(w, h, render_err)) break;
      mpv_opengl_fbo fbo{static_cast<int>(g.gl_fbo), w, h, static_cast<int>(GL_RGBA8)};
      int block = 0;  // BLOCK_FOR_TARGET_TIME=0: don't wait on the audio clock inside render
      mpv_render_param render_params[] = {
          {MPV_RENDER_PARAM_OPENGL_FBO, &fbo},
          {MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, &block},
          {MPV_RENDER_PARAM_INVALID, nullptr},
      };
      const int re = g_api.render_context_render(g.render, render_params);
      if (re < 0) {
        render_err = g_api.error_string(re);
        break;
      }
      // Called consistently after every render: flip_page() then waits for the report
      // instead of assuming a stuck client (render_gl.h: use it consistently).
      if (g_api.render_context_report_swap) g_api.render_context_report_swap(g.render);
      got_frame = true;
      break;
    }
  }
  JSValue o = JS_NewObject(ctx);
  if (got_frame) {
    JS_SetPropertyStr(ctx, o, "frame", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, o, "tex", JS_NewInt32(ctx, static_cast<int32_t>(g.gl_tex)));
    JS_SetPropertyStr(ctx, o, "w", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, o, "h", JS_NewInt32(ctx, h));
  } else {
    JS_SetPropertyStr(ctx, o, "frame", JS_NewBool(ctx, 0));
    if (!render_err.empty()) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, render_err.c_str()));
  }
  return o;
}

// mpv.renderBackend() -> "gl" | "sw" | null (diagnostics: which backend is active)
JSValue js_render_backend(JSContext* ctx, JSValueConst, int, JSValueConst*) {
  if (!g.render) return JS_NULL;
  return JS_NewString(ctx, g.render_is_gl ? "gl" : "sw");
}

// mpv.hwdecMode() -> {mode, label}: which decode path the video decoder selected.
// mode = mpv's "hwdec-current" (the hwdec interop method name; "no" when the decoder
// is software or nothing has decoded yet - the property is unavailable until the
// first decoded frame, which maps to "no" too). label = the human form:
// "zero-copy (vaapi)" / "copy (vaapi-copy)" / "software" (a *-copy suffix means the
// decoder copied frames back to system RAM; anything else is a direct GPU path).
JSValue js_hwdec_mode(JSContext* ctx, JSValueConst, int, JSValueConst*) {
  std::string mode = "no";
  if (g.h) {
    mpv_node node{};
    if (g_api.get_property(g.h, "hwdec-current", MPV_FORMAT_NODE, &node) == 0) {
      if (node.format == MPV_FORMAT_STRING && node.u.string && *node.u.string) mode = node.u.string;
      g_api.free_node_contents(&node);
    }
  }
  std::string label;
  if (mode == "no")
    label = "software";
  else if (mode.size() > 5 && mode.compare(mode.size() - 5, 5, "-copy") == 0)
    label = "copy (" + mode + ")";
  else
    label = "zero-copy (" + mode + ")";
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "mode", JS_NewString(ctx, mode.c_str()));
  JS_SetPropertyStr(ctx, o, "label", JS_NewString(ctx, label.c_str()));
  return o;
}

const struct {
  const char* name;
  JSCFunction* fn;
  int arity;
} kFns[] = {{"create", js_create, 1},          {"command", js_command, 1},  {"setProperty", js_set_property, 2},
            {"getProperty", js_get_property, 1}, {"observe", js_observe, 1}, {"onEvent", js_on_event, 1},
            {"renderToFile", js_render_to_file, 1}, {"renderVideoFrame", js_render_video_frame, 1},
            {"setRenderBackend", js_set_render_backend, 1}, {"renderVideoFrameGL", js_render_video_frame_gl, 1},
            {"renderBackend", js_render_backend, 0}, {"hwdecMode", js_hwdec_mode, 0}, {"destroy", js_destroy, 0}};

int mpv_init_module(JSContext* ctx, JSModuleDef* m) {
  for (const auto& f : kFns) {
    if (JS_SetModuleExport(ctx, m, f.name, JS_NewCFunction(ctx, f.fn, f.name, f.arity)) < 0) return -1;
  }
  return 0;
}

}  // namespace

bool register_mpv(JSContext* ctx) {
  JSModuleDef* m = JS_NewCModule(ctx, "mpv", mpv_init_module);
  if (!m) return false;
  for (const auto& f : kFns) JS_AddModuleExport(ctx, m, f.name);
  return true;
}

double mpv_next_deadline() {
  return (g.h && g.has_pending) ? g.last_timepos + kTimePosIntervalMs : -1;
}

bool pump_mpv(JSContext* ctx) {
  if (!g.h) return true;
  // throttled time-pos: deliver the newest skipped value once the interval passed
  if (g.has_pending && now_ms() - g.last_timepos >= kTimePosIntervalMs) {
    g.has_pending = false;
    g.last_timepos = now_ms();
    if (!emit(ctx, make_prop_event(ctx, "time-pos", g.pending_value))) return false;
  }
  bool guard_hit = false;
  for (int guard = 0; g.h; ++guard) {
    if (guard >= 512) {
      guard_hit = true;
      break;
    }
    mpv_event* ev = g_api.wait_event(g.h, 0);
    if (ev->event_id == MPV_EVENT_NONE) break;
    JSValue o = JS_UNDEFINED;
    switch (ev->event_id) {
      case MPV_EVENT_PROPERTY_CHANGE: {
        auto* p = static_cast<mpv_event_property*>(ev->data);
        if (p->format != MPV_FORMAT_NODE) continue;
        if (std::strcmp(p->name, "time-pos") == 0) {
          const mpv_node* n = static_cast<const mpv_node*>(p->data);
          const double t = now_ms();
          if (n->format == MPV_FORMAT_DOUBLE && t - g.last_timepos < kTimePosIntervalMs) {
            g.pending_value = n->u.double_;
            g.has_pending = true;
            continue;
          }
          g.has_pending = false;
          g.last_timepos = t;
        }
        o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "event", JS_NewString(ctx, "property-change"));
        JS_SetPropertyStr(ctx, o, "name", JS_NewString(ctx, p->name));
        JS_SetPropertyStr(ctx, o, "value", node_to_js(ctx, static_cast<const mpv_node*>(p->data)));
        break;
      }
      case MPV_EVENT_END_FILE: {
        auto* ef = static_cast<mpv_event_end_file*>(ev->data);
        static const char* const reasons[] = {"eof", "?", "stop", "quit", "error", "redirect"};
        o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "event", JS_NewString(ctx, "end-file"));
        JS_SetPropertyStr(ctx, o, "reason", JS_NewString(ctx, ef->reason >= 0 && ef->reason < 6 ? reasons[ef->reason] : "?"));
        if (ef->error < 0) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, g_api.error_string(ef->error)));
        break;
      }
      case MPV_EVENT_LOG_MESSAGE: {
        auto* lm = static_cast<mpv_event_log_message*>(ev->data);
        o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "event", JS_NewString(ctx, "log"));
        JS_SetPropertyStr(ctx, o, "prefix", JS_NewString(ctx, lm->prefix ? lm->prefix : ""));
        JS_SetPropertyStr(ctx, o, "level", JS_NewString(ctx, lm->level ? lm->level : ""));
        JS_SetPropertyStr(ctx, o, "text", JS_NewString(ctx, lm->text ? lm->text : ""));
        break;
      }
      case MPV_EVENT_SHUTDOWN:
      case MPV_EVENT_START_FILE:
      case MPV_EVENT_FILE_LOADED:
      case MPV_EVENT_IDLE:
      case MPV_EVENT_SEEK:
      case MPV_EVENT_PLAYBACK_RESTART:
        o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "event", JS_NewString(ctx, g_api.event_name(ev->event_id)));
        break;
      default:
        continue;
    }
    if (!emit(ctx, o)) return false;
  }
  // guard exhausted: more events may be queued, make sure the loop runs again
  if (g.h && guard_hit) {
    if (dg_app_t* a = g.wake_app.load()) dg_wake(a);
  }
  return true;
}

void shutdown_mpv(JSContext* ctx) {
  destroy_player();
  JS_FreeValue(ctx, g.handler);
  g.handler = JS_UNDEFINED;
}

}  // namespace mm
