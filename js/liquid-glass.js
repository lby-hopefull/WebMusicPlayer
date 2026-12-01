// ========== 液态玻璃（WebGL） ==========
// 移植自 Zqysl/liquid-glass-webgl（MIT，Copyright (c) 2025 Qingyu (Zack) Zhang，见 NOTICE.md）。
// 原作是 React 组件：GlassContainer 提供一张背景图，LiquidGlass 把它经三遍着色器
// 「横向高斯模糊 → 纵向高斯模糊 → 边缘折射合成」画进胶囊内的 <canvas>，得到 iOS 26 风格的
// 液态玻璃：边缘像透镜一样把背景「拉」进来，中心是模糊后的背景。
//
// 本项目无构建步骤、无 React，这里改写为原生模块，并做了三处适配：
//   1. 背景不是图片而是 #ambient 的三个色斑。网页无法把 DOM 画面直接喂给 WebGL，
//      于是按同一组参数（位置取实时的 getBoundingClientRect、颜色取 --ambient-N 与 --color-keep）
//      把色斑画到一张低分辨率画布，再上传为纹理；
//   2. 全站共用一个 WebGL 上下文。浏览器对 WebGL 上下文数量有上限（十余个面板不能各开一个），
//      每个浮层只持有一块 2D 画布，WebGL 渲染完后 drawImage 拷贝过去；
//   3. 合成着色器多一个「染色」uniform，沿用毛玻璃材质的半透明黑/白底（--surface-4），
//      文字对比度与原材质一致。
//
// 宿主（导航胶囊、歌词切换按钮、下拉面板、对话框）内的画布以 z-index:-1 垫在内容之下；
// html.lg-on 下宿主撤掉自身的半透明底与 backdrop-filter。WebGL 不可用或渲染出错时
// 不开 html.lg-on，一切维持原毛玻璃。

