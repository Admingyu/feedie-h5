import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ArrowDownIcon, ArrowUpIcon, BarChartIcon, CaretSortIcon, ChevronLeftIcon, ChevronRightIcon, Cross2Icon, DashboardIcon, DesktopIcon, DownloadIcon, EnterIcon, ExitIcon, FileTextIcon, LaptopIcon, MagnifyingGlassIcon, PersonIcon, ReloadIcon } from "@radix-ui/react-icons";
import { ApiError, request } from "./sync";
import "./admin.css";

/** 管理后台的导航项，哈希用于刷新及浏览器前进后退。 */
const navigation = {
  overview: { title: "数据概览", icon: DashboardIcon, description: "查看 Feedie 的账号增长与设备活跃情况。" },
  users: { title: "用户管理", icon: PersonIcon, description: "查找注册账号，查看最近活跃和设备关联，管理登录权限。" },
  devices: { title: "设备管理", icon: DesktopIcon, description: "管理曾在 Feedie 登录的浏览器设备。" },
  anonymous: { title: "匿名设备", icon: LaptopIcon, description: "查看尚未关联账号的浏览器实例。每个实例单独计数。" },
  audit: { title: "操作日志", icon: FileTextIcon, description: "追溯暂停与恢复操作，包含操作人、时间和原因。" },
};
/** 导航哈希只使用定义过的五个页面键。 */
type View = keyof typeof navigation;
/** 三个列表页共享筛选、排序和分页逻辑。 */
type ListView = "users" | "devices" | "anonymous";
type Dir = "asc" | "desc";
/** 后台身份；普通登录会话返回 403。 */
type Admin = { id: string; email: string };
/** 数据库按 UTC+8 聚合注册和活跃趋势，卡片中的活跃数使用滚动 24 小时窗口。 */
type Overview = {
  asOf: number; days: number; users: number; activeUsers: number; newUsers: number;
  pausedUsers: number; registeredDevices: number; anonymousDevices: number;
  pausedDevices: number; activeDevices: number;
  signups: { date: number; total: number }[];
  activity: { date: number; users: number; devices: number }[];
};
/** 用户和浏览器列表共享最近访问、暂停状态以及分页契约。 */
type ManagedItem = { id: string; lastSeenAt: number | null; disabledAt: number | null };
type UserRow = ManagedItem & { email: string; isAdmin: number; createdAt: number; deviceCount: number };
type DeviceRow = ManagedItem & { platform: string; email: string | null; firstSeenAt: number; ownerDisabledAt: number | null };
type DeviceBrief = { id: string; platform: string; firstSeenAt: number; lastSeenAt: number | null; disabledAt: number | null };
type Page = { items: (UserRow | DeviceRow)[]; total: number; page: number; pageSize: number; sort: string; dir: Dir; asOf: number };
/** 审计记录用于目标详情和独立日志页。 */
type AuditRow = {
  id: string; actorEmail: string; action: "disable" | "enable";
  targetType: "user" | "device"; targetId: string; targetLabel: string | null;
  reason: string | null; createdAt: number;
};
type AuditPage = { items: AuditRow[]; total: number; page: number; pageSize: number };
/** 手动清理的统计口径，字段与服务端返回一致。 */
type MaintenanceCounts = { activityDays: number; sessions: number; authAttempts: number; anonymousDevices: number };
type ScopeKey = "devices" | "sessions" | "activity" | "attempts";
type UserDetail = {
  type: "user"; revision: number | null; audits: AuditRow[]; devices: DeviceBrief[];
  item: { id: string; email: string; isAdmin: number; createdAt: number; lastSeenAt: number | null; disabledAt: number | null };
};
type DeviceDetail = {
  type: "device"; audits: AuditRow[]; activity: { day: number }[];
  item: DeviceBrief & { email: string | null; ownerIsAdmin: number | null; ownerDisabledAt: number | null };
};
type Detail = UserDetail | DeviceDetail;
/** 页面请求失败后由外层识别失效的后台权限。 */
type ReportAuthError = (error: unknown) => void;
/** 登录守卫的互斥状态，业务表格只在身份验证后挂载。 */
type Access = "loading" | "login" | "forbidden" | "error" | Admin;

const dateTime = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" });
const shortDay = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric" });
const number = new Intl.NumberFormat("zh-CN");
/** 注册趋势按含当天的中国标准时间自然日查询。 */
const trendRanges = [7, 30, 90];
/** 数据清理的范围、说明和对应统计字段。 */
const maintenanceScopes: { key: ScopeKey; label: string; detail: string; field: keyof MaintenanceCounts; unit: string }[] = [
  { key: "devices", label: "长期未回访的匿名设备", detail: "180 天未回访、无有效会话且未暂停", field: "anonymousDevices", unit: "台" },
  { key: "sessions", label: "过期的登录会话", detail: "登录令牌已超过 30 天有效期", field: "sessions", unit: "条" },
  { key: "activity", label: "旧的每日活跃明细", detail: "400 天以前，概览最多查询 90 天", field: "activityDays", unit: "行" },
  { key: "attempts", label: "旧的登录限流记录", detail: "超过 1 天的限流窗口", field: "authAttempts", unit: "条" },
];
/** 每个列表页只接受服务端白名单中的排序列。 */
const listConfig: Record<ListView, { endpoint: string; defaultSort: string; sortable: readonly string[] }> = {
  users: { endpoint: "/api/admin/users", defaultSort: "createdAt", sortable: ["email", "role", "deviceCount", "createdAt", "lastSeenAt", "status"] },
  devices: { endpoint: "/api/admin/devices", defaultSort: "lastSeenAt", sortable: ["platform", "email", "firstSeenAt", "lastSeenAt", "status"] },
  anonymous: { endpoint: "/api/admin/devices", defaultSort: "lastSeenAt", sortable: ["platform", "firstSeenAt", "lastSeenAt", "status"] },
};
type Criteria = { query: string; status: string; page: number; sort: string; dir: Dir };

