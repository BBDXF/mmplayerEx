// Native module "mpv": a single libmpv client for the JS app.
//
// libmpv is loaded at runtime (dlopen / LoadLibrary) from MMPLAYER_LIBMPV, the
// exe directory, or the system search path. include/mpv/client.h (+ render.h
// for the SW render path) is needed at build time; no import library, so MSVC
// can use the mingw-built libmpv-2.dll without any .lib generation.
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
//   mpv.destroy()
// Events: {event:"property-change", name, value} | {event:"end-file", reason, error?}
//         | {event:"file-loaded"|"start-file"|"idle"|"shutdown"|"seek"|"playback-restart"}
// mpv's wakeup callback only calls dg_wake(); the loop then drains
// mpv_wait_event(0) on the main thread (pump_mpv). "time-pos" is throttled to 4 Hz.
#include <clocale>
#include <mpv/client.h>
#include <mpv/render.h>  // SW render API; symbols optional (video profile), header ships with every profile


#include <atomic>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "modules.h"

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#include <unistd.h>  // access(), F_OK — /dev/dxg probe in setup_hwdec_env()
#endif

namespace mm {
namespace {

struct Api {
  decltype(&mpv_create) create;
  decltype(&mpv_initialize) initialize;
  decltype(&mpv_terminate_destroy) terminate_destroy;
  decltype(&mpv_command) command;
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
  // render API (SW) — dlopen'd from a video-profile libmpv; null on audio-only builds.
  decltype(&mpv_render_context_create) render_context_create;
  decltype(&mpv_render_context_update) render_context_update;
  decltype(&mpv_render_context_render) render_context_render;
  decltype(&mpv_render_context_free) render_context_free;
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
  mpv_render_context* render = nullptr;  // SW render context; owned, freed on destroy (shared by renderToFile / renderVideoFrame)
  std::vector<unsigned char> video_buf;  // persistent frame buffer for renderVideoFrame (resized, reused)
};
State g;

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
  for (auto& [k, v] : opts) {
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

const struct {
  const char* name;
  JSCFunction* fn;
  int arity;
} kFns[] = {{"create", js_create, 1},          {"command", js_command, 1},  {"setProperty", js_set_property, 2},
            {"getProperty", js_get_property, 1}, {"observe", js_observe, 1}, {"onEvent", js_on_event, 1},
            {"renderToFile", js_render_to_file, 1}, {"renderVideoFrame", js_render_video_frame, 1},
            {"destroy", js_destroy, 0}};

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
