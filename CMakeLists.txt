cmake_minimum_required(VERSION 3.20)
project(mmplayer VERSION 1.6.2 LANGUAGES C CXX)
if(WIN32)
  enable_language(RC)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_C_STANDARD 11)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
foreach(cfg DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
  set(CMAKE_RUNTIME_OUTPUT_DIRECTORY_${cfg} "${CMAKE_BINARY_DIR}/bin")
endforeach()

include(cmake/Deps.cmake)

list(PREPEND CMAKE_PREFIX_PATH "${DRAWGUI_ROOT}")

# TS types come from the drawgui package; write app/tsconfig.paths.json (gitignored) for tsc / VS Code.
set(_dgt "${DRAWGUI_ROOT}/share/drawgui/types")
file(WRITE "${CMAKE_CURRENT_SOURCE_DIR}/app/tsconfig.paths.json"
"{\"compilerOptions\":{\"paths\":{\"drawgui\":[\"${_dgt}/drawgui.d.ts\"],\"drawgui/jsx-runtime\":[\"${_dgt}/jsx-runtime.d.ts\"],\"drawgui/jsx\":[\"${_dgt}/jsx-runtime.d.ts\"],\"drawgui/reactive\":[\"${_dgt}/reactive.d.ts\"],\"dg\":[\"${_dgt}/dg.d.ts\"]}}}\n")
# app/version.ts (gitignored): project VERSION (+ optional suffix, e.g. -DMMPLAYER_VERSION_SUFFIX=-rc1 or env MMPLAYER_VERSION_SUFFIX / git tag in CI)
if(NOT MMPLAYER_VERSION_SUFFIX AND DEFINED ENV{MMPLAYER_VERSION_SUFFIX})
  set(MMPLAYER_VERSION_SUFFIX "$ENV{MMPLAYER_VERSION_SUFFIX}")
endif()
configure_file(app/version.ts.in "${CMAKE_CURRENT_SOURCE_DIR}/app/version.ts" @ONLY)
find_package(drawgui CONFIG REQUIRED COMPONENTS js)
# The GL texture video path (mod_mpv's "gl" render backend) needs drawgui ABI 0.47:
# dg_node_set_image_gl_texture() / dg_window_gl_info() / dg_gl_get_proc_address().
file(STRINGS "${DRAWGUI_ROOT}/include/drawgui/abi/drawgui.h" _dg_abi_line REGEX "^#define DG_ABI_VERSION_MINOR [0-9]")
string(REGEX REPLACE "^#define DG_ABI_VERSION_MINOR ([0-9]+).*$" "\\1" MMPLAYER_DG_ABI_MINOR "${_dg_abi_line}")
if(NOT MMPLAYER_DG_ABI_MINOR MATCHES "^[0-9]+$")
  message(FATAL_ERROR "cannot parse DG_ABI_VERSION_MINOR from ${DRAWGUI_ROOT}/include/drawgui/abi/drawgui.h")
endif()
if(MMPLAYER_DG_ABI_MINOR LESS 47)
  message(FATAL_ERROR "drawgui ABI 0.${MMPLAYER_DG_ABI_MINOR} < 0.47 (GL texture video path needs dg_node_set_image_gl_texture et al.) - install a newer drawgui, e.g. MMPLAYER_DRAWGUI_LOCAL=<prefix> with ABI >= 0.47")
endif()
message(STATUS "mmplayer: drawgui ABI 0.${MMPLAYER_DG_ABI_MINOR} (>= 0.47)")
find_package(CURL REQUIRED)
if(UNIX)
  # libdrawgui.so links SDL3 privately, but the Linux linker still wants to resolve it
  find_package(SDL3 CONFIG REQUIRED)
endif()
find_package(Threads REQUIRED)

# --- host: main over drawgui::js (libdrawgui_js: QuickJS + dg bindings); mpv/http/sys registered on its engine ------------------------------------------------------------------------------
add_executable(mmplayer
  src/main.cpp src/mod_mpv.cpp src/mod_http.cpp src/mod_sys.cpp src/mod_tags.cpp src/mod_media.cpp src/mod_plugin.cpp src/plugin_crypto.cpp src/net_proxy.cpp)
target_include_directories(mmplayer PRIVATE src "${MMPV_ROOT}/include")
target_link_libraries(mmplayer PRIVATE drawgui::js CURL::libcurl Threads::Threads ${CMAKE_DL_LIBS})
if(UNIX)
  target_link_libraries(mmplayer PRIVATE SDL3::SDL3)
endif()
if(WIN32)
  target_link_libraries(mmplayer PRIVATE runtimeobject shell32 winhttp)
  # GUI subsystem (no console window); keep plain `int main` via the CRT's mainCRTStartup. main() re-attaches the parent console.
  if(MSVC)
    target_link_options(mmplayer PRIVATE /SUBSYSTEM:WINDOWS /ENTRY:mainCRTStartup)
  else()
    target_link_options(mmplayer PRIVATE -mwindows)
  endif()
  # exe icon + version info
  set(MMPLAYER_ICO_PATH "${CMAKE_SOURCE_DIR}/assets/mmplayer.ico")
  configure_file(src/mmplayer.rc.in "${CMAKE_BINARY_DIR}/mmplayer.rc" @ONLY)
  target_sources(mmplayer PRIVATE "${CMAKE_BINARY_DIR}/mmplayer.rc")
endif()
if(MSVC)
  target_compile_options(mmplayer PRIVATE /W3 /utf-8 /permissive-)
  target_compile_definitions(mmplayer PRIVATE _CRT_SECURE_NO_WARNINGS NOMINMAX)
else()
  target_compile_options(mmplayer PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()
set_target_properties(mmplayer PROPERTIES LINKER_LANGUAGE CXX)

# runtime files next to the exe: libmpv (dlopen'ed), drawgui/SDL3 DLLs on Windows, JS app
if(WIN32)
  file(GLOB _rt "${DRAWGUI_ROOT}/bin/*.dll" "${DRAWGUI_ROOT}/lib/*.dll" "${MMPV_ROOT}/bin/*.dll")
else()
  file(GLOB _rt "${MMPV_ROOT}/lib/libmpv.so*")
endif()
foreach(f ${_rt})
  add_custom_command(TARGET mmplayer POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${f}" "$<TARGET_FILE_DIR:mmplayer>")
endforeach()
# bundled themes next to the exe: themes/<name>/{theme.json,user.css} (the settings page lists them; see docs/theming.md)
add_custom_target(mmplayer_themes ALL
  COMMAND ${CMAKE_COMMAND} -E copy_directory "${CMAKE_SOURCE_DIR}/themes" "${CMAKE_BINARY_DIR}/bin/themes")
add_dependencies(mmplayer mmplayer_themes)
# JS app (+ manifest) as bytecode, embedded into the exe; theme/icons come from drawgui's builtin pack
drawgui_add_pack(mmplayer DIR "${CMAKE_SOURCE_DIR}/app" BYTECODE EMBED EXTERNAL mpv http sys tags media plugin)

