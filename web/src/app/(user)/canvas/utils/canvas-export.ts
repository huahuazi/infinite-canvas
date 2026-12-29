import { nanoid } from "nanoid";
import { saveAs } from "file-saver";

import { createZip } from "@/lib/zip";
import { getMediaBlob } from "@/services/file-storage";
import { getImageBlob } from "@/services/image-storage";
import { readCloudStorageBlob } from "@/services/storage-export";
import { CANVAS_EXPORT_MANIFEST_FILE, CANVAS_EXPORT_PROJECTS_FILE, type CanvasExportAsset, type CanvasExportFile, type CanvasExportManifest, type CanvasExportMissing, type CanvasProjectExportItem } from "../export-types";
import { useCanvasStore, type CanvasProject } from "../stores/use-canvas-store";
import { isCollectableStorageKey, isPortableStorageKey, isServerStorageKey, portableStorageKeyPrefixForMime } from "./canvas-storage-keys";

export type CanvasExportProgress = {
    /** 已完成素材收集的画布数 */
    processedProjects: number;
    totalProjects: number;
    /** 已处理的素材数（含失败/缺失） */
    processedFiles: number;
    totalFiles: number;
    /** 当前正在处理的画布标题 */
    projectTitle: string;
};

export type CanvasExportResult = {
    projectCount: number;
    fileCount: number;
    /** 引用了、但正文读取失败的素材（这些素材不会出现在压缩包里） */
    missing: CanvasExportMissing[];
};

export type CanvasExportOptions = {
    onProgress?: (progress: CanvasExportProgress) => void;
};

type StorageUsage = "image" | "media" | "unknown";

type ProjectStorageScan = {
    keys: Set<string>;
    usage: Map<string, StorageUsage>;
    linkedUrls: Map<string, Set<string>>;
};

// 只把项目实际会用到的本地键 / 云端对象键当成素材引用：
// image: / file: / video: / audio: / asset-* / *-reference 等本地键，以及 server:<id> / server:webdav:<key>。
// data: / blob: / http(s) 这类会话地址不是存储键，不能当成素材打进包里。
export function isLocalStorageKey(value: string) {
    return isPortableStorageKey(value);
}

// 列表接口只回传摘要，导出前必须把完整内容补齐，否则会导出空画布。
// 拉取失败要明确报错（区分「合法的空画布」与「内容还没加载回来的摘要」）。
async function ensureProjectsContent(projects: CanvasProject[]): Promise<CanvasProject[]> {
    const { loadProjectContent } = useCanvasStore.getState();
    return Promise.all(
        projects.map(async (project) => {
            if (project.contentLoaded !== false) return project;
            let loaded: CanvasProject | null = null;
            try {
                loaded = await loadProjectContent(project.id);
            } catch {
                loaded = null;
            }
            if (!loaded || loaded.contentLoaded === false) {
                throw new Error(`画布「${project.title || project.id}」内容加载失败：无法获取完整画布内容，请检查网络或登录状态后重试`);
            }
            return loaded;
        }),
    );
}

// 读取素材正文：本地键直接读 IndexedDB；云端键先看本地有没有缓存，没有就通过现有存储接口下载。
async function readStorageBlob(storageKey: string): Promise<Blob> {
    if (isPortableStorageKey(storageKey)) {
        const blob = storageKey.startsWith("image:") ? await getImageBlob(storageKey) : await getMediaBlob(storageKey);
        if (!blob) throw new Error("本地素材不存在或已被清理");
        return blob;
    }
    if (isServerStorageKey(storageKey)) {
        // 匿名 / 直传 WebDAV 的媒体可能在本地有缓存副本，优先用缓存避免额外网络请求。
        const cached = (await getImageBlob(storageKey).catch(() => null)) || (await getMediaBlob(storageKey).catch(() => null));
        if (cached) return cached;
        return await readCloudStorageBlob(storageKey);
    }
    throw new Error("不是有效的素材引用");
}

function inferMimeType(storageKey: string, blobType: string, usage: StorageUsage) {
    if (blobType) return blobType;
    if (usage === "image" || storageKey.startsWith("image:")) return "image/png";
    if (storageKey.startsWith("video:") || storageKey.startsWith("video-reference:") || storageKey.startsWith("generated-video:") || storageKey.startsWith("asset-video:")) return "video/mp4";
    if (storageKey.startsWith("audio:") || storageKey.startsWith("audio-reference:") || storageKey.startsWith("asset-audio:")) return "audio/mpeg";
    return "application/octet-stream";
}

