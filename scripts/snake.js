import * as wgpu from "/scripts/webgpu/utils.js";
const canvas = document.querySelector("#gpu-canvas");
const gpu = await wgpu.getWebGPU(canvas);
const pixelReadback = wgpu.makePixelReadback(gpu);
let pixelCaptureRequest = null;
const BOARD_SIZE_X = 20;
const BOARD_SIZE_Y = 30;
let generation = 0;
let playing = false;
let needsReset = false;
const SIMULATE_TIME_STEP = 100;
let time_to_next_simulation_step = SIMULATE_TIME_STEP;
let lastStepTime = performance.now();
const WORKGROUP_SIZE = 64;
const workgroupCount = Math.ceil(BOARD_SIZE_X * BOARD_SIZE_Y / WORKGROUP_SIZE);
const renderSource = `
@group(0) @binding(0) var<uniform> dims : vec2u;
@group(0) @binding(1) var<storage> board: array<u32>;
@group(0) @binding(2) var<storage> lerpedPositions: array<vec2f>;
@group(0) @binding(3) var<uniform> scale : vec2f;

struct VertexIn {
    @builtin(vertex_index)      vertIdx: u32,
    @builtin(instance_index)    instIdx: u32,
};

struct VertexOut {
    @builtin(position)              pos     : vec4f,
    @location(0) @interpolate(flat) instIdx : u32,
};

@vertex
fn vertexMain(in: VertexIn) -> VertexOut {
    let positions = ${wgpu.quadVertexPositions};
    let rawPos = positions[in.vertIdx];
    let cellPos = lerpedPositions[in.instIdx];

    // World space: board units, origin at board center. "scale" (computed in
    // JS from canvas size + however much margin we want) maps that to clip space.
    let worldPos = rawPos + cellPos + vec2f(0.5) - vec2f(dims) * 0.5;
    let pos = worldPos * scale;

    let occupied = (board[in.instIdx] & (1 << 2)) != 0;
    let z = select(0.5, 0.0, occupied);

    var out: VertexOut;
    out.pos = vec4f(pos, z, 1.0);
    out.instIdx = in.instIdx;
    return out;
}

@fragment
fn fragmentMain(in: VertexOut) -> @location(0) vec4f {
    if (board[in.instIdx] == 0) {
        discard;
        return vec4f(0.0);
    } else if ((board[in.instIdx] & (1 << 2)) != 0) {
        return vec4f(0.35, 0.72, 0.45, 1.0);
    } else {
        return vec4f(0.90, 0.60, 0.25, 1.0);
    }
}
`;
const lerpSource = `
@group(0) @binding(0) var<uniform> dims  : vec2u;
@group(0) @binding(1) var<uniform> lerpT : f32;

@group(1) @binding(0) var<storage>             board           : array<u32>;
@group(1) @binding(1) var<storage, read_write> lerpedPositions : array<vec2f>;

const SNAKE = 1 << 2;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn computeMain(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= arrayLength(&board)) {
        return;
    }

    let rowIdx = gid.x / dims.x;
    let colIdx = gid.x % dims.x;
    let cellPos = vec2f(f32(colIdx), f32(rowIdx));

    var motion = vec2f(0.0, 0.0);
    let cell = board[gid.x];
    if ((cell & SNAKE) != 0) {
        let dirBits = cell & 3u;
        if      (dirBits == 0u) { motion = vec2f(1.0, 0.0); }
        else if (dirBits == 1u) { motion = vec2f(-1.0, 0.0); }
        else if (dirBits == 2u) { motion = vec2f(0.0, 1.0); }
        else if (dirBits == 3u) { motion = vec2f(0.0, -1.0); }
    }

    lerpedPositions[gid.x] = cellPos + motion * lerpT;
}
`;
// Velocity flags:
// 00: +x
// 01: -x
// 10: +y
// 11: -y
const HEAD_X_IDX = 0;
const HEAD_Y_IDX = 1;
const TAIL_X_IDX = 2;
const TAIL_Y_IDX = 3;
const DEAD_IDX = 4;
const WIN_IDX = 5;
const SEED_IDX = 6;
const FOOD_X_IDX = 7;
const FOOD_Y_IDX = 8;
const NUM_STATE_FIELDS = 9;
const copySource = `
@group(0) @binding(0) var<storage>             board_in  : array<u32>;
@group(0) @binding(1) var<storage, read_write> board_out : array<u32>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn computeMain(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= arrayLength(&board_in)) {
        return;
    }
    board_out[gid.x] = board_in[gid.x];
}
`;
const computeSource = `
@group(0) @binding(0) var<storage, read_write>  state: array<u32>;
@group(0) @binding(1) var<uniform>              dims    : vec2i;
@group(0) @binding(2) var<uniform>              dir     : vec2i;

@group(1) @binding(0) var<storage>             board_in  : array<u32>;
@group(1) @binding(1) var<storage, read_write> board_out : array<u32>;

const X     = 1 << 0;
const Y     = 1 << 1;
const SNAKE = 1 << 2;
const FOOD  = 1 << 3;

fn pcgHash(seed: i32) -> i32 {
    var state = u32(seed) * 747796405u + 2891336453u;
    var word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    let res = (word >> 22u) ^ word;
    return i32(res);
}

@compute @workgroup_size(${WORKGROUP_SIZE})
fn computeMain(@builtin(global_invocation_id) gid: vec3u) {
    let head = vec2i( i32(state[${HEAD_X_IDX}]), i32(state[${HEAD_Y_IDX}]) );
    let tail = vec2i( i32(state[${TAIL_X_IDX}]), i32(state[${TAIL_Y_IDX}]) );

    let next_head = head + dir;
    if (next_head.x >= dims.x || next_head.y >= dims.y || next_head.x < 0 || next_head.y < 0) {
        state[${DEAD_IDX}] = 1;
        return;
    }

    let next_head_idx = next_head.y * dims.x + next_head.x;
    if ((board_in[next_head_idx] & SNAKE) != 0) {
        state[${DEAD_IDX}] = 1;
        return;
    }

    // We aren't dead once we got here
    state[${HEAD_X_IDX}] = u32(next_head.x);
    state[${HEAD_Y_IDX}] = u32(next_head.y);

    let head_idx = head.y * dims.x + head.x;
    let tail_idx = tail.y * dims.x + tail.x;

    var dirBits = 0u;
    if (dir.x == 1) {
        dirBits = 0u;
    } else if (dir.x == -1) {
        dirBits = 1u;
    } else if (dir.y == 1) {
        dirBits = 2u;
    } else if (dir.y == -1) {
        dirBits = 3u;
    }
    if (gid.x == 0) {
        board_out[head_idx] = SNAKE | dirBits;
        board_out[next_head_idx] = SNAKE | dirBits;
    }

    if ((board_in[next_head_idx] & FOOD) != 0) {
        // Don't 0 tail, move food
        if (gid.x == 0) {
            let n = dims.x * dims.y;
            var candidate = pcgHash(i32(state[${SEED_IDX}]));
            for (var i = 0; i < 16; i = i + 1) {
                let idx = u32(candidate) % u32(n);
                if (board_out[idx] == 0) {
                    board_out[idx] = FOOD;
                    return;
                }
                candidate = pcgHash(candidate + i);
            }

            // Absolute fallback
            for (var i = 0; i < n; i = i + 1) {
                if (board_out[i] == 0) {
                    board_out[i] = FOOD;
                    return;
                }
            }
            state[${WIN_IDX}] = 1;
            return;
        }
    } else if (gid.x == 0) {
        let tailDir = board_out[tail_idx] & 3u;
        board_out[tail_idx] = 0u;

        var newTail = tail;
        if (tailDir == 0u) { newTail.x = newTail.x + 1; }
        else if (tailDir == 1u) { newTail.x = newTail.x - 1; }
        else if (tailDir == 2u) { newTail.y = newTail.y + 1; }
        else if (tailDir == 3u) { newTail.y = newTail.y - 1; }

        state[${TAIL_X_IDX}] = u32(newTail.x);
        state[${TAIL_Y_IDX}] = u32(newTail.y);
    }
}
`;
const { bindGroupLayouts: copyBGLayouts } = await wgpu.reflectShader(gpu, copySource);
const { bindGroupLayouts: computeBGLayouts } = await wgpu.reflectShader(gpu, computeSource);
const { bindGroupLayouts: renderBGLayouts } = await wgpu.reflectShader(gpu, renderSource);
const { bindGroupLayouts: lerpBGLayouts } = await wgpu.reflectShader(gpu, lerpSource);
const stateArray = new Uint32Array(NUM_STATE_FIELDS);
const stateBuffer = wgpu.makeReadableStorageBuffer(gpu, "signals readback", stateArray.byteLength);
const readbackBuffer = wgpu.makeMappedBuffer(gpu, "signals mapped", stateArray.byteLength);
const dimsArray = new Uint32Array([BOARD_SIZE_X, BOARD_SIZE_Y]);
const dimsBuffer = wgpu.makeUniformBuffer(gpu, "Board Dims", dimsArray.byteLength);
gpu.device.queue.writeBuffer(dimsBuffer, 0, dimsArray);
// Fraction of the canvas's shorter-fit axis the board actually occupies —
// < 1 leaves gutters (top/bottom here, since we fit by height) for UI later.
const BOARD_FIT = 0.85;
const canvasAspect = canvas.width / canvas.height;
const scaleY = (2 / BOARD_SIZE_Y) * BOARD_FIT;
const scaleX = scaleY / canvasAspect;
const scaleArray = new Float32Array([scaleX, scaleY]);
const scaleBuffer = wgpu.makeUniformBuffer(gpu, "Board Scale", scaleArray.byteLength);
gpu.device.queue.writeBuffer(scaleBuffer, 0, scaleArray);
// Same board rectangle in actual canvas pixels, for the background's viewport.
const boardPixelWidth = BOARD_SIZE_X * scaleX * (canvas.width / 2);
const boardPixelHeight = BOARD_SIZE_Y * scaleY * (canvas.height / 2);
const boardViewport = {
    x: (canvas.width - boardPixelWidth) / 2,
    y: (canvas.height - boardPixelHeight) / 2,
    width: boardPixelWidth,
    height: boardPixelHeight,
};
const background = await wgpu.shadertoyMake(gpu, "background", ``, `fn mainImage(uv: vec2f) -> vec4f {
        let col = u32(uv.x * ${BOARD_SIZE_X}.0);
        let row = u32(uv.y * ${BOARD_SIZE_Y}.0);
        let parity = (row + col) & 1u;
        if (parity == 0u) {
            return vec4f(0.08, 0.09, 0.12, 1.0);
        } else {
            return vec4f(0.11, 0.12, 0.16, 1.0);
        }
    }`, []);
