import { selectionContext } from './selection-context.js';
import { appendTurn, bookKey, eraseChat, readChat } from './chat-store.js';
import { chatHistory, chatRange } from './chat-source.js';
import { groundedNote, needsSynthesis, outlineRange, pageRange, questionPrompt, sectionSource, selectedSection, summarizeRange } from './document-context.js';
import { NativeClient } from './native-client.js';
import { providerName } from './model-settings.js';
import { openChat, openNotes, submitOnEnter } from './reader-layout.js';
import { PdfReader } from './pdf-reader.js';
import { createReaderNotes } from './reader-notes.js';
import { cacheBook, linkAppleBook, listAppleBooks, loadAppleBook, loadBook, saveAppleBook, writeHighlights } from './library-files.js';
import { createBookList } from './history-view.js';
import { createSettingsView } from './settings-view.js';

const $ = (id) => document.getElementById(id);
const native = new NativeClient();
const messageList = $('messages');
const summaryRange = $('summary-range');
const summaryPhysical = $('summary-physical');
const summaryChapter = $('summary-chapter');
const question = $('question');
const filePicker = $('file-picker');

let book;
let page = 1;
let zoom = 1;
let quote = null;
let noteSelection = null;
let loadVersion = 0;
let bookLoad;
let searchVersion = 0;
let activeJob = null;
let conversation = [];
let replyTo = null;
const chatUpdates = new BroadcastChannel('pdf-reader-chat-updates');
const currentPageOption = $('use-current-page');

async function libraryRequest(request) {
  const reply = await chrome.runtime.sendMessage({ type: 'library-metadata', request });
  if (!reply || reply.error) throw new Error(reply?.error || 'Нет ответа от хранилища истории.');
  return reply.result;
}

function rememberPage(number) {
  const target = book;
  if (!target?.inHistory || target.lastPage === number) return;
  target.lastPage = number;
  const at = performance.timeOrigin + performance.now();
  void libraryRequest({ action: 'libraryPosition', book: target.key, page: number, at }).catch(error => {
    if (book !== target || target.lastPage !== number) return;
    target.lastPage = null;
    showStatus('Не удалось сохранить страницу. ' + error.message);
  });
}

function sourceForQuestion() {
  if (!book) return null;
  if (!currentPageOption.checked) {
    if (replyTo) return replyTo.source;
    if (quote) return quote;
    if (conversation.length) return conversation.at(-1).source;
  }
  return { kind: 'page', id: 'page:' + page, page };
}

function describeSource(source) {
  if (source.kind === 'page') return 'Страница книги · ' + pageText(source.page);
  if (source.kind === 'section') return 'Раздел · ' + source.entry.title;
  if (source.kind === 'quote') return 'Выделение · ' + selectionPages(source.pages);
  return (source.explain ? 'Объяснение' : 'Пересказ') + ' · ' + pageText(source.start) + (source.end === source.start ? '' : ' – ' + pageText(source.end));
}

function displaySource() {
  const source = sourceForQuestion();
  $('question-source').textContent = source
    ? (replyTo && !currentPageOption.checked ? 'Уточнение ответа на «' + replyTo.question.slice(0, 72) + '» · ' : 'Источник вопроса: ') + describeSource(source)
    : '';
  $('current-page-option').hidden = !book || !(quote || conversation.length);
  currentPageOption.disabled = Boolean(activeJob);
}

const actions = $('selection-actions');
const viewer = $('pdf-pages');

function positionActions() {
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !viewer.contains(selection.focusNode)) {
    actions.hidden = true;
    return;
  }
  const range = selection.getRangeAt(0).cloneRange();
  range.collapse(selection.direction === 'backward');
  let rect = range.getBoundingClientRect();
  if (!rect.height) rect = selection.getRangeAt(0).getBoundingClientRect();
  const bounds = viewer.getBoundingClientRect();
  actions.hidden = rect.bottom < bounds.top || rect.top > bounds.bottom ||
    rect.right < bounds.left || rect.left > bounds.right;
  if (actions.hidden) return;
  const left = Math.min(rect.left, bounds.right - actions.offsetWidth - 4);
  const below = rect.bottom + 5;
  const top = below + actions.offsetHeight <= bounds.bottom ? below : rect.top - actions.offsetHeight - 5;
  actions.style.left = Math.max(bounds.left + 4, left) + 'px';
  actions.style.top = Math.max(bounds.top + 4, top) + 'px';
}

actions.addEventListener('mousedown', event => event.preventDefault());
document.addEventListener('pointerdown', event => {
  if (!actions.contains(event.target)) actions.hidden = true;
});
viewer.addEventListener('scroll', () => { if (!actions.hidden) positionActions(); });
window.addEventListener('resize', () => { if (!actions.hidden) positionActions(); });