function objectUsageFromType(value: unknown): StorageUsage | null {
    if (typeof value !== "string") return null;
    const type = value.toLowerCase();
    if (type === "image" || type === "panorama" || type === "character" || type === "scene") return "image";
    if (type === "video" || type === "audio") return "media";
    return null;
}

function mergeUsage(previous: StorageUsage | undefined, next: StorageUsage): StorageUsage {
    if (!previous || previous === "unknown") return next;
    if (next === "unknown") return previous;
    return previous;
}

function recordStorageKey(scan: ProjectStorageScan, key: string, usage: StorageUsage) {
    if (!isCollectableStorageKey(key)) return;
    scan.keys.add(key);
    const normalized: StorageUsage = key.startsWith("image:") ? "image" : usage;
    const current = scan.usage.get(key);
    const merged = mergeUsage(current, normalized);
    if (merged !== current) scan.usage.set(key, merged);
}

function recordLinkedUrls(scan: ProjectStorageScan, storageKey: string, value: Record<string, unknown>) {
    if (!isCollectableStorageKey(storageKey)) return;
    const linked = scan.linkedUrls.get(storageKey) || new Set<string>();
    for (const field of ["content", "dataUrl", "url", "previewUrl", "coverUrl"]) {
        const fieldValue = value[field];
        if (
            typeof fieldValue === "string" &&
            fieldValue &&
            fieldValue !== storageKey &&
            !fieldValue.startsWith("data:") &&
            (fieldValue.startsWith("blob:") || fieldValue.startsWith("http://") || fieldValue.startsWith("https://") || fieldValue.startsWith("/"))
        ) {
            linked.add(fieldValue);
        }
    }
    if (linked.size) scan.linkedUrls.set(storageKey, linked);
}

function scanStorage(value: unknown, parentKey: string, currentUsage: StorageUsage, scan: ProjectStorageScan) {
    if (typeof value === "string") {
        if (parentKey === "references" || parentKey === "images") recordStorageKey(scan, value, "image");
        else if (isCollectableStorageKey(value)) recordStorageKey(scan, value, currentUsage);
        return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
        const arrayUsage = parentKey === "references" || parentKey === "images" ? "image" : currentUsage;
        value.forEach((item) => scanStorage(item, parentKey, arrayUsage, scan));
        return;
    }
    const objectValue = value as Record<string, unknown>;
    const objectUsage =
        objectUsageFromType(objectValue.type) ||
        objectUsageFromType(objectValue.kind) ||
        currentUsage;
    const storageKey = typeof objectValue.storageKey === "string" ? objectValue.storageKey : "";
    if (storageKey && isCollectableStorageKey(storageKey)) {
        recordStorageKey(scan, storageKey, objectUsage);
        recordLinkedUrls(scan, storageKey, objectValue);
    }
    for (const [key, child] of Object.entries(objectValue)) {
        if (key === "storageKey" && typeof child === "string") continue;
        scanStorage(child, key, objectUsage, scan);
    }
}

function scanProjectStorage(project: CanvasProject): ProjectStorageScan {
    const scan: ProjectStorageScan = { keys: new Set(), usage: new Map(), linkedUrls: new Map() };
    scanStorage(project, "", "unknown", scan);
    return scan;
}

function mergeScan(target: ProjectStorageScan, source: ProjectStorageScan) {
    source.keys.forEach((key) => target.keys.add(key));
    source.usage.forEach((usage, key) => target.usage.set(key, mergeUsage(target.usage.get(key), usage)));
    source.linkedUrls.forEach((urls, key) => {
        const merged = target.linkedUrls.get(key) || new Set<string>();
        urls.forEach((url) => merged.add(url));
        target.linkedUrls.set(key, merged);
    });
}

/**
 * 导出时对云端键做本地键重映射：把整个画布副本深拷贝后替换所有出现的 storageKey / references 字符串，
 * 并清掉指向旧云端 URL 或临时 blob 的内容字段（导入后由本地 storageKey 重新解析，不依赖源账号、源域名或会话地址）。
 * 不改动传入的源画布对象。
 */
