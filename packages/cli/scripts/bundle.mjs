/**
 * Bundles `dist/program.js` (tsc output) with `@tidegap/core` and `commander`
 * into one file, and each entry (`dist/entries/*.js`: the processes that stay
 * up, and the thread that guards a tick) into its own file with only the code it runs; `dist/index.js`
 * and the subpath files stay as tsc wrote them.
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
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

/** Replaced in each bundle by the build stamp (see below). */
const STAMP = "__TIDEGAP_BUILD_STAMP__";

/** The build stamp, `require` for the bundled CommonJS (`commander`), and the URL a core file has in the core package the CLI resolves (resolved once: each resolve walks the folders). */
const BANNER = [
  `// @tidegap/cli build ${STAMP}`,
  'import { createRequire as __tidegapCreateRequire } from "node:module";',
  "const require = __tidegapCreateRequire(import.meta.url);",
  "let __tidegapCoreBase;",
  'const __tidegapCoreUrl = (path) => new URL(path, (__tidegapCoreBase ??= import.meta.resolve("@tidegap/core"))).href;',
].join("\n");

/** Each bundled module keeps the `import.meta.url` of its own tsc file, so `ui/`, `package.json` and `better-sqlite3` resolve as before; `outDir` is the folder of the bundle's own file. */
const keepModuleUrls = (outDir) => ({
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
      const fromOut = posix(relative(outDir, args.path));
      const rel = inCli ? (fromOut.startsWith("../") ? fromOut : `./${fromOut}`) : `./${posix(relative(coreDist, args.path))}`;
      const url = inCli ? `new URL(${JSON.stringify(rel)}, import.meta.url).href` : `__tidegapCoreUrl(${JSON.stringify(rel)})`;
      contents = contents.replaceAll("import.meta.url", url);
      return { contents, loader: "js" };
    });
  },
});

/**
 * The program imports a resident entry's bundle at run time (only its command needs that code), so the entries stay out of the program's file;
 * the page server imports the program at run time for "Start it with the Mac" (`ui/service-install.js`), so the install code stays out of the page server's file;
 * `tidegap update` imports it for the ledger and tick code (`commands/update.js`), so that code is not carried twice;
 * the page server's Update route imports the update entry's bundle at run time (`ui/update-route.js`), so the update code stays out of the page server's file;
 * the tick imports the watchdog's bundle at run time (`commands/tick.js`), so no other command loads it.
 */
/** The files that import the program's bundle at run time: the page server's install, and `tidegap update` (its ledger and tick code, `updateHost`). */
const PROGRAM_AT_RUN_TIME = [join(cliDist, "ui", "service-install.js"), join(cliDist, "commands", "update.js")];
/** The one file that imports each of these entries' bundles at run time. */
const ENTRY_AT_RUN_TIME = { "../entries/update.js": join(cliDist, "ui", "update-route.js"), "../entries/watchdog.js": join(cliDist, "commands", "tick.js") };
const entriesAtRunTime = (outDir) => ({
  name: "entries-at-run-time",
  setup(b) {
    b.onResolve({ filter: /^\.\/entries\/[\w-]+\.js$/ }, (args) => (args.importer === join(cliDist, "program.js") ? { path: args.path, external: true } : undefined));
    b.onResolve({ filter: /^\.\.\/entries\/(update|watchdog)\.js$/ }, (args) => {
      if (args.importer !== ENTRY_AT_RUN_TIME[args.path]) return undefined;
      const rel = posix(relative(outDir, join(dirname(args.importer), args.path)));
      return { path: rel.startsWith(".") ? rel : `./${rel}`, external: true };
    });
    b.onResolve({ filter: /^\.\.\/program\.js$/ }, (args) => {
      if (!PROGRAM_AT_RUN_TIME.includes(args.importer)) return undefined;
      const rel = posix(relative(outDir, join(cliDist, "program.js")));
      return { path: rel.startsWith(".") ? rel : `./${rel}`, external: true };
    });
  },
});

