import * as wgpu from "/scripts/webgpu/utils.js";
//
// https://www.youtube.com/watch?v=8j7bkNXNx4M
// Victory condition is all non-mine squares are revealed.

// Dimensions taken from spritesheet.
// Source of truth for assets' aspect ratios.
const TILE_PIXELS = 16;
const PIXELS_BORDER = TILE_PIXELS / 2;
const HUD_PIXELS = 40;
const HUD_NUMBER_WIDTH_PIXELS = 13;
const HUD_NUMBER_HEIGHT_PIXELS = 26;
const FACE_PIXELS = 26;

const NUM_HUD_ELEMENTS = 7; // 3 for flags remaining, one face, 3 for timer
const HUD_Y_OFFSET = PIXELS_BORDER + HUD_PIXELS / 2.0;

// Do game logic in [0, 1] x [0, 1].
// Use spritesheet for relative sizes.
const LOG_TO_PIXEL = 5; // Logical size to pixels
const TILE_LOG_SIZE = 0.5 * LOG_TO_PIXEL;
const BORDER_LOG_SIZE = TILE_LOG_SIZE / TILE_PIXELS * PIXELS_BORDER;
const HUD_LOG_SIZE = TILE_LOG_SIZE / TILE_PIXELS * HUD_PIXELS;
const HUD_NUMBER_WIDTH_LOG = TILE_LOG_SIZE / TILE_PIXELS * HUD_NUMBER_WIDTH_PIXELS;
const HUD_NUMBER_HEIGHT_LOG = TILE_LOG_SIZE / TILE_PIXELS * HUD_NUMBER_HEIGHT_PIXELS;
const FACE_LOG_SIZE = TILE_LOG_SIZE / TILE_PIXELS * FACE_PIXELS;

let game_started = false;
let game_is_lost = false;

// Difficulties
// TODO custom difficulty UI
function make_difficulty(height, width, num_mines) {
    console.assert(height * width > num_mines);

    const hud_num_offset_x = PIXELS_BORDER + TILE_PIXELS / 2;
    const hud_num_offset_y = PIXELS_BORDER + HUD_PIXELS / 2;

    // Real pixels. Viewport origin is the top-left of the canvas, y down.
    // Layout, top to bottom: border, HUD, border, board, border.
    const board_width_pixels = width * TILE_PIXELS;
    const board_height_pixels = height * TILE_PIXELS;

    const canvas_width_pixels = board_width_pixels + 2 * PIXELS_BORDER;
    const canvas_height_pixels = board_height_pixels + HUD_PIXELS + 3 * PIXELS_BORDER;

    const board_top_left_xp = PIXELS_BORDER;
    const board_top_left_yp = 2 * PIXELS_BORDER + HUD_PIXELS;

    return Object.freeze({
        height,
        width,
        num_mines,

        board_top_left_xp,
        board_top_left_yp,
        board_width_pixels,
        board_height_pixels,

        canvas_width_pixels,
        canvas_height_pixels,

        hud_num_offset_x,
        hud_num_offset_y,
    });
}

const EASY = make_difficulty(9, 9, 10);
const MEDIUM = make_difficulty(16, 16, 40);
const HARD = make_difficulty(16, 30, 99);

const difficulty_map = Object.freeze({
    "easy": EASY,
    "medium": MEDIUM,
    "hard": HARD,
});

const difficulty_select = document.querySelector("#difficulty");
let current_difficulty = difficulty_map[difficulty_select.value];

const hud_x_offsets = new Float32Array([
    // 3 Nums on left
    2 * PIXELS_BORDER + 0 * HUD_NUMBER_WIDTH_PIXELS,
    2 * PIXELS_BORDER + 1 * HUD_NUMBER_WIDTH_PIXELS,
    2 * PIXELS_BORDER + 2 * HUD_NUMBER_WIDTH_PIXELS,
    // Face needs to be dynamic
    current_difficulty.canvas_width_pixels / 2.0,
    // 3 Nums on right
    current_difficulty.canvas_width_pixels - 2 * PIXELS_BORDER - 2 * HUD_NUMBER_WIDTH_PIXELS,
    current_difficulty.canvas_width_pixels - 2 * PIXELS_BORDER - 1 * HUD_NUMBER_WIDTH_PIXELS,
    current_difficulty.canvas_width_pixels - 2 * PIXELS_BORDER - 0 * HUD_NUMBER_WIDTH_PIXELS,
]);

