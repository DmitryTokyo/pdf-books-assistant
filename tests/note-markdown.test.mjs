import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatNote, noteTitle } from '../extension/note-markdown.js';

test('recovers a standalone title when a rewrite drops the heading marker', () => {
  const title = 'Пример промпта для сжатия';
  const answer = title + '\n\nЗапрос: {query}\nКонтекст: {context}';
  assert.equal(noteTitle(answer), title);
  assert.equal(formatNote(answer, 'Прежнее название'), '## ' + answer);
});

test('retains the previous title for a body-only replacement', () => {
  for (const body of ['Одна мысль.', 'Вводный абзац.\n\nЕщё один.', '- Один\n\n- Два', '1. Шаг\n\n2. Шаг']) {
    assert.equal(noteTitle(body), '');
    assert.equal(formatNote(body, 'Название'), '## Название\n\n' + body);
  }
});

test('uses just two levels and leaves Markdown examples intact', () => {
  const example = '```markdown\n# Пример\n\n## Файл\n```';
  const input = '# **Название**\r\nТекст\n## Раздел\n' + example + '\n#### **Вывод**\nИтог.';
  const expected = '## Название\n\nТекст\n\n### Раздел\n\n' + example + '\n\n### Вывод\n\nИтог.';
  assert.equal(formatNote(input, 'Другое'), expected);
  assert.equal(formatNote(expected, 'Другое'), expected);
});
