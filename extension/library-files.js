import { requestNotes } from './notes-native.js';

const hostName = 'com.pdf_books_assistant.chrome';
const chunkSize = 192 * 1024;

async function withBookPort(transfer) {
  const port = chrome.runtime.connectNative(hostName);
  const id = crypto.randomUUID();
  let pending;
  let disconnected;

  port.onDisconnect.addListener(() => {
    const detail = chrome.runtime.lastError?.message;
    disconnected = new Error('Соединение с библиотекой PDF прервано.' + (detail ? ' ' + detail : ''));
    pending?.reject(disconnected);
  });
  port.onMessage.addListener(message => {
    if (!pending) return;
    if (message.id !== id) pending.reject(new Error('Получен ответ для другой книги.'));
    else if (message.type === 'error') pending.reject(new Error(message.message));
    else if (message.type !== pending.expect) pending.reject(new Error('Неожиданный ответ библиотеки PDF.'));
    else pending.resolve(message);
    pending = null;
  });

  function exchange(message, expect) {
    if (disconnected) throw disconnected;
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, expect };
      port.postMessage({ ...message, id });
    });
  }

  try {
    return await transfer(exchange);
  } finally {
    port.disconnect();
  }
}

export async function cacheBook(book, data, signal) {
  signal?.throwIfAborted();
  if (await requestNotes({ action: 'libraryHas', book })) return;
  signal?.throwIfAborted();
  const size = data instanceof Blob ? data.size : data.byteLength;
  await sendBook({ book, size }, data, signal);
}

async function sendBook(target, data, signal) {
  const blob = data instanceof Blob;
  const { size } = target;
  await withBookPort(async exchange => {
    await exchange({ type: 'book-upload', ...target }, 'book-ready');
    // Keep at most one encoded block in flight, even if the native host writes slowly.
    for (let offset = 0; offset < size; offset += chunkSize) {
      signal?.throwIfAborted();
      const length = Math.min(chunkSize, size - offset);
      const bytes = blob
        ? new Uint8Array(await data.slice(offset, offset + length).arrayBuffer())
        : new Uint8Array(data, offset, length);
      await exchange({ type: 'book-chunk', data: bytes.toBase64() }, 'book-ready');
    }
    signal?.throwIfAborted();
    await exchange({ type: 'book-end' }, 'book-done');
  });
}

export function loadBook(book, signal) {
  return receiveBook({ book }, signal);
}

export function listAppleBooks() {
  return requestNotes({ action: 'libraryApple' });
}

export function linkAppleBook(name, book, pageCount) {
  return requestNotes({ action: 'libraryLink', name, book, pageCount });
}

export function writeHighlights(request) {
  return requestNotes({ action: 'libraryHighlights', ...request });
}

export function loadAppleBook(name, signal) {
  return receiveBook({ apple: name }, signal);
}

// `previous` is the hash of the file that the reader opened or last saved.
export function saveAppleBook(name, previous, book, data) {
  return sendBook({ apple: name, previous, book, size: data.byteLength }, data);
}

async function receiveBook(target, signal) {
  return withBookPort(async exchange => {
    const { size } = await exchange({ type: 'book-download', ...target }, 'book-size');
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Неверный размер сохранённой книги.');
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      signal?.throwIfAborted();
      const { data } = await exchange({ type: 'book-next' }, 'book-chunk');
      if (typeof data !== 'string' || data.length > chunkSize * 4 / 3) {
        throw new Error('Неверный блок сохранённой книги.');
      }
      const { written, read } = bytes.subarray(offset).setFromBase64(data, { lastChunkHandling: 'strict' });
      if (!written || read !== data.length) throw new Error('Неверная длина блока сохранённой книги.');
      offset += written;
    }
    await exchange({ type: 'book-next' }, 'book-done');
    return bytes.buffer;
  });
}
