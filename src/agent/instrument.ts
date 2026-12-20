import 'dotenv/config';
import * as Sentry from '@sentry/node';

const dsn = process.env.SENTRY_DSN?.trim();
export const SENTRY_ENABLED = Boolean(dsn);

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || 'local-dev',
    release: 'trace-detective@1.0.0',
    tracesSampleRate: 1.0,
    // Record GenAI inputs & outputs so AI Spans and Conversations show full replays
    dataCollection: {
      genAI: {
        inputs: true,
        outputs: true,
      },
    },
  });
  console.log(`[sentry] initialized @sentry/node v11 (env=${process.env.SENTRY_ENVIRONMENT || 'local-dev'}, tracesSampleRate=1.0)`);
} else {
  console.warn('[sentry] SENTRY_DSN is not set — running without remote Sentry reporting (fill .env to send Agent Traces).');
}
