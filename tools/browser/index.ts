//
// Пакет «Браузер» — инструменты агента для встроенного Chromium.
//
// Слои разделены: pi-web владеет процессом Chromium, вкладками и loopback-мостом, пакет —
// только тем, что видит и вызывает агент. У пакета нет ни настроек, ни файла секретов:
// адрес моста и токен платформа передаёт в окружении процесса.
//
// Правила, которые пакет держит сам:
//   - каждый запрос несёт Authorization и X-Pi-Browser-Owner;
//   - токен и адрес моста никогда не попадают в сообщения агенту;
//   - вкладка по умолчанию запоминается на сессию агента, явный tab всегда выигрывает;
//   - вкладки общие: владелец — только служебная метка, доступ по владельцу не ограничен.
//

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_TIMEOUT_MS = 60_000;
const LONG_TIMEOUT_MS = 120_000;
const MAX_TEXT_LENGTH = 100_000;
const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
const MIN_ACTION_TIMEOUT_MS = 1_000;
const MAX_ACTION_TIMEOUT_MS = 30_000;
const MIN_VIEWPORT_WIDTH = 320;
const MAX_VIEWPORT_WIDTH = 1600;
const MIN_VIEWPORT_HEIGHT = 240;
const MAX_VIEWPORT_HEIGHT = 1200;

const NOT_CONNECTED =
  "Встроенный браузер не подключён: платформа не передала PI_WEB_BROWSER_URL/PI_WEB_BROWSER_TOKEN. Сообщи администратору.";
const NO_SESSION = "Не удалось определить сессию агента.";
const NO_TAB = "Не выбрана вкладка: укажи tab (список — browser_tabs) или открой новую: browser_open.";
const BAD_RESPONSE = "Ошибка браузера (invalid-response): не удалось разобрать ответ.";
const ACTION_NAMES = ["click", "type", "press", "scroll", "select", "hover"];

/** Последняя вкладка, с которой работала сессия агента: `agent:<sessionId>` → id вкладки. */
const lastTab = new Map<string, string>();

type TextBlock = { type: "text"; text: string };
type ImageBlock = { type: "image"; data: string; mimeType: string };
type ToolOutcome = { content: (TextBlock | ImageBlock)[]; details: Record<string, never>; isError?: boolean };

type BridgeAnswer =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; code: string; text: string };

function answer(text: string): ToolOutcome {
  return { content: [{ type: "text", text }], details: {} };
}

