// Charset detection + conversion for plugin http bodies (header-only: mod_plugin.cpp and the
// offline charset test both include it).
//
// curl hands the plugin layer raw bytes, and most CN video sites serve GBK / GB18030 / BIG5
// pages -- invalid UTF-8 bytes are unrecoverable once they cross into a JS string, so the
// conversion has to happen here. Detection order is browser-style (same idea as Go's
// x/net/html/charset used by the FongMi / xiaomu XBPQ implementations):
//   BOM > Content-Type charset > valid-UTF-8 passthrough > <meta charset> / <?xml encoding>
//   sniff (first 4 KB) > raw bytes (previous behaviour, as a last resort).
// Conversion: glibc iconv (POSIX) or MultiByteToWideChar (Win32). Unknown name or a failed
// conversion keeps the original bytes -- strict improvement over mojibake, never a regression.
#pragma once

#include <algorithm>
#include <cctype>
#include <initializer_list>
#include <string>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#else
#include <iconv.h>
#endif

namespace mmcharset {

inline std::string lower(std::string s) {
  for (char& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
  return s;
}

// Charset label -> an iconv / Win32 name we know; "" = nothing to convert (already UTF-8 /
// ASCII / empty). Unrecognised labels are passed through lower-cased: iconv tries them, and a
// failure just keeps the raw bytes.
inline std::string norm(const std::string& raw) {
  std::string s = lower(raw), flat;
  for (char c : s) if (std::isalnum(static_cast<unsigned char>(c))) flat += c;
  if (flat.empty() || flat == "utf8" || flat == "utf8us" || flat == "ascii" || flat == "usascii" ||
      flat == "ibm367" || flat == "cp367") return "";
  if (flat == "gbk" || flat == "cp936" || flat == "windows936" || flat == "ms936" || flat == "gb2312" ||
      flat == "csiso58gb231280" || flat == "euccn" || flat == "isoir58" || flat == "chinese") return "GBK";
  if (flat == "gb18030" || flat == "gb180302000" || flat == "gb180302005" || flat == "cp54936" ||
      flat == "windows54936") return "GB18030";
  if (flat == "big5" || flat == "big5hkscs" || flat == "cnbig5" || flat == "cp950" || flat == "ms950" ||
      flat == "csbig5" || flat == "big5fast") return "BIG5";
  if (flat == "euckr" || flat == "cp949" || flat == "windows949" || flat == "ms949" || flat == "korean" ||
      flat == "iso639cor2022kr") return "EUC-KR";
  if (flat == "shiftjis" || flat == "sjis" || flat == "cp932" || flat == "windows932" || flat == "ms932" ||
      flat == "csshiftjis" || flat == "windows31j" || flat == "mskanji" || flat == "jp") return "SHIFT_JIS";
  if (flat == "utf16le" || flat == "unicodefffe" || flat == "utf16lebe") return "UTF-16LE";
  if (flat == "utf16be" || flat == "unicodefeff") return "UTF-16BE";
  if (flat == "utf16" || flat == "unicodeff" || flat == "utf16u") return "UTF-16";
  if (flat == "utf32le") return "UTF-32LE";
  if (flat == "utf32be") return "UTF-32BE";
  return s;  // best effort: iconv knows more than this table (latin-1, etc.)
}

inline std::string bom_charset(const std::string& b) {
  if (b.size() >= 3 && (unsigned char)b[0] == 0xEF && (unsigned char)b[1] == 0xBB && (unsigned char)b[2] == 0xBF)
    return "";  // UTF-8 BOM: leave it in the string (plugins already strip U+FEFF; status quo)
  if (b.size() >= 2) {
    unsigned char a = (unsigned char)b[0], c = (unsigned char)b[1];
    if (a == 0xFF && c == 0xFE) return b.size() >= 4 && (unsigned char)b[2] == 0 && (unsigned char)b[3] == 0 ? "UTF-32LE" : "UTF-16LE";
    if (a == 0xFE && c == 0xFF) return b.size() >= 4 && (unsigned char)b[2] == 0 && (unsigned char)b[3] == 0 ? "UTF-32BE" : "UTF-16BE";
  }
  return "";
}

// "text/html; charset=GBK" -> "gbk"; "" when absent.
inline std::string ct_charset(const std::string& ct) {
  std::string s = lower(ct), f;
  size_t pos = s.find("charset");
  if (pos == std::string::npos) return "";
  pos += 7;
  while (pos < s.size() && (s[pos] == '=' || s[pos] == ' ' || s[pos] == '"' || s[pos] == '\'')) pos++;
  while (pos < s.size() && s[pos] != ';' && s[pos] != ' ' && s[pos] != '"' && s[pos] != '\'' && s[pos] != ',') f += s[pos++];
  return f;
}

// Strict UTF-8 validity (no overlongs, no surrogates, no truncated tails). An all-ASCII body is
// valid; GBK / Big5 text essentially never validates over any length, which is what makes this
// a safe "leave it alone" signal.
inline bool looks_utf8(const std::string& s) {
  size_t i = 0, n = s.size();
  while (i < n) {
    unsigned char c = (unsigned char)s[i];
    if (c < 0x80) { i++; continue; }
    size_t need;
    if (c >= 0xC2 && c <= 0xDF) need = 1;
    else if (c >= 0xE0 && c <= 0xEF) need = 2;
    else if (c >= 0xF0 && c <= 0xF4) need = 3;
    else return false;  // 0x80..0xC1 and 0xF5..0xFF never start a sequence
    if (i + need >= n) return false;  // truncated at the end (e.g. a body cut by the size cap)
    for (size_t k = 1; k <= need; k++) {
      unsigned char cc = (unsigned char)s[i + k];
      if (cc < 0x80 || cc > 0xBF) return false;
    }
    if (c == 0xE0 && (unsigned char)s[i + 1] < 0xA0) return false;          // overlong
    if (c == 0xED && (unsigned char)s[i + 1] > 0x9F) return false;          // surrogate
    if (c == 0xF0 && (unsigned char)s[i + 1] < 0x90) return false;          // overlong
    if (c == 0xF4 && (unsigned char)s[i + 1] > 0x8F) return false;          // > U+10FFFF
    i += need + 1;
  }
  return true;
}

// <meta ... charset=xxx> / <?xml ... encoding="xxx"> somewhere in the first 4 KB.
inline std::string sniff(const std::string& body) {
  std::string head = body.substr(0, std::min(body.size(), size_t(4096))), h = lower(head);
  for (const char* kw : {"charset", "encoding"}) {
    size_t klen = std::string(kw).size(), pos = 0;
    while ((pos = h.find(kw, pos)) != std::string::npos) {
      pos += klen;
      while (pos < h.size() && (h[pos] == '=' || h[pos] == ' ' || h[pos] == '"' || h[pos] == '\'')) pos++;
      std::string name;
      while (pos < h.size() && (std::isalnum((unsigned char)h[pos]) || h[pos] == '-' || h[pos] == '_')) name += h[pos++];
      if (!name.empty()) return name;
    }
  }
  return "";
}

// Convert `name`-encoded bytes to UTF-8; false when the name is unknown or conversion fails.
inline bool to_utf8(const std::string& name, const std::string& in, std::string* out) {
#ifdef _WIN32
  unsigned cp = 0;
  if (name == "GBK") cp = 936; else if (name == "GB18030") cp = 54936; else if (name == "BIG5") cp = 950;
  else if (name == "EUC-KR") cp = 949; else if (name == "SHIFT_JIS") cp = 932;
  else if (name == "UTF-16LE") cp = 1200; else if (name == "UTF-16BE") cp = 1201;
  else if (name == "UTF-32LE") cp = 12000; else if (name == "UTF-32BE") cp = 12001;
  else return false;
  int wn = MultiByteToWideChar(cp, 0, in.data(), static_cast<int>(in.size()), nullptr, 0);
  if (wn <= 0) return false;
  std::wstring w(static_cast<size_t>(wn), L'\0');
  MultiByteToWideChar(cp, 0, in.data(), static_cast<int>(in.size()), w.data(), wn);
  int un = WideCharToMultiByte(CP_UTF8, 0, w.data(), wn, nullptr, 0, nullptr, nullptr);
  if (un <= 0) return false;
  out->resize(static_cast<size_t>(un));
  WideCharToMultiByte(CP_UTF8, 0, w.data(), wn, out->data(), un, nullptr, nullptr);
#else
  iconv_t cd = iconv_open("UTF-8", name.c_str());
  if (cd == (iconv_t)-1) return false;
  size_t left = in.size(), ob_left = in.size() * 2 + 16;
  std::string o(ob_left, '\0');
  char* ib = const_cast<char*>(in.data());
  char* ob = &o[0];
  size_t rc = iconv(cd, &ib, &left, &ob, &ob_left);
  bool ok = rc != (size_t)-1 || left == 0;  // E2BIG with all input consumed is a success
  iconv_close(cd);
  if (!ok) return false;
  o.resize(static_cast<size_t>(ob - &o[0]));
  *out = std::move(o);
#endif
  // strip a BOM the conversion kept (UTF-16 / UTF-32 sources)
  if (out->size() >= 3 && (unsigned char)(*out)[0] == 0xEF && (unsigned char)(*out)[1] == 0xBB && (unsigned char)(*out)[2] == 0xBF)
    out->erase(0, 3);
  return true;
}

// Pipeline used by the plugin http layer: convert *body to UTF-8 when needed and return the
// source charset actually applied ("" = body handed to JS unchanged). `requested` is the
// plugin's explicit opts.encoding ('' / "auto" = detect).
inline std::string decode_body(const std::string& content_type, std::string* body, const std::string& requested) {
  std::string conv, from;
  std::string req = lower(requested);
  if (!req.empty() && req != "auto") {  // explicit option wins (its own fallback: detect below)
    from = norm(req);
    if (!from.empty() && to_utf8(from, *body, &conv)) { body->swap(conv); return from; }
  }
  from = bom_charset(*body);
  if (from.empty()) from = ct_charset(content_type);
  // No signal -- or a lying "utf-8/ascii" Content-Type over bytes that are not UTF-8 (some CN
  // sites do this): fall back to sniffing the head.
  if (!looks_utf8(*body) && (from.empty() || norm(from).empty())) from = sniff(*body);
  from = norm(from);
  if (from.empty()) return "";
  if (to_utf8(from, *body, &conv)) { body->swap(conv); return from; }
  return "";  // unknown / failed: keep the raw bytes (previous behaviour)
}

}  // namespace mmcharset