/** 解析 `#view?q=...` 形式的哈希，非法页面回落到概览。 */
function parseRoute(): { view: View; params: URLSearchParams } {
  const [name, search = ""] = window.location.hash.slice(1).split("?");
  const view = Object.hasOwn(navigation, name) ? name as View : "overview";
  return { view, params: new URLSearchParams(search) };
}

/** 从哈希恢复筛选、排序和页码，非法值回落到默认值。 */
function initialCriteria(view: ListView): Criteria {
  const { params } = parseRoute();
  const config = listConfig[view];
  const status = params.get("status");
  const page = Number(params.get("page") ?? 1);
  const sort = params.get("sort") ?? "";
  return {
    query: (params.get("q") ?? "").slice(0, 254),
    status: status === "enabled" || status === "disabled" ? status : "all",
    page: Number.isInteger(page) && page > 0 && page <= 1000000 ? page : 1,
    sort: config.sortable.includes(sort) ? sort : config.defaultSort,
    dir: params.get("dir") === "asc" ? "asc" : "desc",
  };
}

/** 登录、无权限和连接失败时显示相应操作。 */
function AdminAccess({ access, message, busy, onLogin, onLogout, onRetry }: {
  access: Exclude<Access, Admin>; message: string; busy: boolean;
  onLogin: (email: string, password: string) => void; onLogout: () => void; onRetry: () => void;
}) {
  /** 复用 H5 的邮箱密码登录，登录后再向服务端确认管理员身份。 */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    onLogin(String(fields.get("email")), String(fields.get("password")));
  }

  return <main className="access">
    <section className="access-card">
      <div className="brand-mark" aria-hidden="true"><DashboardIcon /></div>
      <h1>Feedie 管理后台</h1>
      {access === "loading" && <p role="status">正在验证管理员会话…</p>}
      {access === "forbidden" && <><p>当前账号没有管理员权限。</p><button className="primary" disabled={busy} onClick={onLogout}>退出并切换账号</button></>}
      {access === "error" && <button className="primary" onClick={onRetry}>重试连接</button>}
      {access === "login" && <form onSubmit={submit}>
        <label>邮箱<input name="email" type="email" required autoComplete="username" /></label>
        <label>密码<input name="password" type="password" required minLength={8} maxLength={128} autoComplete="current-password" /></label>
        <button type="submit" className="primary" disabled={busy}><EnterIcon />{busy ? "正在登录…" : "登录后台"}</button>
      </form>}
      {message && <p className="error" role="alert">{message}</p>}
      <a className="return-link" href="/">返回 Feedie <ChevronRightIcon /></a>
    </section>
  </main>;
}

/** 可排序表头：当前列显示方向，未排序列显示中性图标。 */
function SortHeader({ label, sortKey, criteria, onSort }: {
  label: string; sortKey: string; criteria: Criteria; onSort: (key: string) => void;
}) {
  const active = criteria.sort === sortKey;
  return <th scope="col" aria-sort={active ? criteria.dir === "asc" ? "ascending" : "descending" : "none"}>
    <button type="button" className={`sort-button${active ? " active" : ""}`} onClick={() => onSort(sortKey)}>
      {label}
      {active ? criteria.dir === "asc" ? <ArrowUpIcon aria-hidden="true" /> : <ArrowDownIcon aria-hidden="true" />
        : <CaretSortIcon aria-hidden="true" className="sort-idle" />}
    </button>
  </th>;
}

