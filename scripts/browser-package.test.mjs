// Проверка пакета `tools/browser` через SDK pi-web и поддельный loopback-мост.
//
// Chromium не нужен: мост — обычный HTTP-сервер на 127.0.0.1, который отвечает по контракту
// `docs/agents/browser.md`. Запуск:
//
//   PI_WEB_ROOT=<путь к pi-web> npm run test:browser
//
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const piWebRoot = process.env.PI_WEB_ROOT;
if (!piWebRoot) {
  throw new Error("Set PI_WEB_ROOT to a pi-web checkout that has node_modules/@earendil-works/pi-coding-agent");
}
const sdk = join(piWebRoot, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const extensionPath = join(root, "tools/browser/index.ts");
const skillPath = join(root, "tools/browser/skills/browser/SKILL.md");

const TOKEN = "8f2b7c1d4e6a0935f1c2d3e4a5b6c7d8";
const TOOL_NAMES = [
  "browser_tabs",
  "browser_open",
  "browser_goto",
  "browser_viewport",
  "browser_shot",
  "browser_act",
  "browser_eval",
  "browser_upload",
  "browser_close",
];

// --- поддельный мост ---------------------------------------------------------

const requests = [];
const tabs = new Map();
const vanish = new Set();
let counter = 0;

const makeTab = (id, url, title, owner) => ({
  id,
  url,
  title,
  owner,
  shared: false,
  active: false,
  lastUsedAt: 1,
  viewport: { width: 1280, height: 800 },
  autoResize: true,
});

function send(res, status, payload) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

const refuse = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } });

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  let body;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      return refuse(res, 400, "invalid-request", "Тело не JSON.");
    }
  }
  requests.push({
    method: req.method,
    path,
    authorization: req.headers.authorization,
    owner: req.headers["x-pi-browser-owner"],
    contentType: req.headers["content-type"],
    body,
  });

  const parts = path.split("/").filter(Boolean);
  if (req.method === "GET" && path === "/v1/status") {
    return send(res, 200, {
      ok: true,
      state: {
        enabled: true,
        available: true,
        running: true,
        starting: false,
        reason: null,
        tabs: [...tabs.values()],
        limits: { maxTabs: 3, idleMs: 600000 },
      },
    });
  }
  if (req.method === "POST" && path === "/v1/tabs") {
    counter += 1;
    const id = `t${counter}`;
    const url = body?.url ?? "about:blank";
    const tab = makeTab(id, url, `Страница ${id}`, req.headers["x-pi-browser-owner"] ?? "user");
    tabs.set(id, tab);
    return send(res, 200, { ok: true, tab });
  }
  if (parts[0] === "v1" && parts[1] === "tabs" && parts[2]) {
    const id = decodeURIComponent(parts[2]);
    if (id === "t-raw") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end("не json");
    }
    if (vanish.has(id) || !tabs.has(id)) return refuse(res, 404, "tab-not-found", "Вкладка не найдена.");
    const tab = tabs.get(id);
    if (req.method === "DELETE" && !parts[3]) {
      tabs.delete(id);
      return send(res, 200, { ok: true, closed: true });
    }
    if (req.method !== "POST") return refuse(res, 400, "invalid-request", "Неподдерживаемый метод.");
    switch (parts[3]) {
      case "navigate":
        tab.url = body.url;
        tab.title = `Страница ${id}`;
        return send(res, 200, { ok: true, tab });
      case "act":
        return send(res, 200, { ok: true, tab });
      case "evaluate":
        return send(res, 200, { ok: true, tab, value: { title: tab.title, url: tab.url } });
      case "screenshot":
        return send(res, 200, {
          ok: true,
          tab,
          mimeType: "image/jpeg",
          data: Buffer.from("fake-jpeg").toString("base64"),
          width: 1280,
          height: 720,
        });
      case "upload":
        return send(res, 200, { ok: true, tab, files: [body.path] });
      case "viewport":
        if (body.width !== undefined) tab.viewport = { width: body.width, height: body.height };
        tab.autoResize = body.autoResize === true ? true : body.width !== undefined ? false : tab.autoResize;
        return send(res, 200, { ok: true, tab });
      default:
        return refuse(res, 404, "not-found", "Неизвестный маршрут.");
    }
  }
  return refuse(res, 404, "not-found", "Неизвестный маршрут.");
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
process.env.PI_WEB_BROWSER_URL = base;
process.env.PI_WEB_BROWSER_TOKEN = TOKEN;

// --- загрузка пакета через SDK ----------------------------------------------

const home = await mkdtemp(join(tmpdir(), "pi-packs-browser-"));
process.env.HOME = home;
const agentDir = join(home, ".pi/agent");
const cwd = join(home, "workspace");
await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);

