const encoder = new TextEncoder();

// 同源 Cookie 使用随机令牌；D1 中只保存 SHA-256 摘要。
export const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export const digest = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
export const random = bytes => hex(crypto.getRandomValues(new Uint8Array(bytes)));

// 两种身份 Cookie 都要求固定长度的随机令牌；名称只由服务端调用方指定。
export function readToken(request, name) {
  return request.headers.get('Cookie')?.match(new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]{64})(?:;|$)`))?.[1];
}

// API 数据含账号或设备信息，禁止浏览器和边缘缓存。
export function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}
