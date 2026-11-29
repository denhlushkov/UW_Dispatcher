# One-command entry points (Lab 3). Each target is a thin alias of an npm script, so the same
# commands work where `make` is not installed (Windows): `npm run test:all`, `npm run test:mutation`.
.PHONY: test mutation coverage verify infra-up infra-down load profile explain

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

## Load scenarios LS-01..LS-04 (spec §5) against the built api + worker; needs `make infra-up`.
## Prints p50/p95/p99 as mean ± sd over runs, CPU/event loop/RSS; raw JSON in reports/load/
load:
	npm run load

## The same run with V8 CPU profiles of both processes (reports/profile/*.cpuprofile) + summary
profile:
	npm run profile

## EXPLAIN (ANALYZE, BUFFERS) of the key queries on ~2 M seeded rows
explain:
	npm run explain
