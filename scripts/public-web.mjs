// Fills public/ for the hosted build: the page as the server would serve it (each file named
// with a digest of its text) and the files it loads. Run after `npm run build`.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadInterface } from "../dist/src/web/page.js";

const ui = loadInterface();
if (!ui) throw new Error("The web folder is missing, so there is no page to publish");
mkdirSync("public", { recursive: true });
writeFileSync(join("public", "index.html"), ui.page);
for (const [path, asset] of ui.assets) writeFileSync(join("public", path.slice(1)), asset.body);
console.log(`Published the page and ${ui.assets.size} files to public/`);