let flags_remaining = current_difficulty.num_mines;
let non_mine_tiles_remaining = current_difficulty.height * current_difficulty.width - current_difficulty.num_mines;
let game_time = 0.0;
let playing = false;

// CPU buffer for the board dimensions. Passed to GPU as uniform.
const board_dimensions_array = new Uint32Array([current_difficulty.width, current_difficulty.height]);
const canvas = document.querySelector("#minesweeperCanvas");

// Allocate one buffer for the largest possible size board.
const MAX_BOARD_SIZE = HARD.height * HARD.width;

// Up to 8 mines surrounding a tile, so 4 bits for num_surrounding.
// Revealed | Flagged | Mine | Surrounding count
// NB: This made life more difficult than necessary - need some kind of macros
//     or accept performance penalty. Could have been nicer to prototype with several
//     arrays instead of packed bitfields.
const SURROUNDING_MASK = 0xf;
const MINE_FLAG = 1 << 4;
const FLAGGED_FLAG = 1 << 5;
const REVEALED_FLAG = 1 << 6;
const board = new Uint8Array(MAX_BOARD_SIZE);
const tile_id_array = new Uint32Array(MAX_BOARD_SIZE);


const gpu = await wgpu.getWebGPU(canvas);
const { device, context, format: canvas_format } = gpu;

const tile_id_buffer = device.createBuffer({
    label: "Tile ID buffer",
    size: tile_id_array.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});

const hud_offset_buffer = device.createBuffer({
    label: "Tile ID buffer",
    size: hud_x_offsets.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});
device.queue.writeBuffer(hud_offset_buffer, 0, hud_x_offsets);

const uniform_buffer = device.createBuffer({
    label: "Uniform buffer",
    size: board_dimensions_array.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
});
device.queue.writeBuffer(uniform_buffer, 0, board_dimensions_array);


// Spritesheet is 138x84 pixels.
// HUD Numbers  :                 13x23
// Faces        : 23 pixels down, 26x26
// Nonnumber    : 51 pixels down, 16x16
// Number       : 68 pixels down, 16x16
const sprites_url = canvas.dataset.sprites;
const texture = await wgpu.uploadTextureFromUrl(gpu, sprites_url);

const TILE_ONE = 0;
const TILE_TWO = 1;
const TILE_THREE = 2;
const TILE_FOUR = 3;
const TILE_FIVE = 4;
const TILE_SIX = 5;
const TILE_SEVEN = 6;
const TILE_EIGHT = 7;
const TILE_HIDDEN = 8;
const TILE_REVEALED = 9;
const TILE_FLAGGED = 10;
const TILE_QUESTION_MARK = 11;
const TILE_PRESSED_QUESTION_MARK = 12;
const TILE_MINE = 13;
const TILE_MINE_THAT_KILLED_YOU = 14;
const TILE_XD_MINE = 15;
const TILE_FACE = 16;
const TILE_FACE_PRESSED = 17;
const TILE_FACE_ORGASM = 18;
const TILE_FACE_SUNGLASSES = 19;
const TILE_FACE_DEAD = 20;
const TILE_HUD_ONE = 21;
const TILE_HUD_TWO = 22;
const TILE_HUD_THREE = 23;
const TILE_HUD_FOUR = 24;
const TILE_HUD_FIVE = 25;
const TILE_HUD_SIX = 26;
const TILE_HUD_SEVEN = 27;
const TILE_HUD_EIGHT = 28;
const TILE_HUD_NINE = 29;
const TILE_HUD_ZERO = 30;
const NUM_TILES = 31;

const NUM_SURROUNDING_TO_TILE_ID = Object.freeze({
    1: TILE_ONE,
    2: TILE_TWO,
    3: TILE_THREE,
    4: TILE_FOUR,
    5: TILE_FIVE,
    6: TILE_SIX,
    7: TILE_SEVEN,
    8: TILE_EIGHT,
});

