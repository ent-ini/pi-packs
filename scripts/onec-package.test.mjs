// Проверка пакета `tools/1c` через SDK pi-web и поддельный сервер OData 1С.
//
// Реальная 1С не нужна: поддельный сервер отвечает по протоколу OData 3.0
// (служебный документ, $metadata, выборки, $inlinecount) и записывает все запросы.
// Запуск:
//
//   PI_WEB_ROOT=<путь к pi-web> npm run test:1c
//
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const piWebRoot = process.env.PI_WEB_ROOT;
if (!piWebRoot) {
  throw new Error("Set PI_WEB_ROOT to a pi-web checkout that has node_modules/@earendil-works/pi-coding-agent");
}
const sdk = join(piWebRoot, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const extensionPath = join(root, "tools/1c/index.ts");
const skillPath = join(root, "tools/1c/skills/onec/SKILL.md");

const USER = "api";
const PASSWORD = "s3cret-1c-pass";
const TOOL_NAMES = ["onec_bases", "onec_count", "onec_get", "onec_metadata", "onec_query"];
const BASE_PATH = "/odata/standard.odata";

const CONTRAGENTS = [
  { Ref_Key: "11111111-1111-1111-1111-111111111111", Description: "ООО Ромашка", ИНН: "7701234567", DeletionMark: false },
  { Ref_Key: "22222222-2222-2222-2222-222222222222", Description: "ИП Иванов", ИНН: "770987654321", DeletionMark: false },
];
const REGISTER = [
  { Recorder: "33333333-3333-3333-3333-333333333333", Period: "2026-01-01T00:00:00", LineNumber: 1, Курс: 90.5 },
];
const bigRows = Array.from({ length: 50 }, (_, index) => ({
  Ref_Key: String(index + 1).padStart(8, "0") + "-0000-0000-0000-000000000000",
  Description: `Строка ${index + 1}`,
  Text: "я".repeat(4000),
}));

const METADATA_XML = `<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">
  <edmx:DataServices m:DataServiceVersion="3.0" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
    <Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="StandardODATA">
      <EntityType Name="Catalog_Контрагенты">
        <Key><PropertyRef Name="Ref_Key"/></Key>
        <Property Name="Ref_Key" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Description" Type="Edm.String" Nullable="true"/>
        <Property Name="ИНН" Type="Edm.String" Nullable="true"/>
        <Property Name="DeletionMark" Type="Edm.Boolean" Nullable="false"/>
      </EntityType>
      <EntityType Name="InformationRegister_КурсыВалют">
        <Key><PropertyRef Name="Recorder"/><PropertyRef Name="LineNumber"/></Key>
        <Property Name="Recorder" Type="Edm.Guid" Nullable="false"/>
        <Property Name="Period" Type="Edm.DateTime" Nullable="true"/>
        <Property Name="LineNumber" Type="Edm.Int64" Nullable="false"/>
        <Property Name="Курс" Type="Edm.Double" Nullable="true"/>
      </EntityType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

// --- поддельный сервер OData --------------------------------------------------

const requests = [];
let failNext500 = 0;

const send = (res, status, payload) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
};
const odataError = (res, status, code, value) =>
  send(res, status, { "odata.error": { code, message: { lang: "ru", value } } });

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const path = decodeURIComponent(url.pathname);
  requests.push({ method: req.method, path, params: Object.fromEntries(url.searchParams), authorization: req.headers.authorization });

  const expected = "Basic " + Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
  if (req.headers.authorization !== expected) return odataError(res, 401, "0", "Неверный логин или пароль");
  if (req.method !== "GET") return odataError(res, 405, "0", "Метод не поддерживается");

  if (failNext500 > 0) {
    failNext500 -= 1;
    return odataError(res, 500, "0", "Внутренняя ошибка OData сервиса");
  }

  if (path === `${BASE_PATH}/`) {
    return send(res, 200, {
      "odata.metadata": "http://127.0.0.1" + BASE_PATH,
      value: [
        { name: "Catalog_Контрагенты", url: "Catalog_Контрагенты" },
        { name: "Document_РеализацияТоваровУслуг", url: "Document_РеализацияТоваровУслуг" },
        { name: "InformationRegister_КурсыВалют", url: "InformationRegister_КурсыВалют" },
        { name: "Catalog_Большая", url: "Catalog_Большая" },
      ],
    });
  }
  if (path === `${BASE_PATH}/$metadata`) {
    res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
    return res.end(METADATA_XML);
  }

  const entityMatch = /^\/odata\/standard\.odata\/([A-Za-zА-Яа-яЁё0-9_]+)(?:\((guid'([0-9a-f-]{36})')\))?$/.exec(path);
  if (!entityMatch) return odataError(res, 404, "0", "Ресурс не найден");
  const entity = entityMatch[1];
  const guid = entityMatch[3];

  if (guid) {
    const rows = entity === "Catalog_Контрагенты" ? CONTRAGENTS : entity === "InformationRegister_КурсыВалют" ? REGISTER : [];
    const row = rows.find((item) => item.Ref_Key === guid);
    if (!row) return odataError(res, 404, "0", `Объект с ключом ${guid} не найден`);
    return send(res, 200, { "odata.metadata": "m", ...row });
  }

  const table =
    entity === "Catalog_Контрагенты"
      ? CONTRAGENTS
      : entity === "InformationRegister_КурсыВалют"
        ? REGISTER
        : entity === "Catalog_Большая"
          ? bigRows
          : null;
  if (!table) return odataError(res, 404, "8", `Сущность '${entity}' не найдена`);

  const filter = url.searchParams.get("$filter") || "";
  if (filter.includes("contains(")) return odataError(res, 500, "0", "Функция \"contains\" не поддерживается");
  if (/Date eq/.test(filter)) return odataError(res, 400, "0", "Ошибка при разборе опции запроса $filter");

  let rows = table.filter((row) => {
    const match = /^startswith\(Description,'([^']*)'\)$/.exec(filter);
    if (!match) return true;
    return String(row.Description ?? "").startsWith(match[1]);
  });

  const orderby = url.searchParams.get("$orderby");
  if (orderby === "Ref_Key asc") rows = [...rows].sort((a, b) => String(a.Ref_Key).localeCompare(String(b.Ref_Key)));
  const skip = Number(url.searchParams.get("$skip") || 0);
  const top = Number(url.searchParams.get("$top") || 10);
  const page = rows.slice(skip, skip + top);

  const select = url.searchParams.get("$select");
  const value = select
    ? page.map((row) => Object.fromEntries(select.split(",").map((key) => [key, row[key]])))
    : page;
  const body = { "odata.metadata": "m", value };
  if (url.searchParams.get("$inlinecount") === "allpages") body["odata.count"] = String(rows.length);
  return send(res, 200, body);
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

// --- загрузка пакета через SDK ------------------------------------------------

const home = await mkdtemp(join(tmpdir(), "pi-packs-1c-"));
process.env.HOME = home;
const agentDir = join(home, ".pi/agent");
const cwd = join(home, "workspace");
const secrets = join(cwd, ".secrets");
await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(secrets, { recursive: true })]);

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

const call = (name, params = {}) =>
  tools.get(name).definition.execute("call-1", params, undefined, undefined, { cwd });
const textOf = (result) => (result.content ?? []).map((block) => block.text ?? "").join("\n");
const jsonOf = (result) => JSON.parse(textOf(result));
const pathsOf = () => requests.map((request) => request.path);

const envFile = `${BASE_PATH}`;
const writeEnv = (lines) => writeFile(join(secrets, "1c.env"), lines.join("\n") + "\n", { mode: 0o600 });
const resetRequests = () => requests.splice(0, requests.length);

test.after(async () => {
  await new Promise((done) => server.close(done));
  await rm(home, { force: true, recursive: true });
});

// --- проверки ----------------------------------------------------------------

test("SDK загружает расширение и регистрирует пять инструментов", () => {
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
  assert.ok(skills.some((skill) => skill.name === "onec"));
});

test("без файла настроек инструменты не ходят в сеть", async () => {
  await rm(join(secrets, "1c.env"), { force: true });
  resetRequests();
  for (const name of TOOL_NAMES) {
    const result = await call(name, { entity: "Catalog_Контрагенты" });
    assert.equal(result.isError, undefined, name);
    assert.match(textOf(result), /1С не настроена/, name);
  }
  assert.equal(requests.length, 0);
});

test("onec_bases показывает базу и проверяет вход, не раскрывая пароль", async () => {
  await writeEnv([`ONEC_URL=${origin}${envFile}`, `ONEC_USER=${USER}`, `ONEC_PASSWORD=${PASSWORD}`, "ONEC_LABEL=Тестовая база"]);
  resetRequests();
  const result = await call("onec_bases", { check: true });
  assert.equal(result.isError, undefined);
  const data = jsonOf(result);
  assert.equal(data.bases.length, 1);
  assert.equal(data.bases[0].label, "Тестовая база");
  assert.equal(data.bases[0].ok, true);
  assert.equal(data.bases[0].entities, 4);
  assert.ok(!textOf(result).includes(PASSWORD));
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].path, `${BASE_PATH}/`);
});

test("несколько баз: выбор по base и ошибка без base", async () => {
  await writeEnv([
    `ONEC_URL=${origin}${envFile}`,
    `ONEC_USER=${USER}`,
    `ONEC_PASSWORD=${PASSWORD}`,
    `ONEC_ZSK_URL=${origin}${envFile}`,
    `ONEC_ZSK_USER=${USER}`,
    `ONEC_ZSK_PASSWORD=${PASSWORD}`,
  ]);
  const listed = jsonOf(await call("onec_bases", {}));
  assert.deepEqual(listed.bases.map((base) => base.base), ["main", "zsk"]);

  const ambiguous = await call("onec_query", { entity: "Catalog_Контрагенты" });
  assert.equal(ambiguous.isError, true);
  assert.match(textOf(ambiguous), /Укажи base/);

  const chosen = await call("onec_query", { base: "zsk", entity: "Catalog_Контрагенты" });
  assert.equal(chosen.isError, undefined);
  assert.equal(jsonOf(chosen).base, "zsk");
});

test("onec_metadata перечисляет сущности с поиском и видом", async () => {
  await writeEnv([`ONEC_URL=${origin}${envFile}`, `ONEC_USER=${USER}`, `ONEC_PASSWORD=${PASSWORD}`]);
  const all = jsonOf(await call("onec_metadata", {}));
  assert.equal(all.total, 4);
  assert.equal(all.shown, 4);

  const found = jsonOf(await call("onec_metadata", { search: "контраг" }));
  assert.deepEqual(found.entities, ["Catalog_Контрагенты"]);

  const docs = jsonOf(await call("onec_metadata", { kind: "Document" }));
  assert.deepEqual(docs.entities, ["Document_РеализацияТоваровУслуг"]);

  const one = jsonOf(await call("onec_metadata", { limit: 1 }));
  assert.equal(one.shown, 1);
  assert.equal(one.matched, 4);
});

test("onec_metadata по сущности отдаёт поля и ключ", async () => {
  const result = await call("onec_metadata", { entity: "InformationRegister_КурсыВалют" });
  assert.equal(result.isError, undefined);
  const text = textOf(result);
  assert.match(text, /ключ: Recorder, LineNumber/);
  assert.match(text, /Курс: Edm\.Double/);
  assert.deepEqual(result.details.keys, ["Recorder", "LineNumber"]);
  assert.equal(result.details.fields.length, 4);

  const before = requests.length;
  const missing = await call("onec_metadata", { entity: "Catalog_НетТакой" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /не найдена в метаданных/);
  assert.equal(requests.length, before, "$metadata берётся из кэша");
});

test("onec_query подставляет Ref_Key asc, читает страницу и считает итог", async () => {
  resetRequests();
  const result = await call("onec_query", { entity: "Catalog_Контрагенты", top: 1, count: true });
  assert.equal(result.isError, undefined);
  const data = jsonOf(result);
  assert.equal(data.total, 2);
  assert.equal(data.returned, 1);
  assert.equal(data.hasMore, true);
  assert.equal(data.value[0].Description, "ООО Ромашка");
  const sent = requests[requests.length - 1];
  assert.equal(sent.params.$orderby, "Ref_Key asc");
  assert.equal(sent.params.$inlinecount, "allpages");
  assert.equal(sent.params.$top, "1");

  const second = jsonOf(await call("onec_query", { entity: "Catalog_Контрагенты", top: 1, skip: 1, count: true }));
  assert.equal(second.value[0].Description, "ИП Иванов");
  assert.equal(second.hasMore, false);
});

test("onec_query передаёт filter, fields и orderby", async () => {
  resetRequests();
  const result = await call("onec_query", {
    entity: "Catalog_Контрагенты",
    filter: "startswith(Description,'ООО')",
    fields: ["Ref_Key", "Description"],
    orderby: "Description desc",
  });
  assert.equal(result.isError, undefined);
  const data = jsonOf(result);
  assert.equal(data.value.length, 1);
  assert.deepEqual(Object.keys(data.value[0]).sort(), ["Description", "Ref_Key"]);
  const sent = requests[requests.length - 1];
  assert.equal(sent.params.$filter, "startswith(Description,'ООО')");
  assert.equal(sent.params.$select, "Ref_Key,Description");
  assert.equal(sent.params.$orderby, "Description desc");
});

test("onec_query не подставляет orderby для регистров", async () => {
  resetRequests();
  const result = await call("onec_query", { entity: "InformationRegister_КурсыВалют" });
  assert.equal(result.isError, undefined);
  assert.equal(requests[requests.length - 1].params.$orderby, undefined);
  assert.equal(jsonOf(result).value.length, 1);
});

test("onec_query проверяет параметры до запроса", async () => {
  resetRequests();
  const cases = [
    [{ entity: "Catalog_Контрагенты/../Document" }, /Имя сущности указано неверно/],
    [{ entity: "Catalog_Контрагенты", top: 500 }, /top должно быть от 1 до 200/],
    [{ entity: "Catalog_Контрагенты", top: 1.5 }, /top должно быть целым числом/],
    [{ entity: "Catalog_Контрагенты", skip: -1 }, /skip должно быть от 0/],
    [{ entity: "Catalog_Контрагенты", orderby: "Ref_Key; DROP" }, /Неверный orderby/],
    [{ entity: "Catalog_Контрагенты", fields: ["Ref_Key", "a b"] }, /Неверное имя поля/],
    [{ entity: "Catalog_Контрагенты", filter: "a".repeat(2001) }, /Слишком длинный filter/],
  ];
  for (const [params, pattern] of cases) {
    const result = await call("onec_query", params);
    assert.equal(result.isError, true, JSON.stringify(params));
    assert.match(textOf(result), pattern, JSON.stringify(params));
  }
  assert.equal(requests.length, 0);
});

test("onec_count считает через $inlinecount", async () => {
  resetRequests();
  const result = await call("onec_count", { entity: "Catalog_Контрагенты" });
  assert.equal(result.isError, undefined);
  assert.equal(jsonOf(result).count, 2);
  const sent = requests[requests.length - 1];
  assert.equal(sent.params.$inlinecount, "allpages");
  assert.equal(sent.params.$top, "1");

  const filtered = jsonOf(await call("onec_count", { entity: "Catalog_Контрагенты", filter: "startswith(Description,'ООО')" }));
  assert.equal(filtered.count, 1);
});

test("onec_get читает запись по GUID и проверяет ref", async () => {
  resetRequests();
  const result = await call("onec_get", { entity: "Catalog_Контрагенты", ref: "11111111-1111-1111-1111-111111111111" });
  assert.equal(result.isError, undefined);
  assert.equal(jsonOf(result).record.Description, "ООО Ромашка");
  assert.equal(requests[0].path, `${BASE_PATH}/Catalog_Контрагенты(guid'11111111-1111-1111-1111-111111111111')`);

  const quoted = await call("onec_get", {
    entity: "Catalog_Контрагенты",
    ref: "guid'22222222-2222-2222-2222-222222222222'",
  });
  assert.equal(jsonOf(quoted).record.Description, "ИП Иванов");

  const before = requests.length;
  const bad = await call("onec_get", { entity: "Catalog_Контрагенты", ref: "../etc/passwd" });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /ref должен быть GUID/);
  assert.equal(requests.length, before);
});

test("ошибки 1С приходят понятным текстом, без пароля", async () => {
  const missing = await call("onec_query", { entity: "Catalog_НетТакой" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /1С вернула ошибку \(HTTP 404\): Сущность 'Catalog_НетТакой' не найдена/);

  const unsupported = await call("onec_query", { entity: "Catalog_Контрагенты", filter: "contains(Description,'ООО')" });
  assert.equal(unsupported.isError, true);
  assert.match(textOf(unsupported), /contains/);
  assert.ok(!textOf(unsupported).includes(PASSWORD));
});

test("неверный пароль даёт понятную ошибку без раскрытия секрета", async () => {
  await writeEnv([`ONEC_URL=${origin}${envFile}`, "ONEC_USER=api", "ONEC_PASSWORD=wrong-1c-pass"]);
  const result = await call("onec_query", { entity: "Catalog_Контрагенты" });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /1С отклонила вход \(HTTP 401\)/);
  assert.ok(!textOf(result).includes("wrong-1c-pass"));
});

test("временная 500 «Внутренняя ошибка OData» повторяется", async () => {
  await writeEnv([`ONEC_URL=${origin}${envFile}`, `ONEC_USER=${USER}`, `ONEC_PASSWORD=${PASSWORD}`]);
  resetRequests();
  failNext500 = 1;
  const result = await call("onec_query", { entity: "Catalog_Контрагенты", top: 1 });
  assert.equal(result.isError, undefined);
  assert.equal(jsonOf(result).returned, 1);
  assert.equal(requests.length, 2);
});

test("все запросы пакета — только GET", () => {
  assert.ok(requests.length > 0);
  for (const request of requests) assert.equal(request.method, "GET", request.path);
});

test("большой ответ обрезается с пометкой truncated", async () => {
  await writeEnv([`ONEC_URL=${origin}${envFile}`, `ONEC_USER=${USER}`, `ONEC_PASSWORD=${PASSWORD}`]);
  const result = await call("onec_query", { entity: "Catalog_Большая", top: 50 });
  assert.equal(result.isError, undefined);
  const data = jsonOf(result);
  assert.equal(data.truncated, true);
  assert.ok(data.returned > 0 && data.returned < 50);
  assert.match(data.hint, /уменьши top/);
  assert.ok(textOf(result).length <= 120000);
});
