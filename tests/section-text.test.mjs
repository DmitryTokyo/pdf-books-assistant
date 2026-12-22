import assert from 'node:assert/strict';
import test from 'node:test';
import { readSectionBoundary } from '../extension/pdf-section-text.js';
import { readOutline } from '../extension/pdf-outline.js';

function line(str, y, x = 40) {
  return { str, transform: [12, 0, 0, 12, x, y], height: 12, hasEOL: true };
}

function page(items, convertToViewportPoint = (x, y) => [x, 800 - y]) {
  return {
    getTextContent: async () => ({ items }),
    getViewport: () => ({ height: 800, viewBox: [0, 0, 600, 800], convertToViewportPoint }),
  };
}

test('slices same-page sections at the verified PDF.js items in reading order', async () => {
  const pdfPage = page([line('Колонтитул', 760), line('Первая', 650), line('Текст', 640),
    line('Вложенный раздел', 570), line('Детали', 530), line('Следующая', 650, 360), line('Другой текст', 620, 360)]);
  const pdf = {
    numPages: 1, getPage: async () => pdfPage,
    getOutline: async () => ['Первая', 'Вложенный раздел', 'Следующая'].map(title => ({
      title, dest: [0, { name: 'Fit' }],
    })),
  };
  const [first, nested, next] = await readOutline(pdf);
  assert.equal(await readSectionBoundary(pdfPage, first, next), 'Первая\nТекст\nВложенный раздел\nДетали');
  assert.equal(await readSectionBoundary(pdfPage, nested, next), 'Вложенный раздел\nДетали');
  assert.equal(await readSectionBoundary(pdfPage, next, null), 'Следующая\nДругой текст');
});

test('keeps prose preceding the next heading and distinguishes scans from empty boundary pages', async () => {
  const previous = async () => page([line('Колонтитул', 760), line('Середина', 720)]);
  const cut = { itemIndex: 1 };
  assert.equal(await readSectionBoundary(page([line('Колонтитул', 760), line('Дальше', 720)]), null, cut, previous), null);
  assert.equal(await readSectionBoundary(page([line('Последняя фраза.', 760), line('Дальше', 720)]), null, cut, previous), 'Последняя фраза.');
  assert.equal(await readSectionBoundary(page([]), null, cut, previous), '');
});

test('uses bookmark coordinates with the visible page rotation and falls back to page boundaries', async () => {
  const rotated = page([line('Предыдущий', 20, 20), line('Начало', 25, 100), line('Конец', 22, 150)], (x, y) => [y, x]);
  assert.equal(await readSectionBoundary(rotated, { point: { x: 100, y: 25 } }, { point: { x: 150, y: 22 } }), 'Начало');
  assert.equal(await readSectionBoundary(rotated, { point: null }, null), 'Предыдущий\nНачало\nКонец');
  assert.equal(await readSectionBoundary(rotated, null, { point: null }), null);
});
