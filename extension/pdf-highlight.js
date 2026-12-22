// Join the boxes of one text line, then separate neighbouring lines.
// PDF.js fills all outlines together, so an overlap would become a hole.
export function mergeLines(rects) {
  const lines = [];
  for (const rect of rects) {
    const line = lines.at(-1);
    const shared = line ? Math.min(line.bottom, rect.bottom) - Math.max(line.top, rect.top) : 0;
    const height = line ? Math.min(line.bottom - line.top, rect.bottom - rect.top) : 0;
    const gap = line ? Math.max(rect.left - line.right, line.left - rect.right) : 0;
    if (line && shared > height / 2 && gap < 2 * height) {
      line.left = Math.min(line.left, rect.left);
      line.right = Math.max(line.right, rect.right);
      line.top = Math.min(line.top, rect.top);
      line.bottom = Math.max(line.bottom, rect.bottom);
    } else {
      lines.push({ ...rect });
    }
  }
  for (const [index, line] of lines.entries()) {
    for (const next of lines.slice(index + 1)) {
      if (line.left >= next.right || next.left >= line.right) continue;
      const [upper, lower] = line.top <= next.top ? [line, next] : [next, line];
      if (upper.bottom > lower.top) upper.bottom = lower.top = (upper.bottom + lower.top) / 2;
    }
  }
  return lines.filter(line => line.bottom > line.top);
}

// `toPdf` converts a point of the page element to PDF coordinates.
export function highlightShape(lines, toPdf) {
  const quadPoints = [];
  const outlines = [];
  for (const { left, right, top, bottom } of lines) {
    const [a, b, c, d] = [toPdf(left, top), toPdf(right, top), toPdf(left, bottom), toPdf(right, bottom)];
    quadPoints.push(...a, ...b, ...c, ...d);
    outlines.push([...a, ...b, ...d, ...c]);
  }
  const xs = quadPoints.filter((_, index) => index % 2 === 0);
  const ys = quadPoints.filter((_, index) => index % 2 === 1);
  return { quadPoints, outlines, rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
}
