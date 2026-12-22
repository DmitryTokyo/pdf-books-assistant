const hostName = 'com.pdf_books_assistant.chrome';

// A missing "short" or "long" entry means that the host uses its default.
export async function savedSettings() {
  const { codexSettings } = await chrome.storage.local.get('codexSettings');
  return codexSettings ?? {};
}

export function saveSettings(codexSettings) {
  return chrome.storage.local.set({ codexSettings });
}

export async function requestModels() {
  let reply;
  try {
    reply = await chrome.runtime.sendNativeMessage(hostName, { type: 'models', id: crypto.randomUUID() });
  } catch (error) {
    throw new Error('Нет соединения с локальным хостом. Выполните ./host/install.sh в папке проекта. ' + error.message);
  }
  if (reply?.type !== 'models') throw new Error(reply?.message || 'Хост вернул неизвестный ответ.');
  return reply;
}
