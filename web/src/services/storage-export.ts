"use client";

import { getStorageObjectInfo } from "@/services/api/storage";
import { loadUserWebDAVStorageProvider } from "@/services/image-storage";
import { useUserStore } from "@/stores/use-user-store";

/** 单次云端素材正文读取（含响应体下载）的最长等待时间；超时后中止请求并转入缺失反馈。 */
const CLOUD_STORAGE_READ_TIMEOUT_MS = 120_000;

/**
 * 读取云端素材只访问站内服务端接口；鉴权头只能发给同源 `/api/` 地址，
 * 不允许因为调用参数或重定向把登录令牌带到外部站点。
 */
function isTrustedServerApiUrl(url: string) {
    if (url.startsWith("/api/")) return true;
    if (typeof window === "undefined") return false;
    try {
        const parsed = new URL(url, window.location.origin);
        return parsed.origin === window.location.origin && parsed.pathname.startsWith("/api/");
    } catch {
        return false;
    }
}

/** 从失败响应里提取可读原因；不把整页 HTML / 超长响应塞进提示。 */
async function readFailureReason(response: Response) {
    const raw = await response.text().catch(() => "");
    const text = raw.trim();
    if (text) {
        try {
            const payload = JSON.parse(text) as { msg?: unknown; message?: unknown };
            const message = typeof payload.msg === "string" ? payload.msg.trim() : typeof payload.message === "string" ? payload.message.trim() : "";
            if (message) return message;
        } catch {
            // 非 JSON 响应继续走下面的纯文本兜底。
        }
        if (!/^<!doctype/i.test(text) && !/^<html/i.test(text)) {
            const plain = text
                .replace(/<[^>]*>/g, " ")
                .replace(/\s+/g, " ")
                .trim();
            if (plain) return plain.slice(0, 200);
        }
    }
    return `HTTP ${response.status}`;
}

/** 给不能再传 AbortSignal 的直连读取（WebDAV）加一层超时保护，避免导出无限等待。 */
async function withReadTimeout<T>(task: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            task,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`读取超时（${Math.round(CLOUD_STORAGE_READ_TIMEOUT_MS / 1000)} 秒）`)), CLOUD_STORAGE_READ_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * 从云端对象存储读取素材正文，供备份导出打进压缩包。
 * - server:<objectId>：走现有 /api/files/:id/content；直传 WebDAV 对象在服务端取不到时回退浏览器直读。
 * - server:webdav:<encodedKey>：浏览器直传 WebDAV 的匿名对象，服务端没有记录，只能用本地配置直读。
 *
 * 本文件必须能在没有本地全局登录改造的干净基线上独立运行：
 * 不依赖共享请求执行器 / 全局会话失效逻辑，只用浏览器 fetch 和现有 store 里的 token。
 * 授权头只用于本次请求，不写入任何导出文件；不新增全局行为。
 * 超时、HTTP 失败、JSON/HTML 错误页与空内容都视为读取失败，抛出带 storageKey 的明确错误，
 * 由调用方记录缺失，绝不能把错误页 / 空文件当成素材打进备份包。
 */
export async function readCloudStorageBlob(storageKey: string): Promise<Blob> {
    if (!storageKey.startsWith("server:")) throw new Error(`不是云端素材键：${storageKey}`);
    const webdavProvider = loadUserWebDAVStorageProvider();
    const availableWebDAV = webdavProvider && webdavProvider.enabled ? webdavProvider : null;
    if (storageKey.startsWith("server:webdav:")) {
        const provider = availableWebDAV;
        if (!provider) {
            throw new Error(`无法读取云端素材 ${storageKey}：未配置可用的 WebDAV 直连信息`);
        }
        const direct = await import("@/services/webdav-direct-storage");
        let objectKey = "";
        try {
            objectKey = direct.directWebDAVObjectKey(storageKey);
        } catch {
            throw new Error(`无法读取云端素材 ${storageKey}：WebDAV 对象键格式无效`);
        }
        try {
            return await withReadTimeout(direct.readDirectWebDAV(provider, objectKey));
        } catch (error) {
            const detail = error instanceof Error && error.message ? error.message : "WebDAV 读取失败";
            throw new Error(`无法读取云端素材 ${storageKey}：${detail}`);
        }
    }

    const id = storageKey.slice("server:".length);
    if (!id) throw new Error("无法读取云端素材：缺少对象 ID");
    const token = useUserStore.getState().token;
    const url = `/api/files/${encodeURIComponent(id)}/content`;
    let failure = "";
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CLOUD_STORAGE_READ_TIMEOUT_MS);
    try {
        const headers: Record<string, string> = {};
        if (token && isTrustedServerApiUrl(url)) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(url, {
            cache: "no-store",
            credentials: "same-origin",
            headers,
            signal: controller.signal,
        });
        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        if (!response.ok) {
            failure = await readFailureReason(response);
        } else if (contentType.includes("json")) {
            // 服务端在接口异常时可能以 200 返回 { code, msg } 信封，不能当成素材文件。
            failure = (await readFailureReason(response)) || "服务端返回了 JSON 而不是素材内容";
        } else if (contentType.includes("text/html")) {
            // 登录跳转页 / 网关错误页被 200 返回时同样不能写进备份包。
            await response.body?.cancel().catch(() => undefined);
            failure = "服务端返回了 HTML 页面而不是素材内容";
        } else {
            const blob = await response.blob();
            if (blob.size > 0) return blob;
            failure = "素材内容为空";
        }
    } catch (error) {
        failure = controller.signal.aborted ? `读取超时（${Math.round(CLOUD_STORAGE_READ_TIMEOUT_MS / 1000)} 秒）` : error instanceof Error && error.message ? error.message : "网络请求失败";
    } finally {
        clearTimeout(timeoutId);
    }

    // 登录用户直传 WebDAV 的对象：服务端下载失败时尝试用本地配置直读。
    if (availableWebDAV) {
        const info = await getStorageObjectInfo(id).catch(() => null);
        if (info?.direct) {
            const direct = await import("@/services/webdav-direct-storage");
            try {
                const blob = await withReadTimeout(direct.readDirectWebDAV(availableWebDAV, info.objectKey, info.mimeType || undefined));
                if (blob.size > 0) return blob;
                failure = failure ? `${failure}；直读内容为空` : "直读内容为空";
            } catch (error) {
                const detail = error instanceof Error && error.message ? error.message : "WebDAV 读取失败";
                failure = failure ? `${failure}；${detail}` : detail;
            }
        }
    }
    throw new Error(`无法读取云端素材 ${storageKey}：${failure || "素材不可用"}`);
}
