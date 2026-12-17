import test from 'node:test';
import assert from 'node:assert/strict';
import { loadJitCache, attachJitCache } from './jit_cache.mjs';

const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function createMockIndexedDB({ failQuotaOnWrite = false } = {}) {
    const stores = new Map();

    function makeReq(executor) {
        const req = { result: undefined, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => executor(req));
        return req;
    }

    return {
        open(name) {
            return makeReq((req) => {
                let dbMap = stores.get(name);
                const isNew = !dbMap;
                if (!dbMap) {
                    dbMap = new Map();
                    stores.set(name, dbMap);
                }
                const db = {
                    objectStoreNames: { contains: (s) => s === 'blocks' && !isNew },
                    createObjectStore() {
                        return { createIndex() {} };
                    },
                    transaction() {
                        const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
                        const ops = [];
                        queueMicrotask(() => {
                            if (failQuotaOnWrite && ops.some((o) => o.type === 'put')) {
                                const err = new Error('Quota exceeded');
                                err.name = 'QuotaExceededError';
                                tx.error = err;
                                tx.onerror?.();
                                return;
                            }
                            for (const op of ops) {
                                if (op.type === 'put') dbMap.set(op.rec.key, op.rec);
                            }
                            tx.oncomplete?.();
                        });
                        return {
                            get error() { return tx.error; },
                            set oncomplete(fn) { tx.oncomplete = fn; },
                            set onerror(fn) { tx.onerror = fn; },
                            set onabort(fn) { tx.onabort = fn; },
                            objectStore() {
                                return {
                                    put(rec) { ops.push({ type: 'put', rec }); },
                                    index() {
                                        return {
                                            getAll(gameId, maxBlocks) {
                                                return makeReq((getReq) => {
                                                    const all = [];
                                                    for (const rec of dbMap.values()) {
                                                        if (rec.gameId === gameId) {
                                                            all.push(rec);
                                                            if (all.length >= maxBlocks) break;
                                                        }
                                                    }
                                                    getReq.result = all;
                                                    getReq.onsuccess?.();
                                                });
                                            }
                                        };
                                    }
                                };
                            }
                        };
                    },
                    close() {}
                };
                req.result = db;
                if (isNew) req.onupgradeneeded?.();
                req.onsuccess?.();
            });
        }
    };
}

function createMockWorker() {
    const listeners = [];
    const posted = [];
    return {
        posted,
        postMessage(msg) { posted.push(msg); },
        addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
        emitMessage(data) { for (const fn of listeners) fn({ data }); }
    };
}

test('loadJitCache returns empty Map when idb is null or fails', async () => {
    const m1 = await loadJitCache('ssbm', { idb: null });
    assert.equal(m1.size, 0);

    const brokenIdb = { open() { throw new Error('security error'); } };
    const m2 = await loadJitCache('ssbm', { idb: brokenIdb });
    assert.equal(m2.size, 0);
});

test('attachJitCache hooks PThread workers, persists without rebroadcasting, respects maxBlocks, and rehydrates', async () => {
    const idb = createMockIndexedDB();
    const w1 = createMockWorker();
    const w2 = createMockWorker();
    const w3 = createMockWorker();
    const dolphinCore = {
        PThread: {
            unusedWorkers: [w1],
            runningWorkers: [w2],
            allocateUnusedWorker() {
                this.unusedWorkers.push(w3);
            }
        }
    };

    const mockSelfPosted = [];
    const mockSelf = { postMessage: (msg) => mockSelfPosted.push(msg) };
    const cache = new Map();
    const handle = attachJitCache(dolphinCore, cache, 'ssbm', { idb, flushDelayMs: 10, maxBlocks: 2, workerSelf: mockSelf });

    assert.equal(dolphinCore._dolphinJitCache, cache);
    assert.equal(w1.posted[0].type, 'dolphin-jit-cache');
    assert.equal(w2.posted[0].type, 'dolphin-jit-cache');

    // Dynamically allocated worker gets initial cache too
    dolphinCore.PThread.allocateUnusedWorker();
    assert.equal(w3.posted[0].type, 'dolphin-jit-cache');

    // Worker 1 emits new compiled block -> persisted to IDB without rebroadcasting or recompiling in emu_worker
    w1.emitMessage({ type: 'dolphin-jit-new-compile', hash: 'blk_a', bytes: MINIMAL_WASM });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(w1.posted.length, 1, 'sender worker must not receive echo');
    assert.equal(w2.posted.length, 1, 'non-CPU sibling pthreads must not receive dolphin-jit-cache-add storms');
    assert.equal(w3.posted.length, 1, 'dynamically allocated pthreads must not receive runtime broadcasts');

    // Single-core workerSelf.postMessage intercepts dolphin-jit-new-compile without leaking
    mockSelf.postMessage({ type: 'dolphin-jit-new-compile', hash: 'blk_b', bytes: MINIMAL_WASM });
    // Third block exceeds maxBlocks=2 and must not be queued for persistence
    mockSelf.postMessage({ type: 'dolphin-jit-new-compile', hash: 'blk_c', bytes: MINIMAL_WASM });
    mockSelf.postMessage({ type: 'EMU_BOOTED', ok: true });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(mockSelfPosted.length, 1);
    assert.equal(mockSelfPosted[0].type, 'EMU_BOOTED');

    await handle.flush();
    assert.equal(handle.getStats().persistedCount, 2);
    handle.destroy();

    // Warm boot from same IDB hydrates both compiled WebAssembly.Modules
    const warmCache = await loadJitCache('ssbm', { idb });
    assert.equal(warmCache.size, 2);
    assert.ok(warmCache.get('blk_a') instanceof WebAssembly.Module);
    assert.ok(warmCache.get('blk_b') instanceof WebAssembly.Module);
    assert.equal(warmCache.has('blk_c'), false);
});

test('attachJitCache stops IDB writes cleanly on QuotaExceededError', async () => {
    const idb = createMockIndexedDB({ failQuotaOnWrite: true });
    const w1 = createMockWorker();
    const dolphinCore = { PThread: { unusedWorkers: [w1], runningWorkers: [] } };
    const cache = new Map();
    const handle = attachJitCache(dolphinCore, cache, 'ssbm', { idb, flushDelayMs: 5, workerSelf: null });

    w1.emitMessage({ type: 'dolphin-jit-new-compile', hash: 'blk_q', bytes: MINIMAL_WASM });
    await new Promise((r) => setTimeout(r, 25));
    await handle.flush();

    assert.equal(handle.getStats().idbDisabled, true);
    assert.equal(handle.getStats().newCompileCount, 1);
    handle.destroy();
});
