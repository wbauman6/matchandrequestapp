/* global globalThis */
// Bundle the real route with only server I/O replaced; never import production auth/DB.
import { build } from "esbuild";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";

export async function loadAdminRoute(file, fixtures = {}, serverModules = {}) {
  const cache = resolve(".cache/admin-route-tests");
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(join(cache, "route-"));
  const registry = globalThis[Symbol.for("admin-route-test-fixtures")] ||= new Map();
  registry.set(dir, fixtures);
  const fixture = `globalThis[Symbol.for("admin-route-test-fixtures")].get(${JSON.stringify(dir)})`;
  const modules = {
    "shopify.server": `export const authenticate = ${fixture}.authenticate;`,
    "db.server": `export default ${fixture}.prisma;`,
    ...Object.fromEntries(Object.entries(serverModules).map(([name, contents]) => [name, contents.replaceAll("FIXTURE", fixture)])),
  };
  const result = await build({
    entryPoints: [resolve("app/routes", file)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    jsx: "automatic",
    plugins: [{
      name: "isolated-admin-server-io",
      setup(b) {
        b.onResolve({ filter: /\.server(?:\.js)?$/ }, (args) => {
          const name = args.path.split("/").at(-1).replace(/\.js$/, "");
          if (!(name in modules)) throw new Error(`Unstubbed server module: ${args.path}`);
          return { path: name, namespace: "admin-test-io" };
        });
        b.onLoad({ filter: /.*/, namespace: "admin-test-io" }, (args) => ({ contents: modules[args.path] }));
      },
    }],
    logLevel: "silent",
  });
  const output = join(dir, "route.mjs");
  await writeFile(output, result.outputFiles[0].text);
  return import(pathToFileURL(output).href);
}

export const ADMIN_INDEX_IO = {
  "matchRunner.server": "export const runMatchesForRequest = () => { throw new Error('Matching is forbidden in this test'); };",
  "customerRequest.server": "export const intakeStatsToday = async () => null;",
};

export function homeLoaderData(requests = []) {
  return {
    requests, salespeople: [], intake: null,
    counts: { all: requests.length, callbacks: 0, review: 0, waiting: 0, appraiser: 0, office: 0, problems: 0 },
  };
}

export function renderAdminRoute(Component, loaderData, actionData) {
  const router = createMemoryRouter([{ id: "page", path: "*", Component }], {
    initialEntries: ["/app"],
    hydrationData: { loaderData: { page: loaderData }, actionData: actionData ? { page: actionData } : null },
  });
  try {
    return renderToString(createElement(RouterProvider, { router }));
  } finally {
    router.dispose();
  }
}
