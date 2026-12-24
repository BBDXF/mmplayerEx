// Native module "plugin": runs andyplayer-compatible plugin scripts (docs/plugins.md).
// One QuickJS runtime+context per plugin, each on its own worker thread (calls to one
// plugin are serialized). The plugin context is bare (ES builtins + http/storage/env/
// crypto/util/console, all synchronous); it has no std/os and no access to host objects.
// Type "hub" plugins additionally get a `plugins` bridge (list / call): synchronous one-hop
// RPC to normal plugins -- see the hub bridge section. Results go back through a
// mutex-protected queue + dg_post_user_event + pump_plugin().
#include <curl/curl.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <regex>
#include <sstream>
#include <thread>
#include <vector>

#include "modules.h"
#include "net_proxy.h"
#include "plugin_charset.h"
#include "plugin_crypto.h"

namespace mm {
namespace {

constexpr uint64_t kUserPayload = 0x4D4D504C;  // "MMPL"
constexpr size_t kMaxResult = 3u * 1024 * 1024;

int64_t steady_ms() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}
int64_t budget_ms() {
  static int64_t v = [] {
    const char* e = getenv("MMPLAYER_PLUGIN_TIMEOUT_MS");
    long n = e ? atol(e) : 0;
    return n > 0 ? static_cast<int64_t>(n) : int64_t(15000);
  }();
  return v;
}

// ---------------------------------------------------------------- md5 / hmac / base64
struct Md5 {
  uint32_t a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  uint64_t len = 0;
  uint8_t buf[64];
  size_t bl = 0;
  static uint32_t rol(uint32_t x, int s) { return (x << s) | (x >> (32 - s)); }
  void block(const uint8_t* p) {
    static const uint32_t K[64] = {
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1,
        0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453,
        0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942,
        0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
        0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d,
        0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391};
    static const int S[64] = {7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9,  14, 20, 5, 9,  14, 20, 5, 9,  14, 20, 5, 9,  14, 20,
                              4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21};
    uint32_t M[16];
    for (int i = 0; i < 16; ++i) M[i] = p[i * 4] | (p[i * 4 + 1] << 8) | (p[i * 4 + 2] << 16) | (uint32_t(p[i * 4 + 3]) << 24);
    uint32_t A = a, B = b, C = c, D = d;
    for (int i = 0; i < 64; ++i) {
      uint32_t F;
      int g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = F + A + K[i] + M[g];
      A = D; D = C; C = B;
      B = B + rol(F, S[i]);
    }
    a += A; b += B; c += C; d += D;
  }
  void update(const void* data, size_t n) {
    auto* p = static_cast<const uint8_t*>(data);
    len += n;
    while (n) {
      size_t t = std::min(n, 64 - bl);
      memcpy(buf + bl, p, t);
      bl += t; p += t; n -= t;
      if (bl == 64) { block(buf); bl = 0; }
    }
  }
  std::string final_raw() {
    uint64_t bits = len * 8;
    uint8_t pad = 0x80;
    update(&pad, 1);
    uint8_t z = 0;
    while (bl != 56) update(&z, 1);
    uint8_t lb[8];
    for (int i = 0; i < 8; ++i) lb[i] = uint8_t(bits >> (8 * i));
    update(lb, 8);
    std::string out(16, 0);
    uint32_t r[4] = {a, b, c, d};
    for (int i = 0; i < 4; ++i)
      for (int j = 0; j < 4; ++j) out[i * 4 + j] = char(r[i] >> (8 * j));
    return out;
  }
};
std::string md5_raw(const std::string& s) {
  Md5 m;
  m.update(s.data(), s.size());
  return m.final_raw();
}
std::string hex(const std::string& raw) {
  static const char* h = "0123456789abcdef";
  std::string o;
  for (unsigned char c : raw) { o += h[c >> 4]; o += h[c & 15]; }
  return o;
}
std::string hmac_md5(std::string key, const std::string& msg) {
  if (key.size() > 64) key = md5_raw(key);
  key.resize(64, 0);
  std::string ip(64, 0), op(64, 0);
  for (int i = 0; i < 64; ++i) { ip[i] = key[i] ^ 0x36; op[i] = key[i] ^ 0x5c; }
  return md5_raw(op + md5_raw(ip + msg));
}
const char* B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
std::string b64enc(const std::string& s) {
  std::string o;
  size_t i = 0;
  for (; i + 2 < s.size(); i += 3) {
    uint32_t v = (uint8_t(s[i]) << 16) | (uint8_t(s[i + 1]) << 8) | uint8_t(s[i + 2]);
    o += B64[v >> 18]; o += B64[(v >> 12) & 63]; o += B64[(v >> 6) & 63]; o += B64[v & 63];
  }
  if (i + 1 == s.size()) {
    uint32_t v = uint8_t(s[i]) << 16;
    o += B64[v >> 18]; o += B64[(v >> 12) & 63]; o += "==";
  } else if (i + 2 == s.size()) {
    uint32_t v = (uint8_t(s[i]) << 16) | (uint8_t(s[i + 1]) << 8);
    o += B64[v >> 18]; o += B64[(v >> 12) & 63]; o += B64[(v >> 6) & 63]; o += '=';
  }
  return o;
}
bool b64dec(const std::string& s, std::string* out) {
  uint32_t v = 0;
  int bits = 0;
  for (char ch : s) {
    if (ch == '=' || ch == '\n' || ch == '\r' || ch == ' ') continue;
    const char* p = ch ? strchr(B64, ch) : nullptr;
    if (ch == '-') p = B64 + 62;
    else if (ch == '_') p = B64 + 63;
    if (!p) return false;
    v = (v << 6) | uint32_t(p - B64);
    bits += 6;
    if (bits >= 8) { bits -= 8; out->push_back(char((v >> bits) & 0xff)); }
  }
  return true;
}

// ---------------------------------------------------------------- plugin state
struct RpcSlot {  // hub bridge: one synchronous cross-plugin call (target worker fills it, the hub thread reads it)
  std::mutex mu;
  std::condition_variable cv;
  bool done = false, ok = false;
  std::string text;
};
struct Task {
  int id = 0;
  bool open = false;
  std::string text, fn;  // open: source; call: fn + args json
  std::shared_ptr<RpcSlot> rpc;  // set for hub-bridge calls: deliver the result here, not to the main-thread queue
};
struct Out {
  enum Kind { Result, Log } kind = Result;
  std::string plugin;
  int id = 0;
  bool ok = true, is_open = false;
  std::string text, level, real;  // real: adopted id (open with null id)
};
struct Plug {
  std::string id, storage_dir;
  std::thread th;
  std::mutex mu;
  std::condition_variable cv;
  std::deque<Task> q;
  std::mutex im;                             // guards type/pname/pver (plugin thread writes at open, hub bridge reads from other threads)
  std::string type, pname, pver;             // manifest fields, set when open succeeds
  std::vector<std::string> caps;             // function names present on plugin (guarded by im), for hub plugins.list()
  bool stop = false;
  std::atomic<bool> stopf{false};
  std::atomic<int64_t> deadline{0};
  std::atomic<bool> timed_out{false};
  std::string last_net;                         // plugin thread only: last failed request (host/phase), for timeout messages
  std::map<std::string, std::string> env;       // guarded by mu
  std::map<std::string, std::string> store;     // plugin thread only (JSON text per key)
  JSContext* ctx = nullptr;
  bool opened = false;                          // main thread
  bool adopt = false;                           // opened with a null id: take plugin.id from the script
};
struct State {
  std::mutex mu;
  std::deque<Out> done;
  std::map<std::string, std::shared_ptr<Plug>> plugs;  // main thread
  struct Pend { JSValue res, rej; std::string plugin; bool open; };
  std::map<int, Pend> pending;                         // main thread
  JSValue on_log = JS_UNDEFINED;
  int next = 1;
  bool curl = false;
  std::atomic<dg_app_t*> app{nullptr};
};
State S;

void push(Out&& o) {
  {
    std::lock_guard<std::mutex> lk(S.mu);
    S.done.push_back(std::move(o));
  }
  if (dg_app_t* a = S.app.load()) dg_post_user_event(a, kUserPayload);
}

Plug* P(JSContext* ctx) { return static_cast<Plug*>(JS_GetContextOpaque(ctx)); }

std::string tostr(JSContext* ctx, JSValueConst v) {
  size_t n = 0;
  const char* s = JS_ToCStringLen(ctx, &n, v);
  if (!s) { JS_FreeValue(ctx, JS_GetException(ctx)); return ""; }
  std::string r(s, n);
  JS_FreeCString(ctx, s);
  return r;
}
std::string json_of(JSContext* ctx, JSValueConst v, bool* ok) {
  JSValue j = JS_JSONStringify(ctx, v, JS_UNDEFINED, JS_UNDEFINED);
  if (JS_IsException(j)) { *ok = false; return ""; }
  *ok = true;
  if (JS_IsUndefined(j)) return "null";
  std::string r = tostr(ctx, j);
  JS_FreeValue(ctx, j);
  return r;
}
std::string take_error(JSContext* ctx) {
  Plug* p = P(ctx);
  JSValue e = JS_GetException(ctx);
  std::string msg;
  if (p && p->timed_out) msg = "plugin call timed out" + (p->last_net.empty() ? std::string() : " (" + p->last_net + ")");
  else {
    if (JS_IsObject(e)) {
      JSValue m = JS_GetPropertyStr(ctx, e, "message");
      if (!JS_IsUndefined(m)) msg = tostr(ctx, m);
      JS_FreeValue(ctx, m);
    }
    if (msg.empty()) msg = tostr(ctx, e);
  }
  JS_FreeValue(ctx, e);
  return msg.empty() ? "plugin error" : msg;
}
std::string arg_str(JSContext* ctx, int argc, JSValueConst* argv, int i) { return i < argc ? tostr(ctx, argv[i]) : ""; }

// ---------------------------------------------------------------- plugin-facing APIs
JSValue js_console(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv, int magic) {
  std::string t;
  for (int i = 0; i < argc; ++i) {
    if (i) t += ' ';
    if (JS_IsObject(argv[i])) { bool ok; std::string j = json_of(ctx, argv[i], &ok); t += ok ? j : tostr(ctx, argv[i]); }
    else t += tostr(ctx, argv[i]);
  }
  if (t.size() > 4000) t.resize(4000);
  Out o; o.kind = Out::Log; o.plugin = P(ctx)->id; o.text = t;
  o.level = magic == 0 ? "log" : magic == 1 ? "warn" : "error";
  push(std::move(o));
  return JS_UNDEFINED;
}

void save_store(Plug* p) {
  namespace fs = std::filesystem;
  std::string out = "{";
  bool first = true;
  JSContext* ctx = p->ctx;
  for (auto& [k, v] : p->store) {
    JSValue ks = JS_NewStringLen(ctx, k.data(), k.size());
    bool ok;
    std::string kj = json_of(ctx, ks, &ok);
    JS_FreeValue(ctx, ks);
    if (!first) out += ',';
    first = false;
    out += kj + ":" + v;
  }
  out += "}";
  std::error_code ec;
  fs::create_directories(p->storage_dir, ec);
  fs::path f = fs::path(p->storage_dir) / (p->id + ".json");
  fs::path tmp = f; tmp += ".tmp";
  { std::ofstream o(tmp, std::ios::binary | std::ios::trunc); o << out; if (!o) return; }
  fs::rename(tmp, f, ec);
}
void load_store(Plug* p) {
  std::ifstream i(std::filesystem::path(p->storage_dir) / (p->id + ".json"), std::ios::binary);
  if (!i) return;
  std::stringstream ss; ss << i.rdbuf();
  std::string s = ss.str();
  JSContext* ctx = p->ctx;
  JSValue o = JS_ParseJSON(ctx, s.data(), s.size(), "<storage>");
  if (JS_IsException(o)) { JS_FreeValue(ctx, JS_GetException(ctx)); return; }
  if (JS_IsObject(o)) {
    JSPropertyEnum* tab = nullptr; uint32_t n = 0;
    if (JS_GetOwnPropertyNames(ctx, &tab, &n, o, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
      for (uint32_t k = 0; k < n; ++k) {
        const char* ks = JS_AtomToCString(ctx, tab[k].atom);
        JSValue v = JS_GetProperty(ctx, o, tab[k].atom);
        bool ok; std::string j = json_of(ctx, v, &ok);
        if (ks && ok) p->store[ks] = j;
        if (ks) JS_FreeCString(ctx, ks);
        JS_FreeValue(ctx, v);
        JS_FreeAtom(ctx, tab[k].atom);
      }
      js_free(ctx, tab);
    }
  }
  JS_FreeValue(ctx, o);
}
JSValue js_st_get(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  auto& st = P(ctx)->store;
  auto it = st.find(arg_str(ctx, argc, argv, 0));
  if (it == st.end()) return JS_NULL;
  return JS_ParseJSON(ctx, it->second.data(), it->second.size(), "<storage>");
}
JSValue js_st_set(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  Plug* p = P(ctx);
  if (argc < 2 || JS_IsUndefined(argv[1])) { p->store.erase(arg_str(ctx, argc, argv, 0)); save_store(p); return JS_UNDEFINED; }
  bool ok; std::string j = json_of(ctx, argv[1], &ok);
  if (!ok) return JS_EXCEPTION;
  if (j.size() > kMaxResult) return JS_ThrowRangeError(ctx, "storage value too large");
  p->store[arg_str(ctx, argc, argv, 0)] = j;
  save_store(p);
  return JS_UNDEFINED;
}
JSValue js_st_remove(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  Plug* p = P(ctx);
  p->store.erase(arg_str(ctx, argc, argv, 0));
  save_store(p);
  return JS_UNDEFINED;
}
JSValue js_env_get(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  Plug* p = P(ctx);
  std::lock_guard<std::mutex> lk(p->mu);
  auto it = p->env.find(arg_str(ctx, argc, argv, 0));
  return it == p->env.end() ? JS_NULL : JS_NewStringLen(ctx, it->second.data(), it->second.size());
}
JSValue js_env_all(JSContext* ctx, JSValueConst, int, JSValueConst*) {
  Plug* p = P(ctx);
  std::lock_guard<std::mutex> lk(p->mu);
  JSValue o = JS_NewObject(ctx);
  for (auto& [k, v] : p->env) JS_SetPropertyStr(ctx, o, k.c_str(), JS_NewStringLen(ctx, v.data(), v.size()));
  return o;
}
JSValue js_md5(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  std::string h = hex(md5_raw(arg_str(ctx, argc, argv, 0)));
  return JS_NewStringLen(ctx, h.data(), h.size());
}
JSValue js_hmac(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  std::string h = hex(hmac_md5(arg_str(ctx, argc, argv, 0), arg_str(ctx, argc, argv, 1)));
  return JS_NewStringLen(ctx, h.data(), h.size());
}
JSValue js_b64e(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  std::string h = b64enc(arg_str(ctx, argc, argv, 0));
  return JS_NewStringLen(ctx, h.data(), h.size());
}
JSValue js_b64d(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  std::string o;
  if (!b64dec(arg_str(ctx, argc, argv, 0), &o)) return JS_ThrowTypeError(ctx, "invalid base64");
  return JS_NewStringLen(ctx, o.data(), o.size());
}

// ---- extended crypto (plugin_crypto.cpp); errors become JS exceptions
std::string opt_str(JSContext* ctx, JSValueConst o, const char* k, const char* def, bool* given = nullptr) {
  if (given) *given = false;
  if (!JS_IsObject(o)) return def;
  JSValue v = JS_GetPropertyStr(ctx, o, k);
  std::string r = def;
  if (!JS_IsUndefined(v) && !JS_IsNull(v)) { r = tostr(ctx, v); if (given) *given = true; }
  JS_FreeValue(ctx, v);
  return r;
}
// decode a JS string per encoding name into raw bytes
bool dec_enc(const std::string& s, const std::string& enc, std::string* out, std::string* err) {
  try {
    if (enc == "utf8" || enc == "utf-8") { *out = s; return true; }
    if (enc == "hex") { *out = pcrypto::hex_decode(s); return true; }
    if (enc == "base64") {
      out->clear();
      if (!b64dec(s, out)) { *err = "invalid base64"; return false; }
      return true;
    }
    *err = "unknown encoding '" + enc + "' (use utf8, hex or base64)";
  } catch (const std::exception& e) { *err = e.what(); }
  return false;
}
JSValue str_val(JSContext* ctx, const std::string& s) { return JS_NewStringLen(ctx, s.data(), s.size()); }
JSValue hash_out(JSContext* ctx, const std::string& raw, int argc, JSValueConst* argv, int encIdx) {
  std::string enc = encIdx < argc && !JS_IsUndefined(argv[encIdx]) ? tostr(ctx, argv[encIdx]) : "hex";
  if (enc == "hex") return str_val(ctx, pcrypto::hex_encode(raw));
  if (enc == "base64") return str_val(ctx, b64enc(raw));
  return JS_ThrowTypeError(ctx, "unknown output encoding '%s' (use hex or base64)", enc.c_str());
}
JSValue js_sha(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv, int magic) {
  std::string s = arg_str(ctx, argc, argv, 0);
  return hash_out(ctx, magic == 1 ? pcrypto::sha1(s) : magic == 256 ? pcrypto::sha256(s) : pcrypto::sha512(s), argc, argv, 1);
}
JSValue js_hmac_sha(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv, int magic) {
  std::string k = arg_str(ctx, argc, argv, 0), s = arg_str(ctx, argc, argv, 1);
  return hash_out(ctx, magic == 1 ? pcrypto::hmac_sha1(k, s) : pcrypto::hmac_sha256(k, s), argc, argv, 2);
}
JSValue js_aes(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv, int magic) {
  bool encrypt = magic == 0;
  if (argc < 2) return JS_ThrowTypeError(ctx, "aes%s(data, key, opts?) needs data and key", encrypt ? "Encrypt" : "Decrypt");
  JSValueConst o = argc > 2 ? argv[2] : JS_UNDEFINED;
  std::string mode = opt_str(ctx, o, "mode", "cbc"), pad = opt_str(ctx, o, "padding", "pkcs7");
  if (mode != "cbc" && mode != "ecb") return JS_ThrowTypeError(ctx, "unknown AES mode '%s' (use cbc or ecb)", mode.c_str());
  if (pad != "pkcs7" && pad != "none") return JS_ThrowTypeError(ctx, "unknown padding '%s' (use pkcs7 or none)", pad.c_str());
  std::string data, key, iv, err;
  if (!dec_enc(arg_str(ctx, argc, argv, 0), opt_str(ctx, o, "inEnc", "utf8"), &data, &err)) return JS_ThrowTypeError(ctx, "data: %s", err.c_str());
  if (!dec_enc(arg_str(ctx, argc, argv, 1), opt_str(ctx, o, "keyEnc", "utf8"), &key, &err)) return JS_ThrowTypeError(ctx, "key: %s", err.c_str());
  if (mode == "cbc") {
    bool given;
    std::string ivs = opt_str(ctx, o, "iv", "", &given);
    if (!given) return JS_ThrowTypeError(ctx, "AES-CBC requires opts.iv");
    if (!dec_enc(ivs, opt_str(ctx, o, "ivEnc", "utf8"), &iv, &err)) return JS_ThrowTypeError(ctx, "iv: %s", err.c_str());
  }
  std::string out;
  try { out = pcrypto::aes_crypt(encrypt, data, key, iv, mode == "ecb", pad == "pkcs7"); }
  catch (const std::exception& e) { return JS_ThrowTypeError(ctx, "%s", e.what()); }
  bool given;
  std::string oe = opt_str(ctx, o, "outEnc", encrypt ? "base64" : "utf8", &given);
  if (oe == "hex") return str_val(ctx, pcrypto::hex_encode(out));
  if (oe == "base64") return str_val(ctx, b64enc(out));
  if (!encrypt && (oe == "utf8" || oe == "utf-8")) return str_val(ctx, out);
  return JS_ThrowTypeError(ctx, "unknown outEnc '%s' (use hex or base64%s)", oe.c_str(), encrypt ? "" : ", or utf8");
}
JSValue js_rsa(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  try { return str_val(ctx, pcrypto::rsa_nopad_hex(arg_str(ctx, argc, argv, 0), arg_str(ctx, argc, argv, 1), arg_str(ctx, argc, argv, 2))); }
  catch (const std::exception& e) { return JS_ThrowTypeError(ctx, "rsaNoPadEncrypt: %s", e.what()); }
}
JSValue js_rand_hex(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  int32_t n = 0;
  if (argc < 1 || JS_ToInt32(ctx, &n, argv[0]) < 0) return JS_ThrowTypeError(ctx, "randomHex(nBytes) needs a number");
  if (n < 1 || n > 1024) return JS_ThrowRangeError(ctx, "randomHex: nBytes must be 1..1024");
  return str_val(ctx, pcrypto::hex_encode(pcrypto::random_bytes(size_t(n))));
}
JSValue js_hex_e(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  return str_val(ctx, pcrypto::hex_encode(arg_str(ctx, argc, argv, 0)));
}
JSValue js_hex_d(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  try { return str_val(ctx, pcrypto::hex_decode(arg_str(ctx, argc, argv, 0))); }
  catch (const std::exception& e) { return JS_ThrowTypeError(ctx, "%s", e.what()); }
}

// ---- http
struct Resp {
  std::string body;
  std::vector<std::pair<std::string, std::string>> headers;
  bool too_big = false;
  Plug* plug = nullptr;
};
size_t w_cb(char* p, size_t sz, size_t n, void* ud) {
  auto* r = static_cast<Resp*>(ud);
  if (r->body.size() + sz * n > kMaxResult) { r->too_big = true; return 0; }
  r->body.append(p, sz * n);
  return sz * n;
}
size_t h_cb(char* p, size_t sz, size_t n, void* ud) {
  auto* r = static_cast<Resp*>(ud);
  std::string line(p, sz * n);
  while (!line.empty() && (line.back() == '\r' || line.back() == '\n')) line.pop_back();
  if (line.rfind("HTTP/", 0) == 0) r->headers.clear();
  else if (size_t c = line.find(':'); c != std::string::npos) {
    std::string k = line.substr(0, c), v = line.substr(c + 1);
    for (char& ch : k) ch = char(std::tolower(static_cast<unsigned char>(ch)));
    size_t b = v.find_first_not_of(" \t");
    r->headers.emplace_back(k, b == std::string::npos ? "" : v.substr(b));
  }
  return sz * n;
}
int x_cb(void* ud, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
  Plug* p = static_cast<Resp*>(ud)->plug;
  return p->stopf || steady_ms() > p->deadline ? 1 : 0;
}
void read_headers(JSContext* ctx, JSValueConst hs, std::vector<std::string>* out) {
  if (!JS_IsObject(hs)) return;
  JSPropertyEnum* tab = nullptr; uint32_t n = 0;
  if (JS_GetOwnPropertyNames(ctx, &tab, &n, hs, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) != 0) return;
  for (uint32_t i = 0; i < n; ++i) {
    const char* k = JS_AtomToCString(ctx, tab[i].atom);
    JSValue v = JS_GetProperty(ctx, hs, tab[i].atom);
    std::string vs = tostr(ctx, v);
    if (k) out->push_back(std::string(k) + ": " + vs);
    if (k) JS_FreeCString(ctx, k);
    JS_FreeValue(ctx, v);
    JS_FreeAtom(ctx, tab[i].atom);
  }
  js_free(ctx, tab);
}
JSValue do_http(JSContext* ctx, bool post, int argc, JSValueConst* argv) {
  Plug* p = P(ctx);
  int hi = post ? 2 : 1;
  std::string url = arg_str(ctx, argc, argv, 0);
  if (url.rfind("http://", 0) != 0 && url.rfind("https://", 0) != 0) return JS_ThrowTypeError(ctx, "http: url must be http(s)");
  std::vector<std::string> hdrs;
  if (argc > hi) read_headers(ctx, argv[hi], &hdrs);
  bool follow = true;
  long tmo = 12000;
  std::string req_enc;  // opts.encoding: explicit body charset ('' / "auto" = detect)
  if (argc > hi + 1 && JS_IsObject(argv[hi + 1])) {
    JSValue f = JS_GetPropertyStr(ctx, argv[hi + 1], "followRedirects");
    if (JS_IsBool(f)) follow = JS_ToBool(ctx, f) != 0;
    JS_FreeValue(ctx, f);
    JSValue enc = JS_GetPropertyStr(ctx, argv[hi + 1], "encoding");
    if (JS_IsString(enc)) req_enc = tostr(ctx, enc);
    JS_FreeValue(ctx, enc);
    JSValue t = JS_GetPropertyStr(ctx, argv[hi + 1], "timeoutMs");
    double d;
    if (JS_IsNumber(t) && JS_ToFloat64(ctx, &d, t) == 0) tmo = static_cast<long>(std::max(100.0, std::min(12000.0, d)));
    JS_FreeValue(ctx, t);
  }
  std::string body;
  if (post) {
    if (argc > 1 && JS_IsString(argv[1])) body = tostr(ctx, argv[1]);
    else if (argc > 1 && !JS_IsUndefined(argv[1])) {
      bool ok; body = json_of(ctx, argv[1], &ok);
      if (!ok) return JS_EXCEPTION;
      bool has = false;
      for (auto& h : hdrs) { std::string l = h.substr(0, h.find(':')); for (char& c : l) c = char(std::tolower(static_cast<unsigned char>(c))); if (l == "content-type") has = true; }
      if (!has) hdrs.push_back("Content-Type: application/json");
    }
  }
  int64_t remain = p->deadline - steady_ms();
  if (remain <= 0) { p->timed_out = true; return JS_ThrowPlainError(ctx, "plugin call timed out"); }
  tmo = static_cast<long>(std::min<int64_t>(tmo, remain));
  CURL* c = curl_easy_init();
  if (!c) return JS_ThrowInternalError(ctx, "curl_easy_init failed");
  Resp r; r.plug = p;
  char err[CURL_ERROR_SIZE] = {0};
  curl_slist* hl = nullptr;
  for (auto& h : hdrs) hl = curl_slist_append(hl, h.c_str());
  curl_easy_setopt(c, CURLOPT_URL, url.c_str());
  curl_easy_setopt(c, CURLOPT_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(c, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
  if (post) {
    curl_easy_setopt(c, CURLOPT_POST, 1L);
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, body.data());
    curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(body.size()));
  }
  if (hl) curl_easy_setopt(c, CURLOPT_HTTPHEADER, hl);
  curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, follow ? 1L : 0L);
  curl_easy_setopt(c, CURLOPT_MAXREDIRS, 10L);
  curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(c, CURLOPT_USERAGENT, "mmplayer-plugin/0.1");
  curl_easy_setopt(c, CURLOPT_ACCEPT_ENCODING, "");
  curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT_MS, tmo);
  curl_easy_setopt(c, CURLOPT_TIMEOUT_MS, tmo);
  curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, w_cb);
  curl_easy_setopt(c, CURLOPT_WRITEDATA, &r);
  curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, h_cb);
  curl_easy_setopt(c, CURLOPT_HEADERDATA, &r);
  curl_easy_setopt(c, CURLOPT_XFERINFOFUNCTION, x_cb);
  curl_easy_setopt(c, CURLOPT_XFERINFODATA, &r);
  curl_easy_setopt(c, CURLOPT_NOPROGRESS, 0L);
  curl_easy_setopt(c, CURLOPT_ERRORBUFFER, err);
  const std::string nhost = netproxy::host_of(url);
  const netproxy::Result px = netproxy::resolve(url);
  if (px.set) curl_easy_setopt(c, CURLOPT_PROXY, px.proxy.c_str());  // "" = force direct
