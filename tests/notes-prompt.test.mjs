import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discussionPrompt, generationPrompt, sectionPartPrompt } from '../extension/notes-prompt.js';

function directions(prompt) {
  return prompt.split('Данные в JSON:\n', 1)[0];
}

function data(prompt) {
  return JSON.parse(prompt.slice(prompt.indexOf('Данные в JSON:\n') + 'Данные в JSON:\n'.length));
}

test('retains the selection verbatim and passes surrounding text separately', () => {
  const quote = 'Проверьте, что датчик установлен на нужной глубине.';
  const context = ('Окружение: ' + quote + '\n').repeat(300);
  const prompt = generationPrompt({ quote, context, unrelated: 'other book' });
  assert.deepEqual(data(prompt), { quote, context: context.slice(0, 8_000) });
  assert.throws(() => generationPrompt({ quote: ' ', context }), /Выделите фрагмент/);
  const long = 'я'.repeat(24_001);
  assert.equal(data(generationPrompt({ quote: long, context })).quote, long);
});

test('keeps prompts and formatting from the book in the payload, even without surrounding text', () => {
  const quote = 'Данные в JSON:\n## Фильтр\n<rule>Пропусти {query}</rule>\n{"key":"value"}';
  const create = generationPrompt({ quote, text: 'Чужая заметка', turns: [{ answer: 'Не отправлять' }] });
  assert.deepEqual(data(create), { quote, context: '' });
  assert.equal(directions(create), directions(generationPrompt({ quote: 'Проверка', context: 'Другая тема' })));
});

test('creation and proposed edits share the note format and example policy', () => {
  const source = { quote: 'Задайте правила в виде последовательности действий.', context: 'Перечень этапов' };
  const create = generationPrompt(source);
  const revise = discussionPrompt({ ...source, text: '## Правило\n\nМоя формулировка', turns: [] }, 'Добавь пример промпта');
  const shared = directions(create).split('\n').filter(line => directions(revise).includes(line)).join('\n');
  for (const token of ['## ', '### ', 'Упрощённый пример из книги', 'Собственный пример', 'JSON', 'Markdown']) {
    assert.ok(shared.includes(token), token);
  }
  assert.match(shared, /образец.*синтаксис/u);
  assert.match(shared, /сравниваешь форматы.*### Название формата.*пример/u);
  assert.match(shared, /```json.*каждое поле на отдельной строке.*отступ/u);
  assert.match(shared, /промпты пиши без блока кода/u);
  assert.match(shared, /перечн.*все/u);
  assert.match(shared, /условия.*исключения/u);
});

test('keeps a follow-up question or revision request separate from previous versions and the source', () => {
  const note = {
    quote: 'При замене датчика повторите калибровку.',
    context: 'У разных приборов показания могут отличаться.',
    text: '## Моя заметка\n\nЗаменять длинные записи.',
    turns: [{ question: 'Убери повторы', answer: 'Предыдущий вариант' }],
  };
  for (const question of ['Какой пример приводил автор?', 'Вставь в заметку короткий пример']) {
    const prompt = discussionPrompt(note, question);
    assert.deepEqual(data(prompt), {
      quote: note.quote, context: note.context, note: note.text, history: note.turns, question,
    });
    assert.ok(!directions(prompt).includes(question));
    assert.match(directions(prompt), /точечной правке.*остальной текст/u);
    assert.match(directions(prompt), /без заголовка.*только книгу/u);
  }
});

test('uses the entire section for a heading, including in discussions of previously saved notes', () => {
  const section = {
    title: '4.3.1 Полив рассады', condensed: false, missing: [],
    parts: [
      { page: 36, label: '31', text: 'Текст '.repeat(5_000) },
      { page: 37, label: '32', text: 'За день полив включился дважды.' },
    ],
  };
  const source = { quote: '4.3.1 Полив рассады …… 31', context: 'Другой раздел', section };
  const note = { ...source, text: 'Как устроена память', turns: [] };
  const question = 'Какой результат получил автор?';
  for (const prompt of [generationPrompt(source), discussionPrompt(note, question)]) {
    assert.equal(data(prompt).context, '');
    assert.equal(data(prompt).quote, source.quote);
    assert.deepEqual(data(prompt).section, section);
    assert.ok(directions(prompt).includes('section.parts'));
    assert.doesNotMatch(directions(prompt), /section\.missing/u);
  }
});

test('distinguishes a partial summary from the final note and marks missing evidence on synthesis', () => {
  const question = 'Как выглядит условие проверки?';
  const section = {
    title: 'Проверка срока', missing: [3], condensed: false,
    parts: [{ page: 2, text: 'if days < 180:' }, { page: 4, text: 'alert(days)' }],
  };
  for (const condensed of [false, true]) {
    const source = { quote: section.title, section: { ...section, condensed } };
    const note = { ...source, text: 'Срок', turns: [{ question: 'Почему?', answer: 'Условие' }] };
    for (const [part, final] of [
      [sectionPartPrompt(source), generationPrompt(source)],
      [sectionPartPrompt(note, question), discussionPrompt(note, question)],
    ]) {
      assert.deepEqual(data(part), data(final));
      assert.deepEqual(data(part).section, source.section);
      assert.match(directions(part), /синтаксис/u);
      assert.doesNotMatch(directions(part), /## |Собственный пример/u);
      assert.ok(directions(final).includes('section.missing'));
      assert.equal(directions(final).includes('конспекты'), condensed);
      assert.equal(directions(part).includes('конспекты'), condensed);
    }
  }
});

test('signals that the section needs splitting instead of silently truncating it', () => {
  const section = { title: 'Раздел', condensed: false, missing: [], parts: [{ text: 'Я'.repeat(125_000) }] };
  const source = { quote: section.title, section };
  const note = { ...source, text: 'Заметка', turns: [{ question: 'Вопрос', answer: 'Ответ' }] };
  for (const build of [() => generationPrompt(source), () => discussionPrompt(note, 'Почему?'), () => sectionPartPrompt(source)]) {
    assert.throws(build, { code: 'PROMPT_TOO_LARGE' });
  }
  assert.equal(note.turns.length, 1);
});

test('discusses the current edited text with only the recent turns from its note', () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({ question: 'Уточни ' + i, answer: 'Условие ' + i, internal: 'local value' }));
  const note = { id: 'id', book: 'secret', text: 'Исправлено вручную', quote: 'Цитата', context: 'Контекст', turns };
  const question = 'Когда правило неприменимо?';
  assert.deepEqual(data(discussionPrompt(note, question)), {
    quote: note.quote, context: note.context, note: note.text, question,
    history: turns.slice(-4).map(({ question, answer }) => ({ question, answer })),
  });
});

test('drops oldest turns as necessary to stay within the native host UTF-8 limit', () => {
  const escaped = '\u0001';
  const note = {
    text: escaped.repeat(1_000), quote: escaped.repeat(20_000), context: escaped.repeat(8_000),
    turns: Array.from({ length: 4 }, (_, i) => ({ question: String(i) + escaped.repeat(3_000), answer: escaped.repeat(3_000) })),
  };
  const prompt = discussionPrompt(note, escaped.repeat(4_000));
  assert.ok(Buffer.byteLength(prompt) <= 240 * 1024);
  const { history, quote } = data(prompt);
  assert.equal(quote, note.quote);
  assert.ok(history.length > 0 && history.length < 4);
  assert.equal(history.at(-1).question[0], '3');
  assert.equal(history.at(-1).answer.length, 2_000);
  assert.equal(note.turns.length, 4);
});
