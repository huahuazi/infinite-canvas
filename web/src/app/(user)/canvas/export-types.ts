import type { CanvasProject } from "./stores/use-canvas-store";

/** 压缩包内文件名：画布数据 / 素材清单 */
export const CANVAS_EXPORT_PROJECTS_FILE = "projects.json";
export const CANVAS_EXPORT_MANIFEST_FILE = "manifest.json";

export type CanvasExportFile = {
    app: "infinite-canvas";
    version: 3;
    exportedAt: string;
    projects: CanvasProjectExportItem[];
};

export type CanvasProjectExportItem = {
    project: CanvasProject;
    files: CanvasExportAsset[];
    /** 导出时就已经拿不到本地文件的 storageKey（节点里仍引用着它们） */
    missing?: string[];
};

export type CanvasExportAsset = {
    storageKey: string;
    path: string;
    mimeType: string;
    bytes: number;
};

/**
 * 素材清单：和 projects.json 一起打进压缩包。
 * 导入时以清单为准逐个校验（文件在不在压缩包里、大小是否对得上），
 * 避免「清单说有、压缩包里没有」或者画布 JSON 被改过后指到错误文件。
 */
export type CanvasExportManifest = {
    app: "infinite-canvas";
    version: 3;
    exportedAt: string;
    projectCount: number;
    fileCount: number;
    totalBytes: number;
    /** 压缩包里实际写入的素材文件（同一 storageKey 只存一份） */
    files: CanvasExportAsset[];
    /** 每个画布引用了哪些素材；missing 是导出时本地就已经拿不到的 storageKey */
    projects: Array<{
        id: string;
        title: string;
        files: string[];
        missing: string[];
    }>;
};

/** 导出时发现：某个画布引用的本地素材已经取不到 */
export type CanvasExportMissing = {
    projectId: string;
    title: string;
    storageKey: string;
    /** 读取失败的具体原因（本地不存在 / 云端接口失败 / WebDAV 未配置等） */
    reason?: string;
};
