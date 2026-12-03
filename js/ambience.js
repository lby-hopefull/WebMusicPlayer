// ========== 背景：网格渐变渲染器 ==========
// 参照《网格渐变渲染器背景颜色方案》实现（无预设库，网格用随机生成）：
//   封面 → 32×32 降采样 → 对比度/饱和度/亮度调色 → 堆叠盒式模糊 → WebGL 纹理
//   → 双三次 Hermite 网格扭曲 UV → 片元旋转/音量缩放/抖动/暗角
//   → 离屏 FBO 两 pass 上屏，换歌 500ms 交叉淡化。
// 关键点：网格顶点色默认全白，颜色全部来自「扭曲后的 UV 去封面纹理上采样」，
// 所以背景永远与当前封面同色系；每首歌的网格形态随机，不会重复。

const AMBIENT_TEX_SIZE = 32;          // 封面降采样尺寸
const AMBIENT_SUBDIV = 50;            // 每两个控制点之间的细分段数
const AMBIENT_RENDER_SCALE = 0.75;    // 物理分辨率 = CSS × dpr × 该比例
const AMBIENT_MAX_FPS = 60;
const AMBIENT_FADE_MS = 500;          // 换歌交叉淡化时长
const AMBIENT_ROTATION_MS = 120000;   // UV 旋转一圈的时长：越大越慢
const AMBIENT_BLUR_RADIUS = 2;        // 堆叠模糊半径
const AMBIENT_BLUR_ITERATIONS = 4;

const ambientLayer = document.getElementById('ambient');
const ambientCanvas = document.getElementById('ambientCanvas');

let ambientSourceKey = '';
let ambientLastRawImage = null;       // 32×32 原始像素，换主题时重新调色
let ambientStates = [];               // { vbo, ibo, indexCount, tex, alpha, target }
let ambientTick = 0;                  // 时间驱动的 UV 旋转（毫秒，已乘流速）
let ambientLastFrame = 0;
let ambientLastRender = 0;
let ambientRaf = null;
let ambientVolume = 0;                // 低频音量，当前播放器未接分析器，恒为 0
let ambientAspect = 1;
let ambientSize = { cssW: 0, cssH: 0, pw: 0, ph: 0 };

// ---------- WebGL 资源 ----------
let ambientGl = null;
let meshProg = null;
let quadProg = null;
let quadBuf = null;
let fbo = null;
let fboTex = null;
let ambientReady = false;
const meshLoc = {};
const meshAttr = {};
const quadLoc = {};
const quadAttr = {};

const MESH_VS = `
attribute vec2 a_pos;
attribute vec3 a_color;
attribute vec2 a_uv;
uniform float u_aspect;
varying vec2 v_uv;
varying vec3 v_color;
void main() {
  vec2 p = a_pos;
  if (u_aspect > 1.0) { p.y *= u_aspect; }
  else { p.x /= u_aspect; }
  v_uv = a_uv;
  v_color = a_color;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const MESH_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D u_texture;
uniform float u_volume;
uniform float u_cosAngle;
uniform float u_sinAngle;
uniform float u_alpha;
varying vec2 v_uv;
varying vec3 v_color;

float gradientNoise(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  float volumeEffect = u_volume * 2.0;
  vec2 centeredUV = v_uv - vec2(0.2);
  vec2 rotatedUV = vec2(
    u_cosAngle * centeredUV.x - u_sinAngle * centeredUV.y,
    u_sinAngle * centeredUV.x + u_cosAngle * centeredUV.y);
  vec2 finalUV = rotatedUV * max(0.001, 1.0 - volumeEffect) + vec2(0.5);
  vec4 result = texture2D(u_texture, finalUV);

  float alphaVolumeFactor = u_alpha * max(0.5, 1.0 - u_volume * 0.5);
  result.rgb *= v_color * alphaVolumeFactor;
  result.a *= alphaVolumeFactor;

  // 抖动：把 8bit 输出的量化误差打散，避免大面积渐变出现色带
  float dither = (1.0 / 255.0) * gradientNoise(gl_FragCoord.xy) - 0.5 / 255.0;
  result.rgb += vec3(dither);

  // 暗角：中心 100% → 边缘 60%，聚焦歌词区并压暗四周
  float dist = distance(v_uv, vec2(0.5));
  float vignette = smoothstep(0.8, 0.3, dist);
  result.rgb *= 0.6 + vignette * 0.4;

  gl_FragColor = result;
}`;

