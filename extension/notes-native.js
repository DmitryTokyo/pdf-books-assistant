// Native Messaging bounds individual frames; a book's accumulated notes can span many.
const chunkLength = 32 * 1024;
const hostName = 'com.pdf_books_assistant.chrome';

export async function requestNotes(request) {
  const json = JSON.stringify(request);
  const id = crypto.randomUUID();
  const port = chrome.runtime.connectNative(hostName);
  const chunks = [];
  try {
    return await new Promise((resolve, reject) => {
      port.onDisconnect.addListener(() => {
        const detail = chrome.runtime.lastError?.message;
        const storage = request.action?.startsWith('library') ? 'истории книг' : 'заметок';
        reject(new Error('Нет соединения с хранилищем ' + storage + '. Проверьте регистрацию хоста командой ./host/install.sh.' +
          (detail ? ' ' + detail : '')));
      });
      port.onMessage.addListener(message => {
        try {
          if (message.id !== id) throw new Error('Хост вернул ответ для другого запроса.');
          if (message.type === 'notes-chunk' && typeof message.text === 'string') {
            chunks.push(message.text);
            return;
          }
          if (message.type === 'error') throw new Error(message.message);
          if (message.type !== 'notes-end') throw new Error('Хранилище вернуло неизвестный ответ.');
          const envelope = JSON.parse(chunks.join(''));
          if (envelope.error) {
            const error = new Error(envelope.error.message);
            error.name = envelope.error.name || 'Error';
            error.note = envelope.error.note;
            throw error;
          }
          if (!Object.hasOwn(envelope, 'result')) throw new Error('Хранилище вернуло пустой ответ.');
          resolve(envelope.result);
        } catch (error) {
          reject(error);
        }
      });
      for (let offset = 0; offset < json.length;) {
        let end = Math.min(offset + chunkLength, json.length);
        // Chrome converts frames to UTF-8. Keep astral characters in one frame.
        if (/[\uD800-\uDBFF]/.test(json[end - 1])) end--;
        port.postMessage({ type: 'notes-chunk', id, text: json.slice(offset, end) });
        offset = end;
      }
      port.postMessage({ type: 'notes-end', id });
    });
  } finally {
    port.disconnect();
  }
}
