import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatHistory, chatRange } from '../extension/chat-source.js';

test('a summary follow-up reads the entire original range regardless of its citations', () => {
  const source = { kind: 'summary', id: 's1', start: 5, end: 25, summary: 'Итог [p:7]', citedPages: [7] };
  assert.deepEqual(chatRange(source), { start: 5, end: 25 });
  assert.deepEqual(chatRange({ ...source, citedPages: [] }), { start: 5, end: 25 });
  const first = { source, question: 'Перескажи', answer: source.summary };
  const followUp = { source, question: 'Какие есть ограничения?', answer: 'Ограничение [p:23]' };
  const outside = { ...followUp, source: { ...source, id: 's2' }, answer: 'Чужой ответ' };
  assert.deepEqual(chatHistory(source, [first, outside, followUp]), [
    { role: 'user', text: first.question }, { role: 'assistant', text: source.summary },
    { role: 'user', text: followUp.question }, { role: 'assistant', text: followUp.answer },
  ]);
  const later = Array.from({ length: 5 }, (_, i) => ({ source, question: 'Вопрос ' + i, answer: 'Ответ ' + i }));
  const history = chatHistory(source, [first, ...later]);
  assert.equal(history.filter(item => item.text === source.summary).length, 1);
  assert.ok(history.length <= 8);
  assert.deepEqual(history.at(-1), { role: 'assistant', text: 'Ответ 4' });
});

test('a section selected in the printed contents reads its body, not the contents page', () => {
  const source = { kind: 'section', start: 16, end: 19, pages: [2], text: '4.3.1 Полив рассады' };
  assert.deepEqual(chatRange(source), { start: 16, end: 19 });
});

test('long, dense and discontinuous selections retain only the selected text on the right pages', () => {
  const quote = (pages, phrase) => {
    const parts = pages.map(page => ({ page, text: phrase + page }));
    return { kind: 'quote', pages, parts, text: parts.map(part => part.text).join('\n\n') };
  };
  assert.equal(chatRange(quote([2, 3], 'Короткий фрагмент ')), null);
  for (const source of [
    quote([2, 3], 'Ф'.repeat(12_001)),
    quote([5, 6, 7, 8, 9, 10, 11, 12], 'По одной строке '),
    quote([2, 4], 'Пропущена пустая страница '),
  ]) {
    const { start, end, fragments } = chatRange(source);
    assert.equal(start, source.pages[0]);
    assert.equal(end, source.pages.at(-1));
    assert.deepEqual([...fragments], source.parts.map(({ page, text }) => [page, text]));
  }
});

test('a very dense current page can use the range reader while a typical page stays in question mode', () => {
  const source = { kind: 'page', page: 17 };
  assert.equal(chatRange(source, 'ф'.repeat(24_000)), null);
  assert.deepEqual(chatRange(source, 'ф'.repeat(24_001)), { start: 17, end: 17 });
});

test('questions about other selections and pages do not affect a clarification', () => {
  const source = { kind: 'quote', id: 'first', pages: [7] };
  const turns = [
    { source, question: 'Объясни', answer: 'Цитата [p:7]' },
    { source: { ...source, id: 'second' }, question: 'Другой фрагмент', answer: 'Ответ' },
    { source: { kind: 'page', id: 'page:7', page: 7 }, question: 'Страница', answer: 'Ещё ответ' },
  ];
  assert.deepEqual(chatHistory(source, turns), [
    { role: 'user', text: 'Объясни' }, { role: 'assistant', text: 'Цитата [p:7]' },
  ]);
});
