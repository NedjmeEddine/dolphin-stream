import createVfsModule from './vfs.js';
import createDolphinCore from './cores/dolphin/dolphin-core-upstream.js';
import { loadJitCache, attachJitCache } from './jit_cache.mjs';
import { createFramePresenter, createHostPumpScheduler } from './fast_presenter.mjs';

const SCRATCH_CAP = 4 * 1024 * 1024; // 4 MiB reusable read buffer
let portB = null;
let offscreenCanvas = null;
let framePresenter = null;
let jitCacheHandle = null;
let pumpScheduler = null;
let currentGameId = '';
let discPlatform = '';
let vfsModule = null;
let vfsMemory = null;
let ctxPtr = 0;
let scratchBufPtr = 0;
let discSize = 0;
let dolphinCore = null;
let isRunning = false;
let lastCoreFrame = -1;
let lastAudioTime = 0;
let totalVfsWaitMs = 0;
let totalCpuTimeMs = 0;
let totalDiscBytesRead = 0;
let lastReadEndTimestamp = 0;
let lastMetricsReportTime = 0;

function cPath(mod, str) {
    const bytes = new TextEncoder().encode(str + '\0');
    const ptr = mod._malloc(bytes.length);
    mod.HEAPU8.set(bytes, ptr);
    return ptr;
}

self.onmessage = async (e) => {
    const msg = e.data || {};
    const type = msg.type;

    if (type === 'PORT') {
        portB = msg.port;
        currentGameId = msg.gameId || '';
        discPlatform = msg.platform || '';
        offscreenCanvas = msg.canvas || null;
        setupPortB();
        return;
    }

    if (type === 'INPUT' && dolphinCore) {
        if (dolphinCore._SetInputMask) {
            dolphinCore._SetInputMask(msg.mask || 0);
        }
        dolphinCore._SetInputState(
            msg.mask || 0,
            msg.stickX ?? 128,
            msg.stickY ?? 128,
            msg.cStickX ?? 128,
            msg.cStickY ?? 128,
            msg.triggerLeft || 0,
            msg.triggerRight || 0,
            msg.analogA || 0,
            msg.analogB || 0,
            msg.generation || 0
        );
        return;
    }

    if (type === 'STOP') {
        isRunning = false;
        if (pumpScheduler) {
            pumpScheduler.stop();
            pumpScheduler = null;
        }
        if (jitCacheHandle) {
            jitCacheHandle.destroy();
            jitCacheHandle = null;
        }
        if (framePresenter) {
            framePresenter.destroy();
            framePresenter = null;
        }
        if (dolphinCore) {
            try { dolphinCore._StopCore(); } catch (_) {}
            try { dolphinCore.PThread?.terminateAllThreads?.(); } catch (_) {}
        }
        self.postMessage({ type: 'STOPPED' });
        return;
    }
};