const reader = new PdfReader($('pdf-pages'), {
  onPageChange: (number) => {
    page = number;
    displayPage();
    rememberPage(number);
  },
  onSelectionChange: (selection) => {
    if (!book || !selection?.text.trim()) {
      actions.hidden = true;
      return;
    }
    positionActions();
    $('selection-context').hidden = true;
    noteSelection = selection;
    if (quote?.text === selection.text.trim() && String(quote.pages) === String(selection.pages) &&
        (quote.kind !== 'quote' || (quote.before === selection.before && quote.after === selection.after))) return;
    currentPageOption.checked = false;
    replyTo = null;
    const source = selectedSection(book, selection) ?? { kind: 'quote', id: crypto.randomUUID() };
    quote = { ...source, text: selection.text.trim(), pages: selection.pages };
    if (source.kind === 'quote') Object.assign(quote, { parts: selection.parts, before: selection.before, after: selection.after });
    displayQuote();
  },
  onError: (_, pageNumber) => showStatus('Не удалось отобразить позицию ' + pageNumber + ' в PDF.'),
});

const notes = createReaderNotes({
  readPage: number => reader.getPageText(number),
  readSectionPage: (number, entry, nextEntry) => reader.getSectionPageText(number, entry, nextEntry),
  showPage,
  onBusyChange: syncControls,
});

function showStatus(text = '') {
  $('document-status').textContent = text;
  $('document-status').hidden = !text;
}

function displayPage() {
  if (!book) return;
  if (document.activeElement !== $('page-number')) $('page-number').value = page;
  $('page-count').textContent = '/ ' + book.pageCount;
  const label = book.labels[page - 1];
  $('printed-label').textContent = label === String(page) ? '' : 'В книге: ' + label;
  $('previous-page').disabled = page <= 1;
  $('next-page').disabled = page >= book.pageCount;
  displaySource();
}

function showPage(number) {
  if (!book || !Number.isInteger(number) || number < 1 || number > book.pageCount) return;
  page = number;
  $('page-number').value = number;
  reader.showPage(number);
  displayPage();
}

function setZoom(scale) {
  zoom = Math.max(.5, Math.min(2.5, Math.round(scale * 100) / 100));
  $('zoom-reset').textContent = Math.round(zoom * 100) + '%';
  $('zoom-out').disabled = zoom <= .5;
  $('zoom-in').disabled = zoom >= 2.5;
  reader.setZoom(zoom);
}

function setPopover(name) {
  for (const item of ['outline', 'highlights', 'search']) {
    $(item + '-panel').hidden = item !== name;
    $('toggle-' + item).setAttribute('aria-expanded', String(item === name));
  }
  if (name === 'outline') $('outline-results').querySelector('button')?.focus();
  if (name === 'search') $('search-query').focus();
  if (name === 'highlights') {
    $('highlights-query').focus();
    void loadHighlights();
  }
}

function documentResult(text, position, heading = null) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', () => {
    if (heading) void reader.showHeading(heading);
    else showPage(position);
    setPopover(null);
    $('pdf-pages').focus({ preventScroll: true });
  });
  return button;
}

let highlights = [];
async function loadHighlights() {
  const target = book;
  highlights = [];
  $('highlights-results').replaceChildren();
  $('highlights-status').textContent = 'Собираю Highlights…';
  try {
    const found = await reader.getHighlights();
    if (book !== target) return;
    highlights = found;
    displayHighlights();
  } catch {
    if (book === target) $('highlights-status').textContent = 'Не удалось прочитать Highlights.';
  }
}

function displayHighlights() {
  const normal = text => text.replace(/\s+/g, ' ').trim().toLocaleLowerCase('ru');
  const query = normal($('highlights-query').value);
  const found = highlights.filter(({ text, note }) => normal(text + ' ' + note).includes(query));
  $('highlights-status').textContent = !highlights.length ? 'В этой книге пока нет Highlights.'
    : query ? 'Найдено: ' + found.length + ' из ' + highlights.length : 'Всего: ' + highlights.length;
  $('highlights-results').replaceChildren(...found.map(item => documentResult(
    pageText(item.page) + ' · ' + (item.text || 'Без текста') + (item.note ? ' · Заметка: ' + item.note : ''),
    item.page, item,
  )));
}

function pageText(position) {
  const label = book.labels[position - 1];
  return 'стр. ' + label + (label !== String(position) || book.duplicateLabels.has(label) ? ' (PDF ' + position + ')' : '');
}

function selectionPages(pages) {
  if (pages.length < 3) return pages.map(pageText).join(', ');
  if (pages.at(-1) - pages[0] === pages.length - 1) return pageText(pages[0]) + ' – ' + pageText(pages.at(-1));
  return pages.slice(0, 2).map(pageText).join(', ') + ' и ещё ' + (pages.length - 2);
}