#ifdef _WIN32
  {
    long so = 0;
#ifdef CURLSSLOPT_REVOKE_BEST_EFFORT
    so |= CURLSSLOPT_REVOKE_BEST_EFFORT;  // corporate TLS inspection: CRL/OCSP endpoints are often unreachable
#endif
#ifdef CURLSSLOPT_NATIVE_CA
    {
      const curl_version_info_data* vi = curl_version_info(CURLVERSION_NOW);
      if (vi && vi->ssl_version && std::strncmp(vi->ssl_version, "OpenSSL", 7) == 0) so |= CURLSSLOPT_NATIVE_CA;  // Windows root store (Zscaler CA)
    }
#endif
    if (so) curl_easy_setopt(c, CURLOPT_SSL_OPTIONS, so);
  }
#endif
  CURLcode code = curl_easy_perform(c);
  long status = 0;
  curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status);
  long oserr = 0;
  curl_easy_getinfo(c, CURLINFO_OS_ERRNO, &oserr);
  curl_slist_free_all(hl);
  curl_easy_cleanup(c);
  std::string diag;
  if (code != CURLE_OK) {
    const std::string pxs = px.set ? (px.proxy.empty() ? std::string("direct") : "proxy " + netproxy::safe_proxy(px.proxy)) : std::string("no proxy");
    diag = nhost + ": " + (code == CURLE_OPERATION_TIMEDOUT ? "network timeout" : curl_easy_strerror(code)) + " [curl " + std::to_string(int(code)) +
           ", os " + std::to_string(oserr) + ", " + pxs + "]";
    if (netproxy::debug_on()) std::fprintf(stderr, "[mmplayer] plugin http %s\n", diag.c_str());
    p->last_net = diag;
  } else if (netproxy::debug_on() && px.set) {
    std::fprintf(stderr, "[mmplayer] plugin http %s via %s (%s)\n", nhost.c_str(), px.proxy.empty() ? "direct" : netproxy::safe_proxy(px.proxy).c_str(), px.source.c_str());
  }
  if (code != CURLE_OK) {
    // Catchable errors (JS_ThrowPlainError, not Internal): quickjs-ng flags Internal
    // errors uncatchable, which would defeat a plugin's try/catch instance fallback.
    if (p->stopf || steady_ms() > p->deadline) { p->timed_out = !p->stopf; return JS_ThrowPlainError(ctx, "plugin call timed out"); }
    if (r.too_big) return JS_ThrowPlainError(ctx, "http: response larger than 3 MB");
    return JS_ThrowPlainError(ctx, "http: %s%s", diag.c_str(), code == CURLE_OPERATION_TIMEDOUT || code == CURLE_COULDNT_CONNECT ? " (see docs/config.md: proxy)" : "");
  }
  // Raw bytes -> UTF-8 before they cross into JS (invalid UTF-8 is unrecoverable there); the
  // response carries the charset actually applied ('' = body already UTF-8 / left unchanged).
  std::string ct;
  for (auto& kv : r.headers) if (kv.first == "content-type") { ct = kv.second; break; }
  std::string decoded = std::move(r.body);
  std::string applied = mmcharset::decode_body(ct, &decoded, req_enc);
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "status", JS_NewInt32(ctx, int32_t(status)));
  std::map<std::string, std::string> hm;
  for (auto& [k, v] : r.headers) { auto it = hm.find(k); if (it == hm.end()) hm[k] = v; else it->second += ", " + v; }
  JSValue h = JS_NewObject(ctx);
  for (auto& [k, v] : hm) JS_SetPropertyStr(ctx, h, k.c_str(), JS_NewStringLen(ctx, v.data(), v.size()));
  JS_SetPropertyStr(ctx, o, "headers", h);
  JS_SetPropertyStr(ctx, o, "encoding", JS_NewString(ctx, applied.c_str()));
  JS_SetPropertyStr(ctx, o, "body", JS_NewStringLen(ctx, decoded.data(), decoded.size()));
  return o;
}
JSValue js_get(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) { return do_http(ctx, false, argc, argv); }
JSValue js_post(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) { return do_http(ctx, true, argc, argv); }

