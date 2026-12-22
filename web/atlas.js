// The Atlas 3D: the structure of the Brain as spheres of points, one inside another by containment, from `me`. The
// points are drawn with WebGL, and the glows, the leaves, the relations and the labels with a canvas 2D on top, as in
// the reference of the workspace. No library and nothing from outside. The data come from /api/structure, which the
// server reads with the token of brain: the page never has it.

import { atlasTree } from '/atlas-tree.js';
import { markdown } from '/atlas-markdown.js';

const app = document.getElementById('atlas');
const $ = (selector) => app.querySelector(selector);
const stage = $('.stage');
const surface = $('.overlay');
const cloud = $('.gl');
const ctx = surface.getContext('2d');
const motion = matchMedia('(prefers-reduced-motion: reduce)');

const KINDS = { user: 'Tú', galaxy: 'Galaxia', group: 'Grupo', leaf: 'Hoja', sun: 'Sol' };
const SAID = { user: 'Dicho por ti', source: 'Leído de una fuente', ai: 'Propuesto por una IA', inferred: 'Inferido, sin confirmar' };
const MEMORY = { identity: 'identidad', decision: 'decisión', knowledge: 'conocimiento', episodic: 'episódico' };
const STATES = { proposed: 'propuesta', accepted: 'aceptada', rejected: 'rechazada' };
const TRAY = 'doubts';

