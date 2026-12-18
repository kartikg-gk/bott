// The bott page: one script, no build step. Everything it shows comes from /api.

// ---------- small helpers ----------

/** Makes an element. Strings become text nodes, so nothing here is parsed as HTML. */
function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "style") node.setAttribute("style", value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key in node && typeof value !== "string") node[key] = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function clear(node, ...children) {
  node.replaceChildren();
  append(node, children);
  return node;
}

const $ = (id) => document.getElementById(id);

function toast(text, bad = false) {
  const note = h("div", { class: `toast${bad ? " bad" : ""}`, role: "status" }, text);
  document.body.append(note);
  setTimeout(() => note.remove(), bad ? 6000 : 3000);
}

const ago = (seconds) => {
  if (!seconds) return "never";
  const diff = Date.now() / 1000 - seconds;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  return new Date(seconds * 1000).toLocaleDateString();
};

const when = (seconds) => {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000);
  const today = new Date();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) return `today ${time}`;
  return `${date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} ${time}`;
};

const clock = (seconds) =>
  new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// ---------- talking to the server ----------

const auth = {
  mode: null,
  email: null,
  local: false,
  token: localStorage.getItem("bott.token"),
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function headers(extra = {}) {
  const out = { ...extra };
  if (auth.mode === "bearer" && auth.token) out.Authorization = `Bearer ${auth.token}`;
  return out;
}

async function api(method, path, body) {
  const init = { method, headers: headers(), credentials: "same-origin" };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    if (response.status === 401 && auth.mode) signedOut();
    throw new ApiError(response.status, data?.error ?? `The server answered ${response.status}`);
  }
  return data;
}

const get = (path) => api("GET", path);
const send = (method, path, body) => api(method, path, body ?? {});

/** Runs `work`, showing its error as a toast; returns its result or undefined. */
async function attempt(work) {
  try {
    return await work();
  } catch (error) {
    toast(error.message || "Something went wrong", true);
    return undefined;
  }
}

/**
 * Follows a server-sent event stream with fetch (so the token header can go along), calling
 * `onEvent` for each event. Resolves when the stream ends or `signal` aborts.
 */
async function follow(path, onEvent, signal) {
  const response = await fetch(path, { headers: headers({ Accept: "text/event-stream" }), signal });
  if (!response.ok || !response.body)
    throw new ApiError(response.status, "The stream did not open");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let event = { id: null, data: "" };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    let cut = buffer.indexOf("\n");
    while (cut >= 0) {
      const line = buffer.slice(0, cut).replace(/\r$/, "");
      buffer = buffer.slice(cut + 1);
      if (line === "") {
        if (event.data) {
          try {
            onEvent(JSON.parse(event.data), event.id);
          } catch {
            /* a line that is not JSON is skipped */
          }
        }
        event = { id: null, data: "" };
      } else if (line.startsWith("data:")) {
        event.data += line.slice(5).trimStart();
      } else if (line.startsWith("id:")) {
        event.id = line.slice(3).trim();
      }
      cut = buffer.indexOf("\n");
    }
  }
}

// ---------- text formatting ----------

/** A small, safe Markdown subset: code blocks, inline code, bold, italics, links, lists. */
function markdown(source) {
  const box = h("div", { class: "text" });
  const lines = String(source ?? "").split("\n");
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) box.append(h("p", null, inline(para.join("\n"))));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      flush();
      list = null;
      const code = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) code.push(lines[i++]);
      box.append(h("pre", null, h("code", null, code.join("\n"))));
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const item = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      list = null;
      box.append(h(`h${heading[1].length}`, null, inline(heading[2])));
    } else if (item) {
      flush();
      if (!list) {
        list = h(/^\s*\d/.test(line) ? "ol" : "ul");
        box.append(list);
      }
      list.append(h("li", null, inline(item[1])));
    } else if (line.trim() === "") {
      flush();
      list = null;
    } else {
      list = null;
      para.push(line);
    }
  }
  flush();
  return box;
}

function inline(text) {
  const out = [];
  const pattern =
    /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\((https?:\/\/[^\s)]+)\))|(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g;
  let last = 0;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    if (m.index > last) out.push(withBreaks(text.slice(last, m.index)));
    if (m[1]) out.push(h("code", null, m[1].slice(1, -1)));
    else if (m[2]) out.push(h("strong", null, m[2].slice(2, -2)));
    else if (m[3])
      out.push(
        h(
          "a",
          { href: m[4], target: "_blank", rel: "noopener noreferrer" },
          m[3].slice(1, m[3].indexOf("]")),
        ),
      );
    else if (m[5])
      out.push(h("a", { href: m[5], target: "_blank", rel: "noopener noreferrer" }, m[5]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(withBreaks(text.slice(last)));
  return out;
}

function withBreaks(text) {
  const parts = text.split("\n");
  return parts.flatMap((part, i) => (i === 0 ? [part] : [h("br"), part]));
}

// ---------- avatars ----------

const SVG_NS = "http://www.w3.org/2000/svg";

function avatar(bot, size = 28) {
  const color = /^#[0-9a-f]{6}$/i.test(bot?.color ?? "") ? bot.color : "#6f84ff";
  const shape = bot?.shape ?? "orb";
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  const make = (name, attrs) => {
    const node = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  };
  if (shape === "square") make("rect", { x: 3, y: 3, width: 18, height: 18, rx: 5, fill: color });
  else if (shape === "diamond") make("path", { d: "M12 2 22 12 12 22 2 12Z", fill: color });
  else make("circle", { cx: 12, cy: 12, r: 10, fill: color });
  make("circle", { cx: 12, cy: 12, r: 3.2, fill: "rgba(15,20,18,.55)" });
  return h("span", { class: "avatar" }, svg);
}

// ---------- state ----------

const state = {
  bots: [],
  unread: {},
  view: "chat",
  botId: null,
  tab: "memory",
  scheduler: null,
  /** Per bot: { entries, loaded, files } */
  chats: new Map(),
  /** Run id -> live run record. */
  runs: new Map(),
  workspaceOpen: false,
  workspaceRun: null,
  model: null,
};

const botById = (id) => state.bots.find((bot) => bot.id === id);
const leadBot = () => state.bots.find((bot) => bot.chief) ?? state.bots[0];

function chatOf(botId) {
  let chat = state.chats.get(botId);
  if (!chat) {
    chat = { entries: [], loaded: false, files: [] };
    state.chats.set(botId, chat);
  }
  return chat;
}

// ---------- routing ----------

function go(hash) {
  if (location.hash !== hash) location.hash = hash;
  else route();
}

function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [view, id, tab] = parts;
  $("shell")?.classList.remove("menu-open");
  if (view === "jobs") return showJobs();
  if (view === "settings") return showSettings(id);
  if (view === "bot" && botById(id)) return showBot(id, tab && shown([tab]) ? tab : "memory");
  const bot = botById(id) ?? botById(state.botId) ?? leadBot();
  if (bot) return showChat(bot.id);
  return showSettings();
}

// ---------- sign-in ----------

function signedOut() {
  auth.mode = null;
  boot();
}

async function boot() {
  const app = $("app");
  let session;
  try {
    session = await (await fetch("/auth/session", { credentials: "same-origin" })).json();
  } catch {
    clear(
      app,
      h(
        "div",
        { class: "gate" },
        h(
          "div",
          { class: "card" },
          h("p", null, "The server does not answer. Try again in a moment."),
        ),
      ),
    );
    return;
  }
  if (session.configured === false) {
    clear(
      app,
      h(
        "div",
        { class: "gate" },
        h(
          "div",
          { class: "card" },
          brand(),
          h("p", null, session.message ?? "This server is not set up yet."),
        ),
      ),
    );
    return;
  }
  if (session.mode === "local" && !session.email) return gateLocal(app);
  if (session.mode === "google" && !session.email) return gateGoogle(app);
  if (session.mode === "bearer") {
    auth.mode = "bearer";
    if (!auth.token) return gateToken(app);
    try {
      await get("/api/bots");
    } catch {
      auth.token = null;
      localStorage.removeItem("bott.token");
      return gateToken(app, "That token was not accepted.");
    }
  } else {
    // Local sign-in is one account on this computer; the page treats it as a signed-in account.
    auth.mode = "google";
    auth.local = session.mode === "local";
    auth.email = session.email;
  }
  await start();
}

function brand() {
  return h("div", { class: "brand" }, h("img", { src: "/icon.svg", alt: "" }), "bott");
}

function gateGoogle(app) {
  clear(
    app,
    h(
      "div",
      { class: "gate" },
      h(
        "div",
        { class: "card" },
        brand(),
        h(
          "p",
          { class: "muted" },
          "Your team of bots: they chat, use your apps, browse and work on a schedule.",
        ),
        h(
          "a",
          {
            class: "btn primary",
            href: "/auth/login",
            style: "display:inline-grid;place-items:center;text-decoration:none;height:40px",
          },
          "Sign in with Google",
        ),
      ),
    ),
  );
}

function gateLocal(app) {
  // In the desktop app, opening its sign-in address again is all it takes.
  if (window.bott?.signIn) {
    window.bott.signIn();
    return;
  }
  clear(
    app,
    h(
      "div",
      { class: "gate" },
      h(
        "div",
        { class: "card" },
        brand(),
        h("p", { class: "muted" }, "Open bott from its desktop app, or its tray menu, to sign in."),
      ),
    ),
  );
}

function gateToken(app, problem) {
  const input = h("input", {
    type: "password",
    autocomplete: "off",
    placeholder: "BOTT_WEB_TOKEN",
  });
  const form = h(
    "form",
    {
      class: "stack",
      onsubmit: (event) => {
        event.preventDefault();
        const value = input.value.trim();
        if (!value) return;
        auth.token = value;
        localStorage.setItem("bott.token", value);
        boot();
      },
    },
    h("label", { class: "field" }, "Web token from this server's settings", input),
    problem && h("p", { class: "error-text" }, problem),
    h("button", { class: "btn primary", type: "submit" }, "Open"),
  );
  clear(app, h("div", { class: "gate" }, h("div", { class: "card" }, brand(), form)));
  input.focus();
}

// ---------- the shell ----------

async function start() {
  clear(
    $("app"),
    h(
      "div",
      { class: "shell", id: "shell" },
      h("aside", { class: "side", id: "side", "aria-label": "Bots and pages" }),
      h("main", {
        class: "main",
        id: "main",
        onclick: (event) => {
          const shell = $("shell");
          if (shell.classList.contains("menu-open") && !event.target.closest(".menu-btn"))
            shell.classList.remove("menu-open");
        },
      }),
    ),
  );
  await refreshBots();
  window.addEventListener("hashchange", route);
  route();
  watchMain();
  setInterval(refreshSide, 20_000);
}

async function refreshBots() {
  const [bots, unread, jobs] = await Promise.all([
    get("/api/bots"),
    get("/api/bots/unread-counts").catch(() => ({})),
    get("/api/jobs").catch(() => null),
  ]);
  state.bots = bots;
  state.unread = unread ?? {};
  state.scheduler = jobs?.scheduler ?? null;
  drawSide();
}

async function refreshSide() {
  await attempt(refreshBots);
}

function drawSide() {
  const side = $("side");
  if (!side) return;
  const alive = state.scheduler && state.scheduler.expires * 1000 > Date.now();
  const team = state.bots.map((bot) => {
    const unread = state.unread[bot.id] ?? 0;
    const on = state.view === "chat" && state.botId === bot.id;
    const live = [...state.runs.values()].some((run) => run.bot === bot.id && run.active);
    return h(
      "button",
      { class: `botrow${on ? " on" : ""}`, onclick: () => go(`#/chat/${bot.id}`) },
      avatar(bot),
      h(
        "span",
        { class: "grow" },
        h("span", { class: "name" }, bot.name),
        h("span", { class: "sub" }, live || bot.busy ? "working…" : bot.role),
      ),
      unread > 0 && !on
        ? h("span", { class: "badge", "aria-label": `${unread} unread` }, String(unread))
        : null,
    );
  });
  clear(
    side,
    h(
      "div",
      { class: "top" },
      brand(),
      h(
        "span",
        { class: "runner", title: "The process that runs schedules and watchers" },
        alive ? "worker on" : "worker off",
      ),
    ),
    h("button", { class: "btn", onclick: newBot }, "+ New bot"),
    h("h3", null, "Team"),
    h("div", { class: "botlist" }, team),
    h(
      "nav",
      { class: "nav", "aria-label": "Pages" },
      h(
        "button",
        { class: state.view === "jobs" ? "on" : "", onclick: () => go("#/jobs") },
        "Schedules and watchers",
      ),
      h(
        "button",
        { class: state.view === "settings" ? "on" : "", onclick: () => go("#/settings") },
        "Settings",
      ),
      auth.local
        ? null
        : auth.mode === "google"
          ? h("button", { onclick: signOut }, `Sign out ${auth.email ?? ""}`)
          : h("button", { onclick: forgetToken }, "Forget token"),
    ),
  );
}

async function signOut() {
  await attempt(() => send("POST", "/auth/logout"));
  location.href = "/";
}

function forgetToken() {
  localStorage.removeItem("bott.token");
  location.href = "/";
}

function bar(title, subtitle, ...actions) {
  return h(
    "header",
    { class: "bar" },
    h(
      "button",
      {
        class: "btn menu-btn",
        "aria-label": "Open the menu",
        onclick: () => $("shell").classList.toggle("menu-open"),
      },
      "☰",
    ),
    h(
      "div",
      { class: "title" },
      h("strong", null, title),
      subtitle ? h("span", null, subtitle) : null,
    ),
    h("div", { class: "actions" }, actions),
  );
}

// ---------- new bot ----------

function dialog(title, body, actions) {
  const box = h(
    "dialog",
    null,
    h("h2", null, title),
    body,
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:16px" }, actions),
  );
  document.body.append(box);
  box.addEventListener("close", () => box.remove());
  box.showModal();
  return box;
}

function newBot() {
  const name = h("input", { maxlength: 60, placeholder: "Inbox triage" });
  const role = h("textarea", {
    rows: 3,
    maxlength: 10000,
    placeholder: "Sorts new mail every morning and flags what needs me",
  });
  const problem = h("p", { class: "error-text" });
  const box = dialog(
    "New bot",
    h(
      "div",
      { class: "stack" },
      h("label", { class: "field" }, "Name", name),
      h("label", { class: "field" }, "What it does", role),
      problem,
    ),
    [
      h("button", { class: "btn", onclick: () => box.close() }, "Cancel"),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            try {
              const bot = await send("POST", "/api/bots", {
                name: name.value.trim(),
                role: role.value.trim(),
              });
              box.close();
              await refreshBots();
              go(`#/chat/${bot.id}`);
            } catch (error) {
              problem.textContent = error.message;
            }
          },
        },
        "Create",
      ),
    ],
  );
  name.focus();
}

