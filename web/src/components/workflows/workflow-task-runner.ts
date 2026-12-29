"use client";

import localforage from "localforage";
import { nanoid } from "nanoid";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { getWorkflowImageReceipt, postWorkflowImages, subscribeWorkflowImageReceipts } from "@/lib/canvas-workflow-bridge";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { batchCanvasImageTaskStatus, createCanvasImageTask, requestEdit, requestGeneration, type CanvasImageTask } from "@/services/api/image";
import { saveImageGenerationLogs } from "@/services/api/generation-logs";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import type { AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";

import { getWorkflowIdentityScope } from "./workflow-identity";

export type WorkflowGenerationConfig = Pick<
    AiConfig,
    "model" | "imageModel" | "imageChannelId" | "quality" | "size" | "count" | "apiMode" | "timeout" | "streamImages" | "streamPartialImages" | "responseFormatB64Json" | "codexCli"
> & {
    systemPrompt: string;
    promptTemplate: string;
    negativePrompt: string;
};

export type WorkflowRunResult = {
    id: string;
    workflowId: string;
    workflowName: string;
    prompt: string;
    imageUrl: string;
    storageKey: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
    durationMs: number;
    createdAt: number;
};

export type WorkflowExecutionMode = "local" | "remote";
export type WorkflowTaskStatus = "queued" | "running" | "partial" | "success" | "failed";
export type WorkflowChildStatus = "queued" | "submitting" | "running" | "success" | "failed";

export type WorkflowRunSpec = {
    generationConfig: WorkflowGenerationConfig;
    model: string;
    apiMode: AiConfig["apiMode"];
    channelId: string;
};

export type WorkflowTaskChild = {
    id: string;
    index: number;
    status: WorkflowChildStatus;
    prompt: string;
    attempt: number;
    clientTaskId?: string;
    backendTaskId?: string;
    backendTask?: CanvasImageTask;
    logId?: string;
    logCategoryId?: string;
    images: WorkflowRunResult[];
    previousImages?: WorkflowRunResult[];
    error?: string;
    cancelled?: boolean;
    startedAt?: number;
    endedAt?: number;
    durationMs?: number;
    pollMisses?: number;
};

export type WorkflowTask = {
    id: string;
    status: WorkflowTaskStatus;
    workflowId: string;
    workflowName: string;
    historyCategory?: string;
    logTitle?: string;
    prompt: string;
    inputs: Record<string, string>;
    references: ReferenceImage[];
    model: string;
    apiMode: AiConfig["apiMode"];
    config: WorkflowGenerationConfig;
    count: number;
    startedAt: number;
    endedAt?: number;
    durationMs?: number;
    images: WorkflowRunResult[];
    error?: string;
    seriesTitle?: string;
    seriesIndex?: number;
    seriesDraftId?: string;
    dedupeKey?: string;
    itemId?: string;
    itemFingerprint?: string;
    executionMode: WorkflowExecutionMode;
    runSpec: WorkflowRunSpec;
    logConfig: WorkflowGenerationConfig & Partial<Pick<AiConfig, "channelMode" | "activeChannelId" | "imageChannelId">>;
    outputProjectId?: string;
    /** 已确认回填到画布的结果 id（仅画布 ack 后写入，排队中不写入）。 */
    deliveredImageIds?: string[];
    /** 按「图片 × 目标画布」记录投递队列与回填状态；同一张图重送复用 imageId。 */
    deliveries?: WorkflowImageDelivery[];
    source: "workflow" | "ecommerce";
    children: WorkflowTaskChild[];
};

export type WorkflowImageDeliveryStatus = "queued" | "delivered";

export type WorkflowImageDelivery = {
    imageId: string;
    projectId: string;
    status: WorkflowImageDeliveryStatus;
    queuedAt: number;
    /** 只有收到目标画布针对该图片的回执后才写入；未确认时保持 queued。 */
    deliveredAt?: number;
};

export type WorkflowTaskInput = {
    workflowId: string;
    workflowName: string;
    historyCategory?: string;
    logTitle?: string;
    prompt: string;
    inputs: Record<string, string>;
    references: ReferenceImage[];
    config: WorkflowGenerationConfig;
    logConfig: WorkflowTask["logConfig"];
    model: string;
    apiMode: AiConfig["apiMode"];
    count?: number;
    executionMode: WorkflowExecutionMode;
    runSpec: WorkflowRunSpec;
    seriesTitle?: string;
    seriesIndex?: number;
    seriesDraftId?: string;
    dedupeKey?: string;
    itemId?: string;
    /** 生成任务对应的方案指纹（电商套图用于判断历史结果是否仍匹配当前输入）。 */
    itemFingerprint?: string;
    outputProjectId?: string;
    source?: "workflow" | "ecommerce";
};

export type WorkflowHistoryLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: WorkflowTask["logConfig"];
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: "生成中" | "成功" | "失败";
    images: Array<{ id: string; dataUrl: string; storageKey: string; durationMs: number; width: number; height: number; bytes: number; mimeType: string }>;
    thumbnails: string[];
    errors: string[];
    errorDetails?: string[];
    categoryIds: string[];
    workflowId: string;
    workflowName: string;
    workflowInputs: Record<string, unknown>;
    task?: CanvasImageTask;
    lastPolledAt?: number;
};

type GenerationCategory = { id: string; name: string; createdAt: number };

export const WORKFLOW_TASK_STORE_KEY = "infinite-canvas:workflow-tasks-v1";
export const ECOMMERCE_TASK_STORE_KEY = "infinite-canvas:ecommerce-tasks-v1";
export const WORKFLOW_DEFAULT_CONCURRENCY = 3;
export const WORKFLOW_MAX_CONCURRENCY = 6;
export const WORKFLOW_MAX_ACTION_TASKS = 20;
export const WORKFLOW_MAX_ACTION_IMAGES = 40;
const WORKFLOW_POLL_INTERVAL_MS = 5000;
const WORKFLOW_STORED_TASK_LIMIT = 60;
const LOG_STORE_KEY = "infinite-canvas:image_generation_logs";
const CATEGORY_STORE_KEY = "infinite-canvas:image_generation_categories";

const taskStore = localforage.createInstance({ name: "infinite-canvas", storeName: "workflow_tasks" });
const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
const categoryStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_categories" });

const EMPTY_TASKS: WorkflowTask[] = [];
function taskDeliveryImages(task: WorkflowTask) {
    return task.images.filter((image) => Boolean(image.imageUrl || image.storageKey));
}

