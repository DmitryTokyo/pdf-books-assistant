import { readOutline } from './pdf-outline.js';
import { joinPageText, readSectionBoundary } from './pdf-section-text.js';
import { AnnotationEditorType, AnnotationMode, AnnotationType, GlobalWorkerOptions, TextLayer, getDocument } from "./vendor/build/pdf.mjs";
import { PdfMouseSelection } from "./pdf-mouse-selection.js";
import { highlightShape, mergeLines } from "./pdf-highlight.js";

const vendorUrl = (path) => new URL(`./vendor/${path}`, import.meta.url).href;
GlobalWorkerOptions.workerSrc = vendorUrl("build/pdf.worker.mjs");

const PAGE_GUTTER = 24;
const PDF_TO_CSS_UNITS = 96 / 72;
const MAX_CANVAS_PIXELS = 5_000_000;
const SEARCH_LIMIT = 60;
const TEXT_MARKS = new Set([
  AnnotationType.HIGHLIGHT, AnnotationType.UNDERLINE, AnnotationType.SQUIGGLY, AnnotationType.STRIKEOUT,
]);
const HIGHLIGHT_COLOR = [255, 226, 89];

function readSelectedText(range, layer) {
  if (!range.intersectsNode(layer)) return "";

  const clipped = layer.ownerDocument.createRange();
  clipped.selectNodeContents(layer);
  if (layer.contains(range.startContainer)) {
    clipped.setStart(range.startContainer, range.startOffset);
  }
  if (layer.contains(range.endContainer)) {
    clipped.setEnd(range.endContainer, range.endOffset);
  }

  // Range.toString() discards the line breaks that PDF.js represents as elements.
  const walker = layer.ownerDocument.createTreeWalker(
    clipped.cloneContents(), NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
  );
  const parts = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) parts.push(node.data);
    if (node.nodeName === "BR") parts.push("\n");
  }
  return parts.join("").trim();
}

// Measure text nodes, because a range over whole elements repeats their boxes.
function selectedRects(range, layer) {
  const origin = layer.getBoundingClientRect();
  const walker = layer.ownerDocument.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const rects = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.data.trim() || !range.intersectsNode(node)) continue;
    const part = layer.ownerDocument.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    for (const rect of part.getClientRects()) {
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      rects.push({
        left: rect.left - origin.left, right: rect.right - origin.left,
        top: rect.top - origin.top, bottom: rect.bottom - origin.top,
      });
    }
  }
  return rects;
}

function pageNumberOf(node) {
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  return Number(element?.closest(".pdf-page")?.dataset.pageNumber);
}

function besideSelection(range, layer, before) {
  const adjacent = layer.ownerDocument.createRange();
  adjacent.selectNodeContents(layer);
  if (before) {
    if (!layer.contains(range.startContainer)) return "";
    adjacent.setEnd(range.startContainer, range.startOffset);
  } else {
    if (!layer.contains(range.endContainer)) return "";
    adjacent.setStart(range.endContainer, range.endOffset);
  }
  const text = readSelectedText(adjacent, layer);
  return before ? text.slice(-2000) : text.slice(0, 2000);
}

export class PdfReader {
  #container;
  #callbacks;
  #loadingTask;
  #pdf;
  #pages = [];
  #text = new Map();
  #active = new Set();
  #mouseSelection;
  #zoom = 1;
  #fitWidth = 0;
  #currentPage = 0;
  #navigationTop = null;
  #highlightId = 0;
  #added = new Map();
  #searchId = 0;
  #renderFrame = 0;
  #selectionFrame = 0;
  #observer;