void fn(JSContext* ctx, JSValueConst o, const char* name, JSCFunction* f, int n) {
  JS_SetPropertyStr(ctx, o, name, JS_NewCFunction(ctx, f, name, n));
}
void install(JSContext* ctx) {
  JSValue g = JS_GetGlobalObject(ctx);
  JSValue con = JS_NewObject(ctx);
  const char* names[3] = {"log", "warn", "error"};
  for (int i = 0; i < 3; ++i)
    JS_SetPropertyStr(ctx, con, names[i], JS_NewCFunctionMagic(ctx, js_console, names[i], 0, JS_CFUNC_generic_magic, i));
  JS_SetPropertyStr(ctx, g, "console", con);
  JSValue h = JS_NewObject(ctx); fn(ctx, h, "get", js_get, 3); fn(ctx, h, "post", js_post, 4);
  JS_SetPropertyStr(ctx, g, "http", h);
  JSValue s = JS_NewObject(ctx); fn(ctx, s, "get", js_st_get, 1); fn(ctx, s, "set", js_st_set, 2); fn(ctx, s, "remove", js_st_remove, 1);
  JS_SetPropertyStr(ctx, g, "storage", s);
  JSValue e = JS_NewObject(ctx); fn(ctx, e, "get", js_env_get, 1); fn(ctx, e, "getAll", js_env_all, 0);
  JS_SetPropertyStr(ctx, g, "env", e);
  JSValue c = JS_NewObject(ctx); fn(ctx, c, "md5", js_md5, 1); fn(ctx, c, "hmacMd5", js_hmac, 2);
  for (auto [nm, mg] : {std::pair<const char*, int>{"sha1", 1}, {"sha256", 256}, {"sha512", 512}})
    JS_SetPropertyStr(ctx, c, nm, JS_NewCFunctionMagic(ctx, js_sha, nm, 1, JS_CFUNC_generic_magic, mg));
  for (auto [nm, mg] : {std::pair<const char*, int>{"hmacSha1", 1}, {"hmacSha256", 256}})
    JS_SetPropertyStr(ctx, c, nm, JS_NewCFunctionMagic(ctx, js_hmac_sha, nm, 2, JS_CFUNC_generic_magic, mg));
  JS_SetPropertyStr(ctx, c, "aesEncrypt", JS_NewCFunctionMagic(ctx, js_aes, "aesEncrypt", 3, JS_CFUNC_generic_magic, 0));
  JS_SetPropertyStr(ctx, c, "aesDecrypt", JS_NewCFunctionMagic(ctx, js_aes, "aesDecrypt", 3, JS_CFUNC_generic_magic, 1));
  fn(ctx, c, "rsaNoPadEncrypt", js_rsa, 3); fn(ctx, c, "randomHex", js_rand_hex, 1);
  JS_SetPropertyStr(ctx, g, "crypto", c);
  JSValue u = JS_NewObject(ctx); fn(ctx, u, "base64Encode", js_b64e, 1); fn(ctx, u, "base64Decode", js_b64d, 1);
  fn(ctx, u, "hexEncode", js_hex_e, 1); fn(ctx, u, "hexDecode", js_hex_d, 1);
  JS_SetPropertyStr(ctx, g, "util", u);
  JS_FreeValue(ctx, g);
}