const dirArray = new Int32Array([1, 0]);
const dirBuffer = wgpu.makeUniformBuffer(gpu, "Dir", dirArray.byteLength);
gpu.device.queue.writeBuffer(dirBuffer, 0, dirArray);
const SNAKE = 1 << 2;
const FOOD = 1 << 3;
const CELL_BYTES = 4;
const boardByteLength = BOARD_SIZE_X * BOARD_SIZE_Y * CELL_BYTES;
const boardBuffers = [
    wgpu.makeReadableStorageBuffer(gpu, "board", boardByteLength),
    wgpu.makeReadableStorageBuffer(gpu, "board", boardByteLength)
];
const lerpTArray = new Float32Array(1);
const lerpTBuffer = wgpu.makeUniformBuffer(gpu, "Lerp T", lerpTArray.byteLength);
const lerpedPositionsByteLength = BOARD_SIZE_X * BOARD_SIZE_Y * 8; // vec2f per cell
const lerpedPositionsBuffer = wgpu.makeReadableStorageBuffer(gpu, "Lerped Positions", lerpedPositionsByteLength);
function writeCell(index, value) {
    gpu.device.queue.writeBuffer(boardBuffers[0], index * CELL_BYTES, new Uint32Array([value]));
}
function resetGame() {
    const newFoodX = Math.floor(Math.random() * BOARD_SIZE_X);
    const newFoodY = Math.floor(Math.random() * BOARD_SIZE_Y);
    let newHeadX = Math.floor(BOARD_SIZE_X / 4) + Math.floor(Math.random() * (BOARD_SIZE_X - 2 * Math.floor(BOARD_SIZE_X / 4)));
    let newHeadY = Math.floor(BOARD_SIZE_Y / 4) + Math.floor(Math.random() * (BOARD_SIZE_Y - 2 * Math.floor(BOARD_SIZE_Y / 4)));
    while (newHeadX == newFoodX && newHeadY == newFoodY) {
        newHeadX = Math.floor(BOARD_SIZE_X / 4) + Math.floor(Math.random() * (BOARD_SIZE_X - 2 * Math.floor(BOARD_SIZE_X / 4)));
        newHeadY = Math.floor(BOARD_SIZE_Y / 4) + Math.floor(Math.random() * (BOARD_SIZE_Y - 2 * Math.floor(BOARD_SIZE_Y / 4)));
    }
    stateArray[HEAD_X_IDX] = newHeadX;
    stateArray[HEAD_Y_IDX] = newHeadY;
    stateArray[TAIL_X_IDX] = newHeadX;
    stateArray[TAIL_Y_IDX] = newHeadY;
    stateArray[FOOD_X_IDX] = newFoodX;
    stateArray[FOOD_Y_IDX] = newFoodY;
    stateArray[DEAD_IDX] = 0;
    stateArray[WIN_IDX] = 0;
    stateArray[SEED_IDX] = Math.floor(Math.random() * 2 ** 31);
    gpu.device.queue.writeBuffer(stateBuffer, 0, stateArray);
    const enc = gpu.device.createCommandEncoder();
    enc.clearBuffer(boardBuffers[0]);
    enc.clearBuffer(boardBuffers[1]);
    gpu.device.queue.submit([enc.finish()]);
    writeCell(newHeadY * BOARD_SIZE_X + newHeadX, SNAKE);
    writeCell(newFoodY * BOARD_SIZE_X + newFoodX, FOOD);
    dirArray[0] = 1;
    dirArray[1] = 0;
    gpu.device.queue.writeBuffer(dirBuffer, 0, dirArray);
    generation = 0;
    time_to_next_simulation_step = SIMULATE_TIME_STEP;
    lastStepTime = performance.now();
}
resetGame();
const renderBGs = [
    gpu.device.createBindGroup({
        label: "render bind group 0",
        layout: renderBGLayouts[0],
        entries: [
            { binding: 0, resource: { buffer: dimsBuffer } },
            { binding: 1, resource: { buffer: boardBuffers[0] } },
            { binding: 2, resource: { buffer: lerpedPositionsBuffer } },
            { binding: 3, resource: { buffer: scaleBuffer } },
        ],
    }),
    gpu.device.createBindGroup({
        label: "render bind group 1",
        layout: renderBGLayouts[0],
        entries: [
            { binding: 0, resource: { buffer: dimsBuffer } },
            { binding: 1, resource: { buffer: boardBuffers[1] } },
            { binding: 2, resource: { buffer: lerpedPositionsBuffer } },
            { binding: 3, resource: { buffer: scaleBuffer } },
        ],
    })
];
const lerpStaticBG = gpu.device.createBindGroup({
    label: "lerp static bind group",
    layout: lerpBGLayouts[0],
    entries: [
        { binding: 0, resource: { buffer: dimsBuffer } },
        { binding: 1, resource: { buffer: lerpTBuffer } },
    ],
});
const lerpBoardBGs = [
    gpu.device.createBindGroup({
        label: "lerp board bind group 0",
        layout: lerpBGLayouts[1],
        entries: [
            { binding: 0, resource: { buffer: boardBuffers[0] } },
            { binding: 1, resource: { buffer: lerpedPositionsBuffer } },
        ],
    }),
    gpu.device.createBindGroup({
        label: "lerp board bind group 1",
        layout: lerpBGLayouts[1],
        entries: [
            { binding: 0, resource: { buffer: boardBuffers[1] } },
            { binding: 1, resource: { buffer: lerpedPositionsBuffer } },
        ],
    }),
];
const simStateBG = gpu.device.createBindGroup({
    label: "sim state bind group",
    layout: computeBGLayouts[0],
    entries: [
        { binding: 0, resource: { buffer: stateBuffer } },
        { binding: 1, resource: { buffer: dimsBuffer } },
        { binding: 2, resource: { buffer: dirBuffer } },
    ],
});
const computeBGs = [
    gpu.device.createBindGroup({
        label: "Cell compute bind group",
        layout: computeBGLayouts[1],
        entries: [
            { binding: 0, resource: { buffer: boardBuffers[0] } },
            { binding: 1, resource: { buffer: boardBuffers[1] } },
        ],
    }),
    gpu.device.createBindGroup({
        label: "Cell compute bind group",
        layout: computeBGLayouts[1],
        entries: [
            { binding: 0, resource: { buffer: boardBuffers[1] } },
            { binding: 1, resource: { buffer: boardBuffers[0] } },
        ],
    }),
];
const depthTexture = await wgpu.makeDepthTexture(gpu, [canvas.width, canvas.height]);
const depthStencil = wgpu.makeDepthStencil("less");
const copyPipeline = await wgpu.makeComputePipeline(gpu, "copy", copySource, [...copyBGLayouts]);
const computePipeline = await wgpu.makeComputePipeline(gpu, "compute", computeSource, [...computeBGLayouts]);
const lerpPipeline = await wgpu.makeComputePipeline(gpu, "lerp", lerpSource, [...lerpBGLayouts]);
const renderPipeline = await wgpu.makeRenderPipeline(gpu, "quad", renderSource, [...renderBGLayouts], [], depthStencil);
const statusText = document.querySelector("#gpu-status");
statusText.textContent = "Press space to play";
let pendingDir = null;
window.addEventListener("keydown", (e) => {
    if (e.code === "Space" && playing) {
        playing = false;
        statusText.textContent = "Paused — press space to resume";
        return;
    }
    if (e.code === "Space" && !playing) {
        if (needsReset) {
            resetGame();
            needsReset = false;
        }
        playing = true;
        statusText.textContent = "Playing";
        return;
    }
    let newDirX = dirArray[0];
    let newDirY = dirArray[1];
    if (e.code === "KeyW" || e.code === "ArrowUp") {
        newDirX = 0;
        newDirY = 1;
    }
    else if (e.code === "KeyS" || e.code === "ArrowDown") {
        newDirX = 0;
        newDirY = -1;
    }
    else if (e.code === "KeyA" || e.code === "ArrowLeft") {
        newDirX = -1;
        newDirY = 0;
    }
    else if (e.code === "KeyD" || e.code === "ArrowRight") {
        newDirX = 1;
        newDirY = 0;
    }
    else {
        return;
    }
    if (pendingDir !== null) {
        return; // already queued a change this tick — ignore further input until it's consumed
    }
    // Ignore reversing directly into the snake's own neck.
    if (newDirX == -dirArray[0] && newDirY == -dirArray[1]) {
        return;
    }
    pendingDir = [newDirX, newDirY];
});
async function step_snake(enc) {
    const copyPass = enc.beginComputePass();
    copyPass.setPipeline(copyPipeline);
    copyPass.setBindGroup(0, computeBGs[generation % 2]);
    copyPass.dispatchWorkgroups(workgroupCount);
    copyPass.end();
    const computePass = enc.beginComputePass();
    computePass.setPipeline(computePipeline);
    computePass.setBindGroup(0, simStateBG);
    computePass.setBindGroup(1, computeBGs[generation % 2]);
    computePass.setBindGroup(2, computeBGs[(generation + 1) % 2]);
    computePass.dispatchWorkgroups(workgroupCount);
    computePass.end();
    enc.copyBufferToBuffer(stateBuffer, 0, readbackBuffer, 0, stateArray.byteLength);
}
async function render(enc) {
    const lerpT = Math.min(Math.max((performance.now() - lastStepTime) / SIMULATE_TIME_STEP, 0), 1);
    lerpTArray[0] = lerpT;
    gpu.device.queue.writeBuffer(lerpTBuffer, 0, lerpTArray);
    const lerpPass = enc.beginComputePass();
    lerpPass.setPipeline(lerpPipeline);
    lerpPass.setBindGroup(0, lerpStaticBG);
    lerpPass.setBindGroup(1, lerpBoardBGs[generation % 2]);
    lerpPass.dispatchWorkgroups(workgroupCount);
    lerpPass.end();
    const bgPass = enc.beginRenderPass({
        colorAttachments: [{
                view: gpu.context.getCurrentTexture().createView(),
                loadOp: "clear",
                storeOp: "store",
                clearValue: [1.0, 0.3, 0.6, 1.0],
            }],
    });
    bgPass.setViewport(boardViewport.x, boardViewport.y, boardViewport.width, boardViewport.height, 0, 1);
    wgpu.shadertoyRender(background, bgPass);
    bgPass.end();
    const pass = enc.beginRenderPass({
        colorAttachments: [{
                view: gpu.context.getCurrentTexture().createView(),
                loadOp: "load",
                storeOp: "store",
            }],
        depthStencilAttachment: {
            view: depthTexture.createView(),
            depthClearValue: 1,
            depthLoadOp: "clear",
            depthStoreOp: "discard",
        },
    });
    pass.setPipeline(renderPipeline);
    pass.setBindGroup(0, renderBGs[generation % 2]);
    pass.draw(6, BOARD_SIZE_X * BOARD_SIZE_Y);
    pass.end();
    if (pixelCaptureRequest) {
        wgpu.capturePixel(gpu, enc, pixelReadback, pixelCaptureRequest.x, pixelCaptureRequest.y);
        pixelCaptureRequest = null;
    }
}
let t0 = performance.now();
async function update() {
    const t = performance.now();
    const dt = t - t0;
    t0 = t;
    if (playing) {
        time_to_next_simulation_step -= dt;
        if (time_to_next_simulation_step < 0) {
            time_to_next_simulation_step += SIMULATE_TIME_STEP;
            if (pendingDir) {
                dirArray[0] = pendingDir[0];
                dirArray[1] = pendingDir[1];
                gpu.device.queue.writeBuffer(dirBuffer, 0, dirArray);
                pendingDir = null;
            }
            const stepEnc = gpu.device.createCommandEncoder();
            step_snake(stepEnc);
            generation++;
            gpu.device.queue.submit([stepEnc.finish()]); // submit BEFORE mapping
            lastStepTime = performance.now();
            const stateRead = await wgpu.readMappedBuffer(readbackBuffer, stateArray.byteLength);
            const state = new Uint32Array(stateRead);
            if (state[DEAD_IDX] != 0) { // Dead
                playing = false;
                needsReset = true;
                statusText.textContent = "Dead — press space to play again";
            }
            else if (state[WIN_IDX] != 0) { // Won
                playing = false;
                needsReset = true;
                statusText.textContent = "You win — press space to play again";
            }
        }
    }
    const renderEnc = await wgpu.beginFrame(gpu);
    render(renderEnc);
    await wgpu.endFrame(gpu, renderEnc);
    requestAnimationFrame(update);
}
requestAnimationFrame(update);
window.debug = {
    gpu, wgpu, canvas,
    boardBuffers, boardByteLength,
    lerpedPositionsBuffer, lerpedPositionsByteLength,
    async dumpBoard() {
        const raw = await wgpu.readBuffer(gpu, boardBuffers[generation % 2], boardByteLength);
        wgpu.logGrid(new Uint32Array(raw), BOARD_SIZE_X, BOARD_SIZE_Y, 1);
    },
    async dumpLerpedPositions() {
        const raw = await wgpu.readBuffer(gpu, lerpedPositionsBuffer, lerpedPositionsByteLength);
        wgpu.logGrid(new Float32Array(raw), BOARD_SIZE_X, BOARD_SIZE_Y, 2);
    },
    requestPixel(x, y) {
        pixelCaptureRequest = { x, y };
    },
    async readPixel() {
        return wgpu.readCapturedPixel(pixelReadback);
    },
};
