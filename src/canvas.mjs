// The canvas animation loop. The renderer is kept out of Lustre's virtual DOM:
// Gleam computes the full curve of every path once (whenever the code or
// `shape_slider` changes) and pushes it here via `setDrawing`. A single
// requestAnimationFrame loop owns the clock and, each frame, reveals a growing
// prefix of the precomputed points straight to the 2D context. So per frame
// there is no geometry work and no vdom diffing — just canvas strokes — which
// is what lets many paths animate at high frame rates.
//
// Dragging on the canvas warps the drawing (see "Warping" below). That also
// happens here, outside Lustre, so a drag doesn't go through the update loop.
//
// Values cross the Gleam/JS boundary directly — no JSON: a Gleam record arrives
// as an object with named fields, and a Gleam list is iterable.


let canvas = null;
let ctx = null;
// { paths: [{ raw, sub, pts, thickness, color, start, end }] }
// raw: the points from Gleam. sub: raw split into shorter pieces, made once the
// first time a warp needs it. pts: the points actually drawn, which are raw
// or a warped copy of sub.
let drawing = null;
let rate = 1; // a multiple of normal speed; negative plays the drawing backward
let clock = 0; // the drawing's time, in tenths of a second, in [0, endClock]
let lastTs = 0;
let running = false;
let framesWithoutCanvas = 0;

const TENTHS_PER_SECOND = 10;
// How many frames (about 10 seconds' worth) to wait for the canvas to appear
// before reporting that it hasn't.
const MAX_FRAMES_WITHOUT_CANVAS = 600;

// ── Warping ───────────────────────────────────────────────────────────────────
//
// Each drag makes a handle: `from` is where the drag started and `to` is where
// it ended, both in world coordinates. Every point of the drawing moves by an
// affine map fitted to all the handles (moving least squares, Schaefer, McPhail
// and Warren, 2006), so nearby handles affect a point most and distant geometry
// barely moves. Four fixed anchors at the corners of a box just outside the view
// pin the far field. Their distance sets how far a single drag's influence
// reaches: closer anchors keep it more local. At this value a single handle moves
// the nearby drawing with it and its influence falls to about half by 200 units.

const MAX_HANDLES = 12;
// World units: a drag that starts this close to a handle's target moves that
// handle instead of making a new one.
const GRAB_RADIUS = 30;
// World units between the points that a segment is split into before warping,
// so a straight line has enough points to bend.
const SUBDIVIDE_SPACING = 8;
const ANCHOR_DISTANCE = 300;
const ANCHORS = [
  [-ANCHOR_DISTANCE, -ANCHOR_DISTANCE],
  [ANCHOR_DISTANCE, -ANCHOR_DISTANCE],
  [ANCHOR_DISTANCE, ANCHOR_DISTANCE],
  [-ANCHOR_DISTANCE, ANCHOR_DISTANCE],
];
const MARKER_COLOR = "#ff7a59";

let handles = []; // committed handles, each { from: {x, y}, to: {x, y} }
let dragging = null; // the handle being dragged right now, same shape
let dragEnd = "to"; // which end of `dragging` is moving: "from" (ring) or "to" (dot)
let activePointer = null; // pointerId of the drag in progress
let hovered = null; // { index, end } of the handle endpoint under the pointer, or null
let lastTap = null; // { time, x, y } for double-tap/double-click removal
let warpDirty = false; // the warp must be recomputed before the next frame

const DOUBLE_TAP_MS = 350;

// Scratch result of mlsPoint, so that warping a point allocates nothing.
let rx = 0;
let ry = 0;