function setupPortB() {
    portB.onmessage = async (e) => {
        const { type, manifestHeaderBytes, effectivePoolMB, arenaBytes } = e.data || {};
        if (type === 'GEOMETRY') {
            let arenaReady = false;
            try {
                const arenaPages = Math.ceil(arenaBytes / 65536);
                const initialPages = 1024 + arenaPages;
                const maximumPages = Math.min(65536, initialPages + 4096);

                try {
                    vfsMemory = new WebAssembly.Memory({
                        initial: initialPages,
                        maximum: maximumPages,
                        shared: true
                    });
                } catch (memErr) {
                    portB.postMessage({ type: 'RETRY_SMALLER_POOL', reason: memErr.message });
                    return;
                }

                vfsModule = await createVfsModule({ wasmMemory: vfsMemory });

                const arenaPtr = vfsModule._aligned_alloc(65536, arenaBytes);
                if (!arenaPtr) {
                    portB.postMessage({ type: 'BOOT_ERROR', reason: 'aligned_alloc failed' });
                    return;
                }

                const hdrPtr = vfsModule._malloc(32);
                new Uint8Array(vfsMemory.buffer, hdrPtr, 32).set(manifestHeaderBytes);

                const ctxSize = vfsModule._vfs_client_ctx_size ? Number(vfsModule._vfs_client_ctx_size()) : 64;
                ctxPtr = vfsModule._malloc(ctxSize);
                const rc = vfsModule._vfs_init_arena(ctxPtr, arenaPtr, hdrPtr);
                vfsModule._free(hdrPtr);

                if (rc !== 0) {
                    portB.postMessage({ type: 'BOOT_ERROR', reason: `vfs_init_arena failed: ${rc}` });
                    return;
                }

                scratchBufPtr = vfsModule._malloc(SCRATCH_CAP);

                // Extract disc total byte size directly from manifest header (offset 0x08)
                const dv = new DataView(manifestHeaderBytes.buffer, manifestHeaderBytes.byteOffset, 32);
                discSize = Number(dv.getBigUint64(8, true));

                portB.postMessage({
                    type: 'ARENA_READY',
                    wasmMemory: vfsMemory,
                    arenaOffset: arenaPtr
                });
                arenaReady = true;

                // Start persistent JIT cache hydration in parallel with WASM instantiation
                const jitCachePromise = loadJitCache(currentGameId);
                framePresenter = createFramePresenter(offscreenCanvas);

                // Initialize Dolphin Core
                dolphinCore = await createDolphinCore({
                    locateFile: (p) => `./cores/dolphin/${p}`,
                    // Read during Core::Init (inside _BootDisc), overwriting earlier _SetFastSoftwareRaster calls.
                    // Mode 1 (2x2 blocks) preserves crisp text while keeping the fast XFB encode path.
                    dolphinFastSoftwareRaster: 1,
                    print: (text) => console.log('[Dolphin]', text),
                    printErr: (text) => console.warn('[Dolphin Err]', text)
                });

                const jitCacheMap = await jitCachePromise;
                jitCacheHandle = attachJitCache(dolphinCore, jitCacheMap, currentGameId);

                // Register virtual disc device in Dolphin Emscripten FS
                dolphinCore.FS.mkdir('/vfs');
                const dev = dolphinCore.FS.makedev(64, 0);
                dolphinCore.FS.registerDevice(dev, {
                    open: (stream) => { stream.seekable = true; },
                    read: (stream, buffer, offset, length, position) => {
                        if (length === 0) return 0;
                        const readStart = performance.now();
                        if (lastReadEndTimestamp > 0) {
                            totalCpuTimeMs += (readStart - lastReadEndTimestamp);
                        }

                        let totalRead = 0;
                        while (totalRead < length) {
                            const chunkLen = Math.min(length - totalRead, SCRATCH_CAP);
                            const t0 = performance.now();
                            const n = Number(vfsModule._vfs_read_sync(ctxPtr, BigInt(position + totalRead), scratchBufPtr, chunkLen));
                            totalVfsWaitMs += (performance.now() - t0);
                            if (n < 0) {
                                if (n === -2) self.postMessage({ type: 'BUILD_ROTATED' });
                                throw new dolphinCore.FS.ErrnoError(5); // EIO
                            }
                            if (n === 0) break;
                            const slice = new Uint8Array(vfsMemory.buffer, scratchBufPtr, n);
                            buffer.set(slice, offset + totalRead);
                            totalRead += n;
                            if (n < chunkLen) break;
                        }

                        lastReadEndTimestamp = performance.now();
                        totalDiscBytesRead += totalRead;

                        if (lastReadEndTimestamp - lastMetricsReportTime >= 2000) {
                            lastMetricsReportTime = lastReadEndTimestamp;
                            console.log(`[VFS-TIMING] Disc: ${(totalDiscBytesRead / (1024 * 1024)).toFixed(2)} MB | VFS Futex Wait: ${totalVfsWaitMs.toFixed(1)} ms | CPU/Decompress Time: ${totalCpuTimeMs.toFixed(1)} ms`);
                        }

                        return totalRead;
                    },
                    llseek: (stream, offset, whence) => {
                        let dest = offset;
                        if (whence === 1) dest += stream.position;
                        else if (whence === 2) dest += discSize;
                        if (dest < 0) throw new dolphinCore.FS.ErrnoError(28);
                        return dest;
                    }
                });

                // Peek magic bytes to determine whether this is an RVZ container or raw ISO
                const magicRead = Number(vfsModule._vfs_read_sync(ctxPtr, 0n, scratchBufPtr, 4));
                if (magicRead < 4) {
                    if (magicRead === -2) self.postMessage({ type: 'BUILD_ROTATED' });
                    throw new Error(`Failed to read disc header (${magicRead})`);
                }
                const magicSlice = new Uint8Array(vfsMemory.buffer, scratchBufPtr, 4);
                const isRvz = (magicSlice[0] === 0x52 && magicSlice[1] === 0x56 && magicSlice[2] === 0x5A && magicSlice[3] === 0x01);
                const fileName = isRvz ? '/vfs/game.rvz' : '/vfs/game.iso';
                console.log(`[emu_worker] Detected disc format: ${isRvz ? 'RVZ' : 'GCM/ISO'} -> mounting ${fileName}`);

                const node = dolphinCore.FS.mkdev(fileName, 0o666, dev);
                node.usedBytes = discSize;

                // Emscripten character devices default st_size to 0 in getattr.
                // Dolphin's WIARVZFileReader verifies that m_file.GetSize() matches wia_file_size in the header.
                // Override node_ops.getattr on this node so fstat returns the exact virtual disc size.
                const origGetattr = node.node_ops.getattr;
                node.node_ops = Object.assign({}, node.node_ops, {
                    getattr: (n) => {
                        const attr = origGetattr(n);
                        attr.size = node.usedBytes;
                        return attr;
                    }
                });

                // Run Dual-Core (1) Software Rasterizer so PowerPC CPU and rasterizer run in parallel pthreads
                dolphinCore._SetCpuThread(1);
                const backendPtr = cPath(dolphinCore, 'Software Renderer');
                dolphinCore._SetVideoBackend(backendPtr);
                dolphinCore._free(backendPtr);

                // Enable WASM JIT tiering on PowerPC CPU core before initialization
                if (dolphinCore._SetPpcWasmJitEnabled) dolphinCore._SetPpcWasmJitEnabled(1);

                // Dynamic CPU Clock: 1.0x native for GameCube (486 MHz), 0.75x for Wii (729 MHz)
                let isGameCube = discPlatform ? (discPlatform === 'gamecube') : false;
                if (!discPlatform) {
                    if (!isRvz && Number(vfsModule._vfs_read_sync(ctxPtr, 0x18n, scratchBufPtr, 8)) === 8) {
                        const mDv = new DataView(vfsMemory.buffer, scratchBufPtr, 8);
                        isGameCube = (mDv.getUint32(0, false) !== 0x5D1C9EA3 && mDv.getUint32(4, false) === 0xC2339F3D);
                    } else {
                        isGameCube = (currentGameId === 'ssbm' || discSize <= 2000000000);
                    }
                }
                if (dolphinCore._SetCpuOverclock) dolphinCore._SetCpuOverclock(isGameCube ? 1.0 : 0.75);
                if (dolphinCore._SetEmulationSpeed) dolphinCore._SetEmulationSpeed(1.0);
                if (dolphinCore._SetXfbFastPaths) dolphinCore._SetXfbFastPaths(3);
                if (dolphinCore._SetSoftwareTevHotCaseMode) dolphinCore._SetSoftwareTevHotCaseMode(1);
                // Core defaults s_presentation_scale to 0.5; 1.0 restores native resolution and enables identity XFB decode.
                if (dolphinCore._SetPresentationScale) dolphinCore._SetPresentationScale(1.0);

                dolphinCore._CoreInit();

                const discPathPtr = cPath(dolphinCore, fileName);
                const bootRc = dolphinCore._BootDisc(discPathPtr);
                dolphinCore._free(discPathPtr);

                const coreTitle = dolphinCore.UTF8ToString(dolphinCore._GetCoreTitle());
                const coreStatus = dolphinCore.UTF8ToString(dolphinCore._GetCoreStatus());
                const videoStats = dolphinCore._GetVideoStats
                    ? dolphinCore.UTF8ToString(dolphinCore._GetVideoStats())
                    : '';
                const fastswMatch = videoStats.match(/fastsw:(\d+)/);
                const fastSoftwareRaster = fastswMatch ? Number(fastswMatch[1]) : null;
                const backendLabel = framePresenter
                    ? (framePresenter.mode === 'webgl2' ? 'Dual-Core WebGL2' : 'Dual-Core 2D')
                    : 'Dual-Core Software';
                console.log(`[emu_worker] Boot result: rc=${bootRc} title="${coreTitle}" status="${coreStatus}" backend="${backendLabel}" fastsw=${fastSoftwareRaster} jitCache=${jitCacheMap.size}`);

                self.postMessage({
                    type: 'EMU_BOOTED',
                    ok: bootRc === 1,
                    title: coreTitle,
                    status: coreStatus,
                    discSize,
                    backend: backendLabel,
                    fastSoftwareRaster
                });

                if (bootRc === 1) {
                    isRunning = true;
                    pumpScheduler = createHostPumpScheduler({
                        isDualCore: true,
                        onTick: pumpEmuLoop,
                        intervalMs: 4
                    });
                    pumpScheduler.start();
                }
            } catch (err) {
                console.error('[emu_worker] Initialization failed:', err);
                if (!arenaReady) {
                    portB.postMessage({ type: 'BOOT_ERROR', reason: err.message });
                } else {
                    self.postMessage({ type: 'EMU_BOOTED', ok: false, title: '', status: err.message, discSize });
                }
            }
        }
    };
}

