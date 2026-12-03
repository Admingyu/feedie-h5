import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

// 模拟生产 Workers 对单次 PBKDF2 调用的上限，本地 workerd 默认没有此限制。
const subtle = new Proxy(webcrypto.subtle, { get(target, name) {
  if (name === 'deriveBits') return (algorithm, ...args) => {
    if (algorithm.name === 'PBKDF2' && algorithm.iterations > 100000) throw new DOMException('PBKDF2 iteration limit', 'NotSupportedError');
    return target.deriveBits(algorithm, ...args);
  };
  const value = target[name];
  return typeof value === 'function' ? value.bind(target) : value;
} });
Object.defineProperty(globalThis, 'crypto', { value: { subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto), randomUUID: webcrypto.randomUUID.bind(webcrypto) }, configurable: true });
const worker = (await import('../worker/api.js')).default;

// 使用真实 SQLite 执行 Worker 的 SQL，覆盖注册、登录和原有哈希格式。
function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_sync.sql', '0002_admin_devices.sql', '0003_admin_audit_activity.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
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
    }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } };
}

// 注册后同一账号应能登录，错误密码应明确返回 401。
test('registration and login respect the production PBKDF2 limit', async () => {
  const db = database();
  const send = (path, password) => worker.fetch(new Request(`https://example.test/api/${path}`, { method: 'POST', headers: { Origin:'https://example.test', 'Content-Type':'application/json', 'CF-Connecting-IP':'127.0.0.1' }, body: JSON.stringify({ email:'test@example.test', password }) }), { DB: db });
  const register = await send('register', 'example-password');
  assert.equal(register.status, 200, await register.text());
  const login = await send('login', 'example-password');
  assert.equal(login.status, 200, await login.text());
  const wrong = await send('login', 'incorrect-password');
  assert.equal(wrong.status, 401, await wrong.text());
  db.sqlite.close();
});

