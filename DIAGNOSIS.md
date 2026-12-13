# DolphinStream — Architecture Diagnosis & Optimization Report

## 1. Executive Summary

The multi-gigabyte out-of-core **VFS streaming layer** (`externals/vfs-streamer` + Go HTTP 206 range server + C11 VFS arena) works as designed (`98.5%` cache hit ratio, ~140 ms cumulative futex wait on boot). The performance and rendering failures came from the **WebAssembly Dolphin core** (`cores/dolphin/dolphin-core-upstream.{js,wasm}`) and its JS host integration (`web/emu_worker.js`, `web/worker_b.js`, `web/index.html`):

* **Upstream Core Provenance:** `cores/dolphin/dolphin-core-upstream.js` matches `dougchansan/wasm-dolphin` byte-for-byte (`266,970` bytes, `provenance/dolphin-core-abi-v1.json`).
* **Why `ppsspp-stream` was smooth while `dolphin-stream` stalled:** PSP's GPU maps cleanly onto Emscripten's direct **WebGL2/GLES2** calls at 60 FPS, and its 333 MHz MIPS CPU is light to emulate in WASM. By contrast, GameCube/Wii's `GX` GPU (8-stage TEV combiners, EFB render-target copies, reverse-Z depth, dual-source & logic-op blending) requires desktop GL features absent from WebGL2, and browser `W^X` forbids native PowerPC→x86/ARM JIT compilation.
* **Upstream Playable Ceiling (Even With Full Upstream JS Wiring):**
  * **Recommended upstream path (`video=software`, software-hybrid):** Rasterizes every 3D pixel on CPU inside WASM. Upstream's own desktop Chrome benchmarks (`docs/software-raster-profiling.md`, `docs/current-status.md`) measure only **12.8–13.8 unique visual FPS** (78–80% stale frame reuse) in 3D *Super Smash Bros. Melee* combat, and Wii / *Mario Kart Wii* is not a supported target.
  * **Experimental upstream WebGPU path (`video=wgpu`):** Requires a **617 KB** JS command-ring replay engine (`src/upstream-discio-worker.js` + ~12 `src/wgpu-*.js` modules in `dougchansan/wasm-dolphin`) and still measures only **39–53% game speed / 20–21 presentation FPS** on *Melee* with active 3D depth/viewport/seam bugs (`docs/RENDERER-ARCHITECTURE.md`, `docs/current-status.md`).

---

## 2. Root Causes Identified

### Root Cause 1 — Orphaned `"WebGPU-Real"` Command-Ring Producer (Eliminated)
* `dolphin-core-upstream.wasm` (15.17 MB, 12,699 functions) imports **zero** WebGPU rendering functions (`wgpuQueueSubmit`, `wgpuDeviceCreateRenderPipeline`, `wgpuRenderPassEncoderDraw` are all absent).
* Instead, `WebGPU::WebGPUGfx` runs `glslang` (GLSL → SPIR-V) and Rust `Naga` (SPIR-V → WGSL) inside WASM, serializes 23 binary `CmdRecord` opcodes into a shared-memory ring (`WebGPU::WebGPUCommandStream`, 78 functions / ~227 KB), and posts `{ type: "webgpu-cmd-ring", headerPtr, slotsPtr, capacity, uploadPtr, uploadSize, protocolVersion: 3, headerWords: 7 }`.
* `dolphin-stream` never implemented the matching JS ring consumer; `web/index.html` silently dropped `"webgpu-cmd-ring"` and `"webgpu-show-image"`. As a result, `WaitForRingSpace` blocked on `_do_futex_wait` for 500 ms timeouts (observed **1,033 ms max frame stalls**) and dropped draws.

### Root Cause 2 — Dormant `"OGL"` (WebGL2) Backend Gate
* `SetVideoBackend` also accepts `"OGL"` (113 `OGL::*` functions + `_emscripten_gl*` imports + `dolphinOglWorkerWebGl`).
* A 10-second live Chromium 158 (Vulkan ANGLE) sanity gate on `ssbm` (`_SetCpuThread(0)`, `dolphinOglWorkerWebGl: true`, `dolphinOglReadbackPresent: false`, `_SetXfbFastPaths(0)`, `dolphinOglTestClear: true`) confirmed:
  * WebGL2 context creation succeeded (`[ogl] worker-mode: WebGL2 context created directly`, `640x480`).
  * However, Dolphin logged missing capabilities and missing shader assets:
    * `Missing OGL Extensions: DualSourceBlend PrimitiveRestart EarlyZ PinnedMemory ShaderCache BaseVertex BufferStorage MSAA SSAA GSInstancing ClipControl CopyImageSubData DepthClamp`
    * `Post-processing shader not found: /dolphin-sys/Shaders/default_pre_post_process.glsl`
    * `Not enough system memory for custom resources.`
  * Canvas output remained a flat clear color with no rendered game geometry (`_SetCpuThread(1)` stalls presentation; `dolphinOglReadbackPresent: true` deadlocks synchronous `glReadPixels`). Therefore `"OGL"` is not exposed in the UI.

