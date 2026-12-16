import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  addressOf,
  entryOf,
  portOf,
  prepareHome,
  readSettings,
  ServerKeeper,
} from "../../desktop/keeper.mjs";

const folders = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A bott folder, built or not. */
function bottFolder(built = true, env = "") {
  const root = mkdtempSync(join(tmpdir(), "bott-desktop-"));
  folders.push(root);
  if (built) {
    mkdirSync(join(root, "dist", "src"), { recursive: true });
    writeFileSync(join(root, "dist", "src", "bin.js"), "");
  }
  if (env) writeFileSync(join(root, ".env"), env);
  return root;
}

/** A server process that answers once started, and can be made to stop. */
function fakeServer() {
  const started = [];
  let up = false;
  const spawn = (command, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      child.stop(0);
      return true;
    };
    child.stop = (code) => {
      up = false;
      child.exitCode = code;
      child.emit("exit", code);
    };
    started.push({ command, args, opts, child });
    up = true;
    return child;
  };
  const fetch = async () => {
    if (!up) throw new Error("refused");
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  };
  return { spawn, fetch, started };
}

describe("the desktop app's server keeper", () => {
  it("reads the port bott will listen on", () => {
    const root = bottFolder(true, "BOTT_PORT=9123\n");
    expect(portOf(readSettings(root), {})).toBe(9123);
    expect(portOf({}, { PORT: "8000" })).toBe(8000);
    expect(portOf({ BOTT_PORT: "nope" }, {})).toBe(8765);
    expect(readSettings(bottFolder(true))).toEqual({});
  });

  it("opens bott at the address it trusts when that is on this machine", () => {
    expect(addressOf({ BOTT_ORIGIN: "http://localhost:8765" }, 8765, {})).toBe(
      "http://localhost:8765",
    );
    expect(addressOf({ BOTT_ORIGIN: "https://bott.example.test" }, 8765, {})).toBe(
      "http://127.0.0.1:8765",
    );
    expect(addressOf({}, 9000, {})).toBe("http://127.0.0.1:9000");
  });

  it("starts the server from the bott folder and says when it is up", async () => {
    const root = bottFolder();
    const server = fakeServer();
    const states = [];
    const keeper = new ServerKeeper({
      root,
      port: 9123,
      logFile: join(root, "server.log"),
      ...server,
      onState: (state) => states.push(state.phase),
    });
    expect(await keeper.start()).toBe(true);
    expect(server.started).toHaveLength(1);
    const [{ command, args, opts }] = server.started;
    expect(command).toBe("node");
    expect(args).toEqual([join(root, "dist", "src", "bin.js"), "run", "--runner"]);
    expect(opts.cwd).toBe(root);
    expect(opts.env.BOTT_PORT).toBe("9123");
    expect(states).toEqual(["starting", "up"]);
    expect(keeper.url).toBe("http://127.0.0.1:9123");
    await keeper.stop();
  });

  it("runs an installed copy's server with the app's own Node, in the data folder", async () => {
    const server = bottFolder();
    const home = bottFolder(false);
    const fake = fakeServer();
    const keeper = new ServerKeeper({
      root: server,
      port: 9124,
      cwd: home,
      command: "C:/Program Files/bott/bott.exe",
      env: { ELECTRON_RUN_AS_NODE: "1" },
      logFile: join(home, "server.log"),
      ...fake,
    });
    expect(await keeper.start()).toBe(true);
    const [{ command, args, opts }] = fake.started;
    expect(command).toBe("C:/Program Files/bott/bott.exe");
    expect(args[0]).toBe(join(server, "dist", "src", "bin.js"));
    expect(opts.cwd).toBe(home);
    expect(opts.env).toMatchObject({ ELECTRON_RUN_AS_NODE: "1", BOTT_PORT: "9124" });
    await keeper.stop();
  });

  it("sets up a new install with local sign-in, fresh keys and a free port", async () => {
    const home = join(bottFolder(false), "bott");
    const settings = await prepareHome(home, { portFree: async (port) => port > 8766 });
    expect(settings).toMatchObject({
      BOTT_AUTH: "local",
      BOTT_PORT: "8767",
      BOTT_STATE_DIR: join(home, "data"),
    });
    expect(settings.BOTT_WEB_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    // The name bott would give the data folder itself.
    const { readConfig } = await import("../../src/config.ts");
    expect(settings.BOTT_INSTANCE).toBe(
      readConfig({ BOTT_STATE_DIR: join(home, "data") }).instance,
    );
    expect(Buffer.from(settings.BOTT_MASTER_KEY, "base64")).toHaveLength(32);
    expect(readSettings(home)).toEqual(settings);
    // A second start keeps what is there, keys included, and fills in only what is missing.
    writeFileSync(join(home, ".env"), "BOTT_PORT=9000\nBOTT_AUTH=google\n");
    const again = await prepareHome(home, { portFree: async () => true });
    expect(again).toMatchObject({ BOTT_PORT: "9000", BOTT_AUTH: "google" });
    expect(readFileSync(join(home, ".env"), "utf8").match(/BOTT_PORT/g)).toHaveLength(1);
  });

  it("opens a local install through its sign-in address, and others at the page", () => {
    const local = { BOTT_AUTH: "local", BOTT_WEB_TOKEN: "k+y/1" };
    expect(entryOf("http://127.0.0.1:8765", local)).toBe(
      "http://127.0.0.1:8765/auth/login?key=k%2By%2F1",
    );
    expect(entryOf("http://localhost:8765", { BOTT_AUTH: "google" })).toBe("http://localhost:8765");
  });

  it("uses a server that already answers instead of starting another", async () => {
    const root = bottFolder();
    const keeper = new ServerKeeper({
      root,
      port: 8765,
      logFile: join(root, "server.log"),
      spawn: () => {
        throw new Error("should not start");
      },
      fetch: async () => new Response('{"status":"ok"}'),
    });
    expect(await keeper.start()).toBe(true);
    expect(keeper.state).toMatchObject({ phase: "up", attached: true });
  });

  it("says when bott is not built yet", async () => {
    const root = bottFolder(false);
    const keeper = new ServerKeeper({
      root,
      port: 8765,
      logFile: join(root, "server.log"),
      fetch: async () => {
        throw new Error("refused");
      },
    });
    expect(await keeper.start()).toBe(false);
    expect(keeper.state.message).toContain("npm run build");
  });

  it("starts the server again when it stops, and gives up when it keeps stopping", async () => {
    const root = bottFolder();
    const server = fakeServer();
    let clock = 1_000_000;
    const keeper = new ServerKeeper({
      root,
      port: 9123,
      logFile: join(root, "server.log"),
      ...server,
      now: () => clock,
    });
    await keeper.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    keeper.start = async () => {
      server.spawn("node", [], {});
      return true;
    };
    server.started[0].child.stop(1);
    expect(keeper.state.phase).toBe("starting");
    clock += 1000;
    server.started.at(-1).child.stop(1);
    clock += 1000;
    keeper.stoppedAlone();
    expect(keeper.state).toMatchObject({ phase: "failed" });
    expect(keeper.state.message).toContain("keeps stopping");
  });
});
