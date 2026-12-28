"use client";

import { App, Button, Empty, Image, Input, Modal, Select, Space, Tag, Typography } from "antd";
import { AlertCircle, CheckCircle2, Download, FileArchive, FileText, ImagePlus, Layers3, LoaderCircle, Lock, Palette, Play, Plus, RefreshCw, Send, Sparkles, Table2, Trash2, Unlock, Upload } from "lucide-react";
import { saveAs } from "file-saver";
import localforage from "localforage";
import { nanoid } from "nanoid";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { AssetPickerModal, type InsertAssetPayload } from "@/app/(user)/canvas/components/asset-picker-modal";
import { getWorkflowImageReceipt, postWorkflowImages, subscribeWorkflowImageReceipts } from "@/lib/canvas-workflow-bridge";
import { useCanvasStore } from "@/app/(user)/canvas/stores/use-canvas-store";
import { ModelPicker } from "@/components/model-picker";
import { CreditSymbol } from "@/constant/credits";
import { formatDuration } from "@/lib/image-utils";
import { createZip } from "@/lib/zip";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";

import {
    ECOMMERCE_MAX_AI_ITEMS,
    buildEcommerceExportManifest,
    buildEcommercePlan,
    buildEcommerceSkuCsv,
    composeEcommerceLocalOutputs,
    defaultEcommerceSlotConfig,
    ecommerceCategoryOptions,
    ecommerceDetailSlots,
    ecommerceMainSlots,
    ecommercePlatformOptions,
    ecommercePlatformPresets,
    estimateEcommerceCost,
    findVariant,
    getEcommerceOverlay,
    finalizeEcommerceSkuRows,
    getEcommerceExportBlocker,
    safeFileName,
    validateEcommerceInput,
    type EcommerceAiStatus,
    type EcommerceCategoryId,
    type EcommercePlan,
    type EcommercePlanItem,
    type EcommercePlatformId,
    type EcommerceProductInfo,
    type EcommerceSize,
    type EcommerceSkuOverrideMap,
    type EcommerceSlotConfig,
    type EcommerceSlotId,
    type EcommerceVariant,
} from "./ecommerce-suite";
import { ECOMMERCE_TASK_STORE_KEY, isWorkflowTaskActive, normalizeWorkflowConcurrency, useWorkflowTaskEngine, type WorkflowExecutionMode, type WorkflowGenerationConfig, type WorkflowRunSpec, type WorkflowTask, type WorkflowTaskInput } from "./workflow-task-runner";
import { hashWorkflowIdentity, scopedWorkflowStorageKey, scopedWorkflowTaskStoreKey, useWorkflowIdentityScope } from "./workflow-identity";

type Target = { kind: "variant" | "sku"; id: string };

type EcommerceCanvasDelivery = {
    key: string;
    imageId: string;
    projectId: string;
    imageUrl: string;
    storageKey: string;
    prompt: string;
    workflowName: string;
    width: number;
    height: number;
    order: number;
    status: "queued" | "delivered";
    queuedAt: number;
    deliveredAt?: number;
    error?: string;
};

type SavedState = {
    product: EcommerceProductInfo;
    variants: EcommerceVariant[];
    sizes: EcommerceSize[];
    skuOverrides: EcommerceSkuOverrideMap;
    slots: EcommerceSlotConfig;
    concurrency: string;
    imageModel: string;
    imageChannelId: string;
    quality: string;
    locks: Record<string, boolean>;
    startedFingerprints: Record<string, string>;
    canvasProjectId: string;
    canvasDeliveries: EcommerceCanvasDelivery[];
};

type LocalOutputCacheEntry = { blob: Blob; fileName: string; title: string };

const STORE_KEY = "infinite-canvas:ecommerce-suite-state-v1";
const suiteStore = localforage.createInstance({ name: "infinite-canvas", storeName: "ecommerce_suite" });

