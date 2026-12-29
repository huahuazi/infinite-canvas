import axios, { type AxiosError, type InternalAxiosRequestConfig } from "axios";

/**
 * 单次请求失败时保留服务端原始信息与状态码。
 * isAuthError 标记 401/403，避免上层把它们误判成网络失败；status 用于区分
 * 会话失效（401/403 且未登录）与普通业务错误。
 */
export class HttpRequestError extends Error {
    status?: number;
    code?: number;
    detail?: unknown;
    isAuthError: boolean;
    isNetworkError: boolean;
    tokenUsed?: string;

    constructor(
        message: string,
        options: {
            status?: number;
            code?: number;
            detail?: unknown;
            isAuthError?: boolean;
            isNetworkError?: boolean;
            tokenUsed?: string;
            cause?: unknown;
        } = {},
    ) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = "HttpRequestError";
        this.status = options.status;
        this.code = options.code;
        this.detail = options.detail;
        this.isAuthError = options.isAuthError === true;
        this.isNetworkError = options.isNetworkError === true;
        this.tokenUsed = options.tokenUsed;
    }
}

export function isAuthStatus(status?: number) {
    return status === 401 || status === 403;
}

const SESSION_INVALID_MESSAGE = /未登录|登录状态(?:无效|失效|过期)|登录(?:已过期|失效|状态无效)|token.{0,8}(?:失效|过期|无效)|unauthorized|invalid.{0,8}token|session.{0,8}(?:expired|invalid)/i;

/**
 * 判断一次 401/403 是否真正代表当前登录失效。
 * 401 视为会话失效；403 只在明确是登录/会话问题时才清登录，避免把“没有权限”、
 * 风控或上游渠道拒绝误当成 token 过期，直接把有效登录清掉。
 */
export function shouldExpireSession(status?: number, message = "") {
    if (status === 401) return true;
    if (status === 403) return SESSION_INVALID_MESSAGE.test(message);
    return false;
}

export type SessionAdapter = {
    getToken: () => string;
    /** 只有当前 token 仍等于入参时才清空；返回是否真的清空了会话。 */
    expireSession: (expectedToken: string) => boolean | void;
};

let sessionAdapter: SessionAdapter | null = null;

export function registerHttpSessionAdapter(adapter: SessionAdapter | null) {
    sessionAdapter = adapter;
}

export function getCurrentSessionToken() {
    return sessionAdapter?.getToken() || "";
}

const handledExpiredTokens = new Set<string>();
type SessionExpiredListener = (info: { message: string; token: string }) => void;
const sessionExpiredListeners = new Set<SessionExpiredListener>();

export function onSessionExpired(listener: SessionExpiredListener) {
    sessionExpiredListeners.add(listener);
    return () => {
        sessionExpiredListeners.delete(listener);
    };
}

export function resetSessionExpiryState() {
    handledExpiredTokens.clear();
}

function notifySessionExpired(message: string, token: string) {
    const info = { message, token };
    sessionExpiredListeners.forEach((listener) => {
        try {
            listener(info);
        } catch {
            // 单个监听器异常不能影响其他监听器或原始请求错误返回。
        }
    });
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new CustomEvent("infinite-canvas:session-expired", { detail: info }));
    }
}

/**
 * 统一处理会话失效：
 * - 必须携带 token；
 * - 当前 store 里的 token 必须仍等于请求所用 token（旧请求的 401 不能清掉刚重新登录的新会话）；
 * - 同一个 token 的并发 401 只登出 / 通知一次；
 * - 成功请求不经过这里，不会误清登录。
 */
export function expireSessionForToken(tokenUsed: string | undefined, message = "登录状态已失效，请重新登录") {
    const token = tokenUsed?.trim();
    if (!token || !sessionAdapter) return false;
    if (handledExpiredTokens.has(token)) return false;
    if (sessionAdapter.getToken() !== token) return false;

    let expired: boolean | void = false;
    try {
        expired = sessionAdapter.expireSession(token);
    } catch {
        return false;
    }
    if (expired === false) return false;

    handledExpiredTokens.add(token);
    notifySessionExpired(message, token);
    return true;
}

