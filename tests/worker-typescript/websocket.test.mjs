process.env.TYPESCRIPT_WORKER_BUNDLE ??= '.temp/worker-typescript/bundle/index.js';
await import('../worker/responses-websocket.test.mjs');
