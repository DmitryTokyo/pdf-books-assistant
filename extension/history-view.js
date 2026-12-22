import { openBook } from './reader-layout.js';

const $ = id => document.getElementById(id);

// The history and Apple Books are the same dialog with different books.
export function createBookList(id, { list, open, detail, empty, failure }) {
  const panel = $(id + '-panel');
  const books = $(id + '-list');
  const status = $(id + '-status');
  const retry = $('retry-' + id);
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
      if (result === false) throw new Error('Не удалось открыть книгу.');
      panel.close();
      openBook();
      $('pdf-pages').focus({ preventScroll: true });
    } catch (error) {
      if (current !== generation || !panel.open) return;
      status.textContent = error.message || 'Не удалось открыть книгу.';
      for (const button of books.querySelectorAll('button')) button.disabled = false;
    }
  }

  function bookRow(record) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const name = document.createElement('span');
    const position = document.createElement('small');
    button.type = 'button';
    name.textContent = record.name;
    position.textContent = detail(record);
    button.append(name, position);
    button.addEventListener('click', () => void choose(record));
    item.append(button);
    return item;
  }

  async function refresh() {
    const current = ++generation;
    books.replaceChildren();
    retry.hidden = true;
    status.textContent = 'Загружаю список…';
    try {
      const records = await list();
      if (current !== generation || !panel.open) return;
      books.replaceChildren(...records.map(bookRow));
      status.textContent = records.length ? '' : empty;
    } catch (error) {
      if (current !== generation || !panel.open) return;
      status.textContent = failure + ' ' + error.message;
      retry.hidden = false;
    }
  }

  $('open-' + id).addEventListener('click', () => {
    panel.showModal();
    void refresh();
  });
  retry.addEventListener('click', refresh);
  panel.addEventListener('close', () => opening?.abort());
  $('close-' + id).addEventListener('click', () => panel.close());
}
