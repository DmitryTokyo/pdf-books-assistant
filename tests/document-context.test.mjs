import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groundedNote, outlineRange, pageRange, questionPrompt, summarizeRange } from '../extension/document-context.js';

test('distinguishes printed labels from physical positions, including duplicates', () => {
  const labels = ['i', 'i', 'ii', '1', '2', '3', 'A-1'];
  assert.deepEqual(pageRange('1–3', labels), { start: 4, end: 6 });
  assert.deepEqual(pageRange('1-3', labels, true), { start: 1, end: 3 });
  assert.deepEqual(pageRange('A-1', labels), { start: 7, end: 7 });
  assert.throws(() => pageRange('i', labels), /1, 2/);
  assert.throws(() => pageRange('3-1', labels), /Начальная/);
  assert.throws(() => pageRange('A-B-C', ['A', 'B-C', 'A-B', 'C']), /1, 2, 3, 4/);
});

test('keeps subsections inside a chapter range', () => {
  const outline = [
    { title: 'Первая глава', level: 0, page: 4 },
    { title: 'Подраздел', level: 1, page: 8 },
    { title: 'Следующая глава', level: 0, page: 10 },
  ];
  assert.deepEqual(outlineRange(outline, 0, 20), { start: 4, end: 9, title: 'Первая глава' });
  assert.deepEqual(outlineRange(outline, 1, 20), { start: 8, end: 9, title: 'Подраздел' });
  assert.deepEqual(outlineRange(outline, 2, 20), { start: 10, end: 20, title: 'Следующая глава' });
});

test('summarizes all batches of a long range, reporting pages with no text', async () => {
  const calls = [];
  const onDelta = () => {};
  const { answer, missing } = await summarizeRange({
    start: 2, end: 8, labels: ['i', '1', '2', '3', '4', '5', '6', '7'],
    title: 'Глава', signal: new AbortController().signal,
    readPage: (page) => page === 4 ? '' : 'Текст страницы '.repeat(1_800),
    async run(prompt, stream) {
      const { group } = JSON.parse(prompt.split('Данные в JSON:\n')[1]);
      calls.push({ group, stream });
      return stream ? 'Общий пересказ [p:2].' : 'Заметка [p:' + group[0].page + '].';
    },
    onStatus: () => {}, onDelta,
  });
  assert.equal(answer, 'Общий пересказ [p:2].');
  assert.deepEqual(missing, [4]);
  const expected = [2, 3, 5, 6, 7, 8];
  assert.deepEqual([...new Set(calls.slice(0, -1).flatMap(({ group }) => group.map(({ page }) => page)))], expected);
  assert.ok(calls.slice(0, -1).every(({ stream }) => stream === undefined));
  assert.equal(calls.at(-1).group.length, calls.length - 1);
  assert.equal(calls.at(-1).stream, onDelta);
});

function promptData(prompt) {
  return JSON.parse(prompt.slice(prompt.indexOf('Данные в JSON:\n') + 'Данные в JSON:\n'.length));
}

test('keeps the selected task and conversation across short and long ranges', async () => {
  const title = 'Обратная связь';
  const question = 'Как исправить ошибку?';
  const history = [{ role: 'user', text: 'Что меняется после проверки?' }];
  const explain = { question: 'Объясни раздел', history, explain: true };
  const seven = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const eight = [...seven, 'H'];
  const cases = [
    { title, pages: ['A'], mode: 'summary' },
    { title, pages: seven, mode: 'summary' },
    { title, pages: [...seven, null], discussion: explain, mode: 'explain' },
    { title, pages: eight, mode: 'summary' },
    { title, pages: eight, discussion: explain, mode: 'explain' },
    { title, pages: ['A', 'B', 'C', 'D', 'E', 'F', '', Error('unreadable')], mode: 'summary', missing: [7, 8] },
    { pages: seven, mode: 'summary' },
    { pages: eight, mode: 'summary' },
    { title, pages: seven, discussion: { question, history }, mode: 'question' },
    { title, pages: eight, discussion: { question, history }, mode: 'question' },
  ];
  for (const scenario of cases) {
    const { pages, discussion } = scenario;
    let finalPrompt;
    const { missing } = await summarizeRange({
      start: 1, end: pages.length, labels: pages.map((_, index) => String(index + 1)),
      title: scenario.title, discussion, signal: new AbortController().signal, onStatus() {},
      readPage(page) {
        const text = pages[page - 1];
        if (text instanceof Error) throw text;
        return text;
      },
      run(message) { finalPrompt = message; return 'Ответ [p:1]'; },
    });
    const instructions = finalPrompt.split('Данные в JSON:\n')[0];
    const data = promptData(finalPrompt);
    assert.equal(data.mode, scenario.mode);
    assert.equal(data.intermediate, false);
    assert.equal(data.condensed, false);
    assert.doesNotMatch(instructions, /стоит ли читать|до трёх основных идей/i);
    assert.deepEqual(missing, scenario.missing ?? []);
    if (discussion) {
      assert.equal(data.question, discussion.question);
      assert.deepEqual(data.history, history);
    }
  }
});