function displayBook() {
  $('document-toolbar').hidden = !book;
  $('file-name').hidden = !book;
  $('file-name').textContent = book?.name ?? '';
  $('toggle-outline').disabled = !book?.outline.length;
  $('outline-results').replaceChildren();
  $('search-results').replaceChildren();
  $('search-status').hidden = true;
  $('search-query').value = '';
  $('highlights-query').value = '';
  $('highlights-file').textContent = '';
  summaryChapter.replaceChildren(new Option('Выбрать диапазон вручную', ''));
  $('summary-chapter-field').hidden = !book?.outline.length;
  summaryRange.value = '';
  summaryPhysical.checked = false;

  for (const [index, entry] of (book?.outline ?? []).entries()) {
    const label = entry.title + ' · ' + pageText(entry.page);
    const button = documentResult(label, entry.page, entry);
    button.style.paddingInlineStart = 10 + Math.min(6, entry.level) * 12 + 'px';
    $('outline-results').append(button);
    summaryChapter.add(new Option('  '.repeat(Math.min(6, entry.level)) + label, String(index)));
  }

  displayPage();
  displayQuote();
  syncControls();
  if ($('summary-panel').open) defaultSummaryRange();
}

function displayQuote() {
  $('selection-context').hidden = true;
  $('selection-text').textContent = quote?.text ?? '';
  $('selection-pages').textContent = quote?.kind === 'section'
    ? 'Раздел целиком · ' + pageText(quote.start) + (quote.end === quote.start ? '' : ' – ' + pageText(quote.end))
    : quote ? 'Выделение · ' + selectionPages(quote.pages) : '';
  syncControls();
}

function rangeInForm() {
  return pageRange(summaryRange.value, book.labels, summaryPhysical.checked);
}

function updateRangePreview() {
  const preview = $('summary-range-status');
  summaryRange.placeholder = summaryPhysical.checked ? 'Например, 129–134' : 'Например, 120–125';
  preview.textContent = '';
  if (!book || !summaryRange.value.trim()) return false;
  try {
    const { start, end } = rangeInForm();
    const positions = start === end ? String(start) : start + '–' + end;
    const firstLabel = book.labels[start - 1];
    const lastLabel = book.labels[end - 1];
    const printed = start === end ? firstLabel : firstLabel + '–' + lastLabel;
    preview.textContent = 'В книге: ' + printed + ' · PDF ' + positions;
    return true;
  } catch (error) {
    preview.textContent = error.message;
    return false;
  }
}

function defaultSummaryRange() {
  if (!book || summaryRange.value) return;
  const label = book.labels[page - 1];
  summaryPhysical.checked = book.duplicateLabels.has(label);
  summaryRange.value = summaryPhysical.checked ? String(page) : label;
  syncControls();
}

function syncControls() {
  const ready = Boolean(book) && !activeJob;
  const validRange = updateRangePreview();
  $('summary-panel').querySelector('summary').setAttribute('aria-disabled', String(!book));
  summaryRange.disabled = !ready;
  summaryPhysical.disabled = !ready;
  summaryChapter.disabled = !ready;
  $('summarize').disabled = !ready || !validRange;
  $('explain-range').disabled = !ready || !validRange;
  $('explain').disabled = !ready || !quote;
  // A new version of the book stops the current answer.
  $('sync-highlights').disabled = !ready;
  $('add-note').disabled = !book || !quote || notes.busy;
  question.disabled = !ready;
  $('send-question').disabled = !ready || !question.value.trim();
  displaySource();
  $('stop').hidden = !activeJob;
  $('clear-chat').hidden = messageList.querySelector('.message') === null;
  $('job-status').textContent = activeJob?.status ?? '';
  for (const retry of messageList.querySelectorAll('.retry, .follow-up')) retry.disabled = !ready;
}

function resetTranscript() {
  activeJob?.controller.abort();
  activeJob = null;
  for (const message of messageList.querySelectorAll('.message')) message.remove();
  conversation = [];
  replyTo = null;
  currentPageOption.checked = false;
  $('chat-empty').hidden = false;
  question.value = '';
  syncControls();
}

