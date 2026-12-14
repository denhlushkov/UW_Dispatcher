# Специфікація: UW Dispatcher

| Поле          | Значення                                                                      |
| ------------- | ----------------------------------------------------------------------------- |
| Статус        | v0.5 — Лаб 5: навантажувальні сценарії, бюджети, бібліотека доставки          |
| Оновлено      | 2026-11-29                                                                    |
| Формат        | [standards/spec-format.md](standards/spec-format.md)                          |
| Рішення       | [adr/](adr/README.md)                                                         |
| Перевіряється | `npm run docs:check` (структура, ID, трасування), `npm run deps:check` (межі) |

## 1. Контекст і цілі

**Проблема.** Команди дізнаються про падіння сервісів від користувачів. Потрібна система, яка
сама періодично опитує HTTP-ендпоінти, відрізняє короткий збій від реального падіння і надійно
доставляє сповіщення в потрібні канали: не губить їх і не спамить дублікатами.

**Користувач.** Розробник / on-call інженер, який реєструє ендпоінти, налаштовує канали
(Telegram, Email, Webhook) і переглядає інциденти, історію перевірок і журнал доставок.

**Цілі.**

- G1. Виявити падіння не пізніше ніж за `interval × failureThreshold` (типово 60 с × 3 = 3 хв).
- G2. Жодне сповіщення про відкриття/закриття інциденту не губиться (at-least-once).
- G3. Не надсилати дублікати й «флапаючі» сповіщення (гістерезис + ключі ідемпотентності).
- G4. Зберігати історію перевірок для метрик uptime/латентності з контрольованим ростом обсягу.

**Поза межами.** Мультирегіональні проби, браузерні сценарії, ротації чергувань, білінг, UI
(інтерфейс системи — HTTP API).

**Глосарій.**

| Термін                | Значення                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------- |
| Монітор               | Зареєстрований ендпоінт + політика перевірок (інтервал, таймаут, пороги).                    |
| Перевірка (check)     | Одна спроба HTTP-запиту. Результат (outcome): `up`, `slow` або `fail`.                       |
| Стан здоров'я         | `UNKNOWN`, `OK`, `DEGRADED`, `DOWN` — стан машини станів монітора.                           |
| Інцидент              | Проміжок часу, коли монітор не в `OK`. Має події `opened`, `escalated`, `resolved`.          |
| Важливість (severity) | `degraded` або `down`; у інциденту — пікова важливість за весь час.                          |
| Канал                 | Адреса доставки: Telegram-чат, email або webhook URL.                                        |
| Підписка              | Зв'язок монітор ↔ канал з мінімальною важливістю, з якої канал отримує сповіщення.           |
| Доставка (delivery)   | Відправка однієї події інциденту в один канал; має спроби (attempts) і ключ ідемпотентності. |
| bpId                  | Business-process ID: кореляційний ідентифікатор HTTP-запиту або фонової задачі.              |

## 2. Вимоги

### Функціональні

| ID    | Вимога                                                                                                                                       |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-01 | Користувач реєструється й отримує API-ключ (показується один раз); усі інші запити автентифікуються цим ключем.                              |
| FR-02 | Користувач створює, змінює, ставить на паузу, відновлює й видаляє монітор (URL, метод, очікувані статуси, таймаут, інтервал, пороги).        |
| FR-03 | Система перевіряє кожен активний монітор зі своїм інтервалом, а також на вимогу («перевірити зараз»), і зберігає результат.                  |
| FR-04 | Результат перевірки класифікується як `up` / `slow` / `fail` за HTTP-статусом, латентністю й типом помилки.                                  |
| FR-05 | Стан монітора змінюється за машиною станів OK → DEGRADED → DOWN з порогами послідовних результатів (SC-03).                                  |
| FR-06 | Вихід зі стану OK відкриває інцидент, DEGRADED → DOWN ескалює, повернення в OK закриває. На монітор — не більше одного відкритого інциденту. |
| FR-07 | Користувач створює канали (Telegram / Email / Webhook) і підписує на них монітори з мінімальною важливістю.                                  |
| FR-08 | Кожна подія інциденту доставляється в кожен відповідний канал з ретраями (експоненційний backoff + jitter) і ключем ідемпотентності.         |
| FR-09 | Webhook-запит підписується HMAC-SHA256 (`X-UW-Signature`) і містить заголовок `Idempotency-Key`.                                             |
| FR-10 | Користувач переглядає інциденти з подіями й доставками, підтверджує (acknowledge) інцидент, повторно запускає «мертву» доставку.             |
| FR-11 | Користувач отримує метрики монітора за період: uptime %, p50/p95 латентності, кількість інцидентів.                                          |

### Нефункціональні

| ID     | Вимога                                                                                                                                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| NFR-01 | Цільовий масштаб: 10 000 моніторів × інтервал 60 с ⇒ ~167 перевірок/с, ~14,4 млн рядків `check_results` на добу.                                                                                                                                                   |
| NFR-02 | Сповіщення `opened` доставляється в доступний канал ≤ 60 с після переходу стану (p95).                                                                                                                                                                             |
| NFR-03 | Падіння чи перезапуск будь-якого процесу не губить подій інцидентів і доставок (at-least-once).                                                                                                                                                                    |
| NFR-04 | Сирі результати перевірок зберігаються 30 днів, погодинні агрегати — 1 рік; видалення старих даних — O(1) (`DROP` партиції).                                                                                                                                       |
| NFR-05 | Кожен рядок логу (HTTP, сервіси, БД, воркери) містить `bpId`; за ним знаходяться всі операції одного запиту чи задачі.                                                                                                                                             |
| NFR-06 | Воркери масштабуються горизонтально без дублювання перевірки одного монітора в одному тіку.                                                                                                                                                                        |
| NFR-07 | Секрети (API-ключі, токени ботів, signing secrets) не потрапляють у логи й відповіді API; API-ключі зберігаються лише як SHA-256 хеш.                                                                                                                              |
| NFR-08 | Чужі ресурси недоступні: запит до монітора/каналу/інциденту іншого користувача повертає 404 (не розкриває існування).                                                                                                                                              |
| NFR-09 | Спочатку CI перевіряє працездатність коду; після успішного проходження на `main` система автоматично розгортається на staging на Render (доступний з інтернету) у межах 20 хв і віддає розгорнутий SHA коміту в `/version`.                                        |
| NFR-10 | Перемикання трафіку на нову версію відбувається лише після того, як `/ready` повертає `200`; міграції схеми не блокують таблиці довше `lock_timeout` = 5 с і залишаються сумісними з поточною версією під час оновлення.                                           |
| NFR-11 | Проби та відправники сповіщень не звертаються до непублічних адрес (loopback, приватні мережі, link-local, metadata) після DNS-резолву; спроби доступу відхиляються із зазначеним результатом (`BLOCKED` / `dead`).                                                |
| NFR-12 | Шторм 300 інцидентів, де 10 % підписок ведуть на повільний канал (LS-04), доставляється з p95 «подія → отримувач» ≤ 6 с (два інтервали опитування по 2 с + обробка) за будь-якої швидкості повільного каналу до таймауту відправки; жодна доставка не втрачається. |
| NFR-13 | Один api-процес (одне ядро) обслуговує дашборд 32 одночасних клієнтів (LS-01) з p95 ≤ 150 мс і без помилок 5xx; більше — додаванням api-процесів (без стану).                                                                                                      |

## 3. Компоненти та межі модулів

### 3.1 Процеси та компоненти

Одна кодова база — модульний моноліт ([ADR-0001](adr/0001-modular-monolith-on-typescript.md)) —
запускається як два типи процесів з різними composition roots. Масштабуються незалежно: навантаження
проб не впливає на латентність API.

```mermaid
flowchart LR
  user([Користувач]) -->|HTTPS + API key| api

  subgraph apiProc["api-процес · src/app/api.main.ts"]
    api["api<br/>HTTP-транспорт"]
  end

  subgraph workerProc["worker-процес · src/app/worker.main.ts"]
    sched["probes · scheduler"]
    probe["probes · runner"]
    engine["incident-engine"]
    notif["notifications<br/>fan-out + sender"]
  end

  redis[("Redis<br/>BullMQ")]
  pg[("PostgreSQL")]
  targets[["Цільові ендпоінти"]]
  channels[["Telegram · SMTP · Webhook"]]

  api -->|catalog: конфігурація| pg
  api -->|розклад змінено| redis
  sched -->|job schedulers| redis
  redis -->|check job| probe
  probe -->|HTTP| targets
  probe -->|check_results| pg
  probe -->|CheckResult| engine
  engine -->|health, incidents, incident_events| pg
  notif -->|outbox → deliveries| pg
  notif -->|HTTP / SMTP| channels
```

