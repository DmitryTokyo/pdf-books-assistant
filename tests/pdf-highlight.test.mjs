import assert from 'node:assert/strict';
import test from 'node:test';
import { highlightShape, mergeLines } from '../extension/pdf-highlight.js';

const box = (left, top, right, bottom) => ({ left, top, right, bottom });

test('joins the parts of one line and separates lines that overlap', () => {
  assert.deepEqual(mergeLines([box(0, 0, 20, 10), box(22, 0, 50, 10), box(0, 8, 40, 18)]),
    [box(0, 0, 50, 9), box(0, 9, 40, 18)]);
});

test('keeps columns of the same height apart', () => {
  assert.equal(mergeLines([box(0, 0, 100, 10), box(200, 0, 300, 10)]).length, 2);
});

test('writes corners in the order of PDF highlight annotations', () => {
  const shape = highlightShape([box(10, 20, 30, 40)], (x, y) => [x, 100 - y]);
  assert.deepEqual(shape.quadPoints, [10, 80, 30, 80, 10, 60, 30, 60]);
  assert.deepEqual(shape.rect, [10, 60, 30, 80]);
});