async function openDocument(name, read, { pageHint, historyRecord, apple, notice = '' } = {}) {
  const version = ++loadVersion;
  bookLoad?.abort();
  bookLoad = new AbortController();
  searchVersion += 1;
  setPopover(null);
  actions.hidden = true;
  book = undefined;
  $('highlight').hidden = true;
  quote = null;
  noteSelection = null;
  notes.setBook(null);
  page = 1;
  resetTranscript();
  currentPageOption.checked = false;
  storageNotice('');
  displayBook();
  $('empty-document').hidden = true;
  $('pdf-pages').hidden = true;
  showStatus('Открываю PDF…');
  await reader.close();
  if (version !== loadVersion) return;
  setZoom(1);
  try {
    const source = await read();
    const data = source instanceof Blob ? await source.arrayBuffer() : source;
    if (version !== loadVersion) return;
    $('pdf-pages').hidden = false;
    // PDF.js transfers the buffer to its worker. Hash it before opening.
    const fileHash = await bookKey(data);
    if (version !== loadVersion) return;
    if (historyRecord && !apple && fileHash !== historyRecord.book) throw new Error('Сохранённая копия изменилась. Выберите исходный файл.');
    const result = await reader.open(new Uint8Array(data));
    if (version !== loadVersion) return;
    const key = apple ? await linkAppleBook(apple, fileHash, result.pageCount) : fileHash;
    if (version !== loadVersion) return;
    let visit;
    let historyError = notice;
    try {
      // Keep the first version of an Apple Books file as the copy of the original.
      if (!historyRecord && key === fileHash) {
        showStatus('Сохраняю книгу в историю…');
        await cacheBook(key, source, bookLoad.signal);
      }
      if (version !== loadVersion) return;
      visit = await libraryRequest({ action: 'libraryVisit', book: key, name, pageCount: result.pageCount });
    } catch (error) {
      historyError = 'Не удалось сохранить книгу в истории. ' + error.message;
    }
    if (version !== loadVersion) return;
    let saved = { generation: null, turns: [] };
    try {
      saved = await readChat(key);
    } catch {
      if (version === loadVersion) storageNotice('История недоступна. Чат работает в этой вкладке.');
    }
    if (version !== loadVersion) return;
    const seen = new Set();
    const duplicateLabels = new Set();
    for (const label of result.labels) {
      if (seen.has(label)) duplicateLabels.add(label);
      seen.add(label);
    }
    book = { ...result, name, key, generation: saved.generation, duplicateLabels, inHistory: Boolean(visit), lastPage: visit?.page,
      apple: apple && { name: apple, fileHash } };
    $('highlight').hidden = !apple;
    notes.setBook(book);
    mergeTurns(saved.turns);
    messageList.scrollTop = messageList.scrollHeight;
    const resumePage = Math.min(book.pageCount, Math.max(1, pageHint ?? visit?.page ?? historyRecord?.page ?? 1));
    showPage(resumePage);
    rememberPage(resumePage);
    displayBook();
    showStatus(historyError);
    const opened = book;
    highlightSaves = highlightSaves.then(() => exportHighlights(opened));
    document.title = name + ' · Помощник для PDF';
    return true;
  } catch (error) {
    if (version !== loadVersion) return;
    $('pdf-pages').hidden = true;
    $('empty-document').hidden = false;
    document.title = 'Помощник для PDF';
    showStatus('Не удалось открыть PDF. ' + error.message);
    if (historyRecord) throw error;
    return false;
  }
}

async function openAppleBook(name, signal, options) {
  const version = loadVersion;
  const data = await loadAppleBook(name, signal);
  if (signal?.aborted || version !== loadVersion) return false;
  // PDF.js takes the buffer. The Blob keeps the bytes for the copy of the original.
  return openDocument(name, () => new Blob([data]), { ...options, apple: name });
}

async function openRecord(record, signal, pageHint) {
  const version = loadVersion;
  let notice;
  if (record.apple) {
    try {
      return await openAppleBook(record.apple, signal, { pageHint });
    } catch (error) {
      if (signal?.aborted) return false;
      notice = 'Открыта сохранённая копия без новых Highlights. ' + error.message;
    }
  }
  const data = await loadBook(record.book, signal);
  if (signal?.aborted || (!notice && version !== loadVersion)) return false;
  return openDocument(record.name, () => data, { historyRecord: record, pageHint, notice });
}

let highlightSaves = Promise.resolve();
let highlightFailed = false;
function highlight() {
  const target = book;
  const change = target?.apple && reader.highlightSelection();
  if (!change) return;
  highlightSaves = highlightSaves.then(async () => {
    if (book !== target) throw new Error('Книга закрыта до сохранения.');
    const data = await reader.saveDocument();
    const hash = await bookKey(data);
    await saveAppleBook(target.apple.name, target.apple.fileHash, hash, data.buffer);
    target.apple.fileHash = hash;
    if (highlightFailed && book === target) showStatus();
    highlightFailed = false;
  }).catch(async error => {
    change.undo();
    highlightFailed = true;
    if (error.message !== 'BOOK_CHANGED') {
      showStatus('Не удалось сохранить Highlight. ' + error.message);
      return;
    }
    if (book !== target) return;
    await openAppleBook(target.apple.name, undefined, {
      pageHint: page, notice: 'Книга изменилась в другой программе или на другом устройстве. Открыта новая версия. Выделите фразу ещё раз.',
    });
  }).catch(error => showStatus('Не удалось заново открыть книгу. ' + error.message))
    .then(() => exportHighlights(target));
}

