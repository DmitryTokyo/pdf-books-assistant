import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchHeading } from '../extension/heading-match.js';

const watering = { page: 36, title: '4.3.1 Настройка автоматического полива в теплице' };
const heading = { page: 10, title: 'Введение' };
const reviewA = { page: 22, title: 'Практические задания' };
const reviewB = { page: 55, title: 'Практические задания' };
const greenhouse = { page: 48, title: 'Теплица 3' };
const outline = [heading, reviewA, watering, greenhouse, reviewB];
const labels = Array.from({ length: 56 }, (_, i) => String(i - 4));
const select = (text, page) => matchHeading({ text, pages: [page] }, outline, labels);

test('recognizes the actual heading, a numbered prefix and the printed contents row for section 4.3.1', () => {
  for (const [text, page] of [
    [watering.title, 36],
    ['4.3.1Настройка автоматического полива в теплице. . . . .31', 2],
    ['4.3.1 Настройка автомати-\nческого полива в теплице … 31', 2],
    ['Настройка автоматического полива в теплице', 36],
    ['4.3.1 Настройка автоматического', 2],
    ['4.3.1Настройка автоматического полива в теплице31', 2],
  ]) assert.equal(select(text, page), watering);
});

test('preserves a numeric title and resolves repeated labels only with evidence', () => {
  assert.equal(select('Теплица 3', 48), greenhouse);
  assert.equal(select(reviewB.title, 55), reviewB);
  assert.equal(select(reviewA.title + ' . . . 17', 2), reviewA);
  assert.equal(select(reviewB.title, 2), null);
  assert.equal(select('Введение', 5), heading);
  assert.equal(select('Введение', 20), null);
  const samePrintedLabel = [...labels];
  samePrintedLabel[reviewB.page - 1] = samePrintedLabel[reviewA.page - 1];
  assert.equal(matchHeading({ text: reviewB.title + ' . . . 17', pages: [2] }, outline, samePrintedLabel), null);
});

test('leaves prose, numbered sentences, a title followed by a paragraph, and isolated numbers as quotes', () => {
  for (const text of [
    '4.3.1', '4.3.1 Настройка', '43.1 Настройка автоматического',
    'Рассмотрим раздел ' + watering.title, '4.3.1 Настройка этого прибора отличается',
    watering.title + '\nВ жару частоту полива увеличивают.',
  ]) assert.equal(select(text, 36), null);
  assert.equal(matchHeading({ text: watering.title, pages: [36] }, []), null);
});
