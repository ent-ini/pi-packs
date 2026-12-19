---
name: jira
description: Работа с Jira через REST API — поиск задач по JQL, чтение карточки, создание и правка задач, комментарии, переходы по workflow, вложения. Использовать при любом упоминании Jira, задач, тикетов, спринтов, JQL.
---

# Jira

## Настройки

Значения лежат в `workspace/.secrets/jira.env`:

| Ключ | Обычно задаёт | Смысл |
|---|---|---|
| `JIRA_URL` | администратор | адрес инстанса без слэша на конце |
| `JIRA_READONLY` | администратор | `true` — только чтение, изменения запрещены |
| `JIRA_TOKEN` | сотрудник | личный PAT (Server) или API-токен (Cloud) |
| `JIRA_EMAIL` | сотрудник | e-mail для Cloud, если нужен |

При обращении к Jira проверь наличие адреса и токена, не показывая значения секретов.
Если их нет, не выполняй запрос. Воспользуйся SETUP.md рядом со скиллом:
объясни, чего не хватает, где взять значение и куда вписать. Токен в чате не запрашивай.
Разбирай файл как данные, не через shell source. Не кэшируй значения и **никогда** не выводи
содержимое токена в чат, в файлы, в логи или в `curl -v`. Собирай вызовы через
переменные окружения, а не подстановкой значения в текст команды.

## Аутентификация

- **Jira Server / Data Center (REST `api/2`)**: `Authorization: Bearer $JIRA_TOKEN`.
- **Jira Cloud** (`api/3`, ADF для текста): токен работает как Basic — `-u "$JIRA_EMAIL:$JIRA_TOKEN"`.
  Если `Bearer` отдаёт `401`, а Basic проходит — это Cloud; спроси e-mail, если его нет в настройках.
- Проверка личности: `GET $JIRA_URL/rest/api/2/myself` → `200` и объект с `name`/`accountId`.

## Чтение

```sh
# карточка задачи
curl -s -H "Authorization: Bearer $JIRA_TOKEN" \
  "$JIRA_URL/rest/api/2/issue/PROJ-123?fields=summary,status,assignee,reporter,updated,description"

# поиск по JQL: кодируй через --data-urlencode, не склеивай вручную
curl -s -G -H "Authorization: Bearer $JIRA_TOKEN" \
  --data-urlencode 'jql=project = PROJ AND resolution = Unresolved ORDER BY updated DESC' \
  --data-urlencode 'fields=summary,status,assignee,updated' \
  --data-urlencode 'maxResults=50' \
  "$JIRA_URL/rest/api/2/search"

# комментарии
curl -s -H "Authorization: Bearer $JIRA_TOKEN" \
  "$JIRA_URL/rest/api/2/issue/PROJ-123/comment"
```

Пагинация: сервер отдаёт `startAt`, `maxResults`, `total`. Проси `maxResults=50` и
двигай `startAt`, пока `startAt + maxResults < total`; не тяни «всё» одним запросом.
На Cloud поиск может требовать `POST /rest/api/3/search` с телом `{ "jql": ... }`.

## JQL — что реально работает

- Поля: `project`, `status`, `statusCategory`, `assignee`, `reporter`, `watcher`,
  `labels`, `created`, `updated`, `resolution`, `priority`, `sprint`, `fixVersion`.
- «Мои» задачи: `assignee = currentUser() AND resolution = Unresolved`.
- Свежие: `updated >= -7d`; вместо дат-строк — относительные периоды.
- Текст: `text ~ "слово"` (полнотекст, работает нестабильно) — если нужно точнее,
  ищи по `summary ~` и уточняй фильтром по проекту.
- `ORDER BY updated DESC` почти всегда нужен: без него порядок произвольный.
- Ошибка `400` на JQL — это синтаксис или неизвестное поле; прочитай `errors` в ответе
  и покажи сотруднику, а не перебирай варианты наугад.

## Изменения

Правило по умолчанию: **изменения только по явной команде на конкретную задачу**.
«Найди задачи» — это чтение. «Проставь исполнителя» — это запись, и её надо подтвердить.

Перед записью проверь `JIRA_READONLY`. Если `true` — не пытайся обойти: скажи, что
пакет настроен в режиме только чтения. Не меняй режим для выполнения запроса.

```sh
# создать задачу (Server, текст обычный; Cloud — api/3 + ADF)
curl -s -X POST -H "Authorization: Bearer $JIRA_TOKEN" -H "Content-Type: application/json" \
  --data @- "$JIRA_URL/rest/api/2/issue" <<'JSON'
{ "fields": {
    "project": { "key": "PROJ" },
    "issuetype": { "name": "Task" },
    "summary": "Короткое название",
    "description": "Описание в разметке Jira"
} }
JSON

# правка полей
curl -s -X PUT -H "Authorization: Bearer $JIRA_TOKEN" -H "Content-Type: application/json" \
  --data '{"fields":{"labels":["one","two"]}}' \
  "$JIRA_URL/rest/api/2/issue/PROJ-123"
```

- Обязательные поля зависят от проекта: `GET /rest/api/2/issue/createmeta?projectKeys=PROJ&expand=projects.issuetypes.fields`
  — там `required: true`. Не угадывай исполнителя, компоненты и кастомные поля: спроси.
- Переход: `GET /rest/api/2/issue/PROJ-123/transitions` → выбери `id` по `name` →
  `POST` на тот же адрес с `{"transition":{"id":"31"}}`.
- Комментарий: `POST /rest/api/2/issue/PROJ-123/comment` с `{"body":"..."}`.
- Вложения (Server): только `multipart/form-data`, иначе `415`:
  ```sh
  curl -s -X POST -H "Authorization: Bearer $JIRA_TOKEN" -H "X-Atlassian-Token: nocheck" \
    -F "file=@/path/file.png" "$JIRA_URL/rest/api/2/issue/PROJ-123/attachments"
  ```

## Правила

- Читай только то, что нужно для задачи; не выгружай «все проекты» ради обзора.
- В задачи и комментарии пиши от лица сотрудника: без упоминаний ассистента, без
  служебных пометок вида «сгенерировано».
- Один и тот же запрос дважды не повторяй: если `401`/`403` — проблема в токене или
  правах, повтор её не лечит.
- Не подставляй чужие значения по умолчанию (исполнитель, ЦФО, проект): отсутствие
  данных — это вопрос сотруднику, а не повод догадаться.
- Массовые операции в цикле — только с явным согласием; сначала покажи список того,
  что собираешься изменить.
- Ключи и токены не попадают ни в вывод, ни в комментарии, ни в файлы репозитория.

## Чего не делать

- Не вызывать `DELETE` задач и не чистить проекты — это всегда решение человека.
- Не редактировать чужие комментарии и не удалять их.
- Не пытаться обойти `JIRA_READONLY` через другие эндпоинты.