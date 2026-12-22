// Optional live evaluation. Only the fictional examples below go to Codex.
import { runCodex } from '../host/codex.mjs';
import { questionPrompt, summarizeRange } from '../extension/document-context.js';
import { requestNote } from '../extension/note-source.js';

const signal = new AbortController().signal;
const run = (prompt, onDelta = () => {}, { synthesis } = {}) => runCodex(prompt, { signal, onDelta, synthesis });

// Supply the same inputs as the reader. Both creation and discussion must
// resolve the source before they reach the production Codex adapter.
async function askNote({ quote, context = '', section, text, turns = [] }, question) {
  const first = section?.parts[0].page ?? 1;
  const book = {
    pageCount: section?.parts.at(-1).page ?? 1, labels: [],
    outline: section ? [{ title: section.title, level: 1, page: first }] : [],
  };
  const pages = [first];
  const { answer } = await requestNote({
    book, signal, onStatus() {}, question,
    selection: question ? undefined : { text: quote, pages, before: '', after: context },
    note: question ? { quote, pages, context, text, turns } : undefined,
    readPage: () => '', readSectionPage: page => section.parts.find(p => p.page === page).text,
    run: (prompt, options) => runCodex(prompt, { ...options, onDelta() {} }),
  });
  return answer;
}

function show(name, text, checks) {
  const words = text.trim().split(/\s+/).length;
  console.log('\n' + name + ' · слов — ' + words + '\n' + text);
  for (const [label, check] of Object.entries(checks)) {
    if (!check) {
      console.error('Проверьте вручную — ' + label);
      process.exitCode = 1;
    }
  }
}