// Write the marks of the open book to a text file for agents.
async function exportHighlights(target) {
  if (book !== target || !target.inHistory) return;
  try {
    const found = await reader.getHighlights();
    if (book !== target) return;
    const path = await writeHighlights({
      book: target.key, name: target.name, apple: Boolean(target.apple),
      highlights: found.map(({ page: position, text, note }) => ({ page: pageText(position), text, note })),
    });
    if (book === target) $('highlights-file').textContent = path ? 'Файл для агента: ' + path : '';
  } catch (error) {
    if (book === target) $('highlights-file').textContent = 'Не удалось записать файл для агента. ' + error.message;
  }
}

// Get the marks that another device added to the open Apple Books file.
function syncHighlights() {
  const target = book;
  if (!target) return;
  $('highlights-file').textContent = 'Синхронизирую…';
  highlightSaves = highlightSaves.then(async () => {
    if (book !== target) return;
    if (target.apple) {
      const data = await loadAppleBook(target.apple.name);
      const changed = await bookKey(data) !== target.apple.fileHash;
      if (book !== target) return;
      if (changed) {
        if (activeJob || notes.busy || notes.hasDrafts) {
          $('highlights-file').textContent = 'В книге есть изменения. Дождитесь ответа, сохраните заметку и повторите.';
          return;
        }
        const scale = zoom;
        const draft = question.value;
        if (!await openDocument(target.name, () => new Blob([data]), { apple: target.apple.name, pageHint: page })) return;
        setZoom(scale);
        question.value = draft;
        syncControls();
        setPopover('highlights');
        return;
      }
    }
    await exportHighlights(target);
    if (book === target) await loadHighlights();
  }).catch(error => {
    if (book === target) $('highlights-file').textContent = 'Не удалось синхронизировать. ' + error.message;
  });
}

function openFile(file) {
  if (file) void openDocument(file.name, () => file);
}

function renderAnswer(body, text, containsPage) {
  body.replaceChildren();
  let offset = 0;
  for (const match of text.matchAll(/\[p:(\d+)\]/g)) {
    const number = Number(match[1]);
    body.append(text.slice(offset, match.index));
    if (number >= 1 && number <= book.pageCount && containsPage(number)) {
      const link = document.createElement('a');
      link.setAttribute('href', '#page=' + number);
      link.textContent = '[' + pageText(number) + ']';
      link.addEventListener('click', (event) => {
        event.preventDefault();
        showPage(number);
      });
      body.append(link);
    }
    offset = match.index + match[0].length;
  }
  body.append(text.slice(offset));
}

function addMessage(author, text = '', after = null) {
  const element = document.createElement('article');
  const title = document.createElement('h3');
  const body = document.createElement('div');
  element.className = 'message message-' + author;
  title.textContent = author === 'user' ? 'Вы' : 'Помощник';
  body.className = 'message-body';
  body.textContent = text;
  element.append(title, body);
  if (after) after.after(element);
  else messageList.append(element);
  $('chat-empty').hidden = true;
  return { element, title, body };
}

function startJob(label, source, execute) {
  if (!book || activeJob) return;
  const job = {
    controller: new AbortController(),
    status: 'Готовлю запрос…',
  };
  const original = addQuestion(label, source);
  const originalBook = book;
  if (source !== quote && source.kind !== 'quote' && quote) {
    quote = null;
    document.getSelection()?.removeAllRanges();
    displayQuote();
  }
  const response = addMessage('assistant', '', original);
  activeJob = job;
  syncControls();
  if (messageList.scrollHeight > messageList.clientHeight) {
    response.element.classList.add('reading-space');
  }
  messageList.scrollTop = messageList.scrollHeight;
  const setStatus = (status) => {
    if (activeJob !== job) return;
    job.status = status;
    $('job-status').textContent = status;
  };
  const signal = job.controller.signal;
  const request = (prompt, onDelta, { synthesis } = {}) => native.run(prompt, { signal, onDelta, synthesis });
  const streamingText = document.createTextNode('');
  response.body.append(streamingText);
  const onDelta = (delta) => {
    if (activeJob !== job) return;
    streamingText.appendData(delta);
    response.title.textContent = providerName(native.provider);
    setStatus(providerName(native.provider) + ' отвечает…');
  };

  void (async () => {
    try {
      const result = await execute({ signal, request, setStatus, onDelta });
      if (activeJob !== job) return;
      const turn = {
        id: crypto.randomUUID(), time: Date.now(), question: label, answer: result.answer, provider: native.provider,
        source: result.source ?? source, citedPages: result.citedPages, missing: result.missing ?? [],
      };
      finishMessage(response, turn);
      conversation.push(turn);
      replyTo = null;
      currentPageOption.checked = false;
      if (originalBook.generation !== null) {
        try {
          const saved = await appendTurn(originalBook.key, originalBook.generation, turn);
          if (saved) chatUpdates.postMessage(originalBook.key);
          else if (book === originalBook) await syncStoredChat(originalBook);
        } catch {
          if (book === originalBook) storageNotice('Не удалось сохранить ответ. Он доступен в этой вкладке.');
        }
      }
    } catch (error) {
      if (activeJob !== job) return;
      const stopped = signal.aborted || error.name === 'AbortError';
      const note = document.createElement('p');
      note.className = stopped ? 'message-note' : 'message-note message-error';
      note.textContent = stopped ? 'Запрос остановлен.' : error.message;
      const retry = document.createElement('button');
      retry.className = 'retry';
      retry.type = 'button';
      retry.textContent = 'Повторить';
      retry.addEventListener('click', () => {
        response.element.remove();
        original.remove();
        startJob(label, source, execute);
      });
      response.element.append(note, retry);
    } finally {
      if (activeJob === job) {
        activeJob = null;
        syncControls();
      }
    }
  })();
}

