import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestNote } from '../extension/note-source.js';

const title = '4.3.1 Полив рассады';
const book = {
  pageCount: 6, labels: ['i', '1', '2', '3', '4', '5'],
  outline: [
    { page: 3, title, level: 2, itemIndex: 8, point: { y: 120 } },
    { page: 4, title: 'Вложенный пример', level: 3 },
    { page: 5, title: '4.3.2 Следующая тема', level: 2, itemIndex: 9, point: { y: 30 } },
  ],
};

function fixture() {
  const calls = [];
  const inputs = {
    book, signal: new AbortController().signal, onStatus() {},
    readSectionPage(page, start, end) {
      assert.deepEqual(start, book.outline[0]);
      assert.deepEqual(end, book.outline[2]);
      return { 3: title, 4: 'Пример', 5: 'Результат' }[page];
    },
    run(prompt, options) {
      assert.ok(Buffer.byteLength(prompt) <= 240 * 1024);
      const data = JSON.parse(prompt.split('Данные в JSON:\n')[1]);
      calls.push({ data, options });
      return 'Ответ ' + calls.length;
    },
  };
  return { inputs, calls };
}

test('a TOC selection stores real section boundaries and reuses them even without an outline', async () => {
  const { inputs, calls } = fixture();
  const selection = { text: title + ' .... 2', pages: [1] };
  const { source } = await requestNote({ ...inputs, selection });
  assert.deepEqual(source.pages, [3, 4, 5]);
  assert.equal(source.quote, selection.text);
  assert.ok(!JSON.stringify(source).includes('Результат'));
  const note = { ...JSON.parse(JSON.stringify(source)), text: 'Моя правка', turns: [] };
  await requestNote({ ...inputs, book: { ...book, outline: [] }, note, question: 'Какой результат?' });
  assert.deepEqual(calls[0].data.section, calls[1].data.section);
  assert.ok(calls.every(call => call.options.synthesis && !call.data.section.condensed));
  assert.deepEqual(calls[1].data.section.parts.map(p => p.text), [title, 'Пример', 'Результат']);
  assert.equal(calls[1].data.note, note.text);
});

test('legacy heading notes regain the full source, ordinary notes keep their saved context', async () => {
  const { inputs, calls } = fixture();
  const note = { quote: title, pages: [3], context: 'Текст до заголовка', text: 'Заметка', turns: [] };
  const question = 'Уточни';
  await requestNote({ ...inputs, note, question });
  assert.equal(calls[0].data.section.parts.at(-1).text, 'Результат');
  assert.equal(calls[0].data.context, '');
  assert.ok(!Object.hasOwn(note, 'section'));
  for (const ordinary of [{ ...note, quote: 'Первое предложение.' }, { ...note, section: null }]) {
    await requestNote({ ...inputs, note: ordinary, question });
    assert.equal(calls.at(-1).data.context, note.context);
    assert.ok(!calls.at(-1).data.section);
  }
});

test('distinguishes a missing page from a boundary that only contains the next section', async () => {
  const { inputs, calls } = fixture();
  const selection = { text: title, pages: [3] };
  const { source } = await requestNote({ ...inputs, selection, readSectionPage: p => ({ 3: title, 4: '', 5: null })[p] });
  assert.deepEqual(source.pages, [3]);
  assert.equal(calls[0].options.synthesis, false);
  assert.deepEqual(calls[0].data.section.missing, [4]);
  await assert.rejects(requestNote({ ...inputs, selection, readSectionPage: () => '' }), /не удалось извлечь текст/);
  assert.equal(calls.length, 1);
});

test('processes every part of large sections and streams only the final answer', async () => {
  const original = 'Сложный пример 📚 '.repeat(4000);
  for (const input of [
    { selection: { text: title, pages: [3] } },
    { note: { quote: title, pages: [3], context: '', text: 'Текст', turns: [] }, question: 'Как это работает?' },
  ]) {
    const { inputs, calls } = fixture();
    const onDelta = () => {};
    const { answer } = await requestNote({ ...inputs, ...input, readSectionPage: () => original, onDelta });
    const final = calls.at(-1);
    assert.equal(final.options.onDelta, onDelta);
    assert.equal(final.options.synthesis, true);
    assert.equal(final.data.section.condensed, true);
    assert.equal(answer, 'Ответ ' + calls.length);
    assert.ok(calls.length > 2);
    const raw = calls.slice(0, -1);
    assert.deepEqual(final.data.section.parts, raw.map((_, i) => ({ text: 'Ответ ' + (i + 1) })));
    assert.ok(raw.every(c => !c.options.onDelta && c.data.question === input.question));
    const pieces = raw.flatMap(c => c.data.section.parts);
    for (const page of [3, 4, 5]) {
      assert.equal(pieces.filter(p => p.page === page).map(p => p.text).join(''), original.trim());
    }
  }
});

test('cancellation during section extraction stops before any model request', async () => {
  const { inputs, calls } = fixture();
  const controller = new AbortController();
  await assert.rejects(requestNote({
    ...inputs, signal: controller.signal, selection: { text: title, pages: [3] },
    readSectionPage() { controller.abort(); return title; },
  }), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

test('large manual selections keep every word, neighbouring sentences and their original source', async () => {
  const quote = 'Правило и исключение 📚 '.repeat(9_000) + 'Конец.';
  const selection = { text: quote, pages: [2, 3, 4], before: 'Введение.', after: 'Заключение.' };
  const { inputs, calls } = fixture();
  const { source } = await requestNote({ ...inputs, selection, readPage: () => '' });
  assert.equal(source.section, null);
  assert.equal(source.quote, quote);
  assert.deepEqual(source.pages, selection.pages);
  assert.match(source.context, /Заключение/u);
  function check(question) {
    const final = calls.at(-1);
    assert.ok(final.options.synthesis);
    assert.ok(final.data.section.selection);
    assert.equal(final.data.context, source.context);
    assert.equal(final.data.question, question);
    const raw = calls.slice(0, -1).map(c => c.data.section);
    assert.equal(raw.flatMap(s => s.parts.map(p => p.text)).join(''), quote);
    assert.ok(raw[1].parts[0].text.startsWith(raw[0].edges[0].text));
    assert.deepEqual(raw[1].edges.map(e => e.side), ['before', 'after']);
    assert.ok(calls.every(c => c.data.quote === undefined && c.data.question === question));
  }
  check();
  calls.length = 0;
  const question = 'А какое исключение в конце?';
  await requestNote({ ...inputs, note: { ...source, text: 'Текст заметки', turns: [] }, question });
  check(question);
});