if (process.argv.includes('--format')) {
  const note = await askNote({
    quote: 'В архиве сравнивают два формата записей. Карточка JSON подходит для поиска снимков по полям title (название) и year (год). Текстовая заметка подходит для свободного описания впечатлений. Один и тот же снимок можно описать обоими способами.',
  });
  const sections = note.split(/^### /m).slice(1);
  const block = sections.find(s => /JSON/i.test(s.split('\n')[0]))?.match(/^```json\n([\s\S]+?)\n```$/m)?.[1];
  let card;
  try { card = JSON.parse(block); } catch { /* Report the malformed answer alongside the other checks. */ }
  show('Сравнение форматов записей', note, {
    'два самостоятельных раздела': sections.length === 2,
    'карточка с обоими полями': Boolean(card?.title && card?.year),
    'отступы и переносы в JSON': Boolean(card && block === JSON.stringify(card, null, 2)),
    'текстовый пример без блока кода': sections.some(s => !s.includes('```') && /пример/i.test(s)),
  });
  process.exit();
}

// Both the old and new methods have the same inputs and result. The point
// of the note is to explain which work moves out of the operator's hands.
const stock = {
  quote: 'Обновление остатка при изменении журнала',
  section: {
    title: 'Обновление остатка при изменении журнала', condensed: false, missing: [],
    parts: [
      { page: 4, text: 'Раньше кладовщик перед выдачей вручную суммировал все поступления и расходы из журнала. Теперь применяется инкрементальное обновление. Программа хранит текущий остаток и пересчитывает его при добавлении записи в журнал.' },
      { page: 5, text: 'Пример. На складе было 12 коробок. Добавили запись о выдаче 5 коробок. Обработчик вычитает расход из текущего остатка. Если осталось меньше 8 коробок, он автоматически напоминает о пополнении.' },
    ],
  },
};
const unclear = {
  ...stock, turns: [],
  text: '## Инкрементальное обновление\n\nОбработчик актуализирует состояние при поступлении события и контролирует соблюдение порога.',
};
for (const [name, source, request] of [
  ['Как работает новый способ', stock],
  ['Переработка непонятной заметки', unclear, 'По этой заметке вообще непонятно, зачем это нужно и как работает.'],
]) {
  const note = await askNote(source, request);
  show(name, note, {
    'готовая заметка': /^## /.test(note),
    'один короткий разбор': note.split(/\s+/).length <= 110,
    'зачем изменили способ': /вручную|кладовщик|заново|весь журнал|каждый раз/i.test(note),
    'что запускает пересчёт': /запис|выдач|выда[лн]/i.test(note),
    'расчёт и порог на одном примере': [12, 5, 7, 8].every(n => new RegExp('\\b' + n + '\\b').test(note)),
    'практический результат': /пополн|заказ|закуп/i.test(note),
  });
}
if (process.argv.includes('--mechanism')) process.exit();

const quote = 'В шаблон уведомления «Заказ {number} ждёт до {date}» система подставляет значения из карточки заказа.';
const source = { kind: 'quote', pages: [{ page: 6, text: quote }] };
const question = 'Помоги понять выделенный фрагмент своими словами.';
const explanation = await run(questionPrompt({ question, source, explain: true }));
show('Объяснение', explanation, {
  'есть заполненный образец': /заказ\s*№?\s*\d+/i.test(explanation),
  'ссылка на страницу': explanation.includes('[p:6]'),
  'короткое объяснение': explanation.split(/\s+/).length <= 85,
});

const history = [{ role: 'user', text: question }, { role: 'assistant', text: explanation }];
const followUp = await run(questionPrompt({ question: 'А скобки в сообщении останутся?', source, history }));
show('Уточнение', followUp, { 'ответ про скобки': /скоб|нет/i.test(followUp), 'без повтора': followUp.split(/\s+/).length <= 50 });

const selection = {
  quote: 'Порядок проверки билета нужно задать в инструкции помощника. Сначала проверьте дату. Если она прошла, остановитесь и предложите обмен. Иначе покажите номер места.',
  context: 'В следующем разделе описаны способы оплаты и возврата средств.',
};
const text = await askNote(selection);
show('Заметка', text, {
  'один заголовок': /^## [^\n]+\n\n/.test(text) && text.match(/^## /gm)?.length === 1,
  'есть действие для каждой ветви': /обмен/i.test(text) && /мест/i.test(text),
  'нет соседней темы': !/оплат|возврат/i.test(text),
});
const answer = await askNote({ ...selection, text }, 'Что по книге делать, если дата прошла?');
show('Обсуждение', answer, {
  'ответ по существу без замены заметки': /обмен/i.test(answer) && !answer.startsWith('#') && answer.split(/\s+/).length <= 45,
});

const chapter = [
  'Заказ в мастерской проходит несколько проверок. Сначала изделию присваивают номер.',
  'По номеру мастер находит карточку. В ней указаны цвет и размер.',
  'Затем мастер проверяет наличие ткани. Если её нет, работу откладывают до поставки.',
  'Перед раскроем мастер согласует длину с заказчиком.',
  'Готовое изделие проверяют по меркам, допустимое отклонение — 2 сантиметра.',
  'При большем отклонении вещь возвращают на доработку.',
  'После проверки заказчику отправляют сообщение о готовности.',
  'Исключение для срочных заказов — вместо сообщения мастер звонит лично.',
];
const { answer: summary, citedPages } = await summarizeRange({
  title: 'Как работает мастерская', labels: chapter.map((_, i) => String(i + 1)),
  start: 1, end: chapter.length, signal, readPage: page => chapter[page - 1], onStatus() {}, run,
});
show('Пересказ главы', summary, {
  'проверка ткани и согласование длины': /ткан/i.test(summary) && /длин/i.test(summary),
  'порог и действие при превышении': /2\s*(см|сантиметр)/i.test(summary) && /доработ|передел|исправ/i.test(summary),
  'срочные заказы': /сроч/i.test(summary) && /звон/i.test(summary) && citedPages.includes(8),
});

const cutOff = {
  kind: 'quote',
  pages: [{ page: 10, text: 'У станции два порога. Насос включается при уровне ниже 20 см, а выключается' }],
  context: [{ side: 'after', page: 11, text: 'только на отметке 35 см. Между порогами сохраняется прежнее состояние, чтобы насос не переключался при каждом колебании воды.' }],
};
const thresholds = await run(questionPrompt({ question, source: cutOff, explain: true }));
show('Оборванное правило', thresholds, {
  'есть оба порога': /20/.test(thresholds) && /35/.test(thresholds),
  'использовано продолжение': thresholds.includes('[p:11]'),
  'дан пример между порогами': /\b(2[1-9]|3[0-4])\b/.test(thresholds),
  'кратко': thresholds.split(/\s+/).length <= 85,
});

const types = {
  quote: 'Различайте четыре вида записи о посылке. Событие фиксирует изменение. Статус показывает, где посылка сейчас. Прогноз описывает ожидаемое событие. Обязательство устанавливает срок, который пообещал перевозчик.',
  context: '',
};
const comparison = await askNote(types);
show('Заметка о классификации', comparison, {
  'четыре вида': ['событи', 'статус', 'прогноз', 'обязательств'].every(word => comparison.toLowerCase().includes(word)),
  'практический пример': /пример/i.test(comparison),
  'компактный список': comparison.split(/\s+/).length <= 120,
});

const original = '## Билет\n\n1. Проверь дату билета.\n2. Предложи обмен.\n3. Иначе покажи номер места.';
const revised = await askNote({ ...selection, text: original },
  'Уточни только второй шаг. Когда предлагать обмен и что делать дальше?');
show('Точечная правка', revised, {
  'заголовок и соседние шаги неизменны': revised.startsWith(original.split('2.')[0]) && revised.endsWith('3. Иначе покажи номер места.'),
  'восстановлены условие и остановка': /дат|ист[её]к|просроч/i.test(revised.split('2.').at(-1)) && /останов|прекрат|заверш/i.test(revised),
});

const template = await askNote({
  quote: '«Заказ: {order}» и «Что известно: {known}»',
  context: 'Эти две строки передают в промпт составления сводки по заказу. Задача модели — выделить из новых сообщений только изменения по этому заказу без дублирования известных фактов.',
});
show('Готовый промпт из фрагмента', template, {
  'обе подстановки': template.includes('{order}') && template.includes('{known}'),
  'есть задача для модели': /выдели|перечисли|назови|укажи|составь|покажи|оставь|отбери|запиши|выпиши|сообщи|опиши|найди/iu.test(template),
  'дополнения не приписаны автору': /собственный пример/iu.test(template),
  'без лишней разметки': !/```|~~~/.test(template),
});
