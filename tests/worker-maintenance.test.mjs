import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { cleanup, preview } from '../worker/maintenance.js';

const day = 86400000;
const offset = 8 * 60 * 60 * 1000;
const dayStart = now => Math.floor((now + offset) / day) * day - offset;

// 使用真实 SQLite 执行清理 SQL，迁移文件按文件名顺序加载。
function database() {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  }
  return { sqlite, prepare(sql) {
    return { bind(...values) {
      return {
        first: async () => sqlite.prepare(sql).get(...values) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
        run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }),
        sql, values,
      };
    } };
  }, batch: async statements => {
    sqlite.exec('BEGIN');
    try {
      const results = statements.map(statement => /^(SELECT|WITH)\b/i.test(statement.sql.trim()) ? statement.all() : statement.run());
      const completed = await Promise.all(results);
      sqlite.exec('COMMIT');
      return completed;
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
}

test('cleanup keeps active and linked devices while pruning stale anonymous rows', async t => {
  const db = database();
  t.after(() => db.sqlite.close());
  const now = Date.now();
  const old = now - 200 * day;
  const user = '11111111-1111-4111-8111-111111111111';
  db.sqlite.prepare('INSERT INTO users (id, email, salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(user, 'owner@example.test', 'unused', 'unused', old);

  const insertDevice = db.sqlite.prepare(`INSERT INTO devices
    (id, token_hash, user_id, platform, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'Android', ?, ?)`);
  insertDevice.run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'a'.repeat(64), null, old, old);
  insertDevice.run('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'b'.repeat(64), null, now - 10 * day, now - 10 * day);
  insertDevice.run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'c'.repeat(64), user, old, old);
  insertDevice.run('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'd'.repeat(64), null, old, old);
  // 已暂停的匿名设备必须保留，否则重新访问会拿到新身份并绕过暂停。
  insertDevice.run('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '9'.repeat(64), null, old, old);
  db.sqlite.prepare('UPDATE devices SET disabled_at = ? WHERE id = ?').run(now - 100 * day, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');

  // 旧匿名设备仍有有效会话时必须保留，避免清理动作把在线用户登出。
  db.sqlite.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, device_id) VALUES (?, ?, ?, ?)')
    .run('e'.repeat(64), user, now + day, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  db.sqlite.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, device_id) VALUES (?, ?, ?, ?)')
    .run('f'.repeat(64), user, now - day, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

  const activity = db.sqlite.prepare('INSERT INTO device_activity (device_id, day) VALUES (?, ?)');
  activity.run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', dayStart(now) - 500 * day);
  activity.run('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', dayStart(now) - 500 * day);
  activity.run('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', dayStart(now));

  db.sqlite.prepare('INSERT INTO auth_attempts (key, window, count) VALUES (?, ?, ?)').run('old', Math.floor(now / 900000) - 500, 3);
  db.sqlite.prepare('INSERT INTO auth_attempts (key, window, count) VALUES (?, ?, ?)').run('new', Math.floor(now / 900000), 1);

  // 预览只统计将被删除的行，供后台确认。
  const previewed = await preview(db, now);
  assert.deepEqual(previewed, { activityDays: 2, sessions: 1, authAttempts: 1, anonymousDevices: 1 });

  // 只清理会话时，其他范围保持不变。
  const scoped = await cleanup(db, now, ['sessions']);
  assert.deepEqual(scoped, { activityDays: 0, sessions: 1, authAttempts: 0, anonymousDevices: 0 });
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM devices').get().count, 5);

  // 先删活跃明细再删设备，级联不会让统计值比预览少。
  const rest = await cleanup(db, now, ['devices', 'activity', 'attempts']);
  assert.deepEqual(rest, { activityDays: 2, sessions: 0, authAttempts: 1, anonymousDevices: 1 });

  const devices = db.sqlite.prepare('SELECT id FROM devices ORDER BY id').all().map(row => row.id);
  assert.deepEqual(devices, [
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  ]);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 1);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM device_activity').get().count, 1);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM auth_attempts').get().count, 1);
});
