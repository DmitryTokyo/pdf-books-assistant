// Notes support headings, lists, bold text, inline code and literal examples.
const fencePattern = /^([ \t]*)(`{3,}|~{3,})([^`~]*)$/;
const headingPattern = /^#{1,6}[ \t]+(\S.*)$/;

function closesFence(line, marker) {
  const trimmed = line.trim();
  return trimmed.startsWith(marker) && /^(`+|~+)$/.test(trimmed);
}

function headingText(line) {
  return headingPattern.exec(line)?.[1].trim().replace(/^\*\*(.+)\*\*$/, '$1');
}

export function noteTitle(text) {
  const [first, second, third] = text.trim().split(/\r\n?|\n/, 3);
  const explicit = headingText(first);
  if (explicit) return explicit;
  // Some rewrites retain the title on its own line but drop the Markdown prefix.
  const plain = first.trim().replace(/^\*\*(.+)\*\*$/, '$1');
  if (third && !second.trim() && plain.length <= 120 && /^(?:\p{L}|\d+ \p{L})/u.test(plain) && !/[.!?:;…]$/.test(plain)) return plain;
  return '';
}

export function formatNote(text, fallbackTitle) {
  const title = noteTitle(text);
  const lines = text.trim().split(/\r\n?|\n/);
  if (title) lines.shift();
  const result = ['## ' + (title || fallbackTitle), ''];
  let marker = null;
  for (const line of lines) {
    if (marker) {
      result.push(line);
      if (closesFence(line, marker)) marker = null;
      continue;
    }
    marker = fencePattern.exec(line)?.[2];
    const heading = headingText(line);
    if (heading) {
      if (result.at(-1)) result.push('');
      result.push('### ' + heading, '');
    } else if (line.trim() || result.at(-1)) {
      result.push(line);
    }
  }
  return result.join('\n').trimEnd();
}

function appendInline(element, text) {
  let offset = 0;
  for (const match of text.matchAll(/(`+)(?!`)(.+?)\1(?!`)|\*\*(.+?)\*\*/g)) {
    element.append(text.slice(offset, match.index));
    const child = element.ownerDocument.createElement(match[1] ? 'code' : 'strong');
    if (match[1]) child.textContent = match[2];
    else appendInline(child, match[3]);
    element.append(child);
    offset = match.index + match[0].length;
  }
  element.append(text.slice(offset));
}

// A model may still emit a compact JSON card. Expand it only for display,
// and only if a round trip preserves every token (including large numbers).
function expandedObject(line) {
  const text = line.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  try {
    const value = JSON.parse(text);
    if (Object.keys(value).length < 2) return null;
    const compact = text.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token.startsWith('"') ? token : '');
    if (JSON.stringify(value) !== compact) return null;
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}

export function renderNoteMarkdown(container, text) {
  const doc = container.ownerDocument;
  const content = doc.createDocumentFragment();
  let paragraph = null;
  let list = null;

  const title = noteTitle(text);
  const lines = text.trimStart().split(/\r\n?|\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      paragraph = null;
      if (!/^[ \t]/.test(lines[i + 1] ?? '')) list = null;
      continue;
    }

    const fence = fencePattern.exec(line);
    let literal = expandedObject(line);
    if (fence) {
      const [, indent, marker, language] = fence;
      const example = [];
      // The closing fence may not have arrived yet during streaming.
      while (++i < lines.length) {
        if (closesFence(lines[i], marker)) break;
        example.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i]);
      }
      const expanded = example.length === 1 && language.trim().toLowerCase() === 'json'
        ? expandedObject(example[0]) : null;
      literal = expanded ?? example.join('\n');
    }
    if (literal !== null) {
      const block = doc.createElement('pre');
      block.textContent = literal;
      if (!/^[ \t]/.test(line)) list = null;
      (list?.lastElementChild ?? content).append(block);
      paragraph = null;
      continue;
    }

    const heading = i === 0 ? title : headingText(line);
    if (heading) {
      const element = doc.createElement(i === 0 ? 'h3' : 'h4');
      appendInline(element, heading);
      content.append(element);
      paragraph = null;
      list = null;
      continue;
    }

    const item = /^(?:[-*]|(\d{1,9})\.)[ \t]+(.+)$/.exec(line);
    if (item) {
      const kind = item[1] ? 'ol' : 'ul';
      if (list?.localName !== kind) {
        list = doc.createElement(kind);
        if (kind === 'ol') list.start = Number(item[1]);
        content.append(list);
      }
      const element = doc.createElement('li');
      appendInline(element, item[2]);
      list.append(element);
      paragraph = null;
      continue;
    }

    if (list && /^[ \t]/.test(line)) {
      list.lastElementChild.append(doc.createElement('br'));
      appendInline(list.lastElementChild, line.trimStart());
      continue;
    }
    list = null;
    if (!paragraph) {
      paragraph = doc.createElement('p');
      content.append(paragraph);
    } else {
      paragraph.append(doc.createElement('br'));
    }
    appendInline(paragraph, line);
  }
  container.replaceChildren(content);
}
