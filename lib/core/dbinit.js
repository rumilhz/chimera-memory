/**
 * chimera-memory · 建库与迁移（CONTRACT-v1.md §2，user_version = 1）
 *
 * 版本策略：
 *   0 -> 1  建 schema（schema.sql 里的 IF NOT EXISTS 也让它可反复执行）
 *   > 1     明确报错：库比代码新，不猜、不降级、不自动改写
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
export const SCHEMA_VERSION = 2;
const HERE = dirname(fileURLToPath(import.meta.url));
/** 读 schema.sql 原文 */
export function schemaSql() {
    return readFileSync(join(HERE, 'schema.sql'), 'utf8');
}
export function getUserVersion(db) {
    const row = db.prepare('PRAGMA user_version').get();
    const v = row?.user_version ?? 0;
    return typeof v === 'number' ? v : Number(v);
}
/**
 * 打开（必要时创建）索引库并保证 schema 已就位。
 * 返回的 DatabaseSync 由调用方负责 close（store.ts 里就是 Store.close）。
 */
export function initDb(dbPath, opts = {}) {
    const readOnly = opts.readOnly === true;
    if (!readOnly && dbPath !== ':memory:')
        mkdirSync(dirname(dbPath), { recursive: true });
    const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        if (readOnly) {
            // 只读打开：绝不建表/迁移/改 PRAGMA 持久属性。供 --dry-run 与审计工具使用。
            db.exec('PRAGMA query_only = ON');
            return db;
        }
        db.exec('PRAGMA foreign_keys = ON');
        db.exec('PRAGMA journal_mode = WAL');
        migrate(db);
        return db;
    }
    catch (err) {
        try {
            db.close();
        }
        catch {
            /* 关闭失败不掩盖原始错误 */
        }
        throw err;
    }
}
/** 显式迁移入口（测试可直接调用） */
export function migrate(db) {
    const from = getUserVersion(db);
    if (from === SCHEMA_VERSION)
        return from;
    if (from > SCHEMA_VERSION) {
        throw new Error(`索引库 user_version=${from} 高于本代码支持的 ${SCHEMA_VERSION}，拒绝自动降级；请升级代码或另建库`);
    }
    if (from === 0 || from === 1) {
        db.exec('BEGIN');
        try {
            // v1 表都有 IF NOT EXISTS；v2 只加表，所以 0/1 都走同一份 schema.sql
            db.exec(schemaSql());
            db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
            db.exec('COMMIT');
        }
        catch (err) {
            try {
                db.exec('ROLLBACK');
            }
            catch {
                /* 忽略 */
            }
            throw err;
        }
        return SCHEMA_VERSION;
    }
    throw new Error(`未知的 user_version=${from}，没有对应的迁移路径`);
}
