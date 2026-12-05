/**
 * Bundles `dist/program.js` (tsc output) with `@tidegap/core` and `commander`
 * into one file; `dist/index.js` and the subpath files stay as tsc wrote them.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const cliDist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const coreDist = dirname(fileURLToPath(import.meta.resolve("@tidegap/core")));
const coreHttp = join(coreDist, "providers", "http.js");
/** Bare specifiers the core imports at run time; the bundle leaves them to Node, from the CLI's location (`undici` from the core's, see below). */
const CORE_RUNTIME_IMPORTS = ["undici", "@anthropic-ai/sdk", "openai"];
const httpExports = Object.keys(await import(pathToFileURL(coreHttp).href));

const posix = (p) => p.split(sep).join("/");
const inside = (dir, file) => !relative(dir, file).startsWith("..");

/** `require` for the bundled CommonJS (`commander`), and the URL a core file has in the core package the CLI resolves. */
const BANNER = [
  'import { createRequire as __tidegapCreateRequire } from "node:module";',
  "const require = __tidegapCreateRequire(import.meta.url);",
  'const __tidegapCoreUrl = (path) => new URL(path, import.meta.resolve("@tidegap/core")).href;',
].join("\n");

/** Each bundled module keeps the `import.meta.url` of its own tsc file, so `ui/`, `package.json` and `better-sqlite3` resolve as before. */
const keepModuleUrls = {
  name: "keep-module-urls",
  setup(b) {
    b.onLoad({ filter: /\.js$/ }, (args) => {
      const inCli = inside(cliDist, args.path);
      const inCore = inside(coreDist, args.path);
      if (!inCli && !inCore) return undefined;
      if (args.path === coreHttp) {
        // The core's own file, so its `import("undici")` resolves from the core.
        const contents = `const http = await import(__tidegapCoreUrl("./providers/http.js"));\nexport const { ${httpExports.join(", ")} } = http;\n`;
        return { contents, loader: "js" };
      }
      let contents = readFileSync(args.path, "utf8");
      for (const m of contents.matchAll(/\bimport\(\s*"([^".][^"]*)"\s*\)/g)) {
        if (!m[1].startsWith("node:") && !CORE_RUNTIME_IMPORTS.includes(m[1])) throw new Error(`bundle: ${args.path} imports ${m[1]} at run time; decide where the bundle resolves it`);
      }
      const rel = `./${posix(relative(inCli ? cliDist : coreDist, args.path))}`;
      const url = inCli ? `new URL(${JSON.stringify(rel)}, import.meta.url).href` : `__tidegapCoreUrl(${JSON.stringify(rel)})`;
      contents = contents.replaceAll("import.meta.url", url);
      return { contents, loader: "js" };
    });
  },
};

const result = await build({
  entryPoints: [join(cliDist, "program.js")],
  outfile: join(cliDist, "program.js"),
  allowOverwrite: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Whitespace and syntax only: names stay, so a stack trace still names its functions.
  minifyWhitespace: true,
  minifySyntax: true,
  keepNames: true,
  external: [...CORE_RUNTIME_IMPORTS, "better-sqlite3"],
  banner: { js: BANNER },
  plugins: [keepModuleUrls],
  logLevel: "warning",
  metafile: true,
});
// tsc's map describes the unbundled file.
rmSync(join(cliDist, "program.js.map"), { force: true });

/** The licence of every third-party package the bundle inlines (commander's MIT asks for its notice in every copy). */
const packageDirs = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(posix(input));
  if (m && !m[1].includes("/@tidegap/")) packageDirs.add(m[1]);
}
const notices = [...packageDirs].sort().map((dir) => {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((f) => /^licen[cs]e(\.md|\.txt)?$/i.test(f));
  if (!file) throw new Error(`bundle: ${pkg.name} has no licence file to carry`);
  return `${pkg.name}@${pkg.version} (${pkg.license})\n\n${readFileSync(join(dir, file), "utf8").trim()}\n`;
});
writeFileSync(
  join(cliDist, "THIRD-PARTY-NOTICES.txt"),
  `dist/program.js includes the following third-party packages.\n\n${notices.join("\n---\n\n")}`,
);