// ---------- chat ----------

async function showChat(botId) {
  state.view = "chat";
  state.botId = botId;
  const bot = botById(botId);
  drawSide();
  const chat = chatOf(botId);
  const thread = h("div", {
    class: "thread",
    id: "thread",
    role: "log",
    "aria-label": `Conversation with ${bot.name}`,
  });
  const main = $("main");
  clear(
    main,
    bar(
      bot.name,
      chatSubtitle(bot),
      h("button", { class: "btn", onclick: () => go(`#/bot/${bot.id}`) }, "Profile"),
      h("button", { class: "btn", onclick: () => clearChat(bot) }, "Clear chat"),
      h(
        "button",
        {
          class: `btn${state.workspaceOpen ? " chip on" : ""}`,
          id: "workspace-toggle",
          onclick: toggleWorkspace,
        },
        "Workspace",
      ),
    ),
    h(
      "div",
      { class: "chat" },
      h("div", { class: "thread-wrap" }, thread, composer(bot)),
      h("aside", {
        class: `workspace${state.workspaceOpen ? "" : " hidden"}`,
        id: "workspace",
        "aria-label": "Workspace",
      }),
    ),
  );
  if (!chat.loaded) {
    thread.append(h("p", { class: "muted" }, "Loading the conversation…"));
    await loadChat(botId);
  }
  if (state.botId !== botId || state.view !== "chat") return;
  drawThread(true);
  drawWorkspace();
  if (state.unread[botId]) {
    state.unread[botId] = 0;
    drawSide();
  }
}

function chatSubtitle(bot) {
  const model = modelName() ? ` · ${modelName()}` : "";
  return `${bot.chief ? "Leads the team" : bot.role}${model}`;
}

/** Empties a bot's chat on the server and here; its notes, memory and files are kept. */
async function clearChat(bot) {
  if (!confirm(`Clear the chat with ${bot.name}? It starts fresh; notes and memory stay.`)) return;
  const done = await attempt(() => send("DELETE", `/api/bots/${bot.id}/messages`));
  if (!done) return;
  const chat = chatOf(bot.id);
  chat.entries = [];
  chat.loaded = true;
  drawThread(true);
  toast("Chat cleared");
}

async function loadChat(botId) {
  const chat = chatOf(botId);
  const [history, running, waiting] = await Promise.all([
    get(`/api/bots/${botId}/messages`).catch(() => []),
    get(`/api/runs?bot=${encodeURIComponent(botId)}`).catch(() => []),
    get("/api/approvals").catch(() => []),
  ]);
  // Each Google account picks its own model; a token server takes it from its settings.
  if (!state.model && auth.mode === "google") {
    state.model = await get("/api/account/model").catch(() => null);
  }
  chat.entries = history.map((message) =>
    message.role === "user"
      ? { kind: "user", text: message.text }
      : { kind: "answer", text: message.text, details: message.details ?? null },
  );
  chat.loaded = true;
  if (history.length === 0 && (auth.mode !== "google" || state.model?.model)) {
    const greeting = await send("POST", `/api/bots/${botId}/greeting`).catch(() => null);
    if (greeting?.text) chat.entries.push({ kind: "answer", text: greeting.text });
  }
  for (const run of running) {
    const record = trackRun(run.id, botId);
    for (const approval of waiting.filter((a) => a.run === run.id)) addApproval(record, approval);
  }
}

function drawThread(toBottom = false) {
  const thread = $("thread");
  if (!thread || state.view !== "chat") return;
  const near = toBottom || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120;
  const bot = botById(state.botId);
  const chat = chatOf(state.botId);
  const nodes = chat.entries.map((entry) => {
    if (entry.kind === "user") return h("div", { class: "msg user" }, entry.text);
    if (entry.kind === "answer")
      return h(
        "div",
        { class: "msg bot" },
        h("div", { class: "who" }, avatar(bot, 18), bot.name),
        entry.details ? pastDetails(entry.details) : null,
        markdown(entry.text),
        h("div", { class: "runline" }, copyButton(entry.text)),
      );
    if (entry.kind === "run") return drawRun(state.runs.get(entry.run), bot);
    return null;
  });
  const onlyGreeting = chat.entries.length <= 1 && chat.entries.every((e) => e.kind === "answer");
  if (onlyGreeting) nodes.push(starters(bot));
  clear(thread, nodes.length ? nodes : h("p", { class: "muted" }, `Say hello to ${bot.name}.`));
  if (near) thread.scrollTop = thread.scrollHeight;
}

function drawRun(run, bot) {
  if (!run) return null;
  const parts = [];
  parts.push(
    h(
      "div",
      { class: "who" },
      avatar(bot, 18),
      bot.name,
      run.started ? ` · ${clock(run.started)}` : "",
    ),
  );
  if (run.steps.length) {
    parts.push(
      h(
        "div",
        { class: "steps", "aria-label": "Steps" },
        run.steps.map((step) => stepRow(step.tool, step.status)),
      ),
    );
  }
  for (const note of run.notices) parts.push(h("div", { class: "notice" }, note));
  for (const approval of run.approvals) parts.push(drawApproval(approval));
  for (const secret of run.secrets) parts.push(drawSecret(secret, run));
  const text = run.answer ?? run.partial;
  if (text) parts.push(markdown(text));
  const status = run.active
    ? h(
        "div",
        { class: "runline" },
        h("span", { class: "pill live" }, run.status === "queued" ? "waiting to start" : "working"),
        h("button", { class: "btn small", onclick: () => stopRun(run) }, "Stop"),
      )
    : run.status && run.status !== "completed"
      ? h(
          "div",
          { class: "runline" },
          h("span", { class: "pill bad" }, describeEnd(run.status)),
          run.prompt
            ? h(
                "button",
                { class: "btn small", onclick: () => sendMessage(run.bot, run.prompt) },
                "Try again",
              )
            : null,
          text ? copyButton(text) : null,
        )
      : text
        ? h("div", { class: "runline" }, copyButton(text))
        : null;
  if (status) parts.push(status);
  if (typeof run.cost === "number" && run.cost > 0 && !run.active) {
    parts.push(
      h(
        "div",
        { class: "cost" },
        `${run.model ?? ""} $${run.cost.toFixed(run.cost < 0.1 ? 3 : 2)} this run`,
      ),
    );
  }
  return h("div", { class: "msg bot" }, parts);
}

/** A button that copies a reply's text, saying so for a moment once it has. */
function copyButton(text) {
  const button = h("button", { class: "btn link small", type: "button" }, "Copy");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy failed";
    }
    setTimeout(() => {
      button.textContent = "Copy";
    }, 1600);
  });
  return button;
}

/** One step of a run: how it went, and what it did in plain words (the tool's own name on hover). */
function stepRow(tool, status) {
  const cls = status === "running" ? "running" : status === "failed" ? "failed" : "done";
  const said = status === "running" ? "running" : status === "failed" ? "failed" : "done";
  return h(
    "div",
    { class: "step" },
    h("span", { class: `state ${cls}` }, said),
    h("span", { class: "what", title: tool }, stepLabel(tool)),
  );
}

