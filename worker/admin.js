import { json } from './http.js';
import { cleanup, cleanupScopes, preview } from './maintenance.js';

const day = 86400000;
// 与前端一致，自然日按 UTC+8 划分；day 保存该日 00:00 对应的 UTC 时间戳。
const offset = 8 * 60 * 60 * 1000;
const pageSize = 25;
const exportLimit = 10000;

// 排序列只允许服务端白名单中的表达式，请求参数不参与 SQL 拼接。
const sortable = {
  users: {
    email: 'item.email',
    role: 'item.is_admin',
    deviceCount: 'deviceCount',
    createdAt: 'item.created_at',
    lastSeenAt: 'item.last_seen_at',
    status: 'item.disabled_at',
  },
  devices: {
    platform: 'item.platform',
    email: 'owner.email',
    firstSeenAt: 'item.first_seen_at',
    lastSeenAt: 'item.last_seen_at',
    status: 'item.disabled_at',
    ownerStatus: 'owner.disabled_at',
  },
};
const defaultSort = { users: 'createdAt', devices: 'lastSeenAt' };

/** CSV 单元格转义：引号翻倍并整体加引号，避免逗号、换行和公式注入。 */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  // 以 = + - @ 开头的内容在表格软件中会被当作公式执行。
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** 导出时间统一使用 ISO 字符串，避免不同地区打开时产生歧义。 */
const iso = value => value === null || value === undefined ? '' : new Date(value).toISOString();

/** 列表、导出与详情共用同一套筛选条件。 */
function filtersFor({ users, kind, query, status }) {
  // FROM、排序和投影只由固定路由选择；搜索值与分页参数一律绑定。
  const source = users ? 'users AS item' : 'devices AS item LEFT JOIN users AS owner ON item.user_id = owner.id';
  const filters = [];
  const values = [];
  if (!users) filters.push(kind === 'anonymous' ? 'item.user_id IS NULL' : 'item.user_id IS NOT NULL');
  if (status !== 'all') filters.push(status === 'enabled' ? 'item.disabled_at IS NULL' : 'item.disabled_at IS NOT NULL');
  if (query) {
    filters.push(users
      ? '(INSTR(item.email, ?) > 0 OR INSTR(item.id, ?) > 0)'
      : '(INSTR(item.id, ?) > 0 OR INSTR(LOWER(item.platform), ?) > 0 OR INSTR(owner.email, ?) > 0)');
    values.push(...Array(users ? 2 : 3).fill(query));
  }
  return { source, where: filters.length ? `WHERE ${filters.join(' AND ')}` : '', values };
}

/** 校验排序参数，返回可直接拼接的 ORDER BY。 */
function orderFor(users, sort, dir) {
  const map = users ? sortable.users : sortable.devices;
  const name = sort || defaultSort[users ? 'users' : 'devices'];
  if (!Object.hasOwn(map, name)) return null;
  const direction = dir === 'asc' ? 'ASC' : dir === 'desc' || !dir ? 'DESC' : null;
  if (!direction) return null;
  // 空值始终排在最后，再按 id 稳定排序，避免同值行在翻页时跳动。
  return `ORDER BY ${map[name]} ${direction} NULLS LAST, item.id DESC`;
}

/** 概览、列表和详情共用的日期格式化口径由前端负责，服务端统一返回时间戳。 */
function parseQuery(url) {
  const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const status = url.searchParams.get('status') ?? 'all';
  const kind = url.searchParams.get('kind') ?? 'registered';
  const page = Number(url.searchParams.get('page') ?? 1);
  const sort = url.searchParams.get('sort') ?? '';
  const dir = url.searchParams.get('dir') ?? '';
  return { query, status, kind, page, sort, dir };
}

function validFilters({ query, status, kind, page }) {
  return query.length <= 254 && ['all', 'enabled', 'disabled'].includes(status)
    && ['registered', 'anonymous'].includes(kind) && Number.isInteger(page) && page >= 1 && page <= 1000000;
}