// Replace the drawing being animated. `pathList` is the List(RenderPath) built
// by render.gleam; each path's points are packed into a flat Float64Array so
// the per-frame draw loop touches only contiguous numbers.
export function setDrawing(pathList) {
  const paths = [];
  for (const p of pathList) {
    const flat = [];
    for (const q of p.points) flat.push(q.x, q.y);
    const raw = new Float64Array(flat);
    paths.push({
      raw,
      sub: null,
      pts: raw,
      thickness: p.thickness,
      color: p.color,
      start: p.start,
      end: p.end,
    });
  }
  // Keep the current clock across drawing swaps: dragging the shape slider on an
  // already-finished drawing shows the new shape complete, rather than restarting.
  // `endClock` is the moment the last path finishes drawing, past which the frame
  // loop holds time still (see frame).
  drawing = { paths, endClock: drawingEndClock(paths) };
  // The warp carries over to the new drawing, so a warp survives a code edit or a
  // shape-slider change.
  applyWarp();
  if (!running) {
    running = true;
    lastTs = performance.now();
    requestAnimationFrame(frame);
  }
}

// The clock at which every path has fully drawn — the largest per-path finish
// time (u = 1). A path finishes at its `end` time, or right at `start` when it
// has no positive duration (end ≤ start, an instant path). An empty drawing
// has nothing to finish, so time runs on unbounded (Infinity).
function drawingEndClock(paths) {
  let end = Infinity;
  for (const p of paths) {
    const finish = Math.max(p.start, p.end);
    end = end === Infinity ? finish : Math.max(end, finish);
  }
  return end;
}

export function setSpeed(r) {
  rate = r;
}

// Jump the animation back to the start (empty canvas).
export function resetClock() {
  clock = 0;
}

function frame(ts) {
  // Cap dt so a backgrounded/paused tab can't jump the clock far ahead.
  const dt = Math.min((ts - lastTs) / 1000, 0.1);
  lastTs = ts;
  // Warp at most once per frame, however many pointer moves happened since the last one.
  if (warpDirty) {
    warpDirty = false;
    applyWarp();
  }
  // The clock runs forward, each path drawing in over its window and then
  // staying; there is no loop back to an empty canvas. It is bounded at both
  // ends: reverse rewinds only as far as the start (0), and forward stops the
  // instant the last path has fully drawn (endClock), so time never runs on past
  // a finished drawing.
  clock += dt * rate * TENTHS_PER_SECOND;
  clock = clamp(clock, 0, drawing.endClock);
  render();
  requestAnimationFrame(frame);
}

// Match the backing store to the element's CSS size (× device pixel ratio) so
// the drawing stays crisp; only touched when the size actually changes.
function ensureSize() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
    canvas.width = w;
    canvas.height = h;
  }
}

// Find the page's canvas, which Lustre can add to the page after the first drawing
// arrives. Returns whether it is there.
function findCanvas() {
  const el = document.getElementById("animation-canvas");
  if (!el) {
    framesWithoutCanvas += 1;
    if (framesWithoutCanvas === MAX_FRAMES_WITHOUT_CANVAS) {
      console.error('The page has no <canvas id="animation-canvas"> element to draw on.');
    }
    return false;
  }
  if (el !== canvas) {
    canvas = el;
    ctx = canvas.getContext("2d");
    attachPointerHandlers(el);
  }
  return true;
}

function render() {
  if (!findCanvas()) return;
  ensureSize();
  const w = canvas.width;
  const h = canvas.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);
  // Draw functions work in a 0..1000 world centred on the origin: scale it to
  // fill the canvas and translate (0, 0) to the middle, so positive coordinates
  // run toward the bottom-right corner.
  ctx.setTransform(w / 1000, 0, 0, h / 1000, w / 2, h / 2);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const p of drawing.paths) {
    // Each path is revealed by a parameter u ∈ [0, 1] that advances at a steady
    // rate. A path is complete once u reaches 1.
    const u = penU(p);
    // `u` clamps to 0 both before a path starts and at the very instant it
    // does, so it can't tell "not yet" from "just begun". Gate on the start
    // time instead, so a just-begun path is shown at rest at u = 0
    // rather than staying hidden until the clock advances.
    if (clock >= p.start) {
      drawUpToU(p, u);
    }
  }
  drawWarpMarkers();
}

