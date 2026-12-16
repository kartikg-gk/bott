// electron-builder leaves every node_modules folder out of extra resources, so the server's
// packages are copied in here, after the app folder is laid out and before the installer is made.
const { cpSync, existsSync } = require("node:fs");
const { join } = require("node:path");

exports.default = async function addServerPackages(context) {
  const from = join(__dirname, "..", "server", "node_modules");
  if (!existsSync(from)) throw new Error("Bundle the server first: npm run bundle");
  const to = join(context.appOutDir, "resources", "server", "node_modules");
  cpSync(from, to, { recursive: true });
};