const tex_aspects = new Float32Array(NUM_TILES);

const tex_coords = new Float32Array(2 * 4 * NUM_TILES); // 2 for x,y
tile_id_array.fill(TILE_HIDDEN);

// Tiles are drawn BL, BR, TL, TR
//
// Numbered tiles
const SQUARE_PIXELS = 16;
let delta_x = (SQUARE_PIXELS + 1) / texture.width;
let delta_y = (SQUARE_PIXELS) / texture.height;
let y0 = 0.0;
for (let i = 0; i < TILE_HIDDEN; i++) {
    // BL
    tex_coords[8 * i + 0] = i * delta_x;
    tex_coords[8 * i + 1] = y0;
    // BR
    tex_coords[8 * i + 2] = (i + 1) * delta_x;
    tex_coords[8 * i + 3] = y0;
    // TL
    tex_coords[8 * i + 4] = i * delta_x;
    tex_coords[8 * i + 5] = y0 + delta_y;
    // TR
    tex_coords[8 * i + 6] = (i + 1) * delta_x;
    tex_coords[8 * i + 7] = y0 + delta_y;

    tex_aspects[i] = 1.0;
}

// Non-Numbered tiles
delta_x = (SQUARE_PIXELS + 1) / texture.width;
delta_y = (SQUARE_PIXELS) / texture.height;
y0 = 17.0 / texture.height;
for (let i = TILE_HIDDEN; i < TILE_FACE; i++) {
    // BL
    const j = i - TILE_HIDDEN;
    tex_coords[8 * i + 0] = j * delta_x;
    tex_coords[8 * i + 1] = y0;
    // BR
    tex_coords[8 * i + 2] = (j + 1) * delta_x;
    tex_coords[8 * i + 3] = y0;
    // TL
    tex_coords[8 * i + 4] = j * delta_x;
    tex_coords[8 * i + 5] = y0 + delta_y;
    // TR
    tex_coords[8 * i + 6] = (j + 1) * delta_x;
    tex_coords[8 * i + 7] = y0 + delta_y;

    tex_aspects[i] = 1.0;
}

// Face tiles
delta_x = (FACE_PIXELS + 1) / texture.width;
delta_y = (FACE_PIXELS) / texture.height;
y0 = 34.0 / texture.height;
for (let i = TILE_FACE; i < TILE_HUD_ONE; i++) {
    // BL
    const j = i - TILE_FACE;
    tex_coords[8 * i + 0] = j * delta_x;
    tex_coords[8 * i + 1] = y0;
    // BR
    tex_coords[8 * i + 2] = (j + 1) * delta_x;
    tex_coords[8 * i + 3] = y0;
    // TL
    tex_coords[8 * i + 4] = j * delta_x;
    tex_coords[8 * i + 5] = y0 + delta_y;
    // TR
    tex_coords[8 * i + 6] = (j + 1) * delta_x;
    tex_coords[8 * i + 7] = y0 + delta_y;

    tex_aspects[i] = 1.0;
}

// HUD Numbers
delta_x = (13 + 1) / texture.width;
delta_y = (23) / texture.height;
y0 = (17.0 + 17.0 + 27.0) / texture.height;
for (let i = TILE_HUD_ONE; i < NUM_TILES; i++) {
    // BL
    const j = i - TILE_HUD_ONE;
    tex_coords[8 * i + 0] = j * delta_x;
    tex_coords[8 * i + 1] = y0;
    // BR
    tex_coords[8 * i + 2] = (j + 1) * delta_x;
    tex_coords[8 * i + 3] = y0;
    // TL
    tex_coords[8 * i + 4] = j * delta_x;
    tex_coords[8 * i + 5] = y0 + delta_y;
    // TR
    tex_coords[8 * i + 6] = (j + 1) * delta_x;
    tex_coords[8 * i + 7] = y0 + delta_y;

    tex_aspects[i] = 13.0 / 16.0;
}

//////////////////////////////////////////////////////////////////////
// WebGPU setup
//////////////////////////////////////////////////////////////////////

const tex_coords_buffer = device.createBuffer({
    label: "Tile ID buffer",
    size: tex_coords.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});
