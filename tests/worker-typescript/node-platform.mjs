export const nodePlatform = {
  name: "node-platform-tracing",
  setup(build) {
    build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
      path: "workers",
      namespace: "node-platform",
    }));
    build.onLoad({ filter: /^workers$/, namespace: "node-platform" }, () => ({
      contents: "export const tracing = undefined;",
      loader: "js",
    }));
  },
};
