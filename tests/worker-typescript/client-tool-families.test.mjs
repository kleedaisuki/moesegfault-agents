process.env.TYPESCRIPT_WORKER_BUNDLE ??= '.temp/worker-typescript/bundle/index.js';
process.env.MAGENTS_CLIENT_TOOL_GRAMMAR = '1';
await import('../worker/client-tool-families.test.mjs');
