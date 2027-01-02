# Pinned, hash-verified dependencies. Everything is downloaded into the build
# tree (MMPLAYER_DEPS_DIR); no binaries are ever committed.
#
# Outputs: DRAWGUI_ROOT (drawgui package incl. libdrawgui_js; find_package ready),
# MMPV_ROOT (libmmpv package).

set(MMPLAYER_DEPS_DIR "${CMAKE_BINARY_DIR}/deps" CACHE PATH "Download/extract cache for pinned deps")

set(DG_VER "0.6.8-pre1")
set(DG_TAG "v0.6.8-pre1")
set(MMPV_TAG "v0.1.5")

if(WIN32)
  set(DG_PKG "drawgui-${DG_VER}-windows-x64.zip")
  set(DG_SHA "3f15c84862f0fd5f240347e7bac67bb81bd4aca1dc01136e3df47157d5ee14ae")
  set(MMPV_PKG "libmmpv-video-win-x86_64.zip")
  set(MMPV_SHA "0b1d4a27308529c76ce622852f06a2e77a1c663f0ed046f1c01b8c8090de9dd3")
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  set(DG_PKG "drawgui-${DG_VER}-linux-x64.tar.gz")
  set(DG_SHA "6ce966efceeef3303bdd667df5c1a5f7f3a6892789acf30a2dbebc257266a638")
  set(MMPV_PKG "libmmpv-video-linux-x86_64.tar.gz")
  set(MMPV_SHA "4c26997b6fb8b41a8f201025d5918267a560fa7dfe7ee5e915bcf2ed948f36f5")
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
