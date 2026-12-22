import { runCodex } from '../host/codex.mjs';

// Exercise the same adapter, permission checks and timeout as the extension.
try {
  const answer = await runCodex('Проверка подключения. Ответь одним словом «Готово».', {
    signal: AbortSignal.timeout(200_000),
    onDelta() {},
  });
  console.log('Codex ответил:', answer);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