test('preserves all four dense pages through reduction and keeps the requested mode for synthesis', async () => {
  const text = 'Значимый шаг. '.repeat(3_000);
  const chunks = new Map();
  let finalPrompt;
  const { answer } = await summarizeRange({
    start: 1, end: 4, labels: ['1', '2', '3', '4'], title: 'Система полива',
    signal: new AbortController().signal, onStatus() {}, onDelta() {}, readPage: () => text,
    run(message, stream) {
      assert.ok(Buffer.byteLength(message) <= 240 * 1024);
      const { group } = promptData(message);
      if (stream) {
        finalPrompt = message;
        return 'Итог [p:4]';
      }
      for (const piece of group) chunks.set(piece.page, (chunks.get(piece.page) ?? '') + piece.text);
      return group.map(piece => 'Шаг [p:' + piece.page + ']').join(' ');
    },
  });
  assert.deepEqual([...chunks.values()], Array(4).fill(text.trim()));
  assert.equal(promptData(finalPrompt).mode, 'summary');
  assert.equal(promptData(finalPrompt).condensed, true);
  assert.equal(answer, 'Итог [p:4]');
});

test('keeps each selected excerpt attached to its physical page, even with duplicate printed labels', () => {
  const source = { pages: [
    { page: 7, label: 'i', text: 'Снимок фиксирует состояние.' },
    { page: 8, label: 'i', text: 'Из снимка можно восстановить документ.' },
  ] };
  const history = [
    { role: 'user', text: 'Что фиксируется?' },
    { role: 'assistant', text: 'Состояние редактора [p:7].' },
  ];
  const question = 'А какое английское слово использовал автор?';
  const data = promptData(questionPrompt({ question, source, history }));
  assert.deepEqual(data, { mode: 'question', question, source, history });
});

test('distinguishes a prior summary from primary evidence when a follow-up lacks original pages', () => {
  const source = { kind: 'summary', start: 3, end: 7, pages: [], text: 'Термос дольше хранит тепло [p:4].' };
  const history = [{ role: 'assistant', text: 'Предположим, что это четыре часа.', internalTitle: 'private metadata' }];
  const data = promptData(questionPrompt({ question: 'Сколько часов называет автор?', source, history }));
  assert.deepEqual(data.source, source);
  assert.deepEqual(data.history, [{ role: 'assistant', text: history[0].text }]);
});

test('fits escaped and multilingual questions into the host byte limit, prioritizing the current source', () => {
  const source = { pages: [{ page: 1, label: '序言', text: '\u0001'.repeat(24_000) }] };
  const history = Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: String(index) + '\u0002'.repeat(1_999) }));
  const question = '\u0003'.repeat(4_000);
  const prompt = questionPrompt({ question, source, history });
  assert.ok(Buffer.byteLength(prompt) <= 240 * 1024);
  const data = promptData(prompt);
  assert.deepEqual(data.source, source);
  assert.equal(data.question, question);
  assert.ok(data.history.length < history.length && data.history.length > 0);
  assert.deepEqual(data.history, history.slice(-data.history.length));
  assert.throws(() => questionPrompt({ question: 'Почему?', source: { pages: [{ page: 1, text: '\u0001'.repeat(50_000) }] } }), /слишком велик/);
});

