/**
 * Cosmos background: a procedural nebula (WebGL fragment shader) layered under
 * a twinkling star field (2D canvas). Everything is generated in code, so there
 * are no image assets to load.
 *
 * Markup expected inside `root` (see CosmosBackground.astro):
 *   <canvas data-cosmos-nebula>  <canvas data-cosmos-stars>
 */

const VERT = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 uRes;
uniform float uTime;
uniform float uScroll;

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

const mat2 OCT = mat2(1.6, 1.2, -1.2, 1.6);

float fbm6(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 6; i++) { v += a * noise(p); p = OCT * p + 3.1; a *= 0.5; }
  return v;
}

// Cheaper variants for fields that never show fine detail directly.
float fbm4(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { v += a * noise(p); p = OCT * p + 3.1; a *= 0.5; }
  return v + 0.03;
}

float fbm3(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) { v += a * noise(p); p = OCT * p + 3.1; a *= 0.5; }
  return v + 0.06;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;   // 0..1, y up
  vec2 p = gl_FragCoord.xy / uRes.y;  // isotropic, so portrait screens are not stretched
  p.y += uScroll * 0.12;
  float t = uTime * 0.018;

  // Domain-warped fbm: the swirling gas
  vec2 sp = p * 1.35;
  vec2 q = vec2(fbm4(sp + t * 0.6),
                fbm4(sp + vec2(5.2, 1.3) - t * 0.4));
  vec2 r = vec2(fbm4(sp + 3.0 * q + vec2(1.7, 9.2) + t * 0.8),
                fbm4(sp + 3.0 * q + vec2(8.3, 2.8) - t * 0.5));
  float f = fbm6(sp + 3.0 * r);

  // Palette
  vec3 deep  = vec3(0.006, 0.009, 0.020);
  vec3 navy  = vec3(0.050, 0.066, 0.110);
  vec3 slate = vec3(0.22, 0.26, 0.33);
  vec3 pale  = vec3(0.66, 0.73, 0.80);
  vec3 ember = vec3(1.00, 0.36, 0.12);
  vec3 flame = vec3(1.00, 0.70, 0.46);
  vec3 dustC = vec3(0.045, 0.040, 0.045);

  // Ridge geometry (d < 0: lit side, d > 0: dust side). Scaled so portrait
  // screens get a proportionally wider ridge instead of a thin straight line.
  float ar = clamp(uRes.x / uRes.y, 0.45, 1.0);
  float cx = 0.30 - 0.11 * pow(1.0 - uv.y, 2.0) + 0.035 * sin(uv.y * 4.0 + 1.2);
  float warp = (f - 0.5) * 0.34 + (r.x - 0.5) * 0.24 + (q.y - 0.5) * 0.14;
  float d = (uv.x - cx) * ar + warp * mix(0.65, 1.0, ar);

  // Where the gas lives: a broad sweep rising to the upper right plus a few
  // large drifting patches. Kept thin behind the glow so that side stays dark.
  float big = fbm3(p * 0.6 + vec2(10.0, 3.0) + t * 0.15);
  float sweepY = 0.22 + 0.6 * uv.x + (big - 0.5) * 0.5;
  float sweep = exp(-pow((uv.y - sweepY) / 0.26, 2.0));
  float mass = clamp(smoothstep(0.45, 0.78, big) * 0.6 + sweep * 0.75, 0.0, 1.0);
  mass *= mix(0.3, 1.0, smoothstep(-0.14, 0.0, d));

  // Blue-grey gas
  vec3 col = mix(deep, navy, smoothstep(0.3, 0.75, f) * (0.3 + 0.7 * mass));
  col = mix(col, slate, smoothstep(0.45, 0.85, f) * mass * 0.85);
  float wisp = smoothstep(0.62, 1.0, f * (0.55 + length(q) * 0.9)) * mass;
  col = mix(col, pale, wisp * 0.7);
  col += vec3(0.015, 0.03, 0.06) * r.y * mass;

  // Glowing ridge: warm rim, haze bleeding left, dark dust lane to the right
  float tex  = smoothstep(0.36, 0.72, f + (q.x - 0.5) * 0.4);
  float rim  = exp(-pow((d + 0.008) / 0.028, 2.0));
  float haze = exp(-abs(d) / 0.07) * (1.0 - smoothstep(-0.01, 0.04, d));
  float low  = exp(-length((uv - vec2(0.05, 0.1)) * vec2(1.4, 1.0)) / 0.22);
  float emission = rim * tex * 1.15 + haze * tex * 0.4 + low * (0.25 + 0.75 * tex) * 0.45;

  float dust = smoothstep(0.0, 0.03, d) * (1.0 - smoothstep(0.05, 0.2, d));
  col = mix(col, col * 0.25 + dustC, dust * smoothstep(0.3, 0.7, f) * 0.8);

  col += ember * emission * 0.7 + flame * pow(rim * tex, 3.0) * 0.35;

  // Vignette + gentle fade toward the bottom
  vec2 vc = uv - vec2(0.5, 0.55);
  col *= 1.0 - 0.88 * dot(vc, vc);
  col *= mix(0.45, 1.0, smoothstep(0.0, 0.45, uv.y));

  // Soft tone curve
  col = 1.0 - exp(-col * 1.35);
  col = pow(col, vec3(0.92));

  gl_FragColor = vec4(col, 1.0);
}
`

type Star = {
  x: number; y: number; z: number
  r: number; a: number; warm: boolean
  tw: number; sp: number; ph: number
}

type Glow = {
  x: number; y: number; z: number
  s: number; a: number; warm: boolean
  sp: number; ph: number
}

/** Nebula render scales relative to CSS pixels; steps down if frames run slow. */
const NEBULA_SCALES = [0.5, 0.36, 0.25]
/** The gas drifts slowly, so 30fps looks identical to 60 at half the cost. */
const FRAME_MS = 1000 / 30

function makeSprite(size: number, stops: Array<[number, string]>): HTMLCanvasElement {
  const c = document.createElement("canvas")
  c.width = c.height = size
  const g = c.getContext("2d")!
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  for (const [offset, color] of stops) grad.addColorStop(offset, color)
  g.fillStyle = grad
  g.fillRect(0, 0, size, size)
  return c
}

export function initCosmos(root: HTMLElement): () => void {
  const nebula = root.querySelector<HTMLCanvasElement>("[data-cosmos-nebula]")
  const starCanvas = root.querySelector<HTMLCanvasElement>("[data-cosmos-stars]")
  const ctx = starCanvas?.getContext("2d")
  if (!nebula || !starCanvas || !ctx) return () => {}

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches

  // ---------- Nebula (WebGL) ----------
  let gl: WebGLRenderingContext | null = null
  let uRes: WebGLUniformLocation | null = null
  let uTime: WebGLUniformLocation | null = null
  let uScroll: WebGLUniformLocation | null = null
  let scaleIdx = 0

  function setupGL(): boolean {
    gl = nebula!.getContext("webgl", {
      antialias: false, alpha: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: "low-power",
    })
    if (!gl) return false
    const g = gl
    const compile = (type: number, src: string) => {
      const s = g.createShader(type)
      if (!s) return null
      g.shaderSource(s, src)
      g.compileShader(s)
      if (!g.getShaderParameter(s, g.COMPILE_STATUS)) {
        console.warn("[cosmos] shader compile failed:", g.getShaderInfoLog(s))
        return null
      }
      return s
    }
    const vs = compile(g.VERTEX_SHADER, VERT)
    const fs = compile(g.FRAGMENT_SHADER, FRAG)
    const prog = g.createProgram()
    if (!vs || !fs || !prog) { gl = null; return false }
    g.attachShader(prog, vs)
    g.attachShader(prog, fs)
    g.linkProgram(prog)
    if (!g.getProgramParameter(prog, g.LINK_STATUS)) { gl = null; return false }
    g.useProgram(prog)

    // One oversized triangle covers the whole viewport.
    g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer())
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW)
    const loc = g.getAttribLocation(prog, "aPos")
    g.enableVertexAttribArray(loc)
    g.vertexAttribPointer(loc, 2, g.FLOAT, false, 0, 0)

    uRes = g.getUniformLocation(prog, "uRes")
    uTime = g.getUniformLocation(prog, "uTime")
    uScroll = g.getUniformLocation(prog, "uScroll")
    return true
  }

  // ---------- Stars (2D canvas) ----------
  const dotCool = makeSprite(16, [[0, "rgba(235,242,255,1)"], [0.35, "rgba(215,228,255,0.85)"], [1, "rgba(200,215,255,0)"]])
  const dotWarm = makeSprite(16, [[0, "rgba(255,236,215,1)"], [0.35, "rgba(255,190,140,0.85)"], [1, "rgba(255,160,100,0)"]])
  const glowWarm = makeSprite(64, [[0, "rgba(255,245,225,1)"], [0.08, "rgba(255,205,150,0.95)"], [0.25, "rgba(255,150,80,0.35)"], [1, "rgba(255,120,60,0)"]])
  const glowCool = makeSprite(64, [[0, "rgba(255,255,255,1)"], [0.08, "rgba(225,235,255,0.95)"], [0.25, "rgba(170,195,255,0.3)"], [1, "rgba(150,180,255,0)"]])

  let stars: Star[] = []
  let glows: Glow[] = []
  let starArea = 0

  // Positions are normalised (0..1) so a resize only rescales them.
  function seedStars(w: number, h: number) {
    starArea = w * h
    const count = Math.min(2200, Math.round(starArea / 1100))
    stars = []
    for (let i = 0; i < count; i++) {
      const x = Math.random()
      stars.push({
        x, y: Math.random(), z: Math.random(),
        r: 0.55 + Math.pow(Math.random(), 5) * 1.9,
        a: 0.35 + Math.random() * 0.65,
        warm: Math.random() < (x < 0.45 ? 0.28 : 0.1), // warmer near the glowing ridge
        tw: Math.random() < 0.45 ? 0.25 + Math.random() * 0.5 : 0,
        sp: 0.6 + Math.random() * 1.8,
        ph: Math.random() * Math.PI * 2,
      })
    }
    const glowCount = Math.max(6, Math.round(starArea / 60000))
    glows = []
    for (let i = 0; i < glowCount; i++) {
      glows.push({
        x: Math.random(), y: Math.random(), z: 0.6 + Math.random() * 0.4,
        s: 9 + Math.pow(Math.random(), 2) * 20,
        a: 0.55 + Math.random() * 0.45,
        warm: Math.random() < 0.6,
        sp: 0.3 + Math.random() * 0.8,
        ph: Math.random() * Math.PI * 2,
      })
    }
  }

  // ---------- Sizing ----------
  let W = 0, H = 0, dpr = 1

  function resize() {
    W = root.clientWidth
    H = root.clientHeight
    dpr = Math.min(window.devicePixelRatio || 1, 2)
    if (gl) {
      const scale = NEBULA_SCALES[scaleIdx]
      const nw = Math.max(1, Math.round(W * scale))
      const nh = Math.max(1, Math.round(H * scale))
      if (nebula!.width !== nw || nebula!.height !== nh) {
        nebula!.width = nw
        nebula!.height = nh
        gl.viewport(0, 0, nw, nh)
      }
    }
    starCanvas!.width = Math.round(W * dpr)
    starCanvas!.height = Math.round(H * dpr)
    // Re-seed only on big changes, so a mobile URL bar showing/hiding
    // does not reshuffle the sky.
    const area = W * H
    if (!stars.length || Math.abs(area - starArea) / starArea > 0.4) seedStars(W, H)
  }

  // ---------- Render ----------
  let scrollY = window.scrollY

  function draw(now: number) {
    const t = now / 1000
    const scroll = reduceMotion ? 0 : scrollY

    if (gl) {
      gl.uniform2f(uRes, nebula!.width, nebula!.height)
      gl.uniform1f(uTime, reduceMotion ? 12 : t + 12)
      gl.uniform1f(uScroll, scroll / Math.max(H, 1))
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    const c = ctx!
    c.setTransform(dpr, 0, 0, dpr, 0, 0)
    c.clearRect(0, 0, W, H)

    // Nearer stars (higher z) drift faster on scroll: cheap parallax depth.
    for (const s of stars) {
      let y = (s.y * H - scroll * (0.02 + 0.1 * s.z)) % H
      if (y < 0) y += H
      const twinkle = s.tw && !reduceMotion ? 1 - s.tw * (0.5 + 0.5 * Math.sin(t * s.sp + s.ph)) : 1
      const size = s.r * 2.6
      c.globalAlpha = s.a * twinkle
      c.drawImage(s.warm ? dotWarm : dotCool, s.x * W - size / 2, y - size / 2, size, size)
    }

    c.globalCompositeOperation = "lighter"
    for (const g of glows) {
      let y = (g.y * H - scroll * (0.02 + 0.1 * g.z)) % H
      if (y < 0) y += H
      const pulse = reduceMotion ? 1 : 0.8 + 0.2 * Math.sin(t * g.sp + g.ph)
      c.globalAlpha = g.a * pulse
      c.drawImage(g.warm ? glowWarm : glowCool, g.x * W - g.s / 2, y - g.s / 2, g.s, g.s)
    }
    c.globalCompositeOperation = "source-over"
    c.globalAlpha = 1
  }

  // Dim the sky as the visitor scrolls into the content, for readability.
  function updateDim() {
    const dim = Math.min(window.scrollY / (window.innerHeight * 1.1), 1) * 0.5
    root.style.setProperty("--cosmos-dim", dim.toFixed(3))
  }

  // ---------- Loop ----------
  let raf = 0
  let lastDraw = 0
  let lastTick = 0
  let slowTicks = 0

  function loop(now: number) {
    raf = requestAnimationFrame(loop)

    // If the browser keeps missing frames, the GPU is struggling: render the
    // nebula at a lower resolution (it is soft, so this is barely visible).
    const delta = now - lastTick
    lastTick = now
    if (delta > 45 && delta < 500) {
      if (++slowTicks > 45 && scaleIdx < NEBULA_SCALES.length - 1) {
        scaleIdx++
        slowTicks = 0
        resize()
      }
    } else if (slowTicks > 0) {
      slowTicks--
    }

    if (now - lastDraw < FRAME_MS) return
    lastDraw = now
    draw(now)
  }

  // ---------- Wire up ----------
  if (!setupGL()) root.classList.add("cosmos--no-webgl")

  const onContextLost = (e: Event) => { e.preventDefault(); gl = null }
  const onContextRestored = () => {
    if (setupGL()) {
      root.classList.remove("cosmos--no-webgl")
      resize()
      draw(performance.now())
    }
  }
  nebula.addEventListener("webglcontextlost", onContextLost)
  nebula.addEventListener("webglcontextrestored", onContextRestored)

  let resizeTimer = 0
  const onResize = () => {
    clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(() => {
      resize()
      draw(performance.now())
    }, 120)
  }
  const onScroll = () => {
    scrollY = window.scrollY
    updateDim()
  }
  window.addEventListener("resize", onResize)
  window.addEventListener("scroll", onScroll, { passive: true })

  resize()
  updateDim()
  draw(performance.now())
  if (!reduceMotion) raf = requestAnimationFrame(loop)
  root.classList.add("cosmos--ready")

  return () => {
    cancelAnimationFrame(raf)
    clearTimeout(resizeTimer)
    window.removeEventListener("resize", onResize)
    window.removeEventListener("scroll", onScroll)
    nebula.removeEventListener("webglcontextlost", onContextLost)
    nebula.removeEventListener("webglcontextrestored", onContextRestored)
  }
}