function addQuestion(label, source) {
  const { element, body } = addMessage('user', label);
  const badge = document.createElement('p');
  badge.className = 'message-source';
  badge.textContent = describeSource(source);
  body.before(badge);
  return element;
}

function finishMessage(response, turn) {
  const follow = document.createElement('button');
  follow.className = 'follow-up';
  follow.type = 'button';
  follow.textContent = 'Уточнить ответ';
  follow.addEventListener('click', () => {
    replyTo = turn;
    quote = null;
    document.getSelection()?.removeAllRanges();
    currentPageOption.checked = false;
    displayQuote();
    question.focus();
  });
  response.title.textContent = providerName(turn.provider);
  renderAnswer(response.body, turn.answer, number => turn.citedPages.includes(number));
  if (turn.missing.length) {
    const note = document.createElement('p');
    note.className = 'message-note';
    const skipped = turn.missing.slice(0, 12).map(pageText).join(', ');
    note.textContent = 'Текст не извлечён: ' + skipped +
      (turn.missing.length > 12 ? ' и ещё ' + (turn.missing.length - 12) + ' стр.' : '');
    response.element.append(note);
  }
  response.element.append(follow);
}

function mergeTurns(saved) {
  const known = new Set(conversation.map(turn => turn.id));
  for (const turn of saved) {
    if (known.has(turn.id)) continue;
    addQuestion(turn.question, turn.source);
    finishMessage(addMessage('assistant'), turn);
    conversation.push(turn);
  }
  conversation.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
}

function storageNotice(text) {
  $('chat-storage-status').hidden = !text;
  $('chat-storage-status').textContent = text;
}

async function syncStoredChat(target) {
  if (!target) return;
  try {
    const saved = await readChat(target.key);
    if (book !== target || (target.generation !== null && saved.generation < target.generation)) return;
    if (saved.generation !== target.generation) {
      resetTranscript();
      target.generation = saved.generation;
    }
    mergeTurns(saved.turns);
    syncControls();
  } catch {
    if (book === target) storageNotice('Не удалось обновить историю из локального хранилища.');
  }
}
chatUpdates.onmessage = event => {
  if (book?.key === event.data) void syncStoredChat(book);
};

async function clearChat() {
  const target = book;
  if (!target || !confirm('Удалить переписку по книге «' + target.name + '» из этого браузера?')) return;
  activeJob?.controller.abort();
  try {
    const generation = await eraseChat(target.key);
    chatUpdates.postMessage(target.key);
    if (book !== target) return;
    target.generation = generation;
    storageNotice('');
    resetTranscript();
  } catch {
    if (book === target) storageNotice('Не удалось удалить сохранённую переписку. Повторите очистку.');
  }
}

function ask({ text, explain = false }) {
  const source = explain ? quote : sourceForQuestion();
  const section = source.kind === 'section';
  const label = explain ? (section ? 'Объясни раздел «' + source.entry.title + '»' : 'Объясни выделенный фрагмент') : text;
  const thread = !explain && !currentPageOption.checked && replyTo ? conversation.slice(0, conversation.indexOf(replyTo) + 1) : conversation;
  const history = chatHistory(source, thread);
  runChat(label, source, { question: label, explain, history, selection: source.text });
}

$('open-file').addEventListener('click', () => $('open-panel').showModal());
$('close-open').addEventListener('click', () => $('open-panel').close());
$('choose-file').addEventListener('click', () => {
  $('open-panel').close();
  filePicker.click();
});
// Apple Books exists only on macOS.
$('open-apple').hidden = $('empty-open-apple').hidden = !navigator.userAgent.includes('Macintosh');
$('open-apple').addEventListener('click', () => $('open-panel').close());
$('empty-open-apple').addEventListener('click', () => $('open-apple').click());
$('empty-open-file').addEventListener('click', () => filePicker.click());
filePicker.addEventListener('change', () => {
  openFile(filePicker.files[0]);
  filePicker.value = '';
});

const documentPane = document.querySelector('.document-pane');
documentPane.addEventListener('dragover', (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  documentPane.classList.add('dragging');
});
documentPane.addEventListener('dragleave', (event) => {
  if (!documentPane.contains(event.relatedTarget)) documentPane.classList.remove('dragging');
});
documentPane.addEventListener('drop', (event) => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  documentPane.classList.remove('dragging');
  openFile(event.dataTransfer.files[0]);
});