| Модуль                                                        | Відповідальність                                                                                                                                                                                                                                                                                                  | Власні таблиці                                            | Публічний API (`index.ts`)                                                        |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `catalog`                                                     | Конфігурація користувача: користувачі, монітори, канали, підписки; інваріанти конфігурації.                                                                                                                                                                                                                       | `users`, `monitors`, `alert_channels`, `monitor_channels` | Типи `Monitor`, `AlertChannel`, `Subscription`; сервіси (Лаб 2)                   |
| `probes`                                                      | Розклад перевірок, виконання HTTP-запиту, класифікація `up/slow/fail`, запис результату, агрегати.                                                                                                                                                                                                                | `check_results`, `check_rollups_hourly`                   | `CheckResult`, порт `CheckResultHandler`                                          |
| `incident-engine`                                             | Машина станів OK → DEGRADED → DOWN, інциденти, події переходів (transactional outbox).                                                                                                                                                                                                                            | `monitor_health`, `incidents`, `incident_events`          | `IncidentEvent`, `MonitorHealth`                                                  |
| `notifications`                                               | Fan-out подій у доставки за підписками, черга доставок (SQL), формати й відправники каналів; конвеєр і ретраї — через `@uw/delivery-engine`.                                                                                                                                                                      | `deliveries`, `delivery_attempts`                         | `Delivery`, `RetryPolicy` (реекспорт)                                             |
| `@uw/delivery-engine` (бібліотека `packages/delivery-engine`) | Конвеєр доставки at-least-once: слоти без head-of-line blocking, пакетні claim і запис, ретраї з full jitter, бюджет спроб. Нуль залежностей; черга, транспорт, годинник і логер — DI-порти ([ADR-0010](adr/0010-delivery-engine-as-workspace-library.md), [ADR-0011](adr/0011-delivery-engine-ports-and-di.md)). | — (таблицями володіє `notifications`)                     | `createDeliveryEngine`, порти `DeliveryQueue`, `DeliveryTransport`, `RetryPolicy` |
| `api`                                                         | HTTP: маршрути, схеми запитів/відповідей, автентифікація, глобальний обробник помилок.                                                                                                                                                                                                                            | —                                                         | `buildServer`                                                                     |
| `platform`                                                    | Технічна інфраструктура без бізнес-логіки: env, контекст і логер з `bpId`, пул БД, міграції, черга, годинник, ідемпотентність HTTP.                                                                                                                                                                               | `schema_migrations`, `idempotency_keys`                   | `loadEnv`, `createLogger`, `runInContext`, `Database`, …                          |
| `shared`                                                      | Чисте ядро без залежностей: `Brand`, утиліти.                                                                                                                                                                                                                                                                     | —                                                         | `Brand`                                                                           |
| `app`                                                         | Composition roots: створюють ресурси й зв'язують модулі (єдине місце, що знає всі реалізації).                                                                                                                                                                                                                    | —                                                         | —                                                                                 |

> **Відхилення від початкової ідеї.** В ідеї проєкту `api` — це «управління конфігурацією». Якщо
> залишити конфігурацію всередині `api`, то `probes` і `notifications` мусили б імпортувати HTTP-шар,
> щоб прочитати монітори й канали, а worker-процес тягнув би Fastify. Тому конфігурацію винесено в
> окремий модуль `catalog`, а `api` — лише транспорт (див. аудит у [defense/lab1](defense/lab1/DEFENSE.md)).

**Два режими зберігання** (`STORAGE` в env), однаковий HTTP API:

| Режим      | Сховища                                                                              | Планувальник                                                         | Процеси                                   | Навіщо                                                                   |
| ---------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------ |
| `memory`   | In-memory репозиторії зі статичними даними (seed).                                   | In-memory (`setInterval`).                                           | Один: api-процес виконує й фонові задачі. | Прототип усіх сценаріїв без інфраструктури; швидкі тести сервісів і API. |
| `postgres` | PostgreSQL-репозиторії ([ADR-0006](adr/0006-postgres-with-sql-tagged-templates.md)). | BullMQ + Redis ([ADR-0002](adr/0002-job-scheduler-bullmq-redis.md)). | api + worker (масштабуються окремо).      | Цільова робота: транзакції, обмеження БД, at-least-once.                 |

Сервіси й маршрути в обох режимах **ті самі** — відрізняються лише реалізації портів, які
обирає composition root. Це й доводить, що бізнес-логіка не залежить від сховища.

### 3.2 Потік даних і напрям залежностей

Модулі утворюють конвеєр. Залежність завжди спрямована **проти потоку даних**: споживач залежить
від опублікованого контракту постачальника, постачальник не знає споживачів. Споживачів
підключає composition root через порти (`CheckResultHandler`, `MonitorChanged`).

```mermaid
flowchart RL
  notifications -->|"IncidentEvent (контракт)"| incidentEngine["incident-engine"]
  incidentEngine -->|"CheckResult (контракт)"| probes
  probes -->|"Monitor (конфігурація)"| catalog
  incidentEngine --> catalog
  notifications --> catalog
  api --> catalog & probes & incidentEngine & notifications
  app --> api & catalog & probes & incidentEngine & notifications & platform
```

Шари (дозволений напрям — лише вниз): `app` → `api` → `modules/*` → `platform` → `shared`.

### 3.3 Структура репозиторію (виведена з компонентів)

```text
src/
├── app/                 # composition roots: api.main.ts, worker.main.ts, migrate.main.ts, container.ts
├── api/                 # HTTP-транспорт: server.ts, context.ts, auth.ts, error-handler.ts, routes/*.routes.ts
├── modules/
│   ├── catalog/         # index.ts · domain/ · ports.ts · *.service.ts · *.repository.ts · memory.ts
│   ├── probes/          # … + http-probe.ts (IO), schedule.service.ts (розклад), maintenance
│   ├── incident-engine/ # … domain/state-machine.ts — чиста функція переходів
│   └── notifications/   # … channels/ (webhook, telegram, email) — відправники
├── platform/            # env · context (ALS) · logger · clock · db/ (пул, міграції) · queue/ · idempotency/
└── shared/              # brand.ts · errors.ts
packages/
└── delivery-engine/     # @uw/delivery-engine: policy.ts · ports.ts · engine.ts · index.ts (контракт)
migrations/              # schema/ (на старті) · indexes/ · data/ — ADR-0009
test/                    # integration/ · e2e/ · smoke/
scripts/check-docs.ts    # перевірка стандартів документації
scripts/load/            # make load / profile / explain (Лаб 5)
```

Бібліотека в `packages/` — npm workspace: власний `package.json` з `exports` (`source` для тестів
і `tsx`, `types` + `default` — зібраний `dist/`), без залежностей. Застосунок імпортує її як
`@uw/delivery-engine`, лише з `notifications` і `app` (§3.4).

Усередині модуля: `index.ts` — єдина точка входу для інших модулів; `domain/` — типи й чисті
правила (без IO); `ports.ts` — інтерфейси репозиторіїв і зовнішніх залежностей модуля;
`*.service.ts` — бізнес-операції й перевірка доступу; `*.repository.ts` — **єдине** місце SQL і
транзакцій (PostgreSQL-реалізація портів); `memory.ts` — in-memory реалізація тих самих портів.

### 3.4 Межі модулів як код

Кожне правило нижче реалізоване в [`.dependency-cruiser.cjs`](.dependency-cruiser.cjs) і блокує
коміт (pre-commit) та CI. `npm run docs:check` перевіряє, що кожне правило конфігурації описане
тут ([ADR-0005](adr/0005-module-boundaries-as-code.md)).

