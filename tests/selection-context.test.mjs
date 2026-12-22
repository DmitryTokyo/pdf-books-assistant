import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectionContext } from '../extension/selection-context.js';
import { questionPrompt, summarizeRange } from '../extension/document-context.js';

test('a saved quote ending mid-sentence receives the continuation with its own citations', async () => {
  const part = { page: 16, text: 'Регистратор помогает следить за поливом' };
  const selection = { kind: 'quote', pages: [16], parts: [part] };
  const signal = new AbortController().signal;
  const book = { pageCount: 17 };
  const contents = new Map([
    [15, 'A'.repeat(2500)],
    [16, 'Наблюдения за участком. ' + part.text + ': он сохраняет показания датчиков влажности.'],
    [17, 'Показания можно сравнить с предыдущими.'],
  ]);
  const context = await selectionContext(selection, book, page => contents.get(page), signal);
  assert.deepEqual(context.map(piece => [piece.page, piece.side]), [
    [15, 'before'], [16, 'before'], [16, 'after'], [17, 'after'],
  ]);
  assert.equal(context[0].text.length + context[1].text.length, 2000);
  assert.match(context[2].text, /сохраняет/);
  const question = 'Что сохраняет регистратор?';
  const prompt = questionPrompt({ question, source: { kind: 'quote', pages: [part], context } });
  const data = JSON.parse(prompt.split('Данные в JSON:\n')[1]);
  assert.deepEqual(data.source.pages, [part]);
  assert.deepEqual(data.source.context, context);

  const result = await summarizeRange({
    start: 16, end: 16, labels: [], context, readPage: () => part.text, signal,
    discussion: { question, history: [], explain: true }, onStatus() {},
    run(message) {
      assert.deepEqual(JSON.parse(message.split('Данные в JSON:\n')[1]).context, context);
      return 'Ответ [p:17]';
    },
  });
  assert.equal(result.answer, 'Ответ [p:17]');
});

test('uses the actual selection boundaries when identical text occurs twice', async () => {
  const selected = { pages: [1], before: 'Первое упоминание. ', after: ' Второе объяснение.' };
  const result = await selectionContext(selected, { pageCount: 1 }, () => assert.fail('unexpected read'), new AbortController().signal);
  assert.deepEqual(result.map(part => part.text), [selected.before, selected.after]);
});
