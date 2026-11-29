// OBS placement maths, shared by the OBS importer (main process) and the UI (which finishes
// placing imported sources once their size is known). Plain script: works with require() and
// as a <script> in the renderer (window.ObsPlacement).
(function (root) {
const ALIGN_LEFT = 1;
  const ALIGN_RIGHT = 2;
  const ALIGN_TOP = 4;
  const ALIGN_BOTTOM = 8;
  
  function alignOffset(align, w, h) {
    const x = align & ALIGN_LEFT ? 0 : align & ALIGN_RIGHT ? w : w / 2;
    const y = align & ALIGN_TOP ? 0 : align & ALIGN_BOTTOM ? h : h / 2;
    return { x, y };
  }
  
  function rotate(p, deg) {
    const r = (deg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
  }
  
  /**
   * OBS placement (pos, scale, rotation, alignment, bounds, crop) + the source's natural size →
   * Metrr transform (unrotated top-left, scale, rotation about the centre, crop).
   */
  function placeItem(o, size) {
    const crop = { l: o.crop.l || 0, t: o.crop.t || 0, r: o.crop.r || 0, b: o.crop.b || 0 };
    const cw = Math.max(1, size.w - crop.l - crop.r);
    const ch = Math.max(1, size.h - crop.t - crop.b);
    let sx = Math.abs(o.scale.x ?? 1);
    let sy = Math.abs(o.scale.y ?? 1);
    let boxW = cw * sx;
    let boxH = ch * sy;
    let inner = { x: 0, y: 0 }; // where the drawn source sits inside the (bounds) box
    if (o.boundsType && o.bounds) {
      const bw = Math.abs(o.bounds.x || 0);
      const bh = Math.abs(o.bounds.y || 0);
      const fitIn = Math.min(bw / cw, bh / ch);
      switch (o.boundsType) {
        case 1: // stretch
          sx = bw / cw;
          sy = bh / ch;
          break;
        case 2: // scale inner
          sx = sy = fitIn;
          break;
        case 3: // scale outer
          sx = sy = Math.max(bw / cw, bh / ch);
          break;
        case 4: // scale to width
          sx = sy = bw / cw;
          break;
        case 5: // scale to height
          sx = sy = bh / ch;
          break;
        case 6: // max only
          sx = sy = Math.min(1, fitIn);
          break;
        default:
          break;
      }
      const w = cw * sx;
      const h = ch * sy;
      const ba = o.boundsAlign ?? 0;
      inner = {
        x: ba & ALIGN_LEFT ? 0 : ba & ALIGN_RIGHT ? bw - w : (bw - w) / 2,
        y: ba & ALIGN_TOP ? 0 : ba & ALIGN_BOTTOM ? bh - h : (bh - h) / 2,
      };
      boxW = bw;
      boxH = bh;
    }
    const w = cw * sx;
    const h = ch * sy;
    // OBS rotates about the alignment point (pos); Metrr about the centre.
    const a = alignOffset(o.align ?? ALIGN_LEFT | ALIGN_TOP, boxW, boxH);
    const local = { x: inner.x + w / 2 - a.x, y: inner.y + h / 2 - a.y };
    const r = rotate(local, o.rot || 0);
    const cx = (o.pos.x || 0) + r.x;
    const cy = (o.pos.y || 0) + r.y;
    return {
      x: cx - w / 2,
      y: cy - h / 2,
      scaleX: sx,
      scaleY: sy,
      rotation: o.rot || 0,
      cropLeft: crop.l,
      cropTop: crop.t,
      cropRight: crop.r,
      cropBottom: crop.b,
    };
  }

  const api = { placeItem, alignOffset, rotate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ObsPlacement = api;
})(typeof window !== 'undefined' ? window : globalThis);
