// Keep each excerpt on its physical page so replies can cite a continuation.
export async function selectionContext(selection, book, readPage, signal) {
  const cache = new Map();
  async function pageText(page) {
    signal.throwIfAborted();
    if (!cache.has(page)) {
      let text = '';
      try {
        text = await readPage(page);
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
      }
      signal.throwIfAborted();
      cache.set(page, text ?? '');
    }
    return cache.get(page);
  }

  const context = [];
  for (const side of ['before', 'after']) {
    const before = side === 'before';
    const page = before ? selection.pages[0] : selection.pages.at(-1);
    let text = selection[side];
    if (text == null) {
      // Older chat records contain the quote but no surrounding text.
      const content = (await pageText(page)).replace(/\s+/g, ' ');
      const part = selection.parts?.find(part => part.page === page)?.text.replace(/\s+/g, ' ').trim();
      const index = part ? content.indexOf(part) : -1;
      if (index < 0 || index !== content.lastIndexOf(part)) continue;
      text = before ? content.slice(0, index) : content.slice(index + part.length);
    }
    text = before ? text.slice(-2000) : text.slice(0, 2000);
    const pieces = text ? [{ page, side, text }] : [];
    const other = before ? page - 1 : page + 1;
    if (text.length < 800 && other >= 1 && other <= book.pageCount) {
      const remaining = 2000 - text.length;
      const adjacent = await pageText(other);
      const excerpt = before ? adjacent.slice(-remaining) : adjacent.slice(0, remaining);
      if (excerpt.trim()) {
        const piece = { page: other, side, text: excerpt };
        if (before) pieces.unshift(piece);
        else pieces.push(piece);
      }
    }
    context.push(...pieces);
  }
  return context;
}