// 通过真实 Worker 请求覆盖 Cookie、来源校验、D1 管理角色和设备身份迁移。
test('admin access and reversible suspension preserve data and revoke sessions', async t => {
  const db = database();
  t.after(() => db.sqlite.close());
  /** 模拟同源浏览器，调用方式如 send('admin/overview', { cookies: [adminCookie] })。 */
  const send = (path, { method = 'GET', body, cookies = [], origin = 'https://example.test' } = {}) =>
    worker.fetch(new Request(`https://example.test/api/${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Origin: origin, Cookie: cookies.join('; '), 'User-Agent': 'Mozilla/5.0 Android' },
    }), { DB: db });
  /** 读取本次响应签发的 Cookie，不把其属性当作下一次请求的值。 */
  const cookie = response => response.headers.get('Set-Cookie')?.split(';')[0];
  const adminCredentials = { email: 'admin@example.test', password: 'test-password' };
  const userCredentials = { email: 'owner@example.test', password: 'test-password' };
  const adminResponse = await send('register', { method: 'POST', body: { ...adminCredentials, isAdmin: true } });
  const adminUser = await adminResponse.json();
  const adminCookies = [cookie(adminResponse)];
  assert.equal((await send('admin/overview')).status, 401);
  assert.equal((await send('admin/overview', { cookies: adminCookies })).status, 403);
  db.sqlite.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(adminUser.id);
  assert.equal((await send('admin/session', { cookies: adminCookies })).status, 200);

  const presence = await send('device/presence', { method: 'POST', body: { userId: adminUser.id } });
  assert.equal(presence.status, 204);
  assert.match(presence.headers.get('Set-Cookie'), /HttpOnly; Secure; SameSite=Lax/);
  const deviceCookie = cookie(presence);
  assert.equal((await send('device/presence', { method: 'POST', cookies: [deviceCookie] })).headers.get('Set-Cookie'), null);
  const guestList = await (await send('admin/devices?kind=anonymous&q=android', { cookies: adminCookies })).json();
  assert.equal(guestList.total, 1);
  const [guest] = guestList.items;
  assert.equal(guest.email, null);
  assert.equal(guest.platform, 'Android');
  assert.equal('token_hash' in guest, false);
  const devicePath = `admin/devices/${guest.id}`;
  /** 更新指定目标的状态；外部来源请求应被拒绝。 */
  const change = (path, disabled, origin, reason) => send(path, { method: 'PATCH', body: reason ? { disabled, reason } : { disabled }, cookies: adminCookies, origin });
  assert.equal((await change(devicePath, true, 'https://foreign.test')).status, 403);
  assert.equal((await change(devicePath, true, undefined, '疑似异常请求')).status, 200);

  // 每次状态变更都写入审计日志，来源被拒绝时不记录。
  const audit = await (await send('admin/audit', { cookies: adminCookies })).json();
  assert.equal(audit.total, 1);
  assert.equal(audit.items[0].action, 'disable');
  assert.equal(audit.items[0].targetType, 'device');
  assert.equal(audit.items[0].targetId, guest.id);
  assert.equal(audit.items[0].actorEmail, adminCredentials.email);
  assert.equal(audit.items[0].reason, '疑似异常请求');
  assert.equal((await send('admin/audit?action=enable', { cookies: adminCookies })).status, 200);

  // 数据清理只能由管理员手动触发；缺失或非法的清理范围返回 400。
  const maintenance = await (await send('admin/maintenance', { cookies: adminCookies })).json();
  assert.deepEqual(maintenance.counts, { anonymousDevices: 0, activityDays: 0, sessions: 0, authAttempts: 0 });
  assert.equal((await send('admin/maintenance', { method: 'POST', body: { scopes: [] }, cookies: adminCookies })).status, 400);
  assert.equal((await send('admin/maintenance', { method: 'POST', body: { scopes: ['everything'] }, cookies: adminCookies })).status, 400);
  assert.deepEqual((await (await send('admin/maintenance', { method: 'POST', body: { scopes: ['sessions'] }, cookies: adminCookies })).json()).deleted,
    { anonymousDevices: 0, activityDays: 0, sessions: 0, authAttempts: 0 });
  assert.equal((await send('device/presence', { method: 'POST', cookies: [deviceCookie] })).status, 403);
  assert.equal((await send('register', { method: 'POST', body: userCredentials, cookies: [deviceCookie] })).status, 403);
  assert.equal((await change(devicePath, false)).status, 200);

  const register = await send('register', { method: 'POST', body: userCredentials, cookies: [deviceCookie] });
  assert.equal(register.status, 200);
  const userCookies = [deviceCookie, cookie(register)];
  const user = await register.json();
  await send('device/presence', { method: 'POST', cookies: userCookies });
  const devices = await (await send('admin/devices', { cookies: adminCookies })).json();
  assert.deepEqual(devices.items.map(row => [row.id, row.email]), [[guest.id, user.email]]);
  assert.equal((await (await send('admin/devices?kind=anonymous', { cookies: adminCookies })).json()).total, 0);
  const overview = await (await send('admin/overview', { cookies: adminCookies })).json();
  assert.equal(overview.users, 2);
  assert.equal(overview.activeUsers, 1);
  assert.equal(overview.registeredDevices, 1);
  assert.equal(overview.activeDevices, 1);
  assert.equal(overview.signups.length, 7);
  assert.equal(overview.signups.reduce((sum, bucket) => sum + bucket.total, 0), 2);
  // 新增卡片与所选区间一致，活跃趋势按设备去重且排除匿名设备。
  assert.equal(overview.newUsers, 2);
  assert.equal(overview.activity.length, 7);
  assert.deepEqual({ users: overview.activity.at(-1).users, devices: overview.activity.at(-1).devices }, { users: 1, devices: 1 });

  // 排序只接受白名单列，未知列或方向返回 400。
  const sorted = await (await send('admin/users?sort=email&dir=asc', { cookies: adminCookies })).json();
  assert.deepEqual(sorted.items.map(row => row.email), ['admin@example.test', 'owner@example.test']);
  assert.equal(sorted.sort, 'email');
  assert.equal(sorted.dir, 'asc');
  assert.equal((await send('admin/users?sort=deviceCount&dir=desc', { cookies: adminCookies })).status, 200);
  assert.equal((await send('admin/users?sort=password_hash', { cookies: adminCookies })).status, 400);
  assert.equal((await send('admin/users?dir=sideways', { cookies: adminCookies })).status, 400);

  // 导出沿用当前筛选，返回带 BOM 的 CSV 附件。
  const exported = await send('admin/users/export?status=all', { cookies: adminCookies });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('Content-Type'), /text\/csv/);
  assert.match(exported.headers.get('Content-Disposition'), /attachment/);
  const bytes = new Uint8Array(await exported.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xEF, 0xBB, 0xBF]);
  const csv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  assert.match(csv, /账号ID/);
  assert.match(csv, /owner@example\.test/);
  // 排序表达式与导出投影必须使用同一个别名。
  assert.equal((await send('admin/users/export?sort=deviceCount&dir=desc', { cookies: adminCookies })).status, 200);

  // 详情返回关联设备和审计记录，不暴露密码哈希。
  const deviceDetail = await (await send(`admin/devices/${guest.id}`, { cookies: adminCookies })).json();
  assert.equal(deviceDetail.type, 'device');
  assert.equal(deviceDetail.item.id, guest.id);
  assert.equal(deviceDetail.activity.length, 1);
  assert.equal(deviceDetail.audits.length, 2);
  const userDetail = await (await send(`admin/users/${user.id}`, { cookies: adminCookies })).json();
  assert.equal(userDetail.type, 'user');
  assert.equal(userDetail.devices.length, 1);
  assert.equal(userDetail.devices[0].id, guest.id);
  assert.equal('password_hash' in userDetail.item, false);
  assert.equal((await send(`admin/users/${crypto.randomUUID()}`, { cookies: adminCookies })).status, 404);

  // 历史注册只进入覆盖对应自然日的趋势范围，概览的近 7 天新增口径保持固定。
  const day = 86400000;
  for (const age of [15, 45, 100]) {
    db.sqlite.prepare('INSERT INTO users (id, email, salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), `historic-${age}@example.test`, 'unused', 'unused', overview.asOf - age * day);
  }
  for (const [days, total] of [[7, 2], [30, 3], [90, 4]]) {
    const response = await send(`admin/overview?days=${days}`, { cookies: adminCookies });
    assert.equal(response.status, 200);
    const trend = await response.json();
    // 新增卡片跟随区间，不再固定为近 7 天。
    assert.equal(trend.newUsers, total);
    assert.equal(trend.activity.length, days);
    assert.equal(trend.signups.length, days);
    assert.equal(trend.signups.at(-1).date - trend.signups[0].date, (days - 1) * day);
    assert.equal(trend.signups.reduce((sum, bucket) => sum + bucket.total, 0), total);
  }
  assert.equal((await send('admin/overview?days=365', { cookies: adminCookies })).status, 400);

  assert.equal((await send('admin/users', { cookies: userCookies })).status, 403);
  assert.equal((await send('admin/maintenance', { cookies: userCookies })).status, 403);
  assert.equal((await change(`admin/users/${adminUser.id}`, true)).status, 409);
  assert.equal((await change(devicePath, true)).status, 200);
  assert.equal((await send('sync', { cookies: userCookies })).status, 401);
  assert.equal((await change(devicePath, false)).status, 200);
  assert.equal((await send('sync', { cookies: userCookies })).status, 401);
  const relogin = await send('login', { method: 'POST', body: userCredentials, cookies: [deviceCookie] });
  assert.equal(relogin.status, 200);

  const userPath = `admin/users/${user.id}`;
  assert.equal((await change(userPath, true)).status, 200);
  assert.equal((await send('session', { cookies: [deviceCookie, cookie(relogin)] })).status, 401);
  assert.equal((await send('login', { method: 'POST', body: userCredentials })).status, 403);
  const filtered = await (await send('admin/users?q=owner&status=disabled', { cookies: adminCookies })).json();
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].deviceCount, 1);
  assert.equal('password_hash' in filtered.items[0], false);
  assert.equal((await change(userPath, false)).status, 200);
  assert.equal((await send('login', { method: 'POST', body: userCredentials })).status, 200);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS count FROM snapshots WHERE user_id = ?').get(user.id).count, 1);
});

// 数据库中没有管理员时，第一个打开后台的账号自动获得权限；之后仍需运维授予。
test('first account opening the admin console claims administrator', async t => {
  const db = database();
  t.after(() => db.sqlite.close());
  const send = (path, { method = 'GET', body, cookies = [] } = {}) =>
    worker.fetch(new Request(`https://example.test/api/${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Origin: 'https://example.test', 'Content-Type': 'application/json', Cookie: cookies.join('; ') },
    }), { DB: db });
  const cookie = response => response.headers.get('Set-Cookie')?.split(';')[0];
  const register = async email => {
    const response = await send('register', { method: 'POST', body: { email, password: 'test-password' } });
    assert.equal(response.status, 200);
    return [cookie(response)];
  };
  const adminFlag = email => db.sqlite.prepare('SELECT is_admin FROM users WHERE email = ?').get(email).is_admin;

  const first = await register('first@example.test');
  // 普通 H5 的登录会话不会授予管理员权限。
  assert.equal((await send('session', { cookies: first })).status, 200);
  assert.equal(adminFlag('first@example.test'), 0);

  // 首个打开后台的账号被提升，后台接口随即可用。
  const claimed = await send('admin/session', { cookies: first });
  assert.equal(claimed.status, 200);
  assert.equal((await claimed.json()).email, 'first@example.test');
  assert.equal(adminFlag('first@example.test'), 1);
  assert.equal((await send('admin/overview', { cookies: first })).status, 200);

  // 已有管理员后，后续账号打开后台仍按普通账号拒绝。
  const second = await register('second@example.test');
  assert.equal((await send('session', { cookies: second })).status, 200);
  assert.equal((await send('admin/session', { cookies: second })).status, 403);
  assert.equal(adminFlag('second@example.test'), 0);
});