const { DefaultResourceLoader } = await import(pathToFileURL(sdk).href);
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  noContextFiles: true,
  additionalExtensionPaths: [extensionPath],
  additionalSkillPaths: [skillPath],
});
await loader.reload();
const loaded = loader.getExtensions();

const tools = new Map(loaded.extensions.flatMap((extension) => [...extension.tools]));

const call = (name, params = {}, sid = "session-1") =>
  tools.get(name).definition.execute("call-1", params, undefined, undefined, {
    cwd,
    sessionManager: { getSessionId: () => sid },
  });

const textOf = (result) => result.content.map((block) => block.text ?? "").join("\n");
const pathsOf = () => requests.map((request) => request.path);

test.after(async () => {
  await new Promise((done) => server.close(done));
  await rm(home, { force: true, recursive: true });
});

// --- проверки ----------------------------------------------------------------

test("SDK загружает расширение и регистрирует ровно девять инструментов", () => {
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual([...tools.keys()].sort(), [...TOOL_NAMES].sort());
  for (const name of TOOL_NAMES) {
    const definition = tools.get(name).definition;
    assert.equal(definition.exposure, "deferred", name);
    assert.ok(definition.label.length > 0, name);
    assert.ok(definition.description.length > 0, name);
  }
});

test("скилл пакета читается SDK", () => {
  const { skills, diagnostics } = loader.getSkills();
  assert.deepEqual(diagnostics, []);
  assert.ok(skills.some((skill) => skill.name === "browser"));
});

test("каждый запрос несёт токен моста и владельца-агента", async () => {
  const before = requests.length;
  await call("browser_tabs", {}, "session-headers");
  const opened = await call("browser_open", { url: "https://example.com" }, "session-headers");
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];
  await call("browser_goto", { url: "https://example.org" }, "session-headers");
  await call("browser_viewport", { width: 390, height: 844 }, "session-headers");
  await call("browser_act", { action: "click", selector: "#go" }, "session-headers");
  await call("browser_eval", { expression: "document.title" }, "session-headers");
  await call("browser_shot", {}, "session-headers");
  await call("browser_upload", { selector: "input[type=file]", path: "report.pdf" }, "session-headers");
  await call("browser_close", { tab: id }, "session-headers");

  const made = requests.slice(before);
  assert.equal(made.length, 9);
  for (const request of made) {
    assert.equal(request.authorization, `Bearer ${TOKEN}`, request.path);
    assert.equal(request.owner, "agent:session-headers", request.path);
  }
});

test("запомненная вкладка переиспользуется, если tab не указан", async () => {
  const opened = await call("browser_open", { url: "https://example.com" }, "session-default");
  assert.equal(opened.isError, undefined);
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];

  const before = requests.length;
  const acted = await call("browser_act", { action: "click", selector: "#go" }, "session-default");
  const evaluated = await call("browser_eval", { expression: "document.title" }, "session-default");
  assert.equal(acted.isError, undefined);
  assert.equal(evaluated.isError, undefined);
  assert.deepEqual(pathsOf().slice(before), [`/v1/tabs/${id}/act`, `/v1/tabs/${id}/evaluate`]);
  assert.equal(JSON.parse(textOf(evaluated)).title, `Страница ${id}`);
});

test("явный tab выигрывает и становится вкладкой по умолчанию", async () => {
  const first = await call("browser_open", { url: "https://example.com" }, "session-explicit");
  const second = await call("browser_open", { url: "https://example.org" }, "session-explicit");
  const secondId = textOf(second).match(/Открыта вкладка (t\d+):/)[1];
  assert.ok(textOf(first).includes("Открыта вкладка"));

  const before = requests.length;
  const shot = await call("browser_shot", { tab: secondId }, "session-explicit");
  assert.equal(shot.isError, undefined);
  assert.deepEqual(pathsOf().slice(before), [`/v1/tabs/${secondId}/screenshot`]);
});

test("ошибка моста становится isError с кодом и без токена", async () => {
  const result = await call("browser_eval", { tab: "нет-такой", expression: "1" }, "session-error");
  assert.equal(result.isError, true);
  const text = textOf(result);
  assert.match(text, /Ошибка браузера \(tab-not-found\):/);
  assert.ok(!text.includes(TOKEN));
  assert.ok(!text.includes(base));
});

test("исчезнувшая запомненная вкладка забывается", async () => {
  const opened = await call("browser_open", { url: "https://example.com" }, "session-vanish");
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];
  vanish.add(id);

  const failed = await call("browser_eval", { expression: "1" }, "session-vanish");
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /tab-not-found/);

  const before = requests.length;
  const again = await call("browser_shot", {}, "session-vanish");
  assert.equal(again.isError, true);
  assert.equal(textOf(again), "Не выбрана вкладка: укажи tab (список — browser_tabs) или открой новую: browser_open.");
  assert.equal(requests.length, before);
  vanish.delete(id);
});

