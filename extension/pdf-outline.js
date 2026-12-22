function titleKey(text) {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function textLines(items) {
  const lines = [];
  let line;
  for (const [itemIndex, item] of items.entries()) {
    if (!item.str?.trim()) continue;
    const [x, y] = item.transform.slice(4);
    if (!line || Math.abs(y - line.y) > Math.max(1, item.height * .3)) {
      line = { text: '', x, y, height: item.height, font: item.fontName, itemIndex };
      lines.push(line);
    }
    line.text += item.str;
    line.height = Math.max(line.height, item.height);
    if (item.hasEOL) line = null;
  }
  return lines.map(line => ({ ...line, key: titleKey(line.text) }));
}

function findHeadings(lines, key) {
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i];
    let text = '';
    for (let j = i; j < lines.length && j < i + 6; j++) {
      const next = lines[j];
      if (j > i && (Math.abs(next.height - first.height) > 1 ||
          Math.abs(next.y - lines[j - 1].y) > 2.3 * first.height)) break;
      text += next.key;
      if (text === key) {
        found.push({ x: first.x, y: first.y + first.height, height: first.height, itemIndex: first.itemIndex });
        break;
      }
      if (!key.startsWith(text)) break;
    }
  }
  return found;
}

function destinationPoint(destination) {
  const [, type, a, b, , d] = destination;
  if (type?.name === 'XYZ' && Number.isFinite(b)) return { x: Number.isFinite(a) ? a : null, y: b };
  if (['FitH', 'FitBH'].includes(type?.name) && Number.isFinite(a)) return { x: null, y: a };
  if (type?.name === 'FitR' && Number.isFinite(d)) return { x: a, y: d };
  return null;
}

async function repairGroup(linesForPage, group, firstPage, last) {
  const candidates = group.map(() => []);
  const titles = group.map(entry => entry.title.replace(/^\[[\w-]+:[^\]]+\]\s*/u, ''));
  const keys = titles.map(titleKey);
  for (let number = firstPage; number <= last; number++) {
    let lines;
    try {
      lines = await linesForPage(number);
    } catch {
      continue;
    }
    keys.forEach((key, index) => {
      if (key) candidates[index].push(...findHeadings(lines, key).map(point => ({ page: number, ...point })));
    });
  }
  candidates.forEach((matches, index) => {
    // Running headers can repeat the title. Only use an unambiguous largest match.
    matches.sort((a, b) => b.height - a.height);
    if (!matches.length || (matches.length > 1 && matches[0].height <= matches[1].height + .5)) return;
    const { page, x, y, itemIndex } = matches[0];
    Object.assign(group[index], { title: titles[index], page, itemIndex, point: { x, y } });
  });
}

// Some PDFs bookmark a numbered section but omit the next level of headings.
async function includeSubheadings(outline, linesForPage, pageCount) {
  const result = [];
  const numbered = /^(\d+(?:\.\d+)+)\.?\s+(?=\p{L})/u;
  for (const [index, entry] of outline.entries()) {
    result.push(entry);
    const parent = entry.title.match(numbered)?.[1];
    if (!parent || entry.itemIndex == null) continue;
    const next = outline[index + 1];
    let style;
    for (let page = entry.page; page <= (next?.page ?? pageCount); page++) {
      let lines;
      try {
        lines = await linesForPage(page);
      } catch {
        continue;
      }
      if (page === entry.page) style = lines.find(line => line.itemIndex === entry.itemIndex);
      if (!style) break;
      for (const [i, line] of lines.entries()) {
        if (page === entry.page && line.itemIndex <= entry.itemIndex) continue;
        if (page === next?.page && (next.itemIndex == null || line.itemIndex >= next.itemIndex)) break;
        const number = line.text.match(numbered)?.[1];
        if (!number?.startsWith(parent + '.') || line.font !== style.font || line.height > style.height + 1) continue;
        const depth = number.split('.').length - parent.split('.').length;
        let title = line.text;
        for (let j = i + 1; j < lines.length; j++) {
          const more = lines[j];
          if (more.font !== line.font || Math.abs(more.height - line.height) > .5 ||
              Math.abs(more.y - lines[j - 1].y) > 1.8 * line.height || numbered.test(more.text) ||
              more.x <= line.x) break;
          title += ' ' + more.text;
        }
        result.push({ title, page, level: entry.level + depth, itemIndex: line.itemIndex,
          point: { x: line.x, y: line.y + line.height } });
      }
    }
  }
  return result;
}

export async function readOutline(pdf) {
  const entries = [];
  function visit(items, level) {
    for (const item of items) {
      if (item.dest) entries.push({ title: item.title, dest: item.dest, level });
      visit(item.items ?? [], level + 1);
    }
  }
  visit(await pdf.getOutline() ?? [], 0);
  const resolved = await Promise.all(entries.map(async ({ title, dest, level }) => {
    try {
      const destination = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
      if (!destination || destination[0] == null) return null;
      const ref = destination[0];
      const index = Number.isInteger(ref) ? ref : await pdf.getPageIndex(ref);
      if (index < 0 || index >= pdf.numPages) return null;
      return { title, level, page: index + 1, point: destinationPoint(destination),
        targetKey: JSON.stringify([index, ...destination.slice(1)]) };
    } catch {
      return null;
    }
  }));
  const outline = resolved.filter(Boolean);
  const cache = new Map();
  async function linesForPage(number) {
    if (!cache.has(number)) {
      const page = await pdf.getPage(number);
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(number, textLines((await page.getTextContent()).items));
    }
    return cache.get(number);
  }
  for (let first = 0; first < outline.length;) {
    let end = first + 1;
    while (end < outline.length && outline[end].targetKey === outline[first].targetKey) end++;
    const page = outline[first].page;
    const nextPage = outline[end]?.page ?? pdf.numPages;
    // A unique bookmark can land just before a page break. Shared targets may
    // instead belong to an entire set of sections, bounded by the next bookmark.
    const lookAhead = end > first + 1 ? 63 : 1;
    const last = Math.min(pdf.numPages, page + lookAhead, Math.max(page + 1, nextPage));
    await repairGroup(linesForPage, outline.slice(first, end), page, last);
    first = end;
  }
  return includeSubheadings(outline.map(({ targetKey, ...entry }, bookmarkIndex) => ({ ...entry, bookmarkIndex })), linesForPage, pdf.numPages);
}