  constructor(container, callbacks = {}) {
    this.#container = container;
    this.#callbacks = callbacks;
    this.#observer = new ResizeObserver(() => this.#resize());
    container.classList.add("pdf-reader");
    this.#mouseSelection = new PdfMouseSelection(container, (y) => {
      const page = this.#pages[this.#firstPageAfter(y)];
      return page && y >= page.element.offsetTop ? page.job?.layer : null;
    }, this.#queueSelection);
    container.addEventListener("scroll", this.#queueRender, { passive: true });
    container.ownerDocument.addEventListener("selectionchange", this.#queueSelection);
  }

  async open(data) {
    const previous = this.close();
    const task = getDocument({
      data,
      cMapUrl: vendorUrl("cmaps/"),
      cMapPacked: true,
      standardFontDataUrl: vendorUrl("standard_fonts/"),
      iccUrl: vendorUrl("iccs/"),
      wasmUrl: vendorUrl("wasm/"),
      useWorkerFetch: true,
      isEvalSupported: false,
    });
    this.#loadingTask = task;

    try {
      const [pdf] = await Promise.all([task.promise, previous]);
      const [first, labels, outline] = await Promise.all([
        pdf.getPage(1), pdf.getPageLabels(), readOutline(pdf),
      ]);
      if (this.#loadingTask !== task) throw new DOMException("PDF был закрыт", "AbortError");

      const initial = first.getViewport({ scale: 1 });
      const pages = this.#container.ownerDocument.createElement("div");
      pages.className = "pdf-pages";
      this.#pages = Array.from({ length: pdf.numPages }, (_, index) => {
        const number = index + 1;
        const element = pages.ownerDocument.createElement("div");
        element.className = "pdf-page";
        element.dataset.pageNumber = number;
        element.setAttribute("role", "group");
        element.setAttribute("aria-label", `Страница ${labels?.[index] ?? number}`);
        pages.append(element);
        return { number, element, width: initial.width, height: initial.height };
      });
      this.#pdf = pdf;
      this.#container.replaceChildren(pages);
      this.#fitWidth = this.#availableWidth();
      this.#pages.forEach((page) => this.#sizePage(page));
      this.#observer.observe(this.#container);
      this.showPage(1);
      return {
        pageCount: pdf.numPages,
        labels: this.#pages.map(({ number }) => labels?.[number - 1] ?? String(number)),
        outline,
      };
    } catch (error) {
      if (this.#loadingTask === task) await this.close();
      throw error;
    }
  }

  close() {
    const task = this.#loadingTask;
    this.#loadingTask = null;
    this.#pdf = null;
    this.#observer.disconnect();
    this.#searchId += 1;
    this.#text.clear();
    this.#added.clear();
    this.#mouseSelection.finish();
    for (const page of this.#active) this.#unrender(page);
    this.#pages = [];
    this.#currentPage = 0;
    this.#navigationTop = null;
    this.#container.replaceChildren();
    return task?.destroy().catch(() => {});
  }

  showPage(number) {
    const page = this.#pages[number - 1];
    if (!page) return;
    this.#container.scrollTop = Math.max(0, page.element.offsetTop - 12);
    // A short final page cannot always be scrolled to the top of the viewer.
    this.#navigationTop = this.#container.scrollTop;
    this.#reportPage(number);
    this.#queueRender();
  }

  async showHeading(entry) {
    this.showPage(entry.page);
    const pdf = this.#pdf;
    const record = this.#pages[entry.page - 1];
    if (!pdf || !record || !entry.point) return;
    const initialTop = this.#container.scrollTop;
    let page;
    try {
      page = await pdf.getPage(entry.page);
    } catch {
      // The page navigation above remains usable when a PDF lacks geometry.
      return;
    }
    // Respect a second navigation, wheel scroll, or a newly opened document.
    if (pdf !== this.#pdf || this.#currentPage !== entry.page || this.#container.scrollTop !== initialTop) return;
    const viewport = page.getViewport({ scale: record.scale });
    const [, top] = viewport.convertToViewportPoint(entry.point.x ?? page.view[0], entry.point.y);
    this.#container.scrollTop = record.element.offsetTop + Math.max(0, Math.min(top, viewport.height) - 16);
    this.#navigationTop = this.#container.scrollTop;
    this.#queueRender();
  }

  // Add the current selection to the open document. The caller saves the file.
  highlightSelection() {
    const selection = this.#container.ownerDocument.getSelection();
    if (!this.#pdf || !selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const storage = this.#pdf.annotationStorage;
    const added = [];
    for (const record of this.#active) {
      const { layer, viewport } = record.job ?? {};
      if (!layer || !range.intersectsNode(layer)) continue;
      const lines = mergeLines(selectedRects(range, layer));
      if (!lines.length) continue;
      // The editor prefix makes PDF.js write the entry as a new annotation.
      const key = `pdfjs_internal_editor_assistant_${this.#highlightId++}`;
      const shape = highlightShape(lines, (x, y) => viewport.convertToPdfPoint(x, y));
      this.#added.set(key, { page: record.number, text: readSelectedText(range, layer), note: "", rect: shape.rect });
      storage.setValue(key, {
        annotationType: AnnotationEditorType.HIGHLIGHT,
        color: HIGHLIGHT_COLOR,
        opacity: 1,
        pageIndex: record.number - 1,
        rotation: 0,
        ...shape,
      });
      added.push({ key, record });
    }
    this.#repaint(added);
    const pdf = this.#pdf;
    return added.length ? {
      undo: () => {
        for (const { key } of added) storage.remove(key);
        if (pdf !== this.#pdf) return;
        for (const { key } of added) this.#added.delete(key);
        this.#repaint(added);
      },
    } : null;
  }

  // Return the marks of the file and the marks added after it was opened, in reading order.
  async getHighlights() {
    const pdf = this.#pdf;
    const found = await pdf.getAnnotationsByType(TEXT_MARKS);
    const pages = [...new Set(found.map(({ pageIndex }) => pageIndex + 1))];
    // Only the annotations of a page include the text below a mark.
    const saved = await Promise.all(pages.map(async number => {
      const annotations = await (await pdf.getPage(number)).getAnnotations();
      return annotations.filter(({ annotationType }) => TEXT_MARKS.has(annotationType)).map(item => ({
        page: number, text: item.overlaidText ?? "", note: item.contentsObj?.str ?? "", rect: item.rect,
      }));
    }));
    if (pdf !== this.#pdf) return [];
    return [...saved.flat(), ...this.#added.values()]
      .map(({ page, text, note, rect }) => ({
        page, text: text.replace(/\s+/g, " ").trim(), note: note.replace(/\s+/g, " ").trim(),
        point: { x: rect[0], y: rect[3] },
      }))
      .sort((left, right) => left.page - right.page || right.point.y - left.point.y);
  }

  saveDocument() {
    return this.#pdf.saveDocument();
  }

  #repaint(entries) {
    for (const { record } of entries) {
      if (!record.job?.canvas) continue;
      this.#releaseCanvas(record.job);
      record.job.paint = true;
      this.#paint(record, record.job);
    }
  }

  setZoom(scale) {
    if (!Number.isFinite(scale) || scale <= 0 || scale === this.#zoom) return;
    this.#zoom = scale;
    this.#relayout();
  }

  async getPageText(number) {
    const pdf = this.#pdf;
    if (!pdf || !Number.isInteger(number) || number < 1 || number > pdf.numPages) return "";

    if (!this.#text.has(number)) {
      const extraction = (async () => {
        const page = await pdf.getPage(number);
        const { items } = await page.getTextContent();
        return joinPageText(items);
      })();
      this.#text.set(number, extraction);
      extraction.catch(() => {
        if (this.#text.get(number) === extraction) this.#text.delete(number);
      });
    }
    return this.#text.get(number);
  }

  async getSectionPageText(number, entry, nextEntry) {
    const pdf = this.#pdf;
    if (!pdf || !Number.isInteger(number) || number < entry.page || number > (nextEntry?.page ?? pdf.numPages)) return null;
    const start = number === entry.page ? entry : null;
    const end = number === nextEntry?.page ? nextEntry : null;
    if (!start && !end) return this.getPageText(number);
    const page = await pdf.getPage(number);
    return readSectionBoundary(page, start, end, number > 1 ? () => pdf.getPage(number - 1) : null);
  }

  async search(query) {
    const needle = query.trim().replace(/\s+/g, " ").toLocaleLowerCase("ru");
    const searchId = ++this.#searchId;
    const results = [];
    for (let number = 1; needle && number <= this.#pages.length; number += 1) {
      let text;
      try {
        text = (await this.getPageText(number)).replace(/\s+/g, " ");
      } catch (error) {
        if (searchId !== this.#searchId) return [];
        throw error;
      }
      if (searchId !== this.#searchId) return [];
      const index = text.toLocaleLowerCase("ru").indexOf(needle);
      if (index === -1) continue;
      const start = Math.max(0, index - 46);
      const end = Math.min(text.length, index + needle.length + 64);
      results.push({
        page: number,
        text: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
      });
      if (results.length === SEARCH_LIMIT) break;
    }
    return results;
  }

  #availableWidth() {
    return Math.max(1, this.#container.clientWidth - 2 * PAGE_GUTTER);
  }

  #resize() {
    const width = this.#availableWidth();
    if (width !== this.#fitWidth) {
      this.#fitWidth = width;
      this.#relayout();
    }
    this.#queueRender();
  }

  #sizePage(page) {
    page.scale = Math.min(PDF_TO_CSS_UNITS, this.#fitWidth / page.width) * this.#zoom;
    page.element.style.width = `${Math.max(1, Math.floor(page.width * page.scale))}px`;
    page.element.style.height = `${Math.max(1, Math.floor(page.height * page.scale))}px`;
  }

  #relayout() {
    this.#mouseSelection.finish();
    const keepPage = this.#navigationTop === this.#container.scrollTop;
    const anchor = this.#pages[this.#firstPageAfter(this.#container.scrollTop)];
    if (!anchor) return;
    const offset = this.#container.scrollTop - anchor.element.offsetTop;
    const fraction = Math.max(0, offset) / Math.max(1, anchor.element.offsetHeight);
    for (const page of this.#active) this.#unrender(page);
    this.#pages.forEach((page) => this.#sizePage(page));
    if (keepPage) {
      this.showPage(this.#currentPage);
      return;
    }
    this.#container.scrollTop = anchor.element.offsetTop + fraction * anchor.element.offsetHeight + Math.min(0, offset);
    this.#queueRender();
  }

  #firstPageAfter(y) {
    let start = 0;
    let end = this.#pages.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      const { element } = this.#pages[middle];
      if (element.offsetTop + element.offsetHeight <= y) start = middle + 1;
      else end = middle;
    }
    return Math.min(start, this.#pages.length - 1);
  }

  #reportPage(number) {
    if (this.#currentPage === number) return;
    this.#currentPage = number;
    this.#callbacks.onPageChange?.(number);
  }

  #queueRender = () => {
    if (this.#renderFrame) return;
    this.#renderFrame = requestAnimationFrame(() => {
      this.#renderFrame = 0;
      this.#renderVisiblePages();
    });
  };

  #renderVisiblePages() {
    if (!this.#pages.length || !this.#container.clientHeight) return;
    const top = this.#container.scrollTop;
    const first = this.#firstPageAfter(top + 16);
    const last = this.#firstPageAfter(top + this.#container.clientHeight);
    if (top !== this.#navigationTop) {
      this.#navigationTop = null;
      const atEnd = top > 0 && top + this.#container.clientHeight >= this.#container.scrollHeight - 1;
      this.#reportPage(atEnd ? this.#pages.length : first + 1);
    }

    const end = Math.min(last + 2, this.#pages.length);
    const start = Math.max(first - 1, 0);
    const selection = this.#container.ownerDocument.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    for (const page of this.#active) {
      if (page.number <= start || page.number > end) {
        if (range?.intersectsNode(page.element)) this.#releaseCanvas(page.job);
        else this.#unrender(page);
      }
    }
    for (let index = first; index < end; index += 1) this.#render(this.#pages[index]);
    if (start < first) this.#render(this.#pages[start]);
  }

  async #render(record, paint = true) {
    if (record.job) {
      if (paint) {
        record.job.paint = true;
        if (record.job.layer) this.#paint(record, record.job);
      }
      return;
    }
    const job = { paint };
    record.job = job;
    this.#active.add(record);

    try {
      const page = await this.#pdf.getPage(record.number);
      if (record.job !== job) return;
      job.page = page;
      const dimensions = page.getViewport({ scale: 1 });
      if (record.width !== dimensions.width || record.height !== dimensions.height) {
        const previousHeight = record.element.offsetHeight;
        const aboveViewport = record.element.offsetTop + previousHeight < this.#container.scrollTop;
        record.width = dimensions.width;
        record.height = dimensions.height;
        this.#sizePage(record);
        if (aboveViewport) this.#container.scrollTop += record.element.offsetHeight - previousHeight;
        this.#queueRender();
      }

      const viewport = page.getViewport({ scale: record.scale });
      job.viewport = viewport;
      const layer = record.element.ownerDocument.createElement("div");
      layer.className = "textLayer";
      record.element.style.setProperty("--total-scale-factor", record.scale * page.userUnit);
      record.element.replaceChildren(layer);
      job.layer = layer;
      if (job.paint) this.#paint(record, job);
      job.textLayer = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport });
      await job.textLayer.render();
    } catch (error) {
      if (record.job === job) {
        this.#callbacks.onError?.(error, record.number);
      }
    } finally {
      if (record.job === job) {
        job.textDone = true;
        this.#mouseSelection.refresh();
        const selection = this.#container.ownerDocument.getSelection();
        if (selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(record.element)) {
          this.#queueSelection();
        }
      }
    }
  }

  #paint(record, job) {
    if (job.canvas) return;
    const { page, viewport } = job;
    const ratio = Math.min(
      globalThis.devicePixelRatio || 1,
      Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
    );
    const canvas = record.element.ownerDocument.createElement("canvas");
    canvas.className = "pdf-page-canvas";
    canvas.setAttribute("aria-hidden", "true");
    canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
    canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
    record.element.prepend(canvas);
    job.canvas = canvas;
    job.render = page.render({
      canvas, viewport, annotationMode: AnnotationMode.ENABLE_STORAGE,
      transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0],
    });
    job.render.promise.catch((error) => {
      if (job.canvas === canvas) this.#callbacks.onError?.(error, record.number);
    });
  }

  #releaseCanvas(job) {
    if (!job) return;
    job.paint = false;
    if (!job.canvas) return;
    job.render?.cancel();
    job.canvas.remove();
    job.canvas.width = job.canvas.height = 0;
    job.canvas = null;
    job.render = null;
  }

  #unrender(record) {
    const job = record.job;
    record.job = null;
    this.#active.delete(record);
    this.#releaseCanvas(job);
    job?.textLayer?.cancel();
    job?.page?.cleanup();
    record.element.replaceChildren();
  }

