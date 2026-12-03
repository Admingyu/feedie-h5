const day = 86400000;
const offset = 8 * 60 * 60 * 1000;

/** 可单独选择的清理范围；顺序与执行顺序一致。 */
export const cleanupScopes = ['activity', 'sessions', 'attempts', 'devices'];

const dayStart = now => Math.floor((now + offset) / day) * day - offset;

function conditions(now) {
  return {
    anonymousBefore: now - 180 * day,
    activityBefore: dayStart(now) - 400 * day,
    attemptWindow: Math.floor(now / 900000) - 96,
  };
}

/** 只统计将要被删除的行，供后台确认前展示。 */
export async function preview(db, now = Date.now()) {
  const { anonymousBefore, activityBefore, attemptWindow } = conditions(now);
  const [activity, sessions, attempts, devices] = await db.batch([
    db.prepare('SELECT COUNT(*) AS total FROM device_activity WHERE day < ?').bind(activityBefore),
    db.prepare('SELECT COUNT(*) AS total FROM sessions WHERE expires_at < ?').bind(now),
    db.prepare('SELECT COUNT(*) AS total FROM auth_attempts WHERE window < ?').bind(attemptWindow),
    // 仍有有效会话或已被暂停的匿名设备不在清理范围内。
    db.prepare(`SELECT COUNT(*) AS total FROM devices WHERE user_id IS NULL AND disabled_at IS NULL AND last_seen_at < ?
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.device_id = devices.id AND sessions.expires_at > ?)`)
      .bind(anonymousBefore, now),
  ]);
  return {
    activityDays: activity.results[0].total,
    sessions: sessions.results[0].total,
    authAttempts: attempts.results[0].total,
    anonymousDevices: devices.results[0].total,
  };
}

/** 按选定范围清理旧数据；未选中的范围返回 0 且不执行删除。 */
export async function cleanup(db, now = Date.now(), selected = cleanupScopes) {
  const { anonymousBefore, activityBefore, attemptWindow } = conditions(now);
  const deleted = { activityDays: 0, sessions: 0, authAttempts: 0, anonymousDevices: 0 };
  const statements = [];
  const keys = [];

  // 活跃明细先删，再删设备，避免级联删除让统计值比预览少。
  if (selected.includes('activity')) {
    statements.push(db.prepare('DELETE FROM device_activity WHERE day < ?').bind(activityBefore));
    keys.push('activityDays');
  }
  if (selected.includes('sessions')) {
    statements.push(db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now));
    keys.push('sessions');
  }
  if (selected.includes('attempts')) {
    statements.push(db.prepare('DELETE FROM auth_attempts WHERE window < ?').bind(attemptWindow));
    keys.push('authAttempts');
  }
  if (selected.includes('devices')) {
    statements.push(db.prepare(`DELETE FROM devices WHERE user_id IS NULL AND disabled_at IS NULL AND last_seen_at < ?
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.device_id = devices.id AND sessions.expires_at > ?)`)
      .bind(anonymousBefore, now));
    keys.push('anonymousDevices');
  }

  if (!statements.length) return deleted;
  const results = await db.batch(statements);
  keys.forEach((key, index) => { deleted[key] = results[index].meta.changes; });
  return deleted;
}