function remapProjectStorage(project: CanvasProject, keyMap: Map<string, string>, linkedUrls: Map<string, Set<string>>): CanvasProject {
    const remapValue = (value: unknown, parentKey: string): unknown => {
        if (typeof value === "string") return keyMap.get(value) ?? value;
        if (!value || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map((item) => remapValue(item, parentKey));
        const source = value as Record<string, unknown>;
        const sourceKey = typeof source.storageKey === "string" ? source.storageKey : "";
        const mappedKey = sourceKey ? keyMap.get(sourceKey) : undefined;
        const urls = sourceKey ? linkedUrls.get(sourceKey) : undefined;
        const result: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(source)) {
            const clearsUrl =
                typeof child === "string" &&
                Boolean(mappedKey) &&
                (key === "content" || key === "dataUrl" || key === "url" || key === "previewUrl" || key === "coverUrl") &&
                (child.startsWith("blob:") || Boolean(urls?.has(child)));
            result[key] = clearsUrl ? "" : remapValue(child, key);
        }
        return result;
    };
    return remapValue(project, "") as CanvasProject;
}

/**
 * 导出画布为 zip（projects.json + manifest.json + files/…）。
 * - 进度：每处理完一个素材 / 一个画布回调一次 onProgress，UI 可显示进度与当前画布，避免大画布导出看起来「卡死」
 * - 完整性：内容未加载完的画布直接报错，绝不导出空画布；本地 / 云端素材正文读取失败都汇总到 missing（带画布、storageKey 与原因），
 *   并写进 projects.json / manifest.json 的 missing 字段，导入端能定位到具体画布和素材
 * - 可移植：云端键会读取正文后改写成新的本地键，画布副本里的 storageKey / references / 内容 URL 同步重映射，不依赖源账号或源域名
 * - 一致性：同一素材只打一份；打包前按所有源画布校验清单与压缩包条目一一对应
 */
