const DB_NAME = 'dolphin_ppc_jit_v1';
const DB_VERSION = 1;
const STORE_NAME = 'blocks';
const INDEX_GAME = 'by_game';
const COMPILE_BATCH_SIZE = 32;

function isQuotaError(err) {
    return Boolean(err && (err.name === 'QuotaExceededError' || err.code === 22));
}

function openJitDb(idb) {
    return new Promise((resolve, reject) => {
        try {
            const req = idb.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    store.createIndex(INDEX_GAME, 'gameId', { unique: false });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
        } catch (err) {
            reject(err);
        }
    });
}

function readRecordsForGame(db, gameId, maxBlocks) {
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const idx = store.index(INDEX_GAME);
            const query = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.only(gameId) : gameId;
            const req = idx.getAll(query, maxBlocks);
            req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
            req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
        } catch (err) {
            reject(err);
        }
    });
}

function writeBatchToDb(db, records) {
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            for (const rec of records) {
                store.put(rec);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
            tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        } catch (err) {
            reject(err);
        }
    });
}

/**
 * Load and pre-compile cached PowerPC WASM-JIT blocks for a game from IndexedDB.
 */
export async function loadJitCache(gameId, { maxBlocks = 8000, idb = globalThis.indexedDB } = {}) {
    const cache = new Map();
    if (!gameId || !idb) return cache;

    let db = null;
    try {
        db = await openJitDb(idb);
        const records = await readRecordsForGame(db, gameId, maxBlocks);
        for (let i = 0; i < records.length; i += COMPILE_BATCH_SIZE) {
            const batch = records.slice(i, i + COMPILE_BATCH_SIZE);
            await Promise.all(batch.map(async (rec) => {
                if (!rec || !rec.hash || !rec.bytes || !rec.bytes.byteLength) return;
                try {
                    const mod = await WebAssembly.compile(rec.bytes);
                    cache.set(rec.hash, mod);
                } catch (_) {
                    // Ignore corrupt cached block
                }
            }));
        }
    } catch (_) {
        // Gracefully return whatever valid blocks were compiled
    } finally {
        if (db && typeof db.close === 'function') {
            try { db.close(); } catch (_) {}
        }
    }
    return cache;
}

/**
 * Wire Dolphin's _dolphinJitCache across PThread workers and single-core mode,
 * broadcasting newly compiled modules and batch-persisting them to IndexedDB.
 */