device.queue.writeBuffer(tex_coords_buffer, 0, tex_coords);

const aspects_buffer = device.createBuffer({
    label: "Aspects buffer",
    size: tex_aspects.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
});
device.queue.writeBuffer(aspects_buffer, 0, tex_aspects);


const sampler = device.createSampler();

const shader_source = `
@group(0) @binding(0) var sampler_: sampler;
@group(0) @binding(1) var texture: texture_2d<f32>;
@group(0) @binding(2) var <storage, read> tex_coords: array<vec2f>;
@group(0) @binding(3) var <storage, read> hud_x_offsets: array<f32>;

// The dimensions of the board in tiles
@group(1) @binding(0) var<uniform> grid_dimensions: vec2u;

@group(2) @binding(0) var<storage, read> tile_ids: array<u32>;
@group(2) @binding(1) var <storage, read> aspects: array<f32>;

struct VertexOut{
    @builtin(position) pos: vec4f,
    @location(0) tex: vec2f,
};

const positions = array<vec2f, 4>(
    vec2f(-0.5, -0.5),
    vec2f( 0.5, -0.5),
    vec2f(-0.5,  0.5),
    vec2f( 0.5,  0.5),
);

@vertex
fn board_main (
        @builtin(vertex_index) vi: u32,
        @builtin(instance_index) ii: u32
    ) -> VertexOut {

    let one_tile = 2.0f / vec2f(grid_dimensions.xy);
    let tile_center0 = vec2f(-1.0) + 0.5 * one_tile;

    let tile_id = tile_ids[ii];
    let scale = vec2f(1.0, aspects[tile_id]);

    let tile_x = ii % grid_dimensions.x;
    let tile_y = ii / grid_dimensions.x;
    let offset = vec2f(f32(tile_x), f32(tile_y));

    let p = (positions[vi] * one_tile * scale) + tile_center0 + (one_tile * offset);
    let pos = vec4f(p, 0.0, 1.0);//  * 2.0 - 1.0;

    let tex = tex_coords[4 * tile_id + vi];

    return VertexOut(pos, tex);
}

@vertex
fn hud_main (
        @builtin(vertex_index) vi: u32,
        @builtin(instance_index) ii: u32
    ) -> VertexOut {
        let tile_id = tile_ids[ii];
        let scale = vec2f(1.0, aspects[tile_id]);
        let p = positions[vi] * scale + vec2f(hud_x_offsets[ii], 0.0);
        let pos = vec4f(p, 0.0, 1.0);

        let tex = tex_coords[4 * tile_id + vi];
        return VertexOut(pos, tex);
    }

@fragment
fn fragment_main(input: VertexOut) -> @location(0) vec4f{
    return textureSample(texture, sampler_, input.tex);
}
`
const board_shader_module = device.createShaderModule({
    label: "Board Shader",
    code: shader_source,
});

const quad_shader_module = device.createShaderModule({
    label: "Quad shader",
    code: shader_source,
});

const sampler_bind_group_layout = device.createBindGroupLayout({
    label: "sampler bind group layout",
    entries: [{
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: {},
    }, {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: {},
    }, {
        binding: 2,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
    }, {
        binding: 3,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
    }],
});

const instance_bind_group_layout = device.createBindGroupLayout({
    label: "instance bind group layout",
    entries: [{
        binding: 0,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
    }, {
        binding: 1,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
    }],
});

const uniform_bind_group_layout = device.createBindGroupLayout({
    label: "uniform group layout",
    entries: [{
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: {},
    }],
});

const quad_pipeline_layout = device.createPipelineLayout({
    label: "Quad pipeline layout",
    bindGroupLayouts: [sampler_bind_group_layout, uniform_bind_group_layout, instance_bind_group_layout],
});

const board_pipeline = device.createRenderPipeline({
    label: "Board render pipeline",
    layout: quad_pipeline_layout,
    vertex: {
        module: board_shader_module,
        entryPoint: "board_main"
    },
    fragment: {
        module: board_shader_module,
        entryPoint: "fragment_main",
        targets: [{
            format: canvas_format
        }]
    },
    primitive: { topology: "triangle-strip" }
});

