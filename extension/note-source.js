import { batchEdges, batches, excerptPieces, needsSynthesis, readRange, selectedSection } from './document-context.js';
import { discussionPrompt, generationPrompt, sectionPartPrompt } from './notes-prompt.js';
import { selectionContext } from './selection-context.js';

async function surroundingText(selection, book, readPage, signal) {
  const pieces = await selectionContext(selection, book, readPage, signal);
  const before = pieces.filter(part => part.side === 'before').map(part => part.text).join('\n');
  const after = pieces.filter(part => part.side === 'after').map(part => part.text).join('\n');
  return [before && 'До выделения:\n' + before, after && 'После выделения:\n' + after].filter(Boolean).join('\n\n');
}

// Keep the coordinates in SQLite. The PDF text is only needed while making a request.
export async function requestNote({ book, selection, note, question, readPage, readSectionPage, run, signal, onStatus, onDelta }) {
  const { text: quote, pages } = selection ?? { text: note.quote, pages: note.pages };
  // Older records lack section. An explicit null preserves an ordinary selection.
  const section = note?.section !== undefined ? note.section : selectedSection(book, { text: quote, pages });
  const source = { quote, section, pages, context: '' };
  const promptFor = material => note ? discussionPrompt({ ...note, ...material }, question) : generationPrompt(material);
  let material = source;
  if (!section) {
    source.context = note ? note.context : await surroundingText(selection, book, readPage, signal);
  } else {
    const { entry, nextEntry, start, end } = section;
    const { excerpts, missing } = await readRange({
      start, end, labels: book.labels, signal, onStatus,
      readPage: page => readSectionPage(page, entry, nextEntry),
    });
    source.pages = [...new Set(excerpts.map(part => part.page))];
    material = {
      quote, context: '',
      section: { title: entry.title.slice(0, 512), parts: excerpts, missing, condensed: false },
    };
  }

  // A long manual selection can exceed the host limit too. Only the transient
  // request uses parts. Its stored source remains the exact original selection.
  while (true) {
    signal.throwIfAborted();
    let prompt;
    try {
      prompt = promptFor(material);
    } catch (error) {
      if (error.code !== 'PROMPT_TOO_LARGE') throw error;
      const current = material.section ?? { selection: true, parts: excerptPieces(quote), missing: [], condensed: false };
      const groups = batches(current.parts);
      if (groups.length === 1 || (current.condensed && groups.length >= current.parts.length)) throw error;
      const summaries = [];
      for (const [index, group] of groups.entries()) {
        signal.throwIfAborted();
        onStatus('Разбираю часть ' + (index + 1) + ' из ' + groups.length + '…');
        const partial = { ...note, quote, context: '', section: { ...current, parts: group } };
        if (!current.condensed) partial.section.edges = batchEdges(groups, index);
        const text = await run(sectionPartPrompt(partial, question), { signal });
        summaries.push({ text });
      }
      material = { quote, context: source.context, section: { ...current, parts: summaries, condensed: true } };
      continue;
    }
    const synthesis = needsSynthesis(source.pages.length, material.section?.condensed);
    if (section || synthesis) onStatus(note ? 'Готовлю ответ…' : 'Составляю заметку…');
    const answer = await run(prompt, { signal, onDelta, synthesis });
    return { answer, source };
  }
}