| Правило                                 | Що забороняє                                                            | Навіщо                                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `no-circular`                           | Цикли імпортів.                                                         | Порядок ініціалізації визначений; модуль можна винести в сервіс.                                   |
| `no-orphans`                            | Файли, які ніхто не імпортує й які нічого не імпортують.                | Мертвий код.                                                                                       |
| `not-to-unresolvable`                   | Імпорти, що не резолвляться.                                            | Зламані шляхи ловляться до збірки.                                                                 |
| `no-undeclared-packages`                | npm-імпорти, не оголошені в `package.json`.                             | Транзитивні залежності не «протікають» у код.                                                      |
| `no-dev-deps-in-runtime`                | Runtime-код, що імпортує devDependencies.                               | У production-образі devDependencies немає.                                                         |
| `no-tests-from-runtime`                 | Runtime-код, що імпортує тести.                                         | Тестовий код не потрапляє в збірку.                                                                |
| `shared-is-pure`                        | `shared/` імпортує будь-що поза `shared/`.                              | Ядро без залежностей, доступне всім шарам.                                                         |
| `platform-knows-no-business`            | `platform/` імпортує модулі, `api` чи `app`.                            | Інфраструктура перевикористовується без бізнес-контексту.                                          |
| `modules-know-no-transport`             | Модулі імпортують `api` чи `app`.                                       | Ті самі сервіси працюють у api- і worker-процесі.                                                  |
| `api-does-not-know-composition-root`    | `api` імпортує `app`.                                                   | Транспорт не знає, як збираються залежності.                                                       |
| `module-public-api-only`                | Імпорт внутрішніх файлів іншого модуля (оминаючи `index.ts`).           | Модуль можна рефакторити всередині, не ламаючи інших.                                              |
| `outer-layers-use-public-api`           | `api`/`app` імпортують внутрішні файли модулів.                         | Те саме для зовнішніх шарів.                                                                       |
| `catalog-is-upstream`                   | `catalog` імпортує `probes`, `incident-engine`, `notifications`.        | Конфігурація не залежить від конвеєра.                                                             |
| `probes-do-not-know-consumers`          | `probes` імпортує `incident-engine` чи `notifications`.                 | Результат публікується через порт `CheckResultHandler`.                                            |
| `incident-engine-does-not-send`         | `incident-engine` імпортує `notifications`.                             | Події пишуться в outbox; доставка — відповідальність споживача (ADR-0003).                         |
| `notifications-do-not-probe`            | `notifications` імпортує `probes`.                                      | Сповіщення залежать лише від контракту подій.                                                      |
| `domain-is-pure`                        | `domain/` імпортує платформу, npm-пакети, IO або не-доменні файли.      | Доменні правила тестуються без моків і детерміновано.                                              |
| `libraries-are-standalone`              | Бібліотека `packages/*` імпортує `src/`, npm-пакети чи іншу бібліотеку. | Бібліотека отримує все через DI-порти; її можна винести в окремий репозиторій без змін (ADR-0010). |
| `delivery-engine-only-in-notifications` | `@uw/delivery-engine` поза `notifications` і `app`.                     | Двигун — реалізація модуля `notifications`; інші модулі ходять через його `index.ts`.              |
| `http-framework-only-in-api`            | Fastify поза `api`/`app`.                                               | Worker не тягне HTTP-фреймворк; бізнес-код не знає HTTP.                                           |
| `sql-only-in-repositories`              | Драйвер БД поза `*.repository.ts` і `platform/db`.                      | SQL і транзакції лише в репозиторіях (вимога Лаб 2).                                               |
| `db-only-in-repositories`               | `platform/db` (обгортка з SQL-тегом) поза репозиторіями й `app`.        | Інакше маршрут міг би писати SQL через `Database`, оминувши правило вище.                          |
| `queue-only-in-platform`                | BullMQ/ioredis поза `platform/queue`.                                   | Планувальник замінюваний (in-memory для тестів, ADR-0002).                                         |
| `logger-impl-only-in-platform`          | Прямий імпорт `pino` поза `platform/`.                                  | Кожен рядок логу проходить через логер з `bpId` (NFR-05).                                          |

### 3.5 Взаємодія модулів

| Взаємодія                       | Механізм                                                                                | Чому так                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| api → catalog / інші модулі     | Синхронний виклик сервісу через `index.ts`.                                             | Запит користувача потребує відповіді одразу.                               |
| catalog → probes (розклад)      | Порт `MonitorChanged` (підключається в `app`) + періодична звірка розкладу з БД.        | Dual-write PostgreSQL ↔ Redis: подія для швидкості, звірка для надійності. |
| probes → incident-engine        | Порт `CheckResultHandler`, синхронно в тій самій задачі перевірки.                      | Оцінка стану одразу після перевірки, без проміжної черги.                  |
| incident-engine → notifications | Transactional outbox: `incident_events.dispatched_at IS NULL`.                          | Подія фіксується в тій самій транзакції, що й перехід стану (ADR-0003).    |
| notifications → канали          | Черга в таблиці `deliveries` (lease через `FOR UPDATE SKIP LOCKED`) + ретраї з backoff. | Одне джерело істини про стан доставки й журнал спроб.                      |
| модуль → дані іншого модуля     | Пакетні методи публічного API (`getMany(ids)`), а не JOIN по чужих таблицях.            | Власник таблиці один (§4.2); пакетність прибирає N+1 (§4.4).               |

### 3.6 Керування залежностями та контекст процесу

Рішення — [ADR-0007](adr/0007-composition-root-and-async-context.md). Залежності двох видів
передаються різними механізмами, і жоден не вимагає протягувати параметри через виклики:

| Що                                                   | Час життя                | Механізм                                                                                                                                       |
| ---------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Ресурси: пул БД, Redis/планувальник, годинник, логер | процес                   | Composition root (`src/app/container.ts`) створює їх **один раз** і передає в конструктори репозиторіїв і сервісів.                            |
| `bpId`, користувач-ініціатор, назва задачі           | один запит / одна задача | `AsyncLocalStorage` (`platform/context.ts`). Контекст відкриває **один** кореневий хук: Fastify `onRequest` або обгортка задачі планувальника. |

- **Логер** читає `bpId` (і `userId`, `job`) з контексту через `mixin` pino — тому кожен рядок
  будь-якого рівня, з будь-якого шару, зокрема кожна операція БД з її результатом, містить `bpId`
  без жодного аргументу на місці виклику (NFR-05).
- **Користувач-ініціатор** записується в контекст хуком автентифікації; сервіси беруть його через
  `requireActorId()` і самі перевіряють доступ (NFR-08). Маршрути не передають `userId` у сервіси.
- **`bpId`** генерується на вході (UUID) і повертається клієнту в заголовку `X-Bp-Id` та в тілі
  помилки; фонові задачі отримують власний `bpId`. Подія інциденту зберігає `bp_id` перевірки,
  що її породила, — так ланцюг «перевірка → інцидент → доставка» знаходиться між процесами.

### 3.7 Збірка, CI та доставка

Рішення — [ADR-0008](adr/0008-ci-cd-github-actions-and-render.md) (інструменти та хостинг) і
[ADR-0009](adr/0009-zero-downtime-migrations.md) (міграції без простою).

Спочатку CI перевіряє працездатність коду на рівні статичних перевірок, тестів, мутацій та
збірки образа, і лише після зеленого прогону на `main` запускається розгортання та перевірка на
живому оточенні Render.

**Перевірки CI** ([.github/workflows/ci.yml](.github/workflows/ci.yml)) — на кожен PR і push у `main`:

| Джоб       | Що перевіряє                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify`   | Формат комітів PR (commitlint), форматування (Prettier), лінт (ESLint), типи, межі модулів, документація, knip, unit-тести, збірка, smoke; `npm audit` (high).      |
| `test-all` | Unit + integration + e2e + smoke на реальних PostgreSQL і Redis, пороги покриття гілок; бюджет затримки доставки LS-04 (NFR-12, Лаб 5).                             |
| `mutation` | Мутаційне тестування доменних правил, поріг 85 %.                                                                                                                   |
| `image`    | Збірка Docker-образу; старт як на staging (міграції на старті) проти тимчасових БД раннера; `/ready` = 200; `/version` = SHA коміту; повторний старт ідемпотентний. |

**Політика мерджу** (branch protection `main`, діє й для адміністратора): зміни лише через PR;
обов'язкові статуси `verify`, `test-all`, `mutation`, `image`; гілка має бути актуальною відносно
`main`; force-push і видалення `main` заборонені. Червоний або незавершений CI блокує злиття.

**Розгортання і перевірка на живому оточенні Render**
([.github/workflows/cd.yml](.github/workflows/cd.yml), [render.yaml](render.yaml)): staging
розгортається як один безкоштовний Docker-сервіс (`PROCESS_ROLE=all`), доступний з інтернету, з
PostgreSQL і Key Value у приватній мережі Render. Після зеленого CI на `main` `cd` викликає
deploy hook, Render збирає образ із `Dockerfile` і запускає контейнер; контейнер застосовує
міграції схеми, і після `/ready` = 200 перемикається трафік, а `cd` чекає збігу `/version` із
SHA коміту та виконує smoke-перевірки живого API.

**Межі доступу.** Раннер CI не має ні облікових даних, ні мережевого доступу до БД staging/prod
(`ipAllowList: []`), а SSH не використовується. Міграції виконує сам контейнер на старті
однаковим кодом у середовищах.

**Кроки старту контейнера** (`src/app/start.main.ts`):

| Крок | Що                                                                                           | Блокує трафік?   | Таймаут                            | Збій                                              |
| ---- | -------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------- | ------------------------------------------------- |
| 1    | `migrations/schema/` — одна транзакція                                                       | так (до кроку 4) | `lock_timeout` 5 с, statement 60 с | контейнер виходить з кодом 1; працює стара версія |
| 2    | seed (`SEED_DEMO_DATA`, не міграція)                                                         | так              | —                                  | процес завершується з кодом 1 і не стартує        |
| 3    | фонові задачі + `post-deploy-migrations`: `indexes/` (CONCURRENTLY), потім `data/` (пачками) | ні               | без таймауту                       | повтор кожні 10 хв; `/ready` не залежить          |
| 4    | HTTP; `/ready` = 200 → платформа дає трафік                                                  | —                | —                                  | —                                                 |

Схемні міграції виконуються за підходом expand-and-contract: спочатку безпечне розширення
відносно поточної версії (нова nullable-колонка, нова таблиця), а видалення старого — окремим
пізнішим релізом. Попередня версія залишається готовою на новішій схемі (`/ready` вимагає
застосовану версію ≥ очікуваної).

## 4. Модель даних

### 4.1 ER-діаграма

```mermaid
erDiagram
  users ||--o{ monitors : "володіє"
  users ||--o{ alert_channels : "володіє"
  monitors ||--o| monitor_health : "має стан"
  monitors ||--o{ monitor_channels : "підписаний"
  alert_channels ||--o{ monitor_channels : "отримує"
  monitors ||--o{ check_results : "породжує"
  monitors ||--o{ check_rollups_hourly : "агрегується"
  monitors ||--o{ incidents : "має"
  incidents ||--|{ incident_events : "фіксує"
  incident_events ||--o{ deliveries : "розсилається"
  alert_channels ||--o{ deliveries : "адресат"
  deliveries ||--o{ delivery_attempts : "журнал спроб"

  users {
    uuid id PK
    citext email UK
    text api_key_hash UK
    timestamptz created_at
  }
  monitors {
    uuid id PK
    uuid owner_id FK
    text name
    text url
    text method
    int[] expected_status
    int timeout_ms
    int interval_seconds
    int degraded_latency_ms
    smallint failure_threshold
    smallint recovery_threshold
    boolean paused
    int version
    timestamptz deleted_at
  }
  monitor_health {
    uuid monitor_id PK, FK
    text state
    int consecutive_failures
    int consecutive_successes
    timestamptz last_check_at
    bigint version
  }
  alert_channels {
    uuid id PK
    uuid owner_id FK
    text name
    text kind
    jsonb config
    boolean enabled
    timestamptz deleted_at
  }
  monitor_channels {
    uuid monitor_id PK, FK
    uuid channel_id PK, FK
    uuid owner_id FK
    text min_severity
  }
  check_results {
    bigint id PK
    timestamptz checked_at PK
    uuid monitor_id FK
    text outcome
    int latency_ms
    smallint http_status
    text error_code
  }
  check_rollups_hourly {
    uuid monitor_id PK, FK
    timestamptz bucket PK
    int total
    int up
    int slow
    int fail
    int latency_p50_ms
    int latency_p95_ms
  }
  incidents {
    uuid id PK
    uuid monitor_id FK
    text status
    text severity
    timestamptz opened_at
    timestamptz resolved_at
    timestamptz acknowledged_at
    uuid acknowledged_by FK
    text cause
  }
  incident_events {
    uuid id PK
    uuid incident_id FK
    uuid monitor_id FK
    text kind
    text severity
    timestamptz occurred_at
    timestamptz dispatched_at
    text bp_id
  }
  deliveries {
    uuid id PK
    uuid incident_event_id FK
    uuid channel_id FK
    text idempotency_key UK
    text status
    smallint attempts
    timestamptz next_attempt_at
    timestamptz lease_until
    text last_error
    timestamptz delivered_at
  }
  delivery_attempts {
    bigint id PK
    uuid delivery_id FK
    smallint attempt_no
    timestamptz started_at
    int duration_ms
    text outcome
    smallint response_status
    text error
  }
```

### 4.2 Власники таблиць та інваріанти

Кожна таблиця має **одного модуля-власника**: лише його репозиторії пишуть у неї. Інші модулі
читають через публічний API власника.

| Таблиця                | Власник         | Ключові обмеження та індекси                                                                                                                                                                                            |
| ---------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                | catalog         | `UNIQUE(email)`, `UNIQUE(api_key_hash)`.                                                                                                                                                                                |
| `monitors`             | catalog         | `CHECK(degraded_latency_ms < timeout_ms)`, `CHECK(interval_seconds BETWEEN 30 AND 3600)`, `CHECK(failure_threshold >= 1)`; `UNIQUE(owner_id, name) WHERE deleted_at IS NULL`; `UNIQUE(id, owner_id)` для складеного FK. |
| `alert_channels`       | catalog         | `CHECK(kind IN ('telegram','email','webhook'))`; `config` валідовано схемою за `kind`; `UNIQUE(id, owner_id)`.                                                                                                          |
| `monitor_channels`     | catalog         | Складені FK `(monitor_id, owner_id) → monitors(id, owner_id)` і `(channel_id, owner_id) → alert_channels(id, owner_id)`: **БД не дозволяє підписати чужий канал**.                                                      |
| `monitor_health`       | incident-engine | Створюється ліниво при першій перевірці (`INSERT … ON CONFLICT DO NOTHING`); `version` — оптимістичне блокування.                                                                                                       |
| `check_results`        | probes          | `PARTITION BY RANGE (checked_at)`, щоденні партиції ([ADR-0004](adr/0004-time-series-in-postgres-partitions.md)); PK `(id, checked_at)`; локальний індекс `(monitor_id, checked_at DESC)`.                              |
| `check_rollups_hourly` | probes          | PK `(monitor_id, bucket)`; `PARTITION BY RANGE (bucket)`, місячні партиції; рахується до видалення сирої партиції.                                                                                                      |
| `incidents`            | incident-engine | `UNIQUE(monitor_id) WHERE status = 'open'` — **не більше одного відкритого інциденту (FR-06) на рівні БД**; `CHECK((status = 'resolved') = (resolved_at IS NOT NULL))`.                                                 |
| `incident_events`      | incident-engine | `UNIQUE(incident_id, kind)` — повторна обробка тієї ж перевірки не створить другу подію; частковий індекс `(occurred_at) WHERE dispatched_at IS NULL` для outbox.                                                       |
| `deliveries`           | notifications   | `UNIQUE(idempotency_key)`, де ключ = `{incident_event_id}:{channel_id}`; індекс `(next_attempt_at) WHERE status IN ('pending','retry_scheduled')`.                                                                      |
| `delivery_attempts`    | notifications   | `UNIQUE(delivery_id, attempt_no)`; лише вставка (append-only журнал).                                                                                                                                                   |

Зауваження щодо `check_results`: інциденти **не** мають FK на конкретну перевірку — PK
партиціонованої таблиці містить `checked_at`, а сирі дані видаляються через 30 днів, тоді як
інциденти живуть довше. Інцидент зберігає `cause` (код помилки) і `opened_at`.

### 4.3 Схема БД

Єдине джерело DDL — міграції [`migrations/`](migrations/) (`NNNN_назва.sql`), застосовуються
`npm run db:migrate` ([ADR-0006](adr/0006-postgres-with-sql-tagged-templates.md)): усі нові файли — в
одній транзакції під `pg_advisory_xact_lock` (два процеси не мігрують одночасно, а збій посередині
не лишає схему наполовину зміненою), застосовані версії фіксуються в `schema_migrations`. Діаграма §4.1 і обмеження §4.2 відповідають
`0001_init.sql`; там же — функції обслуговування партицій.

| Об'єкт                                      | Призначення                                                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `uw_ensure_partitions(from date, days int)` | Створює щоденні партиції `check_results_YYYYMMDD` і місячні `check_rollups_hourly_YYYYMM`; ідемпотентна.               |
| `uw_ensure_rollup_partition(day date)`      | Місячна партиція rollups для дня, який агрегується (rollup старого дня).                                               |
| `uw_raw_partition_days()`                   | Дні (UTC), для яких існує сира партиція `check_results_*`.                                                             |
| `uw_drop_raw_partition(day date)`           | `DROP TABLE` партиції одного дня — O(1) retention (NFR-04); правило «лише після rollup» — у `MaintenanceService`.      |
| `idempotency_keys` (власник — `platform`)   | `PK(owner_id, key)`, `request_hash`, `status_code`, `response`, `expires_at` — відповіді ідемпотентних `POST` (SC-10). |
| `schema_migrations` (власник — `platform`)  | `version PK`, `name`, `applied_at`.                                                                                    |

Типи: ідентифікатори — `uuid` (`gen_random_uuid()`), час — лише `timestamptz` (UTC), перелічення —
`text` + `CHECK (… IN …)` (зміна набору значень — проста міграція, без `ALTER TYPE`).

### 4.4 Ключові запити

Усі запити — параметризовані tagged templates (`sql\`… ${value}\``), рядки SQL не склеюються.

| Операція                    | Запит (суть)                                                                                                                                                                                                                                                                                                               | Індекс / механізм                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Автентифікація (SC-01)      | `SELECT id FROM users WHERE api_key_hash = $1` — на кожен автентифікований запит.                                                                                                                                                                                                                                          | `UNIQUE(api_key_hash)`                              |
| Створення монітора (SC-02)  | `INSERT monitors … RETURNING *`; `INSERT monitor_channels SELECT * FROM unnest($ids, $severities)` — один запит на всі підписки.                                                                                                                                                                                           | складені FK                                         |
| Оцінка стану (SC-03)        | `INSERT monitor_health … ON CONFLICT DO NOTHING`; `SELECT … FROM monitor_health WHERE monitor_id = $1 FOR UPDATE`; `SELECT … FROM incidents WHERE monitor_id = $1 AND status = 'open'`.                                                                                                                                    | PK, частковий `UNIQUE … WHERE open`                 |
| Fan-out (SC-04)             | `SELECT … FROM incident_events e JOIN incidents i … WHERE e.dispatched_at IS NULL ORDER BY occurred_at LIMIT $n`; підписки всіх моніторів пачки — **один** `WHERE monitor_id = ANY($ids)`.                                                                                                                                 | частковий індекс outbox                             |
| Захоплення доставок (SC-05) | `UPDATE deliveries SET status='in_flight', attempts = attempts+1, lease_until = now()+$lease WHERE id IN (SELECT id … WHERE (status IN ('pending','retry_scheduled') AND next_attempt_at <= now()) OR (status='in_flight' AND lease_until < now()) ORDER BY next_attempt_at LIMIT $n FOR UPDATE SKIP LOCKED) RETURNING *`. | частковий індекс черги                              |
| Метрики (SC-08)             | `SELECT count(*), count(*) FILTER (WHERE outcome='up'), percentile_cont(0.5/0.95) WITHIN GROUP (ORDER BY latency_ms) FROM check_results WHERE monitor_id = $1 AND checked_at >= $from AND checked_at < $to`.                                                                                                               | partition pruning + `(monitor_id, checked_at DESC)` |
| Списки (N+1)                | `GET /v1/monitors`: монітори (catalog) + стани `monitor_health WHERE monitor_id = ANY($ids)` + відкриті інциденти одним запитом — 3 запити на сторінку, а не 1 + 2N.                                                                                                                                                       | `ANY($ids)` по PK                                   |

Плани перевірено `EXPLAIN (ANALYZE, BUFFERS)` на ~2 млн рядків `check_results` за 7 днів, 56 тис.
інцидентів і доставок (`make explain`, Лаб 5): користувацькі запити — ≤ 7 мс; там, де планувальник
обирає послідовне сканування (власник має половину рядків), примусовий індексний план не швидший.
Найважчий — денний rollup (SC-09, ~340 мс, фонова задача раз на добу); числа —
[defense/lab5](defense/lab5/DEFENSE.md).

## 5. Ключові сценарії

Формат кожного сценарію — [standards/spec-format.md](standards/spec-format.md#шаблон-сценарію).
Тут зафіксовано, **які дані змінюються** і в якій транзакції; деталі API й помилок — у §6–§7.

### SC-01 Реєстрація користувача

- **Тригер:** `POST /v1/users {email}`.
- **Зміни даних:** `INSERT users(email, api_key_hash = sha256(key))` — одна транзакція (catalog).
- **Інваріанти:** email унікальний (`409` при дублікаті); сирий ключ не зберігається й не логується.
- **Результат:** `201` + API-ключ (показується один раз).

### SC-02 Створення монітора з підписками

- **Тригер:** `POST /v1/monitors {name, url, …, channels: [{channelId, minSeverity}]}`.
- **Кроки та зміни даних:**
  1. catalog (одна транзакція): `INSERT monitors`; `INSERT monitor_channels` для кожної підписки
     (складений FK гарантує, що канали належать тому самому користувачу).
  2. Після коміту catalog публікує `MonitorChanged{id, intervalSeconds, paused}` → probes
     створює/оновлює job scheduler `monitor:{id}` у Redis.
- **Інваріанти:** якщо крок 2 не вдався (Redis недоступний), монітор існує без розкладу → його
  підхопить періодична звірка розкладу (≤ 60 с). Відповідь клієнту не залежить від Redis.
- **Результат:** `201` + монітор; `monitor_health` ще не існує (стан `UNKNOWN`).

### SC-03 Перевірка й оцінка стану

```mermaid
sequenceDiagram
  autonumber
  participant R as Redis (BullMQ)
  participant P as probes.runner
  participant T as Цільовий ендпоінт
  participant E as incident-engine
  participant DB as PostgreSQL

  R->>P: job check(monitorId) за розкладом
  P->>DB: SELECT monitor (catalog API)
  P->>T: HTTP-запит з таймаутом
  T-->>P: статус / помилка / таймаут
  P->>P: classify → up | slow | fail
  P->>DB: INSERT check_results (партиція дня)
  P->>E: CheckResultHandler(result)
  E->>DB: BEGIN; SELECT monitor_health … FOR UPDATE; SELECT incident WHERE open
  E->>E: transition(health, incident, outcome, policy) — чиста функція
  E->>DB: UPDATE monitor_health; INSERT/UPDATE incidents; INSERT incident_events; COMMIT
```

**Класифікація (FR-04):** статус ∈ `expectedStatus` і латентність ≤ `degradedLatencyMs` → `up`;
статус ∈ `expectedStatus`, але повільніше → `slow`; таймаут, DNS/TCP/TLS-помилка або статус поза
`expectedStatus` → `fail`.

**Лічильники:** `up` → `successes+1, failures=0`; `slow` → обидва `=0`; `fail` → `failures+1, successes=0`.

**Машина станів (FR-05, FR-06)** — F = `failureThreshold`, R = `recoveryThreshold`:

```mermaid
stateDiagram-v2
  [*] --> UNKNOWN
  UNKNOWN --> OK: up
  UNKNOWN --> DEGRADED: slow або fail (failures < F) · opened(degraded)
  UNKNOWN --> DOWN: fail (failures ≥ F) · opened(down)
  OK --> DEGRADED: slow або fail (failures < F) · opened(degraded)
  OK --> DOWN: fail (failures ≥ F) · opened(down)
  DEGRADED --> DOWN: fail (failures ≥ F) · escalated(down)
  DEGRADED --> OK: up (successes ≥ R) · resolved
  DOWN --> DEGRADED: slow · без події
  DOWN --> OK: up (successes ≥ R) · resolved
```

| Поточний стан | `up`                          | `slow`   | `fail`                         |
| ------------- | ----------------------------- | -------- | ------------------------------ |
| UNKNOWN, OK   | OK                            | DEGRADED | failures ≥ F ? DOWN : DEGRADED |
| DEGRADED      | successes ≥ R ? OK : DEGRADED | DEGRADED | failures ≥ F ? DOWN : DEGRADED |
| DOWN          | successes ≥ R ? OK : DOWN     | DEGRADED | DOWN                           |

**Події:** вихід з `UNKNOWN`/`OK` у не-OK → `opened` (важливість = новий стан); вхід у `DOWN`,
коли відкритий інцидент має важливість `degraded` → `escalated` (важливість інциденту стає `down`);
повернення в `OK` з `DEGRADED`/`DOWN` → `resolved`. `DOWN → DEGRADED` подій не породжує —
пікова важливість інциденту лишається `down` (менше шуму, G3).

**Зміни даних (одна транзакція incident-engine):** `monitor_health` (стан, лічильники,
`last_check_at`, `version+1`); при `opened` — `INSERT incidents(status='open')`; при `escalated` —
`UPDATE incidents SET severity='down'`; при `resolved` — `UPDATE incidents SET status='resolved', resolved_at`;
для кожної події — `INSERT incident_events(dispatched_at = NULL)`.

**Інваріанти:** результат з `checked_at ≤ last_check_at` ігнорується (захист від перевірок, що
прийшли не по порядку); `UNIQUE(monitor_id) WHERE open` і `UNIQUE(incident_id, kind)` роблять
повторну обробку безпечною.

**Результат:** за розкладом — рядок `check_results` і, за потреби, подія в outbox; на вимогу
(`POST /v1/monitors/:id/checks`) — `200` з результатом перевірки й новим станом монітора;
монітор на паузі → `409`. Недоступність цілі — це результат `fail`, а не помилка API.

### SC-04 Розсилка подій (fan-out) у доставки

- **Тригер:** періодична задача `dispatch-outbox` (кожні 2 с, одна на кластер — BullMQ job scheduler).
  Один тік повторює пакети по 100 подій, доки outbox не спорожніє або не мине 10 с (Лаб 5: один
  пакет на тік обмежував fan-out 50 подіями/с, і шторм чекав у outbox кілька тіків — LS-04).
- **Кроки та зміни даних:**
  1. Читає до N подій `incident_events WHERE dispatched_at IS NULL ORDER BY occurred_at` (API incident-engine).
  2. Для кожної події знаходить підписки монітора з `min_severity ≤ severity` і `enabled` каналами (API catalog).
  3. notifications (одна транзакція): `INSERT deliveries(status='pending', next_attempt_at=now()) ON CONFLICT (idempotency_key) DO NOTHING`.
  4. incident-engine: `UPDATE incident_events SET dispatched_at = now()`.
- **Інваріанти:** кроки 3 і 4 — різні транзакції різних модулів; падіння між ними призводить лише
  до повторного кроку 3, який завдяки `ON CONFLICT` нічого не дублює (ідемпотентний fan-out).
  Підтверджений (acknowledged) інцидент не породжує доставок для `escalated`.
- **Результат:** для кожної пари (подія × відповідний канал) — рівно одна доставка `pending`;
  подія без жодної підписки просто позначається `dispatched_at`.

### SC-05 Доставка з ретраями

```mermaid
sequenceDiagram
  autonumber
  participant W as notifications.sender
  participant DB as PostgreSQL
  participant C as Канал (Webhook/Telegram/SMTP)

  W->>DB: UPDATE deliveries SET status='in_flight', lease_until=now()+60s, attempts+1<br/>WHERE id IN (SELECT … due … FOR UPDATE SKIP LOCKED LIMIT 50) RETURNING *
  W->>C: POST + Idempotency-Key + X-UW-Signature
  alt 2xx
    W->>DB: status='delivered', delivered_at; INSERT delivery_attempts(success)
  else 408 / 429 / 5xx / мережа, attempts < max
    W->>DB: status='retry_scheduled', next_attempt_at = now() + backoff(attempts); INSERT delivery_attempts
  else 4xx (крім 408/429) або attempts = max
    W->>DB: status='dead', last_error; INSERT delivery_attempts
  end
```

- **Backoff:** `delay = random(0, min(maxDelay, base × 2^(attempt−1)))` (full jitter), типово
  `base = 2 с`, `maxDelay = 10 хв`, `maxAttempts = 14`: сума стель затримок ≈ 57 хв, з full jitter
  очікувано ≈ 28 хв (до Лаб 3 тут стояло 8 спроб — це лише ≈ 4 хв; помилку знайшов unit-тест backoff).
- **Інваріанти:** процес упав у `in_flight` → після `lease_until` доставку знову підхоплює будь-який
  воркер (at-least-once, NFR-03); отримувач дедуплікує за `Idempotency-Key`, який однаковий для
  всіх спроб ([ADR-0003](adr/0003-at-least-once-delivery-with-idempotency-keys.md)).
  Номер спроби в журналі (`attempt_no`) монотонний і після ручного повтору (SC-07): він
  рахується від журналу, а не від лічильника `attempts`, який повтор обнуляє.
- **Тригер і результат:** періодична задача `deliver-due` (кожні 2 с) запускає конвеєр
  `@uw/delivery-engine`: до 50 відправок у польоті; звільнені слоти поповнюються пакетами (claim
  вище), результати пишуться пакетами щонайменше раз на 200 мс; тік триває, доки черга не
  спорожніє або не мине 30 с. Повільний отримувач займає один слот, а не весь пакет (NFR-12). Стан і
  кожну спробу видно в `GET /v1/deliveries` та в `GET /v1/incidents/:id`.

### SC-06 Зміна, пауза та видалення монітора

- **Тригер:** `PATCH /v1/monitors/:id` (з `version`), `POST …/pause`, `POST …/resume`, `DELETE …`.
- **Зміни даних:** catalog — `UPDATE monitors … WHERE id AND owner_id AND version = :v` (`409` при
  конфлікті версій); видалення — м'яке (`deleted_at = now()`), історія лишається до кінця retention.
  Далі `MonitorChanged` → probes оновлює/видаляє job scheduler; incident-engine закриває відкритий
  інцидент з `cause = 'monitor_paused' | 'monitor_deleted'` і подією `resolved`.
- **Інваріанти:** на паузі перевірки не виконуються; ручна перевірка (SC-03 на вимогу) повертає `409`.
  Якщо закриття інциденту через подію не вдалося, його доробляє `reconcile-schedules` (раз на
  хвилину): відкритий інцидент неактивного монітора закривається з тією ж причиною.
- **Результат:** `200` з монітором і новою `version`; `DELETE` → `204`; застаріла `version` → `409`
  з поточною версією в `detail`; пауза/відновлення ідемпотентні (повтор → `200` без змін).

### SC-07 Підтвердження інциденту та повтор мертвої доставки

- **Тригер:** `POST /v1/incidents/:id/acknowledge`; `POST /v1/deliveries/:id/retry`.
- **Зміни даних:** `UPDATE incidents SET acknowledged_at, acknowledged_by` (ідемпотентно: повторний
  виклик нічого не змінює); `UPDATE deliveries SET status='pending', attempts=0, next_attempt_at=now()
WHERE status='dead'` — журнал `delivery_attempts` зберігається.
- **Результат:** `200` з інцидентом (повторне підтвердження не змінює `acknowledged_at`);
  повтор доставки → `200` зі статусом `pending`; доставка не в статусі `dead` → `409`.

### SC-08 Метрики монітора

- **Тригер:** `GET /v1/monitors/:id/stats?from&to`.
- **Читання:** період ≤ 30 днів — агрегація по `check_results` з відсіканням партицій за
  `checked_at`; старші періоди — по `check_rollups_hourly`. Uptime = `(up + slow) / total`.
- **Результат:** `200` `{from, to, total, up, slow, fail, uptimePercent, latencyP50Ms,
latencyP95Ms, incidents}`; без перевірок у періоді — `total = 0`, `uptimePercent = null`;
  `from ≥ to` або період > 366 днів → `400`.

### SC-09 Обслуговування часових рядів

- **Тригер:** щоденна задача `partitions-maintenance` (одна на кластер).
- **Зміни даних:** `CREATE TABLE check_results_YYYYMMDD PARTITION OF …` на 7 днів наперед;
  погодинні агрегати за минулу добу → `check_rollups_hourly` (`INSERT … ON CONFLICT DO UPDATE`);
  `DROP TABLE` партицій, старших за 30 днів, лише після успішного rollup.
- **Інваріанти:** функції ідемпотентні — повторний запуск за ту саму добу нічого не дублює
  (`ON CONFLICT DO UPDATE`); worker при старті одразу створює партиції, тож вставка перевірки не
  впаде через відсутню партицію навіть після простою довшого за 7 днів.

### SC-10 Ідемпотентне створення (`Idempotency-Key`)

- **Тригер:** `POST /v1/monitors` або `POST /v1/channels` із заголовком `Idempotency-Key`
  (1–255 символів; без заголовка запит виконується як звичайний).
- **Кроки та зміни даних:**
  1. platform: `INSERT idempotency_keys(owner_id, key, request_hash, status='in_progress')
ON CONFLICT DO NOTHING` — окрема коротка транзакція.
  2. Якщо рядок уже був: інший `request_hash` (SHA-256 методу, шляху й тіла) → `422`;
     `in_progress` → `409` (оригінальний запит ще виконується); завершений → збережена відповідь.
  3. Інакше — виконується сценарій (SC-02 або створення каналу) у власній транзакції.
  4. `UPDATE idempotency_keys SET status='completed', status_code, response` для 2xx/4xx;
     для 5xx рядок видаляється, щоб клієнт міг повторити.
- **Інваріанти:** повтор після обриву мережі не створює другий монітор; ключ діє в межах
  користувача 24 год; падіння між кроками 3 і 4 лишає `in_progress` — такий ключ вважається
  завислим і звільняється через 60 с.
- **Результат:** та сама відповідь, що й на перший запит, із заголовком `Idempotent-Replayed: true`.

### Навантажувальні сценарії (Лаб 5)

Ідентифікатори `LS-nn` — сценарії навантаження, а не вимоги: вони перевіряють NFR-12 і NFR-13 і
запускаються однією командою `make load` (`npm run load`); `make profile` — те саме з CPU-профілями
V8, `make explain` — плани ключових запитів §4.4 на ~2 млн рядків. Результати — у
[defense/lab5](defense/lab5/DEFENSE.md).

| ID    | Що відтворює                                                                                                               | Модель навантаження                                                                                       | Що вимірюємо                                                                              | Бюджет |
| ----- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------ |
| LS-01 | Дашборд: 60 % `GET /v1/monitors`, 25 % `GET /v1/incidents`, 15 % `GET /v1/monitors/:id/stats` (SC-08).                     | 32 клієнти в замкненому циклі (наступний запит після відповіді), акаунт із 200 моніторами, 20 % «лежать». | req/s, p50/p95/p99 загалом і по ендпоінтах, розмір відповіді, CPU/ELU/RSS, з'єднання БД.  | NFR-13 |
| LS-02 | Зміна конфігурації: пауза й відновлення монітора (SC-06) — транзакція catalog + розклад BullMQ.                            | Те саме, 50/50 `pause`/`resume`.                                                                          | Те саме + CPU worker (звірка розкладу).                                                   | —      |
| LS-03 | «Перевірити зараз»: проба + машина станів + outbox (SC-03) в api-процесі.                                                  | Те саме, `POST /v1/monitors/:id/checks` по випадкових моніторах.                                          | Те саме; частка очікування (ELU < 1) проти CPU.                                           | —      |
| LS-04 | Шторм інцидентів: 300 моніторів падають одночасно; 10 % підписані на повільний канал (відповідь через 3 с) (SC-04, SC-05). | 300 перевірок по 32 паралельно; отримувач фіксує час приходу кожної доставки.                             | Час до останньої доставки; p50/p95/p99 «подія → отримувач» загалом і для швидкого каналу. | NFR-12 |

**Методика.** Кожен запуск — нова БД і новий префікс Redis, міграції, зібрані `dist/` api й worker
з `NODE_ENV=production`; цілі й отримувач — локальні HTTP-сервери харнесу. LS-01…LS-03: 5 запусків
по 8 с, LS-04: 3 шторми; у таблицях — середнє ± стандартне відхилення між запусками і
[min–max]. Перцентилі точні (з усіх латентностей запуску, не з гістограми). Харнес, PostgreSQL і
Redis працюють на тій самій машині, що й процеси, тож абсолютні числа — для порівняння збірок на
одній машині, а не прогноз для staging. Результати мітяться SHA з `/version`; `LOAD_APP_DIR`
вимірює іншу збірку (worktree базового коміту) тим самим харнесом.

## 6. Зовнішній інтерфейс (API)

REST + JSON, префікс `/v1`, автентифікація `Authorization: Bearer <apiKey>` (крім `POST /v1/users`
і `/health`). Кожна відповідь має заголовок `X-Bp-Id`.

**Помилки** — `application/problem+json` (RFC 9457), формує **один** глобальний обробник:
`{type: "urn:uw:problem:<code>", title, status, detail, bpId, errors?}`, де `errors` —
`[{path, message}]` для `400`. Тексти внутрішніх помилок (`500`) клієнту не показуються.

**Валідація** — zod-схема на кожен `body`/`query`/`params` у маршруті; доменні інваріанти
(`degradedLatencyMs < timeoutMs`, конфіг каналу за `kind`) — у `domain/`; останній рубіж — `CHECK`
і FK у БД. Невідомі поля тіла відкидаються (`400`), а не ігноруються.

| Метод  | Шлях                                | Сценарій | Успіх   | Помилки (крім 400/401) | Опис                                                         |
| ------ | ----------------------------------- | -------- | ------- | ---------------------- | ------------------------------------------------------------ |
| GET    | `/health`                           | —        | 200     | —                      | Liveness.                                                    |
| GET    | `/ready`                            | NFR-10   | 200/503 | —                      | Готовність: БД доступна, схема ≥ версії збірки (blue-green). |
| GET    | `/version`                          | NFR-09   | 200     | —                      | SHA розгорнутого коміту, версія, роль, час старту.           |
| POST   | `/v1/users`                         | SC-01    | 201     | 409                    | Реєстрація, повертає API-ключ (один раз).                    |
| GET    | `/v1/me`                            | SC-01    | 200     | —                      | Хто я (перевірка ключа).                                     |
| GET    | `/v1/monitors`                      | —        | 200     | —                      | Монітори користувача з поточним станом і інцидентом.         |
| POST   | `/v1/monitors`                      | SC-02    | 201     | 404 канал, 409, 422    | Створення з підписками; `Idempotency-Key` (SC-10).           |
| GET    | `/v1/monitors/:id`                  | —        | 200     | 404                    | Монітор + стан + відкритий інцидент + підписки.              |
| PATCH  | `/v1/monitors/:id`                  | SC-06    | 200     | 404, 409               | Зміна конфігурації; тіло містить `version`.                  |
| POST   | `/v1/monitors/:id/pause`, `/resume` | SC-06    | 200     | 404                    | Пауза / відновлення (ідемпотентні).                          |
| DELETE | `/v1/monitors/:id`                  | SC-06    | 204     | 404                    | М'яке видалення.                                             |
| PUT    | `/v1/monitors/:id/channels`         | SC-02    | 200     | 404                    | Заміна набору підписок (ідемпотентна).                       |
| POST   | `/v1/monitors/:id/checks`           | SC-03    | 200     | 404, 409               | Перевірити зараз.                                            |
| GET    | `/v1/monitors/:id/checks`           | —        | 200     | 404                    | Історія перевірок (`from`, `to`, `limit` ≤ 500).             |
| GET    | `/v1/monitors/:id/stats`            | SC-08    | 200     | 404                    | Метрики за період (`from`, `to`).                            |
| GET    | `/v1/channels`                      | —        | 200     | —                      | Канали (секрети замасковані, NFR-07).                        |
| POST   | `/v1/channels`                      | —        | 201     | 409, 422               | Створення каналу; `Idempotency-Key` (SC-10).                 |
| DELETE | `/v1/channels/:id`                  | —        | 204     | 404                    | М'яке видалення; підписки на канал видаляються.              |
| GET    | `/v1/incidents`                     | —        | 200     | —                      | Інциденти (`status`, `monitorId`, `limit`).                  |
| GET    | `/v1/incidents/:id`                 | FR-10    | 200     | 404                    | Інцидент + події + доставки + спроби.                        |
| POST   | `/v1/incidents/:id/acknowledge`     | SC-07    | 200     | 404                    | Підтвердження (ідемпотентне).                                |
| GET    | `/v1/deliveries`                    | —        | 200     | —                      | Журнал доставок (`status`, `limit`).                         |
| POST   | `/v1/deliveries/:id/retry`          | SC-07    | 200     | 404, 409               | Повтор мертвої доставки.                                     |

**Основні схеми** (повні — zod-схеми в `src/api/routes/*.routes.ts`):

- `POST /v1/monitors`: `{name, url, method = GET, expectedStatus = [200], timeoutMs = 5000,
intervalSeconds = 60, degradedLatencyMs = 2000, failureThreshold = 3, recoveryThreshold = 2,
channels = [{channelId, minSeverity = degraded}]}`; `url` — лише `http`/`https`.
- `POST /v1/channels`: `{name, kind: telegram, config: {chatId}}` | `{…, kind: email, config: {to}}` |
  `{…, kind: webhook, config: {url, signingSecret (≥ 16 символів)}}`; `signingSecret` у відповідях
  не повертається.
- Webhook-доставка: `POST url`, тіло `{event: {id, kind, severity, occurredAt}, incident: {id},
monitor: {id, name, url}}`, заголовки `Idempotency-Key`, `X-UW-Timestamp`,
  `X-UW-Signature: sha256=hex(HMAC(signingSecret, timestamp + "." + body))`.

## 7. Помилки та збої

Помилка перекладається в HTTP-код **лише** в глобальному обробнику (`src/api/error-handler.ts`).
Сервіси кидають доменні помилки (`shared/errors.ts`), репозиторії перекладають помилки драйвера
в доменні (порушення унікальності → `ConflictError`, FK → `NotFoundError`, втрата з'єднання →
`DependencyUnavailableError`). `try/catch` є лише там, де є конкретна дія: ретрай, деградація,
переклад помилки.

| Ситуація                                                | Поведінка                                                                                                                                           |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Невалідний запит (схема, невідоме поле, JSON)           | `400` problem+json з `errors[]`; у БД нічого не пишеться.                                                                                           |
| Порушено доменний інваріант                             | `400` (`degradedLatencyMs ≥ timeoutMs` тощо) — перевіряється до звернення до БД.                                                                    |
| Немає/невірний API-ключ                                 | `401`; сирий ключ не логується (redact `authorization`).                                                                                            |
| Чужий або видалений ресурс                              | `404` (NFR-08) — і для читання, і для зміни; відповідь не відрізняє «чужий» від «немає».                                                            |
| Конфлікт версій / дубль імені / email                   | `409`; дубль імені ловить частковий `UNIQUE` у БД (без гонки «перевірив → вставив»).                                                                |
| Підписка на чужий / неіснуючий канал                    | `404` для каналу: складений FK відхиляє вставку, репозиторій перекладає `23503`.                                                                    |
| `Idempotency-Key` з іншим тілом / ще виконується        | `422` / `409` (SC-10).                                                                                                                              |
| PostgreSQL недоступний на старті                        | Процес завершується з кодом 1: пул ініціалізується явно з `SELECT now()` до прийому трафіку.                                                        |
| PostgreSQL недоступний під час запиту                   | `503` + `Retry-After: 5`; транзакція відкочена драйвером; помилка в лозі з `bpId`.                                                                  |
| Серіалізаційний конфлікт / deadlock (`40001`, `40P01`)  | Транзакція повторюється до 3 разів (з затримкою), далі `503`.                                                                                       |
| Redis недоступний                                       | API працює: зміна розкладу логується як `warn`, розклад відновить `reconcile-schedules`; перевірки за розкладом стоять; доставки (PostgreSQL) — ні. |
| Ціль не відповідає / таймаут / DNS / TLS                | Не помилка системи, а результат `fail` з `errorCode` (SC-03).                                                                                       |
| Перевірка прийшла не по порядку / двічі                 | Ігнорується (`checked_at ≤ last_check_at`) під `FOR UPDATE`; рядок `check_results` лишається.                                                       |
| Канал повертає 5xx / 408 / 429 / мережа                 | Ретрай з backoff + jitter; після `maxAttempts` — `dead` (SC-05).                                                                                    |
| Канал повертає інший 4xx або не налаштований            | Одразу `dead`: повтор не допоможе (невірний URL/токен); видно в `GET /v1/deliveries?status=dead`.                                                   |
| Воркер упав посеред доставки                            | Lease спливає → повторна доставка з тим самим `Idempotency-Key`.                                                                                    |
| Задача BullMQ упала                                     | Ретрай задачі (3 спроби, експоненційно); перевірка — наступний тік розкладу.                                                                        |
| Помилка seed (`SEED_DEMO_DATA`) під час старту          | Процес завершується з кодом 1 і не стартує.                                                                                                         |
| Невалідне оточення при старті                           | Процес завершується з кодом 1 до прийому трафіку (`loadEnv`).                                                                                       |
| Таблицю тримає довга транзакція під час міграції схеми  | `lock_timeout` 5 с → контейнер виходить з кодом 1, `/ready` нової версії ніколи не 200 — трафік лишається на старій.                                |
| Побудова індексу перервалася (INVALID)                  | Наступний запуск `post-deploy-migrations` видаляє недійсний індекс і будує знову; готовність не залежить.                                           |
| Deploy не дійшов до `/version` = SHA за 20 хв           | Джоб `cd` червоний; staging лишається на попередній версії.                                                                                         |
| Ціль монітора чи вебхук резолвиться в непублічну адресу | Перевірка — `fail` з `errorCode = BLOCKED`; доставка — одразу `dead` (NFR-11).                                                                      |
| Непередбачена помилка                                   | `500` з `bpId`, без деталей; повний стек — у лозі з тим самим `bpId`.                                                                               |

## 8. Трасування

| ID    | Модулі                                | ADR              | Автоматична перевірка (Лаб 3)                                                                                                                              |
| ----- | ------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-01 | api, catalog                          | —                | unit `catalog.service.test` (ключ, нормалізація email), HTTP `app/api.test` (401, 409)                                                                     |
| FR-02 | api, catalog, probes                  | 0002             | контракт сховищ (CAS `version`, м'яке видалення), HTTP `app/api.test` SC-06, e2e                                                                           |
| FR-03 | probes                                | 0002             | integration `http-probe.test` (реальні сокети), unit `probes.service.test`, e2e                                                                            |
| FR-04 | probes (domain)                       | —                | unit `classify.test` (мутаційна оцінка 100 %)                                                                                                              |
| FR-05 | incident-engine (domain)              | —                | unit `state-machine.test`: 100 % інструкцій/гілок, мутаційна 95 % (2 еквівалентні)                                                                         |
| FR-06 | incident-engine                       | 0003             | контракт: 12 паралельних перевірок → один інцидент (`FOR UPDATE`)                                                                                          |
| FR-07 | api, catalog                          | —                | контракт: складений FK; HTTP на PostgreSQL: чужий канал → 404                                                                                              |
| FR-08 | notifications, `@uw/delivery-engine`  | 0003, 0010, 0011 | unit `policy.test`, `engine.test` (без HOL-блокування), `notifications.service.test`; контракт lease/`SKIP LOCKED`; e2e dead letter; бюджет LS-04 (NFR-12) |
| FR-09 | notifications                         | 0003             | unit `webhook.sender.test` (WebCrypto); отримувач перевіряє підпис в integration і e2e                                                                     |
| FR-10 | api, incident-engine, notifications   | —                | e2e: інцидент → доставки → dead → retry, журнал 1–6                                                                                                        |
| FR-11 | api, probes                           | 0004             | unit `stats.test` (паритет з `percentile_cont`), контракт часових рядів                                                                                    |
| SC-01 | api, catalog                          | —                | FR-01                                                                                                                                                      |
| SC-02 | api, catalog, probes                  | 0002             | FR-02, FR-07; integration: звірка розкладу BullMQ                                                                                                          |
| SC-03 | probes, incident-engine               | 0003             | FR-03 – FR-06; контракт: застарілий результат ігнорується                                                                                                  |
| SC-04 | incident-engine, notifications        | 0003             | FR-08; unit: маршрутизація за `minSeverity`, підтверджені ескалації                                                                                        |
| SC-05 | notifications                         | 0003             | FR-08, FR-09                                                                                                                                               |
| SC-06 | api, catalog, probes, incident-engine | 0002             | FR-02; unit: закриття інциденту на паузі/видаленні та ремонт                                                                                               |
| SC-07 | api, incident-engine, notifications   | —                | FR-10                                                                                                                                                      |
| SC-08 | api, probes                           | 0004             | FR-11; unit: сирі дані vs rollups, межі періоду                                                                                                            |
| SC-09 | probes                                | 0004             | контракт: rollup → drop; unit: порядок «rollup дня перед його drop»                                                                                        |
| SC-10 | api, platform                         | 0006             | контракт сховища ключів; HTTP на PostgreSQL: 5 паралельних POST → 1 монітор                                                                                |

Межі модулів (§3.4) перевіряються автоматично: `npm run deps:check`. NFR-05 (`bpId` у кожному
рядку логу) — ADR-0007, перевіряє e2e на логах обох процесів. Усі рівні: `npm run test:all`;
аналіз ефективності тестів — [defense/lab3](defense/lab3/DEFENSE.md).

## 9. Відкриті питання

1. ~~Email: SMTP чи HTTP API провайдера?~~ Вирішено в Лаб 2: HTTP API провайдера
   (`EMAIL_API_URL`, `EMAIL_API_TOKEN`) — та сама класифікація відповідей, що й у webhook (§7).
2. ~~Telegram: бот платформи чи користувача?~~ Вирішено: один бот платформи (`TELEGRAM_BOT_TOKEN`);
   канал зберігає лише `chatId`. Без токена доставка в Telegram одразу `dead` («не налаштовано»).
3. Чи потрібні вікна обслуговування (maintenance windows), що придушують сповіщення?
4. Чи рахувати `slow` як «доступний» в uptime? Поки що так (SC-08).
5. ~~SSRF~~ закрито в Лаб 4 (NFR-11). Лишається: ліміт моніторів на користувача, мінімальний
   інтервал проти DoS цілей і обмеження частоти реєстрацій — до публічного запуску (staging
   відкритий для реєстрації).
6. Пагінація `GET /v1/monitors` (`?limit=&cursor=`) і схеми відповідей для серіалізації: на акаунті з
   1 000 моніторів LS-01 дає p95 307 мс (NFR-13 — 150 мс), відповідь 482 КБ, а цикл подій api
   зайнятий серіалізацією (№ 2 аудиту [defense/lab5](defense/lab5/DEFENSE.md)). Змінює контракт FR-02.