async function hashBlobContent(blob: Blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let hash = 2166136261;
    for (let index = 0; index < bytes.length; index += 1) {
        hash = Math.imul(hash ^ bytes[index], 16777619);
    }
    return `${bytes.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

function findTaskImage(task: WorkflowTask | undefined) {
    return task?.images.find((entry) => Boolean(entry.imageUrl || entry.storageKey));
}

function errorText(error: unknown, fallback: string) {
    return error instanceof Error ? error.message : fallback;
}

function normalizeCanvasDeliveries(value: unknown): EcommerceCanvasDelivery[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((item): item is Partial<EcommerceCanvasDelivery> => Boolean(item && typeof item === "object"))
        .map((item) => ({
            key: String(item.key || ""),
            imageId: String(item.imageId || ""),
            projectId: String(item.projectId || ""),
            imageUrl: String(item.imageUrl || ""),
            storageKey: String(item.storageKey || ""),
            prompt: String(item.prompt || ""),
            workflowName: String(item.workflowName || "电商套图"),
            width: Number(item.width) || 0,
            height: Number(item.height) || 0,
            order: Number(item.order) || 0,
            status: item.status === "delivered" ? "delivered" as const : "queued" as const,
            queuedAt: Number(item.queuedAt) || Date.now(),
            deliveredAt: typeof item.deliveredAt === "number" ? item.deliveredAt : undefined,
            error: typeof item.error === "string" ? item.error : undefined,
        }))
        .filter((item) => Boolean(item.key && item.imageId && item.projectId && (item.imageUrl || item.storageKey)));
}

/** 只接受本次排队之后刷新的回执；旧回执不能证明本轮投送已被画布接收。 */
function readConfirmedDeliveryReceipt(projectId: string, imageId: string, queuedAt?: number) {
    try {
        const receipt = getWorkflowImageReceipt(projectId, imageId);
        if (!receipt) return null;
        if (typeof queuedAt === "number" && Number.isFinite(queuedAt) && receipt.receivedAt < queuedAt) return null;
        return receipt;
    } catch {
        return null;
    }
}

function defaultVariant(id: string, name: string, code: string): EcommerceVariant {
    return { id, name, code, references: [] };
}

function createDefaultState(): SavedState {
    return {
        product: {
            name: "",
            code: "",
            brand: "",
            sellingPoints: "",
            specs: "",
            category: "apparel",
            platform: "taobao",
            accentColor: "#1f2937",
            textColor: "#111827",
        },
        variants: [defaultVariant("variant-black", "黑色", "BK"), defaultVariant("variant-white", "白色", "WH")],
        sizes: [
            { id: "size-s", name: "S", code: "S" },
            { id: "size-m", name: "M", code: "M" },
            { id: "size-l", name: "L", code: "L" },
        ],
        skuOverrides: {},
        slots: { ...defaultEcommerceSlotConfig },
        concurrency: "3",
        imageModel: "",
        imageChannelId: "",
        quality: "auto",
        locks: {},
        startedFingerprints: {},
        canvasProjectId: "",
        canvasDeliveries: [],
    };
}

function isSameItemFingerprint(item: EcommercePlanItem, task: WorkflowTask | undefined, startedFingerprints: Record<string, string>) {
    // 优先读取任务自身记录的指纹：状态持久化有 300ms 防抖，极端情况下 startedFingerprints 可能落后于任务队列。
    if (task?.itemFingerprint) return task.itemFingerprint === item.fingerprint;
    return !startedFingerprints[item.id] || startedFingerprints[item.id] === item.fingerprint;
}

async function hydrateStoredReferences(references: ReferenceImage[]) {
    return Promise.all(
        references.map(async (reference) => {
            if (!reference?.storageKey) return reference;
            const fallback = reference.dataUrl || "";
            // 本地图片保存的是 blob: 地址，跨页面刷新后旧地址会失效，需按 storageKey 重新解析。
            if (fallback && !fallback.startsWith("blob:")) return reference;
            const resolved = await resolveImageUrl(reference.storageKey, fallback).catch(() => "");
            return resolved && resolved !== fallback ? { ...reference, dataUrl: resolved } : reference;
        }),
    );
}

async function hydrateSavedStateReferences(state: SavedState): Promise<SavedState> {
    const [variants, skuOverrides] = await Promise.all([
        Promise.all(
            state.variants.map(async (variant) => ({
                ...variant,
                references: await hydrateStoredReferences(variant.references || []),
            })),
        ),
        Promise.all(
            Object.entries(state.skuOverrides || {}).map(async ([skuId, references]) => [skuId, await hydrateStoredReferences(references || [])] as const),
        ).then((entries) => Object.fromEntries(entries)),
    ]);
    return { ...state, variants, skuOverrides };
}

function normalizeSavedState(value: Partial<SavedState> | null): SavedState {
    const fallback = createDefaultState();
    if (!value || typeof value !== "object") return fallback;
    return {
        ...fallback,
        ...value,
        product: { ...fallback.product, ...(value.product || {}) },
        // 用户可能主动删空全部颜色/尺码；空的合法数组不应在刷新后被默认项「复活」。
        variants: Array.isArray(value.variants) ? value.variants.map((variant) => ({ ...variant, references: Array.isArray(variant.references) ? variant.references : [] })) : fallback.variants,
        sizes: Array.isArray(value.sizes) ? value.sizes : fallback.sizes,
        skuOverrides: value.skuOverrides && typeof value.skuOverrides === "object" ? value.skuOverrides : {},
        slots: { ...fallback.slots, ...(value.slots || {}) },
        locks: value.locks && typeof value.locks === "object" ? value.locks : {},
        startedFingerprints: value.startedFingerprints && typeof value.startedFingerprints === "object" ? value.startedFingerprints : {},
        canvasProjectId: typeof value.canvasProjectId === "string" ? value.canvasProjectId : "",
        canvasDeliveries: normalizeCanvasDeliveries(value.canvasDeliveries),
    };
}

export function EcommerceSuiteWorkspace({ embedded = false, onLogSaved }: { embedded?: boolean; onLogSaved?: () => void } = {}) {
    const { message, modal } = App.useApp();
    const effectiveConfig = useEffectiveConfig();
    const effectiveConfigRef = useRef(effectiveConfig);
    effectiveConfigRef.current = effectiveConfig;
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const modelCosts = useConfigStore((state) => state.publicSettings?.modelChannel.modelCosts);
    const token = useUserStore((state) => state.token);
    const isUserReady = useUserStore((state) => state.isReady);
    const canvasProjects = useCanvasStore((state) => state.projects);

    const identityScope = useWorkflowIdentityScope();
    const identityScopeRef = useRef(identityScope);
    identityScopeRef.current = identityScope;
    const stateStoreKey = scopedWorkflowStorageKey(STORE_KEY, identityScope);
    const taskStoreKey = scopedWorkflowTaskStoreKey(ECOMMERCE_TASK_STORE_KEY, identityScope);

    const [state, setState] = useState<SavedState>(createDefaultState);
    const stateRef = useRef(state);
    stateRef.current = state;
    const [hydratedScope, setHydratedScope] = useState<string | null>(null);
    const hydratedScopeRef = useRef<string | null>(null);
    const activeStoreKeyRef = useRef("");
    const [starting, setStarting] = useState(false);
    const [redoingId, setRedoingId] = useState<string | null>(null);
    const [delivering, setDelivering] = useState(false);
    const [resending, setResending] = useState(false);
    const [outputBusyKey, setOutputBusyKey] = useState<string | null>(null);
    const [exporting, setExporting] = useState<"zip" | "csv" | null>(null);
    const [exportReport, setExportReport] = useState<{ missing: string[]; exported: number } | null>(null);
    const [assetTarget, setAssetTarget] = useState<Target | null>(null);
    const uploadTargetRef = useRef<Target | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const actionLockRef = useRef(false);
    const deliveryLockRef = useRef(false);
    const resendLockRef = useRef(false);
    const outputActionLockRef = useRef(false);
    const exportLockRef = useRef(false);
    const localOutputCacheRef = useRef(new Map<string, LocalOutputCacheEntry>());
    const previewUrlMapRef = useRef(new Map<string, string>());
    const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
    const [previewModal, setPreviewModal] = useState<{ key: string; title: string } | null>(null);

    const { product, variants, sizes, skuOverrides, slots, locks, startedFingerprints, canvasProjectId, canvasDeliveries } = state;
    const hydrated = Boolean(identityScope && hydratedScope === identityScope);

    // 作用域切换 / 卸载时把仍在防抖窗口内的编辑写回旧作用域的键，避免最后 300ms 的修改丢失；
    // 只回写已经完成 hydrate 的作用域，不会用默认空状态覆盖尚未加载的旧账号数据。
    const flushActiveState = () => {
        const previousKey = activeStoreKeyRef.current;
        if (!previousKey || hydratedScopeRef.current === null) return;
        if (previousKey !== scopedWorkflowStorageKey(STORE_KEY, hydratedScopeRef.current)) return;
        void suiteStore.setItem(previousKey, stateRef.current).catch(() => undefined);
    };

    useEffect(() => {
        const previousKey = activeStoreKeyRef.current;
        if (previousKey && previousKey !== stateStoreKey) {
            flushActiveState();
            activeStoreKeyRef.current = "";
        }
        hydratedScopeRef.current = null;
        if (!identityScope || !stateStoreKey) return;
        activeStoreKeyRef.current = stateStoreKey;
        let active = true;
        setHydratedScope(null);
        setState(createDefaultState());
        setAssetTarget(null);
        uploadTargetRef.current = null;
        if (fileInputRef.current) fileInputRef.current.value = "";
        setExportReport(null);
        // 身份切换时旧身份的异步操作全部作废，锁定状态随作用域重置，避免旧弹窗/上传阻塞新身份。
        actionLockRef.current = false;
        deliveryLockRef.current = false;
        resendLockRef.current = false;
        outputActionLockRef.current = false;
        exportLockRef.current = false;
        setStarting(false);
        setRedoingId(null);
        setDelivering(false);
        setResending(false);
        setOutputBusyKey(null);
        setExporting(null);
        void suiteStore
            .getItem<Partial<SavedState>>(stateStoreKey)
            .then(async (saved) => {
                if (!active || identityScopeRef.current !== identityScope) return;
                const normalized = normalizeSavedState(saved);
                const hydratedState = await hydrateSavedStateReferences(normalized).catch(() => normalized);
                if (!active || identityScopeRef.current !== identityScope) return;
                setState(hydratedState);
                hydratedScopeRef.current = identityScope;
                setHydratedScope(identityScope);
            })
            .catch(() => {
                if (active && identityScopeRef.current === identityScope) {
                    hydratedScopeRef.current = identityScope;
                    setHydratedScope(identityScope);
                }
            });
        return () => {
            active = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [identityScope, stateStoreKey]);

    useEffect(
        () => () => {
            // 卸载时补写防抖中的修改，再把引用清空，避免后续挂载误写旧键。
            const previousKey = activeStoreKeyRef.current;
            if (previousKey && hydratedScopeRef.current !== null) {
                void suiteStore.setItem(previousKey, stateRef.current).catch(() => undefined);
            }
            activeStoreKeyRef.current = "";
            hydratedScopeRef.current = null;
        },
        [],
    );

    useEffect(() => {
        if (!identityScope || hydratedScope !== identityScope || !stateStoreKey) return;
        const timer = window.setTimeout(() => void suiteStore.setItem(stateStoreKey, state).catch(() => undefined), 300);
        return () => window.clearTimeout(timer);
    }, [identityScope, hydratedScope, state, stateStoreKey]);

    useEffect(
        () => () => {
            previewUrlMapRef.current.forEach((url) => URL.revokeObjectURL(url));
            previewUrlMapRef.current.clear();
            localOutputCacheRef.current.clear();
        },
        [],
    );

    const suiteModel = state.imageModel || effectiveConfig.imageModel || effectiveConfig.model;
    const suiteChannelId = state.imageChannelId || effectiveConfig.imageChannelId || effectiveConfig.activeChannelId || "";
    const executionMode: WorkflowExecutionMode = effectiveConfig.channelMode === "remote" || (effectiveConfig.channelMode === "local" && Boolean(token)) ? "remote" : "local";

    const { engine, tasks } = useWorkflowTaskEngine(taskStoreKey, {
        identityScope,
        ready: Boolean(taskStoreKey) && isUserReady,
        // 电商套图一次完整批量就可能超过 60 条（多变体 × 主图/详情/SKU），并且按 itemId 回查历史结果用于导出与去重。
        storedTaskLimit: 1200,
        resolveRunConfig: (task) => {
            const base = effectiveConfigRef.current;
            const generation = task.runSpec.generationConfig;
            const config: AiConfig = {
                ...base,
                ...generation,
                model: task.runSpec.model,
                imageModel: task.runSpec.model,
                imageChannelId: task.runSpec.channelId || base.imageChannelId,
                activeChannelId: task.runSpec.channelId || base.activeChannelId,
                count: "1",
            };
            if (task.executionMode === "remote" && !useUserStore.getState().token) return null;
            return isAiConfigReady(config, task.runSpec.model) ? config : null;
        },
        getStatusConfig: () => effectiveConfigRef.current,
        onLogSaved: () => onLogSaved?.(),
    });

    useEffect(() => {
        engine?.wake();
    }, [engine, effectiveConfig, token, isUserReady]);

    const plan = useMemo(() => buildEcommercePlan({ product, variants, sizes, skuOverrides, slots }), [product, variants, sizes, skuOverrides, slots]);
    const validationErrors = useMemo(() => validateEcommerceInput({ product, variants, sizes, slots, plan }), [product, variants, sizes, slots, plan]);

    const latestTaskByItem = useMemo(() => {
        const map = new Map<string, WorkflowTask>();
        tasks.forEach((task) => {
            if (task.source !== "ecommerce" || !task.itemId) return;
            const current = map.get(task.itemId);
            // tasks 按新任务在前排列；同一毫秒内连续提交时保留先遇到的新任务，避免被旧任务覆盖。
            if (!current || task.startedAt > current.startedAt) map.set(task.itemId, task);
        });
        return map;
    }, [tasks]);

    const pendingAiItems = (items: EcommercePlanItem[]) =>
        items.filter((item) => {
            if (item.kind !== "ai") return false;
            if (locks[item.id]) return false;
            const existing = latestTaskByItem.get(item.id);
            if (existing && isWorkflowTaskActive(existing)) return false;
            const sameFingerprint = isSameItemFingerprint(item, existing, startedFingerprints);
            const existingSuccess = existing && (existing.status === "success" || existing.status === "partial") && existing.images.length > 0;
            return !(existingSuccess && sameFingerprint);
        });
    const pendingItems = useMemo(() => pendingAiItems(plan.aiItems), [plan.aiItems, latestTaskByItem, locks, startedFingerprints]);
    const costEstimate = useMemo(
        () => estimateEcommerceCost({ aiCount: pendingItems.length, model: suiteModel, executionMode, modelCosts }),
        [executionMode, modelCosts, pendingItems.length, suiteModel],
    );

    const itemStatuses = useMemo(() => {
        const statuses: Record<string, EcommerceAiStatus> = {};
        plan.aiItems.forEach((item) => {
            const task = latestTaskByItem.get(item.id);
            if (!task) {
                statuses[item.id] = { available: false, state: "empty", missing: "尚未生成" };
                return;
            }
            if (isWorkflowTaskActive(task)) {
                const queued = task.status === "queued";
                statuses[item.id] = { available: false, state: queued ? "queued" : "running", missing: queued ? "排队中" : "生成中" };
                return;
            }
            const image = findTaskImage(task);
            const locked = Boolean(locks[item.id]);
            const sameFingerprint = isSameItemFingerprint(item, task, startedFingerprints);
            const note = task.error?.trim();
            if (locked) {
                if (image) {
                    statuses[item.id] = { available: true, state: "locked", missing: sameFingerprint ? undefined : "方案已修改，已锁定旧图，仍按旧图导出" };
                } else {
                    statuses[item.id] = { available: false, state: "locked", missing: sameFingerprint ? note || "生成失败" : "方案已修改且没有可用旧图，请解锁后重新生成" };
                }
                return;
            }
            if (image && (task.status === "success" || task.status === "partial")) {
                statuses[item.id] = sameFingerprint
                    ? { available: true, state: "success" }
                    : { available: false, state: "stale", missing: "方案已修改，旧图已过期，需重新生成" };
                return;
            }
            const allCancelled = task.children.length > 0 && task.children.every((child) => child.cancelled);
            if (allCancelled) {
                statuses[item.id] = { available: false, state: "cancelled", missing: "已取消（未提交）" };
                return;
            }
            if (!sameFingerprint) {
                statuses[item.id] = { available: false, state: "stale", missing: "方案已修改，需重新生成" };
                return;
            }
            statuses[item.id] = { available: false, state: "failed", missing: note || "生成失败" };
        });
        return statuses;
    }, [latestTaskByItem, locks, plan.aiItems, startedFingerprints]);

    const exportManifest = useMemo(() => buildEcommerceExportManifest(plan, product, itemStatuses), [itemStatuses, plan, product]);

    useEffect(() => {
        previewUrlMapRef.current.forEach((url) => URL.revokeObjectURL(url));
        previewUrlMapRef.current.clear();
        localOutputCacheRef.current.clear();
        setPreviewUrls({});
        setPreviewModal(null);
    }, [identityScope, product, variants, sizes, skuOverrides, slots, exportManifest]);

    const runningCount = plan.aiItems.filter((item) => {
        const task = latestTaskByItem.get(item.id);
        return task && isWorkflowTaskActive(task);
    }).length;
    const successCount = plan.aiItems.filter((item) => itemStatuses[item.id]?.state === "success").length;
    const lockedCount = plan.aiItems.filter((item) => itemStatuses[item.id]?.state === "locked").length;
    const staleCount = plan.aiItems.filter((item) => itemStatuses[item.id]?.state === "stale").length;
    const failedItems = plan.aiItems.filter((item) => {
        const task = latestTaskByItem.get(item.id);
        return Boolean(task && itemStatuses[item.id]?.state === "failed" && !isWorkflowTaskActive(task));
    });
    const hasQueuedChildren = tasks.some((task) => task.source === "ecommerce" && task.children.some((child) => child.status === "queued"));

    const canvasProjectOptions = useMemo(
        () => canvasProjects.map((project) => ({ value: project.id, label: project.title || "未命名画布" })),
        [canvasProjects],
    );
    const targetProjectId = canvasProjectId || "";
    const targetDeliveries = useMemo(() => canvasDeliveries.filter((record) => record.projectId === targetProjectId), [canvasDeliveries, targetProjectId]);
    const deliveredDeliveryCount = targetDeliveries.filter((record) => record.status === "delivered").length;
    const queuedDeliveryCount = targetDeliveries.filter((record) => record.status === "queued").length;

    useEffect(() => {
        if (!hydrated || !identityScope) return;
        setState((current) => {
            let changed = false;
            const deliveries = current.canvasDeliveries.map((record) => {
                const receipt = readConfirmedDeliveryReceipt(record.projectId, record.imageId, record.queuedAt);
                const status = receipt ? ("delivered" as const) : ("queued" as const);
                if (record.status === status) return record;
                changed = true;
                return { ...record, status, deliveredAt: receipt ? receipt.receivedAt : undefined };
            });
            return changed ? { ...current, canvasDeliveries: deliveries } : current;
        });
    }, [hydrated, identityScope]);

    useEffect(() => {
        if (!hydrated || !identityScope) return;
        let active = true;
        const unsubscribe = subscribeWorkflowImageReceipts((receipt) => {
            if (!active || identityScopeRef.current !== identityScope) return;
            const projectId = typeof receipt?.targetProjectId === "string" ? receipt.targetProjectId : "";
            const imageId = typeof receipt?.imageId === "string" ? receipt.imageId : "";
            if (!projectId || !imageId) return;
            setState((current) => {
                let changed = false;
                const deliveries = current.canvasDeliveries.map((record) => {
                    if (record.projectId !== projectId || record.imageId !== imageId || record.status === "delivered") return record;
                    const confirmed = readConfirmedDeliveryReceipt(record.projectId, record.imageId, record.queuedAt);
                    if (!confirmed) return record;
                    changed = true;
                    return { ...record, status: "delivered" as const, deliveredAt: confirmed.receivedAt, error: undefined };
                });
                return changed ? { ...current, canvasDeliveries: deliveries } : current;
            });
        });
        return () => {
            active = false;
            unsubscribe();
        };
    }, [hydrated, identityScope]);

    const patchState = (patch: Partial<SavedState>) => setState((current) => ({ ...current, ...patch }));
    const patchProduct = (patch: Partial<EcommerceProductInfo>) => setState((current) => ({ ...current, product: { ...current.product, ...patch } }));

    const addVariant = () => {
        setState((current) => ({
            ...current,
            variants: [...current.variants, { id: `variant-${nanoid(6)}`, name: "", code: "", references: [] }],
        }));
    };

    const updateVariant = (id: string, patch: Partial<EcommerceVariant>) => {
        setState((current) => ({ ...current, variants: current.variants.map((variant) => (variant.id === id ? { ...variant, ...patch } : variant)) }));
    };

    const removeVariant = (id: string) => {
        setState((current) => {
            const skuOverridesNext = { ...current.skuOverrides };
            Object.keys(skuOverridesNext).filter((key) => key.startsWith(`${id}__`)).forEach((key) => delete skuOverridesNext[key]);
            return { ...current, variants: current.variants.filter((variant) => variant.id !== id), skuOverrides: skuOverridesNext };
        });
    };

    const updateSize = (id: string, patch: Partial<EcommerceSize>) => {
        setState((current) => ({ ...current, sizes: current.sizes.map((size) => (size.id === id ? { ...size, ...patch } : size)) }));
    };

    const removeSize = (id: string) => {
        setState((current) => {
            const skuOverridesNext = { ...current.skuOverrides };
            Object.keys(skuOverridesNext).filter((key) => key.endsWith(`__${id}`)).forEach((key) => delete skuOverridesNext[key]);
            return { ...current, sizes: current.sizes.filter((size) => size.id !== id), skuOverrides: skuOverridesNext };
        });
    };

    const toggleSlot = (key: keyof EcommerceSlotConfig, value: boolean) => {
        setState((current) => ({ ...current, slots: { ...current.slots, [key]: value } }));
    };

    const addReferencesToTarget = (target: Target, references: ReferenceImage[]) => {
        if (!references.length) return;
        setState((current) => {
            if (target.kind === "variant") {
                return { ...current, variants: current.variants.map((variant) => (variant.id === target.id ? { ...variant, references: [...variant.references, ...references] } : variant)) };
            }
            return { ...current, skuOverrides: { ...current.skuOverrides, [target.id]: [...(current.skuOverrides[target.id] || []), ...references] } };
        });
    };

    const removeReferenceFromTarget = (target: Target, referenceId: string) => {
        setState((current) => {
            if (target.kind === "variant") {
                return { ...current, variants: current.variants.map((variant) => (variant.id === target.id ? { ...variant, references: variant.references.filter((item) => item.id !== referenceId) } : variant)) };
            }
            const nextRefs = (current.skuOverrides[target.id] || []).filter((item) => item.id !== referenceId);
            const nextOverrides = { ...current.skuOverrides };
            if (nextRefs.length) nextOverrides[target.id] = nextRefs;
            else delete nextOverrides[target.id];
            return { ...current, skuOverrides: nextOverrides };
        });
    };

    const clearTarget = (target: Target) => {
        setState((current) => {
            if (target.kind === "variant") {
                return { ...current, variants: current.variants.map((variant) => (variant.id === target.id ? { ...variant, references: [] } : variant)) };
            }
            const nextOverrides = { ...current.skuOverrides };
            delete nextOverrides[target.id];
            return { ...current, skuOverrides: nextOverrides };
        });
    };

    const triggerUpload = (target: Target) => {
        uploadTargetRef.current = target;
        fileInputRef.current?.click();
    };

    const handleReferenceFiles = async (files?: FileList | null) => {
        const target = uploadTargetRef.current;
        const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        if (!target || !imageFiles.length) return;
        const uploadScope = identityScopeRef.current;
        const hide = message.loading("正在上传参考图...", 0);
        try {
            const uploaded = await Promise.all(
                imageFiles.map(async (file) => {
                    const image = await uploadImage(file);
                    return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey };
                }),
            );
            // 账号/游客切换后，旧身份发起的上传异步返回不能再写入新身份的参考图。
            if (!uploadScope || identityScopeRef.current !== uploadScope) return;
            addReferencesToTarget(target, uploaded);
            message.success(`已添加 ${uploaded.length} 张参考图`);
        } catch (error) {
            if (uploadScope && identityScopeRef.current !== uploadScope) return;
            message.error(error instanceof Error ? `参考图上传失败：${error.message}` : "参考图上传失败");
        } finally {
            hide();
        }
    };

    const handleAssetInsert = (payload: InsertAssetPayload) => {
        if (!assetTarget) return;
        if (payload.kind !== "image") {
            message.warning("电商套图只支持图片素材");
            return;
        }
        addReferencesToTarget(assetTarget, [
            {
                id: nanoid(),
                name: payload.title || "素材图片",
                type: payload.mimeType || "image/png",
                dataUrl: payload.dataUrl,
                storageKey: payload.storageKey,
            },
        ]);
        setAssetTarget(null);
    };

    const buildTaskInputForItem = (item: EcommercePlanItem, base: AiConfig): WorkflowTaskInput => {
        const preset = ecommercePlatformPresets[product.platform] || ecommercePlatformPresets.taobao;
        const quality = state.quality || base.quality || "auto";
        const generationConfig: WorkflowGenerationConfig = {
            model: suiteModel,
            imageModel: suiteModel,
            imageChannelId: suiteChannelId,
            quality,
            size: item.size,
            count: "1",
            apiMode: base.apiMode,
            timeout: base.timeout,
            streamImages: base.streamImages,
            streamPartialImages: base.streamPartialImages,
            responseFormatB64Json: base.responseFormatB64Json,
            codexCli: base.codexCli,
            systemPrompt: base.systemPrompt,
            promptTemplate: "",
            negativePrompt: "",
        };
        const runSpec: WorkflowRunSpec = { generationConfig, model: suiteModel, apiMode: base.apiMode, channelId: suiteChannelId };
        const logConfig = { ...generationConfig, channelMode: base.channelMode, activeChannelId: base.activeChannelId, imageChannelId: suiteChannelId };
        return {
            workflowId: `ecommerce:${product.code || "product"}`,
            workflowName: "电商套图",
            historyCategory: "电商套图",
            logTitle: [product.code, product.name].filter(Boolean).join("_") || "电商套图",
            prompt: item.prompt,
            inputs: {
                商品: product.name,
                货号: product.code,
                品牌: product.brand,
                颜色: item.variantName,
                颜色编码: item.variantCode,
                尺码: item.sizeName || "",
                SKU: item.skuCode || "",
                用途: item.usageLabel,
                分屏: item.title,
                顺序: String(item.order),
                平台: preset.label,
                分辨率: item.size,
            },
            references: item.references,
            config: generationConfig,
            logConfig,
            model: suiteModel,
            apiMode: base.apiMode,
            count: 1,
            executionMode: executionMode,
            runSpec,
            seriesTitle: item.title,
            dedupeKey: `ecommerce:${product.code}:${item.id}:${item.fingerprint}`,
            itemId: item.id,
            itemFingerprint: item.fingerprint,
            source: "ecommerce",
        };
    };

    const checkReady = () => {
        if (!engine) return false;
        const base = effectiveConfigRef.current;
        const config: AiConfig = {
            ...base,
            ...{ model: suiteModel, imageModel: suiteModel, imageChannelId: suiteChannelId, activeChannelId: suiteChannelId || base.activeChannelId, count: "1" },
            quality: state.quality || base.quality,
        };
        if (executionMode === "remote" && !token) {
            message.warning("当前实际按云端模式执行，请先登录账号");
            return false;
        }
        if (!isAiConfigReady(config, suiteModel)) {
            message.warning("请先完成图片模型 API 配置");
            openConfigDialog(true);
            return false;
        }
        return true;
    };

    const confirmSubmit = (options: { title: string; lines: ReactNode[]; okText: string }) =>
        new Promise<boolean>((resolve) => {
            let settled = false;
            modal.confirm({
                title: options.title,
                width: 520,
                content: <div className="space-y-1.5 text-sm">{options.lines.map((line, index) => <div key={index}>{line}</div>)}</div>,
                okText: options.okText,
                cancelText: "取消",
                onOk: () => {
                    if (settled) return;
                    settled = true;
                    resolve(true);
                },
                onCancel: () => {
                    if (settled) return;
                    settled = true;
                    resolve(false);
                },
            });
        });

    const startNewItemTask = (item: EcommercePlanItem, fingerprintMap: Record<string, string>) => {
        if (!engine) return false;
        const task = engine.enqueue(buildTaskInputForItem(item, effectiveConfigRef.current));
        if (!task) return false;
        fingerprintMap[item.id] = item.fingerprint;
        return true;
    };

    const startItems = async (items: EcommercePlanItem[]) => {
        if (starting || actionLockRef.current || !engine) return;
        if (!items.length) {
            message.warning("没有可生成的图片");
            return;
        }
        if (!checkReady()) return;
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        actionLockRef.current = true;
        setStarting(true);
        try {
            await engine.ensureReady();
            if (identityScopeRef.current !== runScope) return;
            engine.setConcurrency(normalizeWorkflowConcurrency(state.concurrency));
            const pending = pendingAiItems(items);
            if (pending.length) {
                const pendingCost = estimateEcommerceCost({ aiCount: pending.length, model: suiteModel, executionMode, modelCosts });
                const skipped = items.filter((item) => item.kind === "ai").length - pending.length;
                const confirmed = await confirmSubmit({
                    title: "确认批量生成电商套图",
                    okText: `确认提交 ${pending.length} 张`,
                    lines: [
                        <span key="product">商品：<b>{product.name || "未命名商品"}</b>{product.code ? `（${product.code}）` : ""}</span>,
                        <span key="count">剩余待提交：<b>{pending.length} 张</b> AI 图片（并发 {normalizeWorkflowConcurrency(state.concurrency)}，超出自动排队）</span>,
                        skipped > 0 ? <span key="skipped">跳过 {skipped} 张：已锁定、在途或同方案已成功，不会重复扣费</span> : null,
                        <span key="cost">预计费用：<b>{pendingCost.text}</b></span>,
                        <span key="compose">另有 {plan.composedCount} 张本地合成图，不调用 AI、不扣算力点</span>,
                    ].filter(Boolean),
                });
                if (!confirmed || identityScopeRef.current !== runScope) return;
            }
            const nextFingerprints = { ...startedFingerprints };
            let submitted = 0;
            let skipped = 0;
            for (const item of items) {
                if (item.kind !== "ai") continue;
                // 锁定的图片不允许被批量生成覆盖，即使方案改动导致 fingerprint 变化也要保留。
                if (locks[item.id]) {
                    skipped += 1;
                    continue;
                }
                const existing = latestTaskByItem.get(item.id);
                if (existing && isWorkflowTaskActive(existing)) {
                    skipped += 1;
                    continue;
                }
                const sameFingerprint = isSameItemFingerprint(item, existing, startedFingerprints);
                const existingSuccess = existing && (existing.status === "success" || existing.status === "partial") && findTaskImage(existing);
                if (existingSuccess && sameFingerprint) {
                    skipped += 1;
                    continue;
                }
                if (existing && existing.status === "failed" && sameFingerprint && engine.retryFailed(existing.id)) {
                    nextFingerprints[item.id] = item.fingerprint;
                    submitted += 1;
                    continue;
                }
                if (startNewItemTask(item, nextFingerprints)) submitted += 1;
                else skipped += 1;
            }
            if (identityScopeRef.current !== runScope) return;
            setState((current) => ({ ...current, startedFingerprints: nextFingerprints }));
            message.success(submitted ? `已提交 ${submitted} 张生成任务，保留 ${skipped} 张已有/在途结果` : "没有需要新提交的任务（已成功项已保留）");
        } catch (error) {
            if (identityScopeRef.current !== runScope) return;
            message.error(errorText(error, "启动电商套图失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                actionLockRef.current = false;
                setStarting(false);
            }
        }
    };

    const redoItem = async (item: EcommercePlanItem) => {
        if (actionLockRef.current || starting || redoingId || !engine) return;
        if (locks[item.id]) {
            message.warning("该图已锁定，请先解锁再重做");
            return;
        }
        if (!checkReady()) return;
        const existing = latestTaskByItem.get(item.id);
        if (existing && isWorkflowTaskActive(existing)) {
            message.warning("该图正在生成中，请稍候");
            return;
        }
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        actionLockRef.current = true;
        setRedoingId(item.id);
        try {
            const redoCost = estimateEcommerceCost({ aiCount: 1, model: suiteModel, executionMode, modelCosts });
            const confirmed = await confirmSubmit({
                title: "确认单图重做",
                okText: "确认重做 1 张",
                lines: [
                    <span key="item">重做图片：<b>{item.title}</b></span>,
                    <span key="cost">预计费用：<b>{redoCost.text}</b></span>,
                    <span key="note">仅重做这一张，不影响其他图片；重做失败时若已有成功结果会保留原结果。</span>,
                ],
            });
            if (!confirmed || identityScopeRef.current !== runScope) return;
            await engine.ensureReady();
            if (identityScopeRef.current !== runScope) return;
            engine.setConcurrency(normalizeWorkflowConcurrency(state.concurrency));
            if (existing && isSameItemFingerprint(item, existing, startedFingerprints) && existing.children.length === 1) {
                if (engine.redoChild(existing.id)) {
                    message.success("已开始单图重做，其他图片不受影响");
                    return;
                }
            }
            const nextFingerprints = { ...startedFingerprints };
            if (startNewItemTask(item, nextFingerprints)) {
                setState((current) => ({ ...current, startedFingerprints: nextFingerprints }));
                message.success("已开始单图重做，其他图片不受影响");
            } else {
                message.warning("该图正在生成中，请稍候");
            }
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "单图重做失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                actionLockRef.current = false;
                setRedoingId(null);
            }
        }
    };

    const retryFailedItems = async () => {
        if (!engine || !failedItems.length || starting || actionLockRef.current) return;
        if (!checkReady()) return;
        const candidates = failedItems.filter((item) => {
            if (locks[item.id]) return false;
            const task = latestTaskByItem.get(item.id);
            return Boolean(task && !isWorkflowTaskActive(task));
        });
        if (!candidates.length) {
            message.warning("失败项均已锁定或正在运行");
            return;
        }
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        actionLockRef.current = true;
        setStarting(true);
        try {
            await engine.ensureReady();
            if (identityScopeRef.current !== runScope) return;
            engine.setConcurrency(normalizeWorkflowConcurrency(state.concurrency));
            const retryCost = estimateEcommerceCost({ aiCount: candidates.length, model: suiteModel, executionMode, modelCosts });
            const confirmed = await confirmSubmit({
                title: "确认补跑失败项",
                okText: `确认补跑 ${candidates.length} 张`,
                lines: [
                    <span key="count">剩余待补跑：<b>{candidates.length} 张</b> AI 图片（已成功的图片保持不变）</span>,
                    <span key="cost">预计费用：<b>{retryCost.text}</b></span>,
                    <span key="note">失败重试可能再次向上游计费，请确认后继续</span>,
                ],
            });
            if (!confirmed || identityScopeRef.current !== runScope) return;
            let retried = 0;
            candidates.forEach((item) => {
                const task = latestTaskByItem.get(item.id);
                const current = task ? engine.getTask(task.id) : undefined;
                if (current && engine.retryFailed(current.id)) retried += 1;
            });
            message.success(retried ? `已补跑 ${retried} 个失败项，成功结果保持不变` : "失败项均已锁定或正在运行");
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "补跑失败项失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                actionLockRef.current = false;
                setStarting(false);
            }
        }
    };

    const cancelQueued = async () => {
        if (!hydrated || !identityScope || identityScopeRef.current !== identityScope || !engine || actionLockRef.current) return;
        let cancelled = 0;
        // 取消所有电商套图里的排队任务，而不只是当前方案仍保留的 item：方案改动后遗留的排队项也要能取消。
        engine.getTasks().forEach((task) => {
            if (task.source !== "ecommerce") return;
            if (!task.children.some((child) => child.status === "queued")) return;
            if (engine.cancelQueued(task.id)) cancelled += 1;
        });
        if (cancelled) message.success(`已取消 ${cancelled} 个排队任务（未提交，不产生扣费）`);
    };

    const toggleLock = (itemId: string) => {
        setState((current) => ({ ...current, locks: { ...current.locks, [itemId]: !current.locks[itemId] } }));
    };

    const getComposeSourceImage = (itemId: string) => {
        const image = findTaskImage(latestTaskByItem.get(itemId));
        return image ? { imageUrl: image.imageUrl || "", storageKey: image.storageKey || "" } : undefined;
    };

    const loadLocalOutput = async (key: string) => {
        const cached = localOutputCacheRef.current.get(key);
        if (cached) return cached;
        const runScope = identityScopeRef.current;
        if (!runScope) return null;
        const composed = await composeEcommerceLocalOutputs({
            plan,
            product,
            variants,
            manifest: exportManifest,
            aiStatus: itemStatuses,
            getSourceImage: getComposeSourceImage,
            onlyKeys: [key],
        });
        if (identityScopeRef.current !== runScope) return null;
        const output = composed.outputs.find((entry) => entry.key === key);
        if (!output) {
            message.warning(composed.skipReasons[0] || "当前成品尚未生成完整，无法打开");
            return null;
        }
        const entry: LocalOutputCacheEntry = { blob: output.blob, fileName: output.fileName, title: output.title };
        localOutputCacheRef.current.set(key, entry);
        return entry;
    };

    const previewOutput = async (key: string, fallbackTitle: string) => {
        if (outputActionLockRef.current || outputBusyKey) return;
        const blocker = getEcommerceExportBlocker(product);
        if (blocker) {
            message.warning(blocker.replace("导出", "预览或下载"));
            return;
        }
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        outputActionLockRef.current = true;
        setOutputBusyKey(`${key}:preview`);
        try {
            const entry = await loadLocalOutput(key);
            if (!entry || identityScopeRef.current !== runScope) return;
            let url = previewUrlMapRef.current.get(key);
            if (!url) {
                const createdUrl = URL.createObjectURL(entry.blob);
                url = createdUrl;
                previewUrlMapRef.current.set(key, createdUrl);
                setPreviewUrls((current) => ({ ...current, [key]: createdUrl }));
            }
            setPreviewModal({ key, title: entry.title || fallbackTitle });
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "成品预览生成失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                outputActionLockRef.current = false;
                setOutputBusyKey(null);
            }
        }
    };

    const downloadOutput = async (key: string, fallbackTitle: string) => {
        if (outputActionLockRef.current || outputBusyKey) return;
        const blocker = getEcommerceExportBlocker(product);
        if (blocker) {
            message.warning(blocker.replace("导出", "预览或下载"));
            return;
        }
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        outputActionLockRef.current = true;
        setOutputBusyKey(`${key}:download`);
        try {
            const entry = await loadLocalOutput(key);
            if (!entry || identityScopeRef.current !== runScope) return;
            saveAs(entry.blob, entry.fileName || `${safeFileName(fallbackTitle)}.jpg`);
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "成品下载失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                outputActionLockRef.current = false;
                setOutputBusyKey(null);
            }
        }
    };

    const toCanvasImage = (record: EcommerceCanvasDelivery) => ({
        imageId: record.imageId,
        imageUrl: record.imageUrl || "",
        storageKey: record.storageKey || undefined,
        prompt: record.prompt,
        workflowName: record.workflowName,
        width: record.width,
        height: record.height,
    });

    const deliverOutputsToCanvas = async () => {
        if (!hydrated || delivering || deliveryLockRef.current) return;
        const runScope = identityScopeRef.current;
        const targetProject = state.canvasProjectId.trim();
        if (!runScope) return;
        if (!targetProject) {
            message.warning("请先选择目标画布；未选择时仅保留工作流与本地导出");
            return;
        }
        const blocker = getEcommerceExportBlocker(product);
        if (blocker) {
            message.warning(blocker.replace("导出", "投送"));
            return;
        }
        deliveryLockRef.current = true;
        setDelivering(true);
        try {
            const composed = await composeEcommerceLocalOutputs({
                plan,
                product,
                variants,
                manifest: exportManifest,
                aiStatus: itemStatuses,
                getSourceImage: getComposeSourceImage,
            });
            if (identityScopeRef.current !== runScope) return;
            if (!composed.outputs.length) {
                message.warning(composed.skipReasons[0] || "当前没有可投送的成品，请先生成并确保结果可用");
                return;
            }
            const existingRecords = stateRef.current.canvasDeliveries || [];
            const nextRecords: EcommerceCanvasDelivery[] = [];
            const errors: string[] = [];
            let outputIndex = 0;
            for (const output of composed.outputs) {
                if (identityScopeRef.current !== runScope) return;
                outputIndex += 1;
                let contentHash = "";
                try {
                    contentHash = await hashBlobContent(output.blob);
                } catch {
                    errors.push(`${output.title}：读取合成图片失败`);
                    continue;
                }
                if (identityScopeRef.current !== runScope) return;
                const imageId = `ecom-${hashWorkflowIdentity(`${output.key}|${contentHash}`)}`;
                const existing = existingRecords.find((record) => record.projectId === targetProject && record.key === output.key && record.imageId === imageId);
                let record: EcommerceCanvasDelivery | undefined;
                if (existing) {
                    // 复送复用首次上传的原图记录，不重新上传 / 生图；刷新 queuedAt 后必须等画布刷新本轮回执，
                    // 不能用历史回执直接证明本次已接收（画布对同一稳定 imageId 只确认节点已存在，不重复建节点）。
                    record = { ...existing, status: "queued", queuedAt: Date.now(), deliveredAt: undefined, error: undefined, order: outputIndex };
                } else {
                    try {
                        const uploaded = await uploadImage(output.blob);
                        if (identityScopeRef.current !== runScope) return;
                        record = {
                            key: output.key,
                            imageId,
                            projectId: targetProject,
                            imageUrl: uploaded.url,
                            storageKey: uploaded.storageKey,
                            prompt: output.title,
                            workflowName: "电商套图",
                            width: uploaded.width || output.width,
                            height: uploaded.height || output.height,
                            order: outputIndex,
                            status: "queued",
                            queuedAt: Date.now(),
                        };
                    } catch (error) {
                        errors.push(`${output.title}：${errorText(error, "保存到存储失败")}`);
                        continue;
                    }
                }
                if (identityScopeRef.current !== runScope) return;
                nextRecords.push(record);
            }
            if (identityScopeRef.current !== runScope) return;
            if (!nextRecords.length) {
                message.error(errors[0] || "没有成品成功保存到存储，未能投送");
                return;
            }
            setState((current) => {
                const map = new Map(current.canvasDeliveries.map((record) => [`${record.projectId}:${record.key}:${record.imageId}`, record]));
                nextRecords.forEach((record) => map.set(`${record.projectId}:${record.key}:${record.imageId}`, record));
                return { ...current, canvasDeliveries: Array.from(map.values()) };
            });
            const queued = nextRecords.filter((record) => record.status === "queued" && (record.imageUrl || record.storageKey));
            if (queued.length) postWorkflowImages(queued.map(toCanvasImage), targetProject);
            if (errors.length) {
                message.warning(`已投送 ${queued.length} 张成品，${errors.length} 张失败：${errors[0]}`);
            } else if (queued.length) {
                message.success(`已按用途与款色顺序向目标画布投送 ${queued.length} 张成品（等待画布回执确认）`);
            } else {
                message.success("目标画布已接收全部成品，无需重复投送");
            }
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "投送成品到画布失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                deliveryLockRef.current = false;
                setDelivering(false);
            }
        }
    };

    const resendQueuedDeliveries = () => {
        if (!hydrated || !targetProjectId || resending || resendLockRef.current || delivering) return;
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        resendLockRef.current = true;
        setResending(true);
        try {
            let changed = false;
            const now = Date.now();
            const updated = stateRef.current.canvasDeliveries.map((record) => {
                if (record.projectId !== targetProjectId || record.status !== "queued") return record;
                // 显式重送会开启新一轮等待：刷新 queuedAt，旧回执自动失效，必须等画布刷新回执事件才算本次收到。
                changed = true;
                return { ...record, status: "queued" as const, queuedAt: now, deliveredAt: undefined, error: undefined };
            });
            if (changed) setState((current) => ({ ...current, canvasDeliveries: updated }));
            const queued = updated
                .filter((record) => record.projectId === targetProjectId && record.status === "queued" && (record.imageUrl || record.storageKey))
                .sort((a, b) => a.queuedAt - b.queuedAt || a.order - b.order);
            if (!queued.length) {
                message.info("目标画布没有需要重送的未回执成品");
                return;
            }
            // 原图重送：直接复用记录里的稳定 imageId、storageKey 与原图地址，不重新生图、不产生重复节点。
            postWorkflowImages(queued.map(toCanvasImage), targetProjectId);
            message.success(`已原图重送 ${queued.length} 张未回执成品（不重新生图）`);
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "重送未回执成品失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                resendLockRef.current = false;
                setResending(false);
            }
        }
    };

    const exportCsvOnly = async () => {
        if (!hydrated || exporting || exportLockRef.current) return;
        const blocker = getEcommerceExportBlocker(product);
        if (blocker) {
            message.warning(blocker);
            return;
        }
        if (!plan.skus.length) {
            message.warning("请先配置至少一个颜色和尺码，生成 SKU 对照表");
            return;
        }
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        exportLockRef.current = true;
        setExporting("csv");
        try {
            const csv = buildEcommerceSkuCsv(exportManifest.skuRows);
            if (identityScopeRef.current !== runScope) return;
            saveAs(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${safeFileName(product.code || product.name || "商品")}_SKU对照.csv`);
            setExportReport({ missing: exportManifest.missing, exported: exportManifest.skuRows.length });
            message.success("SKU 对照 CSV 已导出（文件路径按 ZIP 内 images/ 目录规划）");
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "CSV 导出失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                exportLockRef.current = false;
                setExporting(null);
            }
        }
    };

    const exportZip = async () => {
        if (!hydrated || exporting || exportLockRef.current) return;
        const blocker = getEcommerceExportBlocker(product);
        if (blocker) {
            message.warning(blocker);
            return;
        }
        if (!plan.aiItems.length) {
            message.warning("没有可导出的方案");
            return;
        }
        const runScope = identityScopeRef.current;
        if (!runScope) return;
        exportLockRef.current = true;
        setExporting("zip");
        try {
            const composed = await composeEcommerceLocalOutputs({
                plan,
                product,
                variants,
                manifest: exportManifest,
                aiStatus: itemStatuses,
                getSourceImage: getComposeSourceImage,
            });
            if (identityScopeRef.current !== runScope) return;
            const files: Array<{ name: string; data: Blob | string }> = composed.outputs.map((output) => ({ name: `images/${output.fileName}`, data: output.blob }));
            const finalManifest = buildEcommerceExportManifest(plan, product, composed.runtimeAiStatus);
            const failedMissing: string[] = [];
            if (composed.failedSkuReasons.size) {
                // 单张 SKU 图合成失败时同步修正最终清单，避免 CSV 仍把没进压缩包的 SKU 图标成可用。
                finalManifest.skuFiles.forEach((file, index) => {
                    const reason = composed.failedSkuReasons.get(file.skuId || "");
                    if (!reason) return;
                    file.available = false;
                    file.missing = reason;
                    const row = finalManifest.skuRows[index];
                    failedMissing.push(`${row?.skuCode || file.skuId || "SKU"}：${reason}`);
                });
            }
            finalManifest.missing = Array.from(new Set([...finalManifest.missing, ...failedMissing]));
            const writtenPaths = files.map((file) => file.name);
            const rows = finalizeEcommerceSkuRows(finalManifest, writtenPaths);
            files.push({ name: "SKU对照.csv", data: buildEcommerceSkuCsv(rows) });
            const zip = await createZip(files);
            if (identityScopeRef.current !== runScope) return;
            saveAs(zip, `${safeFileName(product.code || product.name || "商品")}_电商套图.zip`);
            const missing = Array.from(new Set([...finalManifest.missing, ...composed.skipReasons]));
            setExportReport({ missing, exported: composed.outputs.length });
            if (missing.length) message.warning(`商品 ZIP 已导出 ${composed.outputs.length} 张图片，但有 ${missing.length} 项缺图/失败，详见导出提示`);
            else message.success(`商品 ZIP 已导出：${composed.outputs.length} 张图片 + SKU 对照 CSV`);
        } catch (error) {
            if (identityScopeRef.current === runScope) message.error(errorText(error, "商品 ZIP 导出失败"));
        } finally {
            if (identityScopeRef.current === runScope) {
                exportLockRef.current = false;
                setExporting(null);
            }
        }
    };

    if (!hydrated) {
        return (
            <main className={`${embedded ? "h-full" : "h-full overflow-y-auto"} flex items-center justify-center`}>
                <LoaderCircle className="size-5 animate-spin text-stone-400" />
            </main>
        );
    }

    const startDisabled = starting || Boolean(redoingId) || !plan.aiItems.length || validationErrors.length > 0;
    const missingPreview = exportManifest.missing.slice(0, 6);

    return (
        <main className={`${embedded ? "h-full" : "h-full"} overflow-y-auto bg-stone-50 p-4 text-stone-950 dark:bg-stone-950 dark:text-stone-50`}>
            <div className={`${embedded ? "max-w-none" : "mx-auto max-w-[1500px]"} flex flex-col gap-4`}>
                <section className="rounded-lg border border-stone-200 bg-white/85 p-4 shadow-sm dark:border-stone-800 dark:bg-stone-900/70">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                            <div className="flex items-center gap-2 text-lg font-semibold">
                                <Sparkles className="size-5" />
                                电商套图
                            </div>
                            <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">填写商品信息并绑定各颜色参考图，审核去重方案与费用后，通过现有生图链路批量生成；支持同色复用、单 SKU 覆写、锁定重做和真实文字排版导出。</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button icon={<Table2 className="size-4" />} loading={exporting === "csv"} onClick={() => void exportCsvOnly()}>
                                导出 SKU CSV
                            </Button>
                            <Button type="primary" icon={<FileArchive className="size-4" />} loading={exporting === "zip"} onClick={() => void exportZip()}>
                                导出商品 ZIP
                            </Button>
                        </div>
                    </div>
                    {exportReport ? (
                        <div className={`mt-3 rounded-md border px-3 py-2 text-xs ${exportReport.missing.length ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300" : "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"}`}>
                            <div className="font-medium">最近导出：{exportReport.exported} 项{exportReport.missing.length ? `，${exportReport.missing.length} 项缺图/失败` : "，全部完整"}</div>
                            {exportReport.missing.length ? (
                                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                                    {exportReport.missing.slice(0, 8).map((item) => (
                                        <li key={item}>{item}</li>
                                    ))}
                                    {exportReport.missing.length > 8 ? <li>…另有 {exportReport.missing.length - 8} 项，详见 CSV 缺图说明</li> : null}
                                </ul>
                            ) : null}
                        </div>
                    ) : null}
                </section>

                <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
                    <div className="space-y-4">
                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-3 flex items-center gap-2 text-base font-semibold">
                                <Palette className="size-4" />
                                1. 商品信息
                            </div>
                            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>商品名称 *</span>
                                    <Input value={product.name} placeholder="例如：法式收腰连衣裙" onChange={(event) => patchProduct({ name: event.target.value })} />
                                </label>
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>货号 / 商品编码 *</span>
                                    <Input value={product.code} placeholder="例如：SPU-2026-001" onChange={(event) => patchProduct({ code: event.target.value })} />
                                </label>
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>品牌</span>
                                    <Input value={product.brand} placeholder="例如：AURORA" onChange={(event) => patchProduct({ brand: event.target.value })} />
                                </label>
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>商品类目</span>
                                    <Select className="w-full" value={product.category} options={ecommerceCategoryOptions.map((item) => ({ value: item.value, label: item.label }))} onChange={(value) => patchProduct({ category: value as EcommerceCategoryId })} />
                                </label>
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>目标平台</span>
                                    <Select className="w-full" value={product.platform} options={ecommercePlatformOptions.map((item) => ({ value: item.value, label: item.label }))} onChange={(value) => patchProduct({ platform: value as EcommercePlatformId })} />
                                </label>
                                <div className="grid grid-cols-2 gap-2">
                                    <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                        <span>强调色</span>
                                        <input type="color" className="h-8 w-full cursor-pointer rounded border border-stone-300 bg-transparent dark:border-stone-700" value={product.accentColor} onChange={(event) => patchProduct({ accentColor: event.target.value })} />
                                    </label>
                                    <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                        <span>文字色</span>
                                        <input type="color" className="h-8 w-full cursor-pointer rounded border border-stone-300 bg-transparent dark:border-stone-700" value={product.textColor} onChange={(event) => patchProduct({ textColor: event.target.value })} />
                                    </label>
                                </div>
                            </div>
                            <div className="mt-3 grid gap-3 lg:grid-cols-2">
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>核心卖点（每行/逗号分隔，可编辑排版内容）</span>
                                    <Input.TextArea value={product.sellingPoints} autoSize={{ minRows: 2, maxRows: 5 }} placeholder={"例如：\n冰丝凉感面料\n高腰显瘦版型\n通勤约会均可穿"} onChange={(event) => patchProduct({ sellingPoints: event.target.value })} />
                                </label>
                                <label className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>规格参数（每行一条，例如 面料：棉 95%；版型：修身）</span>
                                    <Input.TextArea value={product.specs} autoSize={{ minRows: 2, maxRows: 5 }} placeholder={"面料：棉 95% 氨纶 5%\n版型：高腰修身\n适用季节：春夏秋"} onChange={(event) => patchProduct({ specs: event.target.value })} />
                                </label>
                            </div>
                            <p className="mt-2 text-xs text-stone-500 dark:text-stone-400">{ecommerceCategoryOptions.find((item) => item.value === product.category)?.cue} · {ecommercePlatformPresets[product.platform]?.note}</p>
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2 text-base font-semibold">
                                    <ImagePlus className="size-4" />
                                    2. 颜色 / 款式与独立参考图
                                </div>
                                <Button size="small" icon={<Plus className="size-3.5" />} onClick={addVariant}>
                                    添加颜色 / 款式
                                </Button>
                            </div>
                            <div className="space-y-3">
                                {variants.map((variant, index) => (
                                    <div key={variant.id} className="rounded-lg border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-950">
                                        <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_120px_auto]">
                                            <Input value={variant.name} placeholder={`颜色 / 款式名称（如 黑色）`} onChange={(event) => updateVariant(variant.id, { name: event.target.value })} />
                                            <Input value={variant.code} placeholder="颜色编码（如 BK）" onChange={(event) => updateVariant(variant.id, { code: event.target.value })} />
                                            <div className="flex items-center gap-1">
                                                <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => triggerUpload({ kind: "variant", id: variant.id })}>
                                                    上传
                                                </Button>
                                                <Button size="small" icon={<ImagePlus className="size-3.5" />} onClick={() => setAssetTarget({ kind: "variant", id: variant.id })}>
                                                    素材
                                                </Button>
                                                <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => removeVariant(variant.id)} />
                                            </div>
                                        </div>
                                        <div className="mt-2 flex flex-wrap items-center gap-2">
                                            {variant.references.length ? (
                                                variant.references.map((reference) => (
                                                    <div key={reference.id} className="group relative size-16 overflow-hidden rounded-md border border-stone-200 bg-white dark:border-stone-700 dark:bg-stone-900">
                                                        <img src={reference.dataUrl} alt={reference.name} className="size-full object-cover" />
                                                        <button type="button" className="absolute right-0 top-0 hidden rounded-bl bg-black/65 p-0.5 text-white group-hover:block" onClick={() => removeReferenceFromTarget({ kind: "variant", id: variant.id }, reference.id)} aria-label="删除参考图">
                                                            <Trash2 className="size-3" />
                                                        </button>
                                                    </div>
                                                ))
                                            ) : (
                                                <div className="text-xs text-stone-500 dark:text-stone-400">请为该颜色 / 款式绑定独立参考图（第 {index + 1} 个款式）</div>
                                            )}
                                            {variant.references.length > 1 ? (
                                                <Button size="small" type="text" onClick={() => clearTarget({ kind: "variant", id: variant.id })}>
                                                    清空
                                                </Button>
                                            ) : null}
                                        </div>
                                    </div>
                                ))}
                            </div>

                            <div className="mt-4">
                                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                    <div className="text-sm font-medium">尺码（同色不同尺码复用参考图与套图）</div>
                                    <Button size="small" icon={<Plus className="size-3.5" />} onClick={() => patchState({ sizes: [...sizes, { id: `size-${nanoid(6)}`, name: "", code: "" }] })}>
                                        添加尺码
                                    </Button>
                                </div>
                                <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                                    {sizes.map((size) => (
                                        <div key={size.id} className="flex items-center gap-1">
                                            <Input value={size.name} placeholder="尺码（如 S）" onChange={(event) => updateSize(size.id, { name: event.target.value })} />
                                            <Input value={size.code} placeholder="尺码编码" onChange={(event) => updateSize(size.id, { code: event.target.value })} />
                                            <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => removeSize(size.id)} />
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-3 flex items-center gap-2 text-base font-semibold">
                                <Layers3 className="size-4" />
                                3. 输出分组配置
                            </div>
                            <div className="grid gap-4 lg:grid-cols-3">
                                <div>
                                    <div className="mb-2 text-sm font-medium">主图组</div>
                                    <div className="space-y-2">
                                        {ecommerceMainSlots.map((slot) => (
                                            <label key={slot.id} className="flex items-center gap-2 text-sm">
                                                <input type="checkbox" checked={Boolean(slots[slot.id])} onChange={(event) => toggleSlot(slot.id, event.target.checked)} />
                                                {slot.label}
                                                <span className="text-xs text-stone-500">1:1</span>
                                            </label>
                                        ))}
                                    </div>
                                </div>
                                <div>
                                    <div className="mb-2 text-sm font-medium">详情分屏（按此顺序合成）</div>
                                    <div className="space-y-2">
                                        {ecommerceDetailSlots.map((slot) => (
                                            <label key={slot.id} className="flex items-center gap-2 text-sm">
                                                <input type="checkbox" checked={Boolean(slots[slot.id])} onChange={(event) => toggleSlot(slot.id, event.target.checked)} />
                                                {slot.label}
                                                <span className="text-xs text-stone-500">{ecommercePlatformPresets[product.platform]?.detailWidth}×{ecommercePlatformPresets[product.platform]?.detailHeights[slot.id as keyof typeof ecommercePlatformPresets.taobao.detailHeights]}</span>
                                            </label>
                                        ))}
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <div className="mb-2 text-sm font-medium">附加输出</div>
                                    <label className="flex items-center gap-2 text-sm">
                                        <input type="checkbox" checked={slots.sku} onChange={(event) => toggleSlot("sku", event.target.checked)} />
                                        SKU 图（同色共用基础图，按 SKU 合成文字）
                                    </label>
                                    <label className="flex items-center gap-2 text-sm">
                                        <input type="checkbox" checked={slots.composeLong} onChange={(event) => toggleSlot("composeLong", event.target.checked)} />
                                        详情分屏合成长图
                                    </label>
                                    <p className="text-xs text-stone-500 dark:text-stone-400">真实文字与参数由本地 Canvas 排版合成，不额外发起 AI 请求。</p>
                                </div>
                            </div>
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-3 flex items-center gap-2 text-base font-semibold">
                                <Table2 className="size-4" />
                                4. SKU 对照与单 SKU 覆写
                            </div>
                            {plan.skus.length ? (
                                <div className="overflow-x-auto">
                                    <table className="w-full min-w-[920px] border-collapse text-xs">
                                        <thead>
                                            <tr className="border-b border-stone-200 text-left text-stone-500 dark:border-stone-800 dark:text-stone-400">
                                                <th className="py-2 pr-2">SKU 编码</th>
                                                <th className="py-2 pr-2">颜色 / 款式</th>
                                                <th className="py-2 pr-2">尺码</th>
                                                <th className="py-2 pr-2">SKU 图来源</th>
                                                <th className="py-2 pr-2">单 SKU 覆写参考</th>
                                                <th className="py-2 pr-2">SKU 成品</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {plan.skus.map((sku) => {
                                                const overrides = skuOverrides[sku.id] || [];
                                                return (
                                                    <tr key={sku.id} className="border-b border-stone-100 last:border-none dark:border-stone-800/70">
                                                        <td className="py-2 pr-2 font-medium">{sku.code}</td>
                                                        <td className="py-2 pr-2">{sku.variantName}{sku.variantCode ? `（${sku.variantCode}）` : ""}</td>
                                                        <td className="py-2 pr-2">{sku.sizeName}{sku.sizeCode && sku.sizeCode !== sku.sizeName ? `（${sku.sizeCode}）` : ""}</td>
                                                        <td className="py-2 pr-2">
                                                            {sku.override ? <Tag color="purple" className="m-0">单 SKU 覆写</Tag> : <Tag className="m-0">复用同色参考图</Tag>}
                                                        </td>
                                                        <td className="py-2 pr-2">
                                                            <div className="flex items-center gap-1">
                                                                {overrides.slice(0, 3).map((reference) => (
                                                                    <img key={reference.id} src={reference.dataUrl} alt={reference.name} className="size-8 rounded border border-stone-200 object-cover dark:border-stone-700" />
                                                                ))}
                                                                <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => triggerUpload({ kind: "sku", id: sku.id })}>
                                                                    上传
                                                                </Button>
                                                                <Button size="small" icon={<ImagePlus className="size-3.5" />} onClick={() => setAssetTarget({ kind: "sku", id: sku.id })}>
                                                                    素材
                                                                </Button>
                                                                {overrides.length ? (
                                                                    <Button size="small" type="text" onClick={() => clearTarget({ kind: "sku", id: sku.id })}>
                                                                        清除
                                                                    </Button>
                                                                ) : null}
                                                            </div>
                                                        </td>
                                                        <td className="py-2 pr-2">
                                                            <div className="flex items-center gap-1">
                                                                <Button size="small" loading={outputBusyKey === `sku:${sku.id}:preview`} disabled={Boolean(outputBusyKey)} onClick={() => void previewOutput(`sku:${sku.id}`, `${sku.variantName}${sku.sizeName ? ` · ${sku.sizeName}` : ""} · SKU图`)}>
                                                                    预览
                                                                </Button>
                                                                <Button size="small" icon={<Download className="size-3.5" />} loading={outputBusyKey === `sku:${sku.id}:download`} disabled={Boolean(outputBusyKey)} onClick={() => void downloadOutput(`sku:${sku.id}`, `${sku.variantName}${sku.sizeName ? ` · ${sku.sizeName}` : ""} · SKU图`)}>
                                                                    下载
                                                                </Button>
                                                            </div>
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="添加颜色和尺码后会自动生成 SKU 对照" />
                            )}
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-3 flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 text-base font-semibold">
                                    <CheckCircle2 className="size-4" />
                                    5. 结果（按用途分组）
                                </div>
                                <div className="flex flex-wrap items-center gap-1 text-xs">
                                    <Tag className="m-0" color="processing">在途 {runningCount}</Tag>
                                    <Tag className="m-0" color="success">成功 {successCount}</Tag>
                                    {lockedCount ? <Tag className="m-0" color="blue">锁定 {lockedCount}</Tag> : null}
                                    {staleCount ? <Tag className="m-0" color="warning">旧图 {staleCount}</Tag> : null}
                                    <Tag className="m-0" color={failedItems.length ? "error" : "default"}>失败 {failedItems.length}</Tag>
                                </div>
                            </div>
                            {!plan.items.length ? (
                                <Empty description="填写商品信息并启用至少一个输出分组后，这里会显示方案结果" />
                            ) : (
                                <div className="space-y-5">
                                    {(["main", "detail", "sku", "long"] as const).map((group) => {
                                        const groupItems = plan.items.filter((item) => item.group === group);
                                        if (!groupItems.length) return null;
                                        const groupTitle = group === "main" ? "主图" : group === "detail" ? "详情分屏" : group === "sku" ? "SKU 图" : "详情长图";
                                        return (
                                            <div key={group}>
                                                <div className="mb-2 text-sm font-medium">{groupTitle}</div>
                                                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                                    {groupItems.map((item) => {
                                                        const task = latestTaskByItem.get(item.id);
                                                        const status = itemStatuses[item.id];
                                                        const active = task ? isWorkflowTaskActive(task) : false;
                                                        const image = findTaskImage(task);
                                                        const locked = Boolean(locks[item.id]);
                                                        const variant = findVariant(variants, item.variantId);
                                                        const sku = item.skuId ? plan.skus.find((entry) => entry.id === item.skuId) : undefined;
                                                        if (item.kind === "compose") {
                                                            const dependencyReady = (item.dependsOn || []).every((id) => itemStatuses[id]?.available);
                                                            return (
                                                                <article key={item.id} className="rounded-lg border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-950">
                                                                    <div className="flex items-start justify-between gap-2">
                                                                        <div className="min-w-0">
                                                                            <div className="truncate text-sm font-medium">{item.title}</div>
                                                                            <div className="mt-1 text-xs text-stone-500 dark:text-stone-400">{item.size} · 本地合成 · 不计费</div>
                                                                        </div>
                                                                        <Tag className="m-0" color={dependencyReady ? "success" : active ? "processing" : "default"}>
                                                                            {dependencyReady ? "可合成" : "等待分屏"}
                                                                        </Tag>
                                                                    </div>
                                                                    <div className="mt-2 text-xs text-stone-500 dark:text-stone-400">按顺序拼接：{ecommerceDetailSlots.filter((slot) => slots[slot.id]).map((slot) => slot.label).join(" → ")}；导出时可本地合成最终长图，不重新生图。</div>
                                                                    <div className="mt-2 flex flex-wrap gap-2">
                                                                        <Button size="small" icon={<FileText className="size-3.5" />} loading={outputBusyKey === `long:${item.id}:preview`} disabled={Boolean(outputBusyKey)} onClick={() => void previewOutput(`long:${item.id}`, item.title)}>
                                                                            预览长图
                                                                        </Button>
                                                                        <Button size="small" icon={<Download className="size-3.5" />} loading={outputBusyKey === `long:${item.id}:download`} disabled={Boolean(outputBusyKey)} onClick={() => void downloadOutput(`long:${item.id}`, item.title)}>
                                                                            下载长图
                                                                        </Button>
                                                                    </div>
                                                                </article>
                                                            );
                                                        }
                                                        const overlay = item.slotId ? getEcommerceOverlay(item.slotId, product, variant || { id: item.variantId, name: item.variantName, code: item.variantCode, references: [] }, sku) : null;
                                                        const statusState = active ? (task?.status === "queued" ? "queued" : "running") : status?.state || (task ? "failed" : "empty");
                                                        const isStale = statusState === "stale";
                                                        const isLockedState = statusState === "locked";
                                                        const isOverride = item.group === "sku" && Boolean(item.skuId);
                                                        const displayStatus = active
                                                            ? task?.status === "queued"
                                                                ? "排队中"
                                                                : "生成中"
                                                            : statusState === "success"
                                                              ? "已完成"
                                                              : statusState === "stale"
                                                                ? "旧图（方案已修改）"
                                                                : statusState === "locked"
                                                                  ? status?.available
                                                                      ? status.missing
                                                                          ? "已锁定 · 旧图"
                                                                          : "已锁定"
                                                                      : "已锁定 · 缺图"
                                                                  : statusState === "cancelled"
                                                                    ? "已取消（未提交）"
                                                                    : statusState === "failed"
                                                                      ? "失败"
                                                                      : statusState === "queued"
                                                                        ? "排队中"
                                                                        : statusState === "running"
                                                                          ? "生成中"
                                                                          : "待生成";
                                                        const statusTextClass =
                                                            statusState === "success" || (isLockedState && status?.available)
                                                                ? "text-emerald-600 dark:text-emerald-400"
                                                                : isStale || isLockedState
                                                                  ? "text-amber-600 dark:text-amber-400"
                                                                  : statusState === "failed" || statusState === "cancelled"
                                                                    ? "text-red-600 dark:text-red-400"
                                                                    : "text-stone-500 dark:text-stone-400";
                                                        const showMissingNote = Boolean(status?.missing && !active && (isStale || isLockedState || !status?.available));
                                                        const missingClass = isStale || isLockedState
                                                            ? "rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                                                            : statusState === "cancelled"
                                                              ? "rounded bg-stone-100 px-2 py-1 text-[11px] text-stone-600 dark:bg-stone-800 dark:text-stone-300"
                                                              : "rounded bg-red-50 px-2 py-1 text-[11px] text-red-600 dark:bg-red-950/40 dark:text-red-300";
                                                        return (
                                                            <article key={item.id} className="overflow-hidden rounded-lg border border-stone-200 bg-stone-50 dark:border-stone-800 dark:bg-stone-950">
                                                                <div className="flex items-start justify-between gap-2 p-3 pb-2">
                                                                    <div className="min-w-0">
                                                                        <div className="truncate text-sm font-medium">{item.title}</div>
                                                                        <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-stone-500 dark:text-stone-400">
                                                                            <Tag className="m-0 text-[10px]">{item.usageLabel}</Tag>
                                                                            <Tag className="m-0 text-[10px]">{item.size}</Tag>
                                                                            {isOverride ? <Tag className="m-0 text-[10px]" color="purple">单 SKU 覆写</Tag> : null}
                                                                            {item.group === "sku" ? <Tag className="m-0 text-[10px]">同色共用基础图</Tag> : null}
                                                                        </div>
                                                                    </div>
                                                                    <Button size="small" icon={locked ? <Lock className="size-3.5" /> : <Unlock className="size-3.5" />} onClick={() => toggleLock(item.id)} title={locked ? "解锁" : "锁定，防止重做"} />
                                                                </div>
                                                                <div className="relative aspect-[4/3] overflow-hidden bg-stone-200 dark:bg-stone-800">
                                                                    {image ? (
                                                                        <>
                                                                            <Image src={image.imageUrl} alt={item.title} className="!h-full !w-full object-cover" preview={false} />
                                                                            {item.textOverlay && overlay ? (
                                                                                <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-2 text-white">
                                                                                    <div className="text-[10px] uppercase opacity-80">{overlay.layout === "table" ? overlay.eyebrow : "eyebrow" in overlay ? overlay.eyebrow : ""}</div>
                                                                                    {"title" in overlay && overlay.title ? <div className="line-clamp-1 text-xs font-semibold">{overlay.title}</div> : null}
                                                                                    {"bullets" in overlay && overlay.bullets?.length ? <div className="line-clamp-1 text-[10px] opacity-90">{overlay.bullets.join(" · ")}</div> : null}
                                                                                    {overlay.layout === "table" ? <div className="line-clamp-1 text-[10px] opacity-90">{overlay.rows.slice(0, 2).map((row) => `${row.label}:${row.value}`).join(" · ")}</div> : null}
                                                                                </div>
                                                                            ) : null}
                                                                        </>
                                                                    ) : (
                                                                        <div className="flex h-full flex-col items-center justify-center gap-1 text-xs text-stone-500 dark:text-stone-400">
                                                                            {active ? <LoaderCircle className="size-4 animate-spin" /> : <AlertCircle className="size-4" />}
                                                                            <span>{displayStatus}</span>
                                                                        </div>
                                                                    )}
                                                                    {isStale ? <div className="absolute left-2 top-2 rounded bg-amber-600/90 px-1.5 py-0.5 text-[10px] text-white">旧图</div> : null}
                                                                    {isLockedState ? (
                                                                        <div className="absolute left-2 top-2 flex items-center gap-1 rounded bg-blue-600/85 px-1.5 py-0.5 text-[10px] text-white">
                                                                            <Lock className="size-3" />
                                                                            {status?.available ? (status.missing ? "锁定旧图" : "已锁定") : "锁定缺图"}
                                                                        </div>
                                                                    ) : null}
                                                                    {locked && !isStale && !isLockedState ? <div className="absolute bottom-2 left-2 rounded bg-black/65 p-1 text-white"><Lock className="size-3" /></div> : null}
                                                                    {active ? <div className="absolute right-2 top-2 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white">{task?.status === "queued" ? "排队中" : "生成中"}</div> : null}
                                                                </div>
                                                                <div className="space-y-2 p-2 text-xs">
                                                                    <div className="flex items-center justify-between gap-2">
                                                                        <span className={statusTextClass}>{displayStatus}</span>
                                                                        <span className="text-stone-500 dark:text-stone-400">{task ? formatDuration(task.durationMs || 0) : ""}</span>
                                                                    </div>
                                                                    {showMissingNote ? <div className={missingClass}>{status?.missing}</div> : null}
                                                                    {task?.error && status?.available && !isLockedState ? <div className="rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">{task.error}</div> : null}
                                                                    <div className="flex justify-end gap-1">
                                                                        <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={redoingId === item.id} disabled={locked || active || !engine || starting || Boolean(redoingId)} onClick={() => void redoItem(item)}>
                                                                            单图重做
                                                                        </Button>
                                                                        {image ? (
                                                                            <Button size="small" icon={<Download className="size-3.5" />} onClick={() => saveAs(image.imageUrl, `${safeFileName([product.code, item.variantName, item.usageLabel, item.order].filter(Boolean).join("_"))}.jpg`)} />
                                                                        ) : null}
                                                                    </div>
                                                                </div>
                                                            </article>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    </div>

                    <aside className="space-y-4">
                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-3 text-base font-semibold">生成配置</div>
                            <div className="space-y-3">
                                <label className="block space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>图片模型</span>
                                    <ModelPicker
                                        config={effectiveConfig}
                                        value={suiteModel}
                                        channelId={suiteChannelId}
                                        capability="image"
                                        fullWidth
                                        onChange={(model, channelId) => patchState({ imageModel: model, imageChannelId: channelId || "" })}
                                        onMissingConfig={() => openConfigDialog(true)}
                                    />
                                </label>
                                <div className="grid grid-cols-2 gap-2">
                                    <label className="block space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                        <span>质量</span>
                                        <Select
                                            className="w-full"
                                            value={state.quality}
                                            options={[
                                                { value: "auto", label: "自动" },
                                                { value: "high", label: "高" },
                                                { value: "medium", label: "中" },
                                                { value: "low", label: "低" },
                                            ]}
                                            onChange={(value) => patchState({ quality: value })}
                                        />
                                    </label>
                                    <label className="block space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                        <span>并发（1-6）</span>
                                        <Input value={state.concurrency} onChange={(event) => patchState({ concurrency: event.target.value })} onBlur={() => patchState({ concurrency: String(normalizeWorkflowConcurrency(state.concurrency)) })} />
                                    </label>
                                </div>
                                <div className="rounded-md bg-stone-100 p-3 text-xs dark:bg-stone-950">
                                    <div className="font-medium">去重方案与费用预估</div>
                                    <div className="mt-2 grid grid-cols-2 gap-2">
                                        <div><span className="text-stone-500 dark:text-stone-400">AI 需生成</span><div className="text-base font-semibold">{plan.dedupedAiCount} 张</div></div>
                                        <div><span className="text-stone-500 dark:text-stone-400">剩余待提交</span><div className="text-base font-semibold">{pendingItems.length} 张</div></div>
                                        <div><span className="text-stone-500 dark:text-stone-400">本地合成</span><div className="text-base font-semibold">{plan.composedCount} 张</div></div>
                                        <div><span className="text-stone-500 dark:text-stone-400">最终成品</span><div className="text-base font-semibold">{plan.totalOutputCount} 张</div></div>
                                        <div><span className="text-stone-500 dark:text-stone-400">总输出（含 SKU）</span><div className="text-base font-semibold">{plan.skus.filter((sku) => sku.baseItemId).length} SKU</div></div>
                                    </div>
                                    <div className="mt-2 flex items-center gap-1 text-sm font-medium">
                                        {costEstimate.known ? <CreditSymbol className="size-4 text-amber-500" /> : null}
                                        <span>{costEstimate.text}</span>
                                    </div>
                                    <div className="mt-1 text-[11px] text-stone-500 dark:text-stone-400">费用按实际执行模式（{executionMode === "remote" ? "云端" : "本地直连"}）与剩余待提交任务估算；已成功、锁定、在途任务不计入。同色尺码共享参考与套图；单 SKU 覆写只新增该 SKU 的 SKU 基础图。</div>
                                </div>
                                {validationErrors.length ? (
                                    <div className="space-y-1 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                                        {validationErrors.slice(0, 4).map((item) => (
                                            <div key={item}>• {item}</div>
                                        ))}
                                    </div>
                                ) : null}
                                <Button block type="primary" size="large" loading={starting} disabled={startDisabled} icon={<Play className="size-4" />} onClick={() => void startItems(plan.aiItems)}>
                                    确认并生成（剩余 {pendingItems.length} 张 AI / 共 {plan.dedupedAiCount} 张）
                                </Button>
                                <div className="flex flex-wrap gap-2">
                                    <Button className="flex-1" icon={<RefreshCw className="size-3.5" />} loading={starting && Boolean(failedItems.length)} disabled={!failedItems.length || !engine || starting || Boolean(redoingId)} onClick={() => void retryFailedItems()}>
                                        失败项补跑
                                    </Button>
                                    <Button className="flex-1" disabled={!hasQueuedChildren || !engine || starting || Boolean(redoingId)} onClick={() => void cancelQueued()}>
                                        取消排队
                                    </Button>
                                </div>
                                <p className="text-xs text-stone-500 dark:text-stone-400">已成功且方案未变化的图片不会重复提交；失败补跑只重提失败项；取消只作用于尚未提交的排队项，避免重复扣费。</p>
                            </div>
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-2 flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 text-base font-semibold">
                                    <Send className="size-4" />
                                    目标画布（可选）
                                </div>
                                {targetProjectId ? <Tag className="m-0" color={queuedDeliveryCount ? "gold" : deliveredDeliveryCount ? "success" : "default"}>{queuedDeliveryCount ? `待回执 ${queuedDeliveryCount}` : deliveredDeliveryCount ? "已同步" : "未投送"}</Tag> : null}
                            </div>
                            <div className="space-y-3">
                                <Select
                                    className="w-full"
                                    allowClear
                                    placeholder="不选择：仅保留工作流与本地导出"
                                    value={canvasProjectId || undefined}
                                    options={canvasProjectOptions}
                                    onChange={(value) => patchState({ canvasProjectId: typeof value === "string" ? value : "" })}
                                />
                                <p className="text-xs text-stone-500 dark:text-stone-400">选择目标画布后，会把实际合成的主图、详情分屏、长图、SKU 成品按“用途 → 款色 → 顺序”投送；同一成品复用真实回执与原图重送，不重新生图、不产生重复节点。不选择时工作流照常保留。</p>
                                {targetProjectId ? (
                                    <>
                                        <div className="flex flex-wrap items-center gap-1 text-[11px]">
                                            <Tag className="m-0">已回执 {deliveredDeliveryCount}</Tag>
                                            <Tag className="m-0" color={queuedDeliveryCount ? "gold" : "default"}>待回送 {queuedDeliveryCount}</Tag>
                                        </div>
                                        <div className="flex flex-wrap gap-2">
                                            <Button size="small" type="primary" icon={<Send className="size-3.5" />} loading={delivering} disabled={delivering || resending || outputBusyKey !== null} onClick={() => void deliverOutputsToCanvas()}>
                                                合成并投送到画布
                                            </Button>
                                            <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={resending} disabled={!queuedDeliveryCount || delivering || resending} onClick={resendQueuedDeliveries}>
                                                重送未回执（{queuedDeliveryCount}）
                                            </Button>
                                        </div>
                                        <p className="text-[11px] text-stone-500 dark:text-stone-400">投送只写入本地画布并等待逐图回执；画布未打开时会保留待回执记录，刷新后可原图重送。</p>
                                    </>
                                ) : null}
                            </div>
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-2 flex items-center justify-between gap-2">
                                <div className="text-base font-semibold">可审核方案</div>
                                <Tag className="m-0">{plan.aiItems.length} 项 AI</Tag>
                            </div>
                            {plan.aiItems.length ? (
                                <div className="max-h-[520px] space-y-2 overflow-y-auto pr-1">
                                    {plan.aiItems.map((item) => (
                                        <details key={item.id} className="rounded-md border border-stone-200 bg-stone-50 p-2 text-xs dark:border-stone-800 dark:bg-stone-950">
                                            <summary className="cursor-pointer list-none">
                                                <div className="flex items-center justify-between gap-2">
                                                    <span className="truncate font-medium">{item.title}</span>
                                                    <span className="shrink-0 text-stone-500 dark:text-stone-400">{item.size}</span>
                                                </div>
                                                <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-stone-500 dark:text-stone-400">
                                                    <span>{item.usageLabel} · 顺序 {item.order} · 参考图 {item.references.length} 张</span>
                                                    <span>{itemStatuses[item.id]?.available ? "已生成" : latestTaskByItem.get(item.id) ? "已有任务" : "待生成"}</span>
                                                </div>
                                            </summary>
                                            <div className="mt-2 whitespace-pre-wrap border-t border-stone-200 pt-2 text-[11px] text-stone-600 dark:border-stone-800 dark:text-stone-300">{item.prompt}</div>
                                        </details>
                                    ))}
                                </div>
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="完善商品与参考图后展示方案" />
                            )}
                        </section>

                        <section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-900">
                            <div className="mb-2 flex items-center gap-2 text-base font-semibold">
                                <FileText className="size-4" />
                                导出前检查
                            </div>
                            <div className="space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                <div>商品 ZIP 包含：主图、详情分屏、详情长图、按 SKU 合成图与 SKU 对照 CSV。</div>
                                <div>CSV 以实际成功写入 ZIP 的文件为准，六行 SKU 路径均带 images/；关闭 SKU、缺图、合成失败会留空并写明原因。</div>
                                <div>文件名格式：货号_颜色_用途_顺序.jpg；重名自动追加序号，特殊字符自动替换。</div>
                                <div>缺图与跨域读取失败不会中断整个 ZIP，会记录在导出提示和 CSV 缺图说明中；空商品（无名称/货号）会阻止导出。</div>
                                {missingPreview.length ? (
                                    <div className="mt-2 rounded border border-amber-200 bg-amber-50 p-2 text-amber-700 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
                                        {missingPreview.map((item) => <div key={item}>• {item}</div>)}
                                    </div>
                                ) : null}
                            </div>
                        </section>
                    </aside>
                </div>
            </div>

            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    const input = event.currentTarget;
                    void handleReferenceFiles(input.files).finally(() => {
                        input.value = "";
                        uploadTargetRef.current = null;
                    });
                }}
            />
            <AssetPickerModal open={Boolean(assetTarget)} defaultTab="my-assets" onInsert={handleAssetInsert} onClose={() => setAssetTarget(null)} />
            <Modal
                open={Boolean(previewModal)}
                title={previewModal ? `成品预览 · ${previewModal.title}` : "成品预览"}
                width={880}
                onCancel={() => setPreviewModal(null)}
                footer={
                    previewModal
                        ? [
                              <Button key="download" icon={<Download className="size-4" />} loading={outputBusyKey === `${previewModal.key}:download`} disabled={Boolean(outputBusyKey)} onClick={() => void downloadOutput(previewModal.key, previewModal.title)}>
                                  单独下载
                              </Button>,
                              <Button key="close" onClick={() => setPreviewModal(null)}>
                                  关闭
                              </Button>,
                          ]
                        : null
                }
            >
                {previewModal && previewUrls[previewModal.key] ? (
                    <div className="max-h-[70vh] overflow-auto rounded bg-stone-100 p-2 dark:bg-stone-950">
                        <img src={previewUrls[previewModal.key]} alt={previewModal.title} className="mx-auto h-auto max-w-full object-contain" />
                    </div>
                ) : (
                    <div className="flex items-center justify-center py-10 text-sm text-stone-500">
                        <LoaderCircle className="mr-2 size-4 animate-spin" />
                        正在准备预览...
                    </div>
                )}
            </Modal>
        </main>
    );
}