const hud_pipeline = device.createRenderPipeline({
    label: "HUD render pipeline",
    layout: quad_pipeline_layout,
    vertex: {
        module: board_shader_module,
        entryPoint: "hud_main"
    },
    fragment: {
        module: board_shader_module,
        entryPoint: "fragment_main",
        targets: [{
            format: canvas_format
        }]
    },
    primitive: { topology: "triangle-strip" }
});

const sampler_bind_group = device.createBindGroup({
    label: "sampler bind group",
    layout: board_pipeline.getBindGroupLayout(0),
    entries: [{
        binding: 0,
        resource: sampler,
    }, {
        binding: 1,
        resource: texture.createView(),
    }, {
        binding: 2,
        resource: { buffer: tex_coords_buffer },
    }, {
        binding: 3,
        resource: { buffer: hud_offset_buffer },
    }],
});

const uniform_bind_group = device.createBindGroup({
    label: "uniform bind group",
    layout: board_pipeline.getBindGroupLayout(1),
    entries: [{
        binding: 0,
        resource: { buffer: uniform_buffer },
    }],
});

const instance_bind_group = device.createBindGroup({
    label: "instance bind group",
    layout: board_pipeline.getBindGroupLayout(2),
    entries: [{
        binding: 0,
        resource: { buffer: tile_id_buffer },
    },
    {
        binding: 1,
        resource: { buffer: aspects_buffer },
    }],
});

function draw() {
    device.queue.writeBuffer(tile_id_buffer, 0, tile_id_array);

    const num_tiles = current_difficulty.height * current_difficulty.width;

    const encoder = device.createCommandEncoder({ label: "draw encoder" });

    const render_pass = encoder.beginRenderPass({
        colorAttachments: [{
            view: context.getCurrentTexture().createView(),
            loadOp: "clear",
            clearValue: [0.75, 0.75, 0.75, 1.0],
            storeOp: "store",
        }],
    });

    // Draw board
    render_pass.setViewport(
        current_difficulty.board_top_left_xp, current_difficulty.board_top_left_yp,
        current_difficulty.board_width_pixels, current_difficulty.board_height_pixels,
        0, 1);
    render_pass.setPipeline(board_pipeline);
    render_pass.setBindGroup(0, sampler_bind_group);
    render_pass.setBindGroup(1, uniform_bind_group);
    render_pass.setBindGroup(2, instance_bind_group);
    render_pass.draw(4, num_tiles);

    // Draw HUD
    console.log(current_difficulty)
    console.assert(Number.isFinite(current_difficulty.canvas_width_pixels), `canvas width ${current_difficulty.canvas_width_pixels} is not finite`);
    console.assert(Number.isFinite(current_difficulty.canvas_height_pixels), `canvas height ${current_difficulty.canvas_height_pixels} is not finite`);
    render_pass.setViewport(
        0, 0,
        current_difficulty.canvas_width_pixels,
        current_difficulty.canvas_height_pixels,
        0, 1);
    render_pass.setPipeline(hud_pipeline);
    //render_pass.draw(4, NUM_HUD_ELEMENTS);

    render_pass.end();

    device.queue.submit([encoder.finish()]);
}

//////////////////////////////////////////////////////////////////////
// Game logic
//////////////////////////////////////////////////////////////////////