const clamp = (x, a, b) => Math.max(a, Math.min(x, b));
const hex = (name) => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim().replace('#', '');
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16));
};
const rgba = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
// A number of its own for every id, from 0 to 1, always the same.
function hash(text) {
  let h = 2166136261;
  for (const char of text) h = Math.imul(h ^ char.codePointAt(0), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}
function random(seed) {
  let s = Math.floor(seed * 2 ** 31) | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function el(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function button(text, action, className = 'btn ghost link') {
  const b = el('button', className, text);
  b.type = 'button';
  b.addEventListener('click', action);
  return b;
}

// ---------- The data ----------

let tree;
try {
  const answer = await fetch('/api/structure');
  const json = await answer.json().catch(() => ({}));
  if (!answer.ok) throw new Error(json.error ?? `HTTP ${answer.status}`);
  tree = atlasTree(json);
} catch (error) {
  const message = $('[data-message]');
  message.hidden = false;
  message.textContent = `No se puede leer la estructura: ${error.message}. Mira que el Brain esté en marcha y que el paso 1 creó el token brain.`;
  throw error;
}
const { root, nodes } = tree;
const order = [];
(function walk(node) {
  order.push(node);
  node.children.forEach(walk);
})(root);

// ---------- The layout: each group places its children inside its sphere of radius 1 ----------

function layout(kids, seed) {
  const n = kids.length;
  const sun = kids.findIndex((k) => k.type === 'sun');
  const rnd = random(hash(seed));
  const size = kids.map((k) => (k.group ? clamp(0.8 + 0.16 * Math.log2(1 + k.leaves), 0.9, 1.7) : 0.6));
  const scale = Math.sqrt(0.2 / size.reduce((sum, v) => sum + v * v, 0));
  let rad = size.map((v) => Math.min(v * scale, v >= 0.9 ? 0.32 : 0.17));
  const rank = size.map((_, i) => i).filter((i) => i !== sun).sort((a, b) => size[b] - size[a] || a - b);
  const phase = hash(`${seed}-phase`) * 6.283;
  const at = new Array(n);
  // The sun stays at the centre, and the others go around it.
  if (sun >= 0) at[sun] = [0, 0, 0];
  rank.forEach((i, k) => {
    if (n === 1) return void (at[i] = [0, 0, 0]);
    if (sun >= 0) {
      // Around the sun, at equal angles and on two orbits, so that none hides behind it.
      const [orbit, turn] = [k % 2 ? 0.82 : 0.56, (k * 6.283) / (n - 1) + phase];
      return void (at[i] = [orbit * Math.cos(turn), k % 2 ? 0.1 : -0.1, orbit * Math.sin(turn)]);
    }
    const rho = n === 2 ? 0.42 : 0.84 * Math.sqrt((k + (n < 5 ? 0.8 : 0.35)) / n);
    const th = k * 2.39996323 + phase;
    at[i] = [rho * Math.cos(th), (k % 2 ? 1 : -1) * 0.15 * (n > 2 ? 1 : 0.5), rho * Math.sin(th)];
  });
  // Pushed apart until none overlaps, inside a flattened sphere; if they do not fit, smaller.
  for (let round = 0; round < 14; round++) {
    for (let it = 0; it < 160; it++) {
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) {
          let [dx, dy, dz] = [0, 1, 2].map((k) => at[j][k] - at[i][k]);
          let d = Math.hypot(dx, dy, dz);
          const min = (rad[i] + rad[j]) * 1.22 + 0.02;
          if (d >= min) continue;
          if (d < 1e-6) [dx, dy, dz, d] = [rnd() - 0.5, 0, rnd() - 0.5, 1];
          const push = ((min - d) / 2 / d) * 0.6;
          at[i][0] -= dx * push; at[i][1] -= dy * push * 0.25; at[i][2] -= dz * push;
          at[j][0] += dx * push; at[j][1] += dy * push * 0.25; at[j][2] += dz * push;
        }
      for (let i = 0; i < n; i++) {
        const len = Math.hypot(at[i][0], at[i][1] / 0.5, at[i][2]);
        const max = Math.max(0, 0.95 - rad[i] * 1.15);
        if (len > max) at[i] = at[i].map((v) => (v * max) / (len || 1));
      }
      if (sun >= 0) at[sun] = [0, 0, 0];
    }
    let fits = true;
    for (let i = 0; i < n && fits; i++)
      for (let j = i + 1; j < n; j++)
        if (Math.hypot(at[j][0] - at[i][0], at[j][1] - at[i][1], at[j][2] - at[i][2]) < (rad[i] + rad[j]) * 1.14) {
          fits = false;
          break;
        }
    if (fits) break;
    rad = rad.map((v) => v * 0.94);
  }
  return at.map((p, i) => [...p, rad[i]]);
}

for (const node of order) {
  node.pos = [0, 0, 0];
  node.r = 1;
  if (node.group) layout(node.children, node.id).forEach((local, i) => (node.children[i].local = local));
}
for (const node of order) {
  if (!node.up) continue;
  const [x, y, z, r] = node.local;
  node.pos = [0, 1, 2].map((k) => node.up.pos[k] + node.up.r * [x, y, z][k]);
  node.r = node.up.r * r;
  node.spin = (hash(`${node.id}-spin`) - 0.5) * 0.3;
}

// ---------- Colour: one for every galaxy, and its own for the tray and for what was invalidated ----------

const palette = ['--a1', '--a2', '--a3', '--a4', '--a5', '--a6'].map(hex);
const [ink, soft, paper, doubt, bad] = ['--foreground', '--muted', '--background', '--doubt', '--bad'].map(hex);
const branches = root.children.filter(({ id }) => id !== TRAY);
for (const node of order) {
  const top = node.path[1];
  node.rgb = !top ? ink : top.id === TRAY ? doubt : palette[branches.indexOf(top) % palette.length];
  if (node.type === 'sun') node.rgb = mix(node.rgb, [255, 244, 214], 0.75);
  if (node.invalidated) node.rgb = mix(node.rgb, bad, 0.5);
}

// ---------- The points of a sphere, and the dust around ----------

const rnd = random(0.4242);
const shellPoints = [];
const shape = (x, y, z) => {
  const ripple = 1 + 0.04 * Math.sin(5 * x + 3 * z) * Math.cos(5 * y - 2 * z) + 0.037 * Math.sin(6 * y + 3 * x);
  return [x * ripple, y * ripple * 0.92, z * ripple * 0.94];
};
for (let i = 0; i < 1500; i++) {
  const y = 1 - (2 * (i + 0.5)) / 1500;
  const th = i * 2.39996323 + (rnd() - 0.5) * 0.04;
  const q = Math.sqrt(1 - y * y);
  shellPoints.push(...shape(q * Math.cos(th), y, q * Math.sin(th)), 0.38 + 0.58 * rnd());
}
const dustPoints = [];
for (let i = 0; i < 560; i++) {
  const u = rnd() * 2 - 1;
  const th = rnd() * 6.283;
  const q = Math.sqrt(1 - u * u);
  const r = 0.35 + 0.65 * Math.cbrt(rnd());
  dustPoints.push(r * q * Math.cos(th), r * u, r * q * Math.sin(th), 0.12 + 0.55 * rnd() * rnd());
}

let gl = null;
const loc = {};
let shellBuffer;
let dustBuffer;
try {
  gl = cloud.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: true });
  if (gl) {
    const shader = (type, source) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const vertex = `attribute vec4 point;
uniform vec3 center; uniform float radius; uniform vec4 rot; uniform vec3 screen; uniform float size; uniform float spin;
varying float light;
void main() {
  float cs = cos(spin), sn = sin(spin);
  vec3 q = vec3(cs * point.x + sn * point.z, point.y, -sn * point.x + cs * point.z);
  vec3 v = center + radius * q;
  float x = rot.y * v.x + rot.x * v.z;
  float z = -rot.x * v.x + rot.y * v.z;
  float y = rot.w * v.y - rot.z * z;
  z = rot.z * v.y + rot.w * z;
  float w = 1.0 - z / 3.6;
  gl_Position = vec4(x * screen.x, y * screen.y, 0.0, w);
  gl_PointSize = size * screen.z / max(0.3, w);
  float front = rot.z * q.y + rot.w * (-rot.x * q.x + rot.y * q.z);
  light = point.w * (0.72 + 0.28 * front);
}`;
    const fragment = `precision mediump float;
uniform vec4 tint; varying float light;
void main() { float r = length(gl_PointCoord - 0.5) * 2.0; gl_FragColor = vec4(tint.rgb, tint.a * light * (1.0 - smoothstep(0.38, 1.0, r))); }`;
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('link');
    gl.useProgram(program);
    shellBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, shellBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(shellPoints), gl.STATIC_DRAW);
    dustBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, dustBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(dustPoints), gl.STATIC_DRAW);
    loc.point = gl.getAttribLocation(program, 'point');
    gl.enableVertexAttribArray(loc.point);
    for (const name of ['center', 'radius', 'rot', 'screen', 'size', 'spin', 'tint']) loc[name] = gl.getUniformLocation(program, name);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
} catch {
  gl = null;
}
cloud.addEventListener('webglcontextlost', (event) => {
  event.preventDefault();
  gl = null;
  cloud.hidden = true;
});