function failure(text: string): ToolOutcome {
  return { content: [{ type: "text", text }], details: {}, isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asText(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Владелец запроса: `agent:<sessionId>`. Сессия не определена — запроса не будет. */
function ownerOf(ctx: ExtensionToolContext): string | null {
  try {
    const sid = ctx.sessionManager.getSessionId();
    return typeof sid === "string" && SESSION_ID.test(sid) ? `agent:${sid}` : null;
  } catch {
    return null;
  }
}

function bridgeConfigured(): boolean {
  return Boolean(process.env.PI_WEB_BROWSER_URL) && Boolean(process.env.PI_WEB_BROWSER_TOKEN);
}

function reasonOf(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return "превышено время ожидания ответа";
  if (name === "AbortError") return "запрос отменён";
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200) || "неизвестная ошибка";
}

/** Один запрос к loopback-мосту. Секрет и адрес моста в сообщения не попадают. */
async function callBridge(
  owner: string,
  signal: AbortSignal | undefined,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<BridgeAnswer> {
  const base = process.env.PI_WEB_BROWSER_URL ?? "";
  const token = process.env.PI_WEB_BROWSER_TOKEN ?? "";
  if (!base || !token) return { ok: false, code: "not-connected", text: NOT_CONNECTED };
  const hide = (value: string) => value.split(token).join("…").split(base).join("…");

  let response: Response;
  try {
    const signals = [signal, AbortSignal.timeout(timeoutMs)].filter(Boolean) as AbortSignal[];
    response = await fetch(base.replace(/\/+$/, "") + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "X-Pi-Browser-Owner": owner,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    return {
      ok: false,
      code: "network",
      text: `Не удалось связаться со встроенным браузером: ${hide(reasonOf(error))}`,
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, code: "invalid-response", text: BAD_RESPONSE };
  }

  const data = isRecord(payload) ? payload : {};
  const error = isRecord(data.error) ? data.error : {};
  if (!response.ok || data.ok === false) {
    const code = asText(error.code) || "unknown";
    const message = asText(error.message) || "неизвестная ошибка";
    return { ok: false, code: hide(code), text: `Ошибка браузера (${hide(code)}): ${hide(message)}` };
  }
  return { ok: true, body: data };
}

/** Вкладка из ответа моста. */
function tabOf(body: Record<string, unknown>): {
  id: string;
  title: string;
  url: string;
  width?: number;
  height?: number;
  autoResize?: boolean;
} {
  const tab = isRecord(body.tab) ? body.tab : {};
  const viewport = isRecord(tab.viewport) ? tab.viewport : {};
  return {
    id: asString(tab.id),
    title: asString(tab.title),
    url: asString(tab.url),
    width: asNumber(viewport.width),
    height: asNumber(viewport.height),
    autoResize: typeof tab.autoResize === "boolean" ? tab.autoResize : undefined,
  };
}

/** Размер и режим вьюпорта вкладки для списка и ответов. */
function viewportLabel(tab: Record<string, unknown>): string {
  const viewport = isRecord(tab.viewport) ? tab.viewport : {};
  const width = asNumber(viewport.width);
  const height = asNumber(viewport.height);
  if (width === undefined || height === undefined) return "";
  return ` · ${width}×${height} (${tab.autoResize === false ? "фикс." : "по окну"})`;
}

/** Явный tab выигрывает и запоминается; иначе берём запомненную вкладку сессии. */
function pickTab(owner: string, explicit: unknown): { id: string; remembered: boolean } | null {
  const given = asText(explicit);
  if (given) {
    lastTab.set(owner, given);
    return { id: given, remembered: false };
  }
  const known = lastTab.get(owner);
  return known ? { id: known, remembered: true } : null;
}

/** Запрос к вкладке; исчезнувшая запомненная вкладка забывается. */
async function callTab(
  owner: string,
  signal: AbortSignal | undefined,
  method: "POST" | "DELETE",
  tab: { id: string; remembered: boolean },
  suffix: string,
  body: unknown,
  timeoutMs: number,
): Promise<BridgeAnswer> {
  const result = await callBridge(
    owner,
    signal,
    method,
    `/v1/tabs/${encodeURIComponent(tab.id)}${suffix}`,
    body,
    timeoutMs,
  );
  if (!result.ok && result.code === "tab-not-found" && tab.remembered) lastTab.delete(owner);
  return result;
}

/** Новая вкладка; мост сам запускает браузер при необходимости. Владелец — текущая сессия. */
async function openTab(
  owner: string,
  signal: AbortSignal | undefined,
  url: string | undefined,
): Promise<BridgeAnswer> {
  const result = await callBridge(owner, signal, "POST", "/v1/tabs", url === undefined ? {} : { url }, DEFAULT_TIMEOUT_MS);
  if (result.ok) {
    const id = tabOf(result.body).id;
    if (id) lastTab.set(owner, id);
  }
  return result;
}

/** Подпись владельца вкладки. Доступ к вкладкам общий, владелец — только метка. */
function ownerLabel(tab: Record<string, unknown>): string {
  if (tab.owner === "user") return "пользователь";
  return "агент";
}

type ActionInput = {
  action?: unknown;
  selector?: unknown;
  x?: unknown;
  y?: unknown;
  text?: unknown;
  key?: unknown;
  value?: unknown;
  deltaX?: unknown;
  deltaY?: unknown;
  timeoutMs?: unknown;
};

/** Проверка и сборка тела действия: в мост уходят только поля, относящиеся к действию. */
function buildAction(params: ActionInput): { body: Record<string, unknown> } | { message: string } {
  const action = asString(params.action);
  if (!ACTION_NAMES.includes(action)) {
    return { message: `Неизвестное действие: ${action || "(не указано)"}. Доступны: ${ACTION_NAMES.join(", ")}.` };
  }
  const timeoutMs = asNumber(params.timeoutMs) ?? DEFAULT_ACTION_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_ACTION_TIMEOUT_MS || timeoutMs > MAX_ACTION_TIMEOUT_MS) {
    return { message: `timeoutMs должен быть целым числом от ${MIN_ACTION_TIMEOUT_MS} до ${MAX_ACTION_TIMEOUT_MS}.` };
  }
  const selector = asText(params.selector);
  const x = asNumber(params.x);
  const y = asNumber(params.y);
  const body: Record<string, unknown> = { action, timeoutMs };

  switch (action) {
    case "click": {
      const point = x !== undefined && y !== undefined;
      if (!selector && !point) return { message: "Для click нужен selector или пара x и y." };
      if (selector) body.selector = selector;
      if (point) {
        body.x = x;
        body.y = y;
      }
      break;
    }
    case "type": {
      if (!selector || typeof params.text !== "string") return { message: "Для type нужны selector и text." };
      if (params.text.length > MAX_TEXT_LENGTH) {
        return { message: `text длиннее ${MAX_TEXT_LENGTH} символов: сократи его.` };
      }
      body.selector = selector;
      body.text = params.text;
      break;
    }
    case "press": {
      const key = asText(params.key);
      if (!key) return { message: "Для press нужен key." };
      body.key = key;
      if (selector) body.selector = selector;
      break;
    }
    case "scroll": {
      const deltaY = asNumber(params.deltaY);
      const deltaX = asNumber(params.deltaX);
      if (deltaY === undefined && !selector) return { message: "Для scroll нужен deltaY (число) или selector." };
      if (deltaY !== undefined) body.deltaY = deltaY;
      if (deltaX !== undefined) body.deltaX = deltaX;
      if (x !== undefined) body.x = x;
      if (y !== undefined) body.y = y;
      if (selector) body.selector = selector;
      break;
    }
    case "select": {
      const value = asText(params.value);
      if (!selector || !value) return { message: "Для select нужны selector и value." };
      body.selector = selector;
      body.value = value;
      break;
    }
    case "hover": {
      if (!selector) return { message: "Для hover нужен selector." };
      body.selector = selector;
      break;
    }
  }
  return { body };
}

export default function browser(pi: ExtensionAPI) {
  pi.registerTool({
    name: "browser_tabs",
    label: "Вкладки браузера",
    description:
      "Показывает состояние встроенного браузера и список открытых вкладок. Браузер общий: доступны все вкладки, владелец — только метка. Вызывай, когда нужен id вкладки или непонятно, запущен ли браузер.",
    exposure: "deferred",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const result = await callBridge(owner, signal, "GET", "/v1/status", undefined, DEFAULT_TIMEOUT_MS);
      if (!result.ok) return failure(result.text);

      const state = isRecord(result.body.state) ? result.body.state : {};
      if (state.running !== true) return answer("Браузер не запущен. Открой вкладку: browser_open.");
      const tabs = Array.isArray(state.tabs) ? state.tabs.filter(isRecord) : [];
      if (tabs.length === 0) return answer("Открытых вкладок нет.");
      const limits = isRecord(state.limits) ? state.limits : {};
      const maxTabs = asNumber(limits.maxTabs) ?? "?";
      const lines = tabs.map(
        (tab) => `${asString(tab.id)} · ${ownerLabel(tab)} · ${asString(tab.title)} — ${asString(tab.url)}${viewportLabel(tab)}`,
      );
      lines.push(`Вкладок: ${tabs.length} из ${maxTabs}.`);
      return answer(lines.join("\n"));
    },
  });

  pi.registerTool({
    name: "browser_open",
    label: "Открыть вкладку",
    description:
      "Открывает новую вкладку встроенного браузера и запоминает её как рабочую. Используй, чтобы начать работу с сайтом.",
    exposure: "deferred",
    parameters: Type.Object({
      url: Type.Optional(Type.String({ description: "Адрес страницы (http/https). Без адреса откроется пустая вкладка." })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const result = await openTab(owner, signal, asText(params.url) || undefined);
      if (!result.ok) return failure(result.text);
      const tab = tabOf(result.body);
      return answer(`Открыта вкладка ${tab.id}: ${tab.title} — ${tab.url}`);
    },
  });

  pi.registerTool({
    name: "browser_goto",
    label: "Перейти по адресу",
    description:
      "Переводит вкладку на другой адрес, а если вкладки ещё нет — открывает новую. Используй для навигации внутри уже начатой работы.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.Optional(Type.String({ description: "Id вкладки. Не указывай, если работаешь с последней открытой вкладкой." })),
      url: Type.String({ description: "Адрес страницы (http/https)." }),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const url = asText(params.url);
      if (!url) return failure("Укажи url: куда перейти.");
      const tab = pickTab(owner, params.tab);
      const result = tab
        ? await callTab(owner, signal, "POST", tab, "/navigate", { url }, DEFAULT_TIMEOUT_MS)
        : await openTab(owner, signal, url);
      if (!result.ok) return failure(result.text);
      const info = tabOf(result.body);
      return answer(`Переход выполнен: ${info.title} — ${info.url}`);
    },
  });

  pi.registerTool({
    name: "browser_viewport",
    label: "Размер вкладки",
    description:
      "Задаёт размер страницы (вьюпорт) вкладки или включает/выключает подстройку под окно пользователя. Используй, когда нужна одинаковая вёрстка на всех устройствах (фиксированный размер, например 390×844 для мобильного вида) или чтобы вернуть следование размеру окна.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.Optional(Type.String({ description: "Id вкладки. Не указывай, если работаешь с последней открытой вкладкой." })),
      autoResize: Type.Optional(
        Type.Boolean({
          description:
            "true — вкладка следует за размером окна пользователя; false — размер фиксирован. Явные width и height без этого поля включают фиксированный режим.",
        }),
      ),
      width: Type.Optional(
        Type.Number({ description: `Ширина вьюпорта, целое число ${MIN_VIEWPORT_WIDTH}–${MAX_VIEWPORT_WIDTH} (вместе с height).` }),
      ),
      height: Type.Optional(
        Type.Number({ description: `Высота вьюпорта, целое число ${MIN_VIEWPORT_HEIGHT}–${MAX_VIEWPORT_HEIGHT} (вместе с width).` }),
      ),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const width = asNumber(params.width);
      const height = asNumber(params.height);
      const hasWidth = params.width !== undefined;
      const hasHeight = params.height !== undefined;
      const hasAutoResize = params.autoResize !== undefined;
      if (!hasWidth && !hasHeight && !hasAutoResize) {
        return failure("Укажи размер (width и height) или autoResize.");
      }
      if (hasWidth !== hasHeight) return failure("Укажи и width, и height.");
      if (hasWidth) {
        if (
          width === undefined ||
          height === undefined ||
          !Number.isInteger(width) ||
          !Number.isInteger(height) ||
          width < MIN_VIEWPORT_WIDTH ||
          width > MAX_VIEWPORT_WIDTH ||
          height < MIN_VIEWPORT_HEIGHT ||
          height > MAX_VIEWPORT_HEIGHT
        ) {
          return failure(
            `Размер вкладки — целые числа: width от ${MIN_VIEWPORT_WIDTH} до ${MAX_VIEWPORT_WIDTH}, height от ${MIN_VIEWPORT_HEIGHT} до ${MAX_VIEWPORT_HEIGHT}.`,
          );
        }
      }
      if (hasAutoResize && typeof params.autoResize !== "boolean") {
        return failure("autoResize должен быть true или false.");
      }
      const body: Record<string, unknown> = {};
      if (hasWidth) {
        body.width = width;
        body.height = height;
      }
      if (hasAutoResize) body.autoResize = params.autoResize;
      const tab = pickTab(owner, params.tab);
      if (!tab) return failure(NO_TAB);
      const result = await callTab(owner, signal, "POST", tab, "/viewport", body, DEFAULT_TIMEOUT_MS);
      if (!result.ok) return failure(result.text);
      const info = tabOf(result.body);
      const size = info.width !== undefined && info.height !== undefined ? `${info.width}×${info.height}` : "";
      const mode = info.autoResize === false ? "размер фиксирован" : "подстраивается под окно";
      return answer(`Размер вкладки ${info.id || tab.id}: ${size ? `${size}, ` : ""}${mode}.`);
    },
  });

  pi.registerTool({
    name: "browser_shot",
    label: "Скриншот вкладки",
    description:
      "Снимает скриншот вкладки и возвращает изображение. Используй для визуальной проверки страницы и перед рискованными действиями.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.Optional(Type.String({ description: "Id вкладки. Не указывай, если работаешь с последней открытой вкладкой." })),
      fullPage: Type.Optional(Type.Boolean({ description: "Снять всю страницу, а не только видимую часть." })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const tab = pickTab(owner, params.tab);
      if (!tab) return failure(NO_TAB);
      const body = typeof params.fullPage === "boolean" ? { fullPage: params.fullPage } : {};
      const result = await callTab(owner, signal, "POST", tab, "/screenshot", body, LONG_TIMEOUT_MS);
      if (!result.ok) return failure(result.text);

      const width = asNumber(result.body.width) ?? "?";
      const height = asNumber(result.body.height) ?? "?";
      return {
        content: [
          { type: "text", text: `Скриншот вкладки ${tab.id} (${width}×${height})` },
          { type: "image", data: asString(result.body.data), mimeType: asString(result.body.mimeType) || "image/jpeg" },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "browser_act",
    label: "Действие на странице",
    description:
      "Выполняет действие на странице: клик, ввод текста, клавиша, прокрутка, выбор значения, наведение. Используй для форм и элементов интерфейса.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.Optional(Type.String({ description: "Id вкладки. Не указывай, если работаешь с последней открытой вкладкой." })),
      action: Type.Union(
        [
          Type.Literal("click"),
          Type.Literal("type"),
          Type.Literal("press"),
          Type.Literal("scroll"),
          Type.Literal("select"),
          Type.Literal("hover"),
        ],
        { description: "Что сделать: click, type, press, scroll, select или hover." },
      ),
      selector: Type.Optional(Type.String({ description: "CSS-селектор элемента." })),
      x: Type.Optional(Type.Number({ description: "Координата X в пикселях вьюпорта (для click и scroll)." })),
      y: Type.Optional(Type.Number({ description: "Координата Y в пикселях вьюпорта (для click и scroll)." })),
      text: Type.Optional(Type.String({ description: "Текст для ввода (для type)." })),
      key: Type.Optional(Type.String({ description: "Клавиша, например Enter или Escape (для press)." })),
      value: Type.Optional(Type.String({ description: "Значение option (для select)." })),
      deltaX: Type.Optional(Type.Number({ description: "Прокрутка по горизонтали в пикселях (для scroll)." })),
      deltaY: Type.Optional(Type.Number({ description: "Прокрутка по вертикали в пикселях (для scroll)." })),
      timeoutMs: Type.Optional(
        Type.Number({ description: "Таймаут действия в миллисекундах: целое от 1000 до 30000, по умолчанию 10000." }),
      ),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const built = buildAction(params);
      if ("message" in built) return failure(built.message);
      const tab = pickTab(owner, params.tab);
      if (!tab) return failure(NO_TAB);
      const result = await callTab(owner, signal, "POST", tab, "/act", built.body, DEFAULT_TIMEOUT_MS);
      if (!result.ok) return failure(result.text);
      const info = tabOf(result.body);
      return answer(`Выполнено: ${asString(built.body.action)} — ${info.title} — ${info.url}`);
    },
  });

  pi.registerTool({
    name: "browser_eval",
    label: "JS на странице",
    description:
      "Выполняет JavaScript-выражение на странице и возвращает результат в JSON. Используй, чтобы прочитать данные со страницы, когда кликами это долго.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.Optional(Type.String({ description: "Id вкладки. Не указывай, если работаешь с последней открытой вкладкой." })),
      expression: Type.String({ description: "JavaScript-выражение, например document.title." }),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const expression = asText(params.expression);
      if (!expression) return failure("Укажи expression: что выполнить на странице.");
      if (expression.length > MAX_TEXT_LENGTH) {
        return failure(`expression длиннее ${MAX_TEXT_LENGTH} символов: сократи его.`);
      }
      const tab = pickTab(owner, params.tab);
      if (!tab) return failure(NO_TAB);
      const result = await callTab(owner, signal, "POST", tab, "/evaluate", { expression }, DEFAULT_TIMEOUT_MS);
      if (!result.ok) return failure(result.text);

      const value = result.body.value;
      const printed = value === undefined ? "undefined" : JSON.stringify(value, null, 2);
      return answer(printed ?? "undefined");
    },
  });

  pi.registerTool({
    name: "browser_upload",
    label: "Загрузить файл",
    description:
      "Прикрепляет файл из рабочего пространства к элементу выбора файла на странице. Используй для загрузки документов и картинок на сайт.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.Optional(Type.String({ description: "Id вкладки. Не указывай, если работаешь с последней открытой вкладкой." })),
      selector: Type.String({ description: "CSS-селектор элемента input type=file." }),
      path: Type.String({ description: "Путь к файлу относительно рабочего пространства сотрудника." }),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const selector = asText(params.selector);
      const path = asText(params.path);
      if (!selector || !path) return failure("Для загрузки файла нужны selector и path.");
      const tab = pickTab(owner, params.tab);
      if (!tab) return failure(NO_TAB);
      const result = await callTab(
        owner,
        signal,
        "POST",
        tab,
        "/upload",
        { selector, path, cwd: ctx.cwd },
        LONG_TIMEOUT_MS,
      );
      if (!result.ok) return failure(result.text);

      const files = Array.isArray(result.body.files) ? result.body.files.map((file) => asString(file)) : [];
      return answer(`Файлы прикреплены: ${files.join(", ")}`);
    },
  });

  pi.registerTool({
    name: "browser_close",
    label: "Закрыть вкладку",
    description:
      "Закрывает вкладку по id. Браузер общий, поэтому закрыть можно любую вкладку из списка. Используй, когда работа с сайтом закончена или упёрлась в лимит вкладок.",
    exposure: "deferred",
    parameters: Type.Object({
      tab: Type.String({ description: "Id вкладки, которую нужно закрыть (список — browser_tabs)." }),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const owner = ownerOf(ctx);
      if (!owner) return failure(NO_SESSION);
      if (!bridgeConfigured()) return failure(NOT_CONNECTED);

      const tabId = asText(params.tab);
      if (!tabId) return failure("Укажи tab: какую вкладку закрыть (список — browser_tabs).");
      const result = await callBridge(
        owner,
        signal,
        "DELETE",
        `/v1/tabs/${encodeURIComponent(tabId)}`,
        undefined,
        DEFAULT_TIMEOUT_MS,
      );
      if (!result.ok) return failure(result.text);
      if (lastTab.get(owner) === tabId) lastTab.delete(owner);
      return answer("Вкладка закрыта.");
    },
  });
}