/** 概览按所选区间对齐新增与活跃口径，并允许切换趋势指标。 */
function Dashboard({ refresh, onAuthError }: { refresh: number; onAuthError: ReportAuthError }) {
  const [days, setDays] = useState(trendRanges[0]);
  const [metric, setMetric] = useState<"signups" | "users" | "devices">("signups");
  const [data, setData] = useState<Overview>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    void request<Overview>(`/api/admin/overview?days=${days}`).then(result => {
      if (!current) return;
      setData(result);
      setLoading(false);
    }).catch(error => {
      if (!current) return;
      onAuthError(error);
      setError(error instanceof Error ? error.message : "无法加载统计");
      setLoading(false);
    });
    return () => { current = false; };
  }, [days, refresh, tick, onAuthError]);

  /** 页面可见时每分钟静默刷新，数据过期无需手动点击。 */
  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") setTick(value => value + 1); }, 60000);
    return () => window.clearInterval(timer);
  }, []);

  const ready = data?.days === days;
  const series = useMemo(() => {
    if (!data) return [];
    if (metric === "signups") return data.signups.map(item => item.total);
    return data.activity.map(item => item[metric]);
  }, [data, metric]);
  const seriesLabel = metric === "signups" ? "注册账号" : metric === "users" ? "活跃账号" : "活跃设备";
  const total = series.reduce((sum, value) => sum + value, 0);
  const average = series.length ? total / series.length : 0;
  const denseTrend = days > 7;
  // 较长区间保留每日数据，只减少横轴刻度密度，确保首尾日期在窄屏上可读。
  const ticks = new Set(Array.from({ length: 5 }, (_, index) => Math.round(index * (days - 1) / 4)));
  const maxValue = Math.max(1, ...series);
  const deviceTotal = data ? data.registeredDevices + data.anonymousDevices : 0;
  const registeredShare = deviceTotal && data ? data.registeredDevices / deviceTotal * 100 : 0;

  type MetricCard = { label: string; value: number | null; note: string; icon: typeof PersonIcon; destination?: View };
  const metrics: MetricCard[] = data ? [
    { label: "注册账号", value: data.users, note: "累计注册", icon: PersonIcon },
    { label: "活跃账号", value: data.activeUsers, note: "近 24 小时访问 H5", icon: PersonIcon },
    { label: "新增账号", value: ready ? data.newUsers : null, note: `近 ${days} 天`, icon: BarChartIcon },
    { label: "已关联设备", value: data.registeredDevices, note: "曾登录账号的浏览器", icon: DesktopIcon, destination: "devices" as View },
    { label: "匿名设备", value: data.anonymousDevices, note: "尚未关联账号的浏览器", icon: LaptopIcon, destination: "anonymous" as View },
    { label: "活跃设备", value: data.activeDevices, note: "近 24 小时访问 H5", icon: DesktopIcon },
  ] : [];

  return <>
    {error && <p className="notice error" role="alert">{error}</p>}
    {data ? <>
      <section className="metrics" aria-label="运营指标" aria-busy={loading}>
        {metrics.map(({ label, value, note, icon: Icon, destination }) => <article className="metric" key={label}>
          <div className="metric-heading"><span>{label}</span><Icon aria-hidden="true" /></div>
          <strong>{value === null ? "—" : number.format(value)}</strong>
          <div className="metric-note">{note}{destination && <a href={`#${destination}`} aria-label={`查看${label}`}><ChevronRightIcon /></a>}</div>
        </article>)}
      </section>
      <div className="dashboard-panels">
        <section className="panel trend">
          <header className="trend-heading">
            <div><h2>{seriesLabel}趋势</h2><p>按自然日 · 中国标准时间</p></div>
            <select className="trend-range" aria-label="趋势时间范围" value={days} onChange={event => setDays(Number(event.currentTarget.value))}>
              {trendRanges.map(range => <option value={range} key={range}>近 {range} 天</option>)}
            </select>
          </header>
          <div className="metric-switch" role="group" aria-label="趋势指标">
            {([["signups", "注册"], ["users", "活跃账号"], ["devices", "活跃设备"]] as const).map(([value, label]) =>
              <button key={value} type="button" className={metric === value ? "active" : ""} aria-pressed={metric === value} onClick={() => setMetric(value)}>{label}</button>)}
          </div>
          {!ready ? <p className="trend-message" role="status">正在加载趋势…</p>
            : <ol className={`trend-chart${denseTrend ? " dense" : ""}`} aria-label={`近 ${days} 天每日${seriesLabel}数`}>
              {series.map((value, index) => {
                const date = shortDay.format(data.activity[index].date);
                const label = `${date}，${seriesLabel} ${number.format(value)}`;
                return <li key={index} aria-label={label} title={label}>
                  <div className="chart-column"><div className={`chart-bar${metric === "signups" ? "" : " activity"}`} style={{ height: `${value / maxValue * 79}%` }}>{!denseTrend && <span>{number.format(value)}</span>}</div></div>
                  {(!denseTrend || ticks.has(index)) && <span className="chart-day">{date}</span>}
                </li>;
              })}
            </ol>}
          {ready && <p className="trend-summary">{metric === "signups" ? "区间新增" : "区间日均"} <strong>{metric === "signups" ? number.format(total) : average.toFixed(1)}</strong>{metric === "signups" ? " 个账号" : ` 个${metric === "users" ? "账号" : "设备"}`}</p>}
        </section>
        <section className="panel breakdown">
          <header><h2>设备构成</h2><p>按浏览器实例统计</p></header>
          <p className="device-total"><strong>{number.format(deviceTotal)}</strong> 台设备</p>
          <div className="composition" aria-hidden="true">
            {deviceTotal > 0 && <span style={{ width: `${registeredShare}%` }} />}
          </div>
          <dl><div><dt>已关联设备</dt><dd>{number.format(data.registeredDevices)}</dd></div>
            <div><dt>匿名设备</dt><dd>{number.format(data.anonymousDevices)}</dd></div></dl>
          <p className="breakdown-note">当前暂停：{number.format(data.pausedUsers)} 个账号 · {number.format(data.pausedDevices)} 台设备</p>
        </section>
      </div>
      <p className="updated">数据截至 {dateTime.format(data.asOf)} · 每 60 秒自动刷新</p>
    </> : <p className={error ? "notice error" : "notice"} role={error ? "alert" : "status"}>{error || "正在加载统计…"}</p>}
  </>;
}

