import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const projectDirectory = fileURLToPath(new URL('../notes/', import.meta.url));
const appleDirectory = join(homedir(), 'Library/Mobile Documents/iCloud~com~apple~iBooks/Documents');
const chunkSize = 192 * 1024;

function bookPath(directory, book) {
  if (typeof book !== 'string' || !/^[a-f0-9]{64}$/.test(book)) throw new Error('Неверный идентификатор PDF.');
  return join(directory, 'books', book + '.pdf');
}

function hasFile(path) {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function applePath(apple, name) {
  if (typeof name !== 'string' || !/^[^./][^/\0]*\.pdf$/i.test(name)) throw new Error('Неверное имя книги Apple Books.');
  return join(apple, name);
}

// macOS protects the folder of another app. Chrome is the app that needs the permission.
function withAppleAccess(use) {
  try {
    return use();
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      throw new Error('macOS не даёт Chrome доступ к папке Apple Books. Откройте «Системные настройки» → ' +
        '«Конфиденциальность и безопасность» → «Полный доступ к диску», включите Google Chrome и перезапустите его.');
    }
    if (error.code === 'ENOENT') throw new Error('Файл или папка Apple Books не найдены на этом Mac.');
    throw error;
  }
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

// Write all marks of a book to one Markdown file for agents. The PDF stays the source.
function writeHighlights(directory, { book, name, highlights }) {
  if (typeof name !== 'string' || !name.trim() || !Array.isArray(highlights)) throw new Error('Неверный список Highlights.');
  const title = oneLine(name.replace(/\.pdf$/i, ''));
  // The key keeps books with the same name apart.
  const file = title.replace(/[/:\0]/g, '-').replace(/^\.+/, '').slice(0, 100) + ' ' + book.slice(0, 8) + '.md';
  const path = join(directory, 'highlights', file);
  if (!highlights.length && !hasFile(path)) return null;
  const lines = ['# ' + title, '', 'Файл обновляет Помощник для PDF. Ваши правки здесь не сохранятся.', '',
    'Книга: `' + bookPath(directory, book) + '`', '', 'Highlights: ' + highlights.length];
  for (const { page, text, note } of highlights) {
    lines.push('', '## ' + oneLine(page), '', '> ' + (oneLine(text) || 'Без текста'));
    if (oneLine(note)) lines.push('', 'Заметка: ' + oneLine(note));
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const draft = join(dirname(path), randomUUID() + '.partial');
  try {
    writeFileSync(draft, lines.join('\n') + '\n', { mode: 0o600 });
    renameSync(draft, path);
  } finally {
    rmSync(draft, { force: true });
  }
  return path;
}

function matchesBook(path, book) {
  if (!hasFile(path)) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(chunkSize);
    let count;
    while ((count = readSync(fd, buffer, 0, buffer.length))) hash.update(buffer.subarray(0, count));
    return hash.digest('hex') === book;
  } finally {
    closeSync(fd);
  }
}

export function executeLibrary(request, directory = projectDirectory, apple = appleDirectory) {
  const { action, book } = request;
  if (action === 'libraryApple') {
    return withAppleAccess(() => readdirSync(apple, { withFileTypes: true }))
      .filter(entry => entry.isFile() && /^[^.].*\.pdf$/i.test(entry.name))
      .map(entry => entry.name).sort((a, b) => a.localeCompare(b, 'ru'));
  }
  const path = action === 'libraryList' ? null : bookPath(directory, book);
  if (action === 'libraryHas') return matchesBook(path, book);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'notes.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reading_history (
        book TEXT PRIMARY KEY, name TEXT NOT NULL, pageCount INTEGER NOT NULL,
        page INTEGER NOT NULL DEFAULT 1, positionAt REAL NOT NULL DEFAULT 0, openedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS apple_books (name TEXT PRIMARY KEY, book TEXT NOT NULL)`);
    if (action === 'libraryList') {
      return db.prepare(`SELECT book,name,pageCount,page,openedAt,
        (SELECT name FROM apple_books WHERE book = reading_history.book LIMIT 1) AS apple
        FROM reading_history ORDER BY openedAt DESC`).all();
    }
    if (action === 'libraryLink') {
      // Highlights change the file hash. The first hash stays the key of the notes and history.
      // Another page count means that a different book now has this file name.
      applePath(apple, request.name);
      const linked = db.prepare(`SELECT book FROM apple_books JOIN reading_history USING (book)
        WHERE apple_books.name=? AND pageCount=?`).get(request.name, request.pageCount);
      if (linked) return linked.book;
      db.prepare('INSERT OR REPLACE INTO apple_books(name,book) VALUES(?,?)').run(request.name, book);
      return book;
    }
    if (action === 'libraryHighlights') {
      // The stored copy of an Apple Books file is older than the live file. It must not replace newer marks.
      const linked = db.prepare('SELECT 1 FROM apple_books WHERE book=?').get(book);
      return linked && !request.apple ? null : writeHighlights(directory, request);
    }
    if (action === 'libraryVisit') {
      const { name, pageCount } = request;
      if (typeof name !== 'string' || !name.trim() || !Number.isSafeInteger(pageCount) || pageCount < 1) {
        throw new Error('Не удалось определить имя или число страниц книги.');
      }
      if (!hasFile(path)) throw new Error('Копия PDF отсутствует. Откройте исходный файл ещё раз.');
      return db.prepare(`INSERT INTO reading_history(book,name,pageCount,openedAt)
        VALUES(?,?,?,MAX(?,COALESCE((SELECT MAX(openedAt)+1 FROM reading_history),0)))
        ON CONFLICT(book) DO UPDATE SET name=excluded.name, pageCount=excluded.pageCount,
          openedAt=excluded.openedAt, page=MIN(page,excluded.pageCount)
        RETURNING book,name,pageCount,page,openedAt`).get(book, name, pageCount, Date.now());
    }
    if (action === 'libraryPosition') {
      const { page, at } = request;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isFinite(at) || at <= 0) {
        throw new Error('Неверная позиция чтения.');
      }
      db.prepare(`UPDATE reading_history SET page=?,positionAt=?
        WHERE book=? AND ? <= pageCount AND ? > positionAt`).run(page, at, book, page, at);
      return null;
    }
    throw new Error('Неизвестная операция с историей книг.');
  } finally {
    db.close();
  }
}

// Replace the file in one step, and only if nobody changed it after the reader opened it.
function replaceLive(source, { path, previous }) {
  withAppleAccess(() => {
    const draft = join(dirname(path), '.' + randomUUID() + '.partial');
    try {
      copyFileSync(source, draft, constants.COPYFILE_EXCL);
      if (!matchesBook(path, previous)) throw new Error('BOOK_CHANGED');
      chmodSync(draft, lstatSync(path).mode & 0o777);
      renameSync(draft, path);
    } finally {
      rmSync(draft, { force: true });
    }
  });
}

// A native port has at most one file descriptor and one unacknowledged block.
export function createBookTransfer(directory = projectDirectory, apple = appleDirectory) {
  let transfer;

  function close() {
    if (!transfer) return;
    try {
      closeSync(transfer.fd);
    } finally {
      if (transfer.temp) rmSync(transfer.temp, { force: true });
      transfer = undefined;
    }
  }

  function receive(message) {
    const { type, id, book } = message;
    if (type === 'book-upload' || type === 'book-download') {
      if (transfer) throw new Error('Передача PDF уже идёт.');
      const live = message.apple !== undefined;
      const path = live ? applePath(apple, message.apple) : bookPath(directory, book);
      const hash = createHash('sha256');
      if (type === 'book-upload') {
        if (!Number.isSafeInteger(message.size) || message.size < 1) throw new Error('Неверный размер PDF.');
        mkdirSync(join(directory, 'books'), { recursive: true, mode: 0o700 });
        const temp = join(directory, 'books', randomUUID() + '.partial');
        const fd = openSync(temp, 'wx', 0o600);
        transfer = { id, book, path, live, previous: message.previous, temp, fd, hash, size: message.size, offset: 0 };
        return { type: 'book-ready', id };
      }
      if (!live && !hasFile(path)) throw new Error('Копия PDF отсутствует. Откройте исходный файл ещё раз.');
      const open = () => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const fd = live ? withAppleAccess(open) : open();
      transfer = { id, book, live, fd, hash, size: 0, offset: 0 };
      transfer.size = fstatSync(fd).size;
      return { type: 'book-size', id, size: transfer.size };
    }
    if (!transfer || transfer.id !== id) throw new Error('Передача PDF не начата.');
    const { fd, hash, size, offset, temp } = transfer;
    if (type === 'book-chunk' && temp) {
      if (typeof message.data !== 'string' || !message.data.length || message.data.length > chunkSize / 3 * 4) {
        throw new Error('Неверный размер блока PDF.');
      }
      const bytes = Buffer.from(message.data, 'base64');
      if (bytes.toString('base64') !== message.data || offset + bytes.length > size) throw new Error('Неверные данные блока PDF.');
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
      hash.update(bytes);
      transfer.offset += written;
      return { type: 'book-ready', id };
    }
    if (type === 'book-next' && !temp && offset < size) {
      const bytes = Buffer.allocUnsafe(Math.min(chunkSize, size - offset));
      const count = readSync(fd, bytes, 0, bytes.length);
      if (!count) throw new Error('Чтение копии PDF прервано.');
      const part = bytes.subarray(0, count);
      hash.update(part);
      transfer.offset += count;
      return { type: 'book-chunk', id, data: part.toString('base64') };
    }
    if ((type === 'book-end' && temp) || (type === 'book-next' && !temp)) {
      const digest = hash.digest('hex');
      // A live file has no expected hash on download. The reader gets the bytes as they are.
      if (offset !== size || (digest !== transfer.book && !(transfer.live && !temp))) {
        throw new Error('Копия PDF повреждена или передана не полностью. Откройте исходный файл ещё раз.');
      }
      if (temp) {
        fsyncSync(fd);
        if (transfer.live) replaceLive(temp, transfer);
        else {
          renameSync(temp, transfer.path);
          transfer.temp = undefined;
        }
      }
      close();
      return { type: 'book-done', id };
    }
    throw new Error('Неизвестная команда передачи PDF.');
  }

  return { receive, close };
}