function pumpEmuLoop() {
    if (!isRunning || !dolphinCore) return;

    try {
        dolphinCore._PumpHostJobs();

        // Render frame whenever Dolphin has rendered a new frame
        const currentFrame = dolphinCore._GetFrame ? dolphinCore._GetFrame() : 0;
        if (currentFrame !== lastCoreFrame) {
            lastCoreFrame = currentFrame;
            const w = dolphinCore._FrameWidth ? dolphinCore._FrameWidth() : 0;
            const h = dolphinCore._FrameHeight ? dolphinCore._FrameHeight() : 0;
            const ptr = dolphinCore._FrameBuffer ? dolphinCore._FrameBuffer() : 0;

            if (w > 0 && h > 0 && ptr) {
                if (framePresenter) {
                    if (framePresenter.present(dolphinCore.HEAPU8.buffer, ptr, w, h)) {
                        self.postMessage({ type: 'EMU_FRAME_DRAWN', width: w, height: h, frame: currentFrame });
                    }
                } else {
                    const frameBytes = new Uint8Array(dolphinCore.HEAPU8.buffer, ptr, w * h * 4).slice();
                    self.postMessage(
                        { type: 'EMU_FRAME', width: w, height: h, buffer: frameBytes.buffer, frame: currentFrame },
                        [frameBytes.buffer]
                    );
                }
            }
        }

        const now = performance.now();
        if (lastAudioTime === 0) {
            lastAudioTime = now;
        } else if (now - lastAudioTime >= 20) {
            const elapsedMs = Math.min(now - lastAudioTime, 80);
            lastAudioTime = now;
            const sampleRate = dolphinCore._AudioSampleRate ? (dolphinCore._AudioSampleRate() || 48000) : 48000;
            const audioCap = dolphinCore._AudioBufferFrames ? dolphinCore._AudioBufferFrames() : 2048;
            const targetFrames = Math.min(audioCap, Math.max(256, Math.round((elapsedMs * sampleRate) / 1000)));
            const mixed = dolphinCore._MixAudio(targetFrames);
            if (mixed > 0) {
                const aPtr = dolphinCore._AudioBuffer();
                const pcm = new Int16Array(dolphinCore.HEAPU8.buffer, aPtr, mixed * 2).slice();
                self.postMessage(
                    { type: 'EMU_AUDIO', pcm: pcm.buffer, frames: mixed, rate: sampleRate },
                    [pcm.buffer]
                );
            }
        }
    } catch (loopErr) {
        console.warn('[emu_worker] Frame loop warning:', loopErr);
    }
}