function normalizeDeliveries(raw: WorkflowTask): WorkflowImageDelivery[] | undefined {
    const rawDeliveries = (raw as { deliveries?: unknown }).deliveries;
    if (Array.isArray(rawDeliveries)) {
        return rawDeliveries.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const value = item as Partial<WorkflowImageDelivery>;
            if (typeof value.imageId !== "string" || !value.imageId || typeof value.projectId !== "string" || !value.projectId) return [];
            // 旧版状态里的 messageId 与「收件箱消息消失即已回填」都不可信：状态原样载入后由 resumeDeliveries 按画布回执逐图重新核对。
            return [{
                imageId: value.imageId,
                projectId: value.projectId,
                status: value.status === "delivered" ? "delivered" : "queued",
                queuedAt: typeof value.queuedAt === "number" ? value.queuedAt : Date.now(),
                deliveredAt: typeof value.deliveredAt === "number" ? value.deliveredAt : undefined,
            }];
        });
    }
    // 旧版把「写入消息队列」直接记成 deliveredImageIds，无法区分是否真的回填。
    // 统一按待确认处理，加载时用回执逐图核对：有回执才算回填，没有则补发（画布按稳定 imageId 去重，不会重复建节点）。
    if (Array.isArray(raw.deliveredImageIds) && raw.outputProjectId && Array.isArray(raw.images) && raw.images.length) {
        const queuedAt = typeof raw.endedAt === "number" ? raw.endedAt : Date.now();
        const seen = new Set<string>();
        return raw.images.flatMap((image) => {
            if (!image || typeof image.id !== "string" || !image.id || seen.has(image.id)) return [];
            if (!image.imageUrl && !image.storageKey) return [];
            seen.add(image.id);
            return [{ imageId: image.id, projectId: raw.outputProjectId as string, status: "queued" as const, queuedAt }];
        });
    }
    return undefined;
}

/** 以画布本轮回执为唯一确认依据：旧回执（receivedAt 早于本次排队时间）不能证明本轮已收到。 */
function readImageReceipt(projectId: string, imageId: string, queuedAt?: number) {
    if (!projectId || !imageId) return null;
    try {
        const receipt = getWorkflowImageReceipt(projectId, imageId);
        if (!receipt) return null;
        if (typeof queuedAt === "number" && Number.isFinite(queuedAt) && receipt.receivedAt < queuedAt) return null;
        return receipt;
    } catch {
        return null;
    }
}

type WorkflowImageReceiptPayload = { targetProjectId?: unknown; projectId?: unknown; imageId?: unknown };

/** 兼容桥以「事件对象」或「(projectId, imageId) 两个参数」回调订阅者的写法。 */
function parseReceiptArgs(first: unknown, second?: unknown) {
    if (typeof first === "string" && typeof second === "string") {
        return { projectId: first.trim(), imageId: second.trim() };
    }
    if (first && typeof first === "object") {
        const value = first as WorkflowImageReceiptPayload;
        const projectId = typeof value.targetProjectId === "string" ? value.targetProjectId : typeof value.projectId === "string" ? value.projectId : "";
        return { projectId: projectId.trim(), imageId: typeof value.imageId === "string" ? value.imageId.trim() : "" };
    }
    return { projectId: "", imageId: "" };
}

export function normalizeWorkflowConcurrency(value: unknown) {
    return Math.max(1, Math.min(WORKFLOW_MAX_CONCURRENCY, Math.floor(Number(value)) || WORKFLOW_DEFAULT_CONCURRENCY));
}

export function isWorkflowTaskActive(task: WorkflowTask) {
    return task.status === "queued" || task.status === "running";
}

function isActiveChild(child: WorkflowTaskChild) {
    return child.status === "queued" || child.status === "submitting" || child.status === "running";
}

function isInFlightChild(child: WorkflowTaskChild) {
    return child.status === "submitting" || child.status === "running";
}

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : typeof error === "string" ? error : "生成失败";
}