test("browser_shot возвращает блок изображения", async () => {
  const opened = await call("browser_open", { url: "https://example.com" }, "session-shot");
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];
  const shot = await call("browser_shot", { fullPage: true }, "session-shot");
  assert.equal(shot.isError, undefined);
  assert.equal(shot.content.length, 2);
  assert.equal(shot.content[0].type, "text");
  assert.equal(shot.content[0].text, `Скриншот вкладки ${id} (1280×720)`);
  assert.equal(shot.content[1].type, "image");
  assert.equal(shot.content[1].mimeType, "image/jpeg");
  assert.equal(shot.content[1].data, Buffer.from("fake-jpeg").toString("base64"));
});

test("browser_tabs перечисляет вкладки и лимит", async () => {
  await call("browser_open", { url: "https://example.com" }, "session-tabs");
  const listed = await call("browser_tabs", {}, "session-tabs");
  assert.equal(listed.isError, undefined);
  const text = textOf(listed);
  assert.match(text, /· агент · Страница t\d+ — https:\/\/example\.com/);
  assert.match(text, /Вкладок: \d+ из 3\./);
});

test("browser_viewport фиксирует размер и возвращает подстройку под окно", async () => {
  const opened = await call("browser_open", { url: "https://example.com" }, "session-viewport");
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];

  const fixed = await call("browser_viewport", { width: 390, height: 844 }, "session-viewport");
  assert.equal(fixed.isError, undefined);
  assert.equal(textOf(fixed), `Размер вкладки ${id}: 390×844, размер фиксирован.`);
  const sent = requests[requests.length - 1];
  assert.equal(sent.path, `/v1/tabs/${id}/viewport`);
  assert.deepEqual(sent.body, { width: 390, height: 844 });

  const listed = await call("browser_tabs", {}, "session-viewport");
  assert.match(textOf(listed), new RegExp(`${id} · агент · Страница ${id} — https://example\\.com · 390×844 \\(фикс\\.\\)`));

  const auto = await call("browser_viewport", { autoResize: true }, "session-viewport");
  assert.equal(auto.isError, undefined);
  assert.equal(textOf(auto), `Размер вкладки ${id}: 390×844, подстраивается под окно.`);
  assert.deepEqual(requests[requests.length - 1].body, { autoResize: true });
});

test("browser_viewport проверяет параметры до запроса", async () => {
  await call("browser_open", { url: "https://example.com" }, "session-viewport-bad");
  const before = requests.length;
  const cases = [
    [{}, /Укажи размер \(width и height\) или autoResize\./],
    [{ width: 390 }, /Укажи и width, и height\./],
    [{ height: 844 }, /Укажи и width, и height\./],
    [{ width: 390.5, height: 844 }, /Размер вкладки — целые числа/],
    [{ width: 319, height: 844 }, /Размер вкладки — целые числа/],
    [{ width: 1601, height: 844 }, /Размер вкладки — целые числа/],
    [{ width: 390, height: 239 }, /Размер вкладки — целые числа/],
    [{ width: 390, height: 1201 }, /Размер вкладки — целые числа/],
  ];
  for (const [params, pattern] of cases) {
    const result = await call("browser_viewport", params, "session-viewport-bad");
    assert.equal(result.isError, true, JSON.stringify(params));
    assert.match(textOf(result), pattern);
  }
  assert.equal(requests.length, before);
});

