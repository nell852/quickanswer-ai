import 'dotenv/config';
import { createApp } from './app';
import { loadConfig } from './config/environment';
import { createLogger } from './utils/logger';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const logger = createLogger(config.logLevel);
const { app, router } = createApp({ config, logger });

const configured = router.configuredProviders();
if (configured.length === 0) {
  logger.warn('config.no_provider', {
    hint: 'Renseignez GROQ_API_KEY et/ou GEMINI_API_KEY dans server/.env puis relancez le serveur.',
  });
}

const server = app.listen(config.port, config.host, () => {
  logger.info('server.started', {
    url: `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`,
    providers: configured.map((p) => `${p.name}:${p.model}`),
    order: config.providers.order,
    demo: config.serveDemo ? `http://localhost:${config.port}/demo/` : false,
  });
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    logger.error('server.port_in_use', { port: config.port, hint: 'Changez PORT dans server/.env' });
  } else {
    logger.error('server.error', { code: err.code, message: err.message });
  }
  process.exit(1);
});

function shutdown(signal: string) {
  logger.info('server.stopping', { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
