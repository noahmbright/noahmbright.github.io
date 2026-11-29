// Depends on webgl_utils.js, loaded as a classic script in the page head.

const canvas = document.querySelector("#duckHuntCanvas");
const gl = get_webgl_context(canvas, "webgl2");

//////////////////////////////////////////////////////////////////////
// Layout
// Rects are { x, y, w, h } in canvas pixels, origin top-left, y down.
//////////////////////////////////////////////////////////////////////
const rect = (x, y, w, h) => ({ x, y, w, h });
const contains = (r, px, py) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h;

const root = rect(0, 0, canvas.width, canvas.height);

// UI is the bottom 20% of the canvas. The play field is everything above it.
const ui_height = Math.round(root.h * 0.2);
const play_field = rect(root.x, root.y, root.w, root.h - ui_height);
const ui = rect(root.x, root.y + root.h - ui_height, root.w, ui_height);

// One icon per duck in the UI strip, from the left edge. The HUD text starts
// to the right of room for the largest level (8 ducks).
const ICON_SIZE = Math.round(ui.h * 0.25);
const ICON_GAP = Math.round(ICON_SIZE / 2);
const MAX_ICONS = 8;
const HUD_TEXT_X = ICON_GAP + MAX_ICONS * (ICON_SIZE + ICON_GAP) + ICON_GAP;

//////////////////////////////////////////////////////////////////////
// Game state
//////////////////////////////////////////////////////////////////////
const state = {
    time: 0.0,       // seconds since the first frame
    delta_time: 0.0, // seconds since the previous frame
    frame: 0,
};

const PLAYING_CAMERA_X = 0.0;
const PLAYING_CAMERA_Y = 0.0;
const PLAYING_CAMERA_Z = 0.0;

// Ducks. Each is a plain object, packed into duck_data once per frame.
// The shader reads two vec4s per duck:
//   vec4 0: position.xyz, animation_time
//   vec4 1: state, state_time, (two spare floats)
const MAX_DUCKS = 2;
const FLOATS_PER_DUCK = 8;
const duck_data = new Float32Array(MAX_DUCKS * FLOATS_PER_DUCK);

// World height of the ground plane. The scene shader reads this too.
const GROUND_Y = -2.0;

const DUCK_ABSENT = 0;
const DUCK_FLYING = 1;
const DUCK_HIT = 2;
const DUCK_FALLING = 3;
const DUCK_ESCAPED = 4;

// The ducks on screen right now. An entry is free when its state is DUCK_ABSENT,
// and the level sends its next duck into a free entry.
const ducks = [];
for (let i = 0; i < MAX_DUCKS; i++) {
    ducks.push({
        position: [0, 0, -6],
        animation_time: 0.0,
        state: DUCK_ABSENT,
        state_time: 0.0,
        flight: null, // how this duck flies: { speed, depth, duration }
    });
}

// Levels. A level is an array of flights, one per duck, sent out in order.
// speed: how fast the duck weaves. depth: how far down -z it flies.
// duration: seconds in the air before it escapes.
const LEVELS = [
    [
        { speed: 0.6, depth: -6, duration: 8 },
        { speed: 0.7, depth: -8, duration: 8 },
        { speed: 0.8, depth: -6, duration: 7 },
        { speed: 0.8, depth: -9, duration: 7 },
    ],
    [
        { speed: 1.0, depth: -6, duration: 6 },
        { speed: 1.1, depth: -7, duration: 6 },
        { speed: 1.2, depth: -8, duration: 6 },
        { speed: 1.2, depth: -6, duration: 5 },
        { speed: 1.4, depth: -9, duration: 5 },
        { speed: 1.5, depth: -7, duration: 5 },
    ],
    [
        { speed: 1.6, depth: -6, duration: 5 },
        { speed: 1.7, depth: -8, duration: 5 },
        { speed: 1.8, depth: -7, duration: 4 },
        { speed: 1.9, depth: -9, duration: 4 },
        { speed: 2.0, depth: -6, duration: 4 },
        { speed: 2.1, depth: -8, duration: 4 },
        { speed: 2.2, depth: -7, duration: 4 },
        { speed: 2.4, depth: -9, duration: 4 },
    ],
];