  #queueSelection = () => {
    if (this.#selectionFrame) return;
    this.#selectionFrame = requestAnimationFrame(() => {
      this.#selectionFrame = 0;
      this.#reportSelection();
    });
  };

  #reportSelection() {
    if (this.#mouseSelection.active) return;
    const selection = this.#container.ownerDocument.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const parts = [];
    if (range?.intersectsNode(this.#container)) {
      // A fast wheel scroll while dragging can pass over pages that were
      // never in the render window. Fill the intervening text before quoting.
      const start = pageNumberOf(range.startContainer);
      const end = pageNumberOf(range.endContainer);
      for (let number = start; number <= end; number += 1) {
        const page = this.#pages[number - 1];
        if (page && !page.job?.textDone) {
          this.#render(page, false);
          return;
        }
      }
      const ordered = [...this.#active].sort((left, right) => left.number - right.number);
      for (const page of ordered) {
        const layer = page.job?.layer;
        const part = layer ? readSelectedText(range, layer) : "";
        if (part) {
          parts.push({ page: page.number, text: part });
        }
      }
    }
    this.#callbacks.onSelectionChange?.(parts.length ? {
      text: parts.map((part) => part.text).join("\n\n"),
      pages: parts.map((part) => part.page),
      parts,
      before: besideSelection(range, this.#pages[parts[0].page - 1].job.layer, true),
      after: besideSelection(range, this.#pages[parts.at(-1).page - 1].job.layer, false),
      rect: range.getBoundingClientRect(),
    } : null);
    this.#queueRender();
  }
}
