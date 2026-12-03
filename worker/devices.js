import { digest, json, random } from './http.js';

// 用服务端看到的 User-Agent 提取平台类别，设备表不保存完整字符串。
function platform(request) {
  const agent = request.headers.get('User-Agent') || '';
  if (/Android/i.test(agent)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(agent)) return 'iOS';
  if (/Windows/i.test(agent)) return 'Windows';
  if (/Macintosh|Mac OS/i.test(agent)) return 'macOS';
  if (/Linux/i.test(agent)) return 'Linux';
  return '其他';
}

const day = 86400000;
const offset = 8 * 60 * 60 * 1000;
// 与概览一致，按 UTC+8 自然日归并活跃记录。
const activityDay = now => Math.floor((now + offset) / day) * day - offset;

// 匿名访问只登记安装；登录时用已验证的会话关联设备，不信任客户端传入账号。
export async function recordPresence(request, db, tokenHash, user, allowNewDevice) {
  const now = Date.now();
  const today = activityDay(now);
  // 顺带判断当天是否已记录活跃，避免每次心跳都尝试写入同一行。
  let device = tokenHash && await db.prepare(
    `SELECT id, user_id, last_seen_at, disabled_at,
      EXISTS(SELECT 1 FROM device_activity WHERE device_id = devices.id AND day = ?) AS activeToday
     FROM devices WHERE token_hash = ?`,
  ).bind(today, tokenHash).first();
  if (device?.disabled_at != null) return json({ error: '此浏览器的云端访问已暂停' }, 403);

  let cookie;
  const lastWrite = now - 120000;
  const statements = [];
  if (!device) {
    if (!await allowNewDevice()) return json({ error: '设备登记过于频繁，请稍后再试' }, 429);
    const token = random(32);
    device = { id: crypto.randomUUID(), activeToday: 0 };
    statements.push(db.prepare(
      'INSERT INTO devices (id, token_hash, platform, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(device.id, await digest(token), platform(request), now, now));
    cookie = `feedie_device=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`;
  }

  // 每天第一次上报时写入活跃行；唯一主键保证重复心跳不会重复计费。
  if (!device.activeToday) {
    statements.push(db.prepare(
      'INSERT OR IGNORE INTO device_activity (device_id, day) VALUES (?, ?)',
    ).bind(device.id, today));
  }

  // 与撤销会话共用 D1 写事务，旧请求不能在停用之后重新建立设备关联。
  if (user && user.device_id == null) {
    statements.push(db.prepare(`
      UPDATE sessions SET device_id = ? WHERE token_hash = ? AND device_id IS NULL AND expires_at > ?
        AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND disabled_at IS NULL)
    `).bind(device.id, user.token_hash, now, device.id));
  }
  if ((!cookie && device.last_seen_at <= lastWrite) || (user && device.user_id !== user.id)) {
    statements.push(db.prepare(`
      UPDATE devices SET user_id = COALESCE((SELECT user_id FROM sessions
        WHERE token_hash = ? AND device_id = devices.id AND expires_at > ?), user_id),
        last_seen_at = MAX(last_seen_at, ?)
      WHERE id = ? AND disabled_at IS NULL
    `).bind(user?.token_hash ?? null, now, now, device.id));
  }
  if (user && (user.last_seen_at == null || user.last_seen_at <= lastWrite)) {
    statements.push(db.prepare(`
      UPDATE users SET last_seen_at = ? WHERE id = ? AND disabled_at IS NULL
        AND (last_seen_at IS NULL OR last_seen_at <= ?)
        AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = ? AND device_id = ? AND expires_at > ?)
    `).bind(now, user.id, lastWrite, user.token_hash, device.id, now));
  }
  if (statements.length) await db.batch(statements);
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store', ...(cookie && { 'Set-Cookie': cookie }) } });
}
