# Захист Лаб 4 — CI, що блокує мердж, і CD на staging

| Поле       | Значення                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Проєкт     | UW Dispatcher — Uptime & Webhook Dispatcher                                                                                                    |
| Гілка / PR | `feature/lab4-cicd` (на основі Лаб 3), [PR #4](https://github.com/denhlushkov/UW_Dispatcher/pull/4)                                            |
| CI         | [.github/workflows/ci.yml](../../.github/workflows/ci.yml): `verify` · `test-all` · `mutation` · `image`                                       |
| CD         | [.github/workflows/cd.yml](../../.github/workflows/cd.yml) → Render ([render.yaml](../../render.yaml))                                         |
| Рішення    | [ADR-0008](../../adr/0008-ci-cd-github-actions-and-render.md) (інструменти), [ADR-0009](../../adr/0009-zero-downtime-migrations.md) (міграції) |

## 1. Що зроблено — відповідність завданню

| Вимога                                                                                | Де                                                                                                  | Доказ                                |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------ |
| spec: які перевірки в CI, політика мерджу, ціль CD                                    | [spec §3.7](../../spec.md#37-збірка-ci-та-доставка), NFR-09 – NFR-11, §6 (`/ready`, `/version`), §7 | `npm run docs:check`                 |
| CI: стиль, лінт, білд, тести, conventional commits                                    | джоб `verify` (+ `test-all`, `mutation`, `image`)                                                   | §2: прогін PR #4                     |
| Мердж заблоковано без зеленого CI                                                     | branch protection `main`                                                                            | §3, §4: шість брудних PR — `BLOCKED` |
| CD: коміт у master → авто-деплой на staging; доступ з інтернету                       | `cd.yml` (`workflow_run` після зеленого CI на `main`) → deploy hook → `/version` = SHA              | §5 (чекає облікового запису Render)  |
| Аудит: CI реально падає на порушеннях                                                 | PR #5 – #10, по одному порушенню на кожен                                                           | §4                                   |
| Межі доступу: CI без доступу до БД staging/prod; міграції в образі на старті; без SSH | `render.yaml` (`ipAllowList: []`), `Dockerfile` (`MIGRATE_ON_START`), `cd.yml` (лише deploy hook)   | §5                                   |
| Міграції без простою: структура / дані / індекси / seed — окремі кроки                | `migrations/{schema,indexes,data}/`, [migrate.ts](../../src/platform/db/migrate.ts), seed окремо    | §6                                   |
| Blue-green: нова версія без трафіку, доки не готова                                   | `/ready` + `healthCheckPath`                                                                        | §7: локальний прогін двох версій     |
| `/version` з SHA задеплоєного коміту                                                  | [health.routes.ts](../../src/api/routes/health.routes.ts)                                           | джоб `image`, §7                     |
| DEFENSE + adr/ на вибір інструментів                                                  | цей файл, ADR-0008, ADR-0009                                                                        | —                                    |

## 2. CI

| Джоб       | Що перевіряє                                                                                                                               | Час (PR #4) |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `verify`   | commitlint усіх комітів PR → Prettier → ESLint → `tsc` → межі модулів → стандарти документації → knip → unit → збірка → smoke; `npm audit` | 40 с        |
| `test-all` | `npm run test:all`: unit + integration + e2e + smoke на PostgreSQL і Redis, пороги покриття                                                | 42 с        |
| `mutation` | Stryker, поріг 85 %                                                                                                                        | 3 хв 7 с    |
| `image`    | `docker build`; старт як на staging проти тимчасових БД раннера; `/ready` = 200; `/version` = SHA; рестарт ідемпотентний                   | 41 с        |

Фрагмент логу джоба `image` у PR #4 — перший старт мігрує, другий ні:

```text
{"job":"all-startup","migration":"schema/0001_init.sql","msg":"schema migration applied"}
{"status":"ready","checks":{"database":"ok","schema":"ok (0001)","queue":"ok"}}
{"job":"all-startup","applied":[],"msg":"schema is up to date"}
{"status":"ready","checks":{"database":"ok","schema":"ok (0001)","queue":"ok"}}
```

CI запускається на кожен PR, зокрема на PR поверх інших PR (#3, #4).

## 3. Політика мерджу

Branch protection `main` (`gh api repos/denhlushkov/UW_Dispatcher/branches/main/protection`):

- зміни лише через PR, force-push і видалення гілки заборонені;
- обов'язкові статуси, гілка має бути актуальною відносно `main` (`strict`);
- **правило діє й для адміністратора** (`enforce_admins: true`): обійти його не може навіть власник.

Зараз обов'язковий `verify`. Це єдиний джоб, який уже є в `main`: обов'язковий статус, якого CI бази
ще не створює, заблокував би назавжди і PR #2. Коли ланцюг #2 → #3 → #4 потрапить у `main`, список
розширюється до `verify`, `test-all`, `mutation`, `image` (spec §3.7):

```bash
gh api -X PATCH repos/denhlushkov/UW_Dispatcher/branches/main/protection/required_status_checks \
  -f strict=true -f 'contexts[]=verify' -f 'contexts[]=test-all' -f 'contexts[]=mutation' -f 'contexts[]=image'
```

## 4. Аудит: CI реально падає й блокує мердж

Шість PR проти `main`, по одному навмисному порушенню на кожен. Хуки обійдено свідомо
(`--no-verify`): саме від цього має захищати CI. Усі PR закрито без мерджу; прогони лишаються видимими
на GitHub.

| PR                                                          | Порушення                    | Крок, що впав            | Що сказав CI                                                                                       | Мердж       |
| ----------------------------------------------------------- | ---------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------- | ----------- |
| [#5](https://github.com/denhlushkov/UW_Dispatcher/pull/5)   | неформатований код           | Verify → `format:check`  | `[warn] src/platform/env.ts` · `Code style issues found`                                           | **BLOCKED** |
| [#6](https://github.com/denhlushkov/UW_Dispatcher/pull/6)   | `console.log` у runtime-коді | Verify → `lint`          | `8:3 error Unexpected console statement no-console`                                                | **BLOCKED** |
| [#7](https://github.com/denhlushkov/UW_Dispatcher/pull/7)   | помилка типів                | Verify → `typecheck`     | `env.ts(24,14): error TS2322: Type 'string' is not assignable to type 'number'`                    | **BLOCKED** |
| [#8](https://github.com/denhlushkov/UW_Dispatcher/pull/8)   | `catalog` імпортує `probes`  | Verify → `deps:check`    | `error catalog-is-upstream: …/catalog/domain/monitor.ts → …/probes/index.ts` (+ 4 × `no-circular`) | **BLOCKED** |
| [#9](https://github.com/denhlushkov/UW_Dispatcher/pull/9)   | тест, що падає               | Verify → `test`          | `FAIL unit src/platform/env.test.ts > loadEnv > applies defaults…` `AssertionError`                | **BLOCKED** |
| [#10](https://github.com/denhlushkov/UW_Dispatcher/pull/10) | повідомлення `fixed stuff`   | Commit messages (CHK-10) | `✖ subject may not be empty` · `✖ type may not be empty`                                           | **BLOCKED** |

Кожне порушення зупинило CI саме на своєму кроці, а попередні кроки пройшли. Отже, кроки незалежні й
справді перевіряють своє, а не падають разом через щось одне.

## 5. CD на staging

**Ланцюг** ([cd.yml](../../.github/workflows/cd.yml)): push у `main` → CI зелений → `workflow_run`
запускає `cd` → `POST` на deploy hook Render (секрет `RENDER_DEPLOY_HOOK_URL`) → Render збирає образ з
`Dockerfile` і стартує контейнер → контейнер мігрує схему → `/ready` = 200 → Render перемикає трафік →
`cd` чекає, доки `$STAGING_URL/version` поверне SHA коміту, і перевіряє публічне API (`/health` 200,
`/v1/monitors` без ключа → 401). Червоний CI і PR-прогони нічого не деплоять, деплої не перекриваються.

**Межі доступу виконуються конструкцією:**

| Вимога                                              | Як                                                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Раннер CI не має доступу до БД staging/prod         | у CI немає облікових даних БД; PostgreSQL і Key Value Render мають `ipAllowList: []` — лише приватна мережа  |
| Міграції під час старту контейнера, однаково скрізь | `Dockerfile`: `MIGRATE_ON_START=true`, `CMD node dist/app/start.main.js`; той самий образ для staging і prod |
| Без SSH з GitHub Actions                            | `cd` лише викликає deploy hook і читає публічні `/version`, `/ready`                                         |

**Статус.** Код CD і Blueprint готові й перевірені локально та в CI (джоб `image`). Для **реального**
прогону потрібен обліковий запис Render. Створити його може лише власник репозиторію; кроки — у
розділі «Що потрібно від власника» нижче. Після першого деплою сюди додаються посилання на прогін
`cd` і відповідь публічного `/version`.

## 6. Міграції без простою

| Крок      | Тека / код             | Коли                                 | Захист                                                                                        |
| --------- | ---------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------- |
| Структура | `migrations/schema/`   | старт контейнера, до трафіку         | одна транзакція, `pg_advisory_xact_lock`, `lock_timeout` 5 с, `statement_timeout` 60 с        |
| Індекси   | `migrations/indexes/`  | фон: задача `post-deploy-migrations` | `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, без транзакції й таймауту; INVALID → drop і повтор |
| Дані      | `migrations/data/`     | фон, після індексів                  | один ідемпотентний оператор на пачку, до 0 змінених рядків; `pg_try_advisory_lock`            |
| Seed      | `src/app/demo-data.ts` | після схеми, якщо `SEED_DEMO_DATA`   | ідемпотентний, не міграція, на staging — з секретним `DEMO_API_KEY`                           |

Індекси й дані ніколи не стоять на шляху старту. Тому побудова індексу на годину не дає циклу
«таймаут → падіння → рестарт», а `/ready` від неї не залежить.

[migrations.test.ts](../../test/integration/migrations.test.ts) на справжньому PostgreSQL перевіряє:

- схемна міграція на заблокованій таблиці падає з `55P03` менш ніж за 3 с, а не висить;
- індекс будується `CONCURRENTLY`, а штучно зіпсований INVALID-індекс перебудовується;
- backfill іде пачками до кінця й повторно нічого не робить;
- другий раннер пропускає крок, який уже виконується (advisory lock);
- база, мігрована до Лаб 4 (таблиця `schema_migrations`), підхоплюється без повторного застосування.

## 7. Blue-green: відтворено на двох версіях образу

«Синя» — поточний образ; «зелена» — той самий образ плюс нова схемна міграція
`0002_monitors_note.sql` (`alter table monitors add column note text` — expand). Обидві працюють з
однією базою, а `/ready` обох опитується кожні 0,5 с.

```text
спроба 1 — monitors тримає довга транзакція (lock table … access exclusive; pg_sleep(10)):
  green exited 1 after 7s — 2 lock-timeout errors (55P03: canceling statement due to lock timeout)
спроба 2 — блокування знято:
  green ready after 2s: {"status":"ready","checks":{"database":"ok","schema":"ok (0002)","queue":"ok"}}
  blue on the expanded schema: {"status":"ready","checks":{"database":"ok","schema":"ok (0002)","queue":"ok"}}
  versions: blue=e1e3f92047ae green=green-candidate

опитування /ready (90 разів по 0,5 с): blue не-200 — 0 із 90; green: 000 (не слухає порт), доки не мігрувала
12:36:50.600 blue 200 green 000
12:37:10.840 blue 200 green 200
12:37:50.414 blue 200 green 200
```

Що доведено:

1. **Нова версія не отримує трафік, доки не готова.** Зелена не відкриває порт, поки не застосує
   схему. Коли міграція не вдалася, вона виходить з кодом 1 і ніколи не стає готовою.
2. **Міграція не блокує сервіс.** Зайнята таблиця провалює старт за 5 с (`lock_timeout`), а не
   змушує чекати чергу запитів за блокуванням.
3. **Стара версія працює весь час**, зокрема на новій розширеній схемі.

Цей прогін знайшов і **баг**: `/ready` спершу вимагав _точного_ збігу версії схеми. Щойно зелена
застосувала 0002, синя (очікує 0001) звітувала б «not ready» і випала б з ротації посеред
перемикання. Тепер умова — «застосована ≥ очікуваної», бо міграції лише розширюють схему (коміт
`bfb4636`).

## 8. Передумова публічного staging: SSRF

Staging відкритий в інтернет, а зареєструватися може будь-хто. Отже, без захисту будь-хто змусив би
воркер ходити у внутрішню мережу хостингу: Key Value, PostgreSQL, metadata-ендпоінти. Це пункт №1
аудиту Лаб 2. Його закрито до відкриття staging (NFR-11, коміт `0727523`):

- вихідний fetch проб і відправників перевіряє адресу **після DNS-резолву** в `lookup`-хуку
  з'єднання, тож DNS rebinding не обходить перевірку;
- IP-літерали в URL перевіряються ще до з'єднання;
- заблокована ціль монітора дає `fail` з `BLOCKED`, а доставка на таку адресу одразу `dead`.

Тести: діапазони адрес — unit; `127.0.0.1` і `localhost` → `BLOCKED` без жодного запиту до цілі —
integration.

## 9. Як відтворити

```bash
make test                                                      # усі рівні тестів, як джоб test-all
docker build --build-arg GIT_SHA=$(git rev-parse HEAD) -t uw-dispatcher .
docker run --rm -p 3000:3000 -e STORAGE=memory uw-dispatcher   # /health, /ready, /version
gh pr checks 4                                                 # статуси CI цього PR
```

## 10. Що потрібно від власника (CD на справжньому staging)

1. Влити ланцюг PR #2 → #3 → #4 у `main`: Blueprint і `Dockerfile` мають бути в `main`.
2. Створити безкоштовний обліковий запис на [render.com](https://render.com) через GitHub, без картки.
3. **New → Blueprint** → репозиторій `UW_Dispatcher` → Apply. Буде створено сервіс, PostgreSQL і
   Key Value. Для `PUBLIC_URL` указати адресу сервісу (`https://uw-dispatcher-staging.onrender.com`).
4. Сервіс → **Settings → Deploy Hook** → скопіювати URL і зберегти секретом репозиторію:
   `gh secret set RENDER_DEPLOY_HOOK_URL`. Значення вводиться в терміналі, у лог воно не потрапляє.
5. `gh variable set STAGING_URL --body https://uw-dispatcher-staging.onrender.com`.
6. Наступний push у `main` (або повторний запуск `cd`) деплоїть, і `cd` чекає на `/version`.

## 11. Очікувані питання

- **Чому deploy hook, а не `docker push` + `flyctl deploy`?** Токен Fly дає повне керування застосунком
  (зокрема SSH-консоль і секрети). Deploy hook уміє лише одне — запустити деплой. Це найвужчий
  доступ, що задовольняє вимогу (ADR-0008).
- **Хто мігрує БД staging, якщо CI до неї не має доступу?** Сам контейнер на старті, кодом з образу.
  Той самий образ піде на prod, тож успіх на staging передбачає успіх на prod.
- **Що, якщо індекс будується годину?** Він не на шляху старту: його будує фонова задача
  `CONCURRENTLY`, без таймауту. Старт і `/ready` від неї не залежать.
- **Чому стара версія працює на новій схемі?** Схемні міграції лише розширюють схему. «Contract»
  виконується окремим пізнішим релізом, коли жодна версія вже не читає старе.