/** 暂停前说明会话和本机数据的影响；错误保留在对话框内，避免丢失操作上下文。 */
function StatusDialog({ item, label, deviceCount, users, busy, error, close, save }: {
  item: ManagedItem; label: string; deviceCount: number | null; users: boolean; busy: boolean; error: string;
  close: () => void; save: (reason: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [reason, setReason] = useState("");
  // showModal 会聚焦第一个可交互元素；主动把焦点放到取消上，避免误输入原因。
  useEffect(() => { dialog.current?.showModal(); cancel.current?.focus(); }, []);
  const noun = users ? "账号" : "设备";
  const restoring = item.disabledAt !== null;
  const action = restoring ? "恢复" : "暂停";
  return <dialog ref={dialog} aria-labelledby="status-title" aria-describedby="status-desc"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id="status-title">{action}{noun}</h2>
    <p id="status-desc">
      {restoring
        ? `恢复后该${noun}可重新登录和访问云端服务；被撤销的旧登录会话不会恢复，需要重新登录。`
        : <>暂停后该{noun}的现有登录会话会立即退出，本机喂养记录仍可使用。{deviceCount !== null && deviceCount > 0 ? `该账号当前关联 ${deviceCount} 台设备。` : ""}</>}
    </p>
    <p className="dialog-target">{label}</p>
    {!restoring && <label className="dialog-field">操作原因（可选）
      <textarea value={reason} maxLength={200} rows={2} placeholder="例如：异常请求、客服要求停用" onChange={event => setReason(event.currentTarget.value)} />
      <span className="field-hint">{reason.length} / 200</span>
    </label>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-actions"><button ref={cancel} className="secondary" disabled={busy} onClick={close}>取消</button>
      <button className={restoring ? "primary" : "danger"} disabled={busy} onClick={() => save(reason)}>{busy ? "正在保存…" : action}</button></div>
  </dialog>;
}

/** 用户或设备详情：关联关系、同步版本和最近操作统一展示。 */
function DetailDialog({ type, id, close, onAuthError }: {
  type: "user" | "device"; id: string; close: () => void; onAuthError: ReportAuthError;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState("");
  useEffect(() => {
    dialog.current?.showModal();
    let current = true;
    void request<Detail>(`/api/admin/${type === "user" ? "users" : "devices"}/${id}`).then(result => {
      if (current) setDetail(result);
    }).catch(error => {
      if (!current) return;
      onAuthError(error);
      setError(error instanceof Error ? error.message : "无法加载详情");
    });
    return () => { current = false; };
  }, [type, id, onAuthError]);
  const audits = detail?.audits ?? [];

  return <dialog ref={dialog} className="detail-dialog" aria-labelledby="detail-title" onCancel={event => { event.preventDefault(); close(); }}>
    <header className="detail-header">
      <div><h2 id="detail-title">{detail ? detail.type === "user" ? "账号详情" : "设备详情" : "正在加载…"}</h2>
        {detail && <p className="detail-key">{detail.type === "user" ? detail.item.email : detail.item.id}</p>}</div>
      <button className="secondary icon-button" aria-label="关闭详情" onClick={close}><Cross2Icon /></button>
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    {detail ? <>
      <dl className="detail-meta">
        {detail.type === "user" ? <>
          <div><dt>账号 ID</dt><dd>{detail.item.id}</dd></div>
          <div><dt>角色</dt><dd>{detail.item.isAdmin ? "管理员" : "普通用户"}</dd></div>
          <div><dt>注册时间</dt><dd>{dateTime.format(detail.item.createdAt)}</dd></div>
          <div><dt>最近活跃</dt><dd>{detail.item.lastSeenAt === null ? "—" : dateTime.format(detail.item.lastSeenAt)}</dd></div>
          <div><dt>同步版本</dt><dd>{detail.revision === null ? "尚未同步" : `r${detail.revision}`}</dd></div>
          <div><dt>状态</dt><dd><span className={`badge ${detail.item.disabledAt ? "paused" : ""}`}>{detail.item.disabledAt ? "已暂停" : "可用"}</span></dd></div>
        </> : <>
          <div><dt>设备 ID</dt><dd>{detail.item.id}</dd></div>
          <div><dt>平台</dt><dd>{detail.item.platform}</dd></div>
          <div><dt>关联账号</dt><dd>{detail.item.email ?? "匿名设备"}</dd></div>
          <div><dt>首次访问</dt><dd>{dateTime.format(detail.item.firstSeenAt)}</dd></div>
          <div><dt>最近活跃</dt><dd>{detail.item.lastSeenAt === null ? "—" : dateTime.format(detail.item.lastSeenAt)}</dd></div>
          <div><dt>状态</dt><dd><span className={`badge ${detail.item.disabledAt ? "paused" : ""}`}>{detail.item.disabledAt ? "已暂停" : "可用"}</span>
            {detail.item.ownerDisabledAt ? <span className="badge paused">账号已暂停</span> : null}</dd></div>
          <div><dt>近 30 天活跃</dt><dd>{detail.activity.length} 天</dd></div>
        </>}
      </dl>
      {detail.type === "user" && <section className="detail-section">
        <h3>关联设备 <span className="count">{detail.devices.length}</span></h3>
        {detail.devices.length ? <ul className="detail-list">
          {detail.devices.map(device => <li key={device.id}>
            <div><strong>{device.platform}</strong><span className="row-id">{device.id}</span></div>
            <span>{device.lastSeenAt === null ? "—" : dateTime.format(device.lastSeenAt)}</span>
            <span className={`badge ${device.disabledAt ? "paused" : ""}`}>{device.disabledAt ? "已暂停" : "可用"}</span>
          </li>)}
        </ul> : <p className="detail-empty">该账号还没有关联设备。</p>}
      </section>}
      <section className="detail-section">
        <h3>最近操作 <span className="count">{audits.length}</span></h3>
        {audits.length ? <ul className="audit-list">
          {audits.map(row => <li key={row.id}>
            <div><strong>{row.action === "disable" ? "暂停" : "恢复"}</strong><span>{row.actorEmail}</span></div>
            <time dateTime={new Date(row.createdAt).toISOString()}>{dateTime.format(row.createdAt)}</time>
            {row.reason && <p>原因：{row.reason}</p>}
          </li>)}
        </ul> : <p className="detail-empty">暂无操作记录。</p>}
      </section>
    </> : !error && <p className="detail-empty" role="status">正在加载详情…</p>}
  </dialog>;
}

/** 用户、已关联设备、匿名设备共用筛选、排序、分页和状态操作。 */
function Management({ view, refresh, onAuthError }: { view: ListView; refresh: number; onAuthError: ReportAuthError }) {
  const users = view === "users";
  const anonymous = view === "anonymous";
  const config = listConfig[view];
  const [criteria, setCriteria] = useState<Criteria>(() => initialCriteria(view));
  const [search, setSearch] = useState(() => initialCriteria(view).query);
  const [result, setResult] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [target, setTarget] = useState<{ item: ManagedItem; label: string; deviceCount: number | null }>();
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [detail, setDetail] = useState<{ type: "user" | "device"; id: string }>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  /** 筛选、排序和页码写入哈希，刷新或分享链接后仍停留在同一视图。 */
  useEffect(() => {
    const params = new URLSearchParams();
    if (criteria.query) params.set("q", criteria.query);
    if (criteria.status !== "all") params.set("status", criteria.status);
    if (criteria.page > 1) params.set("page", String(criteria.page));
    if (criteria.sort !== config.defaultSort) params.set("sort", criteria.sort);
    if (criteria.dir !== "desc") params.set("dir", criteria.dir);
    const search = params.toString();
    const next = `#${view}${search ? `?${search}` : ""}`;
    if (window.location.hash !== next) window.history.replaceState(null, "", next);
  }, [criteria, config.defaultSort, view]);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    const query = new URLSearchParams({
      q: criteria.query, status: criteria.status, page: String(criteria.page),
      sort: criteria.sort, dir: criteria.dir, kind: anonymous ? "anonymous" : "registered",
    });
    void request<Page>(`${config.endpoint}?${query}`).then(data => {
      if (!current) return;
      const lastPage = Math.max(1, Math.ceil(data.total / data.pageSize));
      if (data.page > lastPage) setCriteria(previous => ({ ...previous, page: lastPage }));
      else setResult(data);
      setLoading(false);
    }).catch(error => {
      if (!current) return;
      onAuthError(error);
      setError(error instanceof Error ? error.message : "无法加载列表");
      setLoading(false);
    });
    return () => { current = false; };
  }, [anonymous, config.endpoint, criteria, refresh, revision, onAuthError]);

  /** 页面可见时每分钟静默刷新列表。 */
  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") setRevision(value => value + 1); }, 60000);
    return () => window.clearInterval(timer);
  }, []);

  /** 按用户提交的搜索词查询，通过筛选或搜索时回到第一页。 */
  function submit(event: FormEvent) {
    event.preventDefault();
    setCriteria(previous => ({ ...previous, query: search.trim(), page: 1 }));
  }

  /** 排序在升序、降序之间切换；换列时文本默认升序，时间和数量默认降序。 */
  function sortBy(key: string) {
    setCriteria(previous => {
      if (previous.sort === key) return { ...previous, dir: previous.dir === "asc" ? "desc" : "asc", page: 1 };
      return { ...previous, sort: key, dir: key === "email" || key === "platform" ? "asc" : "desc", page: 1 };
    });
  }

  function clearFilters() {
    setSearch("");
    setCriteria(previous => ({ ...previous, query: "", status: "all", page: 1 }));
  }

  /** 成功后重读服务端列表，确保筛选结果和计数更新。 */
  async function save(reason: string) {
    if (!target) return;
    const disabled = target.item.disabledAt === null;
    setSaving(true);
    setDialogError("");
    setNotice("");
    try {
      await request(`${config.endpoint}/${target.item.id}`, "PATCH", { disabled, reason });
      setTarget(undefined);
      setNotice(disabled ? "已暂停云端访问，相关登录会话已退出" : "已恢复云端访问，对方需要重新登录");
      setRevision(value => value + 1);
    } catch (error) {
      onAuthError(error);
      setDialogError(error instanceof Error ? error.message : "操作失败，请重试");
    } finally { setSaving(false); }
  }

  const columns = users || !anonymous ? 7 : 6;
  const lastPage = result ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1;
  const filtering = criteria.query !== "" || criteria.status !== "all";
  const exportQuery = new URLSearchParams({
    q: criteria.query, status: criteria.status, sort: criteria.sort, dir: criteria.dir,
    kind: anonymous ? "anonymous" : "registered",
  });

  return <section className="panel directory" aria-label={navigation[view].title}>
    <form className="table-tools" onSubmit={submit}>
      <label className="search-field"><MagnifyingGlassIcon aria-hidden="true" />
        <input type="search" aria-label="搜索列表" maxLength={254} value={search} onChange={event => setSearch(event.currentTarget.value)}
          placeholder={users ? "搜索邮箱或账号 ID" : anonymous ? "搜索设备 ID 或平台" : "搜索设备 ID、平台或邮箱"} />
        {search && <button type="button" className="field-clear" aria-label="清除搜索" onClick={() => { setSearch(""); setCriteria(previous => ({ ...previous, query: "", page: 1 })); }}><Cross2Icon /></button>}
      </label>
      <button className="secondary" type="submit">搜索</button>
      <label className="status-filter">状态<select value={criteria.status} onChange={event => setCriteria(previous => ({ ...previous, status: event.currentTarget.value, page: 1 }))}>
        <option value="all">全部状态</option><option value="enabled">可用</option><option value="disabled">已暂停</option>
      </select></label>
      <a className="secondary export-link" href={`${config.endpoint}/export?${exportQuery}`} download><DownloadIcon aria-hidden="true" />导出 CSV</a>
      <span className="table-status" role="status">{loading && result ? "正在刷新…" : ""}</span>
    </form>
    {notice && <p className="table-notice" role="status">{notice}</p>}
    {error && <p className="table-notice error" role="alert">{error}</p>}
    <div className={`table-scroll${loading && result ? " loading" : ""}`} tabIndex={0} role="region" aria-busy={loading} aria-label={`${navigation[view].title}列表`}>
      <table>
        <caption className="visually-hidden">{navigation[view].title}列表，可按表头排序</caption>
        <thead><tr>
          {users ? <>
            <SortHeader label="邮箱 / 账号 ID" sortKey="email" criteria={criteria} onSort={sortBy} />
            <SortHeader label="角色" sortKey="role" criteria={criteria} onSort={sortBy} />
            <SortHeader label="关联设备" sortKey="deviceCount" criteria={criteria} onSort={sortBy} />
            <SortHeader label="注册时间" sortKey="createdAt" criteria={criteria} onSort={sortBy} />
          </> : <>
            <th scope="col">设备 ID</th>
            <SortHeader label="平台" sortKey="platform" criteria={criteria} onSort={sortBy} />
            {!anonymous && <SortHeader label="关联账号" sortKey="email" criteria={criteria} onSort={sortBy} />}
            <SortHeader label="首次访问" sortKey="firstSeenAt" criteria={criteria} onSort={sortBy} />
          </>}
          <SortHeader label="最近活跃" sortKey="lastSeenAt" criteria={criteria} onSort={sortBy} />
          <SortHeader label="状态" sortKey="status" criteria={criteria} onSort={sortBy} />
          <th scope="col">操作</th>
        </tr></thead>
        <tbody>
          {!result?.items.length && <tr><td className="table-empty" colSpan={columns}>
            {result
              ? <div className="empty-state"><span>{filtering ? "没有符合当前筛选的记录" : "暂无记录"}</span>
                {filtering && <button type="button" className="secondary" onClick={clearFilters}>清除筛选</button>}</div>
              : error ? "列表加载失败" : "正在加载…"}
          </td></tr>}
          {result?.items.map(item => {
            const row = "isAdmin" in item ? item : undefined;
            const device = "platform" in item ? item : undefined;
            const disabled = item.disabledAt !== null;
            return <tr key={item.id}>
              <td>{row
                ? <><strong className="row-email"><button type="button" className="row-link" onClick={() => setDetail({ type: "user", id: item.id })}>{row.email}</button></strong><span className="row-id" title={item.id}>{item.id}</span></>
                : <button type="button" className="row-link row-id" title={item.id} onClick={() => setDetail({ type: "device", id: item.id })}>{item.id}</button>}</td>
              <td>{row ? row.isAdmin ? "管理员" : "普通用户" : device?.platform}</td>
              {!anonymous && <td>{row
                ? row.deviceCount > 0 ? <button type="button" className="link-button" onClick={() => setDetail({ type: "user", id: item.id })}>{number.format(row.deviceCount)}</button> : "0"
                : device?.email ? <a className="link-button" href={`#users?q=${encodeURIComponent(device.email)}`}>{device.email}</a> : "—"}</td>}
              <td>{dateTime.format("createdAt" in item ? item.createdAt : item.firstSeenAt)}</td>
              <td>{item.lastSeenAt === null ? "—" : dateTime.format(item.lastSeenAt)}</td>
              <td><span className={`badge ${disabled ? "paused" : ""}`}>{disabled ? "已暂停" : "可用"}</span>
                {device?.ownerDisabledAt ? <span className="badge paused">账号已暂停</span> : null}</td>
              <td>{row?.isAdmin
                ? <span className="managed-label" title="管理员由数据库运维授予，不能在后台修改">运维管理</span>
                : <button className="row-action" onClick={() => { setNotice(""); setDialogError(""); setTarget({ item, label: row?.email ?? item.id, deviceCount: row?.deviceCount ?? null }); }}
                  aria-label={`${disabled ? "恢复" : "暂停"} ${row?.email ?? item.id}`}>{disabled ? "恢复" : "暂停"}</button>}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    {result && <footer className="pagination">
      <span>共 {number.format(result.total)} 条 · 数据截至 {dateTime.format(result.asOf)}</span>
      <div><button className="secondary icon-button" aria-label="上一页" disabled={result.page <= 1} onClick={() => setCriteria(previous => ({ ...previous, page: result.page - 1 }))}><ChevronLeftIcon /></button>
        <span>{result.page} / {lastPage}</span>
        <button className="secondary icon-button" aria-label="下一页" disabled={result.page >= lastPage} onClick={() => setCriteria(previous => ({ ...previous, page: result.page + 1 }))}><ChevronRightIcon /></button></div>
    </footer>}
    {target && <StatusDialog item={target.item} label={target.label} deviceCount={target.deviceCount} users={users} busy={saving} error={dialogError} close={() => setTarget(undefined)} save={save} />}
    {detail && <DetailDialog type={detail.type} id={detail.id} close={() => setDetail(undefined)} onAuthError={onAuthError} />}
  </section>;
}

/** 独立日志页：按动作筛选，支持从记录跳转到目标详情。 */
function AuditLog({ refresh, onAuthError }: { refresh: number; onAuthError: ReportAuthError }) {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState("");
  const [data, setData] = useState<AuditPage>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const [detail, setDetail] = useState<{ type: "user" | "device"; id: string }>();

  /** 页面可见时每分钟刷新日志，便于持续开着后台观察。 */
  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") setTick(value => value + 1); }, 60000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    const query = new URLSearchParams({ page: String(page) });
    if (action) query.set("action", action);
    void request<AuditPage>(`/api/admin/audit?${query}`).then(result => {
      if (current) { setData(result); setLoading(false); }
    }).catch(error => {
      if (!current) return;
      onAuthError(error);
      setError(error instanceof Error ? error.message : "无法加载操作日志");
      setLoading(false);
    });
    return () => { current = false; };
  }, [action, page, refresh, tick, onAuthError]);

  const lastPage = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return <>
    <section className="panel directory" aria-label="操作日志">
    <div className="table-tools">
      <label className="status-filter audit-filter">动作<select value={action} onChange={event => { setAction(event.currentTarget.value); setPage(1); }}>
        <option value="">全部动作</option><option value="disable">暂停</option><option value="enable">恢复</option>
      </select></label>
      <span className="table-status" role="status">{loading && data ? "正在刷新…" : ""}</span>
    </div>
    {error && <p className="table-notice error" role="alert">{error}</p>}
    <div className="table-scroll" tabIndex={0} role="region" aria-busy={loading} aria-label="操作日志列表">
      <table>
        <caption className="visually-hidden">管理操作日志</caption>
        <thead><tr><th scope="col">时间</th><th scope="col">操作人</th><th scope="col">动作</th><th scope="col">对象</th><th scope="col">原因</th></tr></thead>
        <tbody>
          {!data?.items.length && <tr><td className="table-empty" colSpan={5}>{data ? "暂无操作记录" : error ? "日志加载失败" : "正在加载…"}</td></tr>}
          {data?.items.map(row => <tr key={row.id}>
            <td>{dateTime.format(row.createdAt)}</td>
            <td>{row.actorEmail}</td>
            <td><span className={`badge ${row.action === "disable" ? "paused" : ""}`}>{row.action === "disable" ? "暂停" : "恢复"}</span></td>
            <td><button type="button" className="link-button" onClick={() => setDetail({ type: row.targetType, id: row.targetId })}>
              {row.targetType === "user" ? "账号" : "设备"} · {row.targetLabel ?? row.targetId}</button></td>
            <td className="reason-cell">{row.reason ?? "—"}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
    {data && <footer className="pagination">
      <span>共 {number.format(data.total)} 条</span>
      <div><button className="secondary icon-button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage(value => value - 1)}><ChevronLeftIcon /></button>
        <span>{data.page} / {lastPage}</span>
        <button className="secondary icon-button" aria-label="下一页" disabled={page >= lastPage} onClick={() => setPage(value => value + 1)}><ChevronRightIcon /></button></div>
    </footer>}
    {detail && <DetailDialog type={detail.type} id={detail.id} close={() => setDetail(undefined)} onAuthError={onAuthError} />}
    </section>
    <MaintenancePanel refresh={refresh} onAuthError={onAuthError} />
  </>;
}

/** 手动触发的数据清理：先展示可清理量，勾选范围后再确认执行。 */
function MaintenancePanel({ refresh, onAuthError }: { refresh: number; onAuthError: ReportAuthError }) {
  const all = maintenanceScopes.map(scope => scope.key);
  const [counts, setCounts] = useState<MaintenanceCounts>();
  const [selected, setSelected] = useState<ScopeKey[]>(all);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      const result = await request<{ counts: MaintenanceCounts }>("/api/admin/maintenance");
      setCounts(result.counts);
      setError("");
    } catch (error) {
      onAuthError(error);
      setError(error instanceof Error ? error.message : "无法统计数据");
    }
  }, [onAuthError]);

  useEffect(() => { void load(); }, [load, refresh]);
  // 确认框每次打开都重新聚焦取消，避免误触清理。
  useEffect(() => {
    if (!confirming) return;
    dialog.current?.showModal();
    cancel.current?.focus();
  }, [confirming]);

  function toggle(key: ScopeKey) {
    setSelected(previous => previous.includes(key) ? previous.filter(item => item !== key) : [...previous, key]);
  }

  const total = counts ? maintenanceScopes.filter(scope => selected.includes(scope.key)).reduce((sum, scope) => sum + counts[scope.field], 0) : 0;

  /** 执行清理后重新统计，确保界面显示的是最新剩余量。 */
  async function run() {
    setBusy(true);
    setError("");
    try {
      const result = await request<{ deleted: MaintenanceCounts }>("/api/admin/maintenance", "POST", { scopes: selected });
      const parts = maintenanceScopes.filter(scope => result.deleted[scope.field] > 0)
        .map(scope => `${scope.label} ${number.format(result.deleted[scope.field])} ${scope.unit}`);
      setNotice(parts.length ? `已清理：${parts.join("、")}` : "所选范围内没有需要清理的数据");
      setConfirming(false);
      await load();
    } catch (error) {
      onAuthError(error);
      setError(error instanceof Error ? error.message : "清理失败，请重试");
    } finally { setBusy(false); }
  }

  return <section className="panel maintenance" aria-label="数据清理">
    <header className="maintenance-heading">
      <div><h2>数据清理</h2><p>只在你点击后执行，不会自动删除任何数据。</p></div>
      <button className="secondary" onClick={() => void load()}>重新统计</button>
    </header>
    <ul className="maintenance-list">
      {maintenanceScopes.map(scope => <li key={scope.key}>
        <label><input type="checkbox" checked={selected.includes(scope.key)} onChange={() => toggle(scope.key)} />
          <span><strong>{scope.label}</strong><small>{scope.detail}</small></span></label>
        <span className="maintenance-count">{counts ? `${number.format(counts[scope.field])} ${scope.unit}` : "统计中…"}</span>
      </li>)}
    </ul>
    {notice && <p className="table-notice" role="status">{notice}</p>}
    {error && !confirming && <p className="table-notice error" role="alert">{error}</p>}
    <footer className="maintenance-actions">
      <span>{counts ? `所选范围共 ${number.format(total)} 条` : "正在统计…"}</span>
      <button className="danger" disabled={!counts || !selected.length || busy || total === 0}
        onClick={() => { setNotice(""); setError(""); setConfirming(true); }}>清理所选数据</button>
    </footer>
    {confirming && <dialog ref={dialog} aria-labelledby="maintenance-title"
      onCancel={event => { event.preventDefault(); if (!busy) setConfirming(false); }}>
      <h2 id="maintenance-title">确认清理</h2>
      <p>以下数据会被永久删除，且无法恢复。本机喂养记录和已同步的云端数据不受影响。</p>
      <ul className="confirm-list">
        {maintenanceScopes.filter(scope => selected.includes(scope.key)).map(scope =>
          <li key={scope.key}>{scope.label} <strong>{number.format(counts?.[scope.field] ?? 0)}</strong> {scope.unit}</li>)}
      </ul>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button ref={cancel} className="secondary" disabled={busy} onClick={() => setConfirming(false)}>取消</button>
        <button className="danger" disabled={busy} onClick={run}>{busy ? "正在清理…" : "确认清理"}</button>
      </div>
    </dialog>}
  </section>;
}