/** Plain words for each of bott's own tools. */
const STEP_WORDS = {
  Bash: "Command on its computer",
  Read: "Opened a file",
  Write: "Saved a file",
  Edit: "Changed a file",
  claude_code: "Coding with Claude Code",
  web_search: "Web search",
  Tavily: "Web search",
  Exa: "Web search",
  web_scrape: "Reading a web page",
  browser_open: "Browser: opened a page",
  browser_click: "Browser: clicked",
  browser_type: "Browser: typed",
  browser_snapshot: "Browser: looked at the page",
  load_plugin: "Getting an app ready",
  delegate_task: "Handed work to a teammate",
  spawn_agent: "Started a helper",
  spawn_writer_agent: "Started a writing helper",
  check_task: "Checked a task",
  list_tasks: "Looked over tasks",
  cancel_task: "Stopped a task",
  list_bots: "Looked at the team",
  create_bot: "Added a bot to the team",
  update_bot: "Changed a teammate's setup",
  update_own_bot: "Changed its own setup",
  schedule_job: "Put something on the schedule",
  list_scheduled_jobs: "Looked at the schedule",
  cancel_scheduled_job: "Took something off the schedule",
  read_memory: "Looked at its memory",
  write_memory: "Updated its memory",
  write_facts: "Updated its facts",
  write_how_i_work: "Updated how it works",
  write_knowledge: "Updated its facts",
  write_preferences: "Updated how it works",
  list_notes: "Looked at its notes",
  read_note: "Read a note",
  write_note: "Wrote a note",
  delete_note: "Removed a note",
  write_skill: "Saved a skill",
  search_history: "Searched earlier chats",
  mailbox: "Its email inbox",
};

/** A tool name in plain words: bott's own tools by name, an app's as "App: action". */
function stepLabel(tool) {
  const name = String(tool ?? "");
  if (STEP_WORDS[name]) return STEP_WORDS[name];
  // Steps a subscription plan's CLI took come already named, such as "Codex: command".
  if (name.includes(": ")) return name;
  const cut = name.indexOf("_");
  const app = (cut > 0 ? name.slice(0, cut) : name).toLowerCase();
  const action =
    cut > 0
      ? name
          .slice(cut + 1)
          .toLowerCase()
          .replaceAll("_", " ")
      : "";
  const title = APP_NAMES[app] ?? (app ? app[0].toUpperCase() + app.slice(1) : "Step");
  return action ? `${title}: ${action}` : title;
}

/** What an earlier reply's run did, folded away under one line. */
function pastDetails(details) {
  const steps = Array.isArray(details.steps) ? details.steps : [];
  const approvals = Array.isArray(details.approvals) ? details.approvals : [];
  if (steps.length === 0 && approvals.length === 0) return null;
  const failed = steps.filter((s) => s.failed).length;
  const summary = [
    steps.length ? `${steps.length} step${steps.length === 1 ? "" : "s"}` : "",
    failed ? `${failed} failed` : "",
    approvals.length ? `${approvals.length} needed your OK` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return h(
    "details",
    { class: "past" },
    h("summary", null, summary),
    steps.length
      ? h(
          "div",
          { class: "steps" },
          steps.map((s) => stepRow(s.tool, s.failed ? "failed" : "finished")),
        )
      : null,
    approvals.map((a) =>
      h(
        "div",
        { class: "notice" },
        `${stepLabel(a.tool)}: ${a.allowed === true ? "you allowed it" : a.allowed === false ? "you said no" : "no answer"}`,
      ),
    ),
  );
}

/** Three ready tasks for an empty chat; a click puts one in the message box to send or change. */
function starters(bot) {
  const ideas = [
    "Look over my calendar for this week and tell me what needs preparing",
    "Find the three most useful recent articles on a topic I name, with a short summary of each",
    "Every weekday at 8:00, send me a short brief of what needs me today",
  ];
  return h(
    "div",
    { class: "starters", "aria-label": "Ideas to start with" },
    h("span", { class: "muted small" }, `Some things ${bot.name} can do:`),
    ideas.map((idea) =>
      h(
        "button",
        {
          class: "starter",
          type: "button",
          onclick: () => {
            const box = $("message");
            if (!box) return;
            box.value = idea;
            box.focus();
            box.dispatchEvent(new Event("input"));
          },
        },
        idea,
      ),
    ),
  );
}

function describeEnd(status) {
  return (
    {
      failed: "Something went wrong",
      cancelled: "Cancelled",
      stopped: "Stopped",
      uncertain: "Ended without a clear result",
      delivery_failed: "The answer could not be delivered",
    }[status] ?? status
  );
}

function drawApproval(approval) {
  const left = Math.max(0, Math.round(approval.expires - Date.now() / 1000));
  const time = h(
    "span",
    { class: "time" },
    approval.decided
      ? approval.allowed
        ? "allowed"
        : "denied"
      : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left`,
  );
  if (!approval.decided) approval.timeNode = time;
  return h(
    "div",
    {
      class: `approval${approval.decided ? " done" : ""}`,
      role: "group",
      "aria-label": "Needs your OK",
    },
    h("div", { class: "head" }, h("span", { class: "label" }, "Needs your OK"), time),
    h("div", null, h("strong", { class: "mono" }, approval.tool)),
    approval.preview ? h("pre", null, approval.preview) : null,
    approval.decided
      ? null
      : h(
          "div",
          { class: "row wrap" },
          h("button", { class: "btn primary", onclick: () => decide(approval, true) }, "Allow"),
          h("button", { class: "btn", onclick: () => decide(approval, false) }, "Deny"),
        ),
  );
}

async function decide(approval, allow) {
  const done = await attempt(() => send("POST", "/api/approvals", { id: approval.id, allow }));
  if (done) {
    approval.decided = true;
    approval.allowed = allow;
    drawThread();
  }
}

function drawSecret(secret, run) {
  if (secret.done) {
    return h(
      "div",
      { class: "notice" },
      secret.given ? `${secret.name} was given.` : `${secret.name} was not given.`,
    );
  }
  const value = h("input", { type: "password", autocomplete: "off", placeholder: secret.name });
  return h(
    "form",
    {
      class: "approval",
      onsubmit: async (event) => {
        event.preventDefault();
        if (!value.value) return;
        const saved = await attempt(() =>
          send("PUT", `/api/bots/${run.bot}/secrets/${encodeURIComponent(secret.name)}`, {
            value: value.value,
          }),
        );
        if (saved) {
          secret.done = true;
          secret.given = true;
          drawThread();
        }
      },
    },
    h("div", { class: "head" }, h("span", { class: "label" }, "The bot asks for a secret")),
    h(
      "div",
      null,
      h("strong", { class: "mono" }, secret.name),
      secret.reason ? ` — ${secret.reason}` : "",
    ),
    h(
      "div",
      { class: "row" },
      value,
      h("button", { class: "btn primary", type: "submit" }, "Give"),
    ),
    h(
      "p",
      { class: "muted small", style: "margin:0" },
      "It is sealed for this bot and never shown to the model.",
    ),
  );
}

function composer(bot) {
  const chat = chatOf(bot.id);
  const input = h("textarea", {
    id: "message",
    rows: 2,
    maxlength: 16000,
    placeholder: `Message ${bot.name}`,
    "aria-label": `Message ${bot.name}`,
  });
  const files = h("div", { class: "files" });
  const picker = h("input", {
    type: "file",
    multiple: true,
    class: "hidden",
    onchange: () => {
      chat.files.push(...picker.files);
      picker.value = "";
      drawFiles();
    },
  });
  const drawFiles = () =>
    clear(
      files,
      chat.files.map((file, i) =>
        h(
          "span",
          { class: "file" },
          file.name,
          h(
            "button",
            {
              type: "button",
              "aria-label": `Remove ${file.name}`,
              onclick: () => {
                chat.files.splice(i, 1);
                drawFiles();
              },
            },
            "×",
          ),
        ),
      ),
    );
  drawFiles();
  const submit = async (event) => {
    event?.preventDefault();
    const text = input.value.trim();
    if (!text && chat.files.length === 0) return;
    input.value = "";
    await sendMessage(bot.id, text);
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) submit(event);
  });
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
  });
  const busy = [...state.runs.values()].some((run) => run.bot === bot.id && run.active);
  return h(
    "form",
    { class: "composer", onsubmit: submit },
    h(
      "span",
      { class: "hint" },
      busy ? "Joins the task it is working on" : "Enter to send, Shift+Enter for a new line",
    ),
    input,
    files,
    h(
      "div",
      { class: "row" },
      picker,
      h(
        "button",
        { type: "button", class: "btn small", onclick: () => picker.click() },
        "Attach file",
      ),
      h("span", { class: "cost grow" }, modelName()),
      h("button", { type: "submit", class: "btn accent" }, "Send"),
    ),
  );
}

/** The last messages, for a hosted server that keeps no session between requests. */
function earlier(botId) {
  return chatOf(botId)
    .entries.flatMap((entry) => {
      if (entry.kind === "user") return [{ role: "user", content: entry.text }];
      if (entry.kind === "answer") return [{ role: "assistant", content: entry.text }];
      const run = state.runs.get(entry.run);
      return run?.answer ? [{ role: "assistant", content: run.answer }] : [];
    })
    .filter((message) => message.content)
    .slice(-20)
    .map((message) => ({ role: message.role, content: message.content.slice(0, 4000) }));
}

async function sendMessage(botId, text) {
  const chat = chatOf(botId);
  const conversation = earlier(botId);
  const files = chat.files.splice(0);
  const shown = files.length
    ? `${text}${text ? "\n" : ""}📎 ${files.map((file) => file.name).join(", ")}`
    : text;
  chat.entries.push({ kind: "user", text: shown });
  drawThread(true);
  try {
    let run;
    if (files.length) {
      const form = new FormData();
      for (const file of files) form.append("file", file, file.name);
      if (text) form.append("text", text);
      form.append("bot", botId);
      if (conversation.length) form.append("conversation", JSON.stringify(conversation));
      run = await api("POST", "/api/uploads", form);
    } else {
      run = await send("POST", "/api/runs", { text, bot: botId, conversation });
    }
    const record = trackRun(run.id, botId);
    // Kept so a run that fails can be sent again as it was; files are not sent twice.
    if (!files.length) record.prompt = text;
    drawThread(true);
  } catch (error) {
    if (error.status === 409 && /model/i.test(error.message)) {
      toast("Choose a model and add its key in Settings first", true);
      setTimeout(() => go("#/settings/model"), 800);
    } else {
      toast(error.message, true);
    }
  }
}

/** Starts following a run: its steps, text, approvals and end. */
function trackRun(runId, botId) {
  if (state.runs.has(runId)) return state.runs.get(runId);
  const run = {
    id: runId,
    bot: botId,
    active: true,
    status: "queued",
    steps: [],
    notices: [],
    approvals: [],
    secrets: [],
    partial: "",
    answer: null,
    cost: null,
    started: null,
    seq: 0,
    abort: new AbortController(),
  };
  state.runs.set(runId, run);
  chatOf(botId).entries.push({ kind: "run", run: runId });
  streamRun(run);
  if (!state.workspaceRun) state.workspaceRun = runId;
  drawSide();
  return run;
}

async function streamRun(run) {
  let tries = 0;
  while (run.active && tries < 30) {
    try {
      await follow(
        `/api/runs/${run.id}/events?after=${run.seq}`,
        (event, id) => {
          if (id && /^\d+$/.test(id)) run.seq = Number(id);
          onRunEvent(run, event);
        },
        run.abort.signal,
      );
      tries = 0;
    } catch (error) {
      if (run.abort.signal.aborted) return;
      tries++;
      if (error.status === 404) break;
    }
    if (run.active)
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** tries, 15000)));
  }
  if (run.active) {
    const latest = await get(`/api/runs/${run.id}`).catch(() => null);
    if (latest) finishRun(run, latest);
  }
}

let redraw = 0;
function soon() {
  if (redraw) return;
  redraw = requestAnimationFrame(() => {
    redraw = 0;
    if (state.view === "chat") drawThread();
  });
}

function onRunEvent(run, event) {
  switch (event.type) {
    case "run_queued":
      run.status = "queued";
      break;
    case "run_started":
      run.status = "running";
      run.started ??= Date.now() / 1000;
      break;
    case "assistant_text":
      run.partial = event.text ?? "";
      break;
    case "tool_started":
      run.steps.push({ id: event.id, tool: event.tool, status: "running" });
      break;
    case "tool_finished": {
      const step = run.steps.find((s) => s.id === event.id);
      if (step) step.status = event.failed ? "failed" : "finished";
      else
        run.steps.push({
          id: event.id,
          tool: event.tool,
          status: event.failed ? "failed" : "finished",
        });
      break;
    }
    case "approval_requested":
      addApproval(run, event);
      break;
    case "approval_resolved": {
      const found = run.approvals.find((a) => a.id === event.id);
      if (found) {
        found.decided = true;
        found.allowed = event.allowed;
      }
      break;
    }
    case "notice":
      run.notices.push(event.text);
      break;
    case "secret_requested":
      if (!run.secrets.some((s) => s.id === event.id))
        run.secrets.push({ id: event.id, name: event.name, reason: event.reason, done: false });
      break;
    case "secret_resolved": {
      const found = run.secrets.find((s) => s.id === event.id);
      if (found) Object.assign(found, { done: true, given: event.given });
      break;
    }
    case "run_joined":
      // This message went into another run that answers it; follow that one instead.
      if (event.run && event.run !== run.id) {
        run.active = false;
        run.joined = event.run;
        removeRunEntry(run);
        if (!state.runs.has(event.run)) trackRun(event.run, run.bot);
      }
      break;
    case "run_usage":
      if (typeof event.cost_usd === "number") run.cost = event.cost_usd;
      break;
    case "run_finished":
      finishRun(run, event);
      break;
    default:
      return;
  }
  soon();
  if (state.workspaceRun === run.id) drawWorkspaceSoon();
}

function addApproval(run, approval) {
  if (run.approvals.some((a) => a.id === approval.id)) return;
  run.approvals.push({
    id: approval.id,
    tool: approval.tool,
    preview: approval.preview,
    expires: approval.expires,
    decided: false,
  });
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    new Notification("bott needs your OK", {
      body: `${botById(run.bot)?.name ?? "A bot"}: ${approval.tool}`,
    });
  }
}

function removeRunEntry(run) {
  const chat = chatOf(run.bot);
  chat.entries = chat.entries.filter((entry) => !(entry.kind === "run" && entry.run === run.id));
}

function finishRun(run, result) {
  run.active = false;
  run.status = result.status ?? "completed";
  run.answer = result.answer ?? (run.partial || null);
  if (result.usage && typeof result.usage.cost_usd === "number") run.cost = result.usage.cost_usd;
  run.model = modelName() || null;
  run.abort.abort();
  for (const approval of run.approvals) approval.decided ||= false;
  soon();
  drawSide();
  if (state.botId !== run.bot || state.view !== "chat") {
    state.unread[run.bot] = (state.unread[run.bot] ?? 0) + 1;
    drawSide();
  }
}

async function stopRun(run) {
  await attempt(() => send("POST", `/api/runs/${run.id}/stop`));
}

/** The main conversation's live stream: picks up runs started elsewhere, such as by a schedule. */
async function watchMain() {
  for (;;) {
    try {
      await follow("/api/stream", (event) => {
        if (event.type === "approval") {
          const run =
            state.runs.get(event.run) ??
            (event.bot && botById(event.bot) ? trackRun(event.run, event.bot) : null);
          if (run) {
            addApproval(run, event);
            soon();
          }
        }
      });
    } catch {
      /* reconnect below */
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

// Countdowns on open approvals.
setInterval(() => {
  for (const run of state.runs.values()) {
    for (const approval of run.approvals) {
      if (approval.decided || !approval.timeNode?.isConnected) continue;
      const left = Math.max(0, Math.round(approval.expires - Date.now() / 1000));
      approval.timeNode.textContent =
        left > 0
          ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left`
          : "timed out";
    }
  }
}, 1000);

