const VERT_SRC = `#version 300 es
out vec2 vUv;
void main() {
    vec2 pos = vec2(
        gl_VertexID == 1 ? 3.0 : -1.0,
        gl_VertexID == 2 ? 3.0 : -1.0
    );
    vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
    gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 outColor;
void main() {
    outColor = vec4(texture(uTex, vUv).rgb, 1.0);
}
`;

function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
    }
    return shader;
}

function createWebGL2Presenter(offscreenCanvas) {
    let gl = null;
    try {
        gl = offscreenCanvas.getContext('webgl2', {
            alpha: false,
            depth: false,
            stencil: false,
            antialias: false,
            preserveDrawingBuffer: false,
            powerPreference: 'high-performance'
        });
    } catch (_) {
        gl = null;
    }
    if (!gl) return null;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return null;
    }

    const program = gl.createProgram();
    if (!program) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program);
        return null;
    }

    const vao = gl.createVertexArray();
    const tex = gl.createTexture();
    gl.bindVertexArray(vao);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    gl.useProgram(program);
    const texLoc = gl.getUniformLocation(program, 'uTex');
    if (texLoc !== null) gl.uniform1i(texLoc, 0);

    let staging = null;
    let texW = 0;
    let texH = 0;
    let destroyed = false;

    return {
        mode: 'webgl2',
        present(heapU8Buffer, ptr, w, h) {
            if (destroyed || w <= 0 || h <= 0 || !ptr) return false;
            const byteLen = w * h * 4;
            if (!staging || staging.byteLength < byteLen) {
                staging = new Uint8Array(byteLen);
            }
            const view = staging.subarray(0, byteLen);
            view.set(new Uint8Array(heapU8Buffer, ptr, byteLen));

            gl.viewport(0, 0, offscreenCanvas.width || w, offscreenCanvas.height || h);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            if (w !== texW || h !== texH) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, view);
                texW = w;
                texH = h;
            } else {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, view);
            }
            gl.bindVertexArray(vao);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            return true;
        },
        destroy() {
            if (destroyed) return;
            destroyed = true;
            staging = null;
            gl.deleteTexture(tex);
            gl.deleteVertexArray(vao);
            gl.deleteProgram(program);
        }
    };
}

function create2DPresenter(offscreenCanvas) {
    let ctx2d = null;
    try {
        ctx2d = offscreenCanvas.getContext('2d');
    } catch (_) {
        ctx2d = null;
    }
    if (!ctx2d) return null;

    let imgData = null;
    let imgW = 0;
    let imgH = 0;
    let destroyed = false;

    return {
        mode: '2d',
        present(heapU8Buffer, ptr, w, h) {
            if (destroyed || w <= 0 || h <= 0 || !ptr) return false;
            if (offscreenCanvas.width !== w || offscreenCanvas.height !== h) {
                offscreenCanvas.width = w;
                offscreenCanvas.height = h;
            }
            if (!imgData || imgW !== w || imgH !== h) {
                imgData = ctx2d.createImageData
                    ? ctx2d.createImageData(w, h)
                    : new ImageData(w, h);
                imgW = w;
                imgH = h;
            }
            const byteLen = w * h * 4;
            imgData.data.set(new Uint8Array(heapU8Buffer, ptr, byteLen));
            ctx2d.putImageData(imgData, 0, 0);
            return true;
        },
        destroy() {
            destroyed = true;
            imgData = null;
        }
    };
}

/**
 * Create a zero-allocation OffscreenCanvas presenter (WebGL2 textured quad with 2D fallback).
 */
export function createFramePresenter(offscreenCanvas) {
    if (!offscreenCanvas) return null;
    return createWebGL2Presenter(offscreenCanvas) || create2DPresenter(offscreenCanvas);
}

/**
 * Schedule host-loop ticks using a paced timer in dual-core mode (freeing worker event loop
 * for pthread _fd_pread mailboxes) or a MessageChannel micro-yield in single-core mode.
 */
export function createHostPumpScheduler({ isDualCore, onTick, intervalMs = 4 }) {
    let running = false;
    let timerId = null;
    let channel = null;

    if (!isDualCore && typeof MessageChannel === 'function') {
        channel = new MessageChannel();
        channel.port1.onmessage = () => {
            if (!running) return;
            onTick();
            if (running) scheduleNext();
        };
    }

    function scheduleNext() {
        if (!running) return;
        if (isDualCore || !channel) {
            timerId = setTimeout(() => {
                timerId = null;
                if (!running) return;
                onTick();
                if (running) scheduleNext();
            }, intervalMs);
        } else {
            channel.port2.postMessage(0);
        }
    }

    return {
        start() {
            if (running) return;
            running = true;
            scheduleNext();
        },
        stop() {
            running = false;
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
        },
        isRunning() {
            return running;
        }
    };
}