### Root Cause 3 — JS Runtime Choke Points Around Dual-Core Software Rendering
1. **Unpaced 20,000 Hz `MessageChannel` spin loop** in `web/emu_worker.js` starved Emscripten pthread `_fd_pread` mailbox proxies (`proxyToMainThread`) during Dual-Core mode (`_SetCpuThread(1)`).
2. **1.2–1.6 MB/frame GC & CPU blit** in `web/emu_worker.js`: `new Uint8ClampedArray(...).slice()` + `new ImageData()` + `ctx2d.putImageData()`, plus resizing `offscreenCanvas.width/height` on resolution changes.
3. **Unwired PowerPC WASM-JIT cache (`0%` reuse):** `DolphinWeb_CachedInterpreterCompileWasmBlock` checks `Module._dolphinJitCache` (`Map<string, WebAssembly.Module>`) and emits `dolphin-jit-new-compile`, while pthreads listen for `dolphin-jit-cache` and `dolphin-jit-cache-add`. `Module._dolphinJitCache` was `undefined`.
4. **500/sec OPFS `QuotaExceededError` storm:** `WorkerBCore.writeBlockToOPFS` (inside `externals/vfs-streamer`) threw on every 2 ms `runPass()` when OPFS quota was exhausted/restricted, without clearing `opfsHandle`.
5. **Fixed WASM memory & thread pool:** `dolphin-core-upstream.js` hardcodes `pthreadPoolSize = 16` and `INITIAL_MEMORY = 1610612736` (1.5 GiB `SharedArrayBuffer`), separate from `vfs.wasm`'s 64 MB `SharedArrayBuffer`. SIMD128 (`0xfd`) is already enabled in `dolphin-core-upstream.wasm`.

---

## 3. Optimizations Shipped on `perf/gpu-jit-optimization`

1. **Single-shot OPFS Quota Guard ([web/worker_b.js](file:///home/nedjmo/dolphin-stream/web/worker_b.js)):** Wrapped `opfsHandle` before passing it to `WorkerBCore` (keeping `externals/vfs-streamer/` untouched). On `QuotaExceededError`, immediately disables `core.opfsEnabled` / `core.opfsHandle`, closes the handle, logs **once**, and switches to `stream-only` mode.
2. **Persistent IndexedDB PowerPC WASM-JIT Cache ([web/jit_cache.mjs](file:///home/nedjmo/dolphin-stream/web/jit_cache.mjs)):** Loads and pre-compiles cached blocks from IndexedDB (`dolphin_ppc_jit_v1`) in parallel with core startup, attaches `Module._dolphinJitCache` across all `PThread` workers (including dynamically allocated workers) and single-core `postMessage`, broadcasts `dolphin-jit-cache-add` to sibling pthreads, and batch-persists new blocks with a 500 ms debounce and quota guard.
3. **Zero-Allocation WebGL2 Textured-Quad Presenter & Paced Host Loop ([web/fast_presenter.mjs](file:///home/nedjmo/dolphin-stream/web/fast_presenter.mjs)):** Uploads RGBA frames via a single lazily-grown non-shared `Uint8Array` staging buffer (`SharedArrayBuffer`-safe, `texImage2D` only on dimension change, `texSubImage2D` otherwise, fullscreen triangle with `LINEAR` filtering and Y-flip, automatic 2D fallback) without thrashing `offscreenCanvas.width/height`. Paces the dual-core host pump at `4 ms` (`setTimeout`) so `emu_worker` services pthread disc reads and audio without starvation.
4. **UI & Worker Cleanup ([web/emu_worker.js](file:///home/nedjmo/dolphin-stream/web/emu_worker.js), [web/index.html](file:///home/nedjmo/dolphin-stream/web/index.html)):** Removed the broken `"WebGPU-Real"` toggle and dead `navigator.gpu` path; defaults cleanly to `Dual-Core WebGL2` (`_SetCpuThread(1)`, `_SetFastSoftwareRaster(3)`).

---

## 4. Live Chromium 158 Verification Results

| Metric / Check | Before (`fix/audit-fixes`) | After (`perf/gpu-jit-optimization`) |
| :--- | :--- | :--- |
| **Broken `"WebGPU-Real"` backend** | 70.9 FPS w/ **1,033 ms max stall**, 500 ms futex timeouts, orphaned ring | Removed from UI/worker |
| **OPFS `QuotaExceededError` behavior** | Uncaught throw every 2 ms (~500/sec) | **1 warning**, clean switch to `stream-only` |
| **PowerPC WASM-JIT Cache (`ssbm` warm boot)** | `0` cached blocks (`_dolphinJitCache` undefined) | **`3,728` blocks** hydrated & shared across pthreads |
| **Frame Presentation (`ssbm`)** | CPU `slice()` + `ImageData` + `putImageData` | Zero-alloc `Dual-Core WebGL2` blit, **0 WebGL errors**, verified visual output |
| **`mkwii` VFS Streaming** | — | `98.5%` (131/133) cache hit ratio, `140.7 ms` VFS futex wait |

---

## 5. C++ Source-Level Roadmap (For Rebuilding `dolphin-core`)

Since upstream Dolphin C++ sources are not in this repository, JS-layer optimizations are near their ceiling. A C++ rebuild of `wasm-dolphin` should target:
1. **Hardware WebGL2 / WebGPU Presenter:** Either fix Dolphin's `OGL` backend for WebGL2 (bundle `/dolphin-sys/Shaders/*`, gate desktop-only GL extensions, fix `SurfaceInfo` / FBO swapchain) or integrate Emscripten `emdawnwebgpu` / complete the `WebGPUCommandStream` ring consumer.
2. **Async UberShaders & EFB Texture-Only Defaults:** Eliminate synchronous shader compilation hitches and EFB CPU readbacks where possible.
3. **Direct `VfsBlobReader` Linking:** Link `src/disc_io/vfs_blob_reader.cpp` directly into the Dolphin WASM build instead of routing disc reads through Emscripten JS `FS.registerDevice` + `proxyToMainThread`.
4. **Memory & Thread Tuning:** Lower `INITIAL_MEMORY` (from fixed 1.5 GiB) and `pthreadPoolSize` (from 16) to reduce `SharedArrayBuffer` pressure on 4 GB / mobile browsers.
