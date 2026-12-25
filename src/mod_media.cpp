// "media" module: OS media-session integration.
//   Linux:   MPRIS (org.mpris.MediaPlayer2) over libdbus-1, dlopen'ed at runtime (no link dependency).
//   Windows: SystemMediaTransportControls (C++/WinRT; also gives the hardware media keys).
//   other:   unavailable.
// JS:  media.init() -> backend name ("mpris" | "smtc") or "" when unavailable
//      media.setMetadata({title, artist, album, length, artPath})   length in seconds
//      media.setState({status: "playing"|"paused"|"stopped", position, volume, canNext, canPrev, loop: 0|1|2, shuffle: 0|1})
//      media.seeked(sec)       the position jumped (Seeked signal)
//      media.onCommand(fn)     fn({cmd: "play"|"pause"|"playpause"|"stop"|"next"|"previous"|"seek"|"setPosition"|"setVolume"|"raise"|"quit", value})
// Platform threads never run JS: they queue commands and call dg_wake(); pump_media() (main thread) delivers them.
#include <atomic>
#include <cctype>
#include <cmath>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <mutex>
#include <set>
#include <string>
#include <thread>

#include "modules.h"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <systemmediatransportcontrolsinterop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Media.h>
#include <winrt/Windows.Storage.Streams.h>
#elif defined(__linux__)
#include <dlfcn.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#endif