// How much of a path is revealed now: its parameter u ∈ [0, 1], advancing
// linearly from its start time to its end time — 0 before it starts, 1 once
// done. A path with no positive duration (end ≤ start) appears complete the
// moment it starts.
function penU(p) {
  const duration = p.end - p.start;
  if (duration <= 0) return clock >= p.start ? 1 : 0;
  const u = (clock - p.start) / duration;
  return u < 0 ? 0 : u > 1 ? 1 : u;
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// Stroke the first `u` fraction of a path's polyline, interpolating the final
// partial segment so the curve reveals smoothly rather than a vertex at a time.
function drawUpToU(p, u) {
  const pts = p.pts;
  const count = pts.length / 2;
  if (count < 2) return;
  const segs = count - 1;
  const f = u * segs;
  const k = Math.min(segs, Math.floor(f));
  ctx.beginPath();
  ctx.moveTo(pts[0], pts[1]);
  for (let i = 1; i <= k; i++) ctx.lineTo(pts[2 * i], pts[2 * i + 1]);
  const frac = f - k;
  if (k < segs && frac > 0) {
    const ax = pts[2 * k];
    const ay = pts[2 * k + 1];
    const bx = pts[2 * k + 2];
    const by = pts[2 * k + 3];
    ctx.lineTo(ax + (bx - ax) * frac, ay + (by - ay) * frac);
  }
  ctx.lineWidth = p.thickness;
  ctx.strokeStyle = p.color;
  ctx.stroke();
}

// ── Warping: computing it ─────────────────────────────────────────────────────

// Recompute every path's points from its raw points and the current handles.
// With no handles the raw points are shown unchanged, so nothing is computed
// until the user first drags.
function applyWarp() {
  if (!drawing) return;
  const pairs = warpPairs();
  for (const p of drawing.paths) {
    if (pairs.length === 0) {
      p.pts = p.raw;
      continue;
    }
    if (p.sub === null) p.sub = subdivide(p.raw);
    const out = new Float64Array(p.sub.length);
    warpInto(pairs, p.sub, out);
    p.pts = out;
  }
}

// The control pairs for the warp: the fixed anchors (which map to themselves),
// then each handle, including the one being dragged. Empty if there are none,
// meaning no warp.
function warpPairs() {
  const all = dragging ? [...handles, dragging] : handles;
  if (all.length === 0) return [];
  const pairs = ANCHORS.map(([x, y]) => ({ px: x, py: y, qx: x, qy: y }));
  for (const h of all) {
    pairs.push({ px: h.from.x, py: h.from.y, qx: h.to.x, qy: h.to.y });
  }
  return pairs;
}

// Split each segment of a polyline into equal pieces about SUBDIVIDE_SPACING
// long. Equal pieces within each segment keep the reveal progressing evenly
// along it.
function subdivide(flat) {
  const count = flat.length / 2;
  if (count < 2) return flat;
  const out = [];
  for (let i = 0; i < count - 1; i++) {
    const ax = flat[2 * i];
    const ay = flat[2 * i + 1];
    const bx = flat[2 * i + 2];
    const by = flat[2 * i + 3];
    const n = Math.max(
      1,
      Math.ceil(Math.hypot(bx - ax, by - ay) / SUBDIVIDE_SPACING),
    );
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push(ax + (bx - ax) * t, ay + (by - ay) * t);
    }
  }
  out.push(flat[flat.length - 2], flat[flat.length - 1]);
  return Float64Array.from(out);
}

// Write the warped position of every point in `src` (flat x, y pairs) into `out`.
function warpInto(pairs, src, out) {
  for (let i = 0; i < src.length; i += 2) {
    mlsPoint(pairs, src[i], src[i + 1]);
    out[i] = rx;
    out[i + 1] = ry;
  }
}

