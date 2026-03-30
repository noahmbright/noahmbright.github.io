// https://toji.dev/webgpu-best-practices/bind-groups
// Bind groups at lower indices should have the values that change LEAST often. 
// The bind group index should correlate with change frequency :)
// Per frame -> per material -> per draw is a common split
export async function getWebGPU(canvas) {
    if (!navigator.gpu) {
        throw new Error("WebGPU not supported on this browser.");
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
        throw new Error("No appropriate GPUAdapter found.");
    }
    const device = await adapter.requestDevice();
    const context = canvas.getContext("webgpu");
    if (!context) {
        throw new Error("Canvas does not support WebGPU");
    }
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({
        device: device,
        format: format,
    });
    const bindGroupLayouts = new Map;
    return { device, context, format, bindGroupLayouts };
}
export async function beginFrame(gpu) {
    const enc = gpu.device.createCommandEncoder();
    return enc;
}
export async function endFrame(gpu, enc) {
    gpu.device.queue.submit([enc.finish()]);
}
export function makeVertexBuffer(gpu, size, label) {
    return gpu.device.createBuffer({
        label: label,
        size: size,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
}
export function makeVertexAttribute() {
    return {
        format: "float32x2",
        offset: 0,
        shaderLocation: 0, // 0 to 15
    };
}
export function makeUniformBuffer(gpu, label, size) {
    return gpu.device.createBuffer({
        label: label,
        size: size,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
}
export function makeStorageBuffer(gpu, label, size) {
    return gpu.device.createBuffer({
        label: label,
        size: size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
}
export function makeReadableStorageBuffer(gpu, label, size) {
    return gpu.device.createBuffer({
        label: label,
        size: size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
}
export function makeMappedBuffer(gpu, label, size) {
    return gpu.device.createBuffer({
        label: label,
        size: size,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
}
export async function readMappedBuffer(buffer, size) {
    await buffer.mapAsync(GPUMapMode.READ);
    const raw = buffer.getMappedRange(0, size).slice(0);
    buffer.unmap();
    return raw;
}
// Generic one-shot readback for any COPY_SRC-capable buffer. No pre-wired
// readback buffer needed — creates one, copies, maps, and cleans up itself.
export async function readBuffer(gpu, buffer, size) {
    const readback = gpu.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = gpu.device.createCommandEncoder();
    enc.copyBufferToBuffer(buffer, 0, readback, 0, size);
    gpu.device.queue.submit([enc.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const data = readback.getMappedRange(0, size).slice(0);
    readback.unmap();
    readback.destroy();
    return data;
}
// Reads the exact composited pixel at (x, y) off a canvas — works on a
// WebGPU-backed canvas too, since drawImage just reads whatever's composited.
// NOTE: unreliable on some browsers for WebGPU-backed canvases — prefer
// capturePixel/readCapturedPixel below, which goes through the real GPU texture.
export function readCanvasPixel(canvas, x, y) {
    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const ctx = tmp.getContext("2d");
    ctx.drawImage(canvas, 0, 0);
    return ctx.getImageData(x, y, 1, 1).data;
}
// Copies one pixel from the canvas's current texture into a 256-byte-aligned
// readback buffer, as part of the current frame's encoder. Call this once per
// frame (after your render pass) with wherever you want to inspect; read the
// result anytime after with readCapturedPixel.
export function capturePixel(gpu, enc, readback, x, y) {
    enc.copyTextureToBuffer({ texture: gpu.context.getCurrentTexture(), origin: { x, y, z: 0 } }, { buffer: readback, bytesPerRow: 256 }, { width: 1, height: 1 });
}
export function makePixelReadback(gpu) {
    return gpu.device.createBuffer({ size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
}
export async function readCapturedPixel(readback) {
    await readback.mapAsync(GPUMapMode.READ);
    const data = new Uint8Array(readback.getMappedRange(0, 4).slice(0));
    readback.unmap();
    return data;
}
// Prints a flat per-cell array as a readable grid via console.table.
// valuesPerCell=1 for plain scalars (e.g. board), 2 for vec2f-style pairs.
export function logGrid(values, width, height, valuesPerCell = 1) {
    const rows = [];
    for (let y = 0; y < height; y++) {
        const row = [];
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * valuesPerCell;
            row.push(valuesPerCell === 1 ? values[i] : `${values[i].toFixed(2)},${values[i + 1].toFixed(2)}`);
        }
        rows.push(row);
    }
    console.table(rows);
}
export async function makeRenderPipeline(gpu, label, shaderSource, bindGroupLayouts, buffers, depthStencil) {
    const shaderModule = gpu.device.createShaderModule({
        label: `${label} Graphics Shader`,
        code: shaderSource,
    });
    const pipelineLayout = gpu.device.createPipelineLayout({
        label: `${label} Render Pipeline Layout`,
        bindGroupLayouts: bindGroupLayouts,
    });
    return gpu.device.createRenderPipeline({
        label: `${label} Render Pipeline`,
        layout: pipelineLayout,
        vertex: { module: shaderModule, entryPoint: "vertexMain", buffers },
        fragment: {
            module: shaderModule,
            entryPoint: "fragmentMain",
            targets: [{ format: gpu.format }] // TODO not modular
        },
        primitive: { topology: "triangle-list" },
        depthStencil
    });
}
export async function makeComputePipeline(gpu, label, shaderSource, bindGroupLayouts) {
    console.log(bindGroupLayouts);
    const shaderModule = gpu.device.createShaderModule({
        label: `${label} Compute Shader`,
        code: shaderSource,
    });
    const pipelineLayout = gpu.device.createPipelineLayout({
        label: `${label} Compute Pipeline Layout`,
        bindGroupLayouts
    });
    return gpu.device.createComputePipeline({
        label: `${label} Compute Pipeline`,
        layout: pipelineLayout,
        compute: {
            module: shaderModule,
            entryPoint: "computeMain",
        }
    });
}
// group, binding, space, access, name, type
// For buffers:
// @group(group) @binding(binding) var <space(, access)> name: type
//
// For samplers/textures: (type == sampler, texture_2d<f32>, etc.)
// @group(group) @binding(binding) var name: type;
function makeBinding(groups, outBinding) {
    outBinding.binding = groups.binding;
    // Texture or sampler
    if (groups.space === undefined) {
        if (groups.type == "sampler") {
            outBinding.visibility = GPUShaderStage.FRAGMENT;
            outBinding.sampler = {};
        }
        else if (groups.type == "texture_2d<f32>") { // Too restrictive here.
            outBinding.visibility = GPUShaderStage.FRAGMENT;
            outBinding.texture = {};
        }
        else {
            console.log(`Unrecognized type ${groups.type} for binding without address space specified.`);
            return;
        }
    }
    // Buffer
    // Not parsing usages using legitimate shader stage tags.
    // Only marking read_write as definitely only compute.
    const allVisibility = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE;
    outBinding.visibility = allVisibility;
    if (groups.space === "uniform") {
        outBinding.buffer = { type: "uniform" };
    }
    else if (groups.space === "storage") {
        if (groups.access === "read_write") {
            outBinding.visibility = GPUShaderStage.COMPUTE;
            outBinding.buffer = { type: "storage" };
        }
        else {
            outBinding.buffer = { type: "read-only-storage" };
        }
    }
}
function accumulateAttributeOffsets(inAttributes) {
    let arrayStride = 0;
    let attributes = [];
    for (const attribute of inAttributes) {
        let newAttribute = {
            offset: arrayStride,
            format: attribute.format,
            shaderLocation: Number(attribute.shaderLocation),
        };
        if (attribute.format == "float32x2") {
            arrayStride += 8;
        }
        else {
            console.log(`Unrecognized attribute format ${attribute.format}`);
        }
        attributes.push(newAttribute);
    }
    return { arrayStride, attributes };
}
export async function makeInstanceBinding(inAttributes) {
    const { arrayStride, attributes } = accumulateAttributeOffsets(inAttributes);
    return { arrayStride, stepMode: "instance", attributes };
}
export async function makeVertexBinding(inAttributes) {
    const { arrayStride, attributes } = accumulateAttributeOffsets(inAttributes);
    return { arrayStride, stepMode: "vertex", attributes };
}
export async function reflectShader(gpu, shaderSource) {
    const vertexCount = [...shaderSource.matchAll(/@vertex\b/g)].length;
    const fragmentCount = [...shaderSource.matchAll(/@fragment\b/g)].length;
    const computeCount = [...shaderSource.matchAll(/@compute\b/g)].length;
    const isCompute = computeCount > 0;
    const isRender = vertexCount > 0 || fragmentCount > 0;
    if (isCompute) {
        if (isRender) {
            throw new Error(`Shader has @compute stage, but also ${vertexCount} @vertex and ${fragmentCount} @fragment`);
        }
        if (computeCount > 1) {
            throw new Error(`Shader has more than 1 @compute stage`);
        }
    }
    if (isRender) {
        if (vertexCount == 0 || fragmentCount == 0) {
            throw new Error(`Render pipeline is missing a stage: ${vertexCount} @vertex and ${fragmentCount} @fragment`);
        }
        if (vertexCount > 1 || fragmentCount > 1) {
            throw new Error(`Render pipeline has too many of a stage: ${vertexCount} @vertex and ${fragmentCount} @fragment`);
        }
    }
    const BINDING_RE = /@group\((?<group>\d+)\)\s*@binding\((?<binding>\d+)\)\s*var\s*(?:<(?<space>\w+)(?:\s*,\s*(?<access>\w+))?>)?\s*(?<name>\w+)\s*:\s*(?<type>[\w<>]+)/g;
    const bindGroupMap = new Map();
    for (const m of shaderSource.matchAll(BINDING_RE)) {
        console.log(m.groups);
        const groupIdx = Number(m.groups.group);
        if (!bindGroupMap.has(groupIdx)) {
            bindGroupMap.set(groupIdx, new Map());
        }
        const group = bindGroupMap.get(groupIdx);
        const bindingIdx = m.groups.binding;
        if (group.has(bindingIdx)) {
            console.log(`Group ${groupIdx} has repeat binding ${bindingIdx}`);
            continue;
        }
        let binding = {};
        makeBinding(m.groups, binding);
        group.set(bindingIdx, binding);
    }
    const bindingIndices = [...bindGroupMap.keys()].sort();
    const len = bindingIndices.length;
    if (len > 0 && (len - 1) !== bindingIndices[len - 1]) {
        throw new Error(`Shader does not have continuous group indices starting from 0: ${bindingIndices}`);
    }
    let bindGroupLayouts = new Array(len);
    for (const [groupIdx, group] of bindGroupMap) {
        let entries = [];
        for (const [_, binding] of group) {
            entries.push(binding);
        }
        ;
        const key = JSON.stringify(entries);
        const cached = gpu.bindGroupLayouts.get(key);
        if (cached) {
            bindGroupLayouts[groupIdx] = cached;
        }
        else {
            const label = entries.map((e) => {
                if (e.buffer)
                    return `buf:${e.buffer.type}`;
                if (e.sampler)
                    return "sampler";
                if (e.texture)
                    return "texture";
                return "?";
            }).join(",");
            const bindGroupLayout = gpu.device.createBindGroupLayout({ label, entries });
            bindGroupLayouts[groupIdx] = bindGroupLayout;
            gpu.bindGroupLayouts.set(key, bindGroupLayout);
        }
    }
    // @location(location) name: type,
    const VERTEX_IN_RE = /struct\s+VertexIn\s*\{([^}]*)\}/;
    const ATTR_RE = /@location\((?<location>\d+)\)\s+(?<name>\w+)\s*:\s*(?<type>[\w<>]+)/g;
    const vertInMatch = shaderSource.match(VERTEX_IN_RE);
    let vertexAttributes = [];
    if (vertInMatch) {
        const body = vertInMatch[1];
        let format = "";
        for (const m of [...body.matchAll(ATTR_RE)]) {
            if (m.groups.type == "vec2f") {
                format = "float32x2";
            }
            else {
                console.log(`Unrecognized type ${m.groups.type} for vertex attribute.`);
            }
            vertexAttributes.push({ format, offset: 0, shaderLocation: m.groups.location });
        }
    }
    return { bindGroupLayouts, vertexAttributes };
}
async function loadImageBitmap(url) {
    const res = await fetch(url);
    const blob = await res.blob();
    return await createImageBitmap(blob, { colorSpaceConversion: 'none' });
}
export async function uploadTextureFromUrl(gpu, url) {
    const source = await loadImageBitmap(url);
    const texture = gpu.device.createTexture({
        label: url,
        format: 'rgba8unorm',
        size: [source.width, source.height],
        usage: GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.RENDER_ATTACHMENT,
    });
    gpu.device.queue.copyExternalImageToTexture({ source, flipY: true }, { texture }, { width: source.width, height: source.height });
    return texture;
}
export async function makeDepthTexture(gpu, size) {
    return gpu.device.createTexture({
        size,
        format: "depth24plus",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
}
export function makeDepthStencil(compareFunction) {
    return {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: compareFunction,
    };
}
export const quadVertexPositions = `array(
        vec2f(-0.5, -0.5),
        vec2f( 0.5, -0.5),
        vec2f( 0.5,  0.5),

        vec2f( 0.5,  0.5),
        vec2f(-0.5,  0.5),
        vec2f(-0.5, -0.5),
    );
`;
// One oversized triangle covering all of clip space (and then some), so a
// single triangle_list draw(3) with no vertex buffer fills the whole screen,
// no diagonal seam like a two-triangle quad would have. UV = pos * 0.5 + 0.5.
export const fullscreenTrianglePositions = `array(
        vec2f(-1.0, -1.0),
        vec2f(-1.0,  3.0),
        vec2f( 3.0, -1.0),
    );
`;
// bindingsSrc: caller's @group/@binding declarations (WGSL text).
// mainImageSrc: caller's `fn mainImage(uv: vec2f) -> vec4f { ... }` (WGSL text).
// bindGroups: real GPUBindGroup objects matching those bindings, used at render time.
export async function shadertoyMake(gpu, label, bindingsSrc, mainImageSrc, bindGroups) {
    const source = `
${bindingsSrc}

struct VertexOut {
    @builtin(position) pos : vec4f,
    @location(0)       uv  : vec2f,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertIdx: u32) -> VertexOut {
    let positions = ${fullscreenTrianglePositions};
    let localPos = positions[vertIdx];
    var out: VertexOut;
    out.pos = vec4f(localPos, 0.0, 1.0);
    out.uv = localPos * 0.5 + 0.5;
    return out;
}

${mainImageSrc}

@fragment
fn fragmentMain(in: VertexOut) -> @location(0) vec4f {
    return mainImage(in.uv);
}
`;
    const { bindGroupLayouts } = await reflectShader(gpu, source);
    const pipeline = await makeRenderPipeline(gpu, label, source, bindGroupLayouts, [], undefined);
    return { pipeline, bindGroups };
}
// Caller owns the pass (and sets its own viewport beforehand) — this just
// binds the pipeline/bind groups and issues the draw.
export function shadertoyRender(shadertoy, pass) {
    pass.setPipeline(shadertoy.pipeline);
    shadertoy.bindGroups.forEach((bg, i) => pass.setBindGroup(i, bg));
    pass.draw(3);
}