// ---------- workspace: what the bot's browser shows ----------

function toggleWorkspace() {
  state.workspaceOpen = !state.workspaceOpen;
  $("workspace")?.classList.toggle("hidden", !state.workspaceOpen);
  $("workspace-toggle")?.classList.toggle("on", state.workspaceOpen);
  $("workspace-toggle")?.classList.toggle("chip", state.workspaceOpen);
  drawWorkspace();
}

let workspaceTimer = 0;
function drawWorkspaceSoon() {
  if (!workspaceTimer)
    workspaceTimer = setTimeout(() => {
      workspaceTimer = 0;
      drawWorkspace();
    }, 1500);
}

async function drawWorkspace() {
  const pane = $("workspace");
  if (!pane || !state.workspaceOpen) return;
  const runs = [...state.runs.values()].filter((run) => run.bot === state.botId);
  const run = runs.find((r) => r.active) ?? runs.at(-1);
  const head = h(
    "div",
    { class: "row" },
    h("strong", null, "Workspace"),
    h(
      "button",
      { class: "btn small", style: "margin-left:auto", onclick: toggleWorkspace },
      "Close",
    ),
  );
  if (!run) {
    clear(
      pane,
      head,
      h(
        "div",
        { class: "screen" },
        h(
          "div",
          { class: "blank" },
          "When this bot opens a web page during a task, you can watch it here.",
        ),
      ),
    );
    return;
  }
  const steps = h(
    "div",
    { class: "steps" },
    run.steps.slice(-8).map((step) => stepRow(step.tool, step.status)),
  );
  let view;
  try {
    view = await get(`/api/runs/${run.id}/browser`);
  } catch {
    view = null;
  }
  if (!$("workspace")) return;
  let screen;
  if (view?.image?.data) {
    screen = h(
      "div",
      { class: "screen" },
      h("div", { class: "url" }, "Snapshot"),
      h("img", {
        alt: "What the bot's browser shows",
        src: `data:${view.image.type};base64,${view.image.data}`,
      }),
    );
  } else if (view?.url) {
    screen = h(
      "div",
      { class: "screen" },
      h(
        "div",
        { class: "blank" },
        h(
          "div",
          { class: "stack" },
          h("span", null, "This browser can be watched live."),
          h(
            "a",
            {
              class: "btn primary",
              href: view.url,
              target: "_blank",
              rel: "noopener noreferrer",
              style: "text-decoration:none;display:inline-grid;place-items:center",
            },
            "Open the live view",
          ),
        ),
      ),
    );
  } else {
    screen = h(
      "div",
      { class: "screen" },
      h(
        "div",
        { class: "blank" },
        run.active ? "No web page open in this task yet." : "This task has ended.",
      ),
    );
  }
  clear(
    pane,
    head,
    screen,
    run.steps.length ? h("div", { class: "muted small" }, "Latest steps") : null,
    run.steps.length ? steps : null,
  );
  if (run.active) drawWorkspaceSoon();
}

// ---------- bot profile ----------

/** Parts that belong to a Google account; a server opened with a token has none of them. */
const ACCOUNT_ONLY = new Set(["apps", "secrets", "model", "browser", "computer"]);
const shown = ([id]) => auth.mode === "google" || !ACCOUNT_ONLY.has(id);

const BOT_TABS = [
  ["memory", "Memory"],
  ["profile", "Profile"],
  ["apps", "Apps"],
  ["skills", "Skills"],
  ["secrets", "Secrets"],
  ["backup", "Backup"],
];

async function showBot(botId, tab) {
  state.view = "bot";
  state.botId = botId;
  state.tab = tab;
  const bot = botById(botId);
  drawSide();
  const body = h("div", { class: "page-inner" });
  clear(
    $("main"),
    bar(
      bot.name,
      bot.chief ? "Leads the team" : bot.role,
      h("button", { class: "btn", onclick: () => go(`#/chat/${bot.id}`) }, "Open chat"),
    ),
    h(
      "div",
      { class: "page" },
      h(
        "div",
        { class: "page-inner" },
        h(
          "nav",
          { class: "tabs", "aria-label": "Bot sections" },
          BOT_TABS.filter(shown).map(([id, label]) =>
            h(
              "button",
              {
                class: tab === id ? "on" : "",
                "aria-current": tab === id ? "page" : null,
                onclick: () => go(`#/bot/${bot.id}/${id}`),
              },
              label,
            ),
          ),
        ),
        body,
      ),
    ),
  );
  body.append(h("p", { class: "muted" }, "Loading…"));
  const draw =
    {
      memory: botMemory,
      profile: botProfile,
      apps: botApps,
      skills: botSkills,
      secrets: botSecrets,
      backup: botBackup,
    }[tab] ?? botMemory;
  try {
    await draw(bot, body);
  } catch (error) {
    clear(
      body,
      h(
        "p",
        { class: "error-text" },
        error.status === 404 ? "This part is not available on this server." : error.message,
      ),
    );
  }
}