// Moving least squares with an affine deformation (Schaefer, McPhail and
// Warren, 2006). Sets rx and ry to where the point (vx, vy) moves to.
function mlsPoint(pairs, vx, vy) {
  // Weighted centroids of the source (p) and target (q) handle positions.
  let wsum = 0;
  let pcx = 0;
  let pcy = 0;
  let qcx = 0;
  let qcy = 0;
  for (const c of pairs) {
    const dx = c.px - vx;
    const dy = c.py - vy;
    const d2 = dx * dx + dy * dy;
    // Exactly on a handle: that handle's target is the answer.
    if (d2 < 1e-9) {
      rx = c.qx;
      ry = c.qy;
      return;
    }
    const w = 1 / d2;
    wsum += w;
    pcx += w * c.px;
    pcy += w * c.py;
    qcx += w * c.qx;
    qcy += w * c.qy;
  }
  pcx /= wsum;
  pcy /= wsum;
  qcx /= wsum;
  qcy /= wsum;

  // A = Σ w·p̂ᵀp̂ and B = Σ w·p̂ᵀq̂, where p̂ and q̂ are the handle positions
  // measured from their centroids. A is symmetric, so only three entries are kept.
  let a00 = 0;
  let a01 = 0;
  let a11 = 0;
  let b00 = 0;
  let b01 = 0;
  let b10 = 0;
  let b11 = 0;
  for (const c of pairs) {
    const w = 1 / ((c.px - vx) ** 2 + (c.py - vy) ** 2);
    const px = c.px - pcx;
    const py = c.py - pcy;
    const qx = c.qx - qcx;
    const qy = c.qy - qcy;
    a00 += w * px * px;
    a01 += w * px * py;
    a11 += w * py * py;
    b00 += w * px * qx;
    b01 += w * px * qy;
    b10 += w * py * qx;
    b11 += w * py * qy;
  }

  const ux = vx - pcx;
  const uy = vy - pcy;
  const det = a00 * a11 - a01 * a01;
  // With no spread among the handles there is no affine map to fit, so just shift.
  if (Math.abs(det) < 1e-12) {
    rx = ux + qcx;
    ry = uy + qcy;
    return;
  }

  // M = A⁻¹B, and the warped point is (v - p̄)·M + q̄, with a row vector times M.
  const i00 = a11 / det;
  const i01 = -a01 / det;
  const i11 = a00 / det;
  const m00 = i00 * b00 + i01 * b10;
  const m01 = i00 * b01 + i01 * b11;
  const m10 = i01 * b00 + i11 * b10;
  const m11 = i01 * b01 + i11 * b11;
  rx = ux * m00 + uy * m10 + qcx;
  ry = ux * m01 + uy * m11 + qcy;
}

// ── Warping: pointer input ────────────────────────────────────────────────────

function attachPointerHandlers(el) {
  el.addEventListener("pointerdown", onPointerDown);
  el.addEventListener("pointermove", onPointerMove);
  el.addEventListener("pointerup", onPointerUp);
  el.addEventListener("pointercancel", onPointerUp);
  el.addEventListener("pointerleave", onPointerLeave);
  el.addEventListener("contextmenu", onContextMenu);
}

// Convert a pointer event to world coordinates: the inverse of the transform in
// render(), which maps the 1000-unit world box onto the canvas, centred.
function toWorld(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - r.left - r.width / 2) * 1000) / r.width,
    y: ((e.clientY - r.top - r.height / 2) * 1000) / r.height,
  };
}

function onPointerDown(e) {
  // Only one primary pointer drags at a time; ignore secondary buttons (e.g. right-click).
  if (!drawing || activePointer !== null || !e.isPrimary || e.button !== 0) return;
  const w = toWorld(e);
  const hit = nearestEndpoint(w);
  if (hit) {
    const now = performance.now();
    // Double-click or double-tap on either end of a handle removes it.
    if (
      lastTap &&
      now - lastTap.time < DOUBLE_TAP_MS &&
      Math.hypot(w.x - lastTap.x, w.y - lastTap.y) < GRAB_RADIUS
    ) {
      handles.splice(hit.index, 1);
      lastTap = null;
      hovered = null;
      warpDirty = true;
      return;
    }
    lastTap = { time: now, x: w.x, y: w.y };
    // Grab either the anchor ring ("from") or target dot ("to") to edit it.
    dragEnd = hit.end;
    const h = handles[hit.index];
    dragging = { from: h.from, to: h.to };
    dragging[dragEnd] = w;
    handles.splice(hit.index, 1);
    hovered = null;
  } else {
    lastTap = null;
    dragEnd = "to";
    dragging = { from: w, to: w };
  }
  activePointer = e.pointerId;
  canvas.setPointerCapture(e.pointerId);
  canvas.style.cursor = "grabbing";
  warpDirty = true;
}

