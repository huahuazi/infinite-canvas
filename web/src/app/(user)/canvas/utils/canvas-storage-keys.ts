/**
 * 画布备份里允许出现的素材 storageKey 形态。
 * 导出与导入共用同一套校验：只认项目实际会产生素材的本地键前缀，
 * 拒绝 server: / http(s) / data: / blob: 以及任意奇怪字符串，避免损坏的压缩包覆盖其它本地存储条目。
 */
const PORTABLE_STORAGE_KEY_PATTERN =
    /^(?:image|file|video|audio|asset-media|asset-video|asset-audio|audio-reference|video-reference|generated-video):[A-Za-z0-9_-]{1,80}$/;

// 服务端对象键：server:<objectId> 或浏览器直传 WebDAV 的 server:webdav:<encodeURIComponent(objectKey)>
const SERVER_OBJECT_KEY_PATTERN = /^server:[A-Za-z0-9_-]{1,160}$/;
const SERVER_WEBDAV_KEY_PATTERN = /^server:webdav:[A-Za-z0-9%._~!*'()+\/:-]{1,2048}$/;

/** 是否是可以写进本地 IndexedDB（Image/Media store）的素材键。 */
export function isPortableStorageKey(value: unknown): value is string {
    return typeof value === "string" && PORTABLE_STORAGE_KEY_PATTERN.test(value);
}

/** 是否是指向云端对象存储的素材键（需要从现有存储接口读取正文后再打包）。 */
export function isServerStorageKey(value: unknown): value is string {
    return typeof value === "string" && (SERVER_OBJECT_KEY_PATTERN.test(value) || SERVER_WEBDAV_KEY_PATTERN.test(value));
}

/** 备份导出时需要收集的素材引用：本地键 + 云端键，其它地址（blob/data/http）一律不算。 */
export function isCollectableStorageKey(value: unknown): value is string {
    return isPortableStorageKey(value) || isServerStorageKey(value);
}

/** server:<objectId> 的对象 id；server:webdav: 直传键没有对象 id，返回空串。 */
export function serverObjectId(storageKey: string) {
    if (!SERVER_OBJECT_KEY_PATTERN.test(storageKey)) return "";
    return storageKey.slice("server:".length);
}

/** 根据 MIME 选择新的可导入本地键前缀；未知类型按调用方给的 usage 兜底。 */
export function portableStorageKeyPrefixForMime(mimeType: string, usage?: "image" | "media" | "unknown") {
    const type = (mimeType || "").toLowerCase();
    if (type.startsWith("image/")) return "image";
    if (type.startsWith("video/")) return "video";
    if (type.startsWith("audio/")) return "audio";
    if (usage === "image") return "image";
    if (type) return "file";
    return usage === "media" ? "file" : "file";
}

/**
 * 递归收集对象里出现的可导入本地素材键（只认画布项目实际会用的合法键形态）。
 * 用于导入时按所有源画布反查：清单漏登记 / 恢复失败的素材必须报出来，不能假成功。
 */
export function collectPortableStorageKeys(value: unknown, keys = new Set<string>()): Set<string> {
    if (typeof value === "string") {
        if (isPortableStorageKey(value)) keys.add(value);
        return keys;
    }
    if (!value || typeof value !== "object") return keys;
    if (Array.isArray(value)) {
        value.forEach((item) => collectPortableStorageKeys(item, keys));
        return keys;
    }
    Object.values(value as Record<string, unknown>).forEach((item) => collectPortableStorageKeys(item, keys));
    return keys;
}