// ---------- The camera ----------

let W = 1, H = 1, dpr = 1, cx = 0, cy = 0, unit = 1;
let yaw = -0.85, pitch = 0.5, rot = [0, 1, 0, 1];
let focus = [0, 0, 0], extent = 1.25;
let active = root, hover = null, animation = null, frame = 0, last = 0, clock = 0;
let spinning = !motion.matches, idleAt = 0, labels = 0;
let targets = [];
let dragging = null;

const viewCenter = (n) => (n.group ? n.pos : n.pos.map((v, i) => 0.58 * v + 0.42 * n.up.pos[i]));
const viewRadius = (n) => (n.group ? n.r * 1.25 : n.up.r * 0.86);

function project(p) {
  const a = (p[0] - focus[0]) / extent, b = (p[1] - focus[1]) / extent, c = (p[2] - focus[2]) / extent;
  const x = rot[1] * a + rot[0] * c;
  const z = -rot[0] * a + rot[1] * c;
  const y = rot[3] * b - rot[2] * z;
  const depth = rot[2] * b + rot[3] * z;
  const den = 1 - depth / 3.6;
  const s = unit / Math.max(0.05, den);
  return { x: cx + x * s, y: cy - y * s, z: depth, s: s / extent, ok: den > 0.12 };
}
const redraw = () => {
  if (!frame) frame = requestAnimationFrame(draw);
};

function camera(time) {
  if (!animation) {
    focus = viewCenter(active);
    extent = viewRadius(active);
    return;
  }
  const t = clamp((time - animation.t) / animation.ms, 0, 1);
  const v = t * t * (3 - 2 * t);
  extent = Math.exp(Math.log(animation.r0) * (1 - v) + Math.log(animation.r1) * v);
  focus = animation.c0.map((a, i) => a + (animation.c1[i] - a) * v);
  if (t === 1) {
    animation = null;
    labels = 0;
  }
}