/**
 * The program, then one bundle per entry; each replaces its tsc file,
 * whose map no longer describes it. Nothing is written until all are
 * built, and each carries the same stamp: a hash of every file they read,
 * so the same sources give the same bundles and a bundle left from another
 * build has another stamp (`test/package-files.test.ts`).
 */
const BUNDLES = ["program.js", "entries/channels-serve.js", "entries/ui-server.js", "entries/update.js", "entries/watchdog.js"];
const inlined = new Map();
const outputs = [];
const inputs = new Set();
for (const file of BUNDLES) {
  const out = join(cliDist, file);
  const result = await build({
    entryPoints: [out],
    outfile: out,
    write: false,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    // Whitespace and syntax only: names stay, so a stack trace still names its functions.
    minifyWhitespace: true,
    minifySyntax: true,
    keepNames: true,
    // Strings and templates as `\u` escapes (esbuild's default, stated): see the Latin-1 check below.
    charset: "ascii",
    external: [...CORE_RUNTIME_IMPORTS, "better-sqlite3"],
    banner: { js: BANNER },
    plugins: [entriesAtRunTime(dirname(out)), keepModuleUrls(dirname(out))],
    logLevel: "warning",
    metafile: true,
  });
  outputs.push({ out, text: result.outputFiles[0].text });
  for (const input of Object.keys(result.metafile.inputs)) {
    inputs.add(resolve(input));
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(posix(input));
    if (m && !m[1].includes("/@tidegap/")) inlined.set(m[1], (inlined.get(m[1]) ?? new Set()).add(`dist/${file}`));
  }
}
const hash = createHash("sha256");
for (const input of [...inputs].sort()) hash.update(`${posix(relative(cliDist, input))}\0`).update(readFileSync(input)).update("\0");
const stamp = hash.digest("hex").slice(0, 16);
for (const { out, text } of outputs) {
  if (text.split(STAMP).length !== 2) throw new Error(`bundle: ${out} must carry the stamp once`);
  // One code unit above U+00FF makes V8 keep the whole source two-byte: about 0.9 MB more per process. esbuild
  // escapes strings and templates, not regex literals or String.raw: write those characters as \u escapes.
  const wide = /[^\0-\xff]/.exec(text);
  if (wide) throw new Error(`bundle: ${out} holds U+${wide[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")} near ${JSON.stringify(text.slice(Math.max(0, wide.index - 60), wide.index + 20))}; write it as a \\u escape`);
}
for (const { out, text } of outputs) {
  writeFileSync(out, text.replace(STAMP, stamp));
  rmSync(`${out}.map`, { force: true });
}

/** The licence of every third-party package a bundle inlines (commander's MIT asks for its notice in every copy). */
const notices = [...inlined.keys()].sort().map((dir) => {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((f) => /^licen[cs]e(\.md|\.txt)?$/i.test(f));
  if (!file) throw new Error(`bundle: ${pkg.name} has no licence file to carry`);
  return `${pkg.name}@${pkg.version} (${pkg.license})\n\n${readFileSync(join(dir, file), "utf8").trim()}\n`;
});
const carriers = [...new Set([...inlined.values()].flatMap((files) => [...files]))].sort();
writeFileSync(
  join(cliDist, "THIRD-PARTY-NOTICES.txt"),
  `${carriers.join(" and ")} ${carriers.length > 1 ? "include" : "includes"} the following third-party packages.\n\n${notices.join("\n---\n\n")}`,
);

/** The delivery only mode's scripts (`src/delivery/scripts.ts`), copied from the plugin, their only source, into `dist/hooks/`. */
const { DELIVERY_SCRIPTS } = await import(pathToFileURL(join(cliDist, "delivery", "scripts.js")).href);
const pluginHooks = join(cliDist, "..", "..", "claude-code-plugin", "hooks");
const shippedHooks = join(cliDist, "hooks");
rmSync(shippedHooks, { recursive: true, force: true });
mkdirSync(shippedHooks);
for (const name of DELIVERY_SCRIPTS) copyFileSync(join(pluginHooks, name), join(shippedHooks, name));