export function attachJitCache(
    dolphinCore,
    cacheMap,
    gameId,
    { idb = globalThis.indexedDB, flushDelayMs = 500, workerSelf = globalThis } = {}
) {
    const cache = cacheMap instanceof Map ? cacheMap : new Map();
    dolphinCore._dolphinJitCache = cache;

    const hooked = new WeakSet();
    const liveWorkers = new Set();
    const knownHashes = new Set(cache.keys());
    const pendingWrites = new Map();
    let flushTimer = null;
    let idbDisabled = !gameId || !idb;
    let quotaWarned = false;
    let destroyed = false;
    let newCompileCount = 0;
    let persistedCount = 0;

    let dbPromise = null;
    function getDb() {
        if (idbDisabled) return Promise.resolve(null);
        if (!dbPromise) {
            dbPromise = openJitDb(idb).catch((err) => {
                if (isQuotaError(err) && !quotaWarned) {
                    quotaWarned = true;
                    console.warn('[jit_cache] IndexedDB quota exceeded; keeping in-memory JIT cache only');
                }
                idbDisabled = true;
                return null;
            });
        }
        return dbPromise;
    }

    async function flush() {
        if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
        if (idbDisabled || pendingWrites.size === 0) {
            pendingWrites.clear();
            return;
        }
        const batch = Array.from(pendingWrites.values());
        pendingWrites.clear();
        const db = await getDb();
        if (!db) return;
        try {
            await writeBatchToDb(db, batch);
            persistedCount += batch.length;
        } catch (err) {
            if (isQuotaError(err)) {
                idbDisabled = true;
                pendingWrites.clear();
                if (!quotaWarned) {
                    quotaWarned = true;
                    console.warn('[jit_cache] IndexedDB quota exceeded; keeping in-memory JIT cache only');
                }
            }
        }
    }

    function scheduleFlush() {
        if (idbDisabled || destroyed || flushTimer !== null) return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            void flush();
        }, flushDelayMs);
    }

    function persistBlock(hash, bytes) {
        if (idbDisabled || knownHashes.has(hash)) return;
        knownHashes.add(hash);
        const copy = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes);
        pendingWrites.set(hash, {
            key: `${gameId}:${hash}`,
            gameId,
            hash,
            bytes: copy
        });
        scheduleFlush();
    }

    function broadcastAdd(hash, mod, sourceWorker) {
        for (const w of liveWorkers) {
            if (w === sourceWorker) continue;
            try {
                w.postMessage({ type: 'dolphin-jit-cache-add', hash, module: mod });
            } catch (_) {
                // Worker may have terminated
            }
        }
    }

    function handleNewCompile(hash, bytes, sourceWorker) {
        if (destroyed || !hash || !bytes || !bytes.byteLength) return;
        newCompileCount++;
        persistBlock(hash, bytes);
        if (cache.has(hash)) return;

        WebAssembly.compile(bytes).then((mod) => {
            if (destroyed) return;
            if (!cache.has(hash)) {
                cache.set(hash, mod);
            }
            broadcastAdd(hash, mod, sourceWorker);
        }).catch(() => {});
    }

    function hookWorker(w) {
        if (!w || hooked.has(w)) return;
        hooked.add(w);
        liveWorkers.add(w);
        try {
            w.postMessage({ type: 'dolphin-jit-cache', cache });
        } catch (_) {}
        if (typeof w.addEventListener === 'function') {
            w.addEventListener('message', (ev) => {
                const d = ev?.data;
                if (d && d.type === 'dolphin-jit-new-compile') {
                    handleNewCompile(d.hash, d.bytes, w);
                }
            });
        }
    }

    const pthread = dolphinCore.PThread;
    let origAllocate = null;
    if (pthread) {
        for (const w of pthread.unusedWorkers || []) hookWorker(w);
        for (const w of pthread.runningWorkers || []) hookWorker(w);
        if (typeof pthread.allocateUnusedWorker === 'function') {
            origAllocate = pthread.allocateUnusedWorker;
            pthread.allocateUnusedWorker = function (...args) {
                const res = origAllocate.apply(this, args);
                const list = pthread.unusedWorkers || [];
                for (let i = 0; i < list.length; i++) {
                    hookWorker(list[i]);
                }
                return res;
            };
        }
    }

    let origPostMessage = null;
    if (workerSelf && typeof workerSelf.postMessage === 'function') {
        origPostMessage = workerSelf.postMessage;
        workerSelf.postMessage = function (msg, transfer) {
            if (msg && msg.type === 'dolphin-jit-new-compile') {
                handleNewCompile(msg.hash, msg.bytes, null);
                return;
            }
            return origPostMessage.call(this, msg, transfer);
        };
    }

    return {
        flush,
        destroy() {
            if (destroyed) return;
            const flushPromise = flush();
            destroyed = true;
            if (flushTimer !== null) {
                clearTimeout(flushTimer);
                flushTimer = null;
            }
            if (pthread && origAllocate) {
                pthread.allocateUnusedWorker = origAllocate;
                origAllocate = null;
            }
            if (workerSelf && origPostMessage) {
                workerSelf.postMessage = origPostMessage;
                origPostMessage = null;
            }
            void flushPromise.then(async () => {
                if (dbPromise) {
                    const db = await dbPromise;
                    if (db && typeof db.close === 'function') {
                        try { db.close(); } catch (_) {}
                    }
                }
            });
            liveWorkers.clear();
        },
        getStats() {
            return {
                cacheSize: cache.size,
                newCompileCount,
                persistedCount,
                pendingCount: pendingWrites.size,
                idbDisabled
            };
        }
    };
}