// ---------------------------------------------------------------- plugin thread
bool run_open(Plug* p, const std::string& src, std::string* res) {
  JSContext* ctx = p->ctx;
  JSValue r = JS_Eval(ctx, src.data(), src.size(), "plugin.js", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(r)) { *res = take_error(ctx); return false; }
  JS_FreeValue(ctx, r);
  JSValue g = JS_GetGlobalObject(ctx);
  JSValue pl = JS_GetPropertyStr(ctx, g, "plugin");
  JS_FreeValue(ctx, g);
  auto fail = [&](const std::string& m) { JS_FreeValue(ctx, pl); *res = m; return false; };
  if (!JS_IsObject(pl)) return fail("script does not define a global 'plugin' object");
  auto sprop = [&](const char* k) {
    JSValue v = JS_GetPropertyStr(ctx, pl, k);
    std::string s = JS_IsString(v) ? tostr(ctx, v) : "";
    JS_FreeValue(ctx, v);
    return s;
  };
  std::string id = sprop("id"), name = sprop("name"), ver = sprop("version"), type = sprop("type");
  static const std::regex idre("^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$");
  if (!std::regex_match(id, idre)) return fail("invalid plugin.id");
  if (p->adopt) { p->id = id; p->adopt = false; load_store(p); }
  else if (id != p->id) return fail("plugin.id '" + id + "' does not match requested id '" + p->id + "'");
  if (name.empty() || name.size() > 100) return fail("plugin.name must be 1..100 chars");
  if (ver.empty() || ver.size() > 40) return fail("plugin.version must be 1..40 chars");
  if (type != "music" && type != "video" && type != "lyrics" && type != "hub") return fail("plugin.type must be 'music', 'video', 'lyrics' or 'hub'");
  { std::lock_guard lk(p->im); p->type = type; p->pname = name; p->pver = ver; }
  std::string desc = sprop("description");
  if (desc.size() > 1000) return fail("plugin.description must be <= 1000 chars");
  {  // record capabilities on the Plug (for hub plugins.list()) under im, then build the metadata array
    std::lock_guard lk(p->im);
    p->caps.clear();
    JSPropertyEnum* tab = nullptr; uint32_t n = 0;
    if (JS_GetOwnPropertyNames(ctx, &tab, &n, pl, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
      for (uint32_t i = 0; i < n; ++i) {
        JSValue v = JS_GetProperty(ctx, pl, tab[i].atom);
        if (JS_IsFunction(ctx, v)) {
          const char* k = JS_AtomToCString(ctx, tab[i].atom);
          if (k) p->caps.push_back(k);
          if (k) JS_FreeCString(ctx, k);
        }
        JS_FreeValue(ctx, v);
        JS_FreeAtom(ctx, tab[i].atom);
      }
      js_free(ctx, tab);
    }
  }
  JSValue m = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, m, "id", JS_NewString(ctx, id.c_str()));
  JS_SetPropertyStr(ctx, m, "name", JS_NewString(ctx, name.c_str()));
  JS_SetPropertyStr(ctx, m, "version", JS_NewString(ctx, ver.c_str()));
  JS_SetPropertyStr(ctx, m, "author", JS_NewString(ctx, sprop("author").c_str()));
  JS_SetPropertyStr(ctx, m, "type", JS_NewString(ctx, type.c_str()));
  JS_SetPropertyStr(ctx, m, "description", JS_NewString(ctx, desc.c_str()));
  JSValue uv = JS_GetPropertyStr(ctx, pl, "userVariables");
  if (JS_IsArray(uv)) JS_SetPropertyStr(ctx, m, "userVariables", uv);
  else { JS_FreeValue(ctx, uv); JS_SetPropertyStr(ctx, m, "userVariables", JS_NewArray(ctx)); }
  JSValue caps = JS_NewArray(ctx);
  uint32_t ci = 0;
  bool album = false;
  JSPropertyEnum* tab = nullptr; uint32_t n = 0;
  if (JS_GetOwnPropertyNames(ctx, &tab, &n, pl, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
    for (uint32_t i = 0; i < n; ++i) {
      JSValue v = JS_GetProperty(ctx, pl, tab[i].atom);
      if (JS_IsFunction(ctx, v)) {
        const char* k = JS_AtomToCString(ctx, tab[i].atom);
        if (k) { if (!strcmp(k, "getAlbumInfo")) album = true; JS_SetPropertyUint32(ctx, caps, ci++, JS_NewString(ctx, k)); JS_FreeCString(ctx, k); }
      }
      JS_FreeValue(ctx, v);
      JS_FreeAtom(ctx, tab[i].atom);
    }
    js_free(ctx, tab);
  }
  JS_SetPropertyStr(ctx, m, "capabilities", caps);
  JSValue st = JS_GetPropertyStr(ctx, pl, "searchTypes");
  if (JS_IsArray(st)) JS_SetPropertyStr(ctx, m, "searchTypes", st);
  else {
    JS_FreeValue(ctx, st);
    JSValue a = JS_NewArray(ctx);
    JS_SetPropertyUint32(ctx, a, 0, JS_NewString(ctx, "song"));
    if (album) JS_SetPropertyUint32(ctx, a, 1, JS_NewString(ctx, "album"));
    JS_SetPropertyStr(ctx, m, "searchTypes", a);
  }
  bool ok;
  *res = json_of(ctx, m, &ok);
  JS_FreeValue(ctx, m);
  JS_FreeValue(ctx, pl);
  if (!ok) { *res = take_error(ctx); return false; }
  return true;
}
bool run_call(Plug* p, const Task& t, std::string* res) {
  JSContext* ctx = p->ctx;
  JSValue g = JS_GetGlobalObject(ctx);
  JSValue pl = JS_GetPropertyStr(ctx, g, "plugin");
  JS_FreeValue(ctx, g);
  JSValue f = JS_IsObject(pl) ? JS_GetPropertyStr(ctx, pl, t.fn.c_str()) : JS_UNDEFINED;
  if (!JS_IsFunction(ctx, f)) { JS_FreeValue(ctx, f); JS_FreeValue(ctx, pl); *res = "plugin has no function '" + t.fn + "'"; return false; }
  JSValue args = JS_ParseJSON(ctx, t.text.data(), t.text.size(), "<args>");
  if (JS_IsException(args) || !JS_IsArray(args)) {
    if (JS_IsException(args)) JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, args); JS_FreeValue(ctx, f); JS_FreeValue(ctx, pl);
    *res = "args must be a JSON array";
    return false;
  }
  uint32_t n = 0;
  { JSValue l = JS_GetPropertyStr(ctx, args, "length"); JS_ToUint32(ctx, &n, l); JS_FreeValue(ctx, l); }
  std::vector<JSValue> av(n);
  for (uint32_t i = 0; i < n; ++i) av[i] = JS_GetPropertyUint32(ctx, args, i);
  JSValue r = JS_Call(ctx, f, pl, int(n), av.data());
  for (auto& v : av) JS_FreeValue(ctx, v);
  JS_FreeValue(ctx, args); JS_FreeValue(ctx, f); JS_FreeValue(ctx, pl);
  if (JS_IsException(r)) { *res = take_error(ctx); return false; }
  bool ok = true;
  if (JS_IsObject(r)) {
    JSValue th = JS_GetPropertyStr(ctx, r, "then");
    bool thenable = JS_IsFunction(ctx, th);
    JS_FreeValue(ctx, th);
    if (thenable) { JS_FreeValue(ctx, r); *res = "plugin functions must be synchronous (returned a thenable)"; return false; }
  }
  *res = json_of(ctx, r, &ok);
  JS_FreeValue(ctx, r);
  if (!ok) { *res = "result is not JSON-serialisable: " + take_error(ctx); return false; }
  if (res->size() > kMaxResult) { *res = "plugin result larger than 3 MB"; return false; }
  return true;
}
int interrupt_cb(JSContext*, void* ud) {
  Plug* p = static_cast<Plug*>(ud);
  if (p->stopf) return 1;
  if (steady_ms() > p->deadline) { p->timed_out = true; return 1; }
  return 0;
}
void install_hub(JSContext* ctx);  // defined in the host section below (needs enqueue)
void thread_main(std::shared_ptr<Plug> p) {
  JSRuntime* rt = JS_NewRuntime();
  JS_SetMemoryLimit(rt, 32u * 1024 * 1024);
  JS_SetMaxStackSize(rt, 1024 * 1024);
  JS_SetInterruptHandler(rt, interrupt_cb, p.get());
  JSContext* ctx = JS_NewContext(rt);
  p->ctx = ctx;
  JS_SetContextOpaque(ctx, p.get());
  install(ctx);
  load_store(p.get());
  for (;;) {
    Task t;
    {
      std::unique_lock<std::mutex> lk(p->mu);
      p->cv.wait(lk, [&] { return p->stop || !p->q.empty(); });
      if (p->stop) break;
      t = std::move(p->q.front());
      p->q.pop_front();
    }
    p->timed_out = false;
    p->last_net.clear();
    p->deadline = steady_ms() + budget_ms();
    Out o; o.plugin = p->id; o.id = t.id; o.is_open = t.open;
    o.ok = t.open ? run_open(p.get(), t.text, &o.text) : run_call(p.get(), t, &o.text);
    if (t.open && o.ok) { o.real = p->id; if (p->type == "hub") install_hub(ctx); }  // hub plugins get the `plugins` bridge
    if (!o.ok && p->timed_out) o.text = "plugin call timed out" + (p->last_net.empty() ? std::string() : " (" + p->last_net + ")");
    JS_FreeValue(ctx, JS_GetException(ctx));
    if (t.rpc) {  // hub-bridge RPC: hand the result straight to the waiting hub thread (never the main-thread queue)
      std::lock_guard lk(t.rpc->mu);
      t.rpc->ok = o.ok;
      t.rpc->text = std::move(o.text);
      t.rpc->done = true;
      t.rpc->cv.notify_all();
      continue;
    }
    if (t.open && !o.ok) { push(std::move(o)); break; }
    push(std::move(o));
  }
  JS_FreeContext(ctx);
  JS_FreeRuntime(rt);
}