async function botMemory(bot, body) {
  const [files, notes, tidy] = await Promise.all([
    get(`/api/bots/${bot.id}/memory`),
    get(`/api/bots/${bot.id}/notes`).catch(() => []),
    get(`/api/bots/${bot.id}/tidy`).catch(() => null),
  ]);
  const editors = Object.entries(files).map(([file, text]) => {
    const area = h("textarea", { class: "code", spellcheck: false, "aria-label": file }, text);
    const status = h("span", { class: "muted small" }, `${text.length} characters`);
    area.addEventListener("input", () => (status.textContent = "Not saved"));
    return h(
      "div",
      { class: "card stack" },
      h(
        "div",
        { class: "row" },
        h("span", { class: "mono" }, file),
        h("span", { class: "grow" }),
        status,
        h(
          "button",
          {
            class: "btn small primary",
            onclick: async () => {
              const saved = await attempt(() =>
                send("PUT", `/api/bots/${bot.id}/memory`, { file, text: area.value }),
              );
              if (saved) status.textContent = "Saved";
            },
          },
          "Save",
        ),
      ),
      h(
        "p",
        { class: "muted small", style: "margin:0" },
        file.startsWith("HOW")
          ? "How you like things done. The bot reads this before every task."
          : "Short, checked facts the bot keeps. Topic notes are listed below.",
      ),
      area,
    );
  });
  const noteList = notes.length
    ? h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          null,
          h(
            "thead",
            null,
            h("tr", null, h("th", null, "Note"), h("th", null, "Summary"), h("th", null, "Size")),
          ),
          h(
            "tbody",
            null,
            notes.map((note) =>
              h(
                "tr",
                null,
                h(
                  "td",
                  { class: "mono" },
                  h(
                    "button",
                    { class: "btn link", onclick: () => openNote(bot, note.name) },
                    note.name,
                  ),
                ),
                h("td", null, note.summary),
                h("td", { class: "muted" }, `${Math.ceil(note.bytes / 1024)} KB`),
              ),
            ),
          ),
        ),
      )
    : h("div", { class: "empty" }, "No topic notes yet. The bot writes them as it learns.");
  const tidyBox = tidy
    ? h(
        "div",
        { class: "card row wrap" },
        h(
          "div",
          { class: "grow" },
          h("strong", null, "Nightly tidy-up"),
          h(
            "p",
            { class: "muted small", style: "margin:2px 0 0" },
            tidy.lastRun
              ? `Last ran ${ago(tidy.lastRun)}${tidy.lastStatus ? ` · ${tidy.lastStatus}` : ""}`
              : "Rewrites memory each night: keeps what is true, merges repeats, moves detail into notes.",
          ),
        ),
        toggle(tidy.enabled, async (on) =>
          send("PUT", `/api/bots/${bot.id}/tidy`, { enabled: on }),
        ),
      )
    : null;
  clear(
    body,
    h(
      "div",
      { class: "grid", style: "grid-template-columns:repeat(auto-fit,minmax(320px,1fr))" },
      editors,
    ),
    tidyBox,
    h("h3", { style: "margin:4px 0 0;font-size:15px" }, "Topic notes"),
    noteList,
  );
}

function toggle(on, change) {
  const box = h("input", { type: "checkbox", checked: Boolean(on), role: "switch" });
  const word = h("span", { class: "muted" }, on ? "On" : "Off");
  box.addEventListener("change", async () => {
    box.disabled = true;
    const ok = await attempt(() => change(box.checked));
    if (ok === undefined) box.checked = !box.checked;
    word.textContent = box.checked ? "On" : "Off";
    box.disabled = false;
  });
  return h("label", { class: "toggle" }, box, word);
}

async function openNote(bot, name) {
  const note = await attempt(() => get(`/api/bots/${bot.id}/notes/${encodeURIComponent(name)}`));
  if (!note) return;
  const box = dialog(
    note.name,
    h("div", { style: "max-height:60vh;overflow:auto" }, markdown(note.text)),
    [h("button", { class: "btn", onclick: () => box.close() }, "Close")],
  );
}

function botProfile(bot, body) {
  const name = h("input", { value: bot.name, maxlength: 60 });
  const role = h("textarea", { rows: 2 }, bot.role);
  const instructions = h(
    "textarea",
    { rows: 6, placeholder: "Anything it should always do or avoid" },
    bot.instructions ?? "",
  );
  const style = h(
    "select",
    null,
    ["direct", "thoughtful", "upbeat", "custom"].map((s) =>
      h("option", { value: s, selected: bot.style === s }, s[0].toUpperCase() + s.slice(1)),
    ),
  );
  const color = h("input", {
    type: "color",
    value: /^#[0-9a-f]{6}$/i.test(bot.color ?? "") ? bot.color : "#6f84ff",
    style: "width:60px;padding:2px;height:38px",
  });
  const shape = h(
    "select",
    null,
    ["orb", "diamond", "square"].map((s) =>
      h("option", { value: s, selected: bot.shape === s }, s[0].toUpperCase() + s.slice(1)),
    ),
  );
  const status = h("span", { class: "muted small grow" });
  const save = async () => {
    const patch = {
      name: name.value.trim(),
      role: role.value.trim(),
      instructions: instructions.value,
      style: style.value,
      color: color.value,
      shape: shape.value,
    };
    const updated = await attempt(() => send("PATCH", `/api/bots/${bot.id}`, patch));
    if (updated) {
      status.textContent = "Saved";
      await refreshBots();
    }
  };
  const remove = async () => {
    if (!confirm(`Delete ${bot.name}? Its chats, memory and schedules go with it.`)) return;
    const done = await attempt(() => send("DELETE", `/api/bots/${bot.id}`));
    if (done) {
      await refreshBots();
      go("#/chat");
    }
  };
  clear(
    body,
    h(
      "div",
      { class: "card stack" },
      h(
        "div",
        { class: "grid" },
        h("label", { class: "field" }, "Name", name),
        h("label", { class: "field" }, "Tone", style),
      ),
      h("label", { class: "field" }, "What it does", role),
      h("label", { class: "field" }, "Standing instructions", instructions),
      h(
        "div",
        { class: "row wrap" },
        h("label", { class: "field" }, "Colour", color),
        h("label", { class: "field" }, "Shape", shape),
        h(
          "span",
          { style: "margin-top:20px" },
          avatar({ color: color.value, shape: shape.value }, 34),
        ),
      ),
    ),
    h(
      "div",
      { class: "savebar" },
      status,
      bot.chief ? null : h("button", { class: "btn danger", onclick: remove }, "Delete bot"),
      h("button", { class: "btn primary", onclick: save }, "Save changes"),
    ),
  );
}

async function botApps(bot, body) {
  const apps = await get("/api/apps");
  const rows = apps
    .filter((app) => app.configured || app.connected)
    .map((app) => {
      const grant = app.bots.find((b) => b.id === bot.id);
      return h(
        "div",
        { class: "tile" },
        h(
          "div",
          { class: "row" },
          h("strong", null, appName(app.id)),
          h(
            "span",
            { class: `pill ${app.connected ? "ok" : ""}`, style: "margin-left:auto" },
            app.connected ? "connected" : "not connected",
          ),
        ),
        app.connected
          ? h(
              "div",
              { class: "row" },
              h("span", { class: "muted small grow" }, "This bot may use it"),
              toggle(grant?.enabled, (on) =>
                send("PUT", `/api/apps/${app.id}/bots/${bot.id}`, { enabled: on }),
              ),
            )
          : h(
              "button",
              { class: "btn small", onclick: () => go("#/settings/apps") },
              "Connect in Settings",
            ),
      );
    });
  clear(
    body,
    h(
      "p",
      { class: "muted", style: "margin:0" },
      "Choose which of your connected apps this bot may use.",
    ),
    rows.length
      ? h("div", { class: "grid" }, rows)
      : h("div", { class: "empty" }, "No apps are set up on this server yet."),
  );
}

const APP_NAMES = {
  github: "GitHub",
  gmail: "Gmail",
  calendar: "Google Calendar",
  drive: "Google Drive",
  contacts: "Google Contacts",
  tasks: "Google Tasks",
  docs: "Google Docs",
  sheets: "Google Sheets",
  notion: "Notion",
  linear: "Linear",
  todoist: "Todoist",
  telegram: "Telegram",
  granola: "Granola",
  tinyfish: "TinyFish",
  bland: "Bland",
  mailbox: "Bot email",
};
const appName = (id) => APP_NAMES[id] ?? id[0].toUpperCase() + id.slice(1);

async function botSkills(bot, body) {
  const skills = await get(`/api/bots/${bot.id}/skills`);
  const rows = skills.map((skill) =>
    h(
      "tr",
      null,
      h("td", { class: "mono" }, skill.name),
      h("td", null, skill.description),
      h("td", { class: "muted" }, skill.managed ? "shared" : "this bot"),
      h(
        "td",
        { class: "actions" },
        skill.managed
          ? null
          : h(
              "button",
              {
                class: "btn small danger",
                onclick: async () => {
                  if (!confirm(`Remove the skill ${skill.name}?`)) return;
                  if (
                    await attempt(() =>
                      send(
                        "DELETE",
                        `/api/bots/${bot.id}/skills/${encodeURIComponent(skill.name)}`,
                      ),
                    )
                  )
                    showBot(bot.id, "skills");
                },
              },
              "Remove",
            ),
      ),
    ),
  );
  clear(
    body,
    h(
      "p",
      { class: "muted", style: "margin:0" },
      "Skills are written instructions a bot loads when a task calls for them. Bots can write their own.",
    ),
    rows.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            null,
            h(
              "thead",
              null,
              h(
                "tr",
                null,
                h("th", null, "Skill"),
                h("th", null, "What it is for"),
                h("th", null, "Kept by"),
                h("th"),
              ),
            ),
            h("tbody", null, rows),
          ),
        )
      : h("div", { class: "empty" }, "No skills yet."),
  );
}