const LiquidGlass = (() => {
  // ---------- 着色器（原作 src/gl/shaders，GLSL 原文；合成着色器追加染色）----------
  const VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

  const BLUR_H_FRAG = `
precision highp float;

varying vec2 v_uv;

uniform sampler2D u_image;
uniform vec2 u_canvasSize;
uniform vec2 u_capsuleTopLeft;
uniform vec2 u_imageOffset;
uniform vec2 u_imageDrawSize;
uniform vec2 u_directionPx;
uniform int u_radius;

#define MAX_RADIUS 64
uniform float u_kernel[MAX_RADIUS];

vec3 sampleImage(vec2 uv) {
  return texture2D(u_image, clamp(uv, 0.0, 1.0)).rgb;
}

void main() {
  vec2 domUv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 localPx = domUv * u_canvasSize;

  vec2 containerPx = u_capsuleTopLeft + localPx;
  vec2 uv = (containerPx - u_imageOffset) / u_imageDrawSize;

  vec2 dirUv = u_directionPx / u_imageDrawSize;

  vec3 res = sampleImage(uv) * u_kernel[0];
  vec2 l = uv - dirUv;
  vec2 r = uv + dirUv;

  for (int i = 1; i < MAX_RADIUS; i++) {
    if (i < u_radius) {
      float w = u_kernel[i];
      res += sampleImage(l) * w;
      res += sampleImage(r) * w;
    }
    l -= dirUv;
    r += dirUv;
  }

  gl_FragColor = vec4(res, 1.0);
}
`;

  const BLUR_V_FRAG = `
precision highp float;

varying vec2 v_uv;

uniform sampler2D u_tex;
uniform vec2 u_canvasSize;
uniform vec2 u_directionPx;
uniform int u_radius;

#define MAX_RADIUS 64
uniform float u_kernel[MAX_RADIUS];

vec3 sampleTex(vec2 uv) {
  return texture2D(u_tex, clamp(uv, 0.0, 1.0)).rgb;
}

void main() {
  vec2 uv = v_uv;

  vec2 dirUv = u_directionPx / u_canvasSize;

  vec3 res = sampleTex(uv) * u_kernel[0];
  vec2 l = uv - dirUv;
  vec2 r = uv + dirUv;

  for (int i = 1; i < MAX_RADIUS; i++) {
    if (i < u_radius) {
      float w = u_kernel[i];
      res += sampleTex(l) * w;
      res += sampleTex(r) * w;
    }
    l -= dirUv;
    r += dirUv;
  }

  gl_FragColor = vec4(res, 1.0);
}
`;

  // 边缘折射合成：按到边缘的距离把采样点沿「指向对侧边界」的方向推出去，
  // 等效于一枚把背景拉进来的透镜。u_edgeMapStartPx 为开始折射的边缘宽度，
  // u_edgeMapMaxPx 为最大推移距离（<=0 不限）。追加 u_tint / u_tintAlpha：染色。
  const COMPOSE_FRAG = `
precision highp float;

varying vec2 v_uv;

uniform sampler2D u_blurTex;
uniform vec2 u_canvasSize;
uniform float u_edgeMapStartPx;
uniform float u_edgeMapMaxPx;
uniform float u_borderRadiusPx;
uniform vec3 u_tint;
uniform float u_tintAlpha;

float sdRoundBox(vec2 p, vec2 halfSize, float r) {
  r = clamp(r, 0.0, min(halfSize.x, halfSize.y));
  vec2 q = abs(p) - (halfSize - vec2(r));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

vec2 roundBoxOutwardNormal(vec2 p, vec2 halfSize, float r) {
  float e = 1.0;
  float dx = sdRoundBox(p + vec2(e, 0.0), halfSize, r) - sdRoundBox(p - vec2(e, 0.0), halfSize, r);
  float dy = sdRoundBox(p + vec2(0.0, e), halfSize, r) - sdRoundBox(p - vec2(0.0, e), halfSize, r);
  vec2 g = vec2(dx, dy);
  float lg = length(g);
  if (lg < 1e-4) return vec2(0.0, 1.0);
  return g / lg;
}

float roundBoxOppositeDistance(vec2 p, vec2 halfSize, float r, vec2 n) {
  const int STEPS = 16;
  const int REFINE = 6;

  float d0 = sdRoundBox(p, halfSize, r);
  if (d0 >= 0.0) return 0.0;

  float t = 1.0;
  float lo = 0.0;
  float hi = 0.0;
  bool foundHi = false;

  for (int i = 0; i < STEPS; i++) {
    float d = sdRoundBox(p - n * t, halfSize, r);
    if (!foundHi) {
      if (d > 0.0) {
        hi = t;
        foundHi = true;
      } else {
        lo = t;
        t += max(1.0, abs(d));
      }
    }
  }

  if (!foundHi) {
    hi = max(lo + 1.0, length(halfSize) * 4.0);
  }

  for (int j = 0; j < REFINE; j++) {
    float mid = 0.5 * (lo + hi);
    float d = sdRoundBox(p - n * mid, halfSize, r);
    if (d < 0.0) lo = mid;
    else hi = mid;
  }

  return hi;
}

void main() {
  vec2 domUv = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 localPx = domUv * u_canvasSize;

  vec2 p = localPx - 0.5 * u_canvasSize;
  vec2 halfSize = 0.5 * u_canvasSize;
  float r = u_borderRadiusPx;
  float sdf = sdRoundBox(p, halfSize, r);

  float distIn = max(0.0, -sdf);
  float startPx = max(0.001, u_edgeMapStartPx);

  float u = clamp((startPx - distIn) / startPx, 0.0, 1.0);
  float t = 1.0 - pow(1.0 - u, 0.3333333333);
  float q = t * t;

  vec2 n = roundBoxOutwardNormal(p, halfSize, r);
  float maxDelta = roundBoxOppositeDistance(p, halfSize, r, n);
  float cappedMaxDelta = (u_edgeMapMaxPx > 0.0) ? min(maxDelta, u_edgeMapMaxPx) : maxDelta;
  vec2 mappedP = p - n * (cappedMaxDelta * q);

  vec2 mappedLocalPx = mappedP + 0.5 * u_canvasSize;
  vec2 mappedDomUv = mappedLocalPx / u_canvasSize;
  vec2 mappedGlUv = vec2(mappedDomUv.x, 1.0 - mappedDomUv.y);

  vec3 color = texture2D(u_blurTex, mappedGlUv).rgb;
  color = mix(color, u_tint, u_tintAlpha);

  gl_FragColor = vec4(color, 1.0);
}
`;

  // ---------- 参数 ----------
  const DEFAULTS = { enabled: true, blur: 12, edge: 0.85, max: 0 };
  const SLOW_MS = 500;       // 低速同步间隔：跟随色斑漂移
  const FAST_MS = 16;       // 高速同步间隔：背景突变后的逐帧刷新
  const FAST_WINDOW = 1500; // 高速同步持续的时长（覆盖主题与色斑的 0.5s / 1.2s 过渡）
  const BG_SCALE = 0.25;    // 背景纹理采样率：每 4 个 CSS 像素一个纹理像素（背景只有大色斑，足够）
  const KERNEL_MAX_RADIUS = 64;

  const settings = { ...DEFAULTS };
  let dpr = Math.min(2, window.devicePixelRatio || 1);
  let supported = true;
  let active = false;
  let gl = null, glCanvas = null, glW = 0, glH = 0;
  let progs = null, uni = null, vbo = null, imageTex = null;
  let bgCanvas = null, bgCtx = null, bgDirty = true;
  let items = [];
  let timer = 0, fastUntil = 0;
  let reducedMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  let mo = null;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function normalize(s) {
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return {
      enabled: s.enabled !== false,
      blur: clamp(num(s.blur, DEFAULTS.blur), 0, 64),
      edge: clamp(num(s.edge, DEFAULTS.edge), 0, 1),
      max: clamp(num(s.max, DEFAULTS.max), 0, 400),
    };
  }

  // ---------- WebGL 基础 ----------
  function compileShader(type, source) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('Failed to create shader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  }

  function createProgram(vertSrc, fragSrc) {
    const vs = compileShader(gl.VERTEX_SHADER, vertSrc);
    const fs = compileShader(gl.FRAGMENT_SHADER, fragSrc);
    const program = gl.createProgram();
    if (!program) throw new Error('Failed to create program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'a_pos');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || 'Unknown program link error';
      gl.deleteProgram(program);
      throw new Error(log);
    }
    return program;
  }

  function loc(program, name) {
    const l = gl.getUniformLocation(program, name);
    if (!l) throw new Error('Uniform not found: ' + name);
    return l;
  }

  function initGL() {
    glCanvas = document.createElement('canvas');
    const ctx = glCanvas.getContext('webgl', {
      alpha: false,
      premultipliedAlpha: false,
      antialias: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!ctx) throw new Error('WebGL not supported');
    gl = ctx;

    const blurH = createProgram(VERT, BLUR_H_FRAG);
    const blurV = createProgram(VERT, BLUR_V_FRAG);
    const compose = createProgram(VERT, COMPOSE_FRAG);
    progs = { blurH, blurV, compose };
    uni = {
      image: loc(blurH, 'u_image'),
      blurCanvasSize: loc(blurH, 'u_canvasSize'),
      blurCapsuleTopLeft: loc(blurH, 'u_capsuleTopLeft'),
      blurImageOffset: loc(blurH, 'u_imageOffset'),
      blurImageDrawSize: loc(blurH, 'u_imageDrawSize'),
      blurDirH: loc(blurH, 'u_directionPx'),
      blurRadiusH: loc(blurH, 'u_radius'),
      blurKernelH: loc(blurH, 'u_kernel[0]'),
      tempTex: loc(blurV, 'u_tex'),
      blurCanvasSizeV: loc(blurV, 'u_canvasSize'),
      blurDirV: loc(blurV, 'u_directionPx'),
      blurRadiusV: loc(blurV, 'u_radius'),
      blurKernelV: loc(blurV, 'u_kernel[0]'),
      blurTex: loc(compose, 'u_blurTex'),
      composeCanvasSize: loc(compose, 'u_canvasSize'),
      edgeMapStartPx: loc(compose, 'u_edgeMapStartPx'),
      edgeMapMaxPx: loc(compose, 'u_edgeMapMaxPx'),
      borderRadiusPx: loc(compose, 'u_borderRadiusPx'),
      tintColor: loc(compose, 'u_tint'),
      tintAlpha: loc(compose, 'u_tintAlpha'),
    };

    vbo = gl.createBuffer();
    if (!vbo) throw new Error('Failed to create buffer');
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1,
      -1, 1, 1, -1, 1, 1,
    ]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // 背景纹理（单元 0）
    imageTex = gl.createTexture();
    if (!imageTex) throw new Error('Failed to create texture');
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, imageTex);
    setTexParams();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));

    gl.useProgram(blurH);
    gl.uniform1i(uni.image, 0);
    gl.useProgram(blurV);
    gl.uniform1i(uni.tempTex, 2);
    gl.useProgram(compose);
    gl.uniform1i(uni.blurTex, 1);
  }

  function setTexParams() {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  // 每个面板各有一对「中间纹理 + 模糊结果」目标，尺寸随面板。
  // 创建时用 3 号纹理单元：不能占用 0 号（背景纹理）或 1/2 号（各遍着色器的采样单元）
  function makeTarget(w, h) {
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    setTexParams();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo };
  }

  function freeTarget(t) {
    if (!t) return;
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fbo);
  }

  // 高斯核：原作 buildGaussianKernel 原样
  function buildGaussianKernel(radiusPx) {
    const r = Math.max(0, radiusPx);
    const radius = Math.min(KERNEL_MAX_RADIUS, Math.max(1, Math.floor(r) + 1));
    const sigma = Math.max(r * 0.5, 0.001);
    const kernel = new Float32Array(KERNEL_MAX_RADIUS);
    let sum = 0;
    for (let i = 0; i < radius; i++) {
      const x = i;
      const w = Math.exp(-(x * x) / (2 * sigma * sigma));
      kernel[i] = w;
      sum += i === 0 ? w : 2 * w;
    }
    if (sum > 0) {
      for (let i = 0; i < radius; i++) kernel[i] /= sum;
    }
    return { radius, kernel };
  }

  // ---------- 背景：把 #ambient 的三个色斑画到低分辨率画布 ----------
  function parseColor(str) {
    if (!str) return null;
    const s = str.trim();
    let m = s.match(/^#([0-9a-f]{3,4})$/i);
    if (m) return [1, 2, 3].map(i => parseInt(m[1][i - 1] + m[1][i - 1], 16));
    m = s.match(/^#([0-9a-f]{6})$/i);
    if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
    m = s.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const parts = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
      if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) return parts.slice(0, 3);
    }
    return null;
  }

  function paintBackground() {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const w = Math.max(1, Math.round(vw * BG_SCALE));
    const h = Math.max(1, Math.round(vh * BG_SCALE));
    if (bgCanvas.width !== w || bgCanvas.height !== h) {
      bgCanvas.width = w;
      bgCanvas.height = h;
    }
    const sx = w / vw, sy = h / vh;
    const cs = getComputedStyle(document.documentElement);
    bgCtx.fillStyle = parseColor(cs.getPropertyValue('--color-bg-primary'))
      ? cs.getPropertyValue('--color-bg-primary').trim() : '#fff';
    bgCtx.fillRect(0, 0, w, h);

    const layer = document.getElementById('ambient');
    if (!layer || layer.classList.contains('is-empty')) return;
    const layerAlpha = parseFloat(getComputedStyle(layer).opacity);
    if (!(layerAlpha > 0)) return;

    const mix = parseColor(cs.getPropertyValue('--ambient-mix')) || [255, 255, 255];
    const keep = clamp(parseFloat(cs.getPropertyValue('--color-keep')) || 0, 0, 1);
    // 三个光斑的原色占比依次为 keep × 1 / 0.92 / 0.84，与 base.css 一致
    const weights = [1, 0.92, 0.84];
    const fallback = ['--color-primary', '--color-primary-dark', '--color-primary-light'];

    layer.querySelectorAll('.blob').forEach((blob, i) => {
      const r = blob.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const raw = parseColor(cs.getPropertyValue('--ambient-' + (i + 1)))
        || parseColor(cs.getPropertyValue(fallback[i])) || [33, 150, 243];
      const k = keep * weights[i];
      const rgb = [0, 1, 2].map(c => Math.round(raw[c] * k + mix[c] * (1 - k)));
      const cx = (r.left + r.width / 2) * sx;
      const cy = (r.top + r.height / 2) * sy;
      // radial-gradient(circle, …, transparent 68%) 默认按最远角（半径 = √2 × 半边长）取 100%
      const rad = Math.SQRT2 * (r.width / 2) * sx;
      const g = bgCtx.createRadialGradient(cx, cy, 0, cx, cy, rad);
      g.addColorStop(0, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${0.55 * layerAlpha})`);
      g.addColorStop(0.68, `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0)`);
      bgCtx.fillStyle = g;
      bgCtx.fillRect(0, 0, w, h);
    });
  }

  function uploadBackground() {
    if (bgDirty) {
      paintBackground();
      bgDirty = false;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, imageTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bgCanvas);
  }

  // ---------- 面板 ----------
  // 圆角解析：与原作 parseRadiusPair 一致，支持 px 与 %（水平半径按盒宽、垂直半径按盒高）
  function parseRadiusPair(value, w, h) {
    const parts = String(value || '').trim().split(/\s+/);
    const toPx = (raw, ref) => {
      const s = (raw || '').trim();
      if (!s) return 0;
      if (s.endsWith('%')) {
        const pct = parseFloat(s);
        return Number.isFinite(pct) ? (pct / 100) * ref : 0;
      }
      const n = parseFloat(s);
      return Number.isFinite(n) ? n : 0;
    };
    const rx = toPx(parts[0], w);
    const ry = toPx(parts[1] === undefined ? parts[0] : parts[1], h);
    return Math.min(rx, ry);
  }

  function attach(el, opts) {
    if (!el || el.dataset.lg === '1') return;
    el.dataset.lg = '1';
    const scroll = !!(opts && opts.scroll);
    el.classList.add('lg-glass');
    if (scroll) el.classList.add('lg-scroll');
    const canvas = document.createElement('canvas');
    canvas.className = 'lg-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    el.prepend(canvas);
    const item = {
      el, canvas, scroll,
      ctx: canvas.getContext('2d'),
      temp: null, blur: null,
      w: 0, h: 0,
      ro: null,
    };
    if (scroll) {
      // 可滚动宿主：滚动时把画布钉回滚动口（画布随内容滚走 scrollTop，再用 top 抵消）。
      // scroll 事件在绘制前派发，不会闪动
      item.onScroll = () => { canvas.style.top = el.scrollTop + 'px'; };
      el.addEventListener('scroll', item.onScroll, { passive: true });
    }
    if (typeof ResizeObserver !== 'undefined') {
      item.ro = new ResizeObserver(() => schedule(false));
      item.ro.observe(el);
    }
    items.push(item);
    schedule(false);
  }

  function detach(item) {
    if (item.ro) item.ro.disconnect();
    if (item.onScroll) item.el.removeEventListener('scroll', item.onScroll);
    freeTarget(item.temp);
    freeTarget(item.blur);
    if (item.canvas.parentNode) item.canvas.parentNode.removeChild(item.canvas);
    item.el.classList.remove('lg-glass', 'lg-scroll');
    delete item.el.dataset.lg;
    items = items.filter(x => x !== item);
  }

  function renderItem(item) {
    const el = item.el;
    if (!el.isConnected) { detach(item); return; }
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    // 下拉面板重渲染选项时 replaceChildren 会连画布一起清掉，渲染前确认画布仍在位
    if (item.canvas.parentNode !== el) el.prepend(item.canvas);
    if (item.scroll) {
      // 可滚动宿主：画布钉在滚动口（top 抵消滚动量），高度取可视高度
      item.canvas.style.top = el.scrollTop + 'px';
      el.style.setProperty('--lg-h', el.clientHeight + 'px');
    }
    // 以画布自身的盒子为准：它恰好等于宿主的内边距盒（可滚动宿主含滚动条槽），
    // 折射用的圆角取内边距盒的圆角
    const rect = item.canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    // 完全滚出视口的面板不渲染
    if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) return;

    const w = Math.max(2, Math.round(rect.width * dpr));
    const h = Math.max(2, Math.round(rect.height * dpr));
    if (w !== item.w || h !== item.h) {
      item.w = w;
      item.h = h;
      item.canvas.width = w;
      item.canvas.height = h;
      freeTarget(item.temp);
      freeTarget(item.blur);
      item.temp = makeTarget(w, h);
      item.blur = makeTarget(w, h);
    }
    // WebGL 画布取各面板的最大尺寸：渲染写入视口区域，拷贝时只取该区域，
    // 避免在尺寸不同的面板之间来回重设画布（每次重设都要重新分配缓冲）
    ensureGlSize();

    // 内边距盒的圆角 = 外圆角 − 边框宽
    const bw = parseFloat(cs.borderTopWidth) || 0;
    const cssW = rect.width, cssH = rect.height;
    const radius = Math.max(0, Math.min(
      parseRadiusPair(cs.borderTopLeftRadius, cssW, cssH),
      parseRadiusPair(cs.borderTopRightRadius, cssW, cssH),
      parseRadiusPair(cs.borderBottomRightRadius, cssW, cssH),
      parseRadiusPair(cs.borderBottomLeftRadius, cssW, cssH),
    ) - bw);

    // 对应原作的 object-fit: cover 映射：背景铺满视口，绘制尺寸即视口尺寸
    const vw = window.innerWidth, vh = window.innerHeight;
    const { radius: kernelRadius, kernel } = buildGaussianKernel(settings.blur * dpr);
    const edgeStartPx = Math.min(radius, settings.edge * radius);

    gl.disable(gl.BLEND);

    // 1. 横向模糊：背景（0 号单元）→ 中间纹理
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, imageTex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, item.temp.fbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(progs.blurH);
    gl.uniform2f(uni.blurCanvasSize, w, h);
    gl.uniform2f(uni.blurCapsuleTopLeft, rect.left * dpr, rect.top * dpr);
    gl.uniform2f(uni.blurImageOffset, 0, 0);
    gl.uniform2f(uni.blurImageDrawSize, vw * dpr, vh * dpr);
    gl.uniform2f(uni.blurDirH, 1, 0);
    gl.uniform1i(uni.blurRadiusH, kernelRadius);
    gl.uniform1fv(uni.blurKernelH, kernel);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // 2. 纵向模糊：中间纹理 → 模糊结果
    gl.bindFramebuffer(gl.FRAMEBUFFER, item.blur.fbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(progs.blurV);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, item.temp.tex);
    gl.uniform2f(uni.blurCanvasSizeV, w, h);
    gl.uniform2f(uni.blurDirV, 0, 1);
    gl.uniform1i(uni.blurRadiusV, kernelRadius);
    gl.uniform1fv(uni.blurKernelV, kernel);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // 3. 折射合成：写入 WebGL 画布左上角的视口区域
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, glH - h, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(progs.compose);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, item.blur.tex);
    gl.uniform2f(uni.composeCanvasSize, w, h);
    gl.uniform1f(uni.edgeMapStartPx, edgeStartPx * dpr);
    gl.uniform1f(uni.edgeMapMaxPx, settings.max * dpr);
    gl.uniform1f(uni.borderRadiusPx, radius * dpr);
    const tint = currentTint();
    gl.uniform3f(uni.tintColor, tint[0], tint[1], tint[2]);
    gl.uniform1f(uni.tintAlpha, tint[3]);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // 4. 拷贝到面板自己的 2D 画布（同步读取，无需 preserveDrawingBuffer）
    item.ctx.drawImage(glCanvas, 0, 0, w, h, 0, 0, w, h);
  }

  function ensureGlSize() {
    let W = 1, H = 1;
    for (const it of items) {
      if (it.w > W) W = it.w;
      if (it.h > H) H = it.h;
    }
    if (W !== glW || H !== glH) {
      glW = W;
      glH = H;
      glCanvas.width = W;
      glCanvas.height = H;
    }
  }

  // 染色：沿用毛玻璃材质的 --surface-4（浅色主题半透明黑，深色主题半透明白）。
  // 分量归一化到 0~1：着色器里与纹理颜色（0~1）做 mix
  function currentTint() {
    const cs = getComputedStyle(document.documentElement);
    const a = parseFloat(cs.getPropertyValue('--surface-4-alpha'));
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return dark ? [1, 1, 1, a] : [0, 0, 0, a];
  }

  function renderAll() {
    if (!active || !items.length) return;
    uploadBackground();
    for (const item of items.slice()) renderItem(item);
  }

  // ---------- 调度 ----------
  function schedule(fast) {
    if (fast) fastUntil = performance.now() + FAST_WINDOW;
    if (timer) {
      // 已排了一次低速同步时，新的高速请求要把它提前
      if (!fast) return;
      clearTimeout(timer);
    }
    timer = setTimeout(tick, performance.now() < fastUntil ? FAST_MS : SLOW_MS);
  }

  function tick() {
    timer = 0;
    if (!active) return;
    // 色斑持续缓慢漂移，每次同步都重画背景（三个渐变 + 一张小纹理，开销可忽略）
    bgDirty = true;
    try {
      renderAll();
    } catch (err) {
      fail(err);
      return;
    }
    // 只要还有面板在屏上就保持低速同步；关闭动画（减弱动态效果）时色斑不动，只需事件驱动
    const animating = !(reducedMotion && reducedMotion.matches);
    if (animating && items.length) schedule(false);
  }

  function fail(err) {
    supported = false;
    console.warn('液态玻璃渲染失败，已回退为毛玻璃：', err && err.message);
    apply();
    syncControls();
  }

  function apply() {
    const want = supported && settings.enabled;
    const root = document.documentElement;
    if (want && !active) {
      active = true;
      root.classList.add('lg-on');
      bgDirty = true;
      invalidate();
    } else if (!want && active) {
      active = false;
      root.classList.remove('lg-on');
      clearTimeout(timer);
      timer = 0;
    } else if (want) {
      invalidate();
    }
  }

  // 背景变化（色斑、主题、窗口尺寸）：重画背景并进入高速同步
  function invalidate() {
    if (!active) return;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    bgDirty = true;
    schedule(true);
  }

  // ---------- 对外 ----------
  function init() {
    bgCanvas = document.createElement('canvas');
    bgCtx = bgCanvas.getContext('2d');
    try {
      initGL();
    } catch (err) {
      supported = false;
      console.warn('液态玻璃不可用，维持毛玻璃：', err && err.message);
      syncControls();
      return;
    }
    window.addEventListener('resize', invalidate);
    // 对话框与下拉面板开合后位置才确定：toggle 事件到达时立即补一次渲染
    // （下拉面板 open() 里 replaceChildren 重建选项会清掉画布，renderItem 会把它放回去）
    document.addEventListener('toggle', (e) => {
      if (active && e.target && e.target.nodeType === 1) refresh(e.target);
    }, true);
    // 动态生成的宿主：通用对话框 #appDialog 在首次使用时才创建；
    // 下拉面板 .select-list 由 select.js 连同外层 .select-widget 一起插入（面板本身是孙子节点）
    mo = new MutationObserver((records) => {
      for (const r of records) {
        if (!r.addedNodes) continue;
        r.addedNodes.forEach((n) => {
          if (n.nodeType !== 1) return;
          if (n.id === 'appDialog') attach(n);
          if (n.matches && n.matches('.select-list')) attach(n, { scroll: true });
          n.querySelectorAll && n.querySelectorAll('.select-list').forEach((el) => attach(el, { scroll: true }));
        });
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    if (reducedMotion) {
      reducedMotion.addEventListener && reducedMotion.addEventListener('change', () => schedule(false));
    }
    attach(document.querySelector('.navbar'));
    attach(document.getElementById('coverLyricToggle'));
    attach(document.getElementById('songDialog'), { scroll: true });
    attach(document.getElementById('appDialog'));
    document.querySelectorAll('.select-list').forEach((el) => attach(el, { scroll: true }));
    apply();
    syncControls();
  }

  function configure(next) {
    Object.assign(settings, normalize(Object.assign({}, settings, next || {})));
    if (active || (supported && settings.enabled)) apply();
  }

  // ---------- 设置页 ----------
  const CONTROL_IDS = { blur: 'lgBlur', edge: 'lgEdge', max: 'lgMax' };

  function formatValue(key, v) {
    if (key === 'edge') return Math.round(v * 100) + '%';
    if (key === 'max') return v > 0 ? String(Math.round(v)) : '不限';
    return String(Math.round(v));
  }

  // 控件显示与当前设置对齐（启动、改动后调用）；WebGL 不可用时开关禁用并说明原因
  function syncControls() {
    const toggle = document.getElementById('lgEnabled');
    if (!toggle) return;
    toggle.checked = settings.enabled;
    toggle.disabled = !supported;
    const hint = document.getElementById('lgEnabledHint');
    if (hint && !supported) hint.textContent = '当前浏览器不支持 WebGL，导航胶囊、下拉面板与对话框保持毛玻璃';
    const on = supported && settings.enabled;
    for (const key of Object.keys(CONTROL_IDS)) {
      const input = document.getElementById(CONTROL_IDS[key]);
      const label = document.getElementById(CONTROL_IDS[key] + 'Value');
      if (!input || !label) continue;
      input.value = settings[key];
      label.textContent = formatValue(key, settings[key]);
      input.disabled = !on;
      if (typeof syncRangeFill === 'function') syncRangeFill(input);
    }
  }

  // 改一项设置：立即生效并同步控件；persist 为真时写入 IndexedDB
  async function updateSetting(patch, persist) {
    configure(patch);
    syncControls();
    if (persist) await dbPut('setting', 'liquidGlass', Object.assign({}, settings));
  }

  async function loadSettings() {
    const saved = await dbGet('setting', 'liquidGlass');
    if (saved && saved.data && typeof saved.data === 'object') {
      Object.assign(settings, normalize(Object.assign({}, settings, saved.data)));
    }
    syncControls();
  }

  // 立即重画某个面板（位置刚变化时调用）；不传元素则排一次同步
  function refresh(el) {
    if (!active) return;
    const item = el ? items.find((it) => it.el === el) : null;
    if (!item) { schedule(false); return; }
    try {
      uploadBackground();
      renderItem(item);
    } catch (err) {
      fail(err);
    }
  }

  return {
    init,
    configure,
    settings,
    loadSettings,
    updateSetting,
    syncControls,
    refresh,
    invalidate,
    get supported() { return supported; },
    get active() { return active; },
  };
})();
