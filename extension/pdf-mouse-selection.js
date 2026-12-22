// PDF.js positions each text run separately. In the gaps Chromium can return a
// caret on the entire layer, several paragraphs away from the mouse.
function textCaret(layer, x, y) {
  const doc = layer.ownerDocument;
  const hit = doc.caretPositionFromPoint(x, y);
  if (hit?.offsetNode.nodeType === Node.TEXT_NODE && layer.contains(hit.offsetNode)) {
    const rect = hit.offsetNode.parentElement.getBoundingClientRect();
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return hit;
  }

  let nearest;
  let bestDy = Infinity;
  let bestDx = Infinity;
  for (const span of layer.querySelectorAll("span:not(.markedContent):not([role=img])")) {
    const node = span.firstChild;
    if (node?.nodeType !== Node.TEXT_NODE || !node.length) continue;
    const rect = span.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const dy = Math.max(rect.top - y, y - rect.bottom, 0);
    const dx = Math.max(rect.left - x, x - rect.right, 0);
    if (dy > bestDy || (dy === bestDy && dx >= bestDx)) continue;
    bestDy = dy;
    bestDx = dx;
    nearest = { node, rect, rtl: span.dir === "rtl" };
  }
  if (!nearest) return null;
  const { node, rect, rtl } = nearest;
  const inset = Math.min(0.5, rect.width / 2);
  const projectedX = Math.max(rect.left + inset, Math.min(rect.right - inset, x));
  const caret = doc.caretPositionFromPoint(projectedX, (rect.top + rect.bottom) / 2);
  if (caret?.offsetNode === node) return caret;
  const leftHalf = x < (rect.left + rect.right) / 2;
  return { offsetNode: node, offset: leftHalf !== rtl ? 0 : node.length };
}

function edgeScroll(position, start, end) {
  const before = Math.max(0, start + 28 - position);
  const after = Math.max(0, position - end + 28);
  return Math.sign(after - before) * Math.min(24, Math.ceil(Math.abs(after - before) / 3));
}

export class PdfMouseSelection {
  #drag = null;
  #frame = 0;

  constructor(container, layerAt, onFinish) {
    const doc = container.ownerDocument;
    this.refresh = () => {
      const drag = this.#drag;
      if (!drag) return;
      const bounds = container.getBoundingClientRect();
      const x = Math.max(bounds.left + 1, Math.min(bounds.right - 1, drag.x));
      const y = Math.max(bounds.top + 1, Math.min(bounds.bottom - 1, drag.y));
      const layer = layerAt(container.scrollTop + y - bounds.top);
      const focus = layer && textCaret(layer, x, y);
      const selection = doc.getSelection();
      if (focus && (selection.focusNode !== focus.offsetNode || selection.focusOffset !== focus.offset)) {
        selection.setBaseAndExtent(drag.anchor.offsetNode, drag.anchor.offset, focus.offsetNode, focus.offset);
      }
    };

    const scroll = () => {
      this.#frame = 0;
      const drag = this.#drag;
      if (!drag) return;
      const bounds = container.getBoundingClientRect();
      const left = container.scrollLeft;
      const top = container.scrollTop;
      container.scrollBy(edgeScroll(drag.x, bounds.left, bounds.right), edgeScroll(drag.y, bounds.top, bounds.bottom));
      if (container.scrollTop !== top || container.scrollLeft !== left) this.#frame = requestAnimationFrame(scroll);
    };

    container.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.ctrlKey ||
          event.metaKey || event.altKey || event.sourceCapabilities?.firesTouchEvents) return;
      const layer = event.target.closest(".textLayer");
      if (!layer) return;
      const anchor = textCaret(layer, event.clientX, event.clientY);
      if (!anchor) return;
      event.preventDefault();
      this.finish();
      container.focus({ preventScroll: true });
      doc.getSelection().collapse(anchor.offsetNode, anchor.offset);
      const controller = new AbortController();
      const options = { signal: controller.signal };
      const drag = { anchor, controller, onFinish, x: event.clientX, y: event.clientY };
      this.#drag = drag;
      const move = (e) => {
        drag.x = e.clientX;
        drag.y = e.clientY;
        this.refresh();
      };
      doc.defaultView.addEventListener("mousemove", (e) => {
        if (!(e.buttons & 1)) return this.finish();
        move(e);
        if (!this.#frame) this.#frame = requestAnimationFrame(scroll);
      }, options);
      doc.defaultView.addEventListener("mouseup", (e) => {
        if (e.button !== 0) return;
        move(e);
        this.finish();
      }, options);
      doc.defaultView.addEventListener("blur", () => this.finish(), options);
      container.addEventListener("scroll", this.refresh, options);
    });
  }

  get active() {
    return Boolean(this.#drag);
  }

  finish() {
    if (!this.#drag) return;
    const { controller, onFinish } = this.#drag;
    this.#drag = null;
    controller.abort();
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    onFinish();
  }
}
