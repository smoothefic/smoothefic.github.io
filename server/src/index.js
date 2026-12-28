import { loadConfig, validateRealConfig } from './config.js';
import { createApp } from './app.js';
import { createGitHubStorage } from './github.js';
import { createStore } from './store.js';

async function main() {
  const config = loadConfig();
  if (!config.mockMode) validateRealConfig(config);

  const store = createStore(config);
  await store.init();

  const github = createGitHubStorage(config);
  const app = createApp({ config, store, github });

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[server] listening on port ${config.port} (${config.mockMode ? 'MOCK mode: no Neon, no GitHub' : 'real mode'})`);
    console.log(`[server] max upload: ${config.maxUploadMb} MB, uploads per IP per hour: ${config.rateLimitPerHour}`);
    console.log(
      `[server] conversion: images/videos -> GIF, max ${config.maxVideoSeconds} s video, width ${config.gifMaxWidth} px, ${config.gifFps} fps, max GIF ${config.maxConvertedMb} MB, timeout ${config.convertTimeoutMs} ms`,
    );
  });

  const shutdown = async () => {
    server.close(() => {
      store.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[server] failed to start:', err.message);
  process.exit(1);
});