/** 审计写入与停用操作分开执行；写入失败不回滚已经完成的停用，但会记录错误。 */
function auditStatement(db, actor, action, targetType, targetId, label, reason) {
  return db.prepare(`INSERT INTO admin_audit
    (id, actor_id, actor_email, action, target_type, target_id, target_label, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), actor.id, actor.email, action, targetType, targetId, label ?? null, reason || null, Date.now());
}

/** 尚无管理员时，把第一个进入管理后台的账号提升为管理员。
 *  UPDATE 本身携带「当前没有任何管理员」条件，D1 串行执行写入，
 *  因此并发打开后台时最多只有一个账号认领成功，其余继续按普通账号处理。 */
async function claimFirstAdmin(db, actor) {
  if (actor.is_admin) return true;
  const result = await db.prepare(`UPDATE users SET is_admin = 1
    WHERE id = ? AND disabled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = 1)`).bind(actor.id).run();
  if (!result.meta.changes) return false;
  actor.is_admin = 1;
  return true;
}

export async function admin(request, db, actor, url) {
  // 只在后台会话校验时触发自举；普通 H5 的登录和会话不会授予管理员权限。
  if (!actor.is_admin && request.method === 'GET' && url.pathname === '/api/admin/session') {
    await claimFirstAdmin(db, actor);
  }
  if (!actor.is_admin) return json({ error: '此账号没有管理员权限' }, 403);
  const path = url.pathname;
  if (request.method === 'GET' && path === '/api/admin/session') {
    return json({ id: actor.id, email: actor.email });
  }
  if (request.method === 'GET' && path === '/api/admin/overview') {
    const requestedDays = url.searchParams.get('days') ?? '7';
    if (!['7', '30', '90'].includes(requestedDays)) return json({ error: '注册趋势时间范围不正确' }, 400);
    const days = Number(requestedDays);
    const now = Date.now();
    // 趋势按 UTC+8 自然日分组；新增卡片与所选区间保持一致，活跃卡片固定使用滚动 24 小时。
    const start = Math.floor((now + offset) / day) * day - offset - (days - 1) * day;
    const [counts, trend, activity] = await db.batch([
      db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM users) AS users,
          (SELECT COUNT(*) FROM users WHERE last_seen_at >= ?) AS activeUsers,
          (SELECT COUNT(*) FROM users WHERE created_at >= ?) AS newUsers,
          (SELECT COUNT(*) FROM users WHERE disabled_at IS NOT NULL) AS pausedUsers,
          (SELECT COUNT(*) FROM devices WHERE user_id IS NOT NULL) AS registeredDevices,
          (SELECT COUNT(*) FROM devices WHERE user_id IS NULL) AS anonymousDevices,
          (SELECT COUNT(*) FROM devices WHERE disabled_at IS NOT NULL) AS pausedDevices,
          (SELECT COUNT(*) FROM devices WHERE last_seen_at >= ?) AS activeDevices
      `).bind(now - day, start, now - day),
      db.prepare(`
        SELECT CAST((created_at - ?) / ? AS INTEGER) AS bucket, COUNT(*) AS total
        FROM users WHERE created_at >= ? AND created_at <= ? GROUP BY bucket
      `).bind(start, day, start, now),
      // 活跃明细按设备去重；已关联账号的设备同时计入活跃账号。
      db.prepare(`
        SELECT CAST((a.day - ?) / ? AS INTEGER) AS bucket, COUNT(*) AS devices,
          COUNT(DISTINCT d.user_id) AS users
        FROM device_activity AS a JOIN devices AS d ON d.id = a.device_id
        WHERE a.day >= ? AND a.day <= ? GROUP BY bucket
      `).bind(start, day, start, now),
    ]);
    const signupsByDay = new Map(trend.results.map(row => [row.bucket, row.total]));
    const activityByDay = new Map(activity.results.map(row => [row.bucket, row]));
    const dates = Array.from({ length: days }, (_, index) => start + index * day);
    return json({
      ...counts.results[0], asOf: now, days,
      signups: dates.map((date, index) => ({ date, total: signupsByDay.get(index) ?? 0 })),
      activity: dates.map((date, index) => ({
        date,
        devices: activityByDay.get(index)?.devices ?? 0,
        users: activityByDay.get(index)?.users ?? 0,
      })),
    });
  }

  // 操作日志：可按目标或动作过滤，供回溯和交接。
  if (request.method === 'GET' && path === '/api/admin/audit') {
    const page = Number(url.searchParams.get('page') ?? 1);
    const targetType = url.searchParams.get('targetType') ?? '';
    const targetId = url.searchParams.get('targetId') ?? '';
    const action = url.searchParams.get('action') ?? '';
    if (!Number.isInteger(page) || page < 1 || page > 1000000 ||
      !['', 'user', 'device'].includes(targetType) || !['', 'disable', 'enable'].includes(action) ||
      (targetId && !/^[a-f0-9-]{36}$/.test(targetId))) {
      return json({ error: '日志筛选条件不正确' }, 400);
    }
    const filters = [];
    const values = [];
    if (targetType) { filters.push('target_type = ?'); values.push(targetType); }
    if (targetId) { filters.push('target_id = ?'); values.push(targetId); }
    if (action) { filters.push('action = ?'); values.push(action); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const [count, rows] = await db.batch([
      db.prepare(`SELECT COUNT(*) AS total FROM admin_audit ${where}`).bind(...values),
      db.prepare(`SELECT id, actor_email AS actorEmail, action, target_type AS targetType,
        target_id AS targetId, target_label AS targetLabel, reason, created_at AS createdAt
        FROM admin_audit ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .bind(...values, pageSize, (page - 1) * pageSize),
    ]);
    return json({ items: rows.results, total: count.results[0].total, page, pageSize });
  }

  // 数据清理只由管理员手动触发，先预览再按选定范围删除。
  if (path === '/api/admin/maintenance') {
    if (request.method === 'GET') return json({ counts: await preview(db), asOf: Date.now() });
    if (request.method === 'POST') {
      const body = await request.json().catch(() => null);
      const selected = body?.scopes;
      if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
        selected.some(scope => !cleanupScopes.includes(scope))) {
        return json({ error: '请选择要清理的数据' }, 400);
      }
      return json({ deleted: await cleanup(db, Date.now(), selected), asOf: Date.now() });
    }
    return json({ error: '请求方法不正确' }, 405);
  }

  const match = path.match(/^\/api\/admin\/(users|devices)(?:\/(export|[a-f0-9-]{36}))?$/);
  if (!match) return json({ error: '接口不存在' }, 404);
  const [, resource, id] = match;
  const users = resource === 'users';
  const targetType = users ? 'user' : 'device';

  if (request.method === 'GET' && !id) {
    const params = parseQuery(url);
    if (!validFilters(params)) return json({ error: '列表筛选条件不正确' }, 400);
    const order = orderFor(users, params.sort, params.dir);
    if (!order) return json({ error: '排序条件不正确' }, 400);

    const { source, where, values } = filtersFor({ ...params, users });
    const fields = users
      ? `item.id, item.email, item.is_admin AS isAdmin, item.created_at AS createdAt,
        (SELECT COUNT(*) FROM devices WHERE user_id = item.id) AS deviceCount`
      : 'item.id, item.platform, item.first_seen_at AS firstSeenAt, owner.email AS email, owner.disabled_at AS ownerDisabledAt';
    const [count, rows] = await db.batch([
      db.prepare(`SELECT COUNT(*) AS total FROM ${source} ${where}`).bind(...values),
      db.prepare(`SELECT ${fields}, item.last_seen_at AS lastSeenAt, item.disabled_at AS disabledAt
        FROM ${source} ${where} ${order} LIMIT ? OFFSET ?`)
        .bind(...values, pageSize, (params.page - 1) * pageSize),
    ]);
    return json({
      items: rows.results, total: count.results[0].total, page: params.page, pageSize,
      sort: params.sort || defaultSort[users ? 'users' : 'devices'], dir: params.dir || 'desc', asOf: Date.now(),
    });
  }

  // 导出使用与列表完全相同的筛选和排序，便于把屏幕上的结果原样交给运营或客服。
  if (request.method === 'GET' && id === 'export') {
    const params = parseQuery(url);
    params.page = 1;
    if (!validFilters(params)) return json({ error: '导出筛选条件不正确' }, 400);
    const order = orderFor(users, params.sort, params.dir);
    if (!order) return json({ error: '排序条件不正确' }, 400);
    const { source, where, values } = filtersFor({ ...params, users });
    const total = await db.prepare(`SELECT COUNT(*) AS total FROM ${source} ${where}`).bind(...values).first();
    if (total.total > exportLimit) return json({ error: `导出结果超过 ${exportLimit} 条，请先缩小筛选范围` }, 400);

    const fields = users
      ? `item.id, item.email, item.is_admin, item.created_at, item.last_seen_at, item.disabled_at,
        (SELECT COUNT(*) FROM devices WHERE user_id = item.id) AS deviceCount`
      : 'item.id, item.platform, owner.email AS owner_email, item.first_seen_at, item.last_seen_at, item.disabled_at, owner.disabled_at AS owner_disabled_at';
    const rows = await db.prepare(`SELECT ${fields} FROM ${source} ${where} ${order} LIMIT ?`)
      .bind(...values, exportLimit).all();
    const header = users
      ? ['账号ID', '邮箱', '管理员', '注册时间', '最近活跃', '暂停时间', '关联设备数']
      : ['设备ID', '平台', '关联邮箱', '首次访问', '最近活跃', '暂停时间', '账号暂停时间'];
    const body = rows.results.map(row => users
      ? [row.id, row.email, row.is_admin ? '是' : '否', iso(row.created_at), iso(row.last_seen_at), iso(row.disabled_at), row.deviceCount]
      : [row.id, row.platform, row.owner_email, iso(row.first_seen_at), iso(row.last_seen_at), iso(row.disabled_at), iso(row.owner_disabled_at)]);
    const csv = '\uFEFF' + [header, ...body].map(line => line.map(csvCell).join(',')).join('\r\n');
    return new Response(csv, { headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="feedie-${resource}-${new Date().toISOString().slice(0, 10)}.csv"`,
    } });
  }

  // 详情：用户展示名下设备与同步版本，设备展示最近活跃日和归属账号。
  if (request.method === 'GET' && id) {
    const audits = db.prepare(`SELECT id, actor_email AS actorEmail, action, target_type AS targetType,
      target_id AS targetId, target_label AS targetLabel, reason, created_at AS createdAt
      FROM admin_audit WHERE target_type = ? AND target_id = ? ORDER BY created_at DESC LIMIT 20`)
      .bind(targetType, id);
    if (users) {
      const item = await db.prepare(`SELECT id, email, is_admin AS isAdmin, created_at AS createdAt,
        last_seen_at AS lastSeenAt, disabled_at AS disabledAt FROM users WHERE id = ?`).bind(id).first();
      if (!item) return json({ error: '账号不存在' }, 404);
      const [devices, history, snapshot] = await db.batch([
        db.prepare(`SELECT id, platform, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, disabled_at AS disabledAt
          FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC LIMIT 50`).bind(id),
        audits,
        db.prepare('SELECT revision FROM snapshots WHERE user_id = ?').bind(id),
      ]);
      return json({ type: 'user', item, devices: devices.results, audits: history.results, revision: snapshot.results[0]?.revision ?? null });
    }
    const item = await db.prepare(`SELECT item.id, item.platform, item.first_seen_at AS firstSeenAt,
      item.last_seen_at AS lastSeenAt, item.disabled_at AS disabledAt, owner.email, owner.is_admin AS ownerIsAdmin,
      owner.disabled_at AS ownerDisabledAt
      FROM devices AS item LEFT JOIN users AS owner ON item.user_id = owner.id WHERE item.id = ?`).bind(id).first();
    if (!item) return json({ error: '设备不存在' }, 404);
    const [activity, history] = await db.batch([
      db.prepare('SELECT day FROM device_activity WHERE device_id = ? AND day >= ? ORDER BY day DESC LIMIT 60')
        .bind(id, Math.floor((Date.now() + offset) / day) * day - offset - 30 * day),
      audits,
    ]);
    return json({ type: 'device', item, activity: activity.results, audits: history.results });
  }

  if (request.method === 'PATCH' && id) {
    const body = await request.json().catch(() => null);
    if (typeof body?.disabled !== 'boolean') return json({ error: '请选择暂停或恢复' }, 400);
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length > 200) return json({ error: '操作原因不能超过 200 个字符' }, 400);

    const target = await db.prepare(users
      ? 'SELECT is_admin, email FROM users WHERE id = ?'
      : 'SELECT id, platform FROM devices WHERE id = ?').bind(id).first();
    if (!target) return json({ error: users ? '账号不存在' : '设备不存在' }, 404);
    if (users ? target.is_admin : id === actor.device_id) {
      return json({ error: users ? '管理员账号需通过运维渠道管理' : '无法暂停当前管理会话使用的设备' }, 409);
    }

    // 停用和撤销会话一起生效；恢复只允许重新登录，不会恢复旧令牌。
    const guard = users ? 'AND is_admin = 0' : '';
    const owner = users ? 'user_id' : 'device_id';
    const statements = [db.prepare(`UPDATE ${resource} SET disabled_at = ${body.disabled ? 'COALESCE(disabled_at, ?)' : '?'}
      WHERE id = ? ${guard}`).bind(body.disabled ? Date.now() : null, id)];
    if (body.disabled) statements.push(db.prepare(`DELETE FROM sessions WHERE ${owner} = ?
      AND EXISTS (SELECT 1 FROM ${resource} WHERE id = ? AND disabled_at IS NOT NULL ${guard})`).bind(id, id));
    const [updated] = await db.batch(statements);
    if (!updated.meta.changes) return json({ error: '目标权限已变更，请刷新后重试' }, 409);

    // 审计写入放在状态变更之后，确保日志只对应真实发生的操作。
    // 审计失败不回滚已完成的停用，避免界面收到 500 却实际已生效。
    try {
      await auditStatement(db, actor, body.disabled ? 'disable' : 'enable', targetType, id,
        users ? target.email : target.platform, reason).run();
    } catch (error) { console.error('admin audit failed', error); }
    return json({ disabled: body.disabled });
  }
  return json({ error: '请求方法不正确' }, 405);
}