export function handleAuthFailure(status: number | undefined, message: string, tokenUsed?: string) {
    if (!isAuthStatus(status)) return false;
    if (!shouldExpireSession(status, message)) return false;
    return expireSessionForToken(tokenUsed, message || "登录状态已失效，请重新登录");
}

function headerValue(headers: unknown, name: string): string {
    if (!headers) return "";
    const candidate = headers as { get?: (key: string) => unknown; [key: string]: unknown };
    if (typeof candidate.get === "function") {
        const value = candidate.get(name) ?? candidate.get(name.toLowerCase());
        if (typeof value === "string") return value;
    }
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(candidate)) {
        if (key.toLowerCase() !== lower) continue;
        if (Array.isArray(value)) return String(value[0] ?? "");
        return value == null ? "" : String(value);
    }
    return "";
}

export function bearerTokenFromHeaders(headers: unknown) {
    const raw = headerValue(headers, "Authorization").trim();
    const match = /^Bearer\s+(.+)$/i.exec(raw);
    return match ? match[1].trim() : "";
}

function isBackendApiUrl(url: string) {
    return url.startsWith("/api/");
}

async function readResponseError(response: Response, fallback: string) {
    let text = "";
    try {
        text = await response.text();
    } catch {
        // 读取响应体失败时退回状态码文案。
    }
    if (!text.trim()) {
        return { message: `${fallback}：${response.status}`, detail: `${response.status} ${response.statusText}`.trim() };
    }
    try {
        const payload = JSON.parse(text) as { msg?: string; message?: string; error?: { message?: string } | string };
        const message = payload.msg || payload.message || (typeof payload.error === "string" ? payload.error : payload.error?.message) || `${fallback}：${response.status}`;
        return { message, detail: payload };
    } catch {
        return { message: text.trim() || `${fallback}：${response.status}`, detail: text };
    }
}

export type AuthFetchOptions = {
    token?: string;
    fallbackMessage?: string;
    expireOnAuthError?: boolean;
};

/**
 * 共享 fetch 执行器。仅对站内 /api/ 的 401/403 做会话失效识别，
 * 保留服务端原始错误信息后抛出 HttpRequestError；其他状态原样返回 Response。
 * 网络异常会标记 isNetworkError，避免与 401/403 混淆。
 */
export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}, options: AuthFetchOptions = {}): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headerToken = bearerTokenFromHeaders(init.headers);
    const tokenUsed = options.token || headerToken;

    let response: Response;
    try {
        response = await fetch(input, init);
    } catch (error) {
        throw new HttpRequestError(error instanceof Error ? error.message : "网络请求失败", {
            isNetworkError: true,
            tokenUsed,
            cause: error,
        });
    }

    if (response.ok) return response;

    if (isBackendApiUrl(url) && isAuthStatus(response.status)) {
        const { message, detail } = await readResponseError(response.clone(), options.fallbackMessage || "请求失败");
        if (options.expireOnAuthError !== false) handleAuthFailure(response.status, message, tokenUsed);
        throw new HttpRequestError(message, {
            status: response.status,
            detail,
            isAuthError: true,
            tokenUsed,
        });
    }

    return response;
}

export type JsonRequestOptions = {
    url: string;
    method?: "GET" | "POST" | "DELETE" | "PUT" | "PATCH" | string;
    headers?: Record<string, string>;
    body?: unknown;
    token?: string;
};

/**
 * 共享 JSON 请求执行器：统一带 token、解析 { code, data, msg } 信封、
 * 保留服务端原始错误信息，并把 401/403 标记为 isAuthError 交给上层。
 */