async function botSecrets(bot, body) {
  const { names } = await get(`/api/bots/${bot.id}/secrets`);
  const name = h("input", {
    placeholder: "SERVICE_TOKEN",
    pattern: "[A-Z][A-Z0-9_]{0,63}",
    style: "text-transform:uppercase",
  });
  const value = h("input", { type: "password", autocomplete: "off", placeholder: "Value" });
  clear(
    body,
    h(
      "p",
      { class: "muted", style: "margin:0" },
      "Secrets reach this bot's commands as environment variables. They are sealed, and never come back out — not here and not to the model.",
    ),
    names.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { style: "min-width:0" },
            h(
              "tbody",
              null,
              names.map((n) =>
                h(
                  "tr",
                  null,
                  h("td", { class: "mono" }, n),
                  h(
                    "td",
                    { class: "actions" },
                    h(
                      "button",
                      {
                        class: "btn small danger",
                        onclick: async () => {
                          if (
                            await attempt(() => send("DELETE", `/api/bots/${bot.id}/secrets/${n}`))
                          )
                            showBot(bot.id, "secrets");
                        },
                      },
                      "Remove",
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : h("div", { class: "empty" }, "No secrets yet."),
    h(
      "form",
      {
        class: "card row wrap",
        onsubmit: async (event) => {
          event.preventDefault();
          const key = name.value.trim().toUpperCase();
          if (
            await attempt(() =>
              send("PUT", `/api/bots/${bot.id}/secrets/${key}`, { value: value.value }),
            )
          )
            showBot(bot.id, "secrets");
        },
      },
      h("label", { class: "field grow" }, "Name", name),
      h("label", { class: "field grow" }, "Value", value),
      h("button", { class: "btn primary", type: "submit", style: "align-self:flex-end" }, "Add"),
    ),
    h(
      "div",
      { class: "card stack" },
      h("h2", null, "Claude Code"),
      h(
        "p",
        { class: "lead" },
        "On a Docker computer, this bot can hand coding work to Claude Code. You approve each time. It signs in one of two ways:",
      ),
      h(
        "ul",
        { style: "margin:0;padding-left:20px;font-size:13px;line-height:1.7" },
        h(
          "li",
          null,
          "With an API key: add a secret named ",
          h("code", null, "ANTHROPIC_API_KEY"),
          " above.",
        ),
        h(
          "li",
          null,
          "With your own Claude subscription: sign in once yourself, in a terminal on the machine running bott, with ",
          h("code", null, "docker exec -it <this bot's container> claude"),
          " and then ",
          h("code", null, "/login"),
          ". The bot tells you the exact container name the first time it needs it.",
        ),
      ),
    ),
  );
}

async function botBackup(bot, body) {
  const github = await get(`/api/bots/${bot.id}/backup/github`).catch(() => null);
  const download = async () => {
    const data = await attempt(() => get(`/api/bots/${bot.id}/backup`));
    if (!data) return;
    const link = h("a", {
      href: URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      ),
      download: `${bot.name.replace(/[^\w-]+/g, "-")}-backup.json`,
    });
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const picker = h("input", {
    type: "file",
    accept: "application/json",
    class: "hidden",
    onchange: async () => {
      const file = picker.files[0];
      if (!file) return;
      let data;
      try {
        data = JSON.parse(await file.text());
      } catch {
        toast("That file is not a bott backup", true);
        return;
      }
      const done = await attempt(() => send("POST", `/api/bots/${bot.id}/backup`, data));
      if (done)
        toast(
          `Restored ${done.restored.memory} memory files, ${done.restored.notes} notes and ${done.restored.skills} skills`,
        );
    },
  });
  const repo = h("input", { placeholder: "owner/repository", value: github?.repo ?? "" });
  clear(
    body,
    h(
      "div",
      { class: "card stack" },
      h("h2", null, "Download or restore"),
      h("p", { class: "lead" }, "Memory files, topic notes and the bot's own skills, as one file."),
      h(
        "div",
        { class: "row wrap" },
        h("button", { class: "btn primary", onclick: download }, "Download backup"),
        picker,
        h("button", { class: "btn", onclick: () => picker.click() }, "Restore from a file"),
      ),
    ),
    github
      ? h(
          "div",
          { class: "card stack" },
          h("h2", null, "Nightly GitHub backup"),
          h(
            "p",
            { class: "lead" },
            github.lastRun
              ? `Last: ${github.lastStatus} ${ago(github.lastRun)}${github.lastProblem ? ` — ${github.lastProblem}` : ""}`
              : "Writes this bot's backup to a repository each night, through your GitHub connection.",
          ),
          h(
            "div",
            { class: "row wrap" },
            h("label", { class: "field grow" }, "Repository", repo),
            h(
              "button",
              {
                class: "btn",
                style: "align-self:flex-end",
                onclick: async () => {
                  const on = !github.enabled;
                  if (
                    await attempt(() =>
                      send(
                        "PUT",
                        `/api/bots/${bot.id}/backup/github`,
                        on ? { enabled: true, repo: repo.value.trim() } : { enabled: false },
                      ),
                    )
                  )
                    showBot(bot.id, "backup");
                },
              },
              github.enabled ? "Turn off" : "Turn on",
            ),
            github.enabled
              ? h(
                  "button",
                  {
                    class: "btn primary",
                    style: "align-self:flex-end",
                    onclick: async () => {
                      if (
                        await attempt(() => send("POST", `/api/bots/${bot.id}/backup/github/run`))
                      )
                        showBot(bot.id, "backup");
                    },
                  },
                  "Back up now",
                )
              : null,
          ),
        )
      : null,
  );
}

// ---------- schedules and watchers ----------

async function showJobs() {
  state.view = "jobs";
  drawSide();
  const body = h("div", { class: "page-inner" }, h("p", { class: "muted" }, "Loading…"));
  clear(
    $("main"),
    bar(
      "Schedules and watchers",
      "When bots work on their own",
      h("button", { class: "btn primary", onclick: newJob }, "+ New schedule"),
    ),
    h("div", { class: "page" }, body),
  );
  try {
    await drawJobs(body);
  } catch (error) {
    clear(body, h("p", { class: "error-text" }, error.message));
  }
}

async function drawJobs(body) {
  const data = await get("/api/jobs");
  state.scheduler = data.scheduler;
  const alive = data.scheduler && data.scheduler.expires * 1000 > Date.now();
  const rows = data.jobs.filter((job) => job.status !== "cancelled" && job.status !== "done");
  const jobRow = (job) => {
    const bot = botById(job.bot);
    const statusPill = job.running
      ? h("span", { class: "pill live" }, "running")
      : job.status === "paused"
        ? h("span", { class: "pill warn" }, "paused")
        : job.lastStatus
          ? h(
              "span",
              { class: `pill ${job.lastStatus === "completed" ? "ok" : "bad"}` },
              job.lastStatus,
            )
          : h("span", { class: "muted" }, "not run yet");
    const act = (action) => async () => {
      if (action === "cancel" && !confirm("Remove this schedule?")) return;
      if (await attempt(() => send("POST", `/api/jobs/${job.id}/${action}`))) drawJobs(body);
    };
    return h(
      "tr",
      null,
      h("td", null, h("div", { class: "row" }, avatar(bot, 18), bot?.name ?? "—")),
      h("td", null, job.task),
      h("td", { class: "mono" }, describeSpec(job.spec)),
      h(
        "td",
        null,
        job.nextRun ? when(job.nextRun) : job.spec.startsWith("on:") ? "on event" : "—",
      ),
      h(
        "td",
        null,
        statusPill,
        job.lastRun ? h("div", { class: "muted small" }, ago(job.lastRun)) : null,
      ),
      h(
        "td",
        { class: "actions" },
        job.status === "paused"
          ? h("button", { class: "btn small", onclick: act("resume") }, "Resume")
          : h("button", { class: "btn small", onclick: act("pause") }, "Pause"),
        " ",
        h("button", { class: "btn small danger", onclick: act("cancel") }, "Remove"),
      ),
    );
  };
  const watchers = await loadWatchers();
  clear(
    body,
    h(
      "div",
      { class: "card row wrap" },
      h(
        "div",
        { class: "grow" },
        h("strong", null, "Work on their own"),
        h(
          "p",
          { class: "muted small", style: "margin:2px 0 0" },
          alive
            ? `Background worker active, checked in ${ago(data.scheduler.heartbeat)}`
            : "The background worker is not running. Start it with: bott runner",
        ),
      ),
      toggle(data.automation, async (on) => send("PUT", "/api/jobs/automation", { enabled: on })),
    ),
    h("h3", { style: "margin:4px 0 0;font-size:15px" }, "Schedules"),
    rows.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            null,
            h(
              "thead",
              null,
              h(
                "tr",
                null,
                ["Bot", "Task", "When", "Next", "Last result", ""].map((t) => h("th", null, t)),
              ),
            ),
            h("tbody", null, rows.map(jobRow)),
          ),
        )
      : h(
          "div",
          { class: "empty" },
          'No schedules yet. Ask a bot "every morning at 8, sort my inbox", or add one here.',
        ),
    h(
      "div",
      { class: "row" },
      h("h3", { style: "margin:4px 0 0;font-size:15px" }, "Watchers"),
      h("span", { class: "muted small" }, "wake a bot when something happens in a connected app"),
    ),
    watchers,
  );
}

function describeSpec(spec) {
  const [kind, ...rest] = String(spec).split(":");
  const value = rest.join(":");
  if (kind === "every") {
    const s = Number(value);
    if (s % 86400 === 0) return `every ${s / 86400} d`;
    if (s % 3600 === 0) return `every ${s / 3600} h`;
    return `every ${Math.round(s / 60)} min`;
  }
  if (kind === "daily") return `daily ${value}`;
  if (kind === "at") return `once ${when(Number(value))}`;
  if (kind === "on") return `on ${value}`;
  return spec;
}

async function loadWatchers() {
  const lists = await Promise.all(
    state.bots.map(async (bot) => {
      try {
        return { bot, data: await get(`/api/bots/${bot.id}/watchers`) };
      } catch {
        return { bot, data: null };
      }
    }),
  );
  const available = lists.filter((l) => l.data);
  if (available.length === 0)
    return h(
      "div",
      { class: "empty" },
      "Watchers need connected apps, which this server does not have.",
    );
  const tiles = available.flatMap(({ bot, data }) =>
    data.watchers.map((w) =>
      h(
        "div",
        { class: "tile" },
        h("span", { class: "kind" }, `${appName(w.app ?? w.kind.split(".")[0])} · ${w.kind}`),
        h("span", null, describeWatcher(w)),
        h(
          "span",
          { class: "muted small" },
          `Wakes ${bot.name} · every ${Math.round(w.every / 60)} min${w.lastPoll ? ` · looked ${ago(w.lastPoll)}` : ""}`,
        ),
        w.lastError ? h("span", { class: "error-text" }, w.lastError) : null,
        h(
          "div",
          null,
          h(
            "button",
            {
              class: "btn small danger",
              onclick: async () => {
                if (!confirm("Remove this watcher?")) return;
                if (await attempt(() => send("DELETE", `/api/bots/${bot.id}/watchers/${w.id}`)))
                  showJobs();
              },
            },
            "Remove",
          ),
        ),
      ),
    ),
  );
  const kinds = available[0].data.kinds;
  return h(
    "div",
    { class: "grid" },
    tiles,
    h(
      "button",
      {
        class: "tile",
        style:
          "border-style:dashed;cursor:pointer;align-items:center;justify-content:center;min-height:110px;background:transparent",
        onclick: () => newWatcher(kinds),
      },
      "+ Add a watcher",
    ),
  );
}

function describeWatcher(w) {
  const c = w.config ?? {};
  switch (w.kind) {
    case "gmail.message":
      return c.from
        ? `New mail from ${c.from}`
        : c.query
          ? `New mail matching "${c.query}"`
          : "New mail";
    case "github.issue":
      return `New issue on ${c.repo}`;
    case "github.pull-request":
      return `Pull request on ${c.repo}`;
    case "linear.issue":
      return c.team ? `New issue in ${c.team}` : "New Linear issue";
    case "calendar.starting":
      return `Meeting starts in ${c.minutes ?? 10} min`;
    default:
      return w.event;
  }
}

function newWatcher(kinds) {
  const bot = h(
    "select",
    null,
    state.bots.map((b) => h("option", { value: b.id }, b.name)),
  );
  const kind = h(
    "select",
    null,
    kinds.map((k) => h("option", { value: k.name }, `${appName(k.app)} · ${k.name}`)),
  );
  const detail = h("input", { placeholder: "" });
  const task = h("textarea", { rows: 2, placeholder: "What should the bot do each time?" });
  const label = h("span");
  const problem = h("p", { class: "error-text" });
  const hint = () => {
    const field = fieldFor(kind.value);
    label.textContent = field.label;
    detail.placeholder = field.example;
  };
  kind.addEventListener("change", hint);
  hint();
  const box = dialog(
    "New watcher",
    h(
      "div",
      { class: "stack" },
      h("label", { class: "field" }, "Bot", bot),
      h("label", { class: "field" }, "Watch for", kind),
      h("label", { class: "field" }, label, detail),
      h("label", { class: "field" }, "Then", task),
      problem,
    ),
    [
      h("button", { class: "btn", onclick: () => box.close() }, "Cancel"),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            try {
              const field = fieldFor(kind.value);
              const config = detail.value.trim()
                ? { [field.key]: field.number ? Number(detail.value) : detail.value.trim() }
                : {};
              const watcher = await send("POST", `/api/bots/${bot.value}/watchers`, {
                kind: kind.value,
                config,
              });
              if (task.value.trim())
                await send("POST", "/api/jobs", {
                  bot: bot.value,
                  task: task.value.trim(),
                  when: `on ${watcher.event}`,
                });
              box.close();
              showJobs();
            } catch (error) {
              problem.textContent = error.message;
            }
          },
        },
        "Add",
      ),
    ],
  );
}

