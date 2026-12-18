/**
 * HTTP process entrypoint (`node dist/http.js`).
 *
 * Kept separate from `http.ts` so tsup ESM code-splitting cannot move the
 * startup side-effect into a shared chunk (which would leave `dist/http.js`
 * as a re-export that never listens). `index.ts` starts HTTP itself when
 * `MCP_TRANSPORT=http`.
 */

import { loadConfig } from './config.js';
import { startHttpServer } from './http.js';
import { logger } from './utils/logger.js';

startHttpServer({ config: loadConfig() }).catch((error) => {
  logger.error('Fatal startup error', error);
  process.exit(1);
});