// ---------------------------------------------------------------- host side
JSValue make_err(JSContext* ctx, const std::string& m) {
  JSValue e = JS_NewError(ctx);
  JS_SetPropertyStr(ctx, e, "message", JS_NewStringLen(ctx, m.data(), m.size()));
  return e;
}

void close_plug(JSContext* ctx, const std::string& id) {
  std::shared_ptr<Plug> p;
  { std::lock_guard<std::mutex> lk(S.mu); auto it = S.plugs.find(id); if (it == S.plugs.end()) return; p = it->second; S.plugs.erase(it); }
  p->stopf = true;
  { std::lock_guard<std::mutex> lk(p->mu); p->stop = true; }
  p->cv.notify_all();
  if (p->th.joinable()) p->th.join();
  for (auto pi = S.pending.begin(); pi != S.pending.end();) {
    if (pi->second.plugin == id) {
      JSValue e = make_err(ctx, "plugin closed");
      JSValue r = JS_Call(ctx, pi->second.rej, JS_UNDEFINED, 1, &e);
      JS_FreeValue(ctx, r); JS_FreeValue(ctx, e);
      JS_FreeValue(ctx, pi->second.res); JS_FreeValue(ctx, pi->second.rej);
      pi = S.pending.erase(pi);
    } else ++pi;
  }
}
bool ensure_curl() {
  if (S.curl) return true;
  if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return false;
  S.curl = true;
  return true;
}
JSValue new_pending(JSContext* ctx, const std::string& plugin, bool open, int* id) {
  JSValue fns[2];
  JSValue pr = JS_NewPromiseCapability(ctx, fns);
  if (JS_IsException(pr)) return pr;
  *id = S.next++;
  S.pending[*id] = {fns[0], fns[1], plugin, open};
  return pr;
}
void enqueue(Plug* p, Task&& t) {
  { std::lock_guard<std::mutex> lk(p->mu); p->q.push_back(std::move(t)); }
  p->cv.notify_one();
}

