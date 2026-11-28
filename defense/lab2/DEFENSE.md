# Захист Лаб 2 — сценарії спершу на статиці, потім на PostgreSQL

| Поле           | Значення                                                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Проєкт         | UW Dispatcher — Uptime & Webhook Dispatcher                                                                                                                                                                                         |
| Гілка / PR     | `feature/lab2-persistence` → `main` (посилання на PR — в описі PR)                                                                                                                                                                  |
| Перевірити все | `npm install && npm run verify` (без інфраструктури); режим БД — §9                                                                                                                                                                 |
| Ключові файли  | [spec.md](../../spec.md) §3.6, §4.3–4.4, §5–7 · [ADR-0006](../../adr/0006-postgres-with-sql-tagged-templates.md) · [ADR-0007](../../adr/0007-composition-root-and-async-context.md) · [migrations/](../../migrations/0001_init.sql) |

## 1. Що зроблено — відповідність завданню

| Вимога                                                                | Де                                                                                                                                                     | Доказ                                        |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| spec: сценарії та очікувана поведінка                                 | [spec §5](../../spec.md#5-ключові-сценарії): у кожного SC — зміни даних, транзакція, інваріанти, **результат**; новий SC-10 (ідемпотентний POST)       | `npm run docs:check`                         |
| spec: схема БД, запити, сценарії помилок                              | §4.3 (об'єкти схеми), §4.4 (ключові запити + індекси), §6 (коди відповідей на ендпоінт), §7 (19 ситуацій збою)                                         | —                                            |
| Прототип на статичних даних через HTTP API                            | коміт `2a76fbf`: усі модулі, 22 ендпоінти, in-memory сховища зі статичним seed ([demo-data.ts](../../src/app/demo-data.ts)); `STORAGE=memory`          | §2, [api.test.ts](../../src/app/api.test.ts) |
| Інтеграція БД: транзакції, валідація, збої, ідемпотентність/ретраї    | коміт `662bd29`: PostgreSQL-репозиторії, [0001_init.sql](../../migrations/0001_init.sql), BullMQ, `Idempotency-Key`                                    | §6, §7                                       |
| Шари: роути — HTTP, сервіси — бізнес і доступ, SQL — лише репозиторії | `*.routes.ts` / `*.service.ts` / `*.repository.ts`; правила `sql-only-in-repositories`, `db-only-in-repositories`, `http-framework-only-in-api`        | §3                                           |
| Керування залежностями без 10–15 параметрів                           | [ADR-0007](../../adr/0007-composition-root-and-async-context.md): composition root + `AsyncLocalStorage`                                               | §4                                           |
| Логер з business-process ID у кожному рядку                           | [context.ts](../../src/platform/context.ts) + `mixin` у [logger.ts](../../src/platform/logger.ts); корінь — [api/context.ts](../../src/api/context.ts) | §5: 553 рядки, 0 без `bpId`                  |
| Один глобальний обробник помилок                                      | [error-handler.ts](../../src/api/error-handler.ts)                                                                                                     | §6                                           |
| Аудит: топ-3, N+1, поведінка на збоях                                 | §8                                                                                                                                                     | заміри, відтворені збої                      |
| ADR на БД/ORM і керування залежностями                                | [ADR-0006](../../adr/0006-postgres-with-sql-tagged-templates.md), [ADR-0007](../../adr/0007-composition-root-and-async-context.md)                     | `npm run docs:check`                         |

## 2. Спершу статика, потім БД

Порядок видно в історії гілки — кожен крок окремий коміт, що проходить усі перевірки:

| Коміт                                      | Крок                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `f6d72e4`                                  | spec + ADR-0006/0007: сценарії, схема, запити, помилки — **до коду**                                |
| `2a76fbf`                                  | прототип: усі сценарії через HTTP на in-memory даних зі статичним seed, `bpId`, глобальний обробник |
| `662bd29`                                  | PostgreSQL + BullMQ + `Idempotency-Key`; worker-процес; міграції                                    |
| `9f377a0`, `918d961`, `f914230`, `ac549fa` | знахідки аудиту (§8)                                                                                |

**Сервіси не змінилися при переході на БД.** Між прототипом і інтеграцією БД змінено 26 файлів
(+2007 рядків), але жодного сервісу чи доменного файлу:

```text
$ git diff --stat 2a76fbf 662bd29 -- 'src/modules/*/*.service.ts' 'src/modules/*/domain/*.ts'
(порожньо)
```

Це можливо, бо сервіси залежать від портів (`ports.ts` кожного модуля), а composition root
([container.ts](../../src/app/container.ts), функція `createAdapters`) обирає їхні реалізації:
`memory.ts` або `*.repository.ts`. Прототип лишився робочим режимом (`STORAGE=memory`): на ньому
йдуть швидкі API-тести, і його можна показати без Docker.

Прототип через HTTP (демо-ключ і два монітори зі статичного seed):

```text
$ curl -X POST -H "$KEY" .../v1/monitors/<refused port>/checks   # ×3
{"check":{"outcome":"fail","errorCode":"CONNECTION"},"health":{"state":"DEGRADED","consecutiveFailures":1}}
{"check":{"outcome":"fail","errorCode":"CONNECTION"},"health":{"state":"DEGRADED","consecutiveFailures":2}}
{"check":{"outcome":"fail","errorCode":"CONNECTION"},"health":{"state":"DOWN","consecutiveFailures":3}}
$ curl -H "$KEY" .../v1/incidents?status=open
{"items":[{"status":"open","severity":"down","cause":"CONNECTION", …}]}
$ curl -H "$KEY" .../v1/deliveries
{"items":[{"status":"retry_scheduled","attempts":2,"lastError":"network error", …}, …]}
```

## 3. Шари не змішані

| Шар                         | Знає                                                       | Не знає                  | Чим гарантовано                                                  |
| --------------------------- | ---------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------- |
| `api/routes/*.routes.ts`    | HTTP: шлях, zod-схема, код відповіді, presenter            | SQL, транзакції, правила | `sql-only-in-repositories`, `db-only-in-repositories`            |
| `modules/*/*.service.ts`    | бізнес-операції, перевірка доступу (`requireOwned`)        | HTTP, SQL                | `http-framework-only-in-api`, `modules-know-no-transport`, порти |
| `modules/*/*.repository.ts` | SQL, транзакції, маппінг рядків, переклад помилок драйвера | HTTP, бізнес-рішення     | рішення приходять ззовні (див. нижче)                            |
| `modules/*/domain/`         | чисті правила (машина станів, класифікація, backoff)       | будь-який IO             | `domain-is-pure`                                                 |

**Найскладніше місце — SC-03**: транзакція з блокуванням мусить бути в репозиторії, а рішення
про перехід стану — у домені. Репозиторій приймає рішення як **чисту функцію**:

```ts
// incidents.service.ts — сервіс з'єднує домен і репозиторій, SQL не бачить
await this.store.applyCheck(check, (health, incident) =>
  evaluate(health, incident, result.outcome, monitor.policy),
);
// incidents.repository.ts — BEGIN; lock health FOR UPDATE; decide(...); persist; COMMIT
```

Порушення межі блокує коміт. Дві спроби (тимчасові, відкочені):

```text
$ # import postgres з маршруту
  error sql-only-in-repositories: src/api/routes/users.routes.ts → node_modules/postgres/types/index.d.ts
$ # import Database з маршруту — правило додано після цієї перевірки (коміт ac549fa)
  error db-only-in-repositories: src/api/routes/users.routes.ts → src/platform/db/database.ts
```

## 4. Керування залежностями без протягування параметрів

Рішення — [ADR-0007](../../adr/0007-composition-root-and-async-context.md). Два механізми для двох
часів життя:

- **Ресурси процесу** (пул БД, планувальник, годинник, логер) — composition root створює один раз
  і передає в конструктори. Найбільший — `SenderService` — має 8 залежностей у конструкторі
  (порти й ресурси, створюються один раз), а його бізнес-метод `deliverDue()` — нуль аргументів.
- **Дані запиту** (`bpId`, користувач-ініціатор, назва задачі) — `AsyncLocalStorage`. Контекст
  відкриває **один** кореневий хук на кожен вхід: Fastify `onRequest`, обгортка задачі
  `runJob`, `runProcess` для старту/зупинки процесу.

Сигнатури бізнес-методів не містять ні `bpId`, ні логера, ні `userId`:

```ts
monitors.create(input); // власник — currentUserId() з контексту
checks.runNow(monitorId); // доступ — requireOwned(), теж з контексту
incidents.acknowledge(id); // хто підтвердив — з контексту
```

## 5. Логер, прив'язаний до bpId

`createLogger` додає `mixin`, який на **кожен** виклик бере `bpId`, `userId`, `job` з контексту.
Обгортка `Database` логує кожну операцію БД з результатом (`rows`, `ms`) у ланцюгу `await`
запиту — тому й ці рядки мають `bpId`, хоча репозиторії нічого про нього не знають.

Усі рядки одного `POST /v1/monitors` у режимі PostgreSQL (скорочено поля `time`/`service`):

```text
X-Bp-Id: 50b7c7b3-8d3a-4252-8325-699c356ce5cb -> 201
{"bpId":"50b7c7b3…","method":"POST","url":"/v1/monitors","msg":"request received"}
{"bpId":"50b7c7b3…","db":"users.by-key","rows":1,"ms":2,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"idempotency.claim","rows":1,"ms":9,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"monitors.create.insert","rows":1,"ms":5,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"monitors.create.subscriptions.clear","rows":0,"ms":3,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"monitors.create.subscriptions.insert","rows":1,"ms":7,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"monitors.create","rows":null,"ms":22,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","monitorId":"9127677b-…","msg":"monitor created"}
{"bpId":"50b7c7b3…","userId":"c8037845…","monitorId":"9127677b-…","everyS":60,"msg":"probe scheduled"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"monitors.get-owned","rows":1,"ms":3,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"health.of","rows":0,"ms":4,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"incidents.open-for","rows":0,"ms":8,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"subscriptions.for-monitors","rows":1,"ms":9,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","db":"idempotency.complete","rows":1,"ms":5,"msg":"db ok"}
{"bpId":"50b7c7b3…","userId":"c8037845…","route":"/v1/monitors","statusCode":201,"ms":74,"msg":"request completed"}
```

Перевірка на всіх логах ручного прогону обох процесів (api + worker, рівень `debug`):

```text
api:    lines 153  db-lines  95  without bpId 0
worker: lines 400  db-lines 161  without bpId 0
```

Фонові задачі мають власний `bpId` на кожен запуск, а подія інциденту зберігає `bp_id` перевірки,
що її породила, — так доставку можна простежити до перевірки в іншому процесі. Автоматична
перевірка — тест `NFR-05 every log line of a request carries the bpId` в
[api.test.ts](../../src/app/api.test.ts).

## 6. Помилки: один глобальний обробник

Сервіси й репозиторії кидають доменні помилки ([shared/errors.ts](../../src/shared/errors.ts));
HTTP-код призначає лише [error-handler.ts](../../src/api/error-handler.ts):

| Помилка                      | Звідки                                                  | HTTP                         |
| ---------------------------- | ------------------------------------------------------- | ---------------------------- |
| `ZodError`                   | схема в маршруті                                        | 400 + `errors[]`             |
| `ValidationError`            | доменні інваріанти (`degradedLatencyMs < timeoutMs`)    | 400 + `errors[]`             |
| `UnauthenticatedError`       | хук автентифікації                                      | 401                          |
| `NotFoundError`              | сервіс (чужий = відсутній), репозиторій (FK `23503`)    | 404                          |
| `ConflictError`              | репозиторій (`23505`, CAS по `version`), сервіс (пауза) | 409                          |
| `UnprocessableError`         | `Idempotency-Key` з іншим тілом                         | 422                          |
| `DependencyUnavailableError` | `Database` (втрата з'єднання)                           | 503 + `Retry-After`          |
| будь-що інше                 | —                                                       | 500 без деталей, стек у лозі |

`try/catch` у `src/` — 9 місць, і кожне має конкретну дію, а не «обгортку тіла функції»:
переклад мережевої помилки в результат (`http-probe.ts`, `channels/http.ts`), деградація без Redis
(`monitors.service.ts`), переклад `NotFound('monitor')` → `NotFound('incident')`
(`incidents.service.ts`), ретрай транзакції і переклад помилки драйвера (`database.ts` ×2),
`finally` для закриття пулу (`migrate.main.ts`), лог і повторний кидок у корені задачі
(`scheduler.ts`), незавершений ключ ідемпотентності (`idempotency.ts`).

## 7. Транзакції, валідація, збої джерела, ідемпотентність і ретраї

**Транзакції** (кожна — в одному репозиторії): створення монітора з підписками; пауза
(`SELECT … FOR UPDATE` + `UPDATE`); м'яке видалення + відписка; оцінка перевірки SC-03
(health → інцидент → подія outbox); закриття інциденту; запис спроб доставки; rollup дня.
`40001`/`40P01` → транзакція повторюється до 3 разів.

**Валідація — три рубежі:** zod у маршруті (типи, діапазони, невідомі поля → 400) → домен
(`monitorSettingsIssues`, `channelConfigIssues` — для будь-якого входу, не лише HTTP) → `CHECK`,
частковий `UNIQUE`, складені FK у БД (останній рубіж і захист від гонок «перевірив → вставив»).

**Ідемпотентність і ретраї:**

| Механізм                                                     | Що гарантує                                           |
| ------------------------------------------------------------ | ----------------------------------------------------- |
| `Idempotency-Key` на `POST /v1/monitors`, `/v1/channels`     | повтор не створює другий ресурс (SC-10)               |
| `UNIQUE(idempotency_key)` + `ON CONFLICT DO NOTHING`         | повторний fan-out не дублює доставки (SC-04)          |
| `UNIQUE(incident_id, kind)`                                  | повторна обробка перевірки не створює другу подію     |
| `checked_at ≤ last_check_at` під `FOR UPDATE`                | дубль задачі BullMQ / перевірка не по порядку — ігнор |
| pause/resume, acknowledge, `PUT …/channels`                  | ідемпотентні за побудовою                             |
| доставки: backoff full jitter, lease, `attempt_no` з журналу | ретраї без втрати й без колізії номерів спроб         |

Відтворено вручну (api + worker + приймач, що перші два рази відповідає 503):

```text
$ POST /v1/monitors (Idempotency-Key: k-1)              -> 201
$ POST /v1/monitors (той самий ключ і тіло)              -> 201, idempotent-replayed: true
$ POST /v1/monitors (той самий ключ, інше тіло)          -> 422 "Idempotency-Key was already used with a different request"
$ GET  /v1/monitors | length                             -> 1
$ доставка: journal ["1:retryable:503", "2:success:204"], однаковий Idempotency-Key в обох спробах
$ pause ×2                                               -> v2 обидва рази; інцидент resolved, cause=monitor_paused
```

## 8. Аудит

### 8.1 Топ-3 зрізані кути / крайові випадки

1. **SSRF через URL монітора чи вебхука.** Будь-який користувач може змусити worker робити запити
   до `127.0.0.1`, приватних мереж або metadata-ендпоінтів хмари (`169.254.169.254`). Перевірки
   немає — це відкрите питання spec §9.5. Перевірка URL при створенні не допомогла б: DNS може
   повернути приватну адресу пізніше (DNS rebinding). **Як закрити:** перевіряти IP після DNS-резолву
   в `lookup`-хуку власного undici `Agent` для проб і відправників; плюс ліміт моніторів на
   користувача. До публічного запуску — обов'язково.
2. **Порядок перевірок залежить від годинників двох процесів.** `checked_at` ставить той процес,
   що виконує перевірку: worker за розкладом, api для «перевірити зараз». Захист від повторів
   (`checked_at ≤ last_check_at` → ігнор) порівнює час з різних хостів. Якщо годинник api відстає
   на кілька секунд, коректна ручна перевірка відкидається як «застаріла», і стан не змінюється.
   **Як закрити:** брати `checked_at` з часу БД у транзакції SC-03, або впорядковувати за
   монотонною послідовністю `check_results.id`.
3. **Метрики за довгий період приблизні.** Для періодів понад 30 днів p50/p95 рахуються як
   зважене середнє погодинних перцентилів: перцентилі не складаються точно. До того ж поточна
   доба ще не агрегована й випадає з таких періодів. Короткі періоди точні: вони рахуються
   по сирих даних через `percentile_cont`. **Як закрити:** гібрид — rollups до початку доби плюс
   сирі дані за сьогодні; для точних перцентилів — гістограмні бакети в rollup.

Інші помічені межі (свідомо відкладені):

- `fetch` блокує «погані» порти (`:9`, `:6000`, …). Webhook на такий порт падає з «bad port», це
  класифікується як мережева помилка, і доставка марно повторюється до `dead`. Знайдено, коли демо
  на порту 9 поводилось дивно.
- Відбиток для `Idempotency-Key` чутливий до порядку ключів у JSON.
- Підтвердження інциденту не скасовує вже створені доставки `escalated`.
- Telegram не має заголовка ідемпотентності, тому дублікати при ретраях можливі (ADR-0003).
- API-ключ не можна відкликати або ротувати.

### 8.2 N+1 — де виникла і як виправлено

In-memory прототип ховає N+1 повністю: «запит» там нічого не коштує. Тому кількість запитів
виміряно на PostgreSQL: рахуються рядки `db ok` з одним `bpId` для одного HTTP-запиту чи однієї
задачі при різній кількості даних N. Скрипт будує N моніторів, і для кожного виконується
провальна перевірка.

| Запит / задача          | N = 1 | N = 10 | N = 50 | До виправлення                                    |
| ----------------------- | ----- | ------ | ------ | ------------------------------------------------- |
| `GET /v1/monitors`      | 4     | 4      | 4      | —                                                 |
| `GET /v1/incidents`     | 3     | 3      | 3      | —                                                 |
| `GET /v1/incidents/:id` | 6     | 6      | 6      | —                                                 |
| `GET /v1/deliveries`    | 3     | 3      | 3      | —                                                 |
| `dispatch-outbox`       | 5     | 5      | 5      | —                                                 |
| `deliver-due`           | 7     | 7      | 7      | **7 → 31 → 151** (4 + 3N): транзакція на доставку |

Знахідки й виправлення:

1. **`deliver-due` — N+1 на запис** (коміт `918d961`). Результат кожної доставки записувався
   окремою транзакцією: `INSERT` спроби + `UPDATE` доставки. Тепер вся пачка пишеться однією
   транзакцією з двох `unnest`-запитів. Компроміс: якщо процес упаде до запису, після спливу lease
   пачка відправиться ще раз з тими самими `Idempotency-Key`. Цю ціну at-least-once ADR-0003 вже
   приймає.
2. **`reconcile-schedules` — N послідовних round-trip у Redis** (коміт `9f377a0`). Після втрати
   Redis розкладу немає в жодного монітора, і його відновлення йшло по одному `await` на монітор:
   на 10 000 моніторів це близько 10 с. Тепер працює з обмеженою паралельністю 50.
3. **Дубль перевірки власника** в `GET/POST/PATCH /v1/monitors[/:id]`. `subscriptions()` вдруге
   робив `requireOwned`. Тепер маршрут бере пакетний `subscriptionsFor([id])`.

Де N+1 не виникла **за побудовою**: порти модулів пакетні (`getMany(ids)`, `healthOf(ids)`,
`openFor(ids)`, `subscriptionsFor(monitorIds)`, `getEvents(ids)`). Тому fan-out пачки з 40 подій —
це п'ять запитів, а не п'ять на подію. Свідомо лишилося per-item: `closeInactive` закриває інциденти
неактивних моніторів по одному (рідкісний шлях ремонту, кожне закриття — своя подія outbox).

### 8.3 Поведінка на збоях (відтворено на живих процесах)

| Збій                               | Очікувано (spec §7)                     | Факт                                                                                                                                 |
| ---------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Redis зупинено                     | API працює, розклад відновить звірка    | `POST /v1/monitors` → **201 за 20 мс**, `warn "monitor change not propagated"`; за ≤ 60 с `"probe schedule reconciled", upserted: 1` |
| PostgreSQL зупинено, запит         | 503 + `Retry-After`                     | `503`, `retry-after: 5`, `{"type":"urn:uw:problem:dependency-unavailable", "bpId": …}`; `error "db unavailable"` з тим самим `bpId`  |
| PostgreSQL зупинено, старт процесу | fail fast                               | `Database.connect` → `SELECT now()` падає, **код виходу 1** до `listen`                                                              |
| PostgreSQL повернувся              | без рестарту                            | наступний запит — `200` (пул перепідключається сам)                                                                                  |
| Канал відповідає 503               | ретрай з backoff, той самий ключ        | `1:retryable:503` → `2:success:204`, ключ однаковий                                                                                  |
| Ціль недоступна                    | результат `fail`, не помилка            | `outcome: fail, errorCode: CONNECTION`, стан DEGRADED → DOWN                                                                         |
| Монітор на паузі                   | ручна перевірка — 409, інцидент закрито | `409`; інцидент `resolved`, `cause = monitor_paused`, подія доставлена                                                               |
| Worker упав посеред доставки       | lease спливає, повтор тим самим ключем  | механізм — `claimDue` бере `in_flight` з `lease_until < now()`; автоматичний тест — Лаб 3                                            |

## 9. Як відтворити

```bash
npm install && npm run verify            # без інфраструктури (прототип + тести)
npm run dev:api                           # прототип: STORAGE=memory, демо-ключ у README

# режим PostgreSQL (порти 55432/56379 лише на loopback)
npm run infra:up
STORAGE=postgres npm run db:migrate
STORAGE=postgres npm run dev:api          # і в іншому терміналі:
STORAGE=postgres npm run dev:worker
```

## 10. Очікувані питання

- **Чому без ORM?** Інваріанти тримаються на можливостях PostgreSQL: частковий `UNIQUE`, складені FK,
  `SKIP LOCKED`, партиції, `percentile_cont`. ORM або не виражає їх, або вимагає сирого SQL саме там,
  де він найважливіший. Tagged templates параметризують усе за побудовою ([ADR-0006](../../adr/0006-postgres-with-sql-tagged-templates.md)).
- **Чому AsyncLocalStorage, а не `ctx` аргументом?** Контекст не можна забути передати. Відкривається
  він в одному місці на кожен вхід, а логер читає його сам. Ціна — неявність; її пом'якшує
  `requireActorId()`, що кидає помилку замість `undefined` ([ADR-0007](../../adr/0007-composition-root-and-async-context.md)).
- **Як транзакція в репозиторії, а рішення в домені?** Репозиторій приймає чисту функцію
  `decide(health, incident)` і викликає її всередині транзакції після `FOR UPDATE` (§3).
- **Чому fan-out — дві транзакції в двох модулях, а не одна?** Кожна таблиця має одного власника.
  Падіння між транзакціями повторює лише `createMany`, а він ідемпотентний (`ON CONFLICT`).
- **Що буде при двох воркерах?** Тік монітора BullMQ віддає одному воркеру. Доставки беруться через
  `SKIP LOCKED`. Перекриття перевірок одного монітора серіалізує `FOR UPDATE` на `monitor_health`.
