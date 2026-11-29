# One-command entry points (Lab 3). Each target is a thin alias of an npm script, so the same
# commands work where `make` is not installed (Windows): `npm run test:all`, `npm run test:mutation`.
.PHONY: test mutation coverage verify infra-up infra-down

## PostgreSQL + Redis up, build, fresh database per run, unit + integration + e2e + smoke, coverage gates
test:
	npm run test:all

## Mutation testing of the domain rules; HTML report in reports/mutation/index.html
mutation:
	npm run test:mutation

## Unit + integration with coverage thresholds (needs `make infra-up`)
coverage:
	npm run test:coverage

## The pre-push / CI pipeline without infrastructure
verify:
	npm run verify

infra-up:
	npm run infra:up

infra-down:
	npm run infra:down