// ---------------------------------------------------------------- hub bridge (plugin type "hub" only)
// `plugins.list()` / `plugins.call(id, fn, argsJson?)`: synchronous one-hop RPC from a hub's worker thread to
// a normal plugin's worker thread. A hub can never call a hub (or itself); env / storage never cross the bridge
// -- the target runs its own function with its own env and only the JSON result comes back. The wait is bounded
// by the hub's remaining call budget, so a fan-out can never outlive the host's per-call timeout; a target that
// is closed mid-call leaves the hub waiting until that budget runs out (the sub-call then fails, others survive).
const char* kHubFns[] = {"getSources", "getRecommendCategories", "recommend", "search", "getMediaSource", "getAlbumInfo", "getLines", "getQualities", "resolveUrl", "getSearchSeeds"};

JSValue js_hub_list(JSContext* ctx, JSValueConst, int, JSValueConst*) {
  auto self = static_cast<Plug*>(JS_GetContextOpaque(ctx));
  std::vector<std::pair<std::string, std::shared_ptr<Plug>>> snap;
  { std::lock_guard<std::mutex> lk(S.mu); for (auto& [id, pl] : S.plugs) snap.emplace_back(id, pl); }
  JSValue a = JS_NewArray(ctx);
  uint32_t i = 0;
  for (auto& [id, pl] : snap) {
    if (pl.get() == self) continue;
    std::string ty, nm, vr;
    std::vector<std::string> caps;
    { std::lock_guard<std::mutex> lk(pl->im); ty = pl->type; nm = pl->pname; vr = pl->pver; caps = pl->caps; }
    if (ty.empty() || ty == "hub") continue;  // still opening, or another hub: not bridgeable
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "id", JS_NewString(ctx, id.c_str()));
    JS_SetPropertyStr(ctx, o, "type", JS_NewString(ctx, ty.c_str()));
    JS_SetPropertyStr(ctx, o, "name", JS_NewString(ctx, nm.c_str()));
    JS_SetPropertyStr(ctx, o, "version", JS_NewString(ctx, vr.c_str()));
    JSValue capsA = JS_NewArray(ctx);
    for (uint32_t j = 0; j < caps.size(); ++j) JS_SetPropertyUint32(ctx, capsA, j, JS_NewString(ctx, caps[j].c_str()));
    JS_SetPropertyStr(ctx, o, "capabilities", capsA);
    JS_FreeValue(ctx, capsA);
    JS_SetPropertyUint32(ctx, a, i++, o);
    JS_FreeValue(ctx, o);
  }
  return a;
}

