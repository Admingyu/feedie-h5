import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { english } from "./feedie-copy";

/** 界面语言与存储的手动偏好。auto 表示遵循浏览器的语言优先级。 */
type Locale = "zh-CN" | "en";
export type LanguagePreference = "auto" | Locale;
/** 带插值的界面文案。 */
type Values = Record<string, string | number>;
export type Translate = (text: keyof typeof english, values?: Values) => string;

/** 在 H5 外层控件、主界面和预览弹层间共享同一语言。 */
type LanguageContextValue = {
  locale: Locale;
  preference: LanguagePreference;
  changeLanguage: (value: LanguagePreference) => boolean;
  t: Translate;
  message: (text: string) => string;
};
const LanguageContext = createContext<LanguageContextValue | null>(null);
const languageKey = "feedie.language";

/** 采用浏览器列表中第一个受支持的语言，包括中文与英文的地区变体。 */
function browserLocale(): Locale {
  for (const tag of navigator.languages.length ? navigator.languages : [navigator.language]) {
    const base = tag.toLowerCase().split("-")[0];
    if (base === "zh") return "zh-CN";
    if (base === "en") return "en";
  }
  return "en";
}

/** 识别手动偏好，旧用户没有设置时自动检测。 */
function readPreference(value: string | null): LanguagePreference {
  return value === "zh-CN" || value === "en" ? value : "auto";
}

/** 保持语言设置独立于喂养数据，以便在不同设备上使用不同语言。 */
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<LanguagePreference>(() => {
    try { return readPreference(localStorage.getItem(languageKey)); }
    catch { return "auto"; }
  });
  const [automaticLocale, setAutomaticLocale] = useState(browserLocale);
  const locale = preference === "auto" ? automaticLocale : preference;

  useEffect(() => {
    /** 浏览器语言改变时更新自动选项，手动偏好始终优先。 */
    const updateLocale = () => setAutomaticLocale(browserLocale());
    /** 同源页面共享当前浏览器的语言偏好。 */
    const updatePreference = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === languageKey || event.key === null)) {
        setPreference(readPreference(event.newValue));
      }
    };
    window.addEventListener("languagechange", updateLocale);
    window.addEventListener("storage", updatePreference);
    return () => {
      window.removeEventListener("languagechange", updateLocale);
      window.removeEventListener("storage", updatePreference);
    };
  }, []);

  /** 存储成功后再应用，失败交给设置页面提示。 */
  const changeLanguage = (value: LanguagePreference) => {
    try { localStorage.setItem(languageKey, value); }
    catch { return false; }
    setPreference(value);
    return true;
  };

  /** 翻译静态文案并替换具名参数。 */
  const t: Translate = (text, values) => {
    const template = locale === "en" ? english[text] : text;
    return values ? template.replace(/\{(\w+)\}/g, (match, key) => String(values[key] ?? match)) : template;
  };

  /** 在呈现时翻译现有 API、信令和备份校验消息，保留未知错误的原始细节。 */
  const message = (text: string): string => {
    if (locale === "zh-CN") return text;
    if (Object.hasOwn(english, text)) return english[text as keyof typeof english];
    const record = /^第 (\d+) 条记录格式不正确$/.exec(text);
    if (record) return t("第 {index} 条记录格式不正确", { index: record[1] });
    const videoStatus = /^视频服务请求失败（(\d+)），请检查服务配置$/.exec(text);
    if (videoStatus) return t("视频服务请求失败（{status}），请检查服务配置", { status: videoStatus[1] });
    const retry = /^(.+)，稍后自动重试$/s.exec(text);
    if (retry) return t("{message}，稍后自动重试", { message: message(retry[1]) });
    const detail = /^(视频连接失败|操作失败)：(.+)$/s.exec(text);
    if (detail) return t("{title}：{detail}", { title: message(detail[1]), detail: message(detail[2]) });
    return text;
  };

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = `Feedie · ${locale === "en" ? english["喂养计时"] : "喂养计时"}`;
  }, [locale]);

  return <LanguageContext.Provider value={{ locale, preference, changeLanguage, t, message }}>
    {children}
  </LanguageContext.Provider>;
}

/** 读取 Feedie 当前的语言和文案。 */
export function useLanguage() {
  const language = useContext(LanguageContext);
  if (!language) throw new Error("Feedie requires a LanguageProvider");
  return language;
}