// Levels play in order. Clearing the last one wins the game.
const game = { won: false };

// Progress through the current level.
// total: ducks in the level. hit and escaped: how many of those so far.
// remaining is total - hit - escaped, which includes ducks not sent out yet.
const level = { number: 0, flights: [], total: 0, hit: 0, escaped: 0, next_flight: 0 };

function start_level(number) {
    level.number = number;
    level.flights = LEVELS[number];
    level.total = level.flights.length;
    level.hit = 0;
    level.escaped = 0;
    level.next_flight = 0;
}

function ducks_remaining() {
    return level.total - level.hit - level.escaped;
}

start_level(0);

// Placeholder motion: each flying duck weaves back and forth at its own depth.
function update_ducks(dt) {
    // Send the next duck of the level into any free entry.
    for (const duck of ducks) {
        if (duck.state === DUCK_ABSENT && level.next_flight < level.flights.length) {
            duck.flight = level.flights[level.next_flight++];
            // A new duck starts on the ground, at its flight's depth.
            duck.position = [0.0, GROUND_Y, duck.flight.depth];
            duck.animation_time = 0.0;
            duck.state = DUCK_FLYING;
            duck.state_time = 0.0;
        }
    }

    ducks.forEach((duck, duck_index) => {
        if (duck.state === DUCK_ABSENT) {
            return;
        }
        duck.state_time += dt;

        if (duck.state === DUCK_FLYING) {
            duck.animation_time += dt;
            const t = duck.animation_time * duck.flight.speed;
            duck.position = [4.0 * Math.sin(t), 1.5 * Math.sin(1.7 * t + duck_index), duck.flight.depth];
            if (duck.animation_time > duck.flight.duration) {
                level.escaped++;
                duck.state = DUCK_ABSENT;
            }
        } else if (duck.state === DUCK_HIT && duck.state_time > 0.3) {
            duck.state = DUCK_FALLING;
            duck.state_time = 0.0;
        } else if (duck.state === DUCK_FALLING) {
            duck.position[1] -= 6.0 * dt;
            if (duck.state_time > 1.0) {
                duck.state = DUCK_ABSENT;
            }
        }
    });

    // The level is over when every duck is accounted for and none are left on screen.
    if (!game.won && ducks_remaining() === 0 && ducks.every((duck) => duck.state === DUCK_ABSENT)) {
        if (level.number + 1 < LEVELS.length) {
            start_level(level.number + 1);
        } else {
            game.won = true;
        }
    }

    pack_ducks();
}

// The one place that knows the layout the shader expects.
function pack_ducks() {
    duck_data.fill(0); // unused slots stay DUCK_ABSENT
    ducks.forEach((duck, i) => {
        const o = i * FLOATS_PER_DUCK;
        duck_data.set(duck.position, o);
        duck_data[o + 3] = duck.animation_time;
        duck_data[o + 4] = duck.state;
        duck_data[o + 5] = duck.state_time;
    });
}

//////////////////////////////////////////////////////////////////////
// GPU setup
//////////////////////////////////////////////////////////////////////
// UI quads: one flat color, set with u_color.
const flat_color_fragment_source = `#version 300 es
    precision highp float;
    ${shadertoy_uniforms_source}

    uniform vec4 u_color;
    out vec4 frag_color;

    void main() {
        frag_color = u_color;
    }
`

const ui_shader = make_gl_shader(gl, quad_vertex_shader_source, flat_color_fragment_source);

