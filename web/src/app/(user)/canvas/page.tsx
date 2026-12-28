"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { App, Button } from "antd";
import { Download, FileUp, Plus } from "lucide-react";

import { readZip } from "@/lib/zip";
import { setMediaBlob } from "@/services/file-storage";
import { setImageBlob } from "@/services/image-storage";
import { CanvasDeleteProjectsDialog } from "./components/canvas-delete-projects-dialog";
import { CanvasProjectCard } from "./components/canvas-project-card";
import { CANVAS_EXPORT_MANIFEST_FILE, CANVAS_EXPORT_PROJECTS_FILE, type CanvasExportFile, type CanvasExportManifest } from "./export-types";
import { useCanvasStore } from "./stores/use-canvas-store";
import { useCanvasUiStore } from "./stores/use-canvas-ui-store";
import { exportCanvasProjects } from "./utils/canvas-export";
import { collectPortableStorageKeys, isPortableStorageKey } from "./utils/canvas-storage-keys";

// 每次导出 / 导入用独立的消息 key：路由跳转或重新进入页面后再操作，不会沿用上一次的进度 / 错误 / 成功提示。
let canvasOperationSeq = 0;

export default function CanvasPage() {
    const { message } = App.useApp();
    const router = useRouter();
    const inputRef = useRef<HTMLInputElement>(null);
    const importingRef = useRef(false);
    const [importing, setImporting] = useState(false);
    const [exporting, setExporting] = useState(false);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const projects = useCanvasStore((state) => state.projects);
    const createProject = useCanvasStore((state) => state.createProject);
    const importProject = useCanvasStore((state) => state.importProject);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);

    const enterProject = (id: string) => {
        router.push(`/canvas/${id}`);
    };
    const createAndEnter = () => enterProject(createProject(`无限画布 ${projects.length + 1}`));
    // 导出：loading 文案随进度原地更新，大画布导出有反馈；导出结束按缺失素材情况给出成功/警告。
    const exportSelected = async () => {
        if (exporting) return;
        const targets = projects.filter((project) => selectedIds.includes(project.id));
        if (!targets.length) return;
        setExporting(true);
        const key = `canvas-export-${++canvasOperationSeq}`;
        message.loading({ content: "正在准备导出…", key, duration: 0 });
        try {
            const result = await exportCanvasProjects(targets, `无限画布-${targets.length}个项目`, {
                onProgress: ({ processedFiles, totalFiles, projectTitle }) => {
                    message.loading({ content: `正在打包「${projectTitle}」：${processedFiles}/${totalFiles} 个素材`, key, duration: 0 });
                },
            });
            if (result.missing.length) {
                const detail = result.missing
                    .slice(0, 2)
                    .map((item) => `「${item.title}」${item.storageKey}${item.reason ? `（${item.reason}）` : ""}`)
                    .join("；");
                message.warning({ content: `已导出 ${result.projectCount} 个画布，但有 ${result.missing.length} 个素材无法读取，未打入压缩包：${detail}${result.missing.length > 2 ? " 等" : ""}`, key, duration: 6 });
            }
            else message.success({ content: `已导出 ${result.projectCount} 个画布 / ${result.fileCount} 个素材`, key, duration: 2 });
        } catch (error) {
            message.error({ content: error instanceof Error ? error.message : "导出失败", key, duration: 4 });
        } finally {
            setExporting(false);
        }
    };
    // 导入：加并发保护（双击 / 重复选择不会导入两遍）；新包以 manifest.json 清单为准逐个校验，
    // 旧包（没有清单）退回 projects.json 里的 files。单个素材缺失 / 校验不过 / 写入失败只提示不中断，
    // 并把缺失定位到具体画布与 storageKey。
    const importCanvas = async (file?: File) => {
        if (!file || importingRef.current) return;
        importingRef.current = true;
        setImporting(true);
        const key = `canvas-import-${++canvasOperationSeq}`;
        message.loading({ content: `正在读取「${file.name}」…`, key, duration: 0 });
        try {
            const zip = await readZip(file);
            const projectFile = zip.get(CANVAS_EXPORT_PROJECTS_FILE);
            if (!projectFile) throw new Error("压缩包里缺少 projects.json");
            let data: CanvasExportFile;
            try {
                data = JSON.parse(await projectFile.text()) as CanvasExportFile;
            } catch {
                throw new Error("projects.json 已损坏（不是有效的 JSON）");
            }
            const sourceProjects = (Array.isArray(data?.projects) ? data.projects : []).filter((item) => item && typeof item.project === "object" && item.project);
            if (!sourceProjects.length) throw new Error("压缩包里没有可导入的画布");

            // 清单：新导出的包都有；旧备份 / 清单损坏时退回 projects.json 的 files 列表。
            const manifestBlob = zip.get(CANVAS_EXPORT_MANIFEST_FILE);
            let manifest: CanvasExportManifest | null = null;
            let manifestDamaged = false;
            if (manifestBlob) {
                try {
                    const parsed = JSON.parse(await manifestBlob.text()) as CanvasExportManifest;
                    if (parsed && Array.isArray(parsed.files)) manifest = parsed;
                    else manifestDamaged = true;
                } catch {
                    manifestDamaged = true;
                }
            }

            type ImportCandidate = { storageKey: string; path: string; mimeType?: string; bytes?: number };
            const isSafeAssetPath = (path: unknown): path is string =>
                typeof path === "string" && path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..");
            const candidates: ImportCandidate[] = [];
            const seenPaths = new Set<string>();
            const seenStorageKeys = new Set<string>();
            const addCandidate = (candidate: ImportCandidate) => {
                if (!isSafeAssetPath(candidate.path) || seenPaths.has(candidate.path)) return;
                seenPaths.add(candidate.path);
                // 同一个合法 storageKey 在损坏 / 被改过的清单里出现多次时只认第一条，避免相互覆盖。
                if (isPortableStorageKey(candidate.storageKey)) {
                    if (seenStorageKeys.has(candidate.storageKey)) return;
                    seenStorageKeys.add(candidate.storageKey);
                }
                candidates.push(candidate);
            };
            if (manifest) {
                manifest.files.forEach((asset) => {
                    if (asset && typeof asset.path === "string") addCandidate({ storageKey: asset.storageKey, path: asset.path, mimeType: asset.mimeType, bytes: asset.bytes });
                });
            } else {
                for (const item of sourceProjects) {
                    for (const asset of Array.isArray(item.files) ? item.files : []) {
                        if (asset && typeof asset.path === "string") addCandidate({ storageKey: asset.storageKey, path: asset.path, mimeType: asset.mimeType, bytes: asset.bytes });
                    }
                }
            }

            const results = await Promise.all(
                candidates.map(async (asset) => {
                    // 只允许写入 image: / file: / video: / audio: / asset-media: 这类本地存储键，也不允许把清单 / 数据文件当成素材写入
                    if (!isPortableStorageKey(asset.storageKey) || asset.path === CANVAS_EXPORT_PROJECTS_FILE || asset.path === CANVAS_EXPORT_MANIFEST_FILE) return { ok: false, path: asset.path, storageKey: String(asset.storageKey) };
                    const blob = zip.get(asset.path);
                    if (!blob) return { ok: false, path: asset.path, storageKey: asset.storageKey };
                    // 清单里声明了大小就核对：大小对不上说明压缩包损坏 / 条目被替换，不写进本地存储
                    if (typeof asset.bytes === "number" && asset.bytes > 0 && blob.size !== asset.bytes) return { ok: false, path: asset.path, storageKey: asset.storageKey };
                    const typedBlob = blob.type ? blob : blob.slice(0, blob.size, asset.mimeType || "");
                    try {
                        await (asset.storageKey.startsWith("image:") ? setImageBlob(asset.storageKey, typedBlob) : setMediaBlob(asset.storageKey, typedBlob));
                        return { ok: true, path: asset.path, storageKey: asset.storageKey };
                    } catch {
                        return { ok: false, path: asset.path, storageKey: asset.storageKey };
                    }
                }),
            );
            const restoredFiles = results.filter((result) => result.ok).length;
            const restoredKeys = new Set(results.filter((result) => result.ok).map((result) => result.storageKey));
            const failedByPath = new Map(results.filter((result) => !result.ok).map((result) => [result.path, result.storageKey]));

            const importedCount = sourceProjects.map((item) => importProject(item.project)).length;
            if (!importedCount) throw new Error("压缩包里没有可导入的画布");

            // 缺失定位：导出时就拿不到的（missing 字段）+ 这次恢复失败的，按画布汇总
            const missingByProject = new Map<string, { title: string; keys: string[] }>();
            const addMissing = (projectId: string, title: string, keys: unknown) => {
                if (!Array.isArray(keys)) return;
                const entry = missingByProject.get(projectId) || { title, keys: [] };
                keys.forEach((value) => {
                    if (typeof value === "string" && value && !entry.keys.includes(value)) entry.keys.push(value);
                });
                missingByProject.set(projectId, entry);
            };
            if (manifest) {
                (Array.isArray(manifest.projects) ? manifest.projects : []).forEach((item) => {
                    if (!item || typeof item.id !== "string") return;
                    // 只列恢复失败的素材（path 命中 failedByPath）；导出时就缺的已经记在 item.missing 里
                    const failedKeys = (Array.isArray(item.files) ? item.files : []).map((path) => (typeof path === "string" ? failedByPath.get(path) : undefined)).filter((value): value is string => Boolean(value));
                    addMissing(item.id, String(item.title || item.id), [...(Array.isArray(item.missing) ? item.missing : []), ...failedKeys]);
                });
            } else {
                for (const item of sourceProjects) {
                    const failedKeys = (Array.isArray(item.files) ? item.files : []).filter((asset) => asset && typeof asset.path === "string" && failedByPath.has(asset.path)).map((asset) => failedByPath.get(asset.path) as string);
                    addMissing(String(item.project.id), item.project.title || String(item.project.id), [...(Array.isArray(item.missing) ? item.missing : []), ...failedKeys]);
                }
            }
            // 按所有源画布反查：项目内容里实际引用的每个本地素材键，必须已经恢复成功或在 missing 里登记。
            // 这样即使清单漏写 / 被改过、旧备份缺 files 列表，也不会把缺素材的导入显示成完全成功。
            for (const item of sourceProjects) {
                const projectId = String(item.project.id);
                const title = item.project.title || projectId;
                const referencedKeys = collectPortableStorageKeys(item.project);
                const missingKeys = [...referencedKeys].filter((key) => !restoredKeys.has(key));
                if (!missingKeys.length) continue;
                const entry = missingByProject.get(projectId) || { title, keys: [] };
                missingKeys.forEach((key) => {
                    if (!entry.keys.includes(key)) entry.keys.push(key);
                });
                missingByProject.set(projectId, entry);
            }
            const missingEntries = [...missingByProject.values()].filter((entry) => entry.keys.length);
            const missingTotal = missingEntries.reduce((sum, entry) => sum + entry.keys.length, 0);
            const missingDetail = missingEntries
                .slice(0, 3)
                .map((entry) => `「${entry.title}」缺 ${entry.keys.length} 个素材（${entry.keys.slice(0, 3).join("、")}${entry.keys.length > 3 ? " 等" : ""}）`)
                .join("；");
            const missingMore = missingEntries.length > 3 ? ` 等 ${missingEntries.length} 个画布` : "";

            // 清单与画布内容对不上（projects.json 引用的文件和 manifest 不是同一批）：只提示，仍按清单恢复
            let inconsistentCount = 0;
            if (manifest) {
                if (typeof manifest.projectCount === "number" && manifest.projectCount !== sourceProjects.length) inconsistentCount += 1;
                const keyByPath = new Map<string, string>();
                manifest.files.forEach((asset) => {
                    if (asset && typeof asset.path === "string" && typeof asset.storageKey === "string") keyByPath.set(asset.path, asset.storageKey);
                });
                for (const item of sourceProjects) {
                    for (const asset of Array.isArray(item.files) ? item.files : []) {
                        if (!asset || keyByPath.get(asset.path) !== asset.storageKey) inconsistentCount += 1;
                    }
                }
            }

            if (missingTotal) {
                message.warning({
                    content: `已导入 ${importedCount} 个画布，但 ${missingTotal} 个素材文件缺失或恢复失败：${missingDetail}${missingMore}。这些素材不会出现在本地，相关节点可能无法显示。`,
                    key,
                    duration: 6,
                });
            } else if (manifestDamaged) {
                message.warning({ content: `已导入 ${importedCount} 个画布 / ${restoredFiles} 个素材（压缩包清单已损坏，已按画布内容恢复）`, key, duration: 4 });
            } else if (inconsistentCount) {
                message.warning({ content: `已导入 ${importedCount} 个画布 / ${restoredFiles} 个素材（清单与画布引用有 ${inconsistentCount} 处不一致，已按清单恢复）`, key, duration: 4 });
            } else {
                message.success({ content: `已导入 ${importedCount} 个画布 / ${restoredFiles} 个素材`, key, duration: 2 });
            }
        } catch (error) {
            const detail = error instanceof Error && error.message ? `：${error.message}` : "";
            message.error({ content: `导入失败${detail}，请选择有效的画布压缩包`, key, duration: 4 });
        } finally {
            importingRef.current = false;
            setImporting(false);
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    return (
        <main className="h-full overflow-auto bg-background text-stone-950 dark:text-stone-100">
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-10">
                <header className="flex flex-wrap items-end justify-between gap-4 border-b border-stone-200 pb-6 dark:border-stone-800">
                    <div>
                        <p className="text-xs text-stone-500">画布库</p>
                        <h1 className="mt-3 text-3xl font-semibold">无限画布</h1>
                    </div>
                    <div className="flex items-center gap-2">
                        {selectedIds.length ? (
                            <>
                                <Button disabled={!hydrated} loading={exporting} icon={<Download className="size-4" />} onClick={() => void exportSelected()}>
                                    导出选中
                                </Button>
                                <Button disabled={!hydrated} onClick={() => setDeleteIds(selectedIds)}>
                                    删除选中
                                </Button>
                            </>
                        ) : null}
                        {projects.length ? (
                            <Button disabled={!hydrated} onClick={() => setDeleteIds(projects.map((project) => project.id))}>
                                删除全部
                            </Button>
                        ) : null}
                        <Button disabled={!hydrated} loading={importing} icon={<FileUp className="size-4" />} onClick={() => inputRef.current?.click()}>
                            导入画布
                        </Button>
                        <Button disabled={!hydrated} type="primary" icon={<Plus className="size-4" />} onClick={createAndEnter}>
                            新建画布
                        </Button>
                    </div>
                </header>

                {!hydrated ? (
                    <section className="flex min-h-[360px] items-center justify-center border-y border-stone-200 text-sm text-stone-500 dark:border-stone-800">正在加载画布...</section>
                ) : projects.length ? (
                    <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
                        {projects.map((project) => (
                            <CanvasProjectCard key={project.id} project={project} />
                        ))}
                    </div>
                ) : (
                    <section className="flex min-h-[360px] flex-col items-center justify-center border-y border-stone-200 text-center dark:border-stone-800">
                        <h2 className="text-xl font-medium">还没有画布</h2>
                        <p className="mt-3 text-sm text-stone-500">新建一个画布后，就可以独立保存节点、连线和画布外观。</p>
                        <Button type="primary" className="mt-6" icon={<Plus className="size-4" />} onClick={createAndEnter}>
                            新建画布
                        </Button>
                    </section>
                )}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog />
        </main>
    );
}