test('bounds summary prompts in bytes and carries only citations actually present in each input batch', async () => {
  const sourcePages = new Map();
  const seen = new Map();
  const reduced = [];
  const labels = Array(48).fill('界'.repeat(100_000));
  for (let page = 1; page <= labels.length; page++) {
    if (page !== 2) sourcePages.set(page, 'A'.repeat(7_999) + '📚' + ('\u0000界\n').repeat(4_000) + 'конец');
  }
  const result = await summarizeRange({
    start: 1, end: labels.length, labels, title: '題'.repeat(100_000), signal: new AbortController().signal,
    readPage: (page) => sourcePages.get(page) ?? '', onStatus() {}, onDelta() {},
    async run(prompt, stream, { synthesis = false } = {}) {
      assert.equal(synthesis, Boolean(stream));
      assert.ok(Buffer.byteLength(prompt) <= 240 * 1024);
      const { group, missingCount } = promptData(prompt);
      assert.equal(missingCount, 1);
      if (group[0].page) {
        for (const { page, text } of group) {
          assert.ok(text.isWellFormed());
          seen.set(page, (seen.get(page) ?? '') + text);
        }
        return '界'.repeat(4_000) + ' [p:' + group[0].page + '] [p:2] [p:999]';
      }
      for (const note of group) {
        assert.doesNotMatch(note.text, /\[p:(2|999)\]/);
        assert.ok(note.pages.length);
      }
      reduced.push(group);
      return 'Идея [p:' + group[0].pages[0] + ']' + (stream ? ' [p:2] [p:999]' : '');
    },
  });
  assert.deepEqual(seen, sourcePages);
  assert.ok(reduced.length > 1, 'exercised multiple reduction levels');
  assert.deepEqual(result.missing, [2]);
  assert.equal(result.answer.trim(), 'Идея [p:1]');
});

test('reports absent primary text without calling the model', async () => {
  await assert.rejects(summarizeRange({
    start: 1, end: 2, labels: ['i', '1'], signal: new AbortController().signal,
    readPage: (page) => { if (page === 2) throw Error('no text'); return '  '; },
    onStatus() {}, run: () => assert.fail('No source to summarize'),
  }), /не удалось извлечь текст/);
});

test('uses the reader’s own question and same-section history throughout a long section', async () => {
  const question = 'Зачем проверять влажность грунта?';
  const history = [{ role: 'user', text: 'Разбери порядок полива' }];
  const seen = new Set();
  const calls = [];
  const result = await summarizeRange({
    start: 1, end: 6, labels: ['1', '2', '3', '4', '5', '6'], title: '4.3.1 Полив рассады',
    signal: new AbortController().signal, onStatus() {}, onDelta() {},
    readPage: async page => page === 6 ? null : 'Полив рассады и проверка влажности грунта. '.repeat(850),
    discussion: { question, history, selection: '4.3.1 Полив рассады' },
    run: async message => {
      assert.ok(Buffer.byteLength(message) <= 240 * 1024);
      const data = promptData(message);
      assert.equal(data.question, question);
      assert.equal(data.selection, '4.3.1 Полив рассады');
      assert.deepEqual(data.history, history);
      data.group.forEach(item => { if (item.page) seen.add(item.page); });
      calls.push(data);
      return 'Проверка влажности [p:1]';
    },
  });
  assert.deepEqual([...seen], [1, 2, 3, 4, 5]);
  assert.ok(calls.length > 2);
  assert.equal(calls.at(-1).missingCount, 0);
  assert.equal(result.answer, 'Проверка влажности [p:1]');
});

test('the explain button and a typed question use different instructions on the same passage', () => {
  const source = { kind: 'quote', pages: [{ page: 8, text: 'Имя: {name}.' }] };
  const question = 'Как это работает?';
  const explain = questionPrompt({ source, question, explain: true });
  const ask = questionPrompt({ source, question });
  assert.equal(promptData(explain).mode, 'explain');
  assert.equal(promptData(ask).mode, 'question');
  assert.deepEqual(promptData(explain).source, promptData(ask).source);
  assert.match(explain, /70 слов.*пример.*подстановки/u);
  assert.doesNotMatch(ask, /70 слов/u);
});