function onPointerMove(e) {
  const w = toWorld(e);
  if (dragging && e.pointerId === activePointer) {
    dragging[dragEnd] = w;
    warpDirty = true;
    return;
  }
  if (!dragging && drawing) {
    hovered = nearestEndpoint(w);
    canvas.style.cursor = hovered ? "pointer" : "grab";
  }
}

function onPointerUp(e) {
  if (e.pointerId !== activePointer) return;
  activePointer = null;
  if (dragging) {
    // A drag that went nowhere isn't a handle. Dragging either end onto the other
    // removes the handle.
    const moved = Math.hypot(
      dragging.to.x - dragging.from.x,
      dragging.to.y - dragging.from.y,
    );
    if (moved > 2) {
      handles.push(dragging);
      if (handles.length > MAX_HANDLES) handles.shift();
    }
    dragging = null;
  }
  hovered = nearestEndpoint(toWorld(e));
  canvas.style.cursor = hovered ? "pointer" : "grab";
  warpDirty = true;
}

function onPointerLeave() {
  if (!dragging) {
    hovered = null;
    if (canvas) canvas.style.cursor = "grab";
  }
}

// Right-clicking either end of a handle removes that handle.
function onContextMenu(e) {
  if (!drawing) return;
  const hit = nearestEndpoint(toWorld(e));
  if (hit) {
    e.preventDefault();
    handles.splice(hit.index, 1);
    hovered = null;
    canvas.style.cursor = "grab";
    warpDirty = true;
  }
}

// The nearest handle endpoint ("to" dot or "from" ring) within GRAB_RADIUS, or null.
function nearestEndpoint(w) {
  let best = null;
  let bestDistance = GRAB_RADIUS;
  handles.forEach((h, i) => {
    const dTo = Math.hypot(h.to.x - w.x, h.to.y - w.y);
    if (dTo < bestDistance) {
      best = { index: i, end: "to" };
      bestDistance = dTo;
    }
    const dFrom = Math.hypot(h.from.x - w.x, h.from.y - w.y);
    if (dFrom < bestDistance) {
      best = { index: i, end: "from" };
      bestDistance = dFrom;
    }
  });
  return best;
}

// Remove every handle, so the drawing is shown as the draw function made it.
export function resetWarp() {
  handles = [];
  dragging = null;
  activePointer = null;
  hovered = null;
  lastTap = null;
  applyWarp();
}

// Draw each handle as a ring where its drag started and a dot where it ended,
// joined by a dashed line. Drawn in world coordinates, after the paths.
function drawWarpMarkers() {
  const all = dragging ? [...handles, dragging] : handles;
  if (all.length === 0) return;
  ctx.strokeStyle = MARKER_COLOR;
  ctx.fillStyle = MARKER_COLOR;
  ctx.lineWidth = 3;
  all.forEach((h, i) => {
    const isHovered = !dragging && hovered && hovered.index === i;
    const fromR = isHovered && hovered.end === "from" ? 16 : 12;
    const toR = isHovered && hovered.end === "to" ? 16 : 12;
    ctx.setLineDash([8, 8]);
    ctx.beginPath();
    ctx.moveTo(h.from.x, h.from.y);
    ctx.lineTo(h.to.x, h.to.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(h.from.x, h.from.y, fromR, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(h.to.x, h.to.y, toR, 0, 2 * Math.PI);
    ctx.fill();
  });
}