const QUAD_VS = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const QUAD_FS = `
precision mediump float;
uniform sampler2D u_fbo;
uniform float u_alpha;
varying vec2 v_uv;
void main() {
  vec4 c = texture2D(u_fbo, v_uv);
  gl_FragColor = vec4(c.rgb, c.a * u_alpha);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn('背景着色器编译失败：', gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl, vsSource, fsSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) return null;
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn('背景着色器链接失败：', gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function initAmbientGl() {
  if (!ambientCanvas) return false;
  const gl = ambientCanvas.getContext('webgl', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false
  }) || ambientCanvas.getContext('experimental-webgl');
  if (!gl) {
    console.warn('浏览器不支持 WebGL，背景退回主题底色');
    return false;
  }
  ambientGl = gl;
  meshProg = createProgram(gl, MESH_VS, MESH_FS);
  quadProg = createProgram(gl, QUAD_VS, QUAD_FS);
  if (!meshProg || !quadProg) return false;

  ['u_aspect', 'u_volume', 'u_cosAngle', 'u_sinAngle', 'u_alpha', 'u_texture']
    .forEach(name => { meshLoc[name] = gl.getUniformLocation(meshProg, name); });
  ['a_pos', 'a_color', 'a_uv']
    .forEach(name => { meshAttr[name] = gl.getAttribLocation(meshProg, name); });
  ['u_fbo', 'u_alpha'].forEach(name => { quadLoc[name] = gl.getUniformLocation(quadProg, name); });
  quadAttr.pos = gl.getAttribLocation(quadProg, 'a_pos');

  quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  ambientReady = true;
  resizeAmbient();
  return true;
}

function resizeAmbient() {
  if (!ambientReady) return;
  const gl = ambientGl;
  const cssW = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
  const cssH = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
  const dpr = Math.min(2, window.devicePixelRatio || 1) * AMBIENT_RENDER_SCALE;
  const pw = Math.max(1, Math.round(cssW * dpr));
  const ph = Math.max(1, Math.round(cssH * dpr));

  ambientSize = { cssW, cssH, pw, ph };
  ambientAspect = cssW / cssH;
  if (ambientCanvas.width !== pw) ambientCanvas.width = pw;
  if (ambientCanvas.height !== ph) ambientCanvas.height = ph;

  if (fboTex) gl.deleteTexture(fboTex);
  if (fbo) gl.deleteFramebuffer(fbo);
  fboTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, fboTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, pw, ph, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

// ---------- 封面预处理 ----------
const reduceCanvas = document.createElement('canvas');
reduceCanvas.width = AMBIENT_TEX_SIZE;
reduceCanvas.height = AMBIENT_TEX_SIZE;
const reduceCtx = reduceCanvas.getContext('2d', { willReadFrequently: true });

function boxBlurPixels(px, w, h, radius) {
  const tmp = new Uint8ClampedArray(px.length);
  const win = radius * 2 + 1;
  const clamp = (v, min, max) => v < min ? min : (v > max ? max : v);
  // 水平
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let x = -radius; x <= radius; x++) sum += px[(row + clamp(x, 0, w - 1)) * 4 + c];
      for (let x = 0; x < w; x++) {
        tmp[(row + x) * 4 + c] = sum / win;
        sum += px[(row + clamp(x + radius + 1, 0, w - 1)) * 4 + c]
             - px[(row + clamp(x - radius, 0, w - 1)) * 4 + c];
      }
    }
  }
  // 垂直
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let y = -radius; y <= radius; y++) sum += tmp[(clamp(y, 0, h - 1) * w + x) * 4 + c];
      for (let y = 0; y < h; y++) {
        px[(y * w + x) * 4 + c] = sum / win;
        sum += tmp[(clamp(y + radius + 1, 0, h - 1) * w + x) * 4 + c]
             - tmp[(clamp(y - radius, 0, h - 1) * w + x) * 4 + c];
      }
    }
  }
}

// 读取主题侧的两个调节量：--color-keep（保留封面原色的比例）与
// --ambient-mix（与之混合的主题底色），沿用旧的配置入口
function readAmbientTuning() {
  const styles = getComputedStyle(document.documentElement);
  const keepRaw = parseFloat(styles.getPropertyValue('--color-keep'));
  return {
    keep: Number.isFinite(keepRaw) ? Math.min(1, Math.max(0, keepRaw)) : 1,
    base: parseCssColor(styles.getPropertyValue('--ambient-mix'), [255, 255, 255])
  };
}

function parseCssColor(raw, fallback) {
  const str = String(raw || '').trim();
  const hex = str.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map(ch => ch + ch).join('');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = str.match(/rgba?\(([^)]+)\)/i);
  if (rgb) {
    const nums = rgb[1].split(/[,\s/]+/).map(Number).filter(n => Number.isFinite(n));
    if (nums.length >= 3) return [nums[0], nums[1], nums[2]];
  }
  return fallback;
}

// 主题相关的调色参数：
// 深色主题压暗、拉高饱和，白色歌词可读；浅色主题提亮、降饱和并混入少量白，
// 让深色歌词仍然清晰。两套参数都作用在同一张封面纹理上。
function ambientGrading() {
  const light = document.documentElement.getAttribute('data-theme') !== 'dark';
  return light
    ? { pre: 0.5, sat: 1.35, post: 1.1, brightness: 1.1, whiten: 0.35 }
    : { pre: 0.4, sat: 1.5, post: 1.7, brightness: 0.75, whiten: 0 };
}

// 逐像素调色链（深色主题数值）：contrast(0.4) → saturate(3) → contrast(1.7)
// → brightness(0.75)。中间值不做 clamp，写回 Uint8ClampedArray 时自动截断。
function gradeImageData(raw) {
  const w = raw.width;
  const h = raw.height;
  const image = new ImageData(new Uint8ClampedArray(raw.data), w, h);
  const px = image.data;
  const g = ambientGrading();
  const tuning = readAmbientTuning();
  for (let i = 0; i < px.length; i += 4) {
    let r = (px[i] - 128) * g.pre + 128;
    let gr = (px[i + 1] - 128) * g.pre + 128;
    let b = (px[i + 2] - 128) * g.pre + 128;
    const gray = r * 0.3 + gr * 0.59 + b * 0.11;
    r = gray * -(g.sat - 1) + r * g.sat;
    gr = gray * -(g.sat - 1) + gr * g.sat;
    b = gray * -(g.sat - 1) + b * g.sat;
    r = ((r - 128) * g.post + 128) * g.brightness;
    gr = ((gr - 128) * g.post + 128) * g.brightness;
    b = ((b - 128) * g.post + 128) * g.brightness;
    // 浅色主题混入少量白，让背景更接近浅灰而不是纯色块
    if (g.whiten > 0) {
      r = r * (1 - g.whiten) + 255 * g.whiten;
      gr = gr * (1 - g.whiten) + 255 * g.whiten;
      b = b * (1 - g.whiten) + 255 * g.whiten;
    }
    // 按 --color-keep 与主题底色混合；默认 1 即完全保留处理后的封面色
    if (tuning.keep < 1) {
      const k = tuning.keep;
      r = r * k + tuning.base[0] * (1 - k);
      gr = gr * k + tuning.base[1] * (1 - k);
      b = b * k + tuning.base[2] * (1 - k);
    }
    px[i] = r;
    px[i + 1] = gr;
    px[i + 2] = b;
  }
  for (let n = 0; n < AMBIENT_BLUR_ITERATIONS; n++) {
    boxBlurPixels(px, w, h, AMBIENT_BLUR_RADIUS);
  }
  return image;
}

// 把封面缩到 32×32，保留未调色的原始像素（换主题时可重新调色，不用再读图）
function reduceCoverImage(img) {
  reduceCtx.clearRect(0, 0, AMBIENT_TEX_SIZE, AMBIENT_TEX_SIZE);
  reduceCtx.drawImage(img, 0, 0, AMBIENT_TEX_SIZE, AMBIENT_TEX_SIZE);
  return reduceCtx.getImageData(0, 0, AMBIENT_TEX_SIZE, AMBIENT_TEX_SIZE);
}

function createAmbientTexture(imageData) {
  const gl = ambientGl;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imageData);
  // 32×32 是 2 的幂，可以安全使用 MIRRORED_REPEAT
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
  return tex;
}

// ---------- 网格生成 ----------
// 控制点：边界固定，内部点随机扰动后做多轮 3×3 高斯平滑，保证网格不自交。
// 切向量由随机旋转角（±60°）与缩放（0.8–1.2 格距）合成。
function generateControlPoints(cellsX, cellsY) {
  const stepX = 2 / cellsX;
  const stepY = 2 / cellsY;
  let grid = [];
  for (let i = 0; i <= cellsY; i++) {
    const row = [];
    for (let j = 0; j <= cellsX; j++) {
      const onTB = i === 0 || i === cellsY;   // 上下边
      const onLR = j === 0 || j === cellsX;   // 左右边
      const edge = onTB || onLR;
      const jitterX = edge ? 0 : (Math.random() - 0.5) * stepX * 0.9;
      const jitterY = edge ? 0 : (Math.random() - 0.5) * stepY * 0.9;
      // 边界点落在边上的那条切向必须与边平行、且长度正好一格，
      // 否则 Hermite 曲面会把边向内拉，屏幕四角露出底色
      const uRot = onTB ? 0 : (Math.random() - 0.5) * (Math.PI / 3);
      const vRot = onLR ? 0 : (Math.random() - 0.5) * (Math.PI / 3);
      const uScale = stepX * (onTB ? 1 : 0.8 + Math.random() * 0.4);
      const vScale = stepY * (onLR ? 1 : 0.8 + Math.random() * 0.4);
      row.push({
        x: -1 + j * stepX + jitterX,
        y: -1 + i * stepY + jitterY,
        ux: Math.cos(uRot) * uScale,
        uy: Math.sin(uRot) * uScale,
        vx: -Math.sin(vRot) * vScale,
        vy: Math.cos(vRot) * vScale
      });
    }
    grid.push(row);
  }

  const kernel = [[1, 2, 1], [2, 4, 2], [1, 2, 1]];
  for (let round = 0; round < 4; round++) {
    const next = grid.map(row => row.map(p => ({ ...p })));
    for (let i = 1; i < cellsY; i++) {
      for (let j = 1; j < cellsX; j++) {
        let sx = 0, sy = 0;
        for (let di = -1; di <= 1; di++) {
          for (let dj = -1; dj <= 1; dj++) {
            const weight = kernel[di + 1][dj + 1];
            sx += grid[i + di][j + dj].x * weight;
            sy += grid[i + di][j + dj].y * weight;
          }
        }
        next[i][j].x = sx / 16;
        next[i][j].y = sy / 16;
      }
    }
    grid = next;
  }
  return grid;
}

function hermite1D(u) {
  const u2 = u * u;
  const u3 = u2 * u;
  return [2 * u3 - 3 * u2 + 1, -2 * u3 + 3 * u2, u3 - 2 * u2 + u, u3 - u2];
}

// 双三次 Hermite 求位置（hu / hv 为已算好的 1D 基向量）。
// p00=(u0,v0) p01=(u1,v0) p10=(u0,v1) p11=(u1,v1)；
// 交叉项（u 切向 × v 切向）为 0，与方案一致。
function evalHermite(p00, p01, p10, p11, hu, hv) {
  const x =
    hu[0] * (hv[0] * p00.x + hv[1] * p10.x + hv[2] * p00.vx + hv[3] * p10.vx) +
    hu[1] * (hv[0] * p01.x + hv[1] * p11.x + hv[2] * p01.vx + hv[3] * p11.vx) +
    hu[2] * (hv[0] * p00.ux + hv[1] * p10.ux) +
    hu[3] * (hv[0] * p01.ux + hv[1] * p11.ux);
  const y =
    hu[0] * (hv[0] * p00.y + hv[1] * p10.y + hv[2] * p00.vy + hv[3] * p10.vy) +
    hu[1] * (hv[0] * p01.y + hv[1] * p11.y + hv[2] * p01.vy + hv[3] * p11.vy) +
    hu[2] * (hv[0] * p00.uy + hv[1] * p10.uy) +
    hu[3] * (hv[0] * p01.uy + hv[1] * p11.uy);
  return [x, y];
}

function buildAmbientMesh(grid, cellsX, cellsY) {
  const gl = ambientGl;
  const subdiv = Math.max(8, Math.min(AMBIENT_SUBDIV, Math.floor(255 / Math.max(cellsX, cellsY))));
  const vertsX = cellsX * subdiv + 1;
  const vertsY = cellsY * subdiv + 1;
  const stride = 7;
  const positions = new Float32Array(vertsX * vertsY * stride);

  let offset = 0;
  // 1D 基向量只与细分位置有关，先按 0..subdiv 算好表，逐顶点只做查表与乘加
  const huTable = [];
  for (let i = 0; i <= subdiv; i++) huTable.push(hermite1D(i / subdiv));
  for (let vy = 0; vy < vertsY; vy++) {
    const cellI = Math.min(cellsY - 1, Math.floor(vy / subdiv));
    const v = vy / subdiv - cellI;
    const hv = huTable[vy - cellI * subdiv];
    for (let vx = 0; vx < vertsX; vx++) {
      const cellJ = Math.min(cellsX - 1, Math.floor(vx / subdiv));
      const u = vx / subdiv - cellJ;
      const hu = huTable[vx - cellJ * subdiv];
      const p00 = grid[cellI][cellJ];
      const p01 = grid[cellI][cellJ + 1];
      const p10 = grid[cellI + 1][cellJ];
      const p11 = grid[cellI + 1][cellJ + 1];
      const [x, y] = evalHermite(p00, p01, p10, p11, hu, hv);
      positions[offset++] = x;
      positions[offset++] = y;
      positions[offset++] = 1;   // 顶点色默认白，颜色全部来自纹理采样
      positions[offset++] = 1;
      positions[offset++] = 1;
      positions[offset++] = (cellJ + u) / cellsX;
      positions[offset++] = 1 - (cellI + v) / cellsY;
    }
  }

  const quadsX = cellsX * subdiv;
  const quadsY = cellsY * subdiv;
  const indices = new Uint16Array(quadsX * quadsY * 6);
  let k = 0;
  for (let y = 0; y < quadsY; y++) {
    for (let x = 0; x < quadsX; x++) {
      const a = y * vertsX + x;
      const b = a + 1;
      const c = a + vertsX;
      const d = c + 1;
      indices[k++] = a; indices[k++] = b; indices[k++] = c;
      indices[k++] = b; indices[k++] = d; indices[k++] = c;
    }
  }

  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

  return { vbo, ibo, indexCount: indices.length };
}

function createAmbientState(imageData) {
  // 竖屏 5×5、横屏 4×4（方案里的推荐尺寸）
  const cellsX = ambientAspect < 1 ? 5 : 4;
  const cellsY = cellsX;
  const grid = generateControlPoints(cellsX, cellsY);
  const mesh = buildAmbientMesh(grid, cellsX, cellsY);
  return {
    vbo: mesh.vbo,
    ibo: mesh.ibo,
    indexCount: mesh.indexCount,
    tex: createAmbientTexture(imageData),
    alpha: 0,
    target: 1
  };
}

function releaseAmbientState(state) {
  if (!ambientGl) return;
  if (state.vbo) ambientGl.deleteBuffer(state.vbo);
  if (state.ibo) ambientGl.deleteBuffer(state.ibo);
  if (state.tex) ambientGl.deleteTexture(state.tex);
}

// ---------- 渲染 ----------
function easeInOutSine(x) {
  return -(Math.cos(Math.PI * x) - 1) / 2;
}

function drawAmbientState(state, drawAlpha) {
  const gl = ambientGl;
  const { pw, ph } = ambientSize;

  // Pass A：离屏合成完整不透明画面（关闭混合，避免网格自相叠加出瑕疵）
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, pw, ph);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.disable(gl.BLEND);

  gl.useProgram(meshProg);
  const angle = (ambientTick / AMBIENT_ROTATION_MS + ambientVolume) * Math.PI * 2;
  gl.uniform1f(meshLoc.u_aspect, ambientAspect);
  gl.uniform1f(meshLoc.u_volume, ambientVolume);
  gl.uniform1f(meshLoc.u_cosAngle, Math.cos(angle));
  gl.uniform1f(meshLoc.u_sinAngle, Math.sin(angle));
  gl.uniform1f(meshLoc.u_alpha, 1);
  gl.uniform1i(meshLoc.u_texture, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, state.tex);

  gl.bindBuffer(gl.ARRAY_BUFFER, state.vbo);
  const stride = 7 * 4;
  gl.enableVertexAttribArray(meshAttr.a_pos);
  gl.vertexAttribPointer(meshAttr.a_pos, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(meshAttr.a_color);
  gl.vertexAttribPointer(meshAttr.a_color, 3, gl.FLOAT, false, stride, 8);
  gl.enableVertexAttribArray(meshAttr.a_uv);
  gl.vertexAttribPointer(meshAttr.a_uv, 2, gl.FLOAT, false, stride, 20);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.ibo);
  gl.drawElements(gl.TRIANGLES, state.indexCount, gl.UNSIGNED_SHORT, 0);

  // Pass B：全屏四边形按统一透明度混合上屏
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, pw, ph);
  gl.enable(gl.BLEND);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  gl.useProgram(quadProg);
  gl.uniform1i(quadLoc.u_fbo, 0);
  gl.uniform1f(quadLoc.u_alpha, drawAlpha);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, fboTex);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(quadAttr.pos);
  gl.vertexAttribPointer(quadAttr.pos, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

function clearAmbientCanvas() {
  if (!ambientReady) return;
  const gl = ambientGl;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, ambientSize.pw, ambientSize.ph);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
}

function renderAmbient(delta) {
  if (!ambientReady) return;
  if (!ambientStates.length) {
    clearAmbientCanvas();
    if (ambientLayer) ambientLayer.classList.add('is-empty');
    stopAmbientLoop();
    return;
  }
  // 交叉淡化：新状态淡入、旧状态淡出，淡出结束即释放纹理与顶点缓冲
  const step = delta / AMBIENT_FADE_MS;
  ambientStates = ambientStates.filter(state => {
    if (state.alpha < state.target) state.alpha = Math.min(state.target, state.alpha + step);
    else if (state.alpha > state.target) state.alpha = Math.max(state.target, state.alpha - step);
    if (state.target === 0 && state.alpha <= 0) {
      releaseAmbientState(state);
      return false;
    }
    return true;
  });

  clearAmbientCanvas();
  for (const state of ambientStates) {
    drawAmbientState(state, easeInOutSine(Math.min(1, Math.max(0, state.alpha))));
  }
}

function ambientLoop(now) {
  ambientRaf = requestAnimationFrame(ambientLoop);
  // 帧率上限，避免高刷屏空转
  if (ambientLastRender && now - ambientLastRender < 1000 / AMBIENT_MAX_FPS - 1) return;
  const delta = ambientLastFrame ? Math.min(100, now - ambientLastFrame) : 16;
  ambientLastFrame = ambientLastRender = now;
  if (!reduceAmbientMotion()) ambientTick += delta;   // 时间驱动 UV 慢旋转
  renderAmbient(delta);
}

function reduceAmbientMotion() {
  return typeof prefersReducedMotion === 'function' && prefersReducedMotion();
}

function startAmbientLoop() {
  if (ambientRaf !== null || !ambientReady || !ambientStates.length) return;
  if (reduceAmbientMotion()) {
    // 减少动态效果：直接落到目标透明度，只画一帧
    ambientStates.forEach(s => { s.alpha = s.target; });
    renderAmbient(0);
    return;
  }
  ambientLastFrame = 0;
  ambientLastRender = 0;
  ambientRaf = requestAnimationFrame(ambientLoop);
}

function stopAmbientLoop() {
  if (ambientRaf !== null) {
    cancelAnimationFrame(ambientRaf);
    ambientRaf = null;
  }
}

// ---------- 对外接口 ----------
function setAmbientAlbum(imageData) {
  if (!ambientReady) return;
  if (!imageData) {
    ambientLastRawImage = null;
    ambientSourceKey = '';
    ambientStates.forEach(state => { state.target = 0; });
    if (reduceAmbientMotion()) {
      ambientStates.forEach(releaseAmbientState);
      ambientStates = [];
    }
    startAmbientLoop();
    renderAmbient(0);
    return;
  }
  ambientLastRawImage = imageData;
  const state = createAmbientState(gradeImageData(imageData));
  ambientStates.forEach(s => { s.target = 0; });
  if (reduceAmbientMotion()) ambientStates.splice(0).forEach(releaseAmbientState);
  ambientStates.push(state);
  if (ambientLayer) ambientLayer.classList.remove('is-empty');
  startAmbientLoop();
}

function extractAmbientFrom(img) {
  if (!img || !ambientReady) return;
  const run = () => {
    if (!img.naturalWidth) return;
    const key = img.currentSrc || img.src;
    if (!key || key === ambientSourceKey) return;
    ambientSourceKey = key;
    try {
      setAmbientAlbum(reduceCoverImage(img));
    } catch (err) {
      // 取色失败不影响播放，背景退回主题底色
      console.warn('封面背景生成失败，保持主题底色：', err && err.message);
      resetAmbient();
    }
  };
  if (img.complete) run();
  else img.addEventListener('load', run, { once: true });
}

// 主题切换：用缓存的原始像素重新调色，只替换当前状态的纹理，网格保持不变
function refreshAmbientTheme() {
  if (!ambientReady || !ambientLastRawImage) return;
  const state = ambientStates.find(s => s.target === 1) || ambientStates[ambientStates.length - 1];
  if (!state) return;
  const tex = createAmbientTexture(gradeImageData(ambientLastRawImage));
  if (state.tex) ambientGl.deleteTexture(state.tex);
  state.tex = tex;
  renderAmbient(0);
}

function resetAmbient() {
  ambientSourceKey = '';
  setAmbientAlbum(null);
}

// 视口变化：重算物理分辨率与 FBO（网格在裁剪空间，宽高比由 uniform 适配）
let ambientResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(ambientResizeTimer);
  ambientResizeTimer = setTimeout(() => {
    if (!ambientReady) return;
    resizeAmbient();
    ambientLastFrame = 0;
    if (ambientStates.length) renderAmbient(0);
    else clearAmbientCanvas();
  }, 150);
});

// 上下文丢失：暂停渲染；恢复后用最后一帧封面重建
if (ambientCanvas) {
  ambientCanvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    ambientReady = false;
    stopAmbientLoop();
    ambientStates = [];
  });
  ambientCanvas.addEventListener('webglcontextrestored', () => {
    meshProg = quadProg = null;
    fbo = fboTex = null;
    if (initAmbientGl() && ambientLastRawImage) setAmbientAlbum(ambientLastRawImage);
  });
}

if (initAmbientGl()) {
  if (ambientLayer) ambientLayer.classList.add('is-empty');
}

// 主题切换：重新调色当前封面（深色压暗、浅色提亮），不用等下一首歌
if (typeof MutationObserver === 'function') {
  new MutationObserver(refreshAmbientTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  });
}