// The scene, in Shadertoy form. Paste a Shadertoy into mainImage and it runs as
// is: fragCoord is in pixels with the origin at the bottom-left, and
// iResolution, iTime and the rest are set each frame.
//
// Until the real scene goes in, this is a ray traced test pattern to show the
// pipeline works: a sky that is lighter at the top, and one lit sphere per duck.
const scene_fragment_source = `#version 300 es
    precision highp float;
    ${shadertoy_uniforms_source}

    #define T_MAX 80.0
    #define T_HIT 0.01
    #define MAX_STEPS 256

    out vec4 frag_color;

    // Picking: when u_pick is set, the shader runs for one chosen pixel and
    // outputs the id of what that pixel's ray hit, instead of a color.
    // 0 is nothing (sky). The ray marcher sets object_id when it hits something.
    uniform bool u_pick;
    uniform vec2 u_pick_pixel;  // scene pixel, origin bottom-left, integer coordinates
    float object_id = 0.0;

    // Camera
    uniform vec3 u_camera_position;
    uniform vec3 u_camera_right;
    uniform vec3 u_camera_up;
    uniform vec3 u_camera_forward;
    uniform float u_camera_focal;

    // Two vec4s per duck. Must match pack_ducks in the JS.
    //   vec4 0: position.xyz, animation_time
    //   vec4 1: state, state_time, (two spare floats)
    // State: 0 absent, 1 flying, 2 hit, 3 falling, 4 escaped.
    #define MAX_DUCKS ${MAX_DUCKS}
    uniform vec4 u_ducks[MAX_DUCKS * 2];

    struct Duck {
        vec3 position;
        float animation_time;
        float state;
        float state_time;
    };

    Duck get_duck(int i) {
        vec4 a = u_ducks[2 * i];
        vec4 b = u_ducks[2 * i + 1];
        return Duck(a.xyz, a.w, b.x, b.y);
    }

    void camera_ray(vec2 fragCoord, out vec3 ro, out vec3 rd) {
        // Pixel to [-aspect, aspect] x [-1, 1]. Y spans the vertical field of view.
        vec2 uv = (2.0 * fragCoord - iResolution.xy) / iResolution.y;
        ro = u_camera_position;
        rd = normalize(uv.x * u_camera_right + uv.y * u_camera_up + u_camera_focal * u_camera_forward);
    }

    ${sdf_sphere}

    float sdf_duck(vec3 p, Duck duck, out vec3 normal) {
        float t = T_MAX;
        vec3 test_normal;

        float sphere_t = sdf_sphere(p, duck.position, 0.5, test_normal);
        if (sphere_t < t) {
            t = sphere_t;
            normal = test_normal;
        }

        return t;
    }

    bool intersect_world(vec3 ro, vec3 rd, out vec3 color) {
        float t = 0.0;

        for (int step = 0; step < MAX_STEPS && t < T_MAX; step++) {
            vec3 p = ro + t * rd;
            float step_distance = T_MAX;
            vec3 normal;

            // Ground
            float ground_y = ${GROUND_Y.toFixed(1)};
            float ground_t = p.y - ground_y;
            if (ground_t < T_HIT) {
                normal = vec3(0.0, 1.0, 0.0);
                float diffuse = max(dot(normal, normalize(vec3(-0.5, 1.0, 0.5))), 0.0);
                color = vec3(0.3, 0.2, 0.2) * (0.25 + 0.75 * diffuse);
                object_id = 0.0;
                return true;
            }
            step_distance = min(step_distance, ground_t);

            for (int i = 0; i < MAX_DUCKS; i++) {
                Duck duck = get_duck(i);
                if (duck.state == 0.0) {
                    continue;
                }

                float duck_t = sdf_duck(p, duck, normal);

                if (duck_t < T_HIT) {
                    float diffuse = max(dot(normal, normalize(vec3(-0.5, 1.0, 0.5))), 0.0);

                    // Flying ducks are yellow, anything else red.
                    vec3 base = duck.state == 1.0 ? vec3(1.0, 0.85, 0.2) : vec3(0.9, 0.2, 0.2);
                    color = base * (0.25 + 0.75 * diffuse);
                    object_id = 2.0 + float(i);
                    return true;
                }

                step_distance = min(step_distance, duck_t);
            }

            t += step_distance;
        }

        return false;
    }

    void mainImage(out vec4 fragColor, in vec2 fragCoord) {
        vec3 ro, rd;
        camera_ray(fragCoord, ro, rd);

        vec3 color;
        bool hit_world = intersect_world(ro, rd, color);
        if (!hit_world) { // Sky, lighter toward the top.
            color = mix(vec3(0.10, 0.12, 0.30), vec3(0.35, 0.55, 0.85), rd.y * 0.5 + 0.5);
        }

        fragColor = vec4(color, 1.0);
    }

    void main() {
        if (u_pick) {
            // The pick target is 1x1, so gl_FragCoord is always (0.5, 0.5) here.
            // Run the scene for the pixel we actually care about instead.
            mainImage(frag_color, u_pick_pixel + 0.5);
            frag_color = vec4(object_id / 255.0, 0.0, 0.0, 1.0);
        } else {
            mainImage(frag_color, gl_FragCoord.xy);
        }
    }
`
const scene_shader = make_gl_shader(gl, full_screen_triangle_vertex_shader_source, scene_fragment_source);