$('previous-page').addEventListener('click', () => showPage(page - 1));
$('next-page').addEventListener('click', () => showPage(page + 1));
$('page-form').addEventListener('submit', (event) => {
  event.preventDefault();
  showPage(Number($('page-number').value));
  $('page-number').value = page;
});
$('page-number').addEventListener('blur', () => { $('page-number').value = page; });
$('zoom-out').addEventListener('click', () => setZoom(zoom - .25));
$('zoom-in').addEventListener('click', () => setZoom(zoom + .25));
$('zoom-reset').addEventListener('click', () => setZoom(1));
for (const name of ['search', 'highlights', 'outline']) {
  $('toggle-' + name).addEventListener('click', () => setPopover($(name + '-panel').hidden ? name : null));
}
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('.document-popover, .document-tools') &&
      document.querySelector('.document-popover:not([hidden])')) setPopover(null);
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    actions.hidden = true;
    const opened = ['search', 'highlights', 'outline'].find(name => !$(name + '-panel').hidden);
    if (opened) {
      setPopover(null);
      $('toggle-' + opened).focus();
    }
  }
  if (book && $('notes-panel').hidden && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    if ($('show-document').getClientRects().length) $('show-document').click();
    setPopover('search');
  }
});

$('highlights-query').addEventListener('input', displayHighlights);
$('sync-highlights').addEventListener('click', syncHighlights);
$('search-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const query = $('search-query').value.trim();
  if (!book || !query) return;
  const version = ++searchVersion;
  const status = $('search-status');
  status.hidden = false;
  status.textContent = 'Ищу по тексту PDF…';
  $('search-results').replaceChildren();
  try {
    const results = await reader.search(query);
    if (version !== searchVersion) return;
    status.textContent = results.length === 60 ? 'Первые 60 страниц с совпадениями.' : 'Страниц с совпадениями: ' + results.length;
    $('search-results').append(...results.map(({ page: position, text }) =>
      documentResult(pageText(position) + ' · ' + text, position),
    ));
  } catch {
    if (version === searchVersion) status.textContent = 'Не удалось завершить поиск.';
  }
});

$('clear-selection').addEventListener('click', () => {
  document.getSelection()?.removeAllRanges();
  quote = null;
  currentPageOption.checked = true;
  displayQuote();
});
$('explain').addEventListener('click', () => {
  actions.hidden = true;
  openChat();
  document.getSelection()?.removeAllRanges();
  ask({ explain: true });
});
$('add-note').addEventListener('click', () => {
  actions.hidden = true;
  document.getSelection()?.removeAllRanges();
  notes.add(noteSelection);
});
$('highlight').addEventListener('click', () => {
  actions.hidden = true;
  highlight();
  document.getSelection()?.removeAllRanges();
});
currentPageOption.addEventListener('change', displaySource);
question.addEventListener('input', syncControls);
submitOnEnter(question, $('send-question'));
$('clear-chat').addEventListener('click', clearChat);
$('stop').addEventListener('click', () => activeJob?.controller.abort());
$('question-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = question.value.trim();
  if (!book || activeJob || !text) return;
  question.value = '';
  ask({ text });
});

$('summary-panel').addEventListener('toggle', defaultSummaryRange);
summaryRange.addEventListener('input', syncControls);
summaryPhysical.addEventListener('change', syncControls);
summaryChapter.addEventListener('change', () => {
  if (!book || summaryChapter.value === '') return;
  const { start, end } = outlineRange(book.outline, Number(summaryChapter.value), book.pageCount);
  summaryPhysical.checked = true;
  summaryRange.value = start === end ? String(start) : start + '–' + end;
  syncControls();
});
$('summary-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!book || activeJob || !updateRangePreview()) return;
  const { start, end } = rangeInForm();
  const selectedChapter = summaryChapter.value === '' ? null : outlineRange(book.outline, Number(summaryChapter.value), book.pageCount);
  const picked = selectedChapter && start === selectedChapter.start && end === selectedChapter.end
    ? sectionSource(book, Number(summaryChapter.value)) : null;
  const span = start === end ? pageText(start) : pageText(start) + ' – ' + pageText(end);
  const explain = event.submitter === $('explain-range');
  const label = (explain ? 'Объясни' : 'Короткий пересказ') + ' · ' + (picked ? picked.entry.title + ' · ' : '') + span;
  const source = { ...picked, kind: 'summary', id: crypto.randomUUID(), start, end, explain };
  runChat(label, source, explain ? { question: label, explain, history: [] } : undefined);
});

