-- 管理后台的每次暂停或恢复都保留操作人、时间和原因，供事后追溯。
CREATE TABLE admin_audit (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('disable', 'enable')),
  target_type TEXT NOT NULL CHECK (target_type IN ('user', 'device')),
  target_id TEXT NOT NULL,
  target_label TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX admin_audit_created_at ON admin_audit(created_at);
CREATE INDEX admin_audit_target ON admin_audit(target_type, target_id, created_at);

-- 每个设备每个自然日最多一条活跃记录，用于概览的活跃趋势。
-- day 保存该自然日 00:00（UTC+8）对应的 UTC 时间戳，与注册趋势的分桶保持一致。
CREATE TABLE device_activity (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  PRIMARY KEY (device_id, day)
);
CREATE INDEX device_activity_day ON device_activity(day);

-- 已有设备回填最近一次活跃日，避免上线后趋势面板全空。
INSERT OR IGNORE INTO device_activity (device_id, day)
  SELECT id, CAST((last_seen_at + 28800000) / 86400000 AS INTEGER) * 86400000 - 28800000 FROM devices;