export async function runJsonRequest<T>(options: JsonRequestOptions): Promise<T> {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    const hasContentType = Boolean(headerValue(headers, "Content-Type"));
    if (options.body !== undefined && !hasContentType) headers["Content-Type"] = "application/json";
    if (options.token && !headerValue(headers, "Authorization")) headers.Authorization = `Bearer ${options.token}`;

    let body: BodyInit | undefined;
    if (options.body !== undefined) {
        if (typeof options.body === "string" || options.body instanceof FormData || options.body instanceof Blob || options.body instanceof URLSearchParams) {
            body = options.body;
        } else {
            body = JSON.stringify(options.body);
        }
    }

    let response: Response;
    try {
        response = await authFetch(options.url, { method: options.method || "GET", headers, body }, { token: options.token });
    } catch (error) {
        if (error instanceof HttpRequestError) {
            if (error.isNetworkError) {
                throw new HttpRequestError("接口连接失败，请确认后端服务已启动", {
                    isNetworkError: true,
                    tokenUsed: error.tokenUsed,
                    cause: error.cause || error,
                });
            }
            throw error;
        }
        throw new HttpRequestError("接口连接失败，请确认后端服务已启动", { isNetworkError: true, cause: error });
    }

    let text = "";
    try {
        text = await response.text();
    } catch {
        // 空响应体按异常响应处理。
    }
    let payload: unknown = null;
    if (text) {
        try {
            payload = JSON.parse(text) as unknown;
        } catch {
            payload = null;
        }
    }

    const tokenUsed = options.token || bearerTokenFromHeaders(headers);
    if (!response.ok) {
        const fallback = `请求失败：${response.status}`;
        const message = extractMessage(payload) || text.trim() || fallback;
        if (isAuthStatus(response.status)) handleAuthFailure(response.status, message, tokenUsed);
        throw new HttpRequestError(message, {
            status: response.status,
            detail: payload ?? text,
            isAuthError: isAuthStatus(response.status),
            tokenUsed,
        });
    }

    if (!payload || typeof payload !== "object") {
        throw new HttpRequestError(response.status === 404 ? "接口不存在，请确认后端服务已启动" : "接口返回异常，请稍后重试", {
            status: response.status,
            detail: payload ?? text,
        });
    }

    const envelope = payload as { code?: number; data?: unknown; msg?: string; message?: string };
    if (envelope.code !== 0) {
        const message = extractMessage(envelope) || "请求失败";
        // 少数旧接口以 HTTP 200 + code!=0 返回“未登录”，同样按会话失效处理。
        if (SESSION_INVALID_MESSAGE.test(message)) handleAuthFailure(401, message, tokenUsed);
        throw new HttpRequestError(message, {
            status: response.status,
            code: envelope.code,
            detail: envelope,
            isAuthError: isAuthStatus(response.status),
            tokenUsed,
        });
    }

    return envelope.data as T;
}

function extractMessage(payload: unknown) {
    if (!payload || typeof payload !== "object") return "";
    const item = payload as { msg?: string; message?: string; error?: { message?: string } | string };
    return item.msg || item.message || (typeof item.error === "string" ? item.error : item.error?.message) || "";
}

function axiosTokenUsed(config?: InternalAxiosRequestConfig) {
    return bearerTokenFromHeaders(config?.headers);
}

function axiosErrorMessage(error: AxiosError) {
    const data = error.response?.data as unknown;
    if (typeof data === "string") return data.trim() || error.message;
    const message = extractMessage(data);
    return message || error.message || "请求失败";
}

let axiosInterceptorInstalled = false;

/**
 * axios 调用点（音频 / 视频轮询、管理后台等）也共享同一套 401/403 处理。
 * 不改变 reject 的错误对象，原始 response.data 与 AxiosError 继续保留。
 */
export function ensureAxiosAuthInterceptor() {
    if (axiosInterceptorInstalled) return;
    axiosInterceptorInstalled = true;
    axios.interceptors.response.use(undefined, (error: AxiosError) => {
        const response = error?.response;
        const status = response?.status;
        const url = String(error?.config?.url || "");
        if (response && url.startsWith("/api/") && isAuthStatus(status)) {
            const message = axiosErrorMessage(error);
            if (shouldExpireSession(status, message)) {
                handleAuthFailure(status, message, axiosTokenUsed(error.config));
            }
        }
        return Promise.reject(error);
    });
}

ensureAxiosAuthInterceptor();
