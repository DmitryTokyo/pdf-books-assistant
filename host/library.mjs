import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const projectDirectory = fileURLToPath(new URL('../notes/', import.meta.url));
const chunkSize = 192 * 1024;

function bookPath(directory, book) {
  if (typeof book !== 'string' || !/^[a-f0-9]{64}$/.test(book)) throw new Error('Неверный идентификатор PDF.');
  return join(directory, 'books', book + '.pdf');
}

function hasFile(path) {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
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

export function executeLibrary(request, directory = projectDirectory) {
  const { action, book } = request;
  const path = action === 'libraryList' ? null : bookPath(directory, book);
  if (action === 'libraryHas') return matchesBook(path, book);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'notes.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reading_history (
        book TEXT PRIMARY KEY, name TEXT NOT NULL, pageCount INTEGER NOT NULL,
        page INTEGER NOT NULL DEFAULT 1, positionAt REAL NOT NULL DEFAULT 0, openedAt INTEGER NOT NULL
      )`);
    if (action === 'libraryList') {
      return db.prepare('SELECT book,name,pageCount,page,openedAt FROM reading_history ORDER BY openedAt DESC').all();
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

// A native port has at most one file descriptor and one unacknowledged block.
export function createBookTransfer(directory = projectDirectory) {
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
      const path = bookPath(directory, book);
      const hash = createHash('sha256');
      if (type === 'book-upload') {
        if (!Number.isSafeInteger(message.size) || message.size < 1) throw new Error('Неверный размер PDF.');
        mkdirSync(join(directory, 'books'), { recursive: true, mode: 0o700 });
        const temp = join(directory, 'books', randomUUID() + '.partial');
        const fd = openSync(temp, 'wx', 0o600);
        transfer = { id, book, path, temp, fd, hash, size: message.size, offset: 0 };
        return { type: 'book-ready', id };
      }
      if (!hasFile(path)) throw new Error('Копия PDF отсутствует. Откройте исходный файл ещё раз.');
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      transfer = { id, book, fd, hash, size: 0, offset: 0 };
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
      if (offset !== size || hash.digest('hex') !== transfer.book) {
        throw new Error('Копия PDF повреждена или передана не полностью. Откройте исходный файл ещё раз.');
      }
      if (temp) {
        fsyncSync(fd);
        renameSync(temp, transfer.path);
        transfer.temp = undefined;
      }
      close();
      return { type: 'book-done', id };
    }
    throw new Error('Неизвестная команда передачи PDF.');
  }

  return { receive, close };
}
