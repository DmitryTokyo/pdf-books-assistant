import { explanationPageLimit } from './document-context.js';

const directQuestionLimit = 24_000;

export function chatHistory(source, thread) {
  const recent = thread.filter(turn => turn.source.kind === source.kind && turn.source.id === source.id).slice(-4);
  const history = recent.flatMap(turn => [
    { role: 'user', text: turn.question },
    { role: 'assistant', text: turn.answer },
  ]);
  // Saved summaries already appear in the first exchange. Keep that context
  // even when a longer discussion has pushed it out of the recent turns.
  if (source.kind === 'summary' && source.summary && !recent.some(turn => turn.answer === source.summary)) {
    return [{ role: 'assistant', text: source.summary }, ...history.slice(-6)];
  }
  return history;
}

// The same source must be used for a button click and every later question.
// The range reader can split long input without truncating the selection.
export function chatRange(source, pageText) {
  if (source.kind === 'section' || source.kind === 'summary') {
    return { start: source.start, end: source.end };
  }
  if (source.kind === 'page') {
    return pageText.length > directQuestionLimit ? { start: source.page, end: source.page } : null;
  }
  const start = source.pages[0];
  const end = source.pages.at(-1);
  const count = end - start + 1;
  if (count <= explanationPageLimit && source.text.length <= directQuestionLimit && source.parts.length === count) return null;
  return { start, end, fragments: new Map(source.parts.map(part => [part.page, part.text])) };
}