function runChat(label, source, discussion) {
  const { entry, nextEntry } = source;
  const { labels, outline } = book;
  startJob(label, source, async ({ signal, request, setStatus, onDelta }) => {
    const text = source.kind === 'page' ? (await reader.getPageText(source.page)).trim() : undefined;
    const context = source.kind === 'quote' ? await selectionContext(source, book, page => reader.getPageText(page), signal) : [];
    signal.throwIfAborted();
    const range = chatRange(source, text);
    if (!range) {
      const parts = source.kind === 'quote' ? source.parts : [{ page: source.page, text }];
      if (!parts.some(part => part.text)) {
        throw new Error('На этой странице нет извлекаемого текста. Выберите страницу с текстом или откройте PDF после распознавания текста.');
      }
      const pages = parts.map(part => ({ ...part, label: labels[part.page - 1] }));
      const prompt = questionPrompt({ ...discussion, source: { kind: source.kind, context, pages } });
      setStatus('Жду ответ…');
      const synthesis = needsSynthesis(pages.filter(part => part.text).length);
      const answer = groundedNote(await request(prompt, onDelta, { synthesis }), [...pages, ...context]);
      return { answer: answer.text, citedPages: answer.pages };
    }

    const { start, end, fragments } = range;
    const result = await summarizeRange({
      context, outline,
      start, end, labels, title: entry?.title, signal, discussion,
      readPage(number) {
        if (fragments) return fragments.get(number) ?? '';
        if (source.kind === 'page') return text;
        return entry ? reader.getSectionPageText(number, entry, nextEntry) : reader.getPageText(number);
      },
      run: request, onStatus: setStatus, onDelta,
    });
    if (source.kind !== 'summary' || source.summary) return result;
    return { ...result, source: { ...source, summary: result.answer, citedPages: result.citedPages } };
  });
}

displayBook();
createSettingsView();
createBookList('history', {
  list: () => libraryRequest({ action: 'libraryList' }),
  open: openRecord,
  detail: record => 'Страница ' + record.page + ' из ' + record.pageCount,
  empty: 'Здесь появятся книги, которые вы откроете.',
  failure: 'Не удалось загрузить историю.',
});
createBookList('apple', {
  list: async () => (await listAppleBooks()).map(name => ({ name })),
  open: ({ name }, signal) => openAppleBook(name, signal),
  detail: () => 'PDF',
  empty: 'В Apple Books нет PDF.',
  failure: 'Не удалось открыть список Apple Books.',
});
const startParams = new URLSearchParams(location.hash.slice(1));
const startFile = startParams.get('file');
$('update-app').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const tabs = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
    const notices = [];
    if (tabs.length > 1) notices.push('Chrome закроет другие вкладки этого расширения. Снова откроется текущая читалка.');
    if (notes.hasDrafts || question.value.trim()) notices.push('Несохранённые правки и неотправленные вопросы будут потеряны.');
    if (activeJob || notes.busy) notices.push('Текущий запрос будет прерван.');
    if (book && !book.inHistory) notices.push('После обновления потребуется снова выбрать файл книги.');
    if (notices.length && !window.confirm(notices.join('\n') + '\nОбновить приложение?')) return;
    const resume = book?.inHistory ? { book: book.key, name: book.name, page: String(page), ...(book.apple && { apple: book.apple.name }) } : {};
    if (document.body.classList.contains('show-notes')) resume.pane = 'notes';
    if (document.body.classList.contains('show-assistant')) resume.pane = 'chat';
    await chrome.storage.local.set({ reopenAfterUpdate: resume });
    chrome.runtime.reload();
  } catch (error) {
    window.alert('Не удалось обновить приложение. ' + error.message);
  } finally {
    button.disabled = false;
  }
});

if (startParams.has('book') || startParams.has('pane')) {
  history.replaceState(null, '', location.pathname);
  const key = startParams.get('book');
  const pane = startParams.get('pane');
  async function restoreReader() {
    if (key && /^[a-f0-9]{64}$/.test(key)) {
      const record = { book: key, name: startParams.get('name') || 'PDF', page: Number(startParams.get('page')) || 1,
        apple: startParams.get('apple') };
      if (!await openRecord(record, undefined, record.page)) return;
    }
    if (pane === 'notes') openNotes();
    if (pane === 'chat') openChat();
  }
  void restoreReader().catch(error => showStatus('Не удалось восстановить книгу. ' + error.message));
}
if (startFile?.startsWith('file:')) {
  history.replaceState(null, '', location.pathname);
  try {
    const url = new URL(startFile);
    const name = decodeURIComponent(url.pathname.split('/').pop());
    const requestedPage = Number(new URLSearchParams(url.hash.slice(1)).get('page'));
    const pageHint = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : undefined;
    void openDocument(name, async () => {
      try {
        const response = await fetch(url);
        if (response.ok) return response.blob();
      } catch {
        // Fall through to the system picker hint.
      }
      throw new Error('Выберите файл вручную или включите доступ к URL файлов в настройках расширения Chrome.');
    }, { pageHint });
  } catch {
    showStatus('Выберите PDF вручную.');
  }
}