test('uses high effort for a whole chapter in one request, excluding the next heading', async () => {
  const title = 'Правила';
  const headings = Array.from({ length: 8 }, (_, i) => ({ page: i + 1, title: 'Пункт ' + i }));
  const outline = [
    { title, page: 1, level: 0 }, ...headings.map(item => ({ ...item, level: 1 })),
    { title: 'Другая глава', page: 8, level: 0 },
  ];
  let count = 0;
  const result = await summarizeRange({
    start: 1, end: 8, title, labels: [], outline, signal: new AbortController().signal,
    readPage: page => 'Мысль ' + page + ' ' + 'ы'.repeat(6_000), onStatus() {},
    run(message, stream, { synthesis }) {
      count++;
      assert.ok(Buffer.byteLength(message) > 48 * 1024);
      assert.equal(synthesis, true);
      const data = promptData(message);
      assert.equal(data.condensed, false);
      assert.deepEqual(data.headings, headings);
      assert.deepEqual(data.group.map(item => item.page), headings.map(item => item.page));
      return 'Первое [p:1], последнее [p:8].';
    },
  });
  assert.equal(count, 1);
  assert.deepEqual(result.citedPages, [1, 8]);
});

test('sets effort from readable pages, excluding a scan and the next section boundary', async () => {
  for (const [last, high] of [[null, false], ['', false], ['Третья мысль.', true]]) {
    const pages = ['Первая мысль.', 'Вторая мысль.', last];
    await summarizeRange({
      start: 1, end: 3, labels: [], signal: new AbortController().signal,
      discussion: { question: 'Объясни раздел', explain: true, history: [] },
      readPage: page => pages[page - 1], onStatus() {},
      run(prompt, stream, { synthesis }) {
        assert.equal(synthesis, high);
        assert.equal(promptData(prompt).condensed, false);
        return 'Ответ [p:1]';
      },
    });
  }
});

test('a late exception and its citation survive long intermediate answers intact', async () => {
  const result = await summarizeRange({
    start: 1, end: 10, labels: [], signal: new AbortController().signal,
    readPage: () => 'Текст. '.repeat(2_200), onStatus() {},
    discussion: { question: 'Объясни раздел', explain: true, history: [] },
    run(message) {
      const data = promptData(message);
      assert.equal(data.mode, 'explain');
      if (data.intermediate) return 'Данные. '.repeat(450) + 'Исключение [p:' + data.group.at(-1).page + ']';
      for (const note of data.group) assert.match(note.text, /Исключение \[p:\d+\]$/);
      return 'Исключение [p:10] [p:999]';
    },
  });
  assert.deepEqual(result.citedPages, [10]);
  assert.equal(result.answer.trim(), 'Исключение [p:10]');
});

test('normalizes compact page references and drops unsupported pages', () => {
  const reply = groundedNote('Идея [p:114–115]. Ещё [p:115] [p:999]', [{ page: 114 }, { page: 115 }]);
  assert.deepEqual(reply.pages, [114, 115]);
  assert.equal(reply.text.trim(), 'Идея [p:114][p:115]. Ещё [p:115]');
});

test('splits a nearly full chapter before losing the meaning of a follow-up', async () => {
  const history = [{ role: 'user', text: 'Назови два условия.' }, { role: 'assistant', text: 'Условие. '.repeat(215) }];
  const messages = [];
  const result = await summarizeRange({
    start: 1, end: 15, labels: [], signal: new AbortController().signal,
    readPage: page => String(page) + 'Я'.repeat(7_999), onStatus() {},
    discussion: { question: 'А второе?', history },
    run(message) {
      const data = promptData(message);
      messages.push(data);
      assert.deepEqual(data.history, history);
      return 'Второе условие [p:15]';
    },
  });
  assert.ok(messages.length > 2);
  assert.deepEqual(result.citedPages, [15]);
  const [first, second] = messages;
  assert.equal(first.edges.at(-1).text, second.group[0].text.slice(0, 600));
  assert.equal(second.edges[0].text, first.group.at(-1).text.slice(-600));
  assert.equal(messages.at(-1).edges, undefined);
});