namespace mm {
namespace {

struct Cmd {
  std::string name;
  double value = 0;
};

struct Shared {
  std::mutex mu;
  std::deque<Cmd> cmds;  // platform thread -> JS
  // state written by JS, read by the platform
  std::string title, artist, album, artUrl, artPath;
  int64_t lengthUs = 0;
  std::string status = "Stopped";
  double volume = 1;
  double posSec = 0;
  std::chrono::steady_clock::time_point posAt = std::chrono::steady_clock::now();
  bool canNext = false, canPrev = false;
  int loop = 0; // 0 None, 1 Track, 2 Playlist
  bool shuffle = false;
  uint64_t trackSerial = 0;
  std::string backend;
  JSContext* ctx = nullptr;
  JSValue handler = JS_UNDEFINED;
} S;

void push_cmd(const char* name, double v = 0) {
  {
    std::lock_guard<std::mutex> l(S.mu);
    S.cmds.push_back({name, v});
  }
  if (dg_app_t* a = host_app()) dg_wake(a);
}

std::string url_encode_path(const std::string& p) {
  std::string o;
  char b[4];
  for (unsigned char c : p) {
    if (std::isalnum(c) || c == '/' || c == '-' || c == '_' || c == '.' || c == '~' || c == ':') o += static_cast<char>(c);
    else { std::snprintf(b, sizeof b, "%%%02X", c); o += b; }
  }
  return o;
}
std::string file_url(const std::string& path) {
  if (path.empty()) return "";
  return std::string("file://") + (path[0] == '/' ? "" : "/") + url_encode_path(path);
}

double current_pos_sec() {  // extrapolated while playing
  double p = S.posSec;
  if (S.status == "Playing") p += std::chrono::duration<double>(std::chrono::steady_clock::now() - S.posAt).count();
  return p < 0 ? 0 : p;
}

// ============================ Linux: MPRIS over dlopen'ed libdbus ============================
#if defined(__linux__)
namespace dbus {
struct Err { const char* name; const char* message; alignas(8) char pad[48]; };
struct Iter { alignas(8) char pad[192]; };
struct Conn;
struct Msg;
struct Vtable {
  void (*unregister)(Conn*, void*);
  int (*message)(Conn*, Msg*, void*);
  void* p1; void* p2; void* p3; void* p4;
};
constexpr int METHOD_CALL = 1, SIGNAL = 4;
struct Api {
  int (*threads_init_default)();
  void (*error_init)(Err*);
  void (*error_free)(Err*);
  int (*error_is_set)(const Err*);
  Conn* (*bus_get_private)(int, Err*);
  int (*request_name)(Conn*, const char*, unsigned, Err*);
  void (*set_exit_on_disconnect)(Conn*, unsigned);
  unsigned (*register_object_path)(Conn*, const char*, const Vtable*, void*);
  unsigned (*rw_dispatch)(Conn*, int);
  unsigned (*send)(Conn*, Msg*, uint32_t*);
  void (*flush)(Conn*);
  int (*get_fd)(Conn*, int*);
  int (*dispatch)(Conn*);
  void (*close)(Conn*);
  void (*unref)(Conn*);
  int (*msg_type)(Msg*);
  const char* (*msg_iface)(Msg*);
  const char* (*msg_member)(Msg*);
  Msg* (*new_return)(Msg*);
  Msg* (*new_error)(Msg*, const char*, const char*);
  Msg* (*new_signal)(const char*, const char*, const char*);
  void (*msg_unref)(Msg*);
  unsigned (*iter_init)(Msg*, Iter*);
  int (*iter_type)(Iter*);
  void (*iter_basic)(Iter*, void*);
  unsigned (*iter_next)(Iter*);
  void (*iter_recurse)(Iter*, Iter*);
  void (*init_append)(Msg*, Iter*);
  unsigned (*append_basic)(Iter*, int, const void*);
  unsigned (*open_container)(Iter*, int, const char*, Iter*);
  unsigned (*close_container)(Iter*, Iter*);
} api;
}  // namespace dbus

struct Mpris {
  void* lib = nullptr;
  dbus::Conn* conn = nullptr;
  std::thread th;
  int wakefd[2] = {-1, -1};
  std::atomic<bool> stop{false};
  std::mutex qmu;
  std::set<std::string> changed;  // Player properties to announce
  bool seeked = false;
  int64_t seekedUs = 0;
  std::string objpath = "/org/mpris/MediaPlayer2";
  // exit() can interrupt teardown before mpris_stop() joins the worker (e.g. an X
  // error while the window is being destroyed -> _XDefaultError -> exit()); joining
  // a still-running thread from a destructor would std::terminate. Detach — the
  // process is already on its way down.
  ~Mpris() {
    if (th.joinable()) th.detach();
  }
} M;

const char* kIntrospect =
    "<!DOCTYPE node PUBLIC \"-//freedesktop//DTD D-BUS Object Introspection 1.0//EN\" "
    "\"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd\">\n<node>\n"
    "<interface name=\"org.freedesktop.DBus.Introspectable\"><method name=\"Introspect\"><arg direction=\"out\" type=\"s\"/></method></interface>\n"
    "<interface name=\"org.freedesktop.DBus.Properties\">"
    "<method name=\"Get\"><arg direction=\"in\" type=\"s\"/><arg direction=\"in\" type=\"s\"/><arg direction=\"out\" type=\"v\"/></method>"
    "<method name=\"GetAll\"><arg direction=\"in\" type=\"s\"/><arg direction=\"out\" type=\"a{sv}\"/></method>"
    "<method name=\"Set\"><arg direction=\"in\" type=\"s\"/><arg direction=\"in\" type=\"s\"/><arg direction=\"in\" type=\"v\"/></method>"
    "<signal name=\"PropertiesChanged\"><arg type=\"s\"/><arg type=\"a{sv}\"/><arg type=\"as\"/></signal></interface>\n"
    "<interface name=\"org.mpris.MediaPlayer2\"><method name=\"Raise\"/><method name=\"Quit\"/>"
    "<property name=\"CanQuit\" type=\"b\" access=\"read\"/><property name=\"CanRaise\" type=\"b\" access=\"read\"/>"
    "<property name=\"HasTrackList\" type=\"b\" access=\"read\"/><property name=\"Identity\" type=\"s\" access=\"read\"/>"
    "<property name=\"SupportedUriSchemes\" type=\"as\" access=\"read\"/><property name=\"SupportedMimeTypes\" type=\"as\" access=\"read\"/></interface>\n"
    "<interface name=\"org.mpris.MediaPlayer2.Player\">"
    "<method name=\"Next\"/><method name=\"Previous\"/><method name=\"Pause\"/><method name=\"PlayPause\"/><method name=\"Stop\"/><method name=\"Play\"/>"
    "<method name=\"Seek\"><arg direction=\"in\" type=\"x\"/></method>"
    "<method name=\"SetPosition\"><arg direction=\"in\" type=\"o\"/><arg direction=\"in\" type=\"x\"/></method>"
    "<method name=\"OpenUri\"><arg direction=\"in\" type=\"s\"/></method>"
    "<signal name=\"Seeked\"><arg type=\"x\"/></signal>"
    "<property name=\"PlaybackStatus\" type=\"s\" access=\"read\"/><property name=\"LoopStatus\" type=\"s\" access=\"readwrite\"/>"
    "<property name=\"Rate\" type=\"d\" access=\"read\"/><property name=\"Shuffle\" type=\"b\" access=\"readwrite\"/>"
    "<property name=\"Metadata\" type=\"a{sv}\" access=\"read\"/><property name=\"Volume\" type=\"d\" access=\"readwrite\"/>"
    "<property name=\"Position\" type=\"x\" access=\"read\"/><property name=\"MinimumRate\" type=\"d\" access=\"read\"/>"
    "<property name=\"MaximumRate\" type=\"d\" access=\"read\"/><property name=\"CanGoNext\" type=\"b\" access=\"read\"/>"
    "<property name=\"CanGoPrevious\" type=\"b\" access=\"read\"/><property name=\"CanPlay\" type=\"b\" access=\"read\"/>"
    "<property name=\"CanPause\" type=\"b\" access=\"read\"/><property name=\"CanSeek\" type=\"b\" access=\"read\"/>"
    "<property name=\"CanControl\" type=\"b\" access=\"read\"/></interface>\n</node>\n";

const char* const kRootProps[] = {"CanQuit", "CanRaise", "HasTrackList", "Identity", "SupportedUriSchemes", "SupportedMimeTypes"};
const char* const kPlayerProps[] = {"PlaybackStatus", "LoopStatus", "Rate", "Shuffle", "Metadata", "Volume", "Position", "MinimumRate",
                                    "MaximumRate", "CanGoNext", "CanGoPrevious", "CanPlay", "CanPause", "CanSeek", "CanControl"};

void put_basic_variant(dbus::Iter* parent, char type, const void* v) {
  dbus::Iter var;
  const char sig[2] = {type, 0};
  dbus::api.open_container(parent, 'v', sig, &var);
  dbus::api.append_basic(&var, type, v);
  dbus::api.close_container(parent, &var);
}
void put_strarray_variant(dbus::Iter* parent, std::initializer_list<const char*> items) {
  dbus::Iter var, arr;
  dbus::api.open_container(parent, 'v', "as", &var);
  dbus::api.open_container(&var, 'a', "s", &arr);
  for (const char* s : items) dbus::api.append_basic(&arr, 's', &s);
  dbus::api.close_container(&var, &arr);
  dbus::api.close_container(parent, &var);
}
void dict_entry_sv_basic(dbus::Iter* dict, const char* key, char type, const void* v) {
  dbus::Iter e;
  dbus::api.open_container(dict, 'e', nullptr, &e);
  dbus::api.append_basic(&e, 's', &key);
  put_basic_variant(&e, type, v);
  dbus::api.close_container(dict, &e);
}

void put_metadata_variant(dbus::Iter* parent) {
  dbus::Iter var, dict;
  dbus::api.open_container(parent, 'v', "a{sv}", &var);
  dbus::api.open_container(&var, 'a', "{sv}", &dict);
  std::string trackid = S.title.empty() && S.trackSerial == 0 ? "/org/mpris/MediaPlayer2/TrackList/NoTrack"
                                                              : "/org/mmplayer/track/" + std::to_string(S.trackSerial);
  const char* tid = trackid.c_str();
  dict_entry_sv_basic(&dict, "mpris:trackid", 'o', &tid);
  if (S.trackSerial) {
    if (S.lengthUs > 0) dict_entry_sv_basic(&dict, "mpris:length", 'x', &S.lengthUs);
    if (!S.artUrl.empty()) { const char* u = S.artUrl.c_str(); dict_entry_sv_basic(&dict, "mpris:artUrl", 's', &u); }
    const char* t = S.title.c_str();
    dict_entry_sv_basic(&dict, "xesam:title", 's', &t);
    if (!S.album.empty()) { const char* a = S.album.c_str(); dict_entry_sv_basic(&dict, "xesam:album", 's', &a); }
    if (!S.artist.empty()) {
      dbus::Iter e, v, arr;
      const char* key = "xesam:artist";
      const char* ar = S.artist.c_str();
      dbus::api.open_container(&dict, 'e', nullptr, &e);
      dbus::api.append_basic(&e, 's', &key);
      dbus::api.open_container(&e, 'v', "as", &v);
      dbus::api.open_container(&v, 'a', "s", &arr);
      dbus::api.append_basic(&arr, 's', &ar);
      dbus::api.close_container(&v, &arr);
      dbus::api.close_container(&e, &v);
      dbus::api.close_container(&dict, &e);
    }
  }
  dbus::api.close_container(&var, &dict);
  dbus::api.close_container(parent, &var);
}

// appends variant for `iface`.`name` at `parent`; false when unknown. Caller holds S.mu.
bool put_prop(dbus::Iter* parent, const std::string& iface, const std::string& name) {
  const unsigned t = 1, f = 0;
  const double one = 1.0;
  if (iface == "org.mpris.MediaPlayer2") {
    if (name == "CanQuit" || name == "CanRaise") put_basic_variant(parent, 'b', &t);
    else if (name == "HasTrackList") put_basic_variant(parent, 'b', &f);
    else if (name == "Identity") { const char* s = "mmplayer"; put_basic_variant(parent, 's', &s); }
    else if (name == "SupportedUriSchemes") put_strarray_variant(parent, {"file"});
    else if (name == "SupportedMimeTypes") put_strarray_variant(parent, {"audio/mpeg", "audio/flac", "audio/ogg", "audio/mp4", "audio/x-wav"});
    else return false;
    return true;
  }
  if (iface != "org.mpris.MediaPlayer2.Player") return false;
  if (name == "PlaybackStatus") { const char* s = S.status.c_str(); put_basic_variant(parent, 's', &s); }
  else if (name == "LoopStatus") { const char* s = S.loop == 1 ? "Track" : S.loop == 2 ? "Playlist" : "None"; put_basic_variant(parent, 's', &s); }
  else if (name == "Rate" || name == "MinimumRate" || name == "MaximumRate") put_basic_variant(parent, 'd', &one);
  else if (name == "Shuffle") { unsigned v = S.shuffle; put_basic_variant(parent, 'b', &v); }
  else if (name == "Metadata") put_metadata_variant(parent);
  else if (name == "Volume") put_basic_variant(parent, 'd', &S.volume);
  else if (name == "Position") { int64_t us = static_cast<int64_t>(current_pos_sec() * 1e6); put_basic_variant(parent, 'x', &us); }
  else if (name == "CanGoNext") { unsigned v = S.canNext; put_basic_variant(parent, 'b', &v); }
  else if (name == "CanGoPrevious") { unsigned v = S.canPrev; put_basic_variant(parent, 'b', &v); }
  else if (name == "CanPlay" || name == "CanPause" || name == "CanSeek" || name == "CanControl") put_basic_variant(parent, 'b', &t);
  else return false;
  return true;
}

void send_msg(dbus::Msg* m) {
  dbus::api.send(M.conn, m, nullptr);
  dbus::api.msg_unref(m);
}

void reply_all(dbus::Msg* msg, const std::string& iface) {
  dbus::Msg* r = dbus::api.new_return(msg);
  dbus::Iter it, dict;
  dbus::api.init_append(r, &it);
  dbus::api.open_container(&it, 'a', "{sv}", &dict);
  auto emit = [&](const char* name) {
    dbus::Iter e;
    dbus::api.open_container(&dict, 'e', nullptr, &e);
    dbus::api.append_basic(&e, 's', &name);
    put_prop(&e, iface, name);
    dbus::api.close_container(&dict, &e);
  };
  if (iface == "org.mpris.MediaPlayer2") for (const char* n : kRootProps) emit(n);
  else if (iface == "org.mpris.MediaPlayer2.Player") for (const char* n : kPlayerProps) emit(n);
  dbus::api.close_container(&it, &dict);
  send_msg(r);
}

int handle(dbus::Conn*, dbus::Msg* msg, void*) {
  if (dbus::api.msg_type(msg) != dbus::METHOD_CALL) return 1;
  const char* ifc = dbus::api.msg_iface(msg);
  const char* mem = dbus::api.msg_member(msg);
  if (!mem) return 1;
  const std::string iface = ifc ? ifc : "", member = mem;
  auto ok = [&]() { send_msg(dbus::api.new_return(msg)); return 0; };
  if (iface == "org.freedesktop.DBus.Introspectable" && member == "Introspect") {
    dbus::Msg* r = dbus::api.new_return(msg);
    dbus::Iter it;
    dbus::api.init_append(r, &it);
    dbus::api.append_basic(&it, 's', &kIntrospect);
    send_msg(r);
    return 0;
  }
  if (iface == "org.freedesktop.DBus.Properties") {
    dbus::Iter it;
    std::string pi, pn;
    if (dbus::api.iter_init(msg, &it) && dbus::api.iter_type(&it) == 's') {
      const char* s = nullptr;
      dbus::api.iter_basic(&it, &s);
      pi = s ? s : "";
      if (member != "GetAll" && dbus::api.iter_next(&it) && dbus::api.iter_type(&it) == 's') {
        dbus::api.iter_basic(&it, &s);
        pn = s ? s : "";
      }
    }
    if (member == "GetAll") {
      std::lock_guard<std::mutex> l(S.mu);
      reply_all(msg, pi);
      return 0;
    }
    if (member == "Get") {
      dbus::Msg* r = dbus::api.new_return(msg);
      dbus::Iter out;
      dbus::api.init_append(r, &out);
      bool found;
      { std::lock_guard<std::mutex> l(S.mu); found = put_prop(&out, pi, pn); }
      if (!found) {
        dbus::api.msg_unref(r);
        send_msg(dbus::api.new_error(msg, "org.freedesktop.DBus.Error.UnknownProperty", "unknown property"));
      } else send_msg(r);
      return 0;
    }
    if (member == "Set") {
      if (pi == "org.mpris.MediaPlayer2.Player" && pn == "Volume" && dbus::api.iter_next(&it) && dbus::api.iter_type(&it) == 'v') {
        dbus::Iter var;
        dbus::api.iter_recurse(&it, &var);
        if (dbus::api.iter_type(&var) == 'd') {
          double v = 1;
          dbus::api.iter_basic(&var, &v);
          push_cmd("setVolume", v < 0 ? 0 : v > 1 ? 1 : v);
          return ok();
        }
      }
      if (pi == "org.mpris.MediaPlayer2.Player" && (pn == "LoopStatus" || pn == "Shuffle") && dbus::api.iter_next(&it) && dbus::api.iter_type(&it) == 'v') {
        dbus::Iter var;
        dbus::api.iter_recurse(&it, &var);
        if (pn == "LoopStatus" && dbus::api.iter_type(&var) == 's') {
          const char* v = "";
          dbus::api.iter_basic(&var, &v);
          std::string sv = v;
          push_cmd("setLoop", sv == "Track" ? 1 : sv == "Playlist" ? 2 : 0);
          return ok();
        }
        if (pn == "Shuffle" && dbus::api.iter_type(&var) == 'b') {
          unsigned v = 0;
          dbus::api.iter_basic(&var, &v);
          push_cmd("setShuffle", v ? 1 : 0);
          return ok();
        }
      }
      send_msg(dbus::api.new_error(msg, "org.freedesktop.DBus.Error.PropertyReadOnly", "read-only property"));
      return 0;
    }
    return 1;
  }
  if (iface == "org.mpris.MediaPlayer2") {
    if (member == "Raise") { push_cmd("raise"); return ok(); }
    if (member == "Quit") { push_cmd("quit"); return ok(); }
    return 1;
  }
  if (iface == "org.mpris.MediaPlayer2.Player") {
    if (member == "Next") push_cmd("next");
    else if (member == "Previous") push_cmd("previous");
    else if (member == "Pause") push_cmd("pause");
    else if (member == "PlayPause") push_cmd("playpause");
    else if (member == "Play") push_cmd("play");
    else if (member == "Stop") push_cmd("stop");
    else if (member == "OpenUri") {
      // MPRIS OpenUri is not supported (no local/online URI dispatch here); reply with an error so
      // callers don't wait for a reply that was never sent.
      send_msg(dbus::api.new_error(msg, "org.freedesktop.DBus.Error.NotSupported", "OpenUri is not supported"));
      return 0;
    }
    else if (member == "Seek" || member == "SetPosition") {
      dbus::Iter it;
      int64_t us = 0;
      bool got = false;
      std::string track;
      if (dbus::api.iter_init(msg, &it)) {
        if (member == "SetPosition") {
          if (dbus::api.iter_type(&it) == 'o') { const char* s = nullptr; dbus::api.iter_basic(&it, &s); track = s ? s : ""; }
          if (dbus::api.iter_next(&it) && dbus::api.iter_type(&it) == 'x') { dbus::api.iter_basic(&it, &us); got = true; }
        } else if (dbus::api.iter_type(&it) == 'x') { dbus::api.iter_basic(&it, &us); got = true; }
      }
      if (!got) { send_msg(dbus::api.new_error(msg, "org.freedesktop.DBus.Error.InvalidArgs", "bad arguments")); return 0; }
      if (member == "Seek") push_cmd("seek", us / 1e6);
      else {
        std::string cur;
        { std::lock_guard<std::mutex> l(S.mu); cur = "/org/mmplayer/track/" + std::to_string(S.trackSerial); }
        if (track == cur) push_cmd("setPosition", us / 1e6);
      }
    } else return 1;
    return ok();
  }
  return 1;
}

void announce(const std::set<std::string>& names, bool seeked, int64_t seekUs) {
  if (!names.empty()) {
    dbus::Msg* m = dbus::api.new_signal(M.objpath.c_str(), "org.freedesktop.DBus.Properties", "PropertiesChanged");
    dbus::Iter it, dict, inv;
    dbus::api.init_append(m, &it);
    const char* ifc = "org.mpris.MediaPlayer2.Player";
    dbus::api.append_basic(&it, 's', &ifc);
    dbus::api.open_container(&it, 'a', "{sv}", &dict);
    {
      std::lock_guard<std::mutex> l(S.mu);
      for (const std::string& n : names) {
        dbus::Iter e;
        dbus::api.open_container(&dict, 'e', nullptr, &e);
        const char* nm = n.c_str();
        dbus::api.append_basic(&e, 's', &nm);
        put_prop(&e, ifc, n);
        dbus::api.close_container(&dict, &e);
      }
    }
    dbus::api.close_container(&it, &dict);
    dbus::api.open_container(&it, 'a', "s", &inv);
    dbus::api.close_container(&it, &inv);
    send_msg(m);
  }
  if (seeked) {
    dbus::Msg* m = dbus::api.new_signal(M.objpath.c_str(), "org.mpris.MediaPlayer2.Player", "Seeked");
    dbus::Iter it;
    dbus::api.init_append(m, &it);
    dbus::api.append_basic(&it, 'x', &seekUs);
    send_msg(m);
  }
}

void worker() {
  while (!M.stop) {
    pollfd p[2] = {{dbus::api.get_fd ? 0 : -1, POLLIN, 0}, {M.wakefd[0], POLLIN, 0}};
    int fd = -1;
    if (!dbus::api.get_fd(M.conn, &fd)) break;
    p[0].fd = fd;
    // messages may already be queued inside libdbus
    while (dbus::api.dispatch(M.conn) == 0 /* DATA_REMAINS */) {}
    if (::poll(p, 2, -1) < 0) continue;
    if (p[1].revents & POLLIN) {
      char buf[64];
      while (::read(M.wakefd[0], buf, sizeof buf) > 0) {}
    }
    if (M.stop) break;
    std::set<std::string> ch;
    bool sk = false;
    int64_t sus = 0;
    {
      std::lock_guard<std::mutex> l(M.qmu);
      ch.swap(M.changed);
      sk = M.seeked;
      sus = M.seekedUs;
      M.seeked = false;
    }
    if (!dbus::api.rw_dispatch(M.conn, 0) && (p[0].revents & (POLLHUP | POLLERR))) break;
    announce(ch, sk, sus);
    dbus::api.flush(M.conn);
  }
}

void wake_worker() {
  if (M.wakefd[1] >= 0) { char c = 1; (void)!::write(M.wakefd[1], &c, 1); }
}

bool mpris_start() {
  if (!std::getenv("DBUS_SESSION_BUS_ADDRESS") && !std::getenv("XDG_RUNTIME_DIR")) return false;
  const char* names[] = {"libdbus-1.so.3", "libdbus-1.so"};
  for (const char* n : names) if ((M.lib = dlopen(n, RTLD_NOW | RTLD_LOCAL))) break;
  if (!M.lib) return false;
  bool all = true;
#define L(field, sym) all = (dbus::api.field = reinterpret_cast<decltype(dbus::api.field)>(dlsym(M.lib, sym))) != nullptr && all;
  L(threads_init_default, "dbus_threads_init_default") L(error_init, "dbus_error_init") L(error_free, "dbus_error_free")
  L(error_is_set, "dbus_error_is_set") L(bus_get_private, "dbus_bus_get_private") L(request_name, "dbus_bus_request_name")
  L(set_exit_on_disconnect, "dbus_connection_set_exit_on_disconnect") L(register_object_path, "dbus_connection_register_object_path")
  L(rw_dispatch, "dbus_connection_read_write_dispatch") L(send, "dbus_connection_send") L(flush, "dbus_connection_flush")
  L(get_fd, "dbus_connection_get_unix_fd") L(dispatch, "dbus_connection_dispatch") L(close, "dbus_connection_close")
  L(unref, "dbus_connection_unref") L(msg_type, "dbus_message_get_type") L(msg_iface, "dbus_message_get_interface")
  L(msg_member, "dbus_message_get_member") L(new_return, "dbus_message_new_method_return") L(new_error, "dbus_message_new_error")
  L(new_signal, "dbus_message_new_signal") L(msg_unref, "dbus_message_unref") L(iter_init, "dbus_message_iter_init")
  L(iter_type, "dbus_message_iter_get_arg_type") L(iter_basic, "dbus_message_iter_get_basic") L(iter_next, "dbus_message_iter_next")
  L(iter_recurse, "dbus_message_iter_recurse") L(init_append, "dbus_message_iter_init_append")
  L(append_basic, "dbus_message_iter_append_basic") L(open_container, "dbus_message_iter_open_container")
  L(close_container, "dbus_message_iter_close_container")
#undef L
  if (!all) return false;
  dbus::api.threads_init_default();
  dbus::Err err;
  dbus::api.error_init(&err);
  M.conn = dbus::api.bus_get_private(0 /* session */, &err);
  if (!M.conn) { dbus::api.error_free(&err); return false; }
  dbus::api.set_exit_on_disconnect(M.conn, 0);
  std::string name = "org.mpris.MediaPlayer2.mmplayer";
  int r = dbus::api.request_name(M.conn, name.c_str(), 4 /* DO_NOT_QUEUE */, &err);
  if (r != 1) {  // already running: use a per-instance name
    dbus::api.error_free(&err);
    dbus::api.error_init(&err);
    name += ".instance" + std::to_string(::getpid());
    r = dbus::api.request_name(M.conn, name.c_str(), 4, &err);
  }
  dbus::api.error_free(&err);
  if (r != 1) { dbus::api.close(M.conn); dbus::api.unref(M.conn); M.conn = nullptr; return false; }
  static dbus::Vtable vt = {nullptr, handle, nullptr, nullptr, nullptr, nullptr};
  if (!dbus::api.register_object_path(M.conn, M.objpath.c_str(), &vt, nullptr)) { dbus::api.close(M.conn); dbus::api.unref(M.conn); M.conn = nullptr; return false; }
  if (::pipe(M.wakefd) != 0) return false;
  for (int fd : M.wakefd) { ::fcntl(fd, F_SETFL, ::fcntl(fd, F_GETFL) | O_NONBLOCK); ::fcntl(fd, F_SETFD, FD_CLOEXEC); }
  M.stop = false;
  M.th = std::thread(worker);
  return true;
}

void mpris_changed(std::initializer_list<const char*> names) {
  {
    std::lock_guard<std::mutex> l(M.qmu);
    for (const char* n : names) M.changed.insert(n);
  }
  wake_worker();
}
void mpris_seeked(double sec) {
  {
    std::lock_guard<std::mutex> l(M.qmu);
    M.seeked = true;
    M.seekedUs = static_cast<int64_t>(sec * 1e6);
  }
  wake_worker();
}
void mpris_stop() {
  if (!M.conn) return;
  M.stop = true;
  wake_worker();
  if (M.th.joinable()) M.th.join();
  dbus::api.close(M.conn);
  dbus::api.unref(M.conn);
  M.conn = nullptr;
  for (int& fd : M.wakefd) { if (fd >= 0) ::close(fd); fd = -1; }
}
#endif  // __linux__

// ============================ Windows: SMTC ============================
#ifdef _WIN32
struct Smtc {
  winrt::Windows::Media::SystemMediaTransportControls ctl{nullptr};
  bool ok = false;
} W;

HWND find_main_window() {
  struct Ctx { DWORD pid; HWND hwnd; } c{GetCurrentProcessId(), nullptr};
  EnumWindows(
      [](HWND h, LPARAM lp) -> BOOL {
        auto* c = reinterpret_cast<Ctx*>(lp);
        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        if (pid == c->pid && IsWindowVisible(h) && !GetWindow(h, GW_OWNER)) { c->hwnd = h; return FALSE; }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&c));
  return c.hwnd;
}

bool smtc_start() {
  using namespace winrt::Windows::Media;
  try {
    try { winrt::init_apartment(winrt::apartment_type::single_threaded); } catch (...) {}
    HWND hwnd = find_main_window();
    if (!hwnd) return false;
    auto interop = winrt::get_activation_factory<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>();
    winrt::check_hresult(interop->GetForWindow(hwnd, winrt::guid_of<SystemMediaTransportControls>(), winrt::put_abi(W.ctl)));
    W.ctl.IsEnabled(true);
    W.ctl.IsPlayEnabled(true);
    W.ctl.IsPauseEnabled(true);
    W.ctl.IsStopEnabled(true);
    W.ctl.IsNextEnabled(true);
    W.ctl.IsPreviousEnabled(true);
    W.ctl.ButtonPressed([](SystemMediaTransportControls const&, SystemMediaTransportControlsButtonPressedEventArgs const& a) {
      switch (a.Button()) {
        case SystemMediaTransportControlsButton::Play: push_cmd("play"); break;
        case SystemMediaTransportControlsButton::Pause: push_cmd("pause"); break;
        case SystemMediaTransportControlsButton::Stop: push_cmd("stop"); break;
        case SystemMediaTransportControlsButton::Next: push_cmd("next"); break;
        case SystemMediaTransportControlsButton::Previous: push_cmd("previous"); break;
        default: break;
      }
    });
    W.ctl.PlaybackPositionChangeRequested([](SystemMediaTransportControls const&, PlaybackPositionChangeRequestedEventArgs const& a) {
      push_cmd("setPosition", std::chrono::duration<double>(a.RequestedPlaybackPosition()).count());
    });
    W.ok = true;
    return true;
  } catch (...) {
    W.ok = false;
    return false;
  }
}

void smtc_update(bool meta) {
  if (!W.ok) return;
  using namespace winrt::Windows::Media;
  try {
    std::string title, artist, album, art, status;
    double len, pos;
    bool next, prev;
    {
      std::lock_guard<std::mutex> l(S.mu);
      title = S.title; artist = S.artist; album = S.album; art = S.artPath; status = S.status;
      len = S.lengthUs / 1e6; pos = current_pos_sec(); next = S.canNext; prev = S.canPrev;
    }
    W.ctl.PlaybackStatus(status == "Playing" ? MediaPlaybackStatus::Playing : status == "Paused" ? MediaPlaybackStatus::Paused : MediaPlaybackStatus::Stopped);
    W.ctl.IsNextEnabled(next);
    W.ctl.IsPreviousEnabled(prev);
    if (meta) {
      auto du = W.ctl.DisplayUpdater();
      du.Type(MediaPlaybackType::Music);
      auto mp = du.MusicProperties();
      mp.Title(winrt::to_hstring(title));
      mp.Artist(winrt::to_hstring(artist));
      mp.AlbumTitle(winrt::to_hstring(album));
      if (!art.empty()) {
        du.Thumbnail(winrt::Windows::Storage::Streams::RandomAccessStreamReference::CreateFromUri(winrt::Windows::Foundation::Uri(winrt::to_hstring(file_url(art)))));
      } else {
        du.Thumbnail(nullptr);
      }
      du.Update();
    }
    SystemMediaTransportControlsTimelineProperties tl;
    using std::chrono::duration_cast;
    using TS = winrt::Windows::Foundation::TimeSpan;
    auto ts = [](double s) { return duration_cast<TS>(std::chrono::duration<double>(s)); };
    tl.StartTime(ts(0));
    tl.MinSeekTime(ts(0));
    tl.EndTime(ts(len));
    tl.MaxSeekTime(ts(len));
    tl.Position(ts(pos));
    W.ctl.UpdateTimelineProperties(tl);
  } catch (...) {
  }
}
#endif

// ============================ JS binding ============================
bool g_started = false;

const char* str_arg(JSContext* ctx, JSValueConst o, const char* k, std::string& out) {
  JSValue v = JS_GetPropertyStr(ctx, o, k);
  if (JS_IsString(v)) {
    const char* s = JS_ToCString(ctx, v);
    if (s) { out = s; JS_FreeCString(ctx, s); }
  }
  JS_FreeValue(ctx, v);
  return nullptr;
}
bool num_arg(JSContext* ctx, JSValueConst o, const char* k, double& out) {
  JSValue v = JS_GetPropertyStr(ctx, o, k);
  bool ok = JS_IsNumber(v) && JS_ToFloat64(ctx, &out, v) == 0;
  JS_FreeValue(ctx, v);
  return ok;
}

JSValue media_init(JSContext* ctx, JSValueConst, int, JSValueConst*) {
  if (!g_started) {
    S.ctx = ctx;
#if defined(__linux__)
    if (mpris_start()) { S.backend = "mpris"; g_started = true; }
#elif defined(_WIN32)
    if (smtc_start()) { S.backend = "smtc"; g_started = true; }
#endif
  }
  return JS_NewString(ctx, g_started ? S.backend.c_str() : "");
}

JSValue media_set_metadata(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (argc < 1 || !JS_IsObject(argv[0])) return JS_UNDEFINED;
  if (!g_started) return JS_UNDEFINED;
  std::string title, artist, album, art;
  double len = 0;
  str_arg(ctx, argv[0], "title", title);
  str_arg(ctx, argv[0], "artist", artist);
  str_arg(ctx, argv[0], "album", album);
  str_arg(ctx, argv[0], "artPath", art);
  num_arg(ctx, argv[0], "length", len);
  {
    std::lock_guard<std::mutex> l(S.mu);
    S.title = title; S.artist = artist; S.album = album; S.artPath = art;
    S.artUrl = file_url(art);
    S.lengthUs = static_cast<int64_t>(len * 1e6);
    S.trackSerial = title.empty() && artist.empty() ? 0 : S.trackSerial + 1;
  }
#if defined(__linux__)
  mpris_changed({"Metadata"});
#elif defined(_WIN32)
  smtc_update(true);
#endif
  return JS_UNDEFINED;
}

JSValue media_set_state(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (argc < 1 || !JS_IsObject(argv[0]) || !g_started) return JS_UNDEFINED;
  std::string st;
  double pos, vol, len;
  bool hasPos = num_arg(ctx, argv[0], "position", pos), hasVol = num_arg(ctx, argv[0], "volume", vol);
  bool hasLen = num_arg(ctx, argv[0], "length", len);
  str_arg(ctx, argv[0], "status", st);
  JSValue nx = JS_GetPropertyStr(ctx, argv[0], "canNext"), pv = JS_GetPropertyStr(ctx, argv[0], "canPrev");
  bool hasNx = !JS_IsUndefined(nx), hasPv = !JS_IsUndefined(pv);
  bool bNx = JS_ToBool(ctx, nx) > 0, bPv = JS_ToBool(ctx, pv) > 0;
  JS_FreeValue(ctx, nx);
  JS_FreeValue(ctx, pv);
  bool chStatus = false, chVol = false, chCaps = false, chLen = false, chMode = false;
  double lp = 0, sh = 0;
  bool hasLp = num_arg(ctx, argv[0], "loop", lp), hasSh = num_arg(ctx, argv[0], "shuffle", sh);
  {
    std::lock_guard<std::mutex> l(S.mu);
    if (!st.empty()) {
      std::string s = st == "playing" ? "Playing" : st == "paused" ? "Paused" : "Stopped";
      if (s != S.status) { S.status = s; chStatus = true; }
    }
    if (hasPos) { S.posSec = pos; S.posAt = std::chrono::steady_clock::now(); }
    if (hasVol && std::abs(vol - S.volume) > 1e-4) { S.volume = vol; chVol = true; }
    if (hasLen && static_cast<int64_t>(len * 1e6) != S.lengthUs) { S.lengthUs = static_cast<int64_t>(len * 1e6); chLen = true; }
    if (hasLp && (int)lp != S.loop) { S.loop = (int)lp; chMode = true; }
    if (hasSh && (sh != 0) != S.shuffle) { S.shuffle = sh != 0; chMode = true; }
    if (hasNx && bNx != S.canNext) { S.canNext = bNx; chCaps = true; }
    if (hasPv && bPv != S.canPrev) { S.canPrev = bPv; chCaps = true; }
  }
#if defined(__linux__)
  if (chStatus) mpris_changed({"PlaybackStatus"});
  if (chVol) mpris_changed({"Volume"});
  if (chMode) mpris_changed({"LoopStatus", "Shuffle"});
  if (chLen) mpris_changed({"Metadata"});
  if (chCaps) mpris_changed({"CanGoNext", "CanGoPrevious"});
#elif defined(_WIN32)
  if (chStatus || chCaps || chLen || hasPos) smtc_update(chLen);
  (void)chVol; (void)chMode;
#endif
  return JS_UNDEFINED;
}

JSValue media_seeked(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  double sec = 0;
  if (argc < 1 || JS_ToFloat64(ctx, &sec, argv[0]) != 0 || !g_started) return JS_UNDEFINED;
  {
    std::lock_guard<std::mutex> l(S.mu);
    S.posSec = sec;
    S.posAt = std::chrono::steady_clock::now();
  }
#if defined(__linux__)
  mpris_seeked(sec);
#elif defined(_WIN32)
  smtc_update(false);
#endif
  return JS_UNDEFINED;
}

JSValue media_on_command(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  JS_FreeValue(ctx, S.handler);
  S.handler = argc > 0 && JS_IsFunction(ctx, argv[0]) ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
  return JS_UNDEFINED;
}

const struct { const char* name; JSCFunction* fn; int arity; } kFns[] = {
    {"init", media_init, 0}, {"setMetadata", media_set_metadata, 1}, {"setState", media_set_state, 1},
    {"seeked", media_seeked, 1}, {"onCommand", media_on_command, 1}};

int media_module_init(JSContext* ctx, JSModuleDef* m) {
  for (const auto& f : kFns)
    if (JS_SetModuleExport(ctx, m, f.name, JS_NewCFunction(ctx, f.fn, f.name, f.arity)) < 0) return -1;
  return 0;
}

}  // namespace

bool register_media(JSContext* ctx) {
  JSModuleDef* m = JS_NewCModule(ctx, "media", media_module_init);
  if (!m) return false;
  for (const auto& f : kFns) JS_AddModuleExport(ctx, m, f.name);
  return true;
}

bool pump_media(JSContext* ctx) {
  std::deque<Cmd> q;
  {
    std::lock_guard<std::mutex> l(S.mu);
    q.swap(S.cmds);
  }
  for (const Cmd& c : q) {
    if (!JS_IsFunction(ctx, S.handler)) continue;
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "cmd", JS_NewString(ctx, c.name.c_str()));
    JS_SetPropertyStr(ctx, o, "value", JS_NewFloat64(ctx, c.value));
    JSValue r = JS_Call(ctx, S.handler, JS_UNDEFINED, 1, &o);
    JS_FreeValue(ctx, o);
    if (JS_IsException(r)) {
      JSValue ex = JS_GetException(ctx);
      const char* s = JS_ToCString(ctx, ex);
      std::fprintf(stderr, "media command handler: %s\n", s ? s : "?");
      if (s) JS_FreeCString(ctx, s);
      JS_FreeValue(ctx, ex);
    }
    JS_FreeValue(ctx, r);
  }
  return true;
}

void shutdown_media(JSContext* ctx) {
#if defined(__linux__)
  mpris_stop();
#elif defined(_WIN32)
  if (W.ok) { try { W.ctl.IsEnabled(false); } catch (...) {} W.ctl = nullptr; W.ok = false; }
#endif
  g_started = false;
  JS_FreeValue(ctx, S.handler);
  S.handler = JS_UNDEFINED;
}

}  // namespace mm
