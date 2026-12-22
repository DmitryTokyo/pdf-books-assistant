export function joinPageText(items) {
  return items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('').trim();
}

function textY(item, viewport) {
  return viewport.convertToViewportPoint(item.transform[4], item.transform[5])[1];
}

function boundaryIndex(items, entry, viewport) {
  // PDF.js uses the same item order for the outline check and text extraction.
  // A verified item index also identifies the correct column and wrapped heading.
  if (Number.isInteger(entry.itemIndex) && items[entry.itemIndex]?.str) return entry.itemIndex;
  if (!entry.point) return 0;
  const [, boundary] = viewport.convertToViewportPoint(entry.point.x ?? viewport.viewBox[0], entry.point.y);
  const index = items.findIndex(item => item.str?.trim() && textY(item, viewport) >= boundary - 0.5);
  return index < 0 ? items.length : index;
}

async function hasOnlyRunningHeader(items, viewport, getPreviousPage) {
  const prefix = items.filter(item => item.str?.trim());
  if (!prefix.length || !getPreviousPage || prefix.some(item => textY(item, viewport) > viewport.height * .12)) return false;

  // The first line of the next page can still finish the section. Only skip
  // this prefix if the same text appears at the same height on the prior page.
  try {
    const previous = await getPreviousPage();
    const previousViewport = previous.getViewport({ scale: 1 });
    const previousItems = (await previous.getTextContent()).items.filter(item => item.str?.trim());
    const previousPrefix = previousItems.slice(0, prefix.length);
    return previousPrefix.length === prefix.length && prefix.every((item, index) => {
      const other = previousPrefix[index];
      return item.str.trim() === other.str.trim() &&
        Math.abs(textY(item, viewport) / viewport.height - textY(other, previousViewport) / previousViewport.height) < .005;
    });
  } catch {
    return false;
  }
}

export async function readSectionBoundary(page, start, end, getPreviousPage) {
  const { items } = await page.getTextContent();
  if (!items.some(item => item.str?.trim())) return '';
  const viewport = page.getViewport({ scale: 1 });
  const first = start ? boundaryIndex(items, start, viewport) : 0;
  const last = end ? boundaryIndex(items, end, viewport) : items.length;
  const slice = items.slice(first, last);
  const text = joinPageText(slice);
  if (end && (!text || (!start && await hasOnlyRunningHeader(slice, viewport, getPreviousPage)))) return null;
  return text;
}