export async function exportCanvasProjects(inputProjects: CanvasProject[], fileName = "无限画布", options: CanvasExportOptions = {}): Promise<CanvasExportResult> {
    const { onProgress } = options;
    if (!inputProjects.length) throw new Error("没有可导出的画布");
    const projects = await ensureProjectsContent(inputProjects);

    // 逐个画布扫描素材引用：metadata.storageKey、references 数组、聊天引用对象、待处理请求里的引用都要收集；
    // 同一素材被多个画布引用只读一次、只打一份，但缺失会按画布分别记录，便于导入时定位。
    const projectScans = projects.map((project) => scanProjectStorage(project));
    const globalScan: ProjectStorageScan = { keys: new Set(), usage: new Map(), linkedUrls: new Map() };
    projectScans.forEach((scan) => mergeScan(globalScan, scan));
    const uniqueKeys = [...globalScan.keys];
    const ownerOfKey = new Map<string, string>();
    projects.forEach((project, index) => {
        projectScans[index].keys.forEach((key) => {
            if (ownerOfKey.has(key)) return;
            ownerOfKey.set(key, project.title || project.id);
        });
    });

    const totalProjects = projects.length;
    const totalFiles = uniqueKeys.length;
    const progress = { processedProjects: 0, processedFiles: 0 };
    const report = (projectTitle: string) => onProgress?.({ ...progress, totalProjects, totalFiles, projectTitle });
    report(projects[0]?.title || "");

    const assetBySourceKey = new Map<string, CanvasExportAsset>();
    const keyMap = new Map<string, string>();
    const missingReasonByKey = new Map<string, string>();
    const assetBlobs: { asset: CanvasExportAsset; blob: Blob }[] = [];
    const takenPaths = new Set<string>();
    const usedLocalKeys = new Set<string>(uniqueKeys.filter((key) => isPortableStorageKey(key)));

    for (const key of uniqueKeys) {
        const title = ownerOfKey.get(key) || "";
        const usage = globalScan.usage.get(key) || "unknown";
        let blob: Blob | null = null;
        let failureReason = "";
        try {
            blob = await readStorageBlob(key);
        } catch (error) {
            failureReason = error instanceof Error && error.message ? error.message : "素材读取失败";
        }
        progress.processedFiles += 1;
        report(title);
        if (!blob) {
            missingReasonByKey.set(key, failureReason || "素材读取失败");
            continue;
        }
        const mimeType = inferMimeType(key, blob.type || "", usage);
        let newKey: string;
        if (isPortableStorageKey(key)) {
            newKey = key;
            keyMap.set(key, newKey);
        } else {
            const prefix = portableStorageKeyPrefixForMime(mimeType, usage);
            do {
                newKey = `${prefix}:${nanoid()}`;
            } while (usedLocalKeys.has(newKey));
            usedLocalKeys.add(newKey);
            keyMap.set(key, newKey);
        }
        const asset: CanvasExportAsset = {
            storageKey: newKey,
            path: uniqueAssetPath(newKey, mimeType, takenPaths),
            mimeType,
            bytes: blob.size,
        };
        assetBySourceKey.set(key, asset);
        assetBlobs.push({ asset, blob });
    }

    // 缺失按画布逐个记录：同一个素材被多个画布引用时，每个画布都能定位到自己缺的那个 key。
    const exportedProjects: CanvasProjectExportItem[] = [];
    const missing: CanvasExportMissing[] = [];
    for (let projectIndex = 0; projectIndex < projects.length; projectIndex += 1) {
        const project = projects[projectIndex];
        const files: CanvasExportAsset[] = [];
        const projectMissing: string[] = [];
        projectScans[projectIndex].keys.forEach((key) => {
            const asset = assetBySourceKey.get(key);
            if (asset) {
                files.push(asset);
                return;
            }
            projectMissing.push(key);
            missing.push({
                projectId: project.id,
                title: project.title || project.id,
                storageKey: key,
                reason: missingReasonByKey.get(key) || "素材读取失败",
            });
        });
        exportedProjects.push({
            project: remapProjectStorage(project, keyMap, globalScan.linkedUrls),
            files,
            missing: projectMissing,
        });
        progress.processedProjects += 1;
        report(project.title || "");
    }
    report(projects[projects.length - 1]?.title || "");

    const exportedAt = new Date().toISOString();
    const data: CanvasExportFile = { app: "infinite-canvas", version: 3, exportedAt, projects: exportedProjects };
    const manifest: CanvasExportManifest = {
        app: "infinite-canvas",
        version: 3,
        exportedAt,
        projectCount: exportedProjects.length,
        fileCount: assetBlobs.length,
        totalBytes: assetBlobs.reduce((sum, item) => sum + item.asset.bytes, 0),
        files: assetBlobs.map((item) => item.asset),
        projects: exportedProjects.map((item) => ({
            id: item.project.id,
            title: item.project.title || item.project.id,
            files: item.files.map((file) => file.path),
            missing: item.missing || [],
        })),
    };

    const entries: { name: string; data: BlobPart }[] = [
        { name: CANVAS_EXPORT_PROJECTS_FILE, data: JSON.stringify(data, null, 2) },
        { name: CANVAS_EXPORT_MANIFEST_FILE, data: JSON.stringify(manifest, null, 2) },
        ...assetBlobs.map((item) => ({ name: item.asset.path, data: item.blob })),
    ];
    // 打包前自检：清单与压缩包条目必须一一对应，宁可报错也不给用户一份对不上的坏包。
    validateExportEntries(data, manifest, entries);

    const zip = await createZip(entries);
    saveAs(zip, `${safeFileName(fileName)}.zip`);
    return { projectCount: totalProjects, fileCount: assetBlobs.length, missing };
}

