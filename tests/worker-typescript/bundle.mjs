import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export async function nativeWorkerModules(entry) {
  const root = path.dirname(entry);
  const types = [['.gz', 'Data'], ['.wasm', 'CompiledWasm'], ['.txt', 'Text']];
  const assets = (await readdir(root, { recursive: true })).flatMap(name => {
    const type = types.find(([extension]) => name.endsWith(extension))?.[1];
    return type ? [{ type, path: path.join(root, name) }] : [];
  });
  return [{ type: 'ESModule', path: entry }, ...assets];
}

export function staticWorkerAssets({ data = false } = {}) {
  const paths = new Map();
  return {
    plugin: {
      name: 'workerd-static-assets',
      setup(builder) {
        builder.onResolve({ filter: data ? /\.(wasm|json\.gz)$/ : /\.wasm$/ }, args => {
          const name = path.basename(args.path), source = path.resolve(args.resolveDir, args.path);
          if (paths.has(name) && paths.get(name) !== source) throw new Error(`Duplicate workerd asset name: ${name}`);
          paths.set(name, source);
          return { path: `./${name}`, external: true };
        });
      },
    },
    async modules(directory) {
      return Promise.all([...paths].map(async ([name, source]) => ({
        type: name.endsWith('.wasm') ? 'CompiledWasm' : 'Data',
        path: path.join(directory, name),
        contents: await readFile(source),
      })));
    },
  };
}
