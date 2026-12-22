import { openBook } from './reader-layout.js';

const $ = id => document.getElementById(id);

export function createHistoryView({ list, open }) {
  const panel = $('history-panel');
  const books = $('history-list');
  const status = $('history-status');
  const retry = $('retry-history');
  let generation = 0;
  let opening;

  async function choose(record) {
    const current = ++generation;
    opening = new AbortController();
    for (const button of books.querySelectorAll('button')) button.disabled = true;
    status.textContent = 'Открываю «' + record.name + '»…';
    try {
      const result = await open(record, opening.signal);
      if (current !== generation || !panel.open) return;
      if (result === false) throw new Error('Не удалось открыть сохранённую книгу.');
      panel.close();
      openBook();
      $('pdf-pages').focus({ preventScroll: true });
    } catch (error) {
      if (current !== generation || !panel.open) return;
      status.textContent = error.message || 'Не удалось открыть сохранённую книгу.';
      for (const button of books.querySelectorAll('button')) button.disabled = false;
    }
  }

  function bookRow(record) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const name = document.createElement('span');
    const position = document.createElement('small');
    button.type = 'button';
    button.dataset.book = record.book;
    name.textContent = record.name;
    position.textContent = 'Страница ' + record.page + ' из ' + record.pageCount;
    button.append(name, position);
    button.addEventListener('click', () => void choose(record));
    item.append(button);
    return item;
  }

  async function refresh() {
    const current = ++generation;
    books.replaceChildren();
    retry.hidden = true;
    status.textContent = 'Загружаю историю…';
    try {
      const records = await list();
      if (current !== generation || !panel.open) return;
      books.replaceChildren(...records.map(bookRow));
      status.textContent = records.length ? '' : 'Здесь появятся книги, которые вы откроете.';
    } catch (error) {
      if (current !== generation || !panel.open) return;
      status.textContent = 'Не удалось загрузить историю. ' + error.message;
      retry.hidden = false;
    }
  }

  $('open-history').addEventListener('click', () => {
    panel.showModal();
    void refresh();
  });
  retry.addEventListener('click', refresh);
  panel.addEventListener('close', () => opening?.abort());
  $('close-history').addEventListener('click', () => panel.close());
}