function parseTaskTime(value: unknown) {
    if (typeof value === "number") return value > 100000000000 ? value : value * 1000;
    if (typeof value !== "string" || !value.trim()) return 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric > 100000000000 ? numeric : numeric * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function isCompletedRemoteTask(task: CanvasImageTask) {
    return Boolean(task.image_url || task.url) || ["completed", "complete", "done", "succeeded", "success"].includes((task.status || "").toLowerCase());
}

function isFailedRemoteTask(task: CanvasImageTask) {
    return ["failed", "fail", "error", "cancelled", "canceled"].includes((task.status || "").toLowerCase());
}

function cloneTask(task: WorkflowTask): WorkflowTask {
    return {
        ...task,
        inputs: { ...task.inputs },
        references: [...task.references],
        images: [...task.images],
        deliveredImageIds: task.deliveredImageIds ? [...task.deliveredImageIds] : undefined,
        deliveries: task.deliveries ? task.deliveries.map((delivery) => ({ ...delivery })) : undefined,
        children: task.children.map((child) => ({
            ...child,
            images: [...child.images],
            previousImages: child.previousImages ? [...child.previousImages] : undefined,
            backendTask: child.backendTask ? { ...child.backendTask } : undefined,
        })),
    };
}

function aggregateTask(task: WorkflowTask) {
    const images = task.children.flatMap((child) => child.images);
    const activeChildren = task.children.filter(isActiveChild);
    const inflight = task.children.filter(isInFlightChild);
    const successCount = task.children.filter((child) => child.status === "success").length;
    const failedChildren = task.children.filter((child) => child.status === "failed");
    const errors = Array.from(new Set(task.children.map((child) => child.error?.trim()).filter((item): item is string => Boolean(item))));
    task.images = images;
    task.error = errors.length ? errors.join("；") : undefined;
    if (activeChildren.length) {
        task.status = inflight.length ? "running" : "queued";
        task.endedAt = undefined;
        task.durationMs = Date.now() - task.startedAt;
        return;
    }
    // 优先使用子任务自己的结束时间，避免刷新页面/重新聚合时把历史任务的耗时改成“现在 - 开始时间”。
    const endedAt = Math.max(0, ...task.children.map((child) => child.endedAt || 0)) || Date.now();
    task.endedAt = endedAt;
    task.durationMs = Math.max(0, endedAt - task.startedAt);
    if (successCount > 0 && failedChildren.length > 0) task.status = "partial";
    else if (successCount > 0) task.status = "success";
    else task.status = "failed";
}

function normalizeStoredTask(raw: WorkflowTask): WorkflowTask {
    const now = Date.now();
    const count = Math.max(1, Math.min(10, Number(raw.count) || 1));
    const source = raw.source === "ecommerce" ? "ecommerce" : "workflow";
    const executionMode: WorkflowExecutionMode = raw.executionMode === "remote" ? "remote" : "local";
    const storedChildren = Array.isArray(raw.children) && raw.children.length ? raw.children : [];
    const children: WorkflowTaskChild[] = (storedChildren.length
        ? storedChildren
        : Array.from({ length: count }, (_, index) => ({
              id: nanoid(),
              index,
              // 旧版扁平任务没有 children；页面刷新时仍在 running 的旧任务不能自动重提，避免重复扣费。
              status: (raw.status === "success" ? "success" : raw.status === "failed" || raw.status === "partial" || raw.status === "running" ? "failed" : "queued") as WorkflowChildStatus,
              error: raw.status === "running" ? "页面刷新导致任务中断，请重试" : undefined,
              prompt: raw.prompt || "",
              attempt: 0,
              // 旧版任务没有 children，只有一个扁平的 images 数组；按 index 一一对应拆分，避免把全部图片复制给每个子任务。
              images: Array.isArray(raw.images) ? raw.images.slice(index, index + 1) : [],
              previousImages: undefined,
          }))
    ).map((child, index) => {
        const next: WorkflowTaskChild = {
            ...child,
            id: child.id || nanoid(),
            index: typeof child.index === "number" ? child.index : index,
            status: child.status || "queued",
            prompt: child.prompt || raw.prompt || "",
            attempt: Number(child.attempt) || 0,
            images: Array.isArray(child.images) ? child.images : [],
            previousImages: Array.isArray(child.previousImages) ? child.previousImages : undefined,
        };
        if (next.status === "submitting" || next.status === "running") {
            const canResumeRemote = executionMode === "remote" && Boolean(next.backendTaskId);
            if (!canResumeRemote) {
                if (next.previousImages?.length) {
                    // 重做过程中刷新页面：未完成的这次重做不能覆盖原成功结果，恢复上一次成功图片并按成功结算。
                    next.images = next.previousImages;
                    next.previousImages = undefined;
                    next.status = "success";
                    next.error = "页面刷新导致重做中断，已保留原结果";
                    next.endedAt = next.endedAt || Date.now();
                } else {
                    next.status = "failed";
                    next.error = "页面刷新导致任务中断，请重试";
                    next.endedAt = next.endedAt || Date.now();
                }
            } else {
                next.status = "running";
            }
        } else if (next.status === "queued" && next.previousImages?.length) {
            // 已进入重做但尚未真正发出的队列项：恢复原结果，避免刷新后继续重试覆盖旧图/重复扣费。
            next.images = next.previousImages;
            next.previousImages = undefined;
            next.status = "success";
            next.error = "页面刷新导致重做中断，已保留原结果";
            next.endedAt = next.endedAt || Date.now();
        }
        return next;
    });
    const fallbackConfig = raw.config || ({} as WorkflowGenerationConfig);
    const runSpec: WorkflowRunSpec = raw.runSpec || {
        generationConfig: fallbackConfig,
        model: raw.model || fallbackConfig.model || "",
        apiMode: raw.apiMode || fallbackConfig.apiMode || "images",
        channelId: raw.logConfig?.imageChannelId || raw.logConfig?.activeChannelId || "",
    };
    const storedDeliveries = normalizeDeliveries(raw) || [];
    const task: WorkflowTask = {
        ...raw,
        source,
        executionMode,
        count,
        status: raw.status || "queued",
        startedAt: raw.startedAt || now,
        inputs: raw.inputs || {},
        references: Array.isArray(raw.references) ? raw.references : [],
        images: Array.isArray(raw.images) ? raw.images : [],
        deliveredImageIds: Array.from(new Set(storedDeliveries.filter((delivery) => delivery.status === "delivered").map((delivery) => delivery.imageId))),
        deliveries: storedDeliveries,
        children,
        runSpec,
        logConfig: raw.logConfig || { ...fallbackConfig, channelMode: executionMode === "remote" ? "remote" : "local", activeChannelId: runSpec.channelId },
    };
    aggregateTask(task);
    // 重新加载已完成任务时沿用当初保存的结束时间与耗时（旧版任务没有 endedAt 时保持聚合结果）。
    if (raw.status !== "running" && typeof raw.endedAt === "number" && !isWorkflowTaskActive(task)) {
        task.endedAt = raw.endedAt;
        task.durationMs = Math.max(0, typeof raw.durationMs === "number" ? raw.durationMs : raw.endedAt - task.startedAt);
    }
    return task;
}

function serializeLog(log: WorkflowHistoryLog): WorkflowHistoryLog {
    const safeUrl = (value?: string) => (value && !value.startsWith("data:") && !value.startsWith("blob:") ? value : "");
    return {
        ...log,
        references: log.references.map((reference) => ({
            ...reference,
            dataUrl: safeUrl(reference.dataUrl),
            url: reference.storageKey ? "" : safeUrl(reference.url || reference.dataUrl),
        })),
        images: log.images.map((image) => ({
            ...image,
            dataUrl: image.storageKey ? "" : safeUrl(image.dataUrl),
        })),
        thumbnails: log.images.map((image) => (image.storageKey ? "" : safeUrl(image.dataUrl))),
    };
}

function buildTaskLog(task: WorkflowTask, child: WorkflowTaskChild, status: WorkflowHistoryLog["status"], categoryId: string): WorkflowHistoryLog {
    const images = status === "生成中" ? [] : child.images;
    const durationMs = Math.max(0, (child.endedAt || Date.now()) - (child.startedAt || task.startedAt));
    const errorText = status === "失败" ? child.error || "生成失败" : "";
    return {
        id: child.logId || nanoid(),
        createdAt: child.startedAt || task.startedAt,
        title: task.logTitle ? `${task.logTitle}${task.seriesTitle ? ` · ${task.seriesTitle}` : ""}` : task.seriesTitle ? `${task.workflowName} · ${task.seriesTitle}` : task.workflowName,
        prompt: child.prompt,
        time: new Date(child.startedAt || task.startedAt).toLocaleString("zh-CN", { hour12: false }),
        model: task.model,
        config: task.logConfig,
        references: task.references,
        durationMs,
        successCount: status === "成功" ? images.length : 0,
        failCount: status === "失败" ? 1 : 0,
        imageCount: status === "生成中" ? 0 : images.length,
        size: task.config.size,
        quality: task.config.quality,
        status,
        images: images.map((image) => ({
            id: image.id,
            dataUrl: image.imageUrl,
            storageKey: image.storageKey,
            durationMs: image.durationMs,
            width: image.width,
            height: image.height,
            bytes: image.bytes,
            mimeType: image.mimeType,
        })),
        thumbnails: images.map((image) => image.imageUrl),
        errors: errorText ? [errorText] : [],
        errorDetails: errorText ? [errorText] : [],
        categoryIds: [categoryId],
        workflowId: task.workflowId,
        workflowName: task.historyCategory || task.workflowName,
        workflowInputs: { ...task.inputs, ...(task.seriesTitle ? { seriesTitle: task.seriesTitle, seriesIndex: task.seriesIndex } : {}) },
        task: child.backendTask,
        lastPolledAt: child.backendTask ? Date.now() : undefined,
    };
}

function createInitialTask(input: WorkflowTaskInput): WorkflowTask {
    const count = Math.max(1, Math.min(10, Math.floor(Number(input.count) || 1)));
    const startedAt = Date.now();
    const taskId = nanoid();
    const children: WorkflowTaskChild[] = Array.from({ length: count }, (_, index) => ({
        id: nanoid(),
        index,
        status: "queued",
        prompt: input.prompt,
        attempt: 0,
        images: [],
    }));
    return {
        id: taskId,
        status: "queued",
        workflowId: input.workflowId,
        workflowName: input.workflowName,
        historyCategory: input.historyCategory,
        logTitle: input.logTitle,
        prompt: input.prompt,
        inputs: { ...input.inputs },
        references: input.references.map((item) => ({ ...item })),
        model: input.model,
        apiMode: input.apiMode,
        config: { ...input.config },
        logConfig: { ...input.logConfig },
        count,
        startedAt,
        images: [],
        seriesTitle: input.seriesTitle,
        seriesIndex: input.seriesIndex,
        seriesDraftId: input.seriesDraftId,
        dedupeKey: input.dedupeKey,
        itemId: input.itemId,
        itemFingerprint: input.itemFingerprint,
        executionMode: input.executionMode,
        runSpec: input.runSpec,
        outputProjectId: input.outputProjectId,
        deliveredImageIds: [],
        deliveries: [],
        source: input.source || "workflow",
        children,
    };
}

export type WorkflowTaskEngineHooks = {
    resolveRunConfig: (task: WorkflowTask) => AiConfig | null;
    getStatusConfig: () => AiConfig;
    onTaskStarted?: (task: WorkflowTask) => void;
    onTaskSettled?: (task: WorkflowTask) => void;
    onLogSaved?: () => void;
    /** 任务持久化条数上限。默认 60；电商套图一次完整批量就可能超过 60 条，需要更大的保留量，避免刷新后丢失已生成结果。 */
    storedTaskLimit?: number;
};

function trimTasksForStorage(tasks: WorkflowTask[], limit: number) {
    if (tasks.length <= limit) return tasks;
    // 活跃任务以及还有待投递结果的任务无条件保留，剩余名额按原顺序留给最近的已完成任务。
    const keep = new Set(tasks.filter(isWorkflowTaskActive));
    tasks.forEach((task) => {
        if (task.deliveries?.some((delivery) => delivery.status === "queued")) keep.add(task);
    });
    for (const task of tasks) {
        if (keep.size >= limit) break;
        keep.add(task);
    }
    return tasks.filter((task) => keep.has(task));
}

export class WorkflowTaskEngine {
    private tasks: WorkflowTask[] = [];
    private snapshot: WorkflowTask[] = EMPTY_TASKS;
    private listeners = new Set<() => void>();
    private concurrency = WORKFLOW_DEFAULT_CONCURRENCY;
    private loaded = false;
    private loading: Promise<void> | null = null;
    private disposed = false;
    private ready = false;
    private pollTimer: number | null = null;
    private polling = false;
    private unsubscribeReceipts: (() => void) | null = null;
    private notifiedSettled = new Set<string>();
    private persistChain: Promise<void> = Promise.resolve();
    private logChain: Promise<void> = Promise.resolve();
    private categoryPromises = new Map<string, Promise<string>>();

    constructor(
        private readonly storageKey: string,
        private readonly hooks: WorkflowTaskEngineHooks,
        private readonly identityScope = "",
    ) {
        // 不在构造函数里启动加载：引擎实例由 useState 初始化器创建（StrictMode 下初始化器可能被调用两次），
        // 真正的加载统一放到 useWorkflowTaskEngine 的 mount effect 里，避免被丢弃的实例也恢复任务、轮询和写日志。
    }

    /** 已销毁，或当前登录身份已不再匹配本引擎绑定的作用域：旧异步结果一律忽略，不能按新身份写任务 / 日志 / 收件箱。 */
    private isContextCurrent() {
        if (this.disposed) return false;
        if (this.identityScope && getWorkflowIdentityScope() !== this.identityScope) return false;
        return true;
    }

    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    getSnapshot = () => this.snapshot;

    getTask(taskId: string) {
        return this.tasks.find((task) => task.id === taskId);
    }

    getTasks() {
        return this.tasks;
    }

    /**
     * 对指定画布重送已有原图：复用稳定 imageId，不重新生图、不新建任务，画布端按同一节点 id 去重。
     * 手动重送统一重置为 queued 再推一次，仍需等目标画布对该图写回执才算回填。
     */
    resendTaskImages(taskId: string, targetProjectId?: string) {
        if (!this.isContextCurrent()) return false;
        const task = this.getTask(taskId);
        const projectId = (targetProjectId || task?.outputProjectId || "").trim();
        if (!task || !projectId || isWorkflowTaskActive(task)) return false;
        const images = taskDeliveryImages(task);
        if (!images.length) return false;
        const changed = this.queueTaskDelivery(task, projectId, images, true);
        if (changed) this.emit(true);
        this.flushQueuedDeliveries([task]);
        return true;
    }

    async ensureReady() {
        await this.init();
    }

    init(): Promise<void> {
        if (this.identityScope && getWorkflowIdentityScope() !== this.identityScope) return Promise.resolve();
        this.disposed = false;
        // 回执订阅与加载解耦：StrictMode 重挂 / 二次 init 时旧订阅已在 dispose 解除，需要重新挂上。
        this.ensureReceiptSubscription();
        if (this.loading) {
            return this.loading.then(() => {
                if (!this.isContextCurrent()) return;
                this.disposed = false;
                this.ensureReceiptSubscription();
                if (!this.loaded) {
                    // 上一次加载在 disposed 期间被提前放弃（例如 StrictMode 卸载时 Promise 已结算）：重新加载，不能停在空任务态。
                    this.loading = null;
                    return this.init();
                }
                this.wake();
            });
        }
        this.loading = (async () => {
            let stored: WorkflowTask[] = [];
            try {
                const value = await taskStore.getItem<WorkflowTask[]>(this.storageKey);
                if (Array.isArray(value)) stored = value;
            } catch {
                stored = [];
            }
            if (!this.isContextCurrent()) return;
            const loadedTasks = trimTasksForStorage(
                stored.map(normalizeStoredTask).sort((a, b) => b.startedAt - a.startedAt),
                this.storedTaskLimit(),
            );
            await this.hydrateTaskImages(loadedTasks);
            if (!this.isContextCurrent()) return;
            this.tasks = loadedTasks;
            this.loaded = true;
            this.emit(true);
            this.ensureReceiptSubscription();
            await this.repairInterruptedLogs();
            if (!this.isContextCurrent()) return;
            // 加载时主动核对：按目标画布回执逐图确认投递状态，未确认的保持 queued 并补发原图；
            // 画布按稳定 imageId 去重，补发不会新建重复节点，也不会重新生成图片。
            this.resumeDeliveries();
            this.wake();
        })();
        return this.loading;
    }

    private async hydrateTaskImages(tasks: WorkflowTask[] = this.tasks) {
        const hydrateImages = async (images: WorkflowRunResult[]) => {
            if (!images.length) return images;
            let changed = false;
            const next = await Promise.all(
                images.map(async (image) => {
                    if (!image.storageKey) return image;
                    if (image.imageUrl && !image.imageUrl.startsWith("blob:")) return image;
                    const resolved = await resolveImageUrl(image.storageKey, image.imageUrl || "").catch(() => "");
                    if (!resolved || resolved === image.imageUrl) return image;
                    changed = true;
                    return { ...image, imageUrl: resolved };
                }),
            );
            return changed ? next : images;
        };
        const hydrateReferences = async (references: ReferenceImage[]) => {
            if (!references.length) return references;
            let changed = false;
            const next = await Promise.all(
                references.map(async (reference) => {
                    if (!reference.storageKey) return reference;
                    const fallback = reference.dataUrl || "";
                    if (fallback && !fallback.startsWith("blob:")) return reference;
                    const resolved = await resolveImageUrl(reference.storageKey, fallback).catch(() => "");
                    if (!resolved || resolved === fallback) return reference;
                    changed = true;
                    return { ...reference, dataUrl: resolved };
                }),
            );
            return changed ? next : references;
        };
        await Promise.all(
            tasks.map(async (task) => {
                task.references = await hydrateReferences(task.references);
                await Promise.all(
                    task.children.map(async (child) => {
                        child.images = await hydrateImages(child.images);
                        if (child.previousImages?.length) child.previousImages = await hydrateImages(child.previousImages);
                    }),
                );
                aggregateTask(task);
            }),
        );
    }

    dispose() {
        this.disposed = true;
        if (this.pollTimer !== null) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        if (this.unsubscribeReceipts) {
            try {
                this.unsubscribeReceipts();
            } catch {
                // 桥取消订阅失败不应阻塞销毁
            }
            this.unsubscribeReceipts = null;
        }
    }

    /** 订阅画布回执；订阅时桥会补发已有回执或后续增量回执，卸载 / 重挂时按 dispose → init 重新建立，不残留旧订阅。 */
    private ensureReceiptSubscription() {
        if (typeof window === "undefined" || this.unsubscribeReceipts || !this.isContextCurrent()) return;
        try {
            const unsubscribe = subscribeWorkflowImageReceipts((receipt: unknown, imageId?: unknown) => this.handleImageReceipt(receipt, imageId));
            this.unsubscribeReceipts = typeof unsubscribe === "function" ? unsubscribe : null;
        } catch {
            this.unsubscribeReceipts = null;
        }
    }

    /** 画布写入回执时由订阅触发：按「目标项目 + 稳定图片 ID」逐图确认，确认后立即清掉待投递状态。 */
    private handleImageReceipt = (first: unknown, second?: unknown) => {
        if (!this.isContextCurrent()) return;
        const { projectId, imageId } = parseReceiptArgs(first, second);
        if (!projectId || !imageId) return;
        let changed = false;
        this.tasks.forEach((task) => {
            if (!Array.isArray(task.deliveries) || !task.deliveries.length) return;
            let taskChanged = false;
            task.deliveries.forEach((record) => {
                if (record.status === "delivered" || record.projectId !== projectId || record.imageId !== imageId) return;
                // 事件本身不算确认：必须读到本次排队之后刷新出的回执，旧回执不能证明本轮已收到。
                const receipt = readImageReceipt(record.projectId, record.imageId, record.queuedAt);
                if (!receipt) return;
                record.status = "delivered";
                record.deliveredAt = receipt.receivedAt;
                taskChanged = true;
            });
            if (taskChanged) {
                this.refreshDeliveredImageIds(task);
                changed = true;
            }
        });
        if (changed) this.emit(true);
    };

    setReady(ready: boolean) {
        if (!this.isContextCurrent()) return;
        this.ready = ready;
        if (ready) this.wake();
    }

    setConcurrency(value: unknown) {
        if (!this.isContextCurrent()) return;
        this.concurrency = normalizeWorkflowConcurrency(value);
        this.pump();
    }

    wake() {
        if (!this.loaded || !this.isContextCurrent()) return;
        this.pump();
        this.syncPolling();
        if (this.hasRunningRemoteChildren()) void this.pollOnce();
    }

    enqueue(input: WorkflowTaskInput): WorkflowTask | null {
        if (!this.loaded || !this.isContextCurrent()) return null;
        if (input.dedupeKey && this.tasks.some((task) => task.dedupeKey === input.dedupeKey && isWorkflowTaskActive(task))) return null;
        const task = createInitialTask(input);
        this.tasks.unshift(task);
        this.emit(true);
        this.hooks.onTaskStarted?.(cloneTask(task));
        this.pump();
        return task;
    }

    retryFailed(taskId: string) {
        if (!this.isContextCurrent()) return false;
        const task = this.getTask(taskId);
        if (!task || task.children.some(isInFlightChild)) return false;
        let changed = false;
        task.children.forEach((child) => {
            if (child.status === "failed" && !child.cancelled) {
                child.status = "queued";
                child.error = undefined;
                child.endedAt = undefined;
                child.backendTaskId = undefined;
                child.backendTask = undefined;
                child.pollMisses = 0;
                changed = true;
            }
        });
        if (!changed) return false;
        task.endedAt = undefined;
        task.error = undefined;
        this.notifiedSettled.delete(task.id);
        aggregateTask(task);
        this.emit(true);
        this.pump();
        return true;
    }

    redoChild(taskId: string, childId?: string) {
        if (!this.isContextCurrent()) return false;
        const task = this.getTask(taskId);
        if (!task || task.children.some(isInFlightChild)) return false;
        const child = childId ? task.children.find((item) => item.id === childId) : task.children[0];
        if (!child || child.status === "queued" || child.status === "submitting" || child.status === "running" || child.cancelled) return false;
        child.previousImages = child.images.length ? [...child.images] : undefined;
        child.status = "queued";
        child.error = undefined;
        child.endedAt = undefined;
        child.backendTaskId = undefined;
        child.backendTask = undefined;
        child.pollMisses = 0;
        task.endedAt = undefined;
        task.error = undefined;
        this.notifiedSettled.delete(task.id);
        aggregateTask(task);
        this.emit(true);
        this.pump();
        return true;
    }

    cancelQueued(taskId?: string) {
        if (!this.isContextCurrent()) return false;
        let changed = false;
        const newlySettled: WorkflowTask[] = [];
        this.tasks.forEach((task) => {
            if (taskId && task.id !== taskId) return;
            let taskChanged = false;
            task.children.forEach((child) => {
                if (child.status !== "queued") return;
                if (child.previousImages?.length) {
                    // 已成功的图片进入重做队列后又被取消：恢复旧图，不能把原有成功结果标记成失败。
                    child.images = child.previousImages;
                    child.previousImages = undefined;
                    child.status = "success";
                    child.cancelled = false;
                    child.error = undefined;
                    child.endedAt = Date.now();
                } else {
                    child.status = "failed";
                    child.cancelled = true;
                    child.error = "已取消（未提交）";
                    child.endedAt = Date.now();
                }
                taskChanged = true;
            });
            if (taskChanged) {
                changed = true;
                aggregateTask(task);
                if (!isWorkflowTaskActive(task)) newlySettled.push(task);
            }
        });
        if (changed) {
            this.emit(true);
            // 取消排队子项后任务可能直接进入终态（例如已成功的图 + 被取消的图，或全部取消），
            // 必须走统一的终态通知：否则本地任务在结果面板会一直停在 pending，投递到画布的图也会漏发。
            newlySettled.forEach((task) => this.notifySettledIfTerminal(task));
            this.pump();
        }
        return changed;
    }

    pruneCompleted() {
        if (!this.isContextCurrent()) return;
        const next = this.tasks.filter(isWorkflowTaskActive);
        if (next.length === this.tasks.length) return;
        this.tasks = next;
        this.emit(true);
    }

    private emit(persist = true) {
        if (!this.isContextCurrent()) return;
        this.snapshot = this.tasks.map(cloneTask);
        if (persist) this.persistTasks();
        this.listeners.forEach((listener) => listener());
        this.syncPolling();
    }

    private storedTaskLimit() {
        const value = Number(this.hooks.storedTaskLimit);
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : WORKFLOW_STORED_TASK_LIMIT;
    }

    private persistTasks() {
        // 先拍一份不会被后续状态变更污染的深拷贝快照，避免慢速序列化把后续运行态写进旧数据。
        const data = trimTasksForStorage(this.tasks, this.storedTaskLimit()).map(cloneTask);
        this.persistChain = this.persistChain
            .then(async () => {
                if (!this.isContextCurrent()) return;
                await taskStore.setItem(this.storageKey, data);
            })
            .catch(() => undefined);
    }

    private pump() {
        if (!this.loaded || !this.isContextCurrent() || !this.ready) return;
        while (this.countInFlight() < this.concurrency) {
            let started = false;
            for (const task of this.tasks) {
                if (this.countInFlight() >= this.concurrency) return;
                const child = task.children.find((item) => item.status === "queued");
                if (!child) continue;
                const config = this.hooks.resolveRunConfig(task);
                if (!config) continue;
                void this.startChild(task, child, config);
                started = true;
            }
            if (!started) return;
        }
    }

    private countInFlight() {
        return this.tasks.reduce((total, task) => total + task.children.filter(isInFlightChild).length, 0);
    }

    private async startChild(task: WorkflowTask, child: WorkflowTaskChild, config: AiConfig) {
        if (!this.isContextCurrent() || child.status !== "queued") return;
        child.status = "submitting";
        child.attempt = (child.attempt || 0) + 1;
        child.clientTaskId = `client_${task.source}_${task.id}_${child.index}_${child.attempt}`;
        child.startedAt = Date.now();
        child.endedAt = undefined;
        child.error = undefined;
        child.backendTaskId = undefined;
        child.backendTask = undefined;
        child.pollMisses = 0;
        aggregateTask(task);
        this.emit(true);

        if (!child.logId) child.logId = nanoid();
        const categoryId = child.logCategoryId || (await this.ensureCategory(task.historyCategory || task.workflowName));
        if (!this.isContextCurrent() || child.status !== "submitting") return;
        child.logCategoryId = categoryId;
        this.queueLog(buildTaskLog(task, child, "生成中", categoryId), true);

        if (task.executionMode === "remote") {
            try {
                const remote = await createCanvasImageTask({ ...config, count: "1" }, child.prompt, task.references, {
                    source: "workflow",
                    sourceId: child.logId,
                    clientTaskId: child.clientTaskId,
                });
                if (!this.isContextCurrent() || child.status !== "submitting") return;
                child.backendTaskId = remote.id;
                child.backendTask = remote;
                const terminal = this.handleRemoteTask(task, child, remote, false);
                if (!terminal) {
                    child.status = "running";
                    aggregateTask(task);
                    this.emit(true);
                    this.syncPolling();
                }
            } catch (error) {
                if (this.isContextCurrent()) this.failChild(task, child, errorMessage(error));
            }
            return;
        }

        try {
            const images = task.references.length
                ? await requestEdit({ ...config, count: "1" }, child.prompt, task.references)
                : await requestGeneration({ ...config, count: "1" }, child.prompt);
            if (!this.isContextCurrent()) return;
            const results = await Promise.all((images || []).map((image) => this.toLocalResult(task, child, image)));
            if (!this.isContextCurrent()) return;
            if (!results.length) throw new Error("接口没有返回图片");
            this.finishChildSuccess(task, child, results);
        } catch (error) {
            if (this.isContextCurrent()) this.failChild(task, child, errorMessage(error));
        }
    }

    private async toLocalResult(task: WorkflowTask, child: WorkflowTaskChild, image: { id: string; dataUrl: string }): Promise<WorkflowRunResult> {
        const now = Date.now();
        const stored = await uploadImage(image.dataUrl, { localOnly: true }).catch(() => null);
        const meta = stored ? { width: stored.width, height: stored.height, mimeType: stored.mimeType } : await readImageMeta(image.dataUrl).catch(() => ({ width: 0, height: 0, mimeType: "image/png" }));
        return {
            id: image.id,
            workflowId: task.workflowId,
            workflowName: task.workflowName,
            prompt: child.prompt,
            imageUrl: stored?.url || image.dataUrl,
            storageKey: stored?.storageKey || "",
            width: stored?.width || meta.width,
            height: stored?.height || meta.height,
            bytes: stored?.bytes || getDataUrlByteSize(image.dataUrl),
            mimeType: stored?.mimeType || meta.mimeType,
            durationMs: now - (child.startedAt || task.startedAt),
            createdAt: now,
        };
    }

    private remoteResults(task: WorkflowTask, child: WorkflowTaskChild, remote: CanvasImageTask): WorkflowRunResult[] {
        const urls = (remote.image_urls?.length ? remote.image_urls : [remote.image_url || remote.url || ""]).filter(Boolean);
        const endedAt = Date.now();
        const startedAt = parseTaskTime(remote.started_at ?? remote.startedAt ?? remote.created_at ?? remote.createdAt) || child.startedAt || task.startedAt;
        const durationMs = Math.max(0, endedAt - startedAt);
        return urls.map((url, index) => ({
            id: urls.length > 1 ? `${remote.id}:${index}` : remote.id,
            workflowId: task.workflowId,
            workflowName: task.workflowName,
            prompt: child.prompt,
            imageUrl: url,
            storageKey: index === 0 ? remote.storageKey || "" : "",
            width: remote.width || 0,
            height: remote.height || 0,
            bytes: remote.bytes || 0,
            mimeType: remote.mimeType || "image/png",
            durationMs,
            createdAt: endedAt,
        }));
    }

    private handleRemoteTask(task: WorkflowTask, child: WorkflowTaskChild, remote: CanvasImageTask, fromPoll: boolean) {
        if (!this.isContextCurrent()) return true;
        const previousRemote = child.backendTask;
        child.backendTask = remote;
        if (isFailedRemoteTask(remote)) {
            this.failChild(task, child, remote.error?.message || remote.error_detail || "图片生成失败");
            return true;
        }
        if (isCompletedRemoteTask(remote)) {
            const results = this.remoteResults(task, child, remote);
            if (!results.length) {
                this.failChild(task, child, "图片生成完成但没有返回图片地址");
                return true;
            }
            this.finishChildSuccess(task, child, results, parseTaskTime(remote.started_at ?? remote.startedAt ?? remote.created_at ?? remote.createdAt) || child.startedAt);
            return true;
        }
        if (fromPoll) {
            child.status = "running";
            const categoryId = child.logCategoryId || task.historyCategory || task.workflowName;
            // 轮询进度没变化时不再重复写「生成中」日志，避免几十个并发任务每 5 秒反复落库并触发历史刷新。
            const changed = !previousRemote || previousRemote.progress !== remote.progress || previousRemote.status !== remote.status;
            if (child.logId && changed) this.queueLog(buildTaskLog(task, child, "生成中", categoryId), false);
            this.emit(false);
        }
        return false;
    }

    private finishChildSuccess(task: WorkflowTask, child: WorkflowTaskChild, images: WorkflowRunResult[], startedAtOverride?: number) {
        if (!this.isContextCurrent()) return;
        if (startedAtOverride) child.startedAt = Math.min(child.startedAt || startedAtOverride, startedAtOverride);
        child.status = "success";
        child.images = images;
        child.previousImages = undefined;
        child.endedAt = Date.now();
        child.durationMs = Math.max(0, child.endedAt - (child.startedAt || task.startedAt));
        aggregateTask(task);
        if (child.logId && child.logCategoryId) this.queueLog(buildTaskLog(task, child, "成功", child.logCategoryId), true);
        this.emit(true);
        this.notifySettledIfTerminal(task);
        this.pump();
    }

    private failChild(task: WorkflowTask, child: WorkflowTaskChild, message: string) {
        if (!this.isContextCurrent()) return;
        const now = Date.now();
        child.endedAt = now;
        child.durationMs = Math.max(0, now - (child.startedAt || task.startedAt));
        if (child.previousImages?.length) {
            child.images = child.previousImages;
            child.previousImages = undefined;
            child.status = "success";
            child.error = `重做失败，已保留原结果：${message}`;
            aggregateTask(task);
            if (child.logId && child.logCategoryId) this.queueLog(buildTaskLog(task, { ...child, error: undefined }, "成功", child.logCategoryId), true);
        } else {
            child.status = "failed";
            child.error = message;
            child.images = [];
            aggregateTask(task);
            if (child.logId && child.logCategoryId) this.queueLog(buildTaskLog(task, child, "失败", child.logCategoryId), true);
        }
        this.emit(true);
        this.notifySettledIfTerminal(task);
        this.pump();
    }

    private notifySettledIfTerminal(task: WorkflowTask) {
        if (!this.isContextCurrent() || isWorkflowTaskActive(task)) return;
        if (!this.notifiedSettled.has(task.id)) {
            this.notifiedSettled.add(task.id);
            this.deliverPendingImages(task);
            this.hooks.onTaskSettled?.(cloneTask(task));
        } else {
            this.deliverPendingImages(task);
        }
    }

    private deliverPendingImages(task: WorkflowTask) {
        if (!this.isContextCurrent() || !Array.isArray(task.deliveries)) return;
        let changed = this.pruneTaskDeliveries(task);
        const images = taskDeliveryImages(task);
        if (!task.outputProjectId || !images.length) {
            if (changed) this.emit(true);
            return;
        }
        if (this.queueTaskDelivery(task, task.outputProjectId, images, false)) changed = true;
        if (this.verifyTaskDeliveryReceipts([task])) changed = true;
        if (changed) this.emit(true);
        this.flushQueuedDeliveries([task]);
    }

    private queueTaskDelivery(task: WorkflowTask, projectId: string, images: WorkflowRunResult[], resetExisting: boolean) {
        if (!this.isContextCurrent()) return false;
        if (!task.deliveries) task.deliveries = [];
        const targetProjectId = projectId.trim();
        if (!targetProjectId) return false;
        let changed = false;
        const now = Date.now();
        images.forEach((image) => {
            const existing = task.deliveries!.find((item) => item.imageId === image.id && item.projectId === targetProjectId);
            if (existing) {
                if (resetExisting) {
                    existing.status = "queued";
                    existing.queuedAt = now;
                    existing.deliveredAt = undefined;
                    changed = true;
                }
                return;
            }
            task.deliveries!.push({ imageId: image.id, projectId: targetProjectId, status: "queued", queuedAt: now });
            changed = true;
        });
        if (changed) this.refreshDeliveredImageIds(task);
        return changed;
    }

    private refreshDeliveredImageIds(task: WorkflowTask) {
        if (!task.deliveries) return;
        task.deliveredImageIds = Array.from(new Set(task.deliveries.filter((item) => item.status === "delivered").map((item) => item.imageId)));
    }

    /** 按当前图片集合清理投递记录：重做后已被替换掉的旧图不再投递，也不会让任务永远卡在“待投递”里。 */
    private pruneTaskDeliveries(task: WorkflowTask) {
        if (!Array.isArray(task.deliveries) || !task.deliveries.length) return false;
        const imageIds = new Set(taskDeliveryImages(task).map((image) => image.id));
        const kept = task.deliveries.filter((record) => imageIds.has(record.imageId));
        if (kept.length === task.deliveries.length) return false;
        task.deliveries = kept;
        this.refreshDeliveredImageIds(task);
        return true;
    }

    /**
     * 以目标画布回执为准逐图核对投递状态：
     * - 有回执才算 delivered，不再靠收件箱消息是否消失来推断；
     * - 查不到回执的保持 / 退回 queued 并等待补发，避免误报成功；
     * - 只核对当前任务仍保留的图片，重做前的旧图不参与。
     */
    private verifyTaskDeliveryReceipts(tasks: WorkflowTask[]) {
        if (!this.isContextCurrent()) return false;
        let changed = false;
        tasks.forEach((task) => {
            if (!Array.isArray(task.deliveries) || !task.deliveries.length) return;
            const imageIds = new Set(taskDeliveryImages(task).map((image) => image.id));
            let taskChanged = false;
            task.deliveries.forEach((record) => {
                if (!imageIds.has(record.imageId)) return;
                const receipt = readImageReceipt(record.projectId, record.imageId, record.queuedAt);
                const confirmed = Boolean(receipt);
                if (receipt && record.status !== "delivered") {
                    record.status = "delivered";
                    record.deliveredAt = receipt.receivedAt;
                    taskChanged = true;
                } else if (!confirmed && record.status === "delivered") {
                    record.status = "queued";
                    record.queuedAt = Date.now();
                    record.deliveredAt = undefined;
                    taskChanged = true;
                }
            });
            if (taskChanged) {
                this.refreshDeliveredImageIds(task);
                changed = true;
            }
        });
        return changed;
    }

    /** 把仍未确认的图片按目标项目重新推给画布：只带稳定 imageId 的原图，不重新生成；回执由订阅 / 加载核对确认。 */
    private flushQueuedDeliveries(tasks: WorkflowTask[] = this.tasks) {
        if (!this.isContextCurrent()) return;
        tasks.forEach((task) => {
            const records = task.deliveries;
            if (!records?.length || !task.images.length) return;
            const imageById = new Map(task.images.map((image) => [image.id, image]));
            const groups = new Map<string, WorkflowImageDelivery[]>();
            records.forEach((record) => {
                if (record.status !== "queued") return;
                const image = imageById.get(record.imageId);
                if (!image || (!image.imageUrl && !image.storageKey)) return;
                const group = groups.get(record.projectId) || [];
                group.push(record);
                groups.set(record.projectId, group);
            });
            groups.forEach((group, projectId) => {
                const payloadImages = group
                    .map((record) => imageById.get(record.imageId))
                    .filter((image): image is WorkflowRunResult => Boolean(image && (image.imageUrl || image.storageKey)));
                if (!payloadImages.length) return;
                postWorkflowImages(
                    payloadImages.map((image) => ({
                        imageId: image.id,
                        imageUrl: image.imageUrl || "",
                        storageKey: image.storageKey || undefined,
                        prompt: image.prompt,
                        workflowName: image.workflowName,
                        width: image.width,
                        height: image.height,
                    })),
                    projectId,
                );
            });
        });
    }

    private resumeDeliveries() {
        if (!this.isContextCurrent()) return;
        let changed = false;
        this.tasks.forEach((task) => {
            if (isWorkflowTaskActive(task)) return;
            if (this.pruneTaskDeliveries(task)) changed = true;
            const images = taskDeliveryImages(task);
            if (!images.length) return;
            // 无目标项目时保留原图在任务里，不进入投递队列；有目标才补齐投递记录并按回执核对。
            if (task.outputProjectId && this.queueTaskDelivery(task, task.outputProjectId, images, false)) changed = true;
        });
        if (this.verifyTaskDeliveryReceipts(this.tasks.filter((task) => !isWorkflowTaskActive(task)))) changed = true;
        if (changed) this.emit(true);
        this.flushQueuedDeliveries(this.tasks.filter((task) => !isWorkflowTaskActive(task)));
    }

    private hasRunningRemoteChildren() {
        return this.tasks.some((task) => task.children.some((child) => child.status === "running" && child.backendTaskId));
    }

    private syncPolling() {
        if (typeof window === "undefined") return;
        const shouldPoll = this.isContextCurrent() && this.loaded && this.hasRunningRemoteChildren();
        if (shouldPoll && this.pollTimer === null) {
            this.pollTimer = window.setInterval(() => void this.pollOnce(), WORKFLOW_POLL_INTERVAL_MS);
        } else if (!shouldPoll && this.pollTimer !== null) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    private async pollOnce() {
        if (this.polling || !this.isContextCurrent()) return;
        const running = this.tasks.flatMap((task) => task.children.filter((child) => child.status === "running" && child.backendTaskId).map((child) => ({ task, child })));
        if (!running.length) return;
        if (!useUserStore.getState().token) return;
        this.polling = true;
        try {
            const ids = Array.from(new Set(running.map((item) => item.child.backendTaskId!).filter(Boolean)));
            let remoteTasks: CanvasImageTask[] = [];
            try {
                remoteTasks = await batchCanvasImageTaskStatus(this.hooks.getStatusConfig(), ids);
            } catch {
                return;
            }
            if (!this.isContextCurrent()) return;
            const byId = new Map(remoteTasks.map((task) => [task.id, task]));
            for (const item of running) {
                if (!this.isContextCurrent()) return;
                if (item.child.status !== "running" || !item.child.backendTaskId) continue;
                const remote = byId.get(item.child.backendTaskId);
                if (!remote) {
                    item.child.pollMisses = (item.child.pollMisses || 0) + 1;
                    if (item.child.pollMisses >= 3) this.failChild(item.task, item.child, "云端任务不存在或已清理，请重试");
                    continue;
                }
                item.child.pollMisses = 0;
                this.handleRemoteTask(item.task, item.child, remote, true);
            }
            this.emit(false);
        } finally {
            this.polling = false;
        }
    }

    private ensureCategory(name: string) {
        const key = name.trim() || "工作流";
        const existing = this.categoryPromises.get(key);
        if (existing) return existing;
        const promise = (async () => {
            try {
                const categories = (await categoryStore.getItem<GenerationCategory[]>(CATEGORY_STORE_KEY)) || [];
                if (!this.isContextCurrent()) return key;
                const found = categories.find((item) => item.name === key);
                if (found) return found.id;
                const next = { id: nanoid(), name: key, createdAt: Date.now() };
                await categoryStore.setItem(CATEGORY_STORE_KEY, [...categories, next]);
                return next.id;
            } catch {
                return key;
            }
        })();
        this.categoryPromises.set(key, promise);
        return promise;
    }

    private queueLog(log: WorkflowHistoryLog, syncRemote: boolean) {
        const serialized = serializeLog(log);
        this.logChain = this.logChain
            .then(async () => {
                if (!this.isContextCurrent()) return;
                await logStore.setItem(serialized.id, serialized).catch(() => undefined);
                if (!this.isContextCurrent()) return;
                const token = useUserStore.getState().token;
                if (token && syncRemote) await saveImageGenerationLogs(token, [serialized]).catch(() => undefined);
                if (!this.isContextCurrent()) return;
                this.hooks.onLogSaved?.();
            })
            .catch(() => undefined);
    }

    private async repairInterruptedLogs() {
        for (const task of this.tasks) {
            for (const child of task.children) {
                if (!this.isContextCurrent()) return;
                const interrupted = child.error?.includes("页面刷新");
                if (!interrupted || !child.logId) continue;
                if (!child.logCategoryId) child.logCategoryId = await this.ensureCategory(task.historyCategory || task.workflowName);
                if (!this.isContextCurrent()) return;
                if (child.status === "success") {
                    // 重做中断后恢复了旧图片：历史日志也从「生成中」改回成功，避免留下永久生成中的记录。
                    this.queueLog(buildTaskLog(task, { ...child, error: undefined }, "成功", child.logCategoryId), true);
                } else if (child.status === "failed") {
                    this.queueLog(buildTaskLog(task, child, "失败", child.logCategoryId), true);
                }
            }
        }
    }
}

export function useWorkflowTaskEngine(storageKey: string | null, options: WorkflowTaskEngineHooks & { ready?: boolean; identityScope?: string }) {
    const optionsRef = useRef(options);
    optionsRef.current = options;
    const makeEngine = (key: string) =>
        new WorkflowTaskEngine(
            key,
            {
                resolveRunConfig: (task) => optionsRef.current.resolveRunConfig(task),
                getStatusConfig: () => optionsRef.current.getStatusConfig(),
                onTaskStarted: (task) => optionsRef.current.onTaskStarted?.(task),
                onTaskSettled: (task) => optionsRef.current.onTaskSettled?.(task),
                onLogSaved: () => optionsRef.current.onLogSaved?.(),
                get storedTaskLimit() {
                    return optionsRef.current.storedTaskLimit;
                },
            },
            optionsRef.current.identityScope || "",
        );
    const [entry, setEntry] = useState<{ key: string; engine: WorkflowTaskEngine } | null>(() => {
        if (typeof window === "undefined" || !storageKey) return null;
        return { key: storageKey, engine: makeEngine(storageKey) };
    });
    // 身份未就绪（storageKey 为空）或 key 已切换、但新引擎尚未创建时，同步返回空任务与空引擎，
    // 不等 effect 执行就先把旧身份的任务从 UI / 订阅里摘掉。
    const engine = storageKey && entry?.key === storageKey ? entry.engine : null;
    useEffect(() => {
        if (!storageKey) {
            setEntry((previous) => (previous ? null : previous));
            return;
        }
        if (entry?.key === storageKey) return;
        // 账号 / 游客身份切换时切换到对应作用域的独立任务库，旧引擎由下方 cleanup 统一 dispose。
        setEntry({ key: storageKey, engine: makeEngine(storageKey) });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [storageKey, entry]);
    const subscribe = useCallback(
        (listener: () => void) => (engine ? engine.subscribe(listener) : () => undefined),
        [engine],
    );
    const tasks = useSyncExternalStore(
        subscribe,
        () => engine?.getSnapshot() || EMPTY_TASKS,
        () => EMPTY_TASKS,
    );

    useEffect(() => {
        if (!engine) return;
        void engine.init();
        return () => engine.dispose();
    }, [engine]);

    useEffect(() => {
        engine?.setReady(options.ready !== false);
    }, [engine, options.ready]);

    return { engine, tasks };
}