// ---------- Drawing ----------

function shell(n, alpha, size) {
  gl.uniform3f(loc.center, (n.pos[0] - focus[0]) / extent, (n.pos[1] - focus[1]) / extent, (n.pos[2] - focus[2]) / extent);
  gl.uniform1f(loc.radius, n.r / extent);
  gl.uniform1f(loc.size, size);
  gl.uniform1f(loc.spin, clock * n.spin);
  gl.uniform4f(loc.tint, n.rgb[0] / 255, n.rgb[1] / 255, n.rgb[2] / 255, alpha);
  gl.drawArrays(gl.POINTS, 0, shellPoints.length / 4);
}

function ball(n, p, r, dim) {
  if (n.group) {
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 1.17);
    g.addColorStop(0, rgba(n.rgb, 0.025 * dim));
    g.addColorStop(0.71, rgba(n.rgb, 0.075 * dim));
    g.addColorStop(0.83, rgba(n.rgb, 0.12 * dim));
    g.addColorStop(1, rgba(n.rgb, 0));
    ctx.fillStyle = g;
    ctx.fillRect(p.x - r * 1.18, p.y - r * 1.18, r * 2.36, r * 2.36);
    const alpha = clamp(r / 46, 0.48, 0.96) * dim;
    if (gl) shell(n, alpha, clamp(r / 48 + 0.5, 1.15, 2.1));
    else {
      // Without WebGL, the same points, fewer, with the canvas.
      ctx.fillStyle = rgba(n.rgb, alpha * 0.6);
      const step = r < 14 ? 9 : r < 40 ? 6 : 4;
      for (let j = 0; j < shellPoints.length; j += 4 * step) {
        const q = project([0, 1, 2].map((k) => n.pos[k] + n.r * shellPoints[j + k]));
        if (q.ok) ctx.fillRect(q.x, q.y, 1.4, 1.4);
      }
    }
    return;
  }
  const size = n.type === 'sun' ? clamp(r * 0.42, 3, 17) : clamp(r * 0.3, 3, 11);
  const glow = Math.max(6, size * (n.type === 'sun' ? 5 : 3));
  const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, glow);
  g.addColorStop(0, rgba(n.rgb, 0.48 * dim));
  g.addColorStop(1, rgba(n.rgb, 0));
  ctx.fillStyle = g;
  ctx.fillRect(p.x - glow, p.y - glow, glow * 2, glow * 2);
  const core = Math.max(1.7, size * 0.78);
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = rgba(n.rgb, 0.95 * dim);
  ctx.lineWidth = Math.max(1.2, core * 0.26);
  ctx.beginPath();
  ctx.arc(p.x, p.y, core, 0, 2 * Math.PI);
  // As the legend says: filled, said by you; half, read from a source; a ring, proposed by an AI; dotted, inferred.
  if (n.type !== 'sun' && (n.invalidated || n.saidBy === 'ai' || n.saidBy === 'inferred')) {
    if (n.saidBy === 'inferred' && !n.invalidated) ctx.setLineDash([1.6, 2.4]);
    ctx.stroke();
    ctx.setLineDash([]);
    if (n.invalidated) {
      ctx.beginPath();
      ctx.moveTo(p.x - core * 1.25, p.y + core * 1.25);
      ctx.lineTo(p.x + core * 1.25, p.y - core * 1.25);
      ctx.stroke();
    }
  } else {
    ctx.fill();
    if (n.saidBy === 'source' && core > 3) {
      ctx.fillStyle = rgba(paper, 0.5 * dim);
      ctx.beginPath();
      ctx.arc(p.x, p.y, core * 0.98, -Math.PI / 2, Math.PI / 2);
      ctx.fill();
    }
  }
  if (hover === n || active === n) {
    ctx.strokeStyle = rgba(n.rgb, 0.84);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(p.x, p.y, size + 5, 0, 2 * Math.PI);
    ctx.stroke();
  }
  ctx.restore();
}

