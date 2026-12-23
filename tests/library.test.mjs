import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBookTransfer, executeLibrary } from '../host/library.mjs';

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pdf-history-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const transfers = createBookTransfer(directory);
  t.after(() => transfers.close());
  const frame = msg => transfers.receive({ id: 'one', ...msg });
  const run = request => executeLibrary(request, directory);
  return { directory, frame, run, close: transfers.close };
}

function put(frame, bytes) {
  const book = createHash('sha256').update(bytes).digest('hex');
  assert.equal(frame({ type: 'book-upload', book, size: bytes.length }).type, 'book-ready');
  for (let i = 0; i < bytes.length; i += 192 * 1024) {
    const data = bytes.subarray(i, i + 192 * 1024).toString('base64');
    assert.equal(frame({ type: 'book-chunk', data }).type, 'book-ready');
  }
  assert.equal(frame({ type: 'book-end' }).type, 'book-done');
  return book;
}

test('round-trips many chunks and verifies the stored copy', t => {
  const { directory, frame, run, close } = setup(t);
  const bytes = randomBytes(427575);
  const book = put(frame, bytes);
  assert.equal(run({ action: 'libraryHas', book }), true);
  assert.equal(frame({ type: 'book-download', book }).size, bytes.length);
  const chunks = [];
  let message;
  while ((message = frame({ type: 'book-next' })).type === 'book-chunk') chunks.push(Buffer.from(message.data, 'base64'));
  assert.equal(message.type, 'book-done');
  assert.deepEqual(Buffer.concat(chunks), bytes);
  writeFileSync(join(directory, 'books', book + '.pdf'), 'tampered');
  frame({ type: 'book-download', book });
  frame({ type: 'book-next' });
  assert.throws(() => frame({ type: 'book-next' }), /повреждена/);
  close();
  assert.equal(run({ action: 'libraryHas', book }), false);
  assert.equal(put(frame, bytes), book);
  assert.equal(run({ action: 'libraryHas', book }), true);
});

test('rejects invalid keys and incomplete or interrupted copies without publishing the PDF', t => {
  const { frame, directory, close, run } = setup(t);
  const book = 'a'.repeat(64);
  assert.throws(() => frame({ type: 'book-download', book: '../notes.sqlite' }), /идентификатор/);
  frame({ type: 'book-upload', book, size: 4 });
  frame({ type: 'book-chunk', data: Buffer.from('fake').toString('base64') });
  assert.throws(() => frame({ type: 'book-end' }), /повреждена/);
  close();
  assert.equal(run({ action: 'libraryHas', book }), false);
  frame({ type: 'book-upload', book, size: 9999 });
  close();
  assert.deepEqual(readdirSync(join(directory, 'books')), []);
  assert.throws(() => run({ action: 'libraryVisit', book, name: 'absent.pdf', pageCount: 2 }), /отсутствует/);
  assert.deepEqual(run({ action: 'libraryList' }), []);
});

test('restores independent reading positions, ignores stale writes and deduplicates renamed books', t => {
  const { frame, run } = setup(t);
  const first = put(frame, Buffer.from('first PDF'));
  const second = put(frame, Buffer.from('second PDF'));
  const visit = (book, name) => run({ action: 'libraryVisit', book, name, pageCount: 15 });
  const position = (book, page, at) => run({ action: 'libraryPosition', book, page, at });
  assert.equal(visit(first, 'same.pdf').page, 1);
  position(first, 9, 20.25);
  position(first, 2, 20.1);
  visit(second, 'same.pdf');
  position(second, 3, 21);
  assert.deepEqual(run({ action: 'libraryList' }).map(r => r.page), [3, 9]);
  assert.equal(visit(first, 'renamed.pdf').page, 9);
  position(first, 16, 25);
  assert.deepEqual(run({ action: 'libraryList' }).map(r => [r.name, r.page]), [['renamed.pdf', 9], ['same.pdf', 3]]);
});

test('replaces an Apple Books file only when nobody changed it, and keeps its book key', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pdf-apple-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const apple = join(directory, 'apple');
  mkdirSync(apple);
  const file = join(apple, 'Книга.pdf');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const run = request => executeLibrary(request, directory, apple);
  const transfers = createBookTransfer(directory, apple);
  const frame = msg => transfers.receive({ id: 'one', ...msg });
  const save = (previous, bytes) => {
    frame({ type: 'book-upload', apple: 'Книга.pdf', previous, book: hash(bytes), size: bytes.length });
    frame({ type: 'book-chunk', data: bytes.toString('base64') });
    return frame({ type: 'book-end' });
  };
  const original = Buffer.from('original');
  writeFileSync(file, original);
  writeFileSync(join(apple, 'Роман.epub'), 'epub');
  assert.deepEqual(run({ action: 'libraryApple' }), ['Книга.pdf']);
  const book = put(frame, original);
  const link = (content, pageCount) => run({ action: 'libraryLink', name: 'Книга.pdf', book: content, pageCount });
  assert.equal(link(book, 5), book);
  run({ action: 'libraryVisit', book, name: 'Книга.pdf', pageCount: 5 });

  const marked = Buffer.from('original + mark');
  assert.equal(save(book, marked).type, 'book-done');
  assert.deepEqual(readFileSync(file), marked);
  assert.equal(link(hash(marked), 5), book);
  assert.equal(run({ action: 'libraryList' })[0].apple, 'Книга.pdf');

  assert.throws(() => save(book, Buffer.from('stale')), /BOOK_CHANGED/);
  transfers.close();
  assert.deepEqual(readFileSync(file), marked);
  assert.deepEqual(readdirSync(apple).sort(), ['Книга.pdf', 'Роман.epub'].sort());
  assert.throws(() => frame({ type: 'book-download', apple: '../notes.sqlite' }), /имя/);

  const write = (highlights, live = true) => run({ action: 'libraryHighlights', book, name: 'Книга.pdf', apple: live, highlights });
  assert.equal(write([]), null);
  const path = write([{ page: 'стр. 3', text: 'Первая\nмысль', note: 'обсудить' }, { page: 'стр. 4', text: '', note: '' }]);
  assert.equal(path, join(directory, 'highlights', 'Книга ' + book.slice(0, 8) + '.md'));
  const text = readFileSync(path, 'utf8');
  assert.match(text, /## стр\. 3\n\n> Первая мысль\n\nЗаметка: обсудить\n\n## стр\. 4\n\n> Без текста\n$/);
  assert.equal(write([], false), null);
  assert.equal(readFileSync(path, 'utf8'), text);
  write([]);
  assert.match(readFileSync(path, 'utf8'), /Highlights: 0\n$/);
  assert.deepEqual(readdirSync(join(directory, 'highlights')), [path.split('/').at(-1)]);

  assert.equal(link(hash(marked), 9), hash(marked));
});
