import { requestModels, savedSettings, saveSettings } from './codex-settings.js';

const $ = id => document.getElementById(id);
const sizes = ['short', 'long'];
const effortNames = {
  none: 'Без рассуждений', minimal: 'Минимальный', low: 'Низкий', medium: 'Средний',
  high: 'Высокий', xhigh: 'Очень высокий', max: 'Максимальный',
};

export function createSettingsView() {
  const panel = $('settings-panel');
  const form = $('settings-form');
  const status = $('settings-status');
  const retry = $('retry-settings');
  let models = [];
  let defaults;
  let generation = 0;

  function fillEfforts(size, wanted) {
    const { efforts } = models.find(item => item.model === $(size + '-model').value);
    const select = $(size + '-effort');
    select.replaceChildren(...efforts.map(effort => new Option(effortNames[effort], effort)));
    select.value = [wanted, defaults[size].effort].find(effort => efforts.includes(effort)) ?? efforts[0];
  }

  function show(settings) {
    for (const size of sizes) {
      const { model, effort } = settings[size] ?? defaults[size];
      // Keep a saved model visible after Codex removes it from the list.
      if (!models.some(item => item.model === model)) {
        models.push({ model, name: model + ' (нет в списке Codex)', efforts: [effort] });
      }
    }
    for (const size of sizes) {
      const { model, effort } = settings[size] ?? defaults[size];
      $(size + '-model').replaceChildren(...models.map(item => new Option(item.name, item.model)));
      $(size + '-model').value = model;
      fillEfforts(size, effort);
    }
  }

  async function save(settings) {
    try {
      await saveSettings(settings);
      status.textContent = 'Сохранено. Действует со следующего запроса.';
    } catch (error) {
      status.textContent = 'Не удалось сохранить настройки. ' + error.message;
    }
  }

  async function load() {
    const current = ++generation;
    form.hidden = true;
    retry.hidden = true;
    status.textContent = 'Загружаю список моделей…';
    try {
      const [reply, settings] = await Promise.all([requestModels(), savedSettings()]);
      if (current !== generation) return;
      models = reply.models.filter(item => item.efforts.length);
      defaults = reply.defaults;
      show(settings);
      form.hidden = false;
      status.textContent = '';
    } catch (error) {
      if (current !== generation) return;
      status.textContent = 'Не удалось загрузить список моделей. ' + error.message;
      retry.hidden = false;
    }
  }

  form.addEventListener('change', event => {
    for (const size of sizes) {
      if (event.target.id === size + '-model') fillEfforts(size, $(size + '-effort').value);
    }
    void save(Object.fromEntries(sizes.map(size =>
      [size, { model: $(size + '-model').value, effort: $(size + '-effort').value }])));
  });
  $('reset-settings').addEventListener('click', () => {
    show({});
    void save({});
  });
  $('open-settings').addEventListener('click', () => {
    panel.showModal();
    void load();
  });
  retry.addEventListener('click', load);
  $('close-settings').addEventListener('click', () => panel.close());
}
