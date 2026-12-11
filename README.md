# UW Dispatcher

**Uptime & Webhook Dispatcher** — платформа моніторингу та алертингу сервісів. Користувачі
реєструють HTTP-ендпоінти; система періодично їх опитує, веде стан кожного монітора
(`OK → DEGRADED → DOWN`), відкриває й закриває інциденти та доставляє сповіщення в Telegram,
Email або Webhook з гарантією at-least-once, експоненційним backoff і ключами ідемпотентності.

[![ci](https://github.com/denhlushkov/UW_Dispatcher/actions/workflows/ci.yml/badge.svg)](https://github.com/denhlushkov/UW_Dispatcher/actions/workflows/ci.yml)

## Що вміє система (цільовий обсяг)

- **probes** — розклад і виконання перевірок, класифікація `up` / `slow` / `fail`.
- **incident-engine** — машина станів з гістерезисом (пороги послідовних збоїв і відновлень),
  інциденти та події переходів (transactional outbox).
- **notifications** — fan-out подій у канали, черга доставок, ретраї з backoff + jitter,
  «мертві» доставки та їхній повтор, HMAC-підпис вебхуків.
- **catalog + api** — HTTP API для керування моніторами, каналами й підписками, перегляд
  інцидентів, журналу доставок і метрик uptime/латентності.

Повний опис — у [spec.md](spec.md): компоненти й межі модулів, ER-модель, сценарії оновлення даних.

## Документація

| Що                   | Де                                                                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Специфікація         | [spec.md](spec.md)                                                                                                                                                           |
| Архітектурні рішення | [adr/](adr/README.md)                                                                                                                                                        |
| Інженерні стандарти  | [standards/](standards/README.md)                                                                                                                                            |
| Захист лабораторних  | [Лаб 1](defense/lab1/DEFENSE.md) · [Лаб 2](defense/lab2/DEFENSE.md) · [Лаб 3](defense/lab3/DEFENSE.md) · [Лаб 4](defense/lab4/DEFENSE.md) · [Лаб 5](defense/lab5/DEFENSE.md) |
| Використання AI      | [ai/](ai/README.md): Лаб 4 — інструмент, промпти дослівно, правки студента                                                                                                   |

## Стек

Node.js 24 · TypeScript 6 (strict, ESM) · Fastify 5 · zod 4 · pino · Vitest ·
PostgreSQL 17 (postgres.js, SQL tagged templates, партиціонування) · BullMQ + Redis. Обґрунтування — [ADR-0001](adr/0001-modular-monolith-on-typescript.md).

## Швидкий старт

```bash
npm install          # також встановлює git-hooks (husky)
cp .env.example .env
npm run dev:api      # http://127.0.0.1:3000/health
```

Прототип працює **на статичних даних у пам'яті** — без БД і Redis. При старті створюються
демо-користувач, два монітори й webhook-канал; демо-ключ (лише для локального процесу):

```bash
KEY='Authorization: Bearer uwk_demo-prototype-key-not-a-secret'
curl -H "$KEY" http://127.0.0.1:3000/v1/monitors
curl -X POST -H "$KEY" http://127.0.0.1:3000/v1/monitors/<id>/checks   # перевірити зараз
curl -H "$KEY" "http://127.0.0.1:3000/v1/incidents?status=open"
```

Повний перелік ендпоінтів і кодів помилок — [spec.md §6](spec.md#6-зовнішній-інтерфейс-api).

**Режим PostgreSQL** (цільовий): PostgreSQL і Redis у Docker на ізольованих портах
`127.0.0.1:55432` / `127.0.0.1:56379` ([compose.yaml](compose.yaml)).

```bash
npm run infra:up       # docker compose up -d --wait
# у .env: STORAGE=postgres (DATABASE_URL і REDIS_URL уже вказують на compose)
npm run db:migrate     # migrations/*.sql
npm run dev:api        # HTTP API
npm run dev:worker     # перевірки, інциденти, розсилка, доставки, обслуговування партицій
```

## Staging і доставка

Кожен коміт у `main` із зеленим CI автоматично розгортається на staging (Render, [render.yaml](render.yaml)):
`cd` викликає deploy hook, контейнер мігрує схему на старті, трафік перемикається після `/ready` = 200,
а `cd` чекає, доки `/version` поверне SHA коміту. Деталі — [spec §3.7](spec.md#37-збірка-ci-та-доставка),
[ADR-0008](adr/0008-ci-cd-github-actions-and-render.md), [ADR-0009](adr/0009-zero-downtime-migrations.md).

```bash
docker build --build-arg GIT_SHA=$(git rev-parse HEAD) -t uw-dispatcher .   # той самий образ, що на staging
curl https://uw-dispatcher-staging.onrender.com/version                      # який коміт задеплоєно
```

## Продуктивність

Навантажувальні сценарії LS-01…LS-04 ([spec §5](spec.md#навантажувальні-сценарії-лаб-5)) запускаються проти
зібраних api і worker на свіжій БД (потрібен `npm run infra:up`); результати мітяться SHA з `/version`.

```bash
npm run load                              # = make load: p50/p95/p99 (середнє ± sd), CPU, event loop, RSS, БД
npm run profile                           # = make profile: те саме + CPU-профілі V8 і зведення за пакетами
npm run explain                           # = make explain: EXPLAIN ANALYZE ключових запитів на ~2 млн рядків
npm run load -- --scenarios=LS-04         # один сценарій; LOAD_RUNS, LOAD_STORM, LOAD_APP_DIR — у scripts/load/run.ts
```

Результати, вузьке місце й виправлення — [defense/lab5](defense/lab5/DEFENSE.md).

## Команди

| Команда                 | Що робить                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `npm run verify`        | Увесь конвеєр перевірок (те саме, що pre-push і CI).                                                                |
| `npm run verify:fast`   | Формат, лінтер, типи, межі модулів, стандарти документації.                                                         |
| `npm run fix`           | Автоформатування + автовиправлення лінтера.                                                                         |
| `npm test`              | Unit-тести.                                                                                                         |
| `npm run test:all`      | **Усі рівні однією командою** (= `make test`): Docker, свіжа БД, unit + integration + e2e + smoke, пороги покриття. |
| `npm run test:mutation` | Мутаційне тестування доменних правил (= `make mutation`), звіт `reports/mutation/index.html`.                       |
| `npm run build`         | Збірка в `dist/`.                                                                                                   |
| `npm run infra:up`      | PostgreSQL + Redis у Docker (`infra:down` — зупинити).                                                              |
| `npm run db:migrate`    | Застосувати міграції до `DATABASE_URL`.                                                                             |
| `npm run dev:worker`    | Worker-процес (режим `postgres`).                                                                                   |
| `npm run test:smoke`    | Smoke-тест зібраного артефакту (`dist/`).                                                                           |
| `npm run deps:check`    | Перевірка меж модулів (dependency-cruiser).                                                                         |
| `npm run deps:graph`    | Діаграма залежностей модулів у форматі Mermaid.                                                                     |
| `npm run unused:check`  | Невикористані файли, експорти й npm-залежності (knip).                                                              |
| `npm run docs:check`    | Перевірка формату spec і ADR.                                                                                       |
| `npm run load`          | Навантажувальні сценарії (= `make load`); `profile`, `explain` — див. «Продуктивність».                             |

Перелік перевірок і де вони запускаються — [standards/checks.md](standards/checks.md).

## Структура

```text
src/
├── app/        # composition roots (точки входу процесів)
├── api/        # HTTP-транспорт (Fastify)
├── modules/    # catalog · probes · incident-engine · notifications
├── platform/   # env, контекст (bpId), логер, БД, міграції, черга, ідемпотентність
└── shared/     # чисте ядро без залежностей
packages/
└── delivery-engine/  # @uw/delivery-engine — конвеєр доставки з DI-портами (Лаб 5)
adr/            # архітектурні рішення (MADR)
standards/      # інженерні стандарти курсу
defense/        # матеріали захисту лабораторних
ai/             # декларація використання AI: промпти дослівно, правки студента
scripts/        # перевірка стандартів документації; load/ — навантаження, профілі, EXPLAIN
migrations/     # схема БД (SQL)
test/           # integration · e2e · smoke · support (глобальне налаштування тестової БД)
```

## Процес

Робота — у feature-гілках (`feature/labN-…`) через PR у `main`. Коміти — Conventional Commits.
Git-hooks блокують коміт, що не проходить формат/лінтер/типи/межі модулів/стандарти
документації, і push, що не проходить повний конвеєр. Definition of Done —
[standards/definition-of-done.md](standards/definition-of-done.md).
