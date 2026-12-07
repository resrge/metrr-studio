// A projector: the newest frame, scaled to fit, on a black background.
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
let pending = null;
// The Multiview projector: Program (and Preview in Studio Mode) on top, every scene below.
const multiview = new URLSearchParams(location.search).get('kind') === 'multiview' && window.MetrrMultiview
  ? (() => {
    canvas.hidden = true;
    const host = document.createElement('div');
    host.className = 'mv-full';
    document.body.prepend(host);
    return window.MetrrMultiview.createMultiview(host, { interactive: false });
  })()
  : null;
if (multiview && window.projector.onMultiviewState) window.projector.onMultiviewState((st) => multiview.setState(st));
window.projector.onFrame((f) => {
  if (multiview) multiview.frame(f);
  else pending = f;
});
function draw() {
  if (pending) {
    const f = pending;
    pending = null;
    if (canvas.width !== f.width || canvas.height !== f.height) {
      canvas.width = f.width;
      canvas.height = f.height;
    }
    ctx.putImageData(new ImageData(new Uint8ClampedArray(f.data.buffer, f.data.byteOffset, f.data.byteLength), f.width, f.height), 0, 0);
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.projector.close();
  if (e.key === 'F11' || (e.key === 'Enter' && e.altKey)) window.projector.toggleFullscreen();
});
window.addEventListener('dblclick', () => window.projector.toggleFullscreen());
window.addEventListener('contextmenu', () => window.projector.close());
// hide the cursor and the hint when the mouse rests
let idle = null;
const wake = () => {
  document.body.classList.remove('idle');
  clearTimeout(idle);
  idle = setTimeout(() => document.body.classList.add('idle'), 2000);
};
window.addEventListener('mousemove', wake);
wake();
