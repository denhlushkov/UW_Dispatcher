# Architecture Decision Records

Формат і правила — [standards/adr-format.md](../standards/adr-format.md), шаблон —
[standards/adr-template.md](../standards/adr-template.md). Перевіряється `npm run docs:check`.

| №    | Рішення                                                                                                                         | Статус   | Дата       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------- |
| 0001 | [Модульний моноліт на TypeScript / Node.js з двома типами процесів](0001-modular-monolith-on-typescript.md)                     | accepted | 2026-11-24 |
| 0002 | [Планувальник задач: BullMQ + Redis](0002-job-scheduler-bullmq-redis.md)                                                        | accepted | 2026-11-24 |
| 0003 | [Доставка: at-least-once, outbox, ключі ідемпотентності](0003-at-least-once-delivery-with-idempotency-keys.md)                  | accepted | 2026-11-24 |
| 0004 | [Часові ряди: PostgreSQL з партиціонуванням за днями](0004-time-series-in-postgres-partitions.md)                               | accepted | 2026-11-24 |
| 0005 | [Межі модулів перевіряються автоматично](0005-module-boundaries-as-code.md)                                                     | accepted | 2026-11-24 |
| 0006 | [Доступ до БД: PostgreSQL через SQL tagged templates, без ORM](0006-postgres-with-sql-tagged-templates.md)                      | accepted | 2026-11-29 |
| 0007 | [Composition root для ресурсів, AsyncLocalStorage для bpId і користувача](0007-composition-root-and-async-context.md)           | accepted | 2026-11-29 |
| 0008 | [CI/CD: GitHub Actions з обов'язковими статусами, staging на Render через deploy hook](0008-ci-cd-github-actions-and-render.md) | accepted | 2026-11-29 |
| 0009 | [Міграції без простою: схема на старті, індекси й дані у фоні, seed окремо](0009-zero-downtime-migrations.md)                   | accepted | 2026-11-29 |
| 0010 | [Межа модуля: конвеєр доставки — workspace-бібліотека `@uw/delivery-engine`](0010-delivery-engine-as-workspace-library.md)      | accepted | 2026-11-29 |
| 0011 | [Контракт `@uw/delivery-engine`: фабрика з портами-інтерфейсами, `prepare` на пакет](0011-delivery-engine-ports-and-di.md)      | accepted | 2026-11-29 |