JSValue js_hub_call(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  auto self = static_cast<Plug*>(JS_GetContextOpaque(ctx));
  if (argc < 2) return JS_ThrowTypeError(ctx, "plugins.call(id, fn, argsJson?)");
  std::string id = tostr(ctx, argv[0]), fnm = tostr(ctx, argv[1]);
  std::string args = argc >= 3 && !JS_IsUndefined(argv[2]) ? tostr(ctx, argv[2]) : std::string("[]");
  bool known = false;
  for (const char* k : kHubFns) if (fnm == k) { known = true; break; }
  if (!known) return JS_ThrowTypeError(ctx, "plugins.call: '%s' is not a plugin API function", fnm.c_str());
  if (args.size() > 1024 * 1024) return JS_ThrowPlainError(ctx, "plugins.call: args larger than 1 MB");
  std::shared_ptr<Plug> tgt;
  { std::lock_guard<std::mutex> lk(S.mu); auto it = S.plugs.find(id); if (it != S.plugs.end()) tgt = it->second; }
  if (!tgt || tgt.get() == self) return JS_ThrowPlainError(ctx, "plugins.call: plugin '%s' is not available", id.c_str());
  { std::lock_guard<std::mutex> lk(tgt->im); if (tgt->type.empty() || tgt->type == "hub") return JS_ThrowPlainError(ctx, "plugins.call: '%s' is not a normal plugin", id.c_str()); }
  auto slot = std::make_shared<RpcSlot>();
  Task t; t.fn = fnm; t.text = std::move(args); t.rpc = slot;
  enqueue(tgt.get(), std::move(t));
  while (true) {  // bounded by this hub call's remaining budget; a closing hub aborts the wait
    std::unique_lock<std::mutex> lk(slot->mu);
    if (slot->cv.wait_for(lk, std::chrono::milliseconds(100), [&] { return slot->done; })) break;
    if (self->stopf.load()) return JS_ThrowPlainError(ctx, "plugins.call: this plugin is closing");
    if (steady_ms() > self->deadline.load()) return JS_ThrowPlainError(ctx, "plugins.call: timed out waiting for plugin '%s'", id.c_str());
  }
  if (!slot->ok) return JS_ThrowPlainError(ctx, "plugins.call %s.%s: %s", id.c_str(), fnm.c_str(), slot->text.c_str());
  JSValue r = JS_ParseJSON(ctx, slot->text.data(), slot->text.size(), "<rpc>");
  if (JS_IsException(r)) { JS_FreeValue(ctx, JS_GetException(ctx)); return JS_ThrowPlainError(ctx, "plugins.call %s.%s: result is not JSON", id.c_str(), fnm.c_str()); }
  return r;
}

void install_hub(JSContext* ctx) {
  JSValue g = JS_GetGlobalObject(ctx);
  JSValue o = JS_NewObject(ctx);
  fn(ctx, o, "list", js_hub_list, 0);
  fn(ctx, o, "call", js_hub_call, 3);
  JS_SetPropertyStr(ctx, g, "plugins", o);
  JS_FreeValue(ctx, g);
}

