// PDF text layers may split one word into several runs, or hyphenate it at a line break.
function parseHeading(text) {
  const normalized = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim();
  const numbering = normalized.match(/^(?:(?:глава|раздел|chapter|section)\s+)?(\d+(?:\s*\.\s*\d+)*)(?:[.)])?\s*/u);
  const body = normalized.slice(numbering?.[0].length ?? 0);
  const words = body.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return { number: numbering?.[1].replace(/\s+/gu, ''), key: words.join(''), words };
}

function choose(entries, pages, printed, labels) {
  if (printed) {
    const sameLabel = entries.filter(entry => String(labels[entry.page - 1] ?? entry.page).toLowerCase() === printed.toLowerCase());
    if (sameLabel.length) entries = sameLabel;
  }
  if (entries.length === 1) return entries[0];
  const local = entries.filter(entry => pages.includes(entry.page));
  return local.length === 1 ? local[0] : null;
}

export function matchHeading(selection, outline, labels = []) {
  if (!selection?.text?.trim() || !outline?.length) return null;
  const pages = selection.pages ?? [];
  const selected = selection.text.normalize('NFKC').trim();
  const beforeBody = pages.length && pages.every(page => page < outline[0].page);
  const dotted = selected.match(/(?:[.·]\s*){2,}(\d+|[ivxlcdm]+)?$/iu);
  const trailing = dotted ?? selected.match(/\s+(\d+|[ivxlcdm]+)$/iu)
    ?? (beforeBody && selected.match(/(\d+)$/u));
  const candidates = outline.map(entry => ({ entry, heading: parseHeading(entry.title) }));

  function exact(text, printed) {
    const selectedHeading = parseHeading(text);
    if (!selectedHeading.key) return [];
    return candidates.filter(({ entry, heading }) =>
      heading.key === selectedHeading.key && (!selectedHeading.number || selectedHeading.number === heading.number) &&
      (selectedHeading.number || dotted || beforeBody || pages.includes(entry.page) ||
        (printed && String(labels[entry.page - 1] ?? entry.page).toLowerCase() === printed.toLowerCase())),
    ).map(({ entry }) => entry);
  }

  // Try the literal title first: numbers such as the “3” in “Python 3” can belong to it.
  if (!dotted) {
    const matches = exact(selected);
    if (matches.length) return choose(matches, pages, null, labels);
  }
  let title = selected;
  if (trailing) {
    title = selected.slice(0, trailing.index);
    const matches = exact(title, trailing[1]);
    if (matches.length) return choose(matches, pages, trailing[1], labels);
  }

  const prefix = parseHeading(title);
  if (!prefix.number || prefix.words.length < 2 || prefix.key.length < 10) return null;
  const matches = candidates.filter(({ heading }) =>
    heading.number === prefix.number && heading.key.startsWith(prefix.key),
  ).map(({ entry }) => entry);
  return choose(matches, pages, trailing?.[1], labels);
}