// Assumption of this function is that it is always called on pressing a particular
// hidden square on the board. After that press, every tile other than that one may
// be populated with a mine.
function new_board(starting_array_index) {
    // Clear board
    for (let i = 0; i < MAX_BOARD_SIZE; i++) {
        board[i] = 0;
    }

    const board_size = current_difficulty.height * current_difficulty.width;

    for (let i = 0; i < current_difficulty.num_mines; i++) {

        let board_index = Math.trunc(board_size * Math.random());

        while (true) {
            if ((board[board_index] & MINE_FLAG) != 0) {
                board_index = Math.trunc(board_size * Math.random());
                continue;
            }

            // Check that the starting_array_index is not immediately next to a mine. 
            const x0 = board_index % current_difficulty.width;
            const y0 = Math.trunc(board_index / current_difficulty.width);
            let next_to_start = false;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x0 + dx;
                    const ny = y0 + dy;
                    if (nx >= 0 && nx < current_difficulty.width && ny >= 0 && ny < current_difficulty.height) {
                        const next_board_index = ny * current_difficulty.width + nx;
                        if (next_board_index == starting_array_index) {
                            next_to_start = true;
                        }
                    }
                }
            }

            if (next_to_start) {
                board_index = Math.trunc(board_size * Math.random());
                continue;
            }
            break;
        }

        board[board_index] |= MINE_FLAG;
    }

    // Count surrounding mines
    for (let i = 0; i < board_size; i++) {
        if ((board[i] & MINE_FLAG) === 0) {
            continue;
        }

        const x0 = i % current_difficulty.width;
        const y0 = Math.trunc(i / current_difficulty.width);

        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (dx == 0 && dy == 0) {
                    continue;
                }
                const nx = x0 + dx;
                const ny = y0 + dy;

                if (nx >= 0 && nx < current_difficulty.width && ny >= 0 && ny < current_difficulty.height) {
                    const next_board_index = ny * current_difficulty.width + nx;
                    board[next_board_index]++;
                }
            }
        }
    }
}

// Clear out all empty tiles connected to the empty tile clicked at x0, y0
// queue is large enough to hold an (x, y) for the entire board. No need
// to do modulus check in the BFS.
const queue = new Uint32Array(2 * MAX_BOARD_SIZE);
function flood_fill(x0, y0) {
    console.assert(x0 >= 0 && x0 < current_difficulty.width, `x0 out of bounds: ${x0}`);
    console.assert(y0 >= 0 && y0 < current_difficulty.height, `y0 out of bounds: ${y0}`);

    let head = 0;
    let tail = 0;
    queue[head++] = x0;
    queue[head++] = y0;

    while (tail < head) {
        const x = queue[tail++];
        const y = queue[tail++];
        const board_index = y * current_difficulty.width + x;

        const num_surrounding = board[board_index] & SURROUNDING_MASK;
        if (num_surrounding != 0) {
            tile_id_array[board_index] = NUM_SURROUNDING_TO_TILE_ID[num_surrounding];
            continue;
        }

        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (dx == 0 && dy == 0) {
                    continue;
                }

                const nx = x + dx;
                const ny = y + dy;
                console.assert(!isNaN(nx));
                console.assert(!isNaN(ny));
                const next_board_index = ny * current_difficulty.width + nx;

                // Need to mark tiles as visited here, as soon as they are enqueued.
                // Otherwise, a tile might be added several times. Each tile has several neighbors.
                // We only stop searching from a tile once it reaches the head of the queue. 
                // If a tile is a neighbor of several that have reached the front, it will be enqueued several times.
                if (nx >= 0 && nx < current_difficulty.width && ny >= 0 && ny < current_difficulty.height
                    && (board[next_board_index] & REVEALED_FLAG) == 0) {
                    board[next_board_index] |= REVEALED_FLAG;
                    tile_id_array[next_board_index] = TILE_REVEALED;
                    non_mine_tiles_remaining--;
                    queue[head++] = nx;
                    queue[head++] = ny;
                }
            }
        }
    }
}

function get_tile(e) {
    const d = current_difficulty;
    // x: from the board's left edge. y: from the board's bottom edge (tile row 0 is at the bottom).
    const x = e.offsetX - d.board_top_left_xp;
    const y = (d.board_top_left_yp + d.board_height_pixels) - e.offsetY;

    const tile_x = Math.min(Math.trunc(x / TILE_PIXELS), current_difficulty.width - 1);
    const tile_y = Math.min(Math.trunc(y / TILE_PIXELS), current_difficulty.height - 1);
    return { tile_x, tile_y };

}

// Right click
canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const { tile_x, tile_y } = get_tile(e);
    const array_index = tile_y * current_difficulty.width + tile_x;

    const tile_revealed = (board[array_index] & REVEALED_FLAG) != 0;
    const no_flags_remaining = (flags_remaining == 0);
    if (tile_revealed || no_flags_remaining) {
        return;
    }

    // Tile is not flagged, need to start rendering the flag
    if ((board[array_index] & FLAGGED_FLAG) == 0) {
        tile_id_array[array_index] = TILE_FLAGGED;
        flags_remaining--;
    } else {
        tile_id_array[array_index] = TILE_HIDDEN;
        flags_remaining++;
    }

    board[array_index] ^= FLAGGED_FLAG;

    draw();
});