// A relation between two nodes under the group that is open goes between the children of that group that hold them.
function under(group, node) {
  const i = node.path.indexOf(group);
  return i < 0 ? null : node.path[i + 1] ?? null;
}
const STYLE = { accepted: [], proposed: [6, 4], rejected: [1.5, 3] };
function relations(primary) {
  // The sun of the open group, tied to each of its nodes.
  const heart = primary.sun && project(primary.sun.pos);
  if (heart?.ok)
    for (const n of primary.children) {
      const p = project(n.pos);
      const len = Math.hypot(p.x - heart.x, p.y - heart.y);
      if (n === primary.sun || !p.ok || len < 6) continue;
      const [s, u] = [Math.min(0.4, 20 / len), 1 - Math.min(0.5, (n.group ? n.r * p.s * 0.9 : 8) / len)];
      const lit = hover === n || active === n;
      ctx.strokeStyle = rgba(primary.sun.rgb, lit ? 0.8 : 0.34);
      ctx.lineWidth = lit ? 1.8 : 1.2;
      ctx.beginPath();
      ctx.moveTo(heart.x + s * (p.x - heart.x), heart.y + s * (p.y - heart.y));
      ctx.lineTo(heart.x + u * (p.x - heart.x), heart.y + u * (p.y - heart.y));
      ctx.stroke();
    }
  const seen = new Map();
  for (const node of order) {
    if (!node.path.includes(primary)) continue;
    for (const relation of node.relations) {
      if (!relation.out) continue;
      const a = under(primary, node);
      const b = under(primary, relation.other);
      if (!a || !b || a === b) continue;
      const key = `${a.id}/${b.id}/${relation.status}`;
      if (!seen.has(key)) seen.set(key, { a, b, status: relation.status ?? 'proposed', count: 0 });
      seen.get(key).count += 1;
    }
  }
  for (const { a, b, status, count } of seen.values()) {
    const pa = project(a.pos), pb = project(b.pos);
    if (!pa.ok || !pb.ok) continue;
    const dx = pb.x - pa.x, dy = pb.y - pa.y, len = Math.hypot(dx, dy);
    if (len < 6) continue;
    const cut = (n, q) => (n.group ? n.r * q.s * 0.74 : 8) / len;
    const s = Math.min(0.29, cut(a, pa)), u = 1 - Math.min(0.29, cut(b, pb));
    const A = [pa.x + s * dx, pa.y + s * dy], B = [pa.x + u * dx, pa.y + u * dy];
    const bend = 0.06 * len;
    const C = [(A[0] + B[0]) / 2 - (dy / len) * bend, (A[1] + B[1]) / 2 + (dx / len) * bend];
    const colour = status === 'rejected' ? bad : status === 'accepted' ? ink : soft;
    ctx.strokeStyle = rgba(colour, status === 'accepted' ? 0.7 : 0.55);
    ctx.lineWidth = 1.1 + Math.min(1.1, 0.28 * Math.log2(count));
    ctx.setLineDash(STYLE[status] ?? STYLE.proposed);
    ctx.beginPath();
    ctx.moveTo(A[0], A[1]);
    ctx.quadraticCurveTo(C[0], C[1], B[0], B[1]);
    ctx.stroke();
    ctx.setLineDash([]);
    let vx = B[0] - C[0], vy = B[1] - C[1];
    const l = Math.hypot(vx, vy) || 1;
    [vx, vy] = [vx / l, vy / l];
    ctx.beginPath();
    ctx.moveTo(B[0] - vx * 5 - vy * 2.3, B[1] - vy * 5 + vx * 2.3);
    ctx.lineTo(B[0], B[1]);
    ctx.lineTo(B[0] - vx * 5 + vy * 2.3, B[1] - vy * 5 - vx * 2.3);
    ctx.stroke();
  }
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
function label(t, used) {
  const { n, p, r } = t;
  let name = clip(n.name, hover === n || n.type === 'sun' ? 60 : W < 500 ? 24 : 34);
  if (hover === n && n.group) name += ` · ${n.leaves} ${n.leaves === 1 ? 'hoja' : 'hojas'}`;
  const size = W < 500 ? 12 : 14;
  ctx.font = `500 ${size}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
  const w = ctx.measureText(name).width + 19, h = size + 10;
  const x = clamp(p.x - w / 2, 1, W - w - 1);
  const shellR = n.group && r > 4 ? r * 0.96 : n.type === 'sun' ? 18 : 12;
  const ys = [p.y + shellR + 3, p.y - shellR - h - 3, p.y + shellR + h + 3, p.y - shellR - 2 * h - 3];
  for (const candidate of ys) {
    const y = clamp(candidate, 1, H - h - 1);
    if (used.some((b) => x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y)) continue;
    used.push({ x, y, w, h });
    ctx.fillStyle = rgba(paper, 0.89 * labels);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 4);
    ctx.fill();
    if (hover === n) {
      ctx.strokeStyle = rgba(n.rgb, 0.7 * labels);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.fillStyle = rgba(n.rgb, 0.95 * labels);
    ctx.fillRect(x + 4, y + 4, 3, h - 8);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = rgba(n.invalidated ? soft : ink, labels);
    ctx.fillText(name, x + w / 2 + 3, y + h / 2);
    return;
  }
}

function draw(time) {
  frame = 0;
  const dt = clamp((time - last) / 1000 || 0, 0, 0.05);
  last = time;
  if (!motion.matches) clock += dt;
  if (spinning && !dragging && time > idleAt && !hover) yaw += dt * 0.082;
  camera(time);
  rot = [Math.sin(yaw), Math.cos(yaw), Math.sin(pitch), Math.cos(pitch)];
  unit = Math.min(W * 0.52, H * 0.66);
  cx = W / 2;
  cy = H / 2;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const primary = active.group ? active : active.up;
  if (gl) {
    gl.viewport(0, 0, cloud.width, cloud.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform4f(loc.rot, rot[0], rot[1], rot[2], rot[3]);
    gl.uniform3f(loc.screen, (2 * unit) / W, (2 * unit) / H, dpr);
    gl.bindBuffer(gl.ARRAY_BUFFER, dustBuffer);
    gl.vertexAttribPointer(loc.point, 4, gl.FLOAT, false, 0, 0);
    gl.uniform3f(loc.center, 0, 0, 0);
    gl.uniform1f(loc.radius, 2.5);
    gl.uniform1f(loc.size, 1.5);
    gl.uniform1f(loc.spin, clock * 0.012);
    gl.uniform4f(loc.tint, 0.74, 0.84, 1, 0.5);
    gl.drawArrays(gl.POINTS, 0, dustPoints.length / 4);
    gl.bindBuffer(gl.ARRAY_BUFFER, shellBuffer);
    gl.vertexAttribPointer(loc.point, 4, gl.FLOAT, false, 0, 0);
  }
  // What is drawn: every sphere between a few pixels and the size of the stage, and what is inside the open group, its
  // ancestors and any sphere big enough to show it. Further back first.
  const drawn = [];
  (function explore(n) {
    const p = project(n.pos);
    const r = p.s * n.r;
    if (n !== root && p.ok && r < unit * 1.6 && (n.group ? r > 3 : true)) drawn.push({ n, p, r });
    if (n.group && (primary.path.includes(n) || r > 26)) n.children.forEach(explore);
  })(root);
  drawn.sort((a, b) => a.p.z - b.p.z);
  for (const { n, p, r } of drawn) {
    if (p.x + r < 0 || p.y + r < 0 || p.x - r > W || p.y - r > H) continue;
    ball(n, p, r, clamp(0.8 + 0.2 * p.z, 0.55, 1) * (n.path.includes(primary) ? 1 : 0.5));
  }
  relations(primary);
  targets = primary.children
    .map((n) => ({ n, p: project(n.pos), r: Math.max(3, project(n.pos).s * n.r) }))
    .filter(({ p }) => p.ok && p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H);
  if (!animation) {
    labels = Math.min(1, labels + dt * 4.5);
    const used = targets.filter((t) => t.n.type === 'sun').map(({ p }) => ({ x: p.x - 18, y: p.y - 18, w: 36, h: 36 }));
    targets
      .slice()
      .sort((a, b) => Number(b.n === hover) - Number(a.n === hover) || Number(b.n === active) - Number(a.n === active) || Number(b.n.type === 'sun') - Number(a.n.type === 'sun') || b.p.z - a.p.z)
      .forEach((t) => label(t, used));
  }
  if (!motion.matches || animation || spinning) redraw();
}

function fit() {
  const box = stage.getBoundingClientRect();
  [W, H] = [box.width, box.height];
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (const canvas of [surface, cloud]) {
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
  }
  redraw();
}
new ResizeObserver(fit).observe(stage);

// ---------- The panel ----------

function tag(text, kind = '') {
  return el('span', `tag ${kind}`, text);
}

function update() {
  const n = active;
  const path = $('[data-path]');
  path.replaceChildren(
    ...n.path.flatMap((step, i) => [
      ...(i ? [el('span', '', '›')] : []),
      step === n ? el('strong', '', step.name) : button(step.name, () => go(step), 'btn ghost'),
    ]),
  );
  const tags = [tag(KINDS[n.type] ?? n.type, n.id === TRAY || n.up?.id === TRAY ? 'doubt' : '')];
  if (n.saidBy) tags.push(tag(SAID[n.saidBy] ?? n.saidBy));
  if (n.memory) tags.push(tag(MEMORY[n.memory] ?? n.memory));
  if (n.invalidated) tags.push(tag('Invalidado', 'bad'));
  for (const t of n.tags ?? []) tags.push(tag(t));
  $('[data-tags]').replaceChildren(...tags);
  $('[data-title]').textContent = n.name;
  $('[data-detail]').textContent = n.text ?? (n.group ? `${n.children.length - (n.sun ? 1 : 0)} dentro · ${n.leaves} ${n.leaves === 1 ? 'hoja' : 'hojas'}` : '');
  const extra = [];
  if (n.url && URL.canParse(n.url) && new URL(n.url).protocol.startsWith('http')) {
    const a = el('a', '', n.url);
    Object.assign(a, { href: n.url, target: '_blank', rel: 'noopener noreferrer' });
    extra.push(a);
  }
  if (n.invalidated) {
    const { at, reason } = n.invalidated;
    extra.push(el('span', '', `Invalidado${at ? ` el ${new Date(at).toLocaleDateString('es')}` : ''}${reason ? `: ${reason}` : ''}.`));
    if (n.substitute) extra.push(el('span', '', 'Lo sustituye'), button(n.substitute.name, () => go(n.substitute)));
  }
  $('[data-extra]').replaceChildren(...extra);
  $('[data-origin]').replaceChildren(...(n.episodes?.length ? [el('span', '', `Sale de ${n.episodes.length === 1 ? 'el episodio' : 'los episodios'} ${n.episodes.join(', ')}`)] : []));
  const box = $('[data-relations-box]');
  box.hidden = n.relations.length === 0;
  $('[data-summary]').textContent = `${n.relations.length} ${n.relations.length === 1 ? 'relación' : 'relaciones'}`;
  $('[data-relations]').replaceChildren(
    ...n.relations.map((relation) => {
      const row = el('div', 'relation');
      row.append(el('span', '', `${relation.out ? '→' : '←'} ${relation.type}`), button(relation.other.name, () => go(relation.other)), tag(STATES[relation.status] ?? 'sin estado', relation.status === 'rejected' ? 'bad' : ''));
      if (relation.reason) row.append(el('small', '', relation.reason));
      return row;
    }),
  );
  // What it says: the report of a leaf, and of a group, its sun.
  const body = n.body ? markdown(n.body, (id) => nodes.get(id), go) : [];
  $('[data-content]').replaceChildren(...(n.sun ? [el('p', 'idea', n.sun.name)] : []), ...body);
  $('.side').scrollTop = 0;
  $('[data-select]').value = n.id;
  $('[data-up]').disabled = !n.up;
  $('[data-open]').disabled = true;
}

function go(node) {
  if (!node) return;
  animation = { c0: focus.slice(), r0: extent, c1: viewCenter(node), r1: viewRadius(node), t: performance.now(), ms: motion.matches ? 1 : 620 };
  active = node;
  hover = null;
  update();
  try {
    history.replaceState(null, '', node === root ? location.pathname : `#${encodeURIComponent(node.id)}`);
  } catch {}
  redraw();
}