test("browser_tabs показывает общий список вкладок без деления по доступу", async () => {
  const added = [
    makeTab("u-plain", "https://user.example/", "Вкладка пользователя", "user"),
    { ...makeTab("u-shared", "https://shared.example/", "Старая общая вкладка", "user"), shared: true },
    makeTab("a-other", "https://other.example/", "Вкладка другого агента", "agent:session-other"),
  ];
  for (const tab of added) tabs.set(tab.id, tab);
  try {
    const listed = await call("browser_tabs", {}, "session-shared-list");
    assert.equal(listed.isError, undefined);
    const text = textOf(listed);
    assert.match(text, /u-plain · пользователь · Вкладка пользователя — https:\/\/user\.example\//);
    assert.match(text, /u-shared · пользователь · Старая общая вкладка — https:\/\/shared\.example\//);
    assert.match(text, /a-other · агент · Вкладка другого агента — https:\/\/other\.example\//);
    assert.ok(!text.includes("общая)"), "legacy shared flag must not change the label");
  } finally {
    for (const tab of added) tabs.delete(tab.id);
  }
});

test("любая сессия агента может работать с любой вкладкой без share", async () => {
  const opened = await call("browser_open", { url: "https://example.com" }, "session-owner-a");
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];
  const userTab = makeTab("user-tab", "https://user.example/", "Вкладка пользователя", "user");
  tabs.set(userTab.id, userTab);
  try {
    const before = requests.length;
    const acted = await call("browser_act", { tab: id, action: "click", selector: "#go" }, "session-owner-b");
    const onUser = await call("browser_eval", { tab: userTab.id, expression: "document.title" }, "session-owner-b");
    assert.equal(acted.isError, undefined);
    assert.equal(onUser.isError, undefined);
    assert.deepEqual(pathsOf().slice(before), [`/v1/tabs/${id}/act`, `/v1/tabs/${userTab.id}/evaluate`]);
  } finally {
    tabs.delete(userTab.id);
  }
});

test("без переменных окружения инструмент не ходит в мост", async () => {
  const url = process.env.PI_WEB_BROWSER_URL;
  const token = process.env.PI_WEB_BROWSER_TOKEN;
  delete process.env.PI_WEB_BROWSER_URL;
  delete process.env.PI_WEB_BROWSER_TOKEN;
  const before = requests.length;
  try {
    for (const name of TOOL_NAMES) {
      const result = await call(name, { tab: "t1", url: "https://example.com", expression: "1", action: "click", selector: "#go", path: "a.txt" }, "session-env");
      assert.equal(result.isError, true, name);
      assert.equal(
        textOf(result),
        "Встроенный браузер не подключён: платформа не передала PI_WEB_BROWSER_URL/PI_WEB_BROWSER_TOKEN. Сообщи администратору.",
        name,
      );
    }
  } finally {
    process.env.PI_WEB_BROWSER_URL = url;
    process.env.PI_WEB_BROWSER_TOKEN = token;
  }
  assert.equal(requests.length, before);
});

test("неопределённая сессия агента не порождает запроса", async () => {
  const before = requests.length;
  const result = await call("browser_tabs", {}, "плохой id");
  assert.equal(result.isError, true);
  assert.equal(textOf(result), "Не удалось определить сессию агента.");
  assert.equal(requests.length, before);
});

test("browser_close требует tab", async () => {
  const before = requests.length;
  const result = await call("browser_close", {}, "session-close");
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Укажи tab/);
  assert.equal(requests.length, before);
});

test("browser_close закрывает вкладку и забывает её", async () => {
  const opened = await call("browser_open", { url: "https://example.com" }, "session-close");
  const id = textOf(opened).match(/Открыта вкладка (t\d+):/)[1];
  const closed = await call("browser_close", { tab: id }, "session-close");
  assert.equal(closed.isError, undefined);
  assert.equal(textOf(closed), "Вкладка закрыта.");

  const before = requests.length;
  const again = await call("browser_eval", { expression: "1" }, "session-close");
  assert.equal(again.isError, true);
  assert.match(textOf(again), /Не выбрана вкладка/);
  assert.equal(requests.length, before);
});

test("browser_act проверяет сочетание параметров до запроса", async () => {
  const before = requests.length;
  const cases = [
    [{ action: "click" }, /Для click нужен selector или пара x и y\./],
    [{ action: "type", selector: "#a" }, /Для type нужны selector и text\./],
    [{ action: "press" }, /Для press нужен key\./],
    [{ action: "scroll" }, /Для scroll нужен deltaY \(число\) или selector\./],
    [{ action: "select", selector: "#a" }, /Для select нужны selector и value\./],
    [{ action: "hover" }, /Для hover нужен selector\./],
    [{ action: "click", selector: "#a", timeoutMs: 10 }, /timeoutMs должен быть целым числом/],
    [{ action: "jump" }, /Неизвестное действие/],
  ];
  for (const [params, pattern] of cases) {
    const result = await call("browser_act", params, "session-act");
    assert.equal(result.isError, true, JSON.stringify(params));
    assert.match(textOf(result), pattern);
  }
  assert.equal(requests.length, before);

  await call("browser_open", { url: "https://example.com" }, "session-act");
  const before2 = requests.length;
  const done = await call("browser_act", { action: "type", selector: "#a", text: "привет" }, "session-act");
  assert.equal(done.isError, undefined);
  assert.match(textOf(done), /^Выполнено: type — /);
  const sent = requests[requests.length - 1];
  assert.equal(requests.length, before2 + 1);
  assert.deepEqual(sent.body, { action: "type", timeoutMs: 10000, selector: "#a", text: "привет" });
});

test("ответ не JSON превращается в понятную ошибку", async () => {
  const result = await call("browser_eval", { tab: "t-raw", expression: "1" }, "session-raw");
  assert.equal(result.isError, true);
  assert.equal(textOf(result), "Ошибка браузера (invalid-response): не удалось разобрать ответ.");
});

test("browser_goto без вкладки открывает новую", async () => {
  const before = requests.length;
  const result = await call("browser_goto", { url: "https://example.com" }, "session-goto");
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /^Переход выполнен: /);
  assert.deepEqual(pathsOf().slice(before), ["/v1/tabs"]);
});