function reveal_tile(array_index, tile_x, tile_y) {
    const flagged = (board[array_index] & FLAGGED_FLAG) != 0;
    const revealed = (board[array_index] & REVEALED_FLAG) != 0;
    if (flagged || revealed) {
        return;
    }

    if ((board[array_index] & MINE_FLAG) != 0) {
        console.log(`game is lost on tile ${array_index}`);
        game_is_lost = true;
        tile_id_array[array_index] = TILE_MINE_THAT_KILLED_YOU;

        const board_size = current_difficulty.height * current_difficulty.width;
        for (let i = 0; i < board_size; i++) {
            if (i == array_index) {
                continue;
            }

            const revealed = (board[i] & REVEALED_FLAG) != 0;
            const is_mine = (board[i] & MINE_FLAG) != 0;
            if (!revealed && is_mine) {
                tile_id_array[i] = TILE_MINE;
            }
        }
    } else if ((board[array_index] & SURROUNDING_MASK) == 0) {
        flood_fill(tile_x, tile_y);
    } else {
        const num_surrounding = board[array_index] & SURROUNDING_MASK;
        if (num_surrounding != 0) {
            board[array_index] |= REVEALED_FLAG;
            tile_id_array[array_index] = NUM_SURROUNDING_TO_TILE_ID[num_surrounding];
            non_mine_tiles_remaining--;
        }
    }
}


canvas.addEventListener("dblclick", (e) => {
    const { tile_x, tile_y } = get_tile(e);
    const array_index = tile_y * current_difficulty.width + tile_x;

    const is_revealed = (board[array_index] & REVEALED_FLAG) != 0;
    if (!is_revealed) {
        return;
    }

    let num_flags = 0;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const nx = tile_x + dx;
            const ny = tile_y + dy;
            if (nx >= current_difficulty.width || nx < 0 || ny >= current_difficulty.height || ny < 0) {
                continue;
            }
            const next_board_index = ny * current_difficulty.width + nx;
            num_flags += ((board[next_board_index] & FLAGGED_FLAG) != 0);
        }
    }

    const num_surrounding = board[array_index] & SURROUNDING_MASK;
    if (num_surrounding != num_flags) {
        return;
    }

    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            const nx = tile_x + dx;
            const ny = tile_y + dy;
            if (nx >= current_difficulty.width || nx < 0 || ny >= current_difficulty.height || ny < 0) {
                continue;
            }
            const next_board_index = ny * current_difficulty.width + nx;
            reveal_tile(next_board_index, nx, ny);
        }
    }

    draw();
});

// Left click
canvas.addEventListener("click", (e) => {
    const { tile_x, tile_y } = get_tile(e);
    const array_index = tile_y * current_difficulty.width + tile_x;

    if (!game_started) {
        new_board(array_index);
        game_is_lost = false;
        game_started = true;

        if ((board[array_index] & MINE_FLAG) != 0) {
            console.error(`starting board index ${array_index} is a mine`);
        }
    }

    console.log(`Clicked on ${array_index}`);

    if (game_is_lost) {
        return;
    }

    reveal_tile(array_index, tile_x, tile_y);

    draw();
    console.log(non_mine_tiles_remaining);
});

function applySize() {
    current_difficulty = difficulty_map[difficulty_select.value];

    //canvas.height = board_height_pixels
    //canvas.width = board_width_pixels
    canvas.width = current_difficulty.canvas_width_pixels;
    canvas.height = current_difficulty.canvas_height_pixels;

    tile_id_array.fill(TILE_HIDDEN);

    board_dimensions_array[0] = current_difficulty.width;
    board_dimensions_array[1] = current_difficulty.height;
    device.queue.writeBuffer(uniform_buffer, 0, board_dimensions_array);
    draw();
}

difficulty_select.addEventListener("change", () => applySize(difficulty_select.value));
applySize(difficulty_select.value);

let t0 = Date.now();

draw();