JSValue js_open(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (argc < 3) return JS_ThrowTypeError(ctx, "plugin.open(id, source, {storageDir})");
  dg_app_t* app = host_app();
  if (!app) return JS_ThrowInternalError(ctx, "plugin.open: call ui.run(app) first");
  bool adopt = JS_IsNull(argv[0]) || JS_IsUndefined(argv[0]);
  static int probe_n = 0;
  std::string id = adopt ? "__probe" + std::to_string(++probe_n) : tostr(ctx, argv[0]), src = tostr(ctx, argv[1]);
  static const std::regex idre("^[A-Za-z0-9_][A-Za-z0-9._-]{0,79}$");
  if (!adopt && !std::regex_match(id, idre)) return JS_ThrowTypeError(ctx, "plugin.open: invalid plugin id");
  if (S.plugs.count(id)) return JS_ThrowTypeError(ctx, "plugin.open: plugin '%s' already open", id.c_str());
  std::string dir;
  if (JS_IsObject(argv[2])) { JSValue d = JS_GetPropertyStr(ctx, argv[2], "storageDir"); dir = JS_IsString(d) ? tostr(ctx, d) : ""; JS_FreeValue(ctx, d); }
  if (dir.empty()) return JS_ThrowTypeError(ctx, "plugin.open: opts.storageDir required");
  if (!ensure_curl()) return JS_ThrowInternalError(ctx, "curl_global_init failed");
  S.app = app;
  int rid;
  JSValue pr = new_pending(ctx, id, true, &rid);
  if (JS_IsException(pr)) return pr;
  auto p = std::make_shared<Plug>();
  p->id = id; p->storage_dir = dir; p->adopt = adopt;
  { std::lock_guard<std::mutex> lk(S.mu); S.plugs[id] = p; }
  p->th = std::thread(thread_main, p);
  Task t; t.id = rid; t.open = true; t.text = src;
  enqueue(p.get(), std::move(t));
  return pr;
}
JSValue js_call(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (argc < 3) return JS_ThrowTypeError(ctx, "plugin.call(id, fn, argsJson)");
  std::shared_ptr<Plug> tgt;
  { std::lock_guard<std::mutex> lk(S.mu); auto it = S.plugs.find(tostr(ctx, argv[0])); if (it != S.plugs.end()) tgt = it->second; }
  if (!tgt) {
    JSValue fns[2];
    JSValue pr = JS_NewPromiseCapability(ctx, fns);
    JSValue e = make_err(ctx, "plugin not open");
    JS_FreeValue(ctx, JS_Call(ctx, fns[1], JS_UNDEFINED, 1, &e));
    JS_FreeValue(ctx, e); JS_FreeValue(ctx, fns[0]); JS_FreeValue(ctx, fns[1]);
    return pr;
  }
  int rid;
  JSValue pr = new_pending(ctx, tgt->id, false, &rid);
  if (JS_IsException(pr)) return pr;
  Task t; t.id = rid; t.fn = tostr(ctx, argv[1]); t.text = tostr(ctx, argv[2]);
  enqueue(tgt.get(), std::move(t));
  return pr;
}
JSValue js_set_env(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (argc < 2) return JS_ThrowTypeError(ctx, "plugin.setEnv(id, map)");
  std::shared_ptr<Plug> tgt;
  { std::lock_guard<std::mutex> lk(S.mu); auto it = S.plugs.find(tostr(ctx, argv[0])); if (it != S.plugs.end()) tgt = it->second; }
  if (!tgt) return JS_UNDEFINED;
  std::map<std::string, std::string> m;
  if (JS_IsObject(argv[1])) {
    JSPropertyEnum* tab = nullptr; uint32_t n = 0;
    if (JS_GetOwnPropertyNames(ctx, &tab, &n, argv[1], JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
      for (uint32_t i = 0; i < n; ++i) {
        const char* k = JS_AtomToCString(ctx, tab[i].atom);
        JSValue v = JS_GetProperty(ctx, argv[1], tab[i].atom);
        if (k && JS_IsString(v)) m[k] = tostr(ctx, v);
        if (k) JS_FreeCString(ctx, k);
        JS_FreeValue(ctx, v);
        JS_FreeAtom(ctx, tab[i].atom);
      }
      js_free(ctx, tab);
    }
  }
  std::lock_guard<std::mutex> lk(tgt->mu);
  tgt->env = std::move(m);
  return JS_UNDEFINED;
}
JSValue js_close(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  if (argc >= 1) close_plug(ctx, tostr(ctx, argv[0]));
  return JS_UNDEFINED;
}
JSValue js_on_log(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
  JS_FreeValue(ctx, S.on_log);
  S.on_log = argc >= 1 && JS_IsFunction(ctx, argv[0]) ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
  return JS_UNDEFINED;
}
int plugin_init(JSContext* ctx, JSModuleDef* m) {
  JS_SetModuleExport(ctx, m, "open", JS_NewCFunction(ctx, js_open, "open", 3));
  JS_SetModuleExport(ctx, m, "call", JS_NewCFunction(ctx, js_call, "call", 3));
  JS_SetModuleExport(ctx, m, "setEnv", JS_NewCFunction(ctx, js_set_env, "setEnv", 2));
  JS_SetModuleExport(ctx, m, "close", JS_NewCFunction(ctx, js_close, "close", 1));
  JS_SetModuleExport(ctx, m, "onLog", JS_NewCFunction(ctx, js_on_log, "onLog", 1));
  return 0;
}

}  // namespace

bool register_plugin(JSContext* ctx) {
  JSModuleDef* m = JS_NewCModule(ctx, "plugin", plugin_init);
  if (!m) return false;
  for (const char* n : {"open", "call", "setEnv", "close", "onLog"})
    if (JS_AddModuleExport(ctx, m, n) != 0) return false;
  return true;
}

bool pump_plugin(JSContext* ctx) {
  std::deque<Out> done;
  { std::lock_guard<std::mutex> lk(S.mu); done.swap(S.done); }
  bool ok = true;
  for (auto& o : done) {
    if (o.kind == Out::Log) {
      if (!JS_IsFunction(ctx, S.on_log)) continue;
      JSValue a[3] = {JS_NewString(ctx, o.plugin.c_str()), JS_NewString(ctx, o.level.c_str()), JS_NewStringLen(ctx, o.text.data(), o.text.size())};
      JSValue r = JS_Call(ctx, S.on_log, JS_UNDEFINED, 3, a);
      if (JS_IsException(r)) ok = false;
      JS_FreeValue(ctx, r);
      for (auto& v : a) JS_FreeValue(ctx, v);
      continue;
    }
    auto it = S.pending.find(o.id);
    if (it == S.pending.end()) continue;  // plugin closed meanwhile
    auto pd = it->second;
    S.pending.erase(it);
    if (o.ok && o.is_open && !o.real.empty() && o.real != o.plugin) {  // adopted id: rekey, or reject a duplicate
      std::lock_guard<std::mutex> rlk(S.mu);
      if (S.plugs.count(o.real)) { o.ok = false; o.text = "duplicate plugin id '" + o.real + "'"; }
      else { auto pl = S.plugs[o.plugin]; S.plugs.erase(o.plugin); S.plugs[o.real] = pl; }
    }
    JSValue v = o.ok ? (o.text == "null" && !o.is_open ? JS_NULL : JS_NewStringLen(ctx, o.text.data(), o.text.size())) : make_err(ctx, o.text);
    JSValue r = JS_Call(ctx, o.ok ? pd.res : pd.rej, JS_UNDEFINED, 1, &v);
    if (JS_IsException(r)) ok = false;
    JS_FreeValue(ctx, r); JS_FreeValue(ctx, v);
    JS_FreeValue(ctx, pd.res); JS_FreeValue(ctx, pd.rej);
    if (!o.ok && o.is_open) close_plug(ctx, o.plugin);
  }
  return ok;
}

void shutdown_plugin(JSContext* ctx) {
  std::vector<std::string> ids;
  for (auto& [id, p] : S.plugs) ids.push_back(id);
  for (auto& id : ids) close_plug(ctx, id);
  S.app = nullptr;
  for (auto& [id, pd] : S.pending) { JS_FreeValue(ctx, pd.res); JS_FreeValue(ctx, pd.rej); }
  S.pending.clear();
  JS_FreeValue(ctx, S.on_log);
  S.on_log = JS_UNDEFINED;
  { std::lock_guard<std::mutex> lk(S.mu); S.done.clear(); }
  if (S.curl) { curl_global_cleanup(); S.curl = false; }
}

}  // namespace mm