function fieldFor(kind) {
  return (
    {
      "gmail.message": { key: "from", label: "From (optional)", example: "someone@example.com" },
      "github.issue": { key: "repo", label: "Repository", example: "owner/name" },
      "github.pull-request": { key: "repo", label: "Repository", example: "owner/name" },
      "linear.issue": { key: "team", label: "Team (optional)", example: "ENG" },
      "calendar.starting": { key: "minutes", label: "Minutes before", example: "15", number: true },
    }[kind] ?? { key: "query", label: "Detail", example: "" }
  );
}

function newJob() {
  const bot = h(
    "select",
    null,
    state.bots.map((b) => h("option", { value: b.id, selected: b.id === state.botId }, b.name)),
  );
  const task = h("textarea", { rows: 3, placeholder: "Sort new mail and flag what needs me" });
  const kind = h(
    "select",
    null,
    h("option", { value: "daily" }, "Every day at"),
    h("option", { value: "every" }, "Repeat every"),
    h("option", { value: "at" }, "Once at"),
  );
  const time = h("input", { type: "time", value: "08:00" });
  const every = h("input", { type: "number", min: 1, value: 60, style: "width:90px" });
  const unit = h(
    "select",
    null,
    h("option", { value: "m" }, "minutes"),
    h("option", { value: "h", selected: true }, "hours"),
    h("option", { value: "d" }, "days"),
  );
  const at = h("input", { type: "datetime-local" });
  const slot = h("div", { class: "row" });
  const swap = () =>
    clear(slot, kind.value === "daily" ? time : kind.value === "every" ? [every, unit] : at);
  kind.addEventListener("change", swap);
  swap();
  const problem = h("p", { class: "error-text" });
  const box = dialog(
    "New schedule",
    h(
      "div",
      { class: "stack" },
      h("label", { class: "field" }, "Bot", bot),
      h("label", { class: "field" }, "Task", task),
      h("div", { class: "field" }, "When", h("div", { class: "row wrap" }, kind, slot)),
      problem,
    ),
    [
      h("button", { class: "btn", onclick: () => box.close() }, "Cancel"),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            let spec;
            if (kind.value === "daily") spec = `daily ${time.value}`;
            else if (kind.value === "every") spec = `every ${every.value}${unit.value}`;
            else {
              if (!at.value) {
                problem.textContent = "Pick a date and time";
                return;
              }
              spec = `at ${localIso(new Date(at.value))}`;
            }
            try {
              await send("POST", "/api/jobs", {
                bot: bot.value,
                task: task.value.trim(),
                when: spec,
              });
              box.close();
              showJobs();
            } catch (error) {
              problem.textContent = error.message;
            }
          },
        },
        "Add",
      ),
    ],
  );
}

/** An ISO time with this browser's offset, as the server's `at` schedule takes it. */
function localIso(date) {
  const pad = (n) => String(Math.abs(n)).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

// ---------- settings ----------

const SETTINGS = [
  ["model", "Model"],
  ["apps", "Apps"],
  ["browser", "Remote browser"],
  ["computer", "Bot computer"],
  ["server", "Server"],
];

async function showSettings(asked) {
  const section = shown([asked ?? "model"]) ? (asked ?? "model") : "server";
  state.view = "settings";
  drawSide();
  const body = h("div", { class: "page-inner" }, h("p", { class: "muted" }, "Loading…"));
  clear(
    $("main"),
    bar("Settings", auth.email ?? "This server"),
    h(
      "div",
      { class: "page" },
      h(
        "div",
        { class: "page-inner" },
        h(
          "nav",
          { class: "tabs", "aria-label": "Settings sections" },
          SETTINGS.filter(shown).map(([id, label]) =>
            h(
              "button",
              { class: section === id ? "on" : "", onclick: () => go(`#/settings/${id}`) },
              label,
            ),
          ),
        ),
        body,
      ),
    ),
  );
  const draw =
    {
      model: settingsModel,
      apps: settingsApps,
      browser: settingsBrowser,
      computer: settingsComputer,
      server: settingsServer,
    }[section] ?? settingsModel;
  try {
    await draw(body);
  } catch (error) {
    clear(
      body,
      h(
        "p",
        { class: "error-text" },
        error.status === 404
          ? "This server is opened with a token, so these settings live in its .env file."
          : error.message,
      ),
    );
  }
}

const PROVIDERS = { anthropic: "Anthropic", openai: "OpenAI", openrouter: "OpenRouter" };
/** Subscription plans: the whole turn runs in a coding CLI on the bot's own computer. */
const PLAN_CHOICES = {
  "claude-plan": { label: "My Claude plan (Claude Code)" },
  "codex-plan": { label: "My ChatGPT plan (Codex)" },
};

/** Whether the plan is signed in on this machine, and a way to sign it in from here when not. */
function planSignIn(id) {
  const box = h("div", { class: "stack" }, h("p", { class: "muted small" }, "Checking sign-in…"));
  const check = async () => {
    let found;
    // The first check downloads the bot computer (over 1 GB), which takes minutes.
    const slow = setTimeout(() => {
      clear(
        box,
        h(
          "p",
          { class: "muted small" },
          "Getting the bot computer ready. The first time it downloads over 1 GB, which can take a few minutes…",
        ),
      );
    }, 4000);
    try {
      found = await get(`/api/account/plans/${id}`);
    } catch (error) {
      clear(box, h("p", { class: "muted small" }, error.message));
      return;
    } finally {
      clearTimeout(slow);
    }
    if (found.signedIn) {
      clear(box, h("p", null, "Signed in. All your bots use this sign-in."));
      return;
    }
    const again = h(
      "button",
      { class: "btn small", type: "button", onclick: check },
      "Check again",
    );
    if (found.signedIn === null) {
      clear(box, h("p", null, found.problem ?? "The sign-in could not be checked."), again);
      return;
    }
    const steps = h("div", { class: "stack" });
    const start = h(
      "button",
      {
        class: "btn primary small",
        type: "button",
        onclick: async () => {
          start.disabled = true;
          clear(steps, h("p", { class: "muted small" }, "Starting the sign-in…"));
          const login = await attempt(() => send("POST", `/api/account/plans/${id}/sign-in`, {}));
          start.disabled = false;
          if (!login) {
            clear(steps);
            return;
          }
          const link = h(
            "p",
            null,
            "1. Open ",
            h(
              "a",
              { href: login.url, target: "_blank", rel: "noopener noreferrer" },
              "the sign-in page",
            ),
            " and sign in with your plan's account.",
          );
          if (!login.needsCode) {
            clear(
              steps,
              link,
              h(
                "p",
                null,
                "2. Enter this code there: ",
                h("code", null, login.code),
                " ",
                copyButton(login.code),
              ),
              h(
                "p",
                { class: "muted small" },
                "3. When the site says you're done, press Check again.",
              ),
            );
            return;
          }
          const code = h("input", {
            autocomplete: "off",
            spellcheck: "false",
            placeholder: "Code",
          });
          const said = h("span", { class: "muted small grow" });
          const submit = h(
            "button",
            {
              class: "btn primary small",
              type: "button",
              onclick: async () => {
                submit.disabled = true;
                said.textContent = "Signing in…";
                const done = await attempt(() =>
                  send("POST", `/api/account/plans/${id}/code`, { code: code.value.trim() }),
                );
                submit.disabled = false;
                said.textContent = "";
                if (done) check();
              },
            },
            "Finish",
          );
          clear(
            steps,
            link,
            h("p", null, "2. Copy the code the site shows and paste it here:"),
            h("div", { class: "row" }, code, said, submit),
          );
        },
      },
      "Sign in",
    );
    clear(
      box,
      h("p", null, "Not signed in yet. Sign in once for all your bots."),
      h("div", { class: "row" }, start, again),
      steps,
    );
  };
  void check();
  return box;
}

const MODEL_HINTS = {
  "claude-plan": "default",
  "codex-plan": "default",
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5",
  openrouter: "anthropic/claude-haiku-5.5",
};

/** The model the account's bots use, by its plan's name when it chose a subscription plan. */
function modelName() {
  const plan = PLAN_CHOICES[state.model?.provider];
  if (plan) return plan.label;
  return state.model?.model ?? "";
}

async function settingsModel(body) {
  const current = await get("/api/account/model");
  state.model = current;
  const provider = h(
    "select",
    null,
    [
      ...Object.entries(PROVIDERS),
      ...(current.plans ?? []).map((id) => [id, PLAN_CHOICES[id]?.label ?? id]),
    ].map(([id, label]) => h("option", { value: id, selected: current.provider === id }, label)),
  );
  const model = h("input", {
    value: current.model ?? "",
    placeholder: MODEL_HINTS[current.provider ?? "anthropic"],
  });
  const key = h("input", { type: "password", autocomplete: "off" });
  const keyNote = h("span", { class: "muted small" });
  const keyField = h("label", { class: "field" }, "API key", key);
  const planNote = h("div", { class: "notice" });
  const isPlan = () => Object.hasOwn(PLAN_CHOICES, provider.value);
  const refresh = () => {
    const plan = PLAN_CHOICES[provider.value];
    keyField.classList.toggle("hidden", Boolean(plan));
    keyNote.classList.toggle("hidden", Boolean(plan));
    planNote.classList.toggle("hidden", !plan);
    if (plan) {
      clear(
        planNote,
        h(
          "p",
          null,
          `Each message goes to ${plan.label.replace(/^My /, "your ")} on the bot's own computer, which does the whole turn with its own tools. bott's approvals and app tools don't apply inside it, and scheduled or background work can't use it.`,
        ),
        current.provider === provider.value
          ? planSignIn(provider.value)
          : h("p", { class: "muted small" }, "Save to choose it, then sign in here."),
        h(
          "p",
          { class: "muted small" },
          "The sign-in stays on this machine; bott never sees it. Leave the model as default to let it choose.",
        ),
      );
      model.placeholder = MODEL_HINTS[provider.value];
      return;
    }
    const saved = current.keys.includes(provider.value);
    key.placeholder = saved
      ? "Key saved — leave empty to keep it"
      : `Your ${PROVIDERS[provider.value]} API key`;
    keyNote.textContent = saved
      ? "A key is saved for this provider."
      : "No key saved for this provider yet.";
    model.placeholder = MODEL_HINTS[provider.value];
  };
  provider.addEventListener("change", refresh);
  refresh();
  const status = h("span", { class: "muted small grow" });
  clear(
    body,
    h(
      "div",
      { class: "card stack" },
      h(
        "div",
        null,
        h("h2", null, "Your model"),
        h(
          "p",
          { class: "lead" },
          "Your bots use your own key. It is checked with the provider and stored sealed; nobody else sees it.",
        ),
      ),
      h(
        "div",
        { class: "grid" },
        h("label", { class: "field" }, "Provider", provider),
        h("label", { class: "field" }, "Model ID", model),
      ),
      keyField,
      keyNote,
      planNote,
      h(
        "div",
        { class: "row" },
        status,
        h(
          "button",
          {
            class: "btn primary",
            onclick: async () => {
              status.textContent = isPlan() ? "Saving…" : "Checking the key…";
              const body2 = {
                provider: provider.value,
                model: model.value.trim() || MODEL_HINTS[provider.value],
              };
              if (key.value.trim() && !isPlan()) body2.key = key.value.trim();
              const saved = await attempt(() => send("PUT", "/api/account/model", body2));
              status.textContent = saved ? "Saved" : "";
              if (saved) {
                state.model = saved;
                showSettings("model");
              }
            },
          },
          "Check and save",
        ),
      ),
    ),
    current.keys.length
      ? h(
          "div",
          { class: "card stack" },
          h("h2", null, "Saved keys"),
          current.keys.map((p) =>
            h(
              "div",
              { class: "row" },
              h(
                "span",
                { class: "grow" },
                PROVIDERS[p] ?? p,
                " · ",
                h("span", { class: "muted" }, "Key saved"),
              ),
              h(
                "button",
                {
                  class: "btn small danger",
                  onclick: async () => {
                    if (!confirm(`Forget the ${PROVIDERS[p] ?? p} key?`)) return;
                    if (await attempt(() => send("DELETE", `/api/account/keys/${p}`)))
                      showSettings("model");
                  },
                },
                "Forget key",
              ),
            ),
          ),
        )
      : null,
  );
}

async function settingsApps(body) {
  const apps = await get("/api/apps");
  const tiles = apps.map((app) => {
    let action;
    if (app.byServer) {
      action = h("span", { class: "muted small" }, "Ready on this server");
    } else if (app.connected) {
      action = h(
        "button",
        {
          class: "btn small",
          onclick: async () => {
            if (!confirm(`Disconnect ${appName(app.id)}?`)) return;
            if (await attempt(() => send("DELETE", `/api/apps/${app.id}`))) showSettings("apps");
          },
        },
        "Disconnect",
      );
    } else if (app.keyAuth) {
      action = h("button", { class: "btn small primary", onclick: () => appKey(app) }, "Add key");
    } else if (app.configured) {
      action = h(
        "button",
        {
          class: "btn small primary",
          onclick: async () => {
            const started = await attempt(() => send("POST", `/api/apps/${app.id}/connect`));
            if (started?.url) location.href = started.url;
          },
        },
        "Connect",
      );
    } else {
      action = h("span", { class: "muted small" }, "Not set up on this server");
    }
    const granted = app.bots.filter((b) => b.enabled).length;
    return h(
      "div",
      { class: "tile" },
      h(
        "div",
        { class: "row" },
        h("strong", null, appName(app.id)),
        h("span", { style: "margin-left:auto" }, action),
      ),
      h(
        "span",
        {
          class: app.connected ? "small" : "muted small",
          style: app.connected ? "color:var(--green)" : "",
        },
        app.connected
          ? `connected · ${granted} bot${granted === 1 ? "" : "s"}`
          : (app.configurationError ?? "not connected"),
      ),
    );
  });
  let more = null;
  try {
    const composio = await get("/api/apps/composio");
    if (!composio.configured) throw new Error("off");
    more = h(
      "div",
      { class: "card stack" },
      h("h2", null, "More apps"),
      h("p", { class: "lead" }, "Slack, Jira and many others, through Composio."),
      h(
        "div",
        { class: "grid" },
        composio.toolkits.map((t) =>
          h(
            "div",
            { class: "tile" },
            h(
              "div",
              { class: "row" },
              h("strong", null, t.label ?? t.id),
              h(
                "span",
                { style: "margin-left:auto" },
                t.saved
                  ? h("span", { class: "pill ok" }, "connected")
                  : h(
                      "button",
                      {
                        class: "btn small",
                        onclick: async () => {
                          const started = await attempt(() =>
                            send("POST", `/api/apps/composio/${encodeURIComponent(t.id)}/connect`),
                          );
                          if (started?.url) location.href = started.url;
                        },
                      },
                      "Connect",
                    ),
              ),
            ),
          ),
        ),
      ),
    );
  } catch {
    more = null;
  }
  clear(
    body,
    h(
      "p",
      { class: "muted", style: "margin:0" },
      "Connect an app once, then choose in each bot's Apps tab which bots may use it.",
    ),
    h("div", { class: "grid" }, tiles),
    more,
  );
}

/** Where to get a key, for apps whose key page is not obvious. */
const KEY_HINTS = {
  mailbox:
    "Each bot gets its own address. Make a key in the machinemail.dev dashboard; the free plan " +
    "has any number of inboxes and 3,000 messages a month.",
};

function appKey(app) {
  const key = h("input", { type: "password", autocomplete: "off" });
  const problem = h("p", { class: "error-text" });
  const hint = KEY_HINTS[app.id] ? h("p", { class: "muted small" }, KEY_HINTS[app.id]) : null;
  const box = dialog(
    `${appName(app.id)} key`,
    h("div", { class: "stack" }, hint, h("label", { class: "field" }, "API key", key), problem),
    [
      h("button", { class: "btn", onclick: () => box.close() }, "Cancel"),
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            try {
              await send("PUT", `/api/apps/${app.id}/key`, { key: key.value.trim() });
              box.close();
              showSettings("apps");
            } catch (error) {
              problem.textContent = error.message;
            }
          },
        },
        "Check and save",
      ),
    ],
  );
  key.focus();
}