function validateExportEntries(data: CanvasExportFile, manifest: CanvasExportManifest, entries: { name: string; data: BlobPart }[]) {
    const entryNames = new Set<string>();
    for (const entry of entries) {
        if (entryNames.has(entry.name)) throw new Error(`导出校验失败：压缩包内文件重名（${entry.name}）`);
        entryNames.add(entry.name);
    }
    const manifestFileByPath = new Map<string, CanvasExportAsset>();
    const manifestKeys = new Set<string>();
    for (const file of manifest.files) {
        if (manifestFileByPath.has(file.path)) throw new Error(`导出校验失败：清单里文件重复（${file.path}）`);
        manifestFileByPath.set(file.path, file);
        if (!isPortableStorageKey(file.storageKey)) throw new Error(`导出校验失败：清单里出现不可导入的素材键（${file.storageKey}）`);
        if (manifestKeys.has(file.storageKey)) throw new Error(`导出校验失败：清单里素材键重复（${file.storageKey}）`);
        manifestKeys.add(file.storageKey);
        if (!entryNames.has(file.path)) throw new Error(`导出校验失败：清单里的文件没有打进压缩包（${file.path}）`);
    }
    const assetEntryNames = entries.map((entry) => entry.name).filter((name) => name !== CANVAS_EXPORT_PROJECTS_FILE && name !== CANVAS_EXPORT_MANIFEST_FILE);
    if (assetEntryNames.length !== manifest.files.length) throw new Error("导出校验失败：压缩包素材数量与清单不一致");
    for (const name of assetEntryNames) {
        if (!manifestFileByPath.has(name)) throw new Error(`导出校验失败：压缩包里有清单之外的文件（${name}）`);
    }
    if (manifest.fileCount !== manifest.files.length || manifest.projectCount !== data.projects.length) throw new Error("导出校验失败：清单计数不一致");
    if (manifest.projects.length !== data.projects.length) throw new Error("导出校验失败：清单里的画布数量与数据不一致");

    for (let index = 0; index < data.projects.length; index += 1) {
        const item = data.projects[index];
        const manifestProject = manifest.projects[index];
        if (!manifestProject || manifestProject.id !== item.project.id) throw new Error(`导出校验失败：画布「${item.project.title || item.project.id}」在清单中缺失或顺序不一致`);
        const expectedPaths = item.files.map((file) => file.path);
        if (expectedPaths.length !== manifestProject.files.length || expectedPaths.some((path, pathIndex) => path !== manifestProject.files[pathIndex])) {
            throw new Error(`导出校验失败：画布「${item.project.title || item.project.id}」的素材清单与数据不一致`);
        }
        const expectedMissing = item.missing || [];
        if (expectedMissing.length !== manifestProject.missing.length || expectedMissing.some((key, keyIndex) => key !== manifestProject.missing[keyIndex])) {
            throw new Error(`导出校验失败：画布「${item.project.title || item.project.id}」的缺失素材清单与数据不一致`);
        }
        for (const file of item.files) {
            const listed = manifestFileByPath.get(file.path);
            if (!listed || listed.storageKey !== file.storageKey) throw new Error(`导出校验失败：画布「${item.project.title || item.project.id}」引用的素材与清单不一致（${file.path}）`);
        }
        // 按所有源画布（重映射后的可移植副本）反查引用：任何一个可收集的素材键都必须出现在 files 或 missing 中，
        // 防止某个引用被漏打包却在界面上显示导出成功。
        const referencedKeys = new Set(scanProjectStorage(item.project).keys);
        const exportedKeys = new Set(item.files.map((file) => file.storageKey));
        const declaredMissing = new Set(expectedMissing);
        for (const key of referencedKeys) {
            if (exportedKeys.has(key) || declaredMissing.has(key)) continue;
            throw new Error(`导出校验失败：画布「${item.project.title || item.project.id}」引用的素材 ${key} 未纳入清单，请重试导出`);
        }
    }
}

function uniqueAssetPath(storageKey: string, mimeType: string, taken: Set<string>) {
    const extension = fileExtension(mimeType, storageKey);
    const base = `files/${safeFileName(storageKey)}.${extension}`;
    if (!taken.has(base)) {
        taken.add(base);
        return base;
    }
    let index = 2;
    while (taken.has(`${base}-${index}`)) index += 1;
    const path = `${base}-${index}`;
    taken.add(path);
    return path;
}

function safeFileName(value: string) {
    return value.replace(/[\\/:*?"<>|]/g, "_");
}

function fileExtension(mimeType: string, storageKey: string) {
    const type = mimeType.toLowerCase();
    if (type.includes("png")) return "png";
    if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
    if (type.includes("webp")) return "webp";
    if (type.includes("gif")) return "gif";
    if (type.includes("svg")) return "svg";
    if (type.includes("webm")) return "webm";
    if (type.includes("quicktime")) return "mov";
    if (type.includes("audio/")) {
        if (type.includes("mpeg") || type.includes("mp3")) return "mp3";
        if (type.includes("wav")) return "wav";
        if (type.includes("ogg")) return "ogg";
        if (type.includes("aac")) return "aac";
        if (type.includes("flac")) return "flac";
        if (type.includes("mp4") || type.includes("m4a")) return "m4a";
    }
    if (type.includes("video/mp4")) return "mp4";
    return storageKey.startsWith("image:") ? "png" : "bin";
}
