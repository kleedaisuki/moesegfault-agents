import { fileURLToPath } from 'node:url';

process.env.TYPESCRIPT_CRASH_WORKER_BUNDLE = process.env.TYPESCRIPT_WORKER_BUNDLE
  ?? fileURLToPath(new URL('../../.temp/worker-typescript/bundle/index.js', import.meta.url));
process.env.MAGENTS_SCHEMA_PYTHON ??= process.env.MAGENTS_CURRENT_SCHEMA_PYTHON ?? 'python3';
if (process.env.MAGENTS_CRASH_FROM_RUST === '1') {
  process.env.WORKER_BUILD_DIR ??= process.env.RUST_WORKER_BUILD_DIR;
}
await import('../worker/response-crash.test.mjs');