async function settingsBrowser(body) {
  const current = await get("/api/account/browser");
  const account = h("input", {
    value: current.accountId ?? "",
    placeholder: "32 characters from your Cloudflare dashboard address",
  });
  const token = h("input", {
    type: "password",
    autocomplete: "off",
    placeholder: current.saved
      ? "Saved — enter a new one to replace it"
      : "API token with Browser Rendering: Edit",
  });
  clear(
    body,
    h(
      "div",
      { class: "card stack" },
      h(
        "div",
        null,
        h("h2", null, "Remote browser"),
        h(
          "p",
          { class: "lead" },
          "Lets your bots open web pages on your own Cloudflare account. Cloudflare's free allowance comes first.",
        ),
      ),
      h(
        "div",
        { class: "grid" },
        h("label", { class: "field" }, "Cloudflare account ID", account),
        h("label", { class: "field" }, "API token", token),
      ),
      h(
        "div",
        { class: "row" },
        h(
          "span",
          { class: "grow muted small" },
          current.saved ? "A browser key is saved." : "No browser key saved.",
        ),
        current.saved
          ? h(
              "button",
              {
                class: "btn danger",
                onclick: async () => {
                  if (await attempt(() => send("DELETE", "/api/account/browser")))
                    showSettings("browser");
                },
              },
              "Forget",
            )
          : null,
        h(
          "button",
          {
            class: "btn accent",
            onclick: async () => {
              if (
                await attempt(() =>
                  send("PUT", "/api/account/browser", {
                    accountId: account.value.trim(),
                    token: token.value.trim(),
                  }),
                )
              )
                showSettings("browser");
            },
          },
          "Check and save",
        ),
      ),
    ),
  );
}

async function settingsComputer(body) {
  const current = await get("/api/account/computer").catch(() => null);
  if (!current) {
    clear(
      body,
      h(
        "div",
        { class: "card stack" },
        h("h2", null, "Bot computer"),
        h("p", { class: "lead" }, "This server gives bots their computers itself."),
      ),
    );
    return;
  }
  const services = {
    daytona: {
      label: "Daytona",
      hint: "Make a key at app.daytona.io under Keys. Daytona bills your account for what your bots use.",
    },
    e2b: {
      label: "E2B",
      hint:
        "Make a key at e2b.dev under API Keys. The free plan starts with usage credit; " +
        "sandboxes pause when idle and wake with their files.",
    },
  };
  const savedLabel = current.provider ? services[current.provider].label : null;
  const service = h(
    "select",
    null,
    Object.entries(services).map(([id, s]) =>
      h("option", { value: id, selected: (current.provider ?? "daytona") === id }, s.label),
    ),
  );
  const hint = h("p", { class: "muted small", style: "margin:0" });
  const key = h("input", { type: "password", autocomplete: "off" });
  const shown = () => {
    const chosen = services[service.value];
    hint.textContent = chosen.hint;
    key.placeholder =
      current.saved && current.provider === service.value
        ? "Saved — enter a new one to replace it"
        : `${chosen.label} API key`;
  };
  service.addEventListener("change", shown);
  shown();
  clear(
    body,
    h(
      "div",
      { class: "card stack" },
      h(
        "div",
        null,
        h("h2", null, "Bot computer"),
        h(
          "p",
          { class: "lead" },
          "Gives each of your bots a computer of its own on your Daytona or E2B account, for " +
            "files, commands and code. Without a key your bots still chat and use apps, but cannot run anything.",
        ),
      ),
      h(
        "div",
        { class: "grid" },
        h("label", { class: "field" }, "Service", service),
        h("label", { class: "field" }, "API key", key),
      ),
      hint,
      h(
        "div",
        { class: "row" },
        h(
          "span",
          { class: "grow muted small" },
          savedLabel ? `Your ${savedLabel} key is saved.` : "No key saved.",
        ),
        current.saved
          ? h(
              "button",
              {
                class: "btn danger",
                onclick: async () => {
                  if (!confirm(`Forget the ${savedLabel} key? Your bots lose their computers.`))
                    return;
                  if (await attempt(() => send("DELETE", "/api/account/computer")))
                    showSettings("computer");
                },
              },
              "Forget",
            )
          : null,
        h(
          "button",
          {
            class: "btn accent",
            onclick: async () => {
              if (
                await attempt(() =>
                  send("PUT", "/api/account/computer", {
                    provider: service.value,
                    key: key.value.trim(),
                  }),
                )
              )
                showSettings("computer");
            },
          },
          "Check and save",
        ),
      ),
    ),
  );
}

async function settingsServer(body) {
  const setup = await get("/api/setup").catch(() => null);
  clear(
    body,
    h(
      "div",
      { class: "card stack" },
      h(
        "div",
        null,
        h("h2", null, "Server checks"),
        h(
          "p",
          { class: "lead" },
          setup
            ? setup.ready
              ? "Everything needed is in place."
              : "Something needs fixing before everything works."
            : "Not available.",
        ),
      ),
      setup
        ? h(
            "div",
            { class: "checks" },
            setup.checks.map((c) =>
              h(
                "div",
                null,
                h("span", { class: `lvl ${c.level}` }, c.level),
                h("span", null, c.text),
              ),
            ),
          )
        : null,
    ),
    h(
      "div",
      { class: "card stack" },
      h("h2", null, "Notifications"),
      h(
        "p",
        { class: "lead" },
        "Get a browser notification when a bot needs your OK and this tab is in the background.",
      ),
      h(
        "div",
        null,
        h(
          "button",
          {
            class: "btn",
            onclick: async () => {
              if (!("Notification" in window))
                return toast("This browser has no notifications", true);
              const answer = await Notification.requestPermission();
              toast(answer === "granted" ? "Notifications are on" : "Notifications stay off");
            },
          },
          "Turn on notifications",
        ),
      ),
    ),
  );
}

boot();
