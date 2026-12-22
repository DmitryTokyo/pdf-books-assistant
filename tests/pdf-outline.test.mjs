import assert from 'node:assert/strict';
import test from 'node:test';
import { readOutline } from '../extension/pdf-outline.js';
import { matchHeading } from '../extension/heading-match.js';
import { nextSection } from '../extension/document-context.js';
import { readSectionBoundary } from '../extension/pdf-section-text.js';

function line(str, y, height = 16) {
  return { str, transform: [1, 0, 0, 1, 40, y], height, hasEOL: true };
}

function fakeBook(bookmarks, pages) {
  return {
    numPages: pages.length,
    getOutline: async () => bookmarks.map(([title, page, y]) => ({
      title, dest: [page - 1, { name: 'XYZ' }, 40, y, null],
    })),
    getPage: async number => ({ getTextContent: async () => ({ items: pages[number - 1] }) }),
  };
}

test('finds full headings across a page break and separates a group of identical PDF bookmarks', async () => {
  const book = fakeBook([
    ['Как читать эту книгу', 1, 400], ['Благодарности', 1, 400],
    ['Следующая глава', 5, 200], ['Эпилог', 5, 100],
  ], [
    [line('Оглавление', 680), line('Благодарности . . . 4', 400)],
    [line('Как читать', 550), line('эту книгу', 528)],
    [line('Наши благодарности читателям', 450)],
    [line('Благодарности', 360)], [line('Следующая глава', 200)], [line('Эпилог', 650)],
  ]);
  const entries = await readOutline(book);
  assert.deepEqual(entries.map(entry => entry.page), [2, 4, 5, 6]);
  assert.deepEqual(entries[1].point, { x: 40, y: 376 });
});

test('retains original PDF position if matching headings are ambiguous or the text is unavailable', async () => {
  const book = fakeBook([['Повтор', 1, 610], ['Скан', 2, 350]], [
    [line('Повтор', 740)], [line('Повтор', 740)], [],
  ]);
  const entries = await readOutline(book);
  assert.deepEqual(entries.map(({ page, point }) => [page, point.y]), [[1, 610], [2, 350]]);
});

test('includes unbookmarked numbered subheadings and ends the selected section at its sibling', async () => {
  const title = '4.3.1.1 Полив рассады в открытом грунте';
  const book = fakeBook([['4.3.1 Полив рассады', 1, 600], ['4.3.2 Удобрения', 2, 150]], [
    [line('4.3.1 Полив рассады', 600), line(title, 450), line('Начало объяснения', 410, 11)],
    [line('Конец объяснения', 600, 11), line('4.3.1.2 Полив в теплице', 480), line('4.3.2 Удобрения', 150)],
  ]);
  const outline = await readOutline(book);
  const entry = matchHeading({ text: title, pages: [1] }, outline);
  const next = nextSection(outline, outline.indexOf(entry));
  assert.equal(next.title, '4.3.1.2 Полив в теплице');
  assert.equal(entry.level, outline[0].level + 1);
  assert.equal(outline.at(-1).bookmarkIndex, 1);
  const excerpts = [];
  for (const number of [1, 2]) {
    const page = await book.getPage(number);
    page.getViewport = () => ({});
    excerpts.push(await readSectionBoundary(page, number === 1 ? entry : null, number === 2 ? next : null));
  }
  assert.deepEqual(excerpts, [title + '\nНачало объяснения', 'Конец объяснения']);
});
