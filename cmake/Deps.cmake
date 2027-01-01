# Pinned, hash-verified dependencies. Everything is downloaded into the build
# tree (MMPLAYER_DEPS_DIR); no binaries are ever committed.
#
# Outputs: DRAWGUI_ROOT (drawgui package incl. libdrawgui_js; find_package ready),
# MMPV_ROOT (libmmpv package).

set(MMPLAYER_DEPS_DIR "${CMAKE_BINARY_DIR}/deps" CACHE PATH "Download/extract cache for pinned deps")

set(DG_VER "0.6.6")
set(DG_TAG "v0.6.6")
set(MMPV_TAG "v0.1.5-pre1")

if(WIN32)
  set(DG_PKG "drawgui-${DG_VER}-windows-x64.zip")
  set(DG_SHA "e55d7a7725b29524648f85531453ac8f390e6c69f0e9115394e68b190d6b795c")
  set(MMPV_PKG "libmmpv-video-win-x86_64.zip")
  set(MMPV_SHA "a6048ddc417b1714c1d05e295507c2e0021fac0a8eb6c2392bd628313fd68e9d")
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  set(DG_PKG "drawgui-${DG_VER}-linux-x64.tar.gz")
  set(DG_SHA "3b3937f98df0af5cd841fb664a5aa2bcf4e3febd39010cd9286f0d9721590c93")
  set(MMPV_PKG "libmmpv-video-linux-x86_64.tar.gz")
  set(MMPV_SHA "de3d05aa50faede96f2e8fe0867c8d739a9c9443c0240c348543dd1b952c1f13")
else()
  message(FATAL_ERROR "mmplayer P1 supports Linux x64 and Windows x64 only")
endif()

# mmplayer_fetch(<name> <url> <sha256> <out_extract_dir>) - download (3 tries) + extract once.
function(mmplayer_fetch name url sha out_dir)
  file(MAKE_DIRECTORY "${MMPLAYER_DEPS_DIR}")
  get_filename_component(fname "${url}" NAME)
  set(archive "${MMPLAYER_DEPS_DIR}/${name}-${fname}")
  set(stamp "${out_dir}/.extracted")
  if(NOT EXISTS "${stamp}")
    set(ok FALSE)
    foreach(try RANGE 1 3)
      file(DOWNLOAD "${url}" "${archive}" EXPECTED_HASH SHA256=${sha} STATUS st TLS_VERIFY ON)
      list(GET st 0 code)
      if(code EQUAL 0)
        set(ok TRUE)
        break()
      endif()
      message(WARNING "download ${name} try ${try} failed: ${st}")
      file(REMOVE "${archive}")
    endforeach()
    if(NOT ok)
      message(FATAL_ERROR "could not download ${url} (sha256 ${sha})")
    endif()
    file(REMOVE_RECURSE "${out_dir}")
    file(MAKE_DIRECTORY "${out_dir}")
    file(ARCHIVE_EXTRACT INPUT "${archive}" DESTINATION "${out_dir}")
    file(WRITE "${stamp}" "${sha}\n")
  endif()
endfunction()

# Dev override (pins untouched): MMPLAYER_DRAWGUI_LOCAL=<install prefix of a local drawgui build>
# (cmake option or env var) skips the pinned drawgui download.
if(NOT MMPLAYER_DRAWGUI_LOCAL AND DEFINED ENV{MMPLAYER_DRAWGUI_LOCAL})
  set(MMPLAYER_DRAWGUI_LOCAL "$ENV{MMPLAYER_DRAWGUI_LOCAL}")
endif()
if(MMPLAYER_DRAWGUI_LOCAL)
  set(DRAWGUI_ROOT "${MMPLAYER_DRAWGUI_LOCAL}")
  # find_package(drawgui) prefers a cached drawgui_DIR over CMAKE_PREFIX_PATH; pin it to
  # the local prefix so a switch back to the package (or another prefix) can't be masked
  # by a stale entry from an earlier configure of this build tree.
  set(drawgui_DIR "${DRAWGUI_ROOT}/lib/cmake/drawgui" CACHE PATH "drawgui config dir (pinned to MMPLAYER_DRAWGUI_LOCAL)" FORCE)
  message(STATUS "mmplayer: using LOCAL drawgui ${DRAWGUI_ROOT}")
else()
# --- drawgui binary package (C ABI library + headers + cmake config) -----------
set(_dg_base "https://github.com/BBDXF/drawgui/releases/download/${DG_TAG}")
mmplayer_fetch(drawgui "${_dg_base}/${DG_PKG}" "${DG_SHA}" "${MMPLAYER_DEPS_DIR}/drawgui-pkg")
file(GLOB _dg_roots LIST_DIRECTORIES TRUE "${MMPLAYER_DEPS_DIR}/drawgui-pkg/*")
foreach(r ${_dg_roots})
  if(IS_DIRECTORY "${r}" AND EXISTS "${r}/include/drawgui/abi/drawgui.h")
    set(DRAWGUI_ROOT "${r}")
  endif()
endforeach()
if(NOT DRAWGUI_ROOT AND EXISTS "${MMPLAYER_DEPS_DIR}/drawgui-pkg/include/drawgui/abi/drawgui.h")
  set(DRAWGUI_ROOT "${MMPLAYER_DEPS_DIR}/drawgui-pkg")
endif()
if(NOT DRAWGUI_ROOT)
  message(FATAL_ERROR "drawgui package layout not recognised under ${MMPLAYER_DEPS_DIR}/drawgui-pkg")
endif()

endif()

# --- libmmpv (video profile: SW render + hardware decode for local video playback) -
mmplayer_fetch(libmmpv "https://github.com/BBDXF/libmmpv/releases/download/${MMPV_TAG}/${MMPV_PKG}"
  "${MMPV_SHA}" "${MMPLAYER_DEPS_DIR}/libmmpv")
file(GLOB _mp_roots LIST_DIRECTORIES TRUE "${MMPLAYER_DEPS_DIR}/libmmpv/*")
foreach(r ${_mp_roots})
  if(IS_DIRECTORY "${r}" AND EXISTS "${r}/include/mpv/client.h")
    set(MMPV_ROOT "${r}")
  endif()
endforeach()
if(NOT MMPV_ROOT AND EXISTS "${MMPLAYER_DEPS_DIR}/libmmpv/include/mpv/client.h")
  set(MMPV_ROOT "${MMPLAYER_DEPS_DIR}/libmmpv")
endif()
if(NOT MMPV_ROOT)
  message(FATAL_ERROR "libmmpv package layout not recognised")
endif()