/** 独立应用入口，后台数据只在服务端确认管理员身份后加载。 */
function AdminApp() {
  const [route, setRoute] = useState(parseRoute);
  const [access, setAccess] = useState<Access>("loading");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  /** 已打开后台的会话失效时，立即移除受保护界面。 */
  const onAuthError = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) setAccess("login");
    if (error instanceof ApiError && error.status === 403) setAccess("forbidden");
  }, []);

  /** 从现有 Cookie 恢复管理员会话，区分未登录、无角色及连接故障。 */
  const validate = useCallback(async () => {
    setAccess("loading");
    setMessage("");
    try {
      setAccess(await request<Admin>("/api/admin/session"));
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) onAuthError(error);
      else { setAccess("error"); setMessage(error instanceof Error ? error.message : "无法连接服务"); }
    }
  }, [onAuthError]);

  useEffect(() => { void validate(); }, [validate]);
  useEffect(() => {
    /** 管理页面支持直达、刷新和浏览器回退。 */
    const onHashChange = () => setRoute(parseRoute());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  /** 使用普通账号登录接口，由后台会话接口单独校验角色。 */
  async function login(email: string, password: string) {
    setBusy(true);
    setMessage("");
    try {
      await request("/api/login", "POST", { email, password });
      await validate();
    } catch (error) { setMessage(error instanceof Error ? error.message : "登录失败"); }
    finally { setBusy(false); }
  }

  /** 退出共享的 Feedie 会话，回到后台登录。 */
  async function logout() {
    setBusy(true);
    setMessage("");
    try { await request("/api/logout", "POST"); setAccess("login"); }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) setAccess("login");
      else setMessage(error instanceof Error ? error.message : "退出失败");
    } finally { setBusy(false); }
  }

  if (typeof access === "string") return <AdminAccess access={access} message={message} busy={busy} onLogin={login} onLogout={logout} onRetry={validate} />;
  const view = route.view;
  return <div className="admin-layout">
    <aside className="rail">
      <div className="admin-brand"><div className="brand-mark" aria-hidden="true"><DashboardIcon /></div><div><strong>Feedie</strong><span>管理后台</span></div></div>
      <nav aria-label="管理后台导航">
        {(Object.entries(navigation) as [View, typeof navigation[View]][]).map(([name, item]) =>
          <a key={name} href={`#${name}`} aria-current={view === name ? "page" : undefined}><item.icon aria-hidden="true" />{item.title}</a>)}
      </nav>
      <a className="home-link" href="/"><ChevronLeftIcon />返回 Feedie</a>
    </aside>
    <main className="workspace">
      <header className="workspace-bar">
        <span className="session-note" title="后台与 H5 共用登录会话">退出会同时结束本浏览器的 H5 会话</span>
        <span className="session-email">{access.email}</span>
        <button className="logout" disabled={busy} onClick={logout}><ExitIcon aria-hidden="true" />退出登录</button>
      </header>
      <div className="workspace-content">
        {message && <p className="notice error" role="alert">{message}</p>}
        <div className="page-heading"><div><h1>{navigation[view].title}</h1><p>{navigation[view].description}</p></div>
          <button className="secondary refresh" onClick={() => setRefresh(value => value + 1)}><ReloadIcon aria-hidden="true" />刷新数据</button></div>
        {view === "overview" ? <Dashboard refresh={refresh} onAuthError={onAuthError} />
          : view === "audit" ? <AuditLog refresh={refresh} onAuthError={onAuthError} />
            : <Management key={`${view}:${route.params.toString()}`} view={view} refresh={refresh} onAuthError={onAuthError} />}
      </div>
    </main>
  </div>;
}

createRoot(document.getElementById("root")!).render(<AdminApp />);