const select = $('[data-select]');
select.replaceChildren(...order.map((n) => Object.assign(el('option', '', `${'  '.repeat(n.path.length - 1)}${n.type === 'sun' ? '☀ ' : ''}${n.name}`), { value: n.id })));
select.addEventListener('change', () => ($('[data-open]').disabled = select.value === active.id));
$('[data-open]').addEventListener('click', () => go(nodes.get(select.value)));
$('[data-up]').addEventListener('click', () => go(active.up));
$('[data-home]').addEventListener('click', () => go(root));
const spinButton = $('[data-spin]');
const setSpin = (on) => {
  spinning = on;
  spinButton.setAttribute('aria-pressed', String(on));
  redraw();
};
setSpin(spinning);
spinButton.addEventListener('click', () => setSpin(!spinning));
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && active.up) go(active.up);
});

// ---------- Pointer: drag to turn, a touch on a node to go in ----------

const at = (event) => {
  const box = surface.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top];
};
function hit([x, y]) {
  let best = null;
  for (const t of targets) {
    const d = Math.hypot(t.p.x - x, t.p.y - y);
    const reach = t.n.group ? t.r : t.n.type === 'sun' ? 20 : 12;
    if (d <= reach && (!best || d / reach < best.d)) best = { n: t.n, d: d / reach };
  }
  return best?.n ?? null;
}
surface.addEventListener('pointerdown', (event) => {
  surface.setPointerCapture(event.pointerId);
  dragging = { from: at(event), yaw, pitch, moved: false };
});
surface.addEventListener('pointermove', (event) => {
  const point = at(event);
  if (dragging) {
    const [dx, dy] = [point[0] - dragging.from[0], point[1] - dragging.from[1]];
    if (Math.hypot(dx, dy) > 4) dragging.moved = true;
    yaw = dragging.yaw + dx * 0.008;
    pitch = clamp(dragging.pitch + dy * 0.006, -1.2, 1.2);
    idleAt = performance.now() + 2500;
  } else {
    const next = hit(point);
    if (next !== hover) {
      hover = next;
      surface.style.cursor = hover ? 'pointer' : '';
    }
  }
  redraw();
});
surface.addEventListener('pointerup', (event) => {
  const was = dragging;
  dragging = null;
  if (was && !was.moved) {
    const node = hit(at(event));
    if (node) go(node);
  }
  redraw();
});
surface.addEventListener('pointerleave', () => {
  hover = null;
  redraw();
});