// One quad, four vertices of (x, y, u, v) as a triangle strip.
const quad_data = new Float32Array(16);
const quad_vao = gl.createVertexArray();
const quad_buffer = gl.createBuffer();

gl.bindVertexArray(quad_vao);
gl.bindBuffer(gl.ARRAY_BUFFER, quad_buffer);
gl.bufferData(gl.ARRAY_BUFFER, quad_data.byteLength, gl.DYNAMIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
gl.enableVertexAttribArray(1);
gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
gl.bindVertexArray(null);

// The play field is drawn at half the canvas resolution into a post chain, then
// stretched onto play_field. NEAREST filtering keeps the upscaled pixels crisp.
const SCENE_WIDTH = Math.round(play_field.w / 2);
const SCENE_HEIGHT = Math.round(play_field.h / 2);
const post_chain = make_gl_post_chain(gl, SCENE_WIDTH, SCENE_HEIGHT);

// One pixel, to read back what a single ray hit. See pick().
const pick_target = make_gl_render_target(gl, 1, 1);

// Draws the finished scene texture onto a rect of the canvas.
// The scene texture has row 0 at the bottom (GL convention) while quad
// tex_coords have v = 0 at the top of the rect, so v is flipped here.
const composite_fragment_source = `#version 300 es
    precision highp float;
    ${shadertoy_uniforms_source}

    in vec2 tex_coords;
    out vec4 frag_color;

    void main() {
        frag_color = texture(iChannel0, vec2(tex_coords.x, 1.0 - tex_coords.y));
    }
`
const composite_shader = make_gl_shader(gl, quad_vertex_shader_source, composite_fragment_source);

//////////////////////////////////////////////////////////////////////
// Update and draw
//////////////////////////////////////////////////////////////////////
function draw_quad(rect) {
    quad_data.set([
        rect.x, rect.y, 0, 0,
        rect.x + rect.w, rect.y, 1, 0,
        rect.x, rect.y + rect.h, 0, 1,
        rect.x + rect.w, rect.y + rect.h, 1, 1,
    ]);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad_buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, quad_data);

    gl.bindVertexArray(quad_vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

function set_scene_uniforms(shader) {
    set_shader_resolution(gl, shader, SCENE_WIDTH, SCENE_HEIGHT);
    set_shader_time(gl, shader, state.time);
    set_shader_time_delta(gl, shader, state.delta_time);
    set_shader_frame(gl, shader, state.frame);

    const fovy_degrees = 50;
    set_shader_uniform_vec3(gl, shader, "u_camera_position", PLAYING_CAMERA_X, PLAYING_CAMERA_Y, PLAYING_CAMERA_Z);
    set_shader_uniform_vec3(gl, shader, "u_camera_right", 1, 0, 0);
    set_shader_uniform_vec3(gl, shader, "u_camera_up", 0, 1, 0);
    set_shader_uniform_vec3(gl, shader, "u_camera_forward", 0, 0, -1);
    set_shader_uniform_f32(gl, shader, "u_camera_focal", 1.0 / Math.tan(fovy_degrees / 2 * Math.PI / 180));

    set_shader_uniform_vec4_array(gl, shader, "u_ducks", duck_data);
}

// The scene shader, over the whole render target. Runs at scene resolution.
function draw_scene() {
    set_scene_uniforms(scene_shader);
    set_shader_uniform_i32(gl, scene_shader, "u_pick", 0);

    // The triangle comes from gl_VertexID, so no vertex attributes are needed.
    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// Returns the id of the object under a point in canvas pixels, 0 for nothing,
// or -1 if the point is outside the play field. Runs the scene shader for one
// pixel into a 1x1 target, then reads that pixel back.
function pick(canvas_x, canvas_y) {
    if (!contains(play_field, canvas_x, canvas_y)) {
        return -1;
    }

    // Canvas pixels to scene pixels. Canvas y is down, scene y is up.
    const x = Math.floor((canvas_x - play_field.x) * SCENE_WIDTH / play_field.w);
    const y = SCENE_HEIGHT - 1 - Math.floor((canvas_y - play_field.y) * SCENE_HEIGHT / play_field.h);

    bind_and_clear_gl_render_target(gl, pick_target); // viewport is now 1x1
    set_scene_uniforms(scene_shader);
    set_shader_uniform_i32(gl, scene_shader, "u_pick", 1);
    set_shader_uniform_vec2(gl, scene_shader, "u_pick_pixel", x, y);

    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    set_shader_uniform_i32(gl, scene_shader, "u_pick", 0);

    return read_gl_render_target_pixel(gl, pick_target, 0, 0)[0];
}

function draw_ui_rect(r, red, green, blue) {
    set_shader_uniform_vec4(gl, ui_shader, "u_color", red, green, blue, 1.0);
    draw_quad(r);
}

// The bottom strip: a background, then one icon per duck in the level.
// The first level.hit icons are red, the next level.escaped are gray, and the
// rest, the ducks still to come, are white.
function draw_ui() {
    set_shader_resolution(gl, ui_shader, canvas.width, canvas.height);
    draw_ui_rect(ui, 0.08, 0.08, 0.10);

    const top = ui.y + Math.round((ui.h - ICON_SIZE) / 2);

    for (let i = 0; i < level.total; i++) {
        const icon = rect(ui.x + ICON_GAP + i * (ICON_SIZE + ICON_GAP), top, ICON_SIZE, ICON_SIZE);
        if (i < level.hit) {
            draw_ui_rect(icon, 0.9, 0.2, 0.2);
        } else if (i < level.hit + level.escaped) {
            draw_ui_rect(icon, 0.4, 0.4, 0.4);
        } else {
            draw_ui_rect(icon, 1.0, 1.0, 1.0);
        }
    }
}

// HUD text: DOM elements over the canvas, placed by percentages of the canvas
// rect so they follow it if the page scales it. Positions come from the same
// ui rect the GL drawing uses.
const hud_level = document.getElementById("hudLevel");
const hud_ducks = document.getElementById("hudDucks");

function place_hud_element(element, x, y) {
    element.style.left = `${100 * x / root.w}%`;
    element.style.top = `${100 * y / root.h}%`;
}
place_hud_element(hud_level, HUD_TEXT_X, ui.y + ui.h * 0.2);
place_hud_element(hud_ducks, HUD_TEXT_X, ui.y + ui.h * 0.55);

function set_text(element, text) {
    if (element.textContent !== text) {
        element.textContent = text;
    }
}

function update_hud() {
    if (game.won) {
        set_text(hud_level, "You win!");
        set_text(hud_ducks, `All ${LEVELS.length} levels cleared`);
    } else {
        set_text(hud_level, `Level ${level.number + 1} of ${LEVELS.length}`);
        set_text(hud_ducks, `Ducks left: ${ducks_remaining()} of ${level.total}`);
    }
}

function draw() {
    // Scene, then post passes, all at scene resolution.
    begin_gl_post_chain(gl, post_chain);
    draw_scene();

    // Back to the canvas. Everything below is in canvas pixels.
    bind_default_gl_framebuffer(gl, canvas.width, canvas.height);
    gl.clearColor(0.0, 0.0, 0.0, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Play field: the finished scene texture.
    set_shader_resolution(gl, composite_shader, canvas.width, canvas.height);
    bind_shader_channel(gl, composite_shader, 0, gl_post_chain_result(post_chain).tex);
    draw_quad(play_field);

    draw_ui();
    update_hud();
}

//////////////////////////////////////////////////////////////////////
// Input
//////////////////////////////////////////////////////////////////////
canvas.addEventListener("mousedown", (e) => {
    // offsetX and offsetY are in CSS pixels. The canvas can be displayed at a
    // different size from its drawing buffer, so scale into canvas pixels.
    const x = e.offsetX * canvas.width / canvas.clientWidth;
    const y = e.offsetY * canvas.height / canvas.clientHeight;
    const id = pick(x, y);
    console.log("picked object id", id);

    // A duck's id is 2 + its index in ducks. Hitting a flying duck counts it and
    // starts its hit animation: it turns red, pauses, then falls.
    const duck_index = id - 2;
    if (duck_index >= 0 && duck_index < ducks.length && ducks[duck_index].state === DUCK_FLYING) {
        ducks[duck_index].state = DUCK_HIT;
        ducks[duck_index].state_time = 0.0;
        level.hit++;
    }
});

//////////////////////////////////////////////////////////////////////
// Loop
//////////////////////////////////////////////////////////////////////
const fps_element = document.getElementById("fps");
const FPS_WINDOW_SECONDS = 0.5;
let fps_window_time = 0;
let fps_window_frames = 0;

// Averages over a short window so the readout is legible.
function track_fps(dt) {
    fps_window_time += dt;
    fps_window_frames++;
    if (fps_window_time >= FPS_WINDOW_SECONDS) {
        const fps = fps_window_frames / fps_window_time;
        const frame_ms = 1000 * fps_window_time / fps_window_frames;
        if (fps_element) {
            fps_element.textContent = `${fps.toFixed(0)} fps (${frame_ms.toFixed(1)} ms)`;
        }
        fps_window_time = 0;
        fps_window_frames = 0;
    }
}

let last_timestamp = null;

// The game stands still while the window is unfocused or the tab is hidden.
// A hidden tab stops getting animation frames altogether, so the first frame
// back would see one huge delta. Resetting last_timestamp on any focus or
// visibility change makes that frame's delta zero instead.
const game_is_paused = () => document.hidden || !document.hasFocus();
const reset_frame_clock = () => { last_timestamp = null; };
window.addEventListener("focus", reset_frame_clock);
window.addEventListener("blur", reset_frame_clock);
document.addEventListener("visibilitychange", reset_frame_clock);

function frame(timestamp) {
    // Timestamps are in milliseconds.
    if (last_timestamp === null) {
        last_timestamp = timestamp;
    }

    if (game_is_paused()) {
        // Keep the clock current so there's no jump on resume, but don't advance time.
        last_timestamp = timestamp;
        state.delta_time = 0.0;
        draw();
        requestAnimationFrame(frame);
        return;
    }

    state.delta_time = (timestamp - last_timestamp) / 1000;
    state.time += state.delta_time;
    last_timestamp = timestamp;
    track_fps(state.delta_time);

    update_ducks(state.delta_time);
    draw();
    state.frame++;
    requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
