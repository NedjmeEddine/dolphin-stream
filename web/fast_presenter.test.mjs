import test from 'node:test';
import assert from 'node:assert/strict';
import { createFramePresenter, createHostPumpScheduler } from './fast_presenter.mjs';

function createMockWebGL2Context() {
    const calls = [];
    const uploadedBuffers = [];
    const gl = {
        VERTEX_SHADER: 0x8B31,
        FRAGMENT_SHADER: 0x8B30,
        COMPILE_STATUS: 0x8B81,
        LINK_STATUS: 0x8B82,
        TEXTURE_2D: 0x0DE1,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        LINEAR: 0x2601,
        CLAMP_TO_EDGE: 0x812F,
        UNPACK_ALIGNMENT: 0x0CF5,
        RGBA8: 0x8058,
        RGBA: 0x1908,
        UNSIGNED_BYTE: 0x1401,
        TRIANGLES: 0x0004,
        createShader: (t) => ({ type: t }),
        shaderSource: () => {},
        compileShader: () => {},
        getShaderParameter: () => true,
        deleteShader: () => {},
        createProgram: () => ({ id: 'prog' }),
        attachShader: () => {},
        linkProgram: () => {},
        getProgramParameter: () => true,
        deleteProgram: (p) => calls.push(['deleteProgram', p]),
        createVertexArray: () => ({ id: 'vao' }),
        deleteVertexArray: (v) => calls.push(['deleteVertexArray', v]),
        createTexture: () => ({ id: 'tex' }),
        deleteTexture: (t) => calls.push(['deleteTexture', t]),
        bindVertexArray: () => {},
        bindTexture: () => {},
        texParameteri: () => {},
        pixelStorei: () => {},
        useProgram: () => {},
        getUniformLocation: () => 0,
        uniform1i: () => {},
        viewport: (...args) => calls.push(['viewport', ...args]),
        texImage2D: (_t, _l, _if, w, h, _b, _f, _ty, data) => {
            calls.push(['texImage2D', w, h]);
            uploadedBuffers.push(data.buffer);
        },
        texSubImage2D: (_t, _l, _x, _y, w, h, _f, _ty, data) => {
            calls.push(['texSubImage2D', w, h]);
            uploadedBuffers.push(data.buffer);
        },
        drawArrays: (mode, first, count) => calls.push(['drawArrays', mode, first, count])
    };
    return { gl, calls, uploadedBuffers };
}

test('createFramePresenter uses WebGL2, reuses staging buffer from SharedArrayBuffer, and avoids canvas resize', () => {
    const { gl, calls, uploadedBuffers } = createMockWebGL2Context();
    const canvas = {
        width: 640,
        height: 480,
        getContext: (type) => (type === 'webgl2' ? gl : null)
    };

    const presenter = createFramePresenter(canvas);
    assert.equal(presenter.mode, 'webgl2');

    const sab = new SharedArrayBuffer(4096);
    const heap = new Uint8Array(sab);
    heap.set([10, 20, 30, 255, 40, 50, 60, 255], 64);

    // Frame 1: 2x2 -> texImage2D
    presenter.present(sab, 64, 2, 2);
    // Frame 2: 2x2 -> texSubImage2D, same staging ArrayBuffer reused
    presenter.present(sab, 64, 2, 2);
    // Frame 3: 4x4 -> texImage2D (dimension changed, canvas.width/height untouched)
    presenter.present(sab, 64, 4, 4);

    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 480);
    assert.deepEqual(
        calls.filter((c) => c[0] === 'texImage2D' || c[0] === 'texSubImage2D'),
        [['texImage2D', 2, 2], ['texSubImage2D', 2, 2], ['texImage2D', 4, 4]]
    );
    assert.equal(uploadedBuffers[0], uploadedBuffers[1], 'staging ArrayBuffer must be reused across frames');
    assert.equal(uploadedBuffers[0] instanceof SharedArrayBuffer, false, 'staging buffer must be non-shared');

    presenter.destroy();
    assert.ok(calls.some((c) => c[0] === 'deleteTexture'));
    assert.ok(calls.some((c) => c[0] === 'deleteProgram'));
});

test('createFramePresenter falls back to 2D and reuses ImageData for same dimensions', () => {
    const createdImageData = [];
    const putCalls = [];
    const ctx2d = {
        createImageData(w, h) {
            const img = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            createdImageData.push(img);
            return img;
        },
        putImageData(img, x, y) {
            putCalls.push([img, x, y]);
        }
    };
    const canvas = {
        width: 100,
        height: 100,
        getContext: (type) => (type === '2d' ? ctx2d : null)
    };

    const presenter = createFramePresenter(canvas);
    assert.equal(presenter.mode, '2d');

    const sab = new SharedArrayBuffer(256);
    new Uint8Array(sab).set([1, 2, 3, 255], 16);

    presenter.present(sab, 16, 2, 2);
    presenter.present(sab, 16, 2, 2);
    assert.equal(createdImageData.length, 1, 'ImageData must be reused for identical dimensions');
    assert.equal(putCalls.length, 2);
    assert.equal(createdImageData[0].data[0], 1);
    presenter.destroy();
});

test('createHostPumpScheduler paces dual-core ticks and stops cleanly', async () => {
    let ticks = 0;
    const sched = createHostPumpScheduler({
        isDualCore: true,
        intervalMs: 4,
        onTick: () => { ticks++; }
    });
    sched.start();
    assert.equal(sched.isRunning(), true);
    await new Promise((r) => setTimeout(r, 30));
    sched.stop();
    const afterStop = ticks;
    assert.ok(afterStop >= 2 && afterStop <= 10, `expected paced ticks, got ${afterStop}`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ticks, afterStop, 'no ticks may fire after stop()');
});
