-- 管理员由数据库运维授予。现有账号全部保留并默认可用。
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1));
ALTER TABLE users ADD COLUMN disabled_at INTEGER;
ALTER TABLE users ADD COLUMN last_seen_at INTEGER;
CREATE INDEX users_created_at ON users(created_at);
CREATE INDEX users_last_seen_at ON users(last_seen_at);

-- 一个安装对应一个浏览器实例。登录后保留最近一次关联账号，退出登录不会重新计为匿名。
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  platform TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  disabled_at INTEGER
);
CREATE INDEX devices_user_id ON devices(user_id);
CREATE INDEX devices_last_seen_at ON devices(last_seen_at);

-- 历史会话可继续使用，并在浏览器首次上报时关联；新会话优先沿用已存在的设备。
ALTER TABLE sessions ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE CASCADE;
CREATE INDEX sessions_device_id ON sessions(device_id);
