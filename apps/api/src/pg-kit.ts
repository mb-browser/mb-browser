// ADR-025：自建入口装配 PostgreSQL 用到的适配器（D1 形状包装、类型解析、迁移记账）
export { openPgD1, PG_RESULT_PARSERS, type PgD1, type PgExecutor, type PgQueryResult, type PgSession } from './adapters/pg-d1.js'
export { applyPgMigrations, type PgMigration, type PgMigrationResult } from './adapters/pg-migrate.js'