// ---------- The legend and the foot ----------

function key(className, colour, text) {
  const row = el('div', 'key');
  const mark = el('span', className);
  mark.style.setProperty('--c', rgba(colour));
  row.append(mark, el('span', '', text));
  return row;
}
$('[data-legend]').replaceChildren(
  key('dot ball', palette[0], 'Grupo o galaxia: contiene sus nodos'),
  key('dot sun', mix(palette[0], [255, 244, 214], 0.75), 'Sol: la idea central de su grupo'),
  key('dot', palette[0], 'Hoja dicha por ti'),
  key('dot half', palette[0], 'Hoja leída de una fuente'),
  key('dot ring', palette[0], 'Hoja propuesta por una IA'),
  key('dot dots', palette[0], 'Hoja inferida, sin confirmar'),
  key('dot ring', mix(palette[0], bad, 0.5), 'Invalidada: tachada'),
  key('dot ball', doubt, 'Bandeja de dudas'),
  key('ln', ink, 'Relación aceptada'),
  key('ln dash', soft, 'Relación propuesta'),
  key('ln dot2', bad, 'Relación rechazada'),
);
$('[data-foot]').textContent = `${order.filter((n) => n.type !== 'sun').length} nodos · ${tree.unplaced} ${tree.unplaced === 1 ? 'evento sin colocar' : 'eventos sin colocar'} · al día hasta el episodio ${tree.cursor}`;

const start = nodes.get(decodeURIComponent(location.hash.slice(1)));
active = start && order.includes(start) ? start : root;
update();
fit();
