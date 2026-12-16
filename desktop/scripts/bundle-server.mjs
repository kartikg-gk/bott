// Puts a runnable bott server in desktop/server, which the installer carries:
//   dist/src   the compiled server
//   web        the page
//   docker/computer   what bots' computers are built from, when the published image is missing
//   node_modules      runtime packages only
// Usage: node scripts/bundle-server.mjs   (after npm run build in the bott folder)

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const desktop = join(import.meta.dirname, "..");
const bott = join(desktop, "..");
const out = join(desktop, "server");
const windows = process.platform === "win32";

/** npm, which on Windows is a script the shell has to start. */
function npm(args, cwd) {
  execFileSync(windows ? `npm ${args.join(" ")}` : "npm", windows ? [] : args, {
    cwd,
    stdio: "inherit",
    shell: windows,
  });
}

if (!existsSync(join(bott, "dist", "src", "bin.js"))) {
  throw new Error("Build bott first: npm run build in its folder");
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(bott, "dist", "src"), join(out, "dist", "src"), { recursive: true });
cpSync(join(bott, "web"), join(out, "web"), { recursive: true });
cpSync(join(bott, "docker", "computer"), join(out, "docker", "computer"), { recursive: true });

// The package file without scripts: the server installs from the same lock file as bott.
const pkg = JSON.parse(readFileSync(join(bott, "package.json"), "utf8"));
const runtime = {
  name: pkg.name,
  version: pkg.version,
  private: true,
  type: pkg.type,
  dependencies: pkg.dependencies,
  // Listed so the lock file still matches; --omit=dev leaves them out.
  devDependencies: pkg.devDependencies,
  ...(pkg.overrides ? { overrides: pkg.overrides } : {}),
};
writeFileSync(join(out, "package.json"), `${JSON.stringify(runtime, null, 2)}\n`);
cpSync(join(bott, "package-lock.json"), join(out, "package-lock.json"));
// No install scripts: better-sqlite3's would compile what it already ships prebuilt.
npm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], out);

// Leave out what never runs here: SQLite's sources and other systems' binaries, and TypeScript,
// which the vector store client lists as a peer but does not load.
const modules = join(out, "node_modules");
const here = `${process.platform}-${process.arch}`;
const sqlite = join(modules, "better-sqlite3");
for (const name of ["deps", "src"]) rmSync(join(sqlite, name), { recursive: true, force: true });
for (const file of readdirSync(join(sqlite, "prebuilds"))) {
  if (file !== `${here}.node`) rmSync(join(sqlite, "prebuilds", file));
}
const parse = join(modules, "@llamaindex", "liteparse");
for (const file of readdirSync(parse)) {
  const other = ["linux", "darwin", "win32"].filter((name) => name !== process.platform);
  const elsewhere =
    other.some((name) => file.includes(name)) ||
    (process.platform !== "linux" && file.endsWith(".so"));
  if (elsewhere) rmSync(join(parse, file));
}
for (const name of ["typescript", "@typescript"]) {
  rmSync(join(modules, name), { recursive: true, force: true });
}

// better-sqlite3 carries prebuilt binaries for the Node API, which the app's own Node loads as
// they are, so nothing is compiled. Check that it does before anyone installs the result.
const electronDir = join(desktop, "node_modules", "electron");
const electronExe = join(electronDir, "dist", windows ? "electron.exe" : "electron");
// Newer npm skips install scripts, Electron's download among them; fetch it here instead.
if (!existsSync(electronExe)) {
  execFileSync(process.execPath, [join(electronDir, "install.js")], { stdio: "inherit" });
}
execFileSync(
  electronExe,
  ["-e", "const D = require('better-sqlite3'); new D(':memory:').prepare('select 1').get();"],
  { cwd: out, stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
);
console.log(`Server for the app is in ${out}`);
