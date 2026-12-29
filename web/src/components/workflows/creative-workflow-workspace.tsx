"use client";

import { App, Button, Checkbox, Empty, Image, Input, Modal, Select, Space, Spin, Switch, Tag, Typography } from "antd";
import { AlertCircle, ArrowDown, ArrowUp, Bot, CheckCircle2, Copy, Download, Edit3, FilePlus2, Globe2, Layers3, LoaderCircle, LockKeyhole, Play, Plus, Send, Sparkles, Trash2, WandSparkles } from "lucide-react";
import localforage from "localforage";
import { nanoid } from "nanoid";
import { saveAs } from "file-saver";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { AssetPickerModal, type InsertAssetPayload } from "@/app/(user)/canvas/components/asset-picker-modal";
import { CanvasNodeType } from "@/app/(user)/canvas/types";
import { useCanvasStore } from "@/app/(user)/canvas/stores/use-canvas-store";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { requestCreditCost } from "@/constant/credits";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { requestImageQuestion } from "@/services/api/image";
import { deleteUserWorkflow, draftUserWorkflow, fetchUserConfig, fetchUserWorkflows, saveUserWorkflow, type CreativeWorkflowRecord } from "@/services/api/user-config";
import { deleteStoredImages, imageToDataUrl, uploadImage } from "@/services/image-storage";
import { channelProtocolForConfig, defaultConfig, localChannelForActiveModel, normalizeLocalChannels, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";

import {
    WORKFLOW_DEFAULT_CONCURRENCY,
    WORKFLOW_MAX_ACTION_IMAGES,
    WORKFLOW_MAX_ACTION_TASKS,
    WORKFLOW_TASK_STORE_KEY,
    isWorkflowTaskActive,
    normalizeWorkflowConcurrency,
    useWorkflowTaskEngine,
    type WorkflowExecutionMode,
    type WorkflowGenerationConfig,
    type WorkflowRunResult,
    type WorkflowRunSpec,
    type WorkflowTask,
    type WorkflowTaskInput,
} from "./workflow-task-runner";
import { scopedWorkflowStorageKey, scopedWorkflowTaskStoreKey, useWorkflowIdentityScope } from "./workflow-identity";

export type { WorkflowGenerationConfig, WorkflowRunResult } from "./workflow-task-runner";

type WorkflowVariableType = "text" | "textarea" | "number" | "select" | "boolean";
type WorkflowMode = "single_image" | "multi_image_series";

type WorkflowVariable = {
    id: string;
    key: string;
    label: string;
    type: WorkflowVariableType;
    required: boolean;
    defaultValue: string;
    options: string[];
    placeholder?: string;
};

type WorkflowSeriesConfig = {
    targetCount: string;
    promptModel: string;
    promptChannelId: string;
    promptInstruction: string;
    reviewRequired: boolean;
    concurrency: string;
};

type CreativeWorkflow = {
    id: string;
    ownerUserId?: string;
    scope: "private" | "public";
    editable?: boolean;
    mode: WorkflowMode;
    name: string;
    category: string;
    description: string;
    variables: WorkflowVariable[];
    config: WorkflowGenerationConfig;
    seriesConfig: WorkflowSeriesConfig;
    createdAt: number;
    updatedAt: number;
    lastRunAt?: number;
};

type SeriesPromptDraft = {
    id: string;
    title: string;
    prompt: string;
    status: "draft" | "queued" | "running" | "partial" | "success" | "failed";
    error?: string;
    resultIds?: string[];
    taskId?: string;
};

export type WorkflowExternalTaskStart = {
    taskId: string;
    workflowId: string;
    workflowName: string;
    prompt: string;
    inputs: Record<string, string>;
    references: ReferenceImage[];
    model: string;
    apiMode: AiConfig["apiMode"];
    config: WorkflowGenerationConfig;
    count: number;
    startedAt: number;
};

export type WorkflowExternalTaskChildResult = {
    index: number;
    status: "success" | "failed";
    image?: WorkflowRunResult;
    error?: string;
};

export type WorkflowExternalTaskSuccess = {
    taskId: string;
    images: WorkflowRunResult[];
    durationMs: number;
    endedAt: number;
    /** 按子任务下标回传每个位置的成功/失败，避免部分成功时把失败位置留成 pending 或错位覆盖。 */
    childResults?: WorkflowExternalTaskChildResult[];
};

export type WorkflowExternalTaskFailure = {
    taskId: string;
    error: string;
    durationMs: number;
    endedAt: number;
};

const WORKFLOW_STORE_KEY = "infinite-canvas:creative-workflows";
const SERIES_DRAFT_STORE_PREFIX = "infinite-canvas:series-drafts:";
const workflowStore = localforage.createInstance({ name: "infinite-canvas", storeName: "creative_workflows" });

const variableTypeOptions: Array<{ value: WorkflowVariableType; label: string }> = [
    { value: "text", label: "短文本" },
    { value: "textarea", label: "长文本" },
    { value: "number", label: "数字" },
    { value: "select", label: "选项" },
    { value: "boolean", label: "开关" },
];

const workflowModeOptions: Array<{ value: WorkflowMode; label: string }> = [
    { value: "single_image", label: "单图生成" },
    { value: "multi_image_series", label: "多图生成" },
];

export function CreativeWorkflowWorkspace({
    embedded = false,
    hideTaskList = false,
    onGenerationLogSaved,
    onWorkflowTaskStarted,
    onWorkflowTaskSuccess,
    onWorkflowTaskFailure,
}: {
    embedded?: boolean;
    hideTaskList?: boolean;
    onGenerationLogSaved?: () => void;
    onWorkflowTaskStarted?: (task: WorkflowExternalTaskStart) => void;
    onWorkflowTaskSuccess?: (task: WorkflowExternalTaskSuccess) => void;
    onWorkflowTaskFailure?: (task: WorkflowExternalTaskFailure) => void;
} = {}) {
    const { message, modal } = App.useApp();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const modelCosts = useConfigStore((state) => state.publicSettings?.modelChannel.modelCosts);
    const token = useUserStore((state) => state.token);
    const isUserReady = useUserStore((state) => state.isReady);
    const workflowScope = useWorkflowIdentityScope();
    const workflowScopeRef = useRef(workflowScope);
    workflowScopeRef.current = workflowScope;
    const workflowStorageKey = scopedWorkflowStorageKey(WORKFLOW_STORE_KEY, workflowScope);
    const workflowTaskStoreKey = scopedWorkflowTaskStoreKey(WORKFLOW_TASK_STORE_KEY, workflowScope);
    const [hydratedScope, setHydratedScope] = useState<string | null>(null);
    const [workflows, setWorkflows] = useState<CreativeWorkflow[]>([]);
    const [editingWorkflow, setEditingWorkflow] = useState<CreativeWorkflow | null>(null);
    const [runningWorkflow, setRunningWorkflow] = useState<CreativeWorkflow | null>(null);
    const [inputValues, setInputValues] = useState<Record<string, string>>({});
    const [workflowReferences, setWorkflowReferences] = useState<ReferenceImage[]>([]);
    const workflowReferenceInputRef = useRef<HTMLInputElement>(null);
    const [workflowCanvasPickerOpen, setWorkflowCanvasPickerOpen] = useState(false);
    const [workflowCanvasProjectId, setWorkflowCanvasProjectId] = useState<string | null>(null);
    const [workflowAssetPickerOpen, setWorkflowAssetPickerOpen] = useState(false);
    const [runResults, setRunResults] = useState<WorkflowRunResult[]>([]);
    const [seriesDrafts, setSeriesDrafts] = useState<SeriesPromptDraft[]>([]);
    const [seriesDraftLoading, setSeriesDraftLoading] = useState(false);
    const [workflowStarting, setWorkflowStarting] = useState(false);
    const [seriesBatchAppend, setSeriesBatchAppend] = useState("");
    const [workflowOutputProjectId, setWorkflowOutputProjectId] = useState<string | null>(null);
    const [runConcurrency, setRunConcurrency] = useState(String(WORKFLOW_DEFAULT_CONCURRENCY));
    const [now, setNow] = useState(Date.now());
    const [query, setQuery] = useState("");
    const [workflowCategory, setWorkflowCategory] = useState("all");
    const [agentOpen, setAgentOpen] = useState(false);
    const [agentPrompt, setAgentPrompt] = useState("");
    const [agentScope, setAgentScope] = useState<"private" | "public">("private");
    const [agentTextModel, setAgentTextModel] = useState("");
    const [agentTextChannelId, setAgentTextChannelId] = useState("");
    const [agentLoading, setAgentLoading] = useState(false);
    const [agentDraft, setAgentDraft] = useState<CreativeWorkflow | null>(null);
    const [agentWarnings, setAgentWarnings] = useState<string[]>([]);
    const [agentReferences, setAgentReferences] = useState<ReferenceImage[]>([]);
    const agentReferenceInputRef = useRef<HTMLInputElement>(null);
    const [agentAssetPickerOpen, setAgentAssetPickerOpen] = useState(false);
    const workflowSyncEnabledRef = useRef(false);
    const workflowLoadSeqRef = useRef(0);
    const seriesDraftsLoadedRef = useRef(false);
    const seriesDraftLoadRef = useRef(0);
    const effectiveConfigRef = useRef(effectiveConfig);
    effectiveConfigRef.current = effectiveConfig;
    const workflowActionLockRef = useRef(false);
    const canvasProjects = useCanvasStore((state) => state.projects);
    const canvasProjectOptions = useMemo(() => canvasProjects.map((project) => ({ value: project.id, label: project.title || "未命名画布" })), [canvasProjects]);
    const hydrated = Boolean(workflowScope && hydratedScope === workflowScope);

    const { engine, tasks: workflowTasks } = useWorkflowTaskEngine(workflowTaskStoreKey, {
        identityScope: workflowScope,
        ready: Boolean(workflowTaskStoreKey) && isUserReady,
        resolveRunConfig: (task) => {
            const runtime = { model: task.runSpec.model, apiMode: task.runSpec.apiMode, channelId: task.runSpec.channelId };
            const config = buildRunConfig(effectiveConfigRef.current, task.runSpec.generationConfig, runtime);
            if (task.executionMode === "remote" && !useUserStore.getState().token) return null;
            return isAiConfigReady(config, task.runSpec.model) ? config : null;
        },
        getStatusConfig: () => effectiveConfigRef.current,
        onTaskStarted: (task) => {
            onWorkflowTaskStarted?.({
                taskId: task.id,
                workflowId: task.workflowId,
                workflowName: task.workflowName,
                prompt: task.prompt,
                inputs: task.inputs,
                references: task.references,
                model: task.model,
                apiMode: task.apiMode,
                config: task.config,
                count: task.count,
                startedAt: task.startedAt,
            });
        },
        onTaskSettled: (task) => {
            if (task.executionMode !== "local") return;
            if (task.images.length) {
                onWorkflowTaskSuccess?.({
                    taskId: task.id,
                    images: task.images,
                    durationMs: task.durationMs || 0,
                    endedAt: task.endedAt || Date.now(),
                    childResults: task.children.map((child) => ({
                        index: child.index,
                        status: child.status === "success" && child.images.length ? "success" : "failed",
                        image: child.images[0],
                        error: child.error || task.error,
                    })),
                });
            } else {
                onWorkflowTaskFailure?.({
                    taskId: task.id,
                    error: task.error || "工作流运行失败",
                    durationMs: task.durationMs || 0,
                    endedAt: task.endedAt || Date.now(),
                });
            }
        },
        onLogSaved: () => onGenerationLogSaved?.(),
    });

    const filteredWorkflows = useMemo(() => {
        const text = query.trim().toLowerCase();
        return workflows.filter((workflow) => {
            if (workflowCategory !== "all" && (workflow.category || "未分类") !== workflowCategory) return false;
            if (!text) return true;
            return [workflow.name, workflow.category, workflow.description].some((value) => value.toLowerCase().includes(text));
        });
    }, [query, workflowCategory, workflows]);

    const workflowCategories = useMemo(() => Array.from(new Set(workflows.map((workflow) => workflow.category || "未分类"))).sort((a, b) => a.localeCompare(b, "zh-CN")), [workflows]);

    const renderedPrompt = useMemo(() => (runningWorkflow ? renderWorkflowPrompt(runningWorkflow, inputValues) : ""), [inputValues, runningWorkflow]);
    const batchComboCount = useMemo(() => {
        if (!runningWorkflow || runningWorkflow.mode === "multi_image_series") return 1;
        return countBatchCombinations(runningWorkflow, inputValues);
    }, [inputValues, runningWorkflow]);
    const runningTaskCount = workflowTasks.filter((task) => isWorkflowTaskActive(task)).length;
    const activeSeriesDrafts = seriesDrafts.filter((item) => item.status !== "success");
    const agentModel = agentTextModel || effectiveConfig.textModel || "";
    const agentChannelId = agentTextChannelId || effectiveConfig.textChannelId;
    const agentModelInfo = useMemo(() => describeModelSelection(effectiveConfig, agentModel, agentChannelId), [agentChannelId, agentModel, effectiveConfig]);

    useEffect(() => {
        workflowLoadSeqRef.current += 1;
        seriesDraftLoadRef.current += 1;
        setHydratedScope(null);
        setWorkflows([]);
        setEditingWorkflow(null);
        setRunningWorkflow(null);
        setInputValues({});
        setWorkflowReferences([]);
        setWorkflowCanvasPickerOpen(false);
        setWorkflowCanvasProjectId(null);
        setWorkflowAssetPickerOpen(false);
        if (workflowReferenceInputRef.current) workflowReferenceInputRef.current.value = "";
        setRunResults([]);
        setSeriesDrafts([]);
        setSeriesDraftLoading(false);
        setWorkflowStarting(false);
        setSeriesBatchAppend("");
        setWorkflowOutputProjectId(null);
        setRunConcurrency(String(WORKFLOW_DEFAULT_CONCURRENCY));
        setQuery("");
        setWorkflowCategory("all");
        setAgentOpen(false);
        setAgentPrompt("");
        setAgentScope("private");
        setAgentTextModel("");
        setAgentTextChannelId("");
        setAgentAssetPickerOpen(false);
        if (agentReferenceInputRef.current) agentReferenceInputRef.current.value = "";
        setAgentDraft(null);
        setAgentWarnings([]);
        setAgentReferences([]);
        setAgentLoading(false);
        workflowSyncEnabledRef.current = false;
        seriesDraftsLoadedRef.current = false;
        workflowActionLockRef.current = false;
        if (!workflowScope || !workflowStorageKey) return;
        const savedScope = workflowScope;
        let active = true;
        void (async () => {
            try {
                await refreshWorkflows(savedScope);
            } finally {
                if (active && workflowScopeRef.current === savedScope) setHydratedScope(savedScope);
            }
        })();
        return () => {
            active = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workflowScope, workflowStorageKey]);

    useEffect(() => {
        if (!agentTextModel && effectiveConfig.textModel) setAgentTextModel(effectiveConfig.textModel);
        if (!agentTextChannelId && effectiveConfig.textChannelId) setAgentTextChannelId(effectiveConfig.textChannelId);
    }, [agentTextChannelId, agentTextModel, effectiveConfig.model, effectiveConfig.textChannelId, effectiveConfig.textModel]);

    useEffect(() => {
        if (!runningTaskCount) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [runningTaskCount]);

    useEffect(() => {
        if (!workflowScope || !hydrated || !runningWorkflow || runningWorkflow.mode !== "multi_image_series" || !seriesDraftsLoadedRef.current) return;
        void workflowStore.setItem(seriesDraftStorageKey(workflowScope, runningWorkflow.id), seriesDrafts);
    }, [workflowScope, hydrated, runningWorkflow?.id, runningWorkflow?.mode, seriesDrafts]);

    useEffect(() => {
        setRunResults((previous) => {
            const byId = new Map(previous.map((result) => [result.id, result]));
            workflowTasks.forEach((task) => task.images.forEach((image) => byId.set(image.id, image)));
            const next = Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
            if (next.length === previous.length && next.every((result, index) => result.id === previous[index]?.id)) return previous;
            return next;
        });
    }, [workflowTasks]);

    useEffect(() => {
        if (!seriesDrafts.length) return;
        setSeriesDrafts((previous) => {
            let changed = false;
            const next = previous.map((draft) => {
                if (!draft.taskId) return draft;
                const task = workflowTasks.find((item) => item.id === draft.taskId);
                if (!task) return draft;
                const taskStatus: SeriesPromptDraft["status"] = task.status === "queued" ? "queued" : task.status === "running" ? "running" : task.status === "partial" ? "partial" : task.status === "success" ? "success" : "failed";
                const resultIds = task.images.map((image) => image.id);
                if (draft.status === taskStatus && draft.error === task.error && (draft.resultIds || []).join(",") === resultIds.join(",")) return draft;
                changed = true;
                return { ...draft, status: taskStatus, error: task.error, resultIds };
            });
            return changed ? next : previous;
        });
    }, [workflowTasks, seriesDrafts.length]);

    useEffect(() => {
        engine?.wake();
    }, [engine, effectiveConfig, token, isUserReady]);

    const refreshWorkflows = async (targetScope = workflowScopeRef.current) => {
        if (!targetScope || workflowScopeRef.current !== targetScope) return;
        const storageKey = scopedWorkflowStorageKey(WORKFLOW_STORE_KEY, targetScope);
        if (!storageKey) return;
        const seq = ++workflowLoadSeqRef.current;
        const isCurrent = () => workflowScopeRef.current === targetScope && workflowLoadSeqRef.current === seq;
        // 远端请求使用发起时的登录态；任何 await 回来后都必须确认作用域未切换，旧账号结果不能写进新账号视图 / 本地库。
        const activeToken = useUserStore.getState().token;
        if (activeToken) {
            try {
                const config = await fetchUserConfig(activeToken);
                if (!isCurrent()) return;
                workflowSyncEnabledRef.current = config.syncCapabilities?.workflows === true;
                if (!workflowSyncEnabledRef.current) throw new Error("workflow sync unavailable");
                const remote = await fetchUserWorkflows<CreativeWorkflow>(activeToken);
                if (!isCurrent()) return;
                const remoteWorkflows = remote.map(recordToWorkflow).sort((a, b) => b.updatedAt - a.updatedAt);
                if (remoteWorkflows.length) {
                    setWorkflows(remoteWorkflows);
                    await workflowStore.setItem(storageKey, remoteWorkflows);
                    return;
                }
                const local = await workflowStore.getItem<CreativeWorkflow[]>(storageKey);
                if (!isCurrent()) return;
                const seed = local?.length ? local.map(normalizeWorkflow) : createStarterWorkflows(effectiveConfigRef.current);
                const saved = await Promise.all(seed.map((workflow) => saveUserWorkflow(activeToken, workflowToRecord(normalizeWorkflow(workflow)))));
                if (!isCurrent()) return;
                const savedWorkflows = saved.map(recordToWorkflow).sort((a, b) => b.updatedAt - a.updatedAt);
                setWorkflows(savedWorkflows);
                await workflowStore.setItem(storageKey, savedWorkflows);
                return;
            } catch {
                if (!isCurrent()) return;
                // Use local workflows when account sync is unavailable.
            }
        }
        if (!isCurrent()) return;
        const stored = await workflowStore.getItem<CreativeWorkflow[]>(storageKey);
        if (!isCurrent()) return;
        if (stored?.length) {
            setWorkflows(stored.map(normalizeWorkflow).sort((a, b) => b.updatedAt - a.updatedAt));
            return;
        }
        const seed = createStarterWorkflows(effectiveConfigRef.current);
        if (!isCurrent()) return;
        setWorkflows(seed);
        await workflowStore.setItem(storageKey, seed);
    };

    const saveWorkflows = async (items: CreativeWorkflow[], targetScope = workflowScopeRef.current) => {
        if (!targetScope || workflowScopeRef.current !== targetScope) return;
        const storageKey = scopedWorkflowStorageKey(WORKFLOW_STORE_KEY, targetScope);
        if (!storageKey) return;
        const sorted = [...items].sort((a, b) => b.updatedAt - a.updatedAt);
        setWorkflows(sorted);
        await workflowStore.setItem(storageKey, sorted);
    };

    const openRunner = (workflow: CreativeWorkflow) => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        const loadToken = ++seriesDraftLoadRef.current;
        seriesDraftsLoadedRef.current = false;
        setRunningWorkflow(workflow);
        setInputValues(createDefaultInputValues(workflow));
        setWorkflowReferences([]);
        setWorkflowOutputProjectId(null);
        setRunConcurrency(String(normalizeWorkflowConcurrency(workflow.seriesConfig.concurrency)));
        setSeriesDrafts([]);
        if (workflow.mode === "multi_image_series") {
            void workflowStore
                .getItem<SeriesPromptDraft[]>(seriesDraftStorageKey(runScope, workflow.id))
                .then((drafts) => {
                    if (workflowScopeRef.current !== runScope || seriesDraftLoadRef.current !== loadToken) return;
                    setSeriesDrafts((drafts || []).map(normalizeSeriesDraft));
                    seriesDraftsLoadedRef.current = true;
                })
                .catch(() => {
                    if (workflowScopeRef.current !== runScope || seriesDraftLoadRef.current !== loadToken) return;
                    seriesDraftsLoadedRef.current = true;
                });
        } else {
            seriesDraftsLoadedRef.current = true;
        }
    };

    const closeRunner = () => {
        seriesDraftLoadRef.current += 1;
        setRunningWorkflow(null);
        setSeriesDrafts([]);
        setSeriesBatchAppend("");
        seriesDraftsLoadedRef.current = false;
    };

    const addWorkflowReferences = async (files?: FileList | null) => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        const next = await Promise.all(
            imageFiles.map(async (file) => {
                const image = await uploadImage(file);
                return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey, source: "upload" as const, temporary: true };
            }),
        );
        if (workflowScopeRef.current !== runScope) return;
        setWorkflowReferences((value) => [...value, ...next]);
    };

    // 从画布项目导入图片节点作为工作流参考图（VTO 批量出图核心闭环）
    const importCanvasProjectNodeAsReference = (projectId: string, nodeId: string) => {
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) return;
        const node = project.nodes.find((item) => item.id === nodeId);
        const metadata = node?.metadata;
        if (!node || !metadata?.content) {
            message.warning("该节点没有可用图片");
            return;
        }
        setWorkflowReferences((value) => [
            ...value,
            {
                id: nanoid(),
                name: node.title || `canvas-${nodeId.slice(-6)}.png`,
                type: metadata.mimeType || "image/png",
                dataUrl: metadata.content || "",
                storageKey: metadata.storageKey,
            },
        ]);
        setWorkflowCanvasPickerOpen(false);
        message.success("已从画布导入参考图");
    };

    const removeWorkflowReference = async (id: string) => {
        const reference = workflowReferences.find((item) => item.id === id);
        setWorkflowReferences((value) => value.filter((item) => item.id !== id));
        if (reference?.storageKey && isDisposableReferenceFile(reference) && !referenceUsedByWorkflowTask(reference, workflowTasks)) {
            try {
                await deleteStoredImages([reference.storageKey]);
            } catch (error) {
                message.error(error instanceof Error ? error.message : "参考图文件删除失败");
            }
        }
    };

    const addAgentReferences = async (files?: FileList | null) => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        const next = await Promise.all(
            imageFiles.map(async (file) => {
                const image = await uploadImage(file);
                return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey, source: "upload" as const, temporary: true };
            }),
        );
        if (workflowScopeRef.current !== runScope) return;
        setAgentReferences((value) => [...value, ...next]);
    };

    const removeAgentReference = async (id: string) => {
        const reference = agentReferences.find((item) => item.id === id);
        setAgentReferences((value) => value.filter((item) => item.id !== id));
        if (reference?.storageKey && isDisposableReferenceFile(reference)) {
            try {
                await deleteStoredImages([reference.storageKey]);
            } catch (error) {
                message.error(error instanceof Error ? error.message : "参考图文件删除失败");
            }
        }
    };

    const cleanupAgentReferences = async () => {
        const keys = agentReferences.filter(isDisposableReferenceFile).map((item) => item.storageKey).filter((key): key is string => Boolean(key));
        setAgentReferences([]);
        if (keys.length) await deleteStoredImages(keys).catch((error) => message.error(error instanceof Error ? error.message : "参考图文件删除失败"));
    };

    const insertWorkflowAsset = (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            const text = payload.content.trim();
            if (text) setInputValues((value) => ({ ...value, [runningWorkflow?.variables[0]?.key || "asset_text"]: text }));
            setWorkflowAssetPickerOpen(false);
            return;
        }
        if (payload.kind !== "image") {
            message.warning("视频素材不能作为工作流参考图");
            return;
        }
        setWorkflowReferences((value) => [
            ...value,
            {
                id: nanoid(),
                name: payload.title,
                type: payload.mimeType || "image/png",
                dataUrl: payload.dataUrl,
                storageKey: payload.storageKey,
                source: payload.source === "asset" ? "asset" : "library",
                assetId: payload.assetId,
                temporary: false,
            },
        ]);
        setWorkflowAssetPickerOpen(false);
    };

    const insertAgentAsset = (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            const text = payload.content.trim();
            if (text) setAgentPrompt((value) => (value.trim() ? `${value.trim()}\n\n${text}` : text));
            setAgentAssetPickerOpen(false);
            return;
        }
        if (payload.kind !== "image") {
            message.warning("视频素材不能作为工作流 Agent 参考图");
            return;
        }
        setAgentReferences((value) => [
            ...value,
            {
                id: nanoid(),
                name: payload.title,
                type: payload.mimeType || "image/png",
                dataUrl: payload.dataUrl,
                storageKey: payload.storageKey,
                source: payload.source === "asset" ? "asset" : "library",
                assetId: payload.assetId,
                temporary: false,
            },
        ]);
        setAgentAssetPickerOpen(false);
    };

    const saveWorkflow = async (workflow: CreativeWorkflow) => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        if (!workflow.name.trim()) {
            message.error("请输入工作流名称");
            return;
        }
        if (!workflow.config.promptTemplate.trim()) {
            message.error("请输入提示词模板");
            return;
        }
        const now = Date.now();
        let normalized = normalizeWorkflow({ ...workflow, name: workflow.name.trim(), category: workflow.category.trim(), updatedAt: now, createdAt: workflow.createdAt || now });
        try {
            const activeToken = useUserStore.getState().token;
            if (activeToken && workflowSyncEnabledRef.current) {
                const saved = await saveUserWorkflow(activeToken, workflowToRecord(normalized));
                if (workflowScopeRef.current !== runScope) return;
                normalized = recordToWorkflow(saved);
                await refreshWorkflows(runScope);
            } else {
                await saveWorkflows([normalized, ...workflows.filter((item) => item.id !== normalized.id)], runScope);
            }
        } catch (error) {
            if (workflowScopeRef.current !== runScope) return;
            await saveWorkflows([normalized, ...workflows.filter((item) => item.id !== normalized.id)], runScope);
            message.warning(error instanceof Error && error.message === "接口不存在" ? "工作流同步接口不可用，已先保存到本地。请重启后端后再同步到账号。" : "远端保存失败，已先保存到本地");
        }
        if (workflowScopeRef.current !== runScope) return;
        if (agentDraft?.id === workflow.id) {
            await cleanupAgentReferences();
            if (workflowScopeRef.current !== runScope) return;
            setAgentDraft(null);
        }
        setEditingWorkflow(null);
        message.success("工作流已保存");
    };

    const duplicateWorkflow = async (workflow: CreativeWorkflow) => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        const now = Date.now();
        const copy = normalizeWorkflow({ ...workflow, id: nanoid(), ownerUserId: undefined, editable: true, scope: "private", name: `${workflow.name} 副本`, createdAt: now, updatedAt: now, lastRunAt: undefined });
        try {
            const activeToken = useUserStore.getState().token;
            if (activeToken && workflowSyncEnabledRef.current) {
                await saveUserWorkflow(activeToken, workflowToRecord(copy));
                if (workflowScopeRef.current !== runScope) return;
                await refreshWorkflows(runScope);
            } else {
                await saveWorkflows([copy, ...workflows], runScope);
            }
        } catch (error) {
            if (workflowScopeRef.current !== runScope) return;
            await saveWorkflows([copy, ...workflows], runScope);
            message.warning(error instanceof Error && error.message === "接口不存在" ? "工作流同步接口不可用，副本已先保存到本地。请重启后端。" : "远端复制失败，副本已先保存到本地");
        }
    };

    const deleteWorkflow = (workflow: CreativeWorkflow) => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        modal.confirm({
            title: "删除工作流",
            content: `确定删除「${workflow.name}」吗？本地模板会被移除，已生成的图片历史不受影响。`,
            okText: "删除",
            cancelText: "取消",
            okButtonProps: { danger: true },
            onOk: async () => {
                if (workflowScopeRef.current !== runScope) return;
                try {
                    const activeToken = useUserStore.getState().token;
                    if (activeToken && workflowSyncEnabledRef.current) {
                        await deleteUserWorkflow(activeToken, workflow.id);
                        if (workflowScopeRef.current !== runScope) return;
                        await refreshWorkflows(runScope);
                    } else {
                        await saveWorkflows(workflows.filter((item) => item.id !== workflow.id), runScope);
                    }
                } catch (error) {
                    if (workflowScopeRef.current !== runScope) return;
                    await saveWorkflows(workflows.filter((item) => item.id !== workflow.id), runScope);
                    message.warning(error instanceof Error && error.message === "接口不存在" ? "工作流同步接口不可用，已先从本地移除。请重启后端。" : "远端删除失败，已先从本地移除");
                }
                if (workflowScopeRef.current !== runScope) return;
                if (runningWorkflow?.id === workflow.id) setRunningWorkflow(null);
            },
        });
    };

    const estimateActionCost = (model: string, channelMode: AiConfig["channelMode"], imageCount: number) => {
        if (channelMode !== "remote") return { known: false, credits: 0, text: "未知（本地渠道按实际计费，不计入算力点）" };
        const hasCost = Boolean(modelCosts?.some((item) => item.model === model));
        if (!hasCost) return { known: false, credits: 0, text: `未知（模型 ${model || "未选择"} 未配置算力点价格）` };
        const credits = requestCreditCost({ channelMode, modelCosts, model, count: imageCount });
        return { known: true, credits, text: `${credits.toLocaleString()} 算力点（${imageCount} 张 × 现有模型单价）` };
    };

    const confirmBatchSubmit = (options: { title: string; lines: ReactNode[]; okText: string }) =>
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

    const runWorkflowAgent = async () => {
        const runScope = workflowScopeRef.current;
        if (!runScope) return;
        const text = agentPrompt.trim();
        if (!text) {
            message.error("请输入工作流需求");
            return;
        }
        const activeToken = useUserStore.getState().token;
        if (!activeToken) {
            message.warning("请先登录后使用工作流创建 Agent");
            return;
        }
        setAgentLoading(true);
        try {
            const textModel = agentTextModel || effectiveConfig.textModel || effectiveConfig.model;
            const textChannelId = agentTextChannelId || effectiveConfig.textChannelId;
            const textConfig = { ...effectiveConfig, model: textModel, textModel, textChannelId, activeChannelId: textChannelId };
            if (!isAiConfigReady(textConfig, textModel)) {
                openConfigDialog(true);
                return;
            }
            const localChannel = effectiveConfig.channelMode === "local" ? localChannelForActiveModel(textConfig) : null;
            const referenceDataUrls = await Promise.all(agentReferences.map((image) => imageToDataUrl(image)));
            if (workflowScopeRef.current !== runScope) return;
            const result = await draftUserWorkflow<Partial<CreativeWorkflow>>(activeToken, {
                prompt: text,
                scope: agentScope,
                model: textModel,
                channelId: textChannelId,
                channelMode: effectiveConfig.channelMode,
                protocol: channelProtocolForConfig(textConfig),
                baseUrl: localChannel?.baseUrl,
                apiKey: localChannel?.apiKey,
                references: referenceDataUrls.filter(Boolean),
            });
            if (workflowScopeRef.current !== runScope) return;
            setAgentDraft(normalizeAgentDraft(result.draft, effectiveConfig, agentScope));
            setAgentWarnings(result.warnings || []);
        } catch (error) {
            if (workflowScopeRef.current === runScope) message.error(error instanceof Error ? error.message : "工作流 Agent 生成失败");
        } finally {
            if (workflowScopeRef.current === runScope) setAgentLoading(false);
        }
    };

    const applyAgentDraft = () => {
        if (!agentDraft) return;
        setEditingWorkflow(agentDraft);
        setAgentOpen(false);
    };

    const runWorkflow = async () => {
        const runScope = workflowScopeRef.current;
        if (!runScope || !runningWorkflow || !engine) return;
        if (workflowActionLockRef.current || workflowStarting || seriesDraftLoading) return;
        const missing = runningWorkflow.variables.find((item) => item.required && !String(inputValues[item.key] || "").trim());
        if (missing) {
            message.error(`请填写 ${missing.label}`);
            return;
        }
        workflowActionLockRef.current = true;
        setWorkflowStarting(true);
        try {
            await engine.ensureReady();
            if (workflowScopeRef.current !== runScope) return;
            engine.setConcurrency(normalizeWorkflowConcurrency(runConcurrency));
            if (runningWorkflow.mode === "multi_image_series") {
                await generateSeriesPromptDrafts();
                return;
            }

            const combinationCount = countBatchCombinations(runningWorkflow, inputValues);
            const count = Math.max(1, Math.min(10, Number(runningWorkflow.config.count) || 1));
            if (combinationCount > WORKFLOW_MAX_ACTION_TASKS) {
                message.error(`单次最多启动 ${WORKFLOW_MAX_ACTION_TASKS} 组任务，当前组合为 ${combinationCount} 组，请减少批量变量值`);
                return;
            }
            if (combinationCount * count > WORKFLOW_MAX_ACTION_IMAGES) {
                message.error(`单次最多生成 ${WORKFLOW_MAX_ACTION_IMAGES} 张图片，当前为 ${combinationCount} 组 × ${count} 张，请减少组合或数量`);
                return;
            }
            const combinations = expandBatchCombinations(runningWorkflow, inputValues) || [{ ...inputValues }];
            const baseConfig = effectiveConfigRef.current;
            const runtime = resolveWorkflowRuntime(runningWorkflow, baseConfig);
            const runConfig = buildRunConfig(baseConfig, runningWorkflow.config, runtime);
            if (!isAiConfigReady(runConfig, runtime.model)) {
                message.warning("请先完成 API 配置");
                openConfigDialog(true);
                return;
            }
            const activeDedupeKeys = new Set(workflowTasks.filter(isWorkflowTaskActive).map((task) => task.dedupeKey).filter(Boolean));
            const queueCombinations = combinations.filter(
                (combo) => !activeDedupeKeys.has(buildWorkflowSingleDedupeKey(runningWorkflow.id, { ...combo }, count, workflowOutputProjectId)),
            );
            if (!queueCombinations.length) {
                message.warning("相同参数的任务正在进行，请勿重复启动");
                return;
            }
            if (combinations.length > 1 || count > 1 || queueCombinations.length > 1) {
                const totalImages = queueCombinations.length * count;
                const cost = estimateActionCost(runtime.model, runConfig.channelMode, totalImages);
                const skipped = combinations.length - queueCombinations.length;
                const outputProject = workflowOutputProjectId ? canvasProjects.find((project) => project.id === workflowOutputProjectId) : undefined;
                const confirmed = await confirmBatchSubmit({
                    title: "确认批量启动工作流",
                    okText: `确认提交 ${queueCombinations.length} 组`,
                    lines: [
                        <span key="workflow">工作流：<b>{runningWorkflow.name}</b></span>,
                        <span key="count">预计提交：<b>{queueCombinations.length} 组任务 / 共 {totalImages} 张</b>（每组 {count} 张，并发 {normalizeWorkflowConcurrency(runConcurrency)}）</span>,
                        skipped > 0 ? <span key="skip">另有 {skipped} 组相同参数正在运行，不会重复提交</span> : null,
                        <span key="cost">预计费用：<b>{cost.text}</b></span>,
                        <span key="output">输出去向：{outputProject ? `画布项目「${outputProject.title || "未命名画布"}」` : "生图历史（未选择画布项目）"}</span>,
                    ].filter(Boolean),
                });
                if (!confirmed || workflowScopeRef.current !== runScope) return;
            }
            let submitted = 0;
            for (const combo of queueCombinations) {
                if (workflowScopeRef.current !== runScope) return;
                const prompt = combinations.length > 1 ? renderWorkflowPrompt(runningWorkflow, combo) : renderedPrompt;
                const task = startWorkflowImageTask(runningWorkflow, prompt, { ...combo }, [...workflowReferences], count);
                if (task) submitted += 1;
            }
            if (submitted) {
                message.success(combinations.length > 1 ? `已提交 ${submitted} 组批量任务（共 ${queueCombinations.length} 组新任务，并发 ${normalizeWorkflowConcurrency(runConcurrency)}）` : "工作流任务已开始");
            } else {
                message.warning("相同参数的任务正在进行，请勿重复启动");
            }
        } catch (error) {
            if (workflowScopeRef.current === runScope) message.error(error instanceof Error ? error.message : "启动工作流失败");
        } finally {
            if (workflowScopeRef.current === runScope) {
                workflowActionLockRef.current = false;
                setWorkflowStarting(false);
            }
        }
    };

    const generateSeriesPromptDrafts = async () => {
        const runScope = workflowScopeRef.current;
        if (!runScope || !runningWorkflow) return;
        const hasActiveSeriesTasks = seriesDrafts.some((draft) => {
            if (draft.status === "queued" || draft.status === "running") return true;
            if (!draft.taskId || !engine) return false;
            const task = engine.getTask(draft.taskId);
            return Boolean(task && isWorkflowTaskActive(task));
        });
        if (hasActiveSeriesTasks) {
            message.warning("仍有系列图片在生成中，请等待完成后再重新生成提示词");
            return;
        }
        const sessionToken = seriesDraftLoadRef.current;
        const promptModel = runningWorkflow.seriesConfig.promptModel || effectiveConfig.textModel || effectiveConfig.model;
        const promptChannelId = runningWorkflow.seriesConfig.promptChannelId || effectiveConfig.textChannelId;
        const textConfig = { ...effectiveConfig, model: promptModel, textModel: promptModel, textChannelId: promptChannelId, activeChannelId: promptChannelId, systemPrompt: effectiveConfig.systemPrompts.workflow || effectiveConfig.systemPrompt };
        if (!isAiConfigReady(textConfig, promptModel)) {
            message.warning("请先完成文本模型配置");
            openConfigDialog(true);
            return;
        }
        setSeriesDraftLoading(true);
        try {
            const count = Math.max(1, Math.min(20, Number(runningWorkflow.seriesConfig.targetCount) || Number(runningWorkflow.config.count) || 4));
            const answer = await requestImageQuestion(textConfig, [{ role: "user", content: buildSeriesPromptDraftRequest(runningWorkflow, renderedPrompt, count, inputValues) }], () => {});
            if (workflowScopeRef.current !== runScope || seriesDraftLoadRef.current !== sessionToken) return;
            if (engine?.getTasks().some((task) => task.workflowId === runningWorkflow.id && Boolean(task.seriesDraftId) && isWorkflowTaskActive(task))) {
                message.warning("生成提示词期间已有系列任务开始，已保留当前提示词，请等待任务完成后再重新生成");
                return;
            }
            const drafts = parseSeriesPromptDrafts(answer, count, renderedPrompt).slice(0, 20);
            setSeriesDrafts(drafts);
            if (runningWorkflow.seriesConfig.reviewRequired === false) {
                const queueDrafts = drafts.filter((draft) => draft.prompt.trim());
                if (!queueDrafts.length) {
                    message.warning("已生成提示词，但没有可提交的内容");
                    return;
                }
                const baseConfig = effectiveConfigRef.current;
                const runtime = resolveWorkflowRuntime(runningWorkflow, baseConfig);
                const runConfig = buildRunConfig(baseConfig, runningWorkflow.config, runtime);
                if (!isAiConfigReady(runConfig, runtime.model)) {
                    message.warning("提示词已生成，请先完成 API 配置后再生成图片");
                    openConfigDialog(true);
                    return;
                }
                const cost = estimateActionCost(runtime.model, runConfig.channelMode, queueDrafts.length);
                const confirmed = await confirmBatchSubmit({
                    title: "确认提交多图任务",
                    okText: `确认提交 ${queueDrafts.length} 张`,
                    lines: [
                        <span key="workflow">工作流：<b>{runningWorkflow.name}</b></span>,
                        <span key="count">预计提交：<b>{queueDrafts.length} 条提示词 / 共 {queueDrafts.length} 张</b>（并发 {normalizeWorkflowConcurrency(runConcurrency)}）</span>,
                        <span key="cost">预计费用：<b>{cost.text}</b></span>,
                        <span key="note">文本提示词生成费用未计入以上图片费用；取消后可在列表中逐条确认生成</span>,
                    ],
                });
                if (!confirmed) {
                    if (workflowScopeRef.current === runScope) message.info(`已生成 ${drafts.length} 条提示词，未提交图片生成`);
                    return;
                }
                if (workflowScopeRef.current !== runScope) return;
                if (!engine) {
                    message.warning("提示词已生成，任务引擎尚未就绪，请稍后在列表手动生成");
                    return;
                }
                if (workflowScopeRef.current !== runScope || seriesDraftLoadRef.current !== sessionToken) return;
                await engine.ensureReady();
                if (workflowScopeRef.current !== runScope || seriesDraftLoadRef.current !== sessionToken) return;
                engine.setConcurrency(normalizeWorkflowConcurrency(runConcurrency));
                let submitted = 0;
                for (let index = 0; index < queueDrafts.length; index += 1) {
                    if (workflowScopeRef.current !== runScope || seriesDraftLoadRef.current !== sessionToken) return;
                    const draft = queueDrafts[index];
                    await runSeriesDraft(draft, Math.max(0, drafts.findIndex((item) => item.id === draft.id)), true);
                    if (draft.taskId || engine.getTasks().some((task) => task.seriesDraftId === draft.id)) submitted += 1;
                }
                if (workflowScopeRef.current !== runScope) return;
                message.success(`已生成 ${drafts.length} 条提示词并提交 ${submitted} 条生成任务`);
                return;
            }
            message.success("多图提示词已生成，请审核后生成图片");
        } catch (error) {
            if (workflowScopeRef.current === runScope) message.error(error instanceof Error ? error.message : "多图提示词生成失败");
        } finally {
            if (workflowScopeRef.current === runScope) setSeriesDraftLoading(false);
        }
    };

    const updateSeriesDraft = (id: string, patch: Partial<SeriesPromptDraft>) => {
        setSeriesDrafts((value) =>
            value.map((item) => {
                if (item.id !== id) return item;
                let next = { ...item, ...patch };
                if (patch.prompt !== undefined && patch.prompt !== item.prompt) {
                    const activeTask = item.taskId ? engine?.getTask(item.taskId) : undefined;
                    if (!activeTask || !isWorkflowTaskActive(activeTask)) {
                        next = { ...next, status: "draft", taskId: undefined, error: undefined, resultIds: undefined };
                    }
                }
                return next;
            }),
        );
    };

    const moveSeriesDraft = (id: string, direction: -1 | 1) => {
        setSeriesDrafts((value) => {
            const index = value.findIndex((item) => item.id === id);
            const target = index + direction;
            if (index < 0 || target < 0 || target >= value.length) return value;
            const next = [...value];
            [next[index], next[target]] = [next[target], next[index]];
            return next;
        });
    };

    const deleteSeriesDraft = (id: string) => {
        const draft = seriesDrafts.find((item) => item.id === id);
        if (draft?.taskId) {
            const task = engine?.getTask(draft.taskId);
            if (task && isWorkflowTaskActive(task)) {
                message.warning("该条提示词的任务仍在进行，完成后再删除");
                return;
            }
        }
        setSeriesDrafts((value) => value.filter((item) => item.id !== id));
    };

    const applySeriesBatchAppend = () => {
        const text = seriesBatchAppend.trim();
        if (!text) {
            message.warning("请输入要追加的批量要求");
            return;
        }
        setSeriesDrafts((value) =>
            value.map((item) => {
                const task = item.taskId ? engine?.getTask(item.taskId) : undefined;
                if (task && isWorkflowTaskActive(task)) return item;
                return { ...item, prompt: `${item.prompt.trim()}\n${text}`.trim(), status: "draft", taskId: undefined, error: undefined, resultIds: undefined };
            }),
        );
        setSeriesBatchAppend("");
    };

    const startWorkflowImageTask = (
        workflow: CreativeWorkflow,
        promptSnapshot: string,
        inputSnapshot: Record<string, string>,
        referencesSnapshot: ReferenceImage[],
        countOverride?: number,
        seriesDraftId?: string,
        seriesTitle?: string,
        seriesIndex?: number,
    ): WorkflowTask | null => {
        if (!engine || !workflowScopeRef.current) return null;
        const baseConfig = effectiveConfigRef.current;
        const runtime = resolveWorkflowRuntime(workflow, baseConfig);
        const model = runtime.model;
        const runConfig = buildRunConfig(baseConfig, workflow.config, runtime);
        if (!isAiConfigReady(runConfig, model)) {
            message.warning("请先完成 API 配置");
            openConfigDialog(true);
            return null;
        }
        const count = Math.max(1, Math.min(10, Math.floor(Number(countOverride || Number(runConfig.count) || 1))));
        const executionMode: WorkflowExecutionMode = runConfig.channelMode === "remote" || (runConfig.channelMode === "local" && Boolean(useUserStore.getState().token)) ? "remote" : "local";
        const generationConfig: WorkflowGenerationConfig = {
            ...workflow.config,
            model,
            imageModel: model,
            imageChannelId: runtime.channelId,
            apiMode: runtime.apiMode,
            count: String(count),
        };
        const runSpec: WorkflowRunSpec = { generationConfig, model, apiMode: runtime.apiMode, channelId: runtime.channelId };
        const logConfig = { ...generationConfig, channelMode: runConfig.channelMode, activeChannelId: runConfig.activeChannelId, imageChannelId: runtime.channelId };
        const dedupeKey = seriesDraftId
            ? `series:${workflow.id}:${seriesDraftId}`
            : buildWorkflowSingleDedupeKey(workflow.id, inputSnapshot, count, workflowOutputProjectId);
        const input: WorkflowTaskInput = {
            workflowId: workflow.id,
            workflowName: workflow.name,
            prompt: promptSnapshot,
            inputs: { ...inputSnapshot },
            references: referencesSnapshot,
            config: generationConfig,
            logConfig,
            model,
            apiMode: runtime.apiMode,
            count,
            executionMode,
            runSpec,
            seriesTitle,
            seriesIndex,
            seriesDraftId,
            dedupeKey,
            outputProjectId: workflowOutputProjectId || undefined,
            source: "workflow",
        };
        const task = engine.enqueue(input);
        if (!task) {
            message.warning("相同参数的任务正在进行，请勿重复启动");
            return null;
        }
        return task;
    };

    const runSeriesDraft = async (draft: SeriesPromptDraft, index: number, internal = false) => {
        const runScope = workflowScopeRef.current;
        if (!runScope || !runningWorkflow || !engine || !draft.prompt.trim()) return;
        if (!internal && (workflowStarting || seriesDraftLoading)) return;
        if (draft.status === "queued" || draft.status === "running") return;
        await engine.ensureReady();
        if (workflowScopeRef.current !== runScope) return;
        engine.setConcurrency(normalizeWorkflowConcurrency(runConcurrency));
        const existing = draft.taskId ? engine.getTask(draft.taskId) : undefined;
        if (existing && existing.seriesDraftId === draft.id) {
            if (isWorkflowTaskActive(existing)) return;
            if ((draft.status === "partial" || draft.status === "failed") && existing.children.some((child) => child.status === "failed" && !child.cancelled)) {
                updateSeriesDraft(draft.id, { status: "queued", error: undefined });
                if (engine.retryFailed(existing.id)) return;
            }
        }
        const task = startWorkflowImageTask(runningWorkflow, draft.prompt.trim(), { ...inputValues }, [...workflowReferences], 1, draft.id, draft.title || `第 ${index + 1} 张`, index + 1);
        if (task) updateSeriesDraft(draft.id, { status: "queued", taskId: task.id, error: undefined });
    };

    const runAllSeriesDrafts = async () => {
        const runScope = workflowScopeRef.current;
        if (!runScope || !runningWorkflow || !engine || workflowActionLockRef.current || workflowStarting || seriesDraftLoading) return;
        const drafts = activeSeriesDrafts.filter((item) => item.prompt.trim() && item.status !== "queued" && item.status !== "running");
        if (!drafts.length) {
            message.warning("没有可生成的提示词");
            return;
        }
        const baseConfig = effectiveConfigRef.current;
        const runtime = resolveWorkflowRuntime(runningWorkflow, baseConfig);
        const runConfig = buildRunConfig(baseConfig, runningWorkflow.config, runtime);
        if (!isAiConfigReady(runConfig, runtime.model)) {
            message.warning("请先完成 API 配置");
            openConfigDialog(true);
            return;
        }
        workflowActionLockRef.current = true;
        setWorkflowStarting(true);
        try {
            const cost = estimateActionCost(runtime.model, runConfig.channelMode, drafts.length);
            const confirmed = await confirmBatchSubmit({
                title: "确认提交多图任务",
                okText: `确认提交 ${drafts.length} 张`,
                lines: [
                    <span key="workflow">工作流：<b>{runningWorkflow.name}</b></span>,
                    <span key="count">预计提交：<b>{drafts.length} 条提示词 / 共 {drafts.length} 张</b>（并发 {normalizeWorkflowConcurrency(runConcurrency)}，超出自动排队）</span>,
                    <span key="cost">预计费用：<b>{cost.text}</b></span>,
                    <span key="note">已成功的图片不会重复生成；取消不会提交任何任务</span>,
                ],
            });
            if (!confirmed || workflowScopeRef.current !== runScope) return;
            await engine.ensureReady();
            if (workflowScopeRef.current !== runScope) return;
            engine.setConcurrency(normalizeWorkflowConcurrency(runConcurrency));
            for (let index = 0; index < drafts.length; index += 1) {
                if (workflowScopeRef.current !== runScope) return;
                const draft = drafts[index];
                await runSeriesDraft(draft, Math.max(0, seriesDrafts.findIndex((item) => item.id === draft.id)), true);
            }
            if (workflowScopeRef.current !== runScope) return;
            message.success(`已提交 ${drafts.length} 条提示词，并发 ${normalizeWorkflowConcurrency(runConcurrency)}（超出部分自动排队）`);
        } catch (error) {
            if (workflowScopeRef.current === runScope) message.error(error instanceof Error ? error.message : "提交多图任务失败");
        } finally {
            if (workflowScopeRef.current === runScope) {
                workflowActionLockRef.current = false;
                setWorkflowStarting(false);
            }
        }
    };

    if (!hydrated) {
        return (
            <main className={`${embedded ? "h-full" : "h-full overflow-y-auto bg-stone-50 p-4 dark:bg-stone-950"} text-stone-950 dark:text-stone-50`}>
                <div className="flex h-full min-h-60 items-center justify-center">
                    <Spin />
                </div>
            </main>
        );
    }

    return (
        <main className={`${embedded ? "h-full" : "h-full overflow-y-auto bg-stone-50 p-4 dark:bg-stone-950"} text-stone-950 dark:text-stone-50`}>
            <div className={`${embedded ? "h-full overflow-y-auto p-4" : "mx-auto max-w-7xl"} flex flex-col gap-4`}>
                <section
                    className={`${embedded ? "border-b border-stone-200 pb-4 dark:border-stone-800" : "rounded-lg border border-stone-200 bg-white/80 p-4 shadow-sm backdrop-blur dark:border-stone-800 dark:bg-stone-900/70"} flex flex-wrap items-center justify-between gap-3`}
                >
                    <div className="min-w-0">
                        <div className="flex items-center gap-2 text-lg font-semibold">
                            <WandSparkles className="size-5" />
                            创作工作流
                        </div>
                        <p className="mt-1 text-sm text-stone-500 dark:text-stone-400">{embedded ? "选择模板并启动任务，结果会写入生图历史。" : "把固定提示词和参数沉淀成模板，每次只填写变量即可批量复用。"}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <Select
                            className="w-36"
                            value={workflowCategory}
                            options={[{ value: "all", label: "全部分类" }, ...workflowCategories.map((category) => ({ value: category, label: category }))]}
                            onChange={setWorkflowCategory}
                        />
                        <Input.Search allowClear placeholder="搜索名称、分类、描述" className="w-72 max-w-full" value={query} onChange={(event) => setQuery(event.target.value)} />
                        <Button icon={<Bot className="size-4" />} onClick={() => setAgentOpen(true)}>
                            AI 创建
                        </Button>
                        <Button icon={<Layers3 className="size-4" />} onClick={() => setEditingWorkflow(createBlankWorkflow(effectiveConfig, "multi_image_series"))}>
                            新建多图
                        </Button>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={() => setEditingWorkflow(createBlankWorkflow(effectiveConfig))}>
                            新建工作流
                        </Button>
                    </div>
                </section>

                <section className={`${embedded ? "grid-cols-1 md:grid-cols-2 xl:grid-cols-3" : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-3"} grid gap-3`}>
                    {filteredWorkflows.map((workflow) => (
                        <WorkflowCard key={workflow.id} workflow={workflow} onRun={() => openRunner(workflow)} onEdit={() => setEditingWorkflow(workflow)} onCopy={() => void duplicateWorkflow(workflow)} onDelete={() => deleteWorkflow(workflow)} />
                    ))}
                    {!filteredWorkflows.length ? (
                        <div className="col-span-full rounded-lg border border-dashed border-stone-300 bg-white/70 py-14 dark:border-stone-800 dark:bg-stone-900/60">
                            <Empty description="暂无工作流" />
                        </div>
                    ) : null}
                </section>

                {!hideTaskList && workflowTasks.length ? (
                    <section className="space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-base font-semibold">
                                <LoaderCircle className={`size-4 ${runningTaskCount ? "animate-spin" : ""}`} />
                                工作流任务
                                <Tag className="m-0">{workflowTasks.length} 个</Tag>
                                {runningTaskCount ? (
                                    <Tag className="m-0" color="processing">
                                        {runningTaskCount} 在途
                                    </Tag>
                                ) : null}
                            </div>
                            <Button size="small" onClick={() => engine?.pruneCompleted()}>
                                清理已完成
                            </Button>
                        </div>
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 2xl:grid-cols-3">
                            {workflowTasks.map((task) => (
                                <WorkflowTaskCard
                                    key={task.id}
                                    task={task}
                                    now={now}
                                    projectOptions={canvasProjectOptions}
                                    onCopyPrompt={() => void navigator.clipboard.writeText(task.prompt)}
                                    onDownload={(image, index) => saveAs(image.imageUrl, `workflow-task-${index + 1}.png`)}
                                    onRetryFailed={() => {
                                        if (!engine?.retryFailed(task.id)) message.warning("当前任务没有可补跑的失败项，或在途任务尚未结束");
                                    }}
                                    onRedeliver={(projectId) => {
                                        if (!engine?.resendTaskImages(task.id, projectId)) {
                                            message.warning("没有可重送的原图，或任务仍在进行中");
                                            return;
                                        }
                                        message.success("已将原图排队投送到画布，等待目标画布接收后回填");
                                    }}
                                />
                            ))}
                        </div>
                    </section>
                ) : null}

                {!hideTaskList && runResults.length ? (
                    <section className="space-y-3">
                        <div className="flex items-center gap-2 text-base font-semibold">
                            <Sparkles className="size-4" />
                            最近运行结果
                            <Tag className="m-0">{runResults.length} 张</Tag>
                        </div>
                        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
                            {runResults.map((result, index) => (
                                <div key={result.id} className="overflow-hidden rounded-lg border border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900">
                                    <Image src={result.imageUrl} alt={result.workflowName} className="aspect-[4/3] object-cover" />
                                    <div className="space-y-1 p-2 text-xs">
                                        <div className="line-clamp-1 font-medium">{result.workflowName}</div>
                                        <div className="flex flex-wrap gap-1 text-stone-500">
                                            <Tag className="m-0 text-[10px]">
                                                {result.width}x{result.height}
                                            </Tag>
                                            <Tag className="m-0 text-[10px]">{formatBytes(result.bytes)}</Tag>
                                            <Tag className="m-0 text-[10px]">{formatDuration(result.durationMs)}</Tag>
                                        </div>
                                        <div className="flex justify-end gap-1">
                                            <Button size="small" icon={<Copy className="size-3.5" />} onClick={() => void navigator.clipboard.writeText(result.prompt)} />
                                            <Button size="small" icon={<Download className="size-3.5" />} onClick={() => saveAs(result.imageUrl, `workflow-${index + 1}.png`)} />
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </section>
                ) : null}
            </div>

            <WorkflowEditorModal
                open={Boolean(editingWorkflow)}
                workflow={editingWorkflow}
                modelConfig={effectiveConfig}
                theme={theme}
                onChange={setEditingWorkflow}
                onCancel={() => setEditingWorkflow(null)}
                onSave={(workflow) => void saveWorkflow(workflow)}
            />
            <Modal title="AI 创建工作流" open={agentOpen} width={980} onCancel={() => setAgentOpen(false)} footer={null} destroyOnHidden>
                <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
                    <div className="space-y-3">
                        <div className="flex items-center justify-between gap-3">
                            <div className="text-sm font-medium">描述你要沉淀的创作流程</div>
                            <div className="flex min-w-0 items-center gap-2">
                                <div className="hidden min-w-[220px] max-w-[360px] sm:block">
                                    <ModelPicker
                                        config={effectiveConfig}
                                        fullWidth
                                        capability="text"
                                        value={agentModel}
                                        channelId={agentChannelId}
                                        placeholder="选择 Agent 文本模型"
                                        onChange={(model, channelId) => {
                                            setAgentTextModel(model);
                                            setAgentTextChannelId(channelId || "");
                                        }}
                                        onMissingConfig={() => openConfigDialog(true)}
                                    />
                                </div>
                                <div className="hidden min-w-0 max-w-[220px] truncate rounded-md border border-stone-300 px-2 py-1 text-xs text-stone-600 dark:border-stone-700 dark:text-stone-300 lg:block" title={`${agentModelInfo.channelName} · ${agentModelInfo.modelName}`}>
                                    {agentModelInfo.channelName}
                                </div>
                                <div className="inline-flex rounded-md border border-stone-300 p-0.5 dark:border-stone-700">
                                    <button type="button" title="个人工作流" className={`inline-flex size-8 items-center justify-center rounded ${agentScope === "private" ? "border border-stone-400 text-stone-950 dark:border-stone-500 dark:text-stone-50" : "text-stone-500"}`} onClick={() => setAgentScope("private")}>
                                        <LockKeyhole className="size-4" />
                                    </button>
                                    <button type="button" title="公开工作流" className={`inline-flex size-8 items-center justify-center rounded ${agentScope === "public" ? "border border-stone-400 text-stone-950 dark:border-stone-500 dark:text-stone-50" : "text-stone-500"}`} onClick={() => setAgentScope("public")}>
                                        <Globe2 className="size-4" />
                                    </button>
                                </div>
                            </div>
                        </div>
                        <div className="sm:hidden">
                            <ModelPicker
                                config={effectiveConfig}
                                fullWidth
                                capability="text"
                                value={agentModel}
                                channelId={agentChannelId}
                                placeholder="选择 Agent 文本模型"
                                onChange={(model, channelId) => {
                                    setAgentTextModel(model);
                                    setAgentTextChannelId(channelId || "");
                                }}
                                onMissingConfig={() => openConfigDialog(true)}
                            />
                        </div>
                        <Input.TextArea value={agentPrompt} autoSize={{ minRows: 14, maxRows: 22 }} placeholder="例如：创建一个电商海报工作流，只需要输入产品名称、核心卖点、活动信息，固定商业摄影质感和营销文案结构。" onChange={(event) => setAgentPrompt(event.target.value)} />
                        <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                            <div className="flex items-center justify-between gap-3">
                                <div>
                                    <div className="text-sm font-medium">参考图</div>
                                    <div className="mt-1 text-xs text-stone-500">可上传样例图，作为创建工作流的视觉参考。</div>
                                </div>
                                <div className="flex gap-2">
                                    <Button size="small" onClick={() => setAgentAssetPickerOpen(true)}>
                                        我的素材
                                    </Button>
                                    <Button size="small" onClick={() => agentReferenceInputRef.current?.click()}>
                                        上传
                                    </Button>
                                </div>
                            </div>
                            <input
                                ref={agentReferenceInputRef}
                                type="file"
                                accept="image/*"
                                multiple
                                className="hidden"
                                onChange={(event) => {
                                    const input = event.currentTarget;
                                    void addAgentReferences(input.files).finally(() => {
                                        input.value = "";
                                    });
                                }}
                            />
                            {agentReferences.length ? (
                                <div className="mt-3 grid grid-cols-5 gap-2">
                                    {agentReferences.map((image) => (
                                        <div key={image.id} className="group relative overflow-hidden rounded-md border border-stone-200 dark:border-stone-800">
                                            <img src={image.dataUrl} alt={image.name} className="aspect-square w-full object-cover" />
                                            <button
                                                type="button"
                                                className="absolute right-1 top-1 grid size-6 place-items-center rounded bg-black/65 text-white opacity-0 transition group-hover:opacity-100"
                                                onClick={() => void removeAgentReference(image.id)}
                                                aria-label="删除参考图"
                                            >
                                                <Trash2 className="size-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                        <Button block type="primary" loading={agentLoading} icon={<Sparkles className="size-4" />} onClick={() => void runWorkflowAgent()}>
                            生成工作流草稿
                        </Button>
                    </div>
                    <aside className="space-y-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                        <div className="text-sm font-medium">草稿预览</div>
                        {agentDraft ? (
                            <>
                                <div>
                                    <div className="text-base font-semibold">{agentDraft.name}</div>
                                    <div className="mt-1 flex flex-wrap gap-1">
                                        <Tag className="m-0">{agentDraft.category || "未分类"}</Tag>
                                        <Tag className="m-0">{agentDraft.variables.length} 个变量</Tag>
                                        <Tag className="m-0">{agentDraft.scope === "public" ? "公开" : "个人"}</Tag>
                                    </div>
                                </div>
                                <p className="text-sm text-stone-500 dark:text-stone-400">{agentDraft.description || "暂无描述"}</p>
                                <div className="max-h-60 overflow-y-auto rounded-md bg-stone-100 p-3 text-xs dark:bg-stone-950">
                                    <div className="whitespace-pre-wrap">{agentDraft.config.promptTemplate}</div>
                                </div>
                                {agentWarnings.length ? (
                                    <div className="space-y-1 text-xs text-amber-600 dark:text-amber-300">
                                        {agentWarnings.map((item) => (
                                            <div key={item}>{item}</div>
                                        ))}
                                    </div>
                                ) : null}
                                <Button block type="primary" onClick={applyAgentDraft}>
                                    应用到编辑器
                                </Button>
                            </>
                        ) : (
                            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="生成后在这里预览草稿" />
                        )}
                    </aside>
                </div>
            </Modal>
            <Modal title={runningWorkflow?.name || "运行工作流"} open={Boolean(runningWorkflow)} width={980} onCancel={closeRunner} footer={null} destroyOnHidden>
                {runningWorkflow ? (
                    <div className="grid gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
                        <div className="space-y-3">
                            <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                <div className="text-sm font-medium">变量输入</div>
                                <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">支持批量：用 <code className="rounded bg-stone-200 px-1 dark:bg-stone-800">|</code> 分隔多值可自动笛卡尔积批量生成（如 产品名=头饰A|头饰B）</p>
                                <div className="mt-3 space-y-3">
                                    {runningWorkflow.variables.map((variable) => (
                                        <WorkflowVariableInput key={variable.id} variable={variable} value={inputValues[variable.key] || ""} onChange={(value) => setInputValues((current) => ({ ...current, [variable.key]: value }))} />
                                    ))}
                                    {!runningWorkflow.variables.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此工作流没有变量" /> : null}
                                </div>
                            </div>
                            <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                <div className="flex items-center justify-between gap-3">
                                    <div className="text-sm font-medium">参考图</div>
                                    <div className="flex gap-2">
                                        <Button size="small" onClick={() => setWorkflowAssetPickerOpen(true)}>
                                            我的素材
                                        </Button>
                                        <Button size="small" onClick={() => setWorkflowCanvasPickerOpen(true)}>
                                            从画布
                                        </Button>
                                        <Button size="small" onClick={() => workflowReferenceInputRef.current?.click()}>
                                            上传
                                        </Button>
                                    </div>
                                </div>
                                <input
                                    ref={workflowReferenceInputRef}
                                    type="file"
                                    accept="image/*"
                                    multiple
                                    className="hidden"
                                    onChange={(event) => {
                                        const input = event.currentTarget;
                                        void addWorkflowReferences(input.files).finally(() => {
                                            input.value = "";
                                        });
                                    }}
                                />
                                {workflowReferences.length ? (
                                    <div className="mt-3 grid grid-cols-4 gap-2">
                                        {workflowReferences.map((image) => (
                                            <div key={image.id} className="group relative overflow-hidden rounded-md border border-stone-200 dark:border-stone-800">
                                                <img src={image.dataUrl} alt={image.name} className="aspect-square w-full object-cover" />
                                                <button
                                                    type="button"
                                                    className="absolute right-1 top-1 grid size-6 place-items-center rounded bg-black/65 text-white opacity-0 transition group-hover:opacity-100"
                                                    onClick={() => void removeWorkflowReference(image.id)}
                                                    aria-label="删除参考图"
                                                >
                                                    <Trash2 className="size-3.5" />
                                                </button>
                                            </div>
                                        ))}
                                    </div>
                                ) : (
                                    <div className="mt-3 rounded-md border border-dashed border-stone-300 py-5 text-center text-xs text-stone-500 dark:border-stone-800">未添加参考图</div>
                                )}
                            </div>
                            {runningWorkflow.mode !== "multi_image_series" && batchComboCount > 1 ? (
                                <div className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-600 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-300">
                                    检测到批量变量：将提交 <b>{batchComboCount}</b> 组任务，每组 {Math.max(1, Math.min(10, Number(runningWorkflow.config.count) || 1))} 张（单次上限 {WORKFLOW_MAX_ACTION_TASKS} 组 / {WORKFLOW_MAX_ACTION_IMAGES} 张）
                                </div>
                            ) : null}
                            <div className="grid grid-cols-2 gap-2">
                                <label className="block space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>并发（1-6，全局排队）</span>
                                    <Input value={runConcurrency} onChange={(event) => setRunConcurrency(event.target.value)} onBlur={() => setRunConcurrency(String(normalizeWorkflowConcurrency(runConcurrency)))} />
                                </label>
                                <label className="block space-y-1 text-xs text-stone-500 dark:text-stone-400">
                                    <span>生成后投递到画布（可选）</span>
                                    <Select
                                        allowClear
                                        className="w-full"
                                        placeholder="不投递，仅留在工作流"
                                        value={workflowOutputProjectId || undefined}
                                        onChange={(value) => setWorkflowOutputProjectId(value || null)}
                                        options={canvasProjects.map((project) => ({ value: project.id, label: project.title || "未命名画布" }))}
                                    />
                                </label>
                            </div>
                            <p className="text-xs text-stone-500 dark:text-stone-400">只向这里显式选择的画布项目投递结果；未选择时不会向任何画布广播。任务内部区分「提交中 / 远端执行中 / 本地生成中 / 排队」，云端任务占用并发槽直到完成，避免重复发单。结果队列与画布回填分开显示：已排队只表示进入待领取队列，画布实际回填后才显示已回填。</p>
                            <Button block type="primary" size="large" loading={seriesDraftLoading || workflowStarting} icon={runningWorkflow.mode === "multi_image_series" ? <Layers3 className="size-4" /> : <Play className="size-4" />} onClick={() => void runWorkflow()}>
                                {runningWorkflow.mode === "multi_image_series" ? "生成提示词" : "启动任务"}
                            </Button>
                        </div>
                        <div className="space-y-3">
                            <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                <div className="mb-2 flex items-center justify-between">
                                    <span className="text-sm font-medium">生成提示词预览</span>
                                    <Button size="small" icon={<Copy className="size-3.5" />} onClick={() => void navigator.clipboard.writeText(renderedPrompt)}>
                                        复制
                                    </Button>
                                </div>
                                <Typography.Paragraph className="!mb-0 max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md bg-stone-100 p-3 text-sm dark:bg-stone-950">{renderedPrompt || "填写变量后会在这里预览最终提示词"}</Typography.Paragraph>
                            </div>
                            <div className="grid grid-cols-2 gap-2 text-xs text-stone-500 dark:text-stone-400">
                                <InfoPill label="模型" value={resolveWorkflowRuntime(runningWorkflow, effectiveConfig).model} />
                                <InfoPill label="接口" value={resolveWorkflowRuntime(runningWorkflow, effectiveConfig).apiMode === "chat" ? "Chat" : resolveWorkflowRuntime(runningWorkflow, effectiveConfig).apiMode === "responses" ? "Responses" : "Images"} />
                                <InfoPill label="尺寸" value={runningWorkflow.config.size || effectiveConfig.size} />
                                <InfoPill label={runningWorkflow.mode === "multi_image_series" ? "草稿数量" : "数量"} value={`${runningWorkflow.mode === "multi_image_series" ? runningWorkflow.seriesConfig.targetCount || "4" : runningWorkflow.config.count || "1"} 张`} />
                            </div>
                            {runningWorkflow.mode === "multi_image_series" ? (
                                <div className="rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex items-center gap-2 text-sm font-medium">
                                            <Layers3 className="size-4" />
                                            多图提示词
                                            <Tag className="m-0">{seriesDrafts.length} 条</Tag>
                                        </div>
                                        <div className="flex gap-2">
                                            <Button size="small" loading={seriesDraftLoading} disabled={workflowStarting} onClick={() => void generateSeriesPromptDrafts()}>
                                                重新生成
                                            </Button>
                                            <Button size="small" type="primary" disabled={!activeSeriesDrafts.length || workflowStarting || seriesDraftLoading} onClick={() => void runAllSeriesDrafts()}>
                                                全部生成
                                            </Button>
                                        </div>
                                    </div>
                                    {seriesDrafts.length ? (
                                        <>
                                            <div className="mb-3 flex gap-2">
                                                <Input value={seriesBatchAppend} placeholder="批量追加要求，例如：统一使用同一套品牌色和字体风格" onChange={(event) => setSeriesBatchAppend(event.target.value)} />
                                                <Button onClick={applySeriesBatchAppend}>批量追加</Button>
                                            </div>
                                            <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                                                {seriesDrafts.map((draft, index) => (
                                                    <SeriesPromptDraftCard
                                                        key={draft.id}
                                                        draft={draft}
                                                        index={index}
                                                        isFirst={index === 0}
                                                        isLast={index === seriesDrafts.length - 1}
                                                        onChange={(patch) => updateSeriesDraft(draft.id, patch)}
                                                        onGenerate={() => void runSeriesDraft(draft, index)}
                                                        onCopy={() => void navigator.clipboard.writeText(draft.prompt)}
                                                        onMoveUp={() => moveSeriesDraft(draft.id, -1)}
                                                        onMoveDown={() => moveSeriesDraft(draft.id, 1)}
                                                        onDelete={() => deleteSeriesDraft(draft.id)}
                                                    />
                                                ))}
                                            </div>
                                        </>
                                    ) : (
                                        <div className="rounded-md border border-dashed border-stone-300 py-10 text-center text-sm text-stone-500 dark:border-stone-800">点击“生成提示词”后在这里审核每张图的提示词</div>
                                    )}
                                </div>
                            ) : null}
                        </div>
                    </div>
                ) : null}
            </Modal>
            <AssetPickerModal open={agentAssetPickerOpen} defaultTab="my-assets" onInsert={insertAgentAsset} onClose={() => setAgentAssetPickerOpen(false)} />
            <AssetPickerModal open={workflowAssetPickerOpen} defaultTab="my-assets" onInsert={insertWorkflowAsset} onClose={() => setWorkflowAssetPickerOpen(false)} />

            {/* 从画布导入参考图（VTO 批量出图核心闭环） */}
            <Modal
                open={workflowCanvasPickerOpen}
                title="从画布导入参考图"
                footer={null}
                onCancel={() => setWorkflowCanvasPickerOpen(false)}
                width={520}
            >
                <div className="space-y-3">
                    <Select
                        allowClear
                        placeholder="选择一个画布项目"
                        className="w-full"
                        value={workflowCanvasProjectId || undefined}
                        onChange={(value) => setWorkflowCanvasProjectId(value || null)}
                        options={canvasProjects.map((project) => ({ value: project.id, label: project.title || "未命名画布" }))}
                    />
                    {workflowCanvasProjectId ? (
                        <CanvasImageNodeGrid projectId={workflowCanvasProjectId} onPick={(nodeId) => importCanvasProjectNodeAsReference(workflowCanvasProjectId, nodeId)} />
                    ) : (
                        <div className="rounded-md border border-dashed border-stone-300 py-6 text-center text-xs text-stone-500 dark:border-stone-800">
                            选择画布项目后，列出其中的图片节点作为参考图
                        </div>
                    )}
                </div>
            </Modal>
        </main>
    );
}

function CanvasImageNodeGrid({ projectId, onPick }: { projectId: string; onPick: (nodeId: string) => void }) {
    const project = useCanvasStore((state) => state.projects.find((item) => item.id === projectId));
    const loadProjectContent = useCanvasStore((state) => state.loadProjectContent);
    const [loading, setLoading] = useState(false);
    const [loadFailed, setLoadFailed] = useState(false);
    const [retryNonce, setRetryNonce] = useState(0);
    const needsContent = Boolean(project) && project?.contentLoaded === false;

    useEffect(() => {
        if (!needsContent) {
            setLoading(false);
            setLoadFailed(false);
            return;
        }
        let cancelled = false;
        setLoading(true);
        setLoadFailed(false);
        void loadProjectContent(projectId)
            .then((loaded) => {
                if (cancelled) return;
                // 列表接口只回传摘要：内容没拉回来时不能显示“没有图片节点”，否则会被误判成空画布。
                if (!loaded || loaded.contentLoaded === false) {
                    setLoadFailed(true);
                    setLoading(false);
                }
            })
            .catch(() => {
                if (cancelled) return;
                setLoadFailed(true);
                setLoading(false);
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [loadProjectContent, needsContent, projectId, retryNonce]);

    if (!project) {
        return (
            <div className="rounded-md border border-dashed border-stone-300 py-6 text-center text-xs text-stone-500 dark:border-stone-800">
                画布项目不存在
            </div>
        );
    }
    if (loading || needsContent) {
        if (loadFailed) {
            return (
                <div className="flex flex-col items-center gap-2 rounded-md border border-dashed border-stone-300 py-6 text-center text-xs text-stone-500 dark:border-stone-800">
                    <span>画布内容加载失败</span>
                    <Button size="small" onClick={() => setRetryNonce((value) => value + 1)}>
                        重试
                    </Button>
                </div>
            );
        }
        return (
            <div className="flex items-center justify-center gap-2 rounded-md border border-dashed border-stone-300 py-6 text-center text-xs text-stone-500 dark:border-stone-800">
                <Spin size="small" />
                正在加载画布内容...
            </div>
        );
    }
    const imageNodes = (project.nodes || []).filter(
        (node) => (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Panorama) && Boolean(node.metadata?.content),
    );
    if (!imageNodes.length) {
        return (
            <div className="rounded-md border border-dashed border-stone-300 py-6 text-center text-xs text-stone-500 dark:border-stone-800">
                该项目没有图片节点
            </div>
        );
    }
    return (
        <div className="grid max-h-[300px] grid-cols-4 gap-2 overflow-y-auto">
            {imageNodes.map((node) => (
                <button
                    key={node.id}
                    type="button"
                    className="group relative overflow-hidden rounded-md border border-stone-200 transition hover:border-blue-400 hover:ring-2 hover:ring-blue-200 dark:border-stone-800 dark:hover:border-blue-500 dark:hover:ring-blue-900"
                    onClick={() => onPick(node.id)}
                    title={node.title || "导入此节点"}
                >
                    <img src={node.metadata!.content!} alt={node.title || "画布节点"} className="aspect-square w-full object-cover" />
                    <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/60 px-1.5 py-0.5 text-left text-[10px] text-white opacity-0 transition group-hover:opacity-100">
                        {node.title || "节点"}
                    </span>
                </button>
            ))}
        </div>
    );
}

function WorkflowCard({ workflow, onRun, onEdit, onCopy, onDelete }: { workflow: CreativeWorkflow; onRun: () => void; onEdit: () => void; onCopy: () => void; onDelete: () => void }) {
    const editable = workflow.editable !== false;
    return (
        <article className="group flex min-h-[220px] flex-col overflow-hidden rounded-lg border border-stone-200 bg-white shadow-sm transition hover:-translate-y-0.5 hover:border-stone-300 hover:shadow-xl dark:border-stone-800 dark:bg-stone-900 dark:hover:border-stone-700">
            <div className="h-1 bg-gradient-to-r from-stone-900 via-stone-500 to-stone-300 opacity-80 dark:from-stone-100 dark:via-stone-500 dark:to-stone-800" />
            <div className="flex flex-1 flex-col p-3.5">
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <div className="line-clamp-1 text-base font-semibold">{workflow.name}</div>
                    <div className="mt-1 flex flex-wrap gap-1">
                        <Tag className="m-0">{workflow.category || "未分类"}</Tag>
                        <Tag className="m-0" color={workflow.mode === "multi_image_series" ? "purple" : undefined}>
                            {workflow.mode === "multi_image_series" ? "多图" : "单图"}
                        </Tag>
                        <Tag className="m-0">{workflow.variables.length} 个变量</Tag>
                        <Tag className="m-0" color={workflow.scope === "public" ? "blue" : undefined}>
                            {workflow.scope === "public" ? "公开" : "个人"}
                        </Tag>
                    </div>
                </div>
                <Button type="primary" size="small" icon={<Play className="size-3.5" />} onClick={onRun}>
                    运行
                </Button>
            </div>
            <p className="mt-3 line-clamp-2 min-h-10 text-sm text-stone-500 dark:text-stone-400">{workflow.description || "暂无描述"}</p>
            <div className="mt-3 rounded-md bg-stone-100/80 p-3 text-xs text-stone-600 dark:bg-stone-950/80 dark:text-stone-300">
                <div className="line-clamp-5 whitespace-pre-wrap">{workflow.config.promptTemplate}</div>
            </div>
            <div className="mt-auto flex items-center justify-between gap-2 pt-4 text-xs text-stone-500">
                <span>{workflow.lastRunAt ? `最近运行 ${formatDate(workflow.lastRunAt)}` : `创建于 ${formatDate(workflow.createdAt)}`}</span>
                <div className="flex gap-1">
                    <Button size="small" disabled={!editable} icon={<Edit3 className="size-3.5" />} onClick={onEdit} />
                    <Button size="small" icon={<FilePlus2 className="size-3.5" />} onClick={onCopy} />
                    <Button size="small" disabled={!editable} danger icon={<Trash2 className="size-3.5" />} onClick={onDelete} />
                </div>
            </div>
            </div>
        </article>
    );
}

function WorkflowTaskCard({
    task,
    now,
    projectOptions,
    onCopyPrompt,
    onDownload,
    onRetryFailed,
    onRedeliver,
}: {
    task: WorkflowTask;
    now: number;
    projectOptions: Array<{ value: string; label: string }>;
    onCopyPrompt: () => void;
    onDownload: (image: WorkflowRunResult, index: number) => void;
    onRetryFailed: () => void;
    onRedeliver: (projectId: string) => void;
}) {
    const active = isWorkflowTaskActive(task);
    const elapsedMs = active ? now - task.startedAt : task.durationMs || (task.endedAt || task.startedAt) - task.startedAt;
    const queuedCount = task.children.filter((child) => child.status === "queued").length;
    const submittingCount = task.children.filter((child) => child.status === "submitting").length;
    const localActiveCount = task.executionMode === "local" ? submittingCount : 0;
    const remoteRunningCount = task.executionMode === "remote" ? task.children.filter((child) => child.status === "running").length : 0;
    const retryableFailed = task.children.filter((child) => child.status === "failed" && !child.cancelled).length;
    const statusView =
        task.status === "queued"
            ? { label: "排队中", color: "default", icon: <LoaderCircle className="size-4" /> }
            : task.status === "running"
              ? {
                    label: task.executionMode === "remote" ? (remoteRunningCount ? "远端执行中" : "提交中") : "本地生成中",
                    color: "processing",
                    icon: <LoaderCircle className="size-4 animate-spin" />,
                }
              : task.status === "partial"
                ? { label: "部分成功", color: "warning", icon: <AlertCircle className="size-4" /> }
                : task.status === "success"
                  ? { label: "成功", color: "success", icon: <CheckCircle2 className="size-4" /> }
                  : { label: "失败", color: "error", icon: <AlertCircle className="size-4" /> };
    const [resendProjectId, setResendProjectId] = useState(task.outputProjectId || "");
    const currentImageIds = new Set(task.images.map((image) => image.id));
    const currentDeliveries = (task.deliveries || []).filter((delivery) => currentImageIds.has(delivery.imageId));
    const deliveryGroups = new Map<string, { total: number; queued: number; delivered: number }>();
    currentDeliveries.forEach((delivery) => {
        const group = deliveryGroups.get(delivery.projectId) || { total: 0, queued: 0, delivered: 0 };
        group.total += 1;
        if (delivery.status === "delivered") group.delivered += 1;
        else group.queued += 1;
        deliveryGroups.set(delivery.projectId, group);
    });
    const projectName = (projectId: string) => projectOptions.find((project) => project.value === projectId)?.label || "未知画布";
    const deliveryProjectIds = Array.from(new Set([...(task.outputProjectId ? [task.outputProjectId] : []), ...Array.from(deliveryGroups.keys())]));
    const selectedProjectHasDelivery = Boolean(resendProjectId && currentDeliveries.some((delivery) => delivery.projectId === resendProjectId));

    return (
        <article className="overflow-hidden rounded-lg border border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900">
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 p-3 dark:border-stone-800">
                <div className="min-w-0">
                    <div className="flex items-center gap-2">
                        <span className="shrink-0 text-stone-500 dark:text-stone-400">{statusView.icon}</span>
                        <div className="truncate font-medium">{task.workflowName}</div>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                        <Tag className="m-0" color={statusView.color}>
                            {statusView.label}
                        </Tag>
                        <Tag className="m-0">{formatDuration(elapsedMs)}</Tag>
                        <Tag className="m-0">{formatDate(task.startedAt)}</Tag>
                        <Tag className="m-0">{task.executionMode === "remote" ? "云端任务" : "本地直连"}</Tag>
                        {deliveryProjectIds.length ? deliveryProjectIds.map((projectId) => {
                            const group = deliveryGroups.get(projectId);
                            if (!group || !group.total) {
                                if (active) return <Tag key={projectId} className="m-0" color="blue">生成后投递 · {projectName(projectId)}</Tag>;
                                if (!task.images.length) return <Tag key={projectId} className="m-0">无结果可投递</Tag>;
                                return <Tag key={projectId} className="m-0" color="blue">待投递 · {projectName(projectId)}</Tag>;
                            }
                            if (group.queued > 0 && group.delivered > 0) return <Tag key={projectId} className="m-0" color="gold">已排队 {group.queued}/{group.total} · {projectName(projectId)}（其余已回填）</Tag>;
                            if (group.queued > 0) return <Tag key={projectId} className="m-0" color="gold">已排队 · {projectName(projectId)}（等待画布回填）</Tag>;
                            return <Tag key={projectId} className="m-0" color="green">已回填 · {projectName(projectId)}</Tag>;
                        }) : <Tag className="m-0">仅留在工作流</Tag>}
                    </div>
                    {active ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                            {submittingCount ? <Tag className="m-0 text-[10px]">提交中 {submittingCount}</Tag> : null}
                            {remoteRunningCount ? <Tag className="m-0 text-[10px]">远端执行中 {remoteRunningCount}</Tag> : null}
                            {localActiveCount ? <Tag className="m-0 text-[10px]">本地生成中 {localActiveCount}</Tag> : null}
                            {queuedCount ? <Tag className="m-0 text-[10px]">排队 {queuedCount}</Tag> : null}
                        </div>
                    ) : null}
                </div>
                <Button size="small" icon={<Copy className="size-3.5" />} onClick={onCopyPrompt}>
                    复制提示词
                </Button>
            </div>
            <div className="space-y-3 p-3">
                <div className="line-clamp-2 whitespace-pre-wrap text-sm text-stone-600 dark:text-stone-300">{task.prompt}</div>
                <div className="flex flex-wrap gap-1">
                    <Tag className="m-0 text-[10px]">{task.model}</Tag>
                    <Tag className="m-0 text-[10px]">{task.apiMode === "chat" ? "Chat" : task.apiMode === "responses" ? "Responses" : "Images"}</Tag>
                    <Tag className="m-0 text-[10px]">{task.config.size || "auto"}</Tag>
                    <Tag className="m-0 text-[10px]">{task.config.quality || "auto"}</Tag>
                    <Tag className="m-0 text-[10px]">{task.count} 张</Tag>
                    <Tag className="m-0 text-[10px]">成功 {task.children.filter((child) => child.status === "success").length}/{task.children.length}</Tag>
                    {task.apiMode !== "chat" && task.config.streamImages ? <Tag className="m-0 text-[10px]">流式 {task.config.streamPartialImages || "1"}</Tag> : null}
                </div>
                {Object.keys(task.inputs).length ? (
                    <div className="flex flex-wrap gap-1">
                        {Object.entries(task.inputs)
                            .filter(([, value]) => String(value).trim())
                            .slice(0, 6)
                            .map(([key, value]) => (
                                <Tag key={key} className="m-0 max-w-full text-[10px]">
                                    <span className="font-medium">{key}</span>: <span className="inline-block max-w-48 truncate align-bottom">{String(value)}</span>
                                </Tag>
                            ))}
                    </div>
                ) : null}
                {task.error ? <div className="rounded-md bg-red-100 px-2.5 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-300">{task.error}</div> : null}
                {task.images.length ? (
                    <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
                        {task.images.map((image, index) => (
                            <div key={image.id} className="overflow-hidden rounded-md border border-stone-200 bg-stone-100 dark:border-stone-800 dark:bg-stone-950">
                                <Image src={image.imageUrl} alt={`${task.workflowName} ${index + 1}`} className="aspect-[4/3] object-cover" />
                                <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-[10px] text-stone-500">
                                    <span className="truncate">
                                        {image.width}x{image.height} · {formatBytes(image.bytes)}
                                    </span>
                                    <Button size="small" icon={<Download className="size-3.5" />} onClick={() => onDownload(image, index)} />
                                </div>
                            </div>
                        ))}
                    </div>
                ) : active ? (
                    <div className="flex h-28 items-center justify-center rounded-md border border-dashed border-stone-300 text-sm text-stone-500 dark:border-stone-800">
                        {task.executionMode === "remote" ? (remoteRunningCount ? "云端生成中" : "提交中") : "生成中"} {formatDuration(elapsedMs)}
                    </div>
                ) : null}
                {retryableFailed && !active ? (
                    <div className="flex justify-end">
                        <Button size="small" onClick={onRetryFailed}>
                            补跑失败项（成功结果保留）
                        </Button>
                    </div>
                ) : null}
                {!active && task.images.length ? (
                    <div className="space-y-1.5 rounded-md border border-stone-200 p-2 dark:border-stone-800">
                        <div className="flex flex-wrap items-center gap-2">
                            <Select
                                size="small"
                                className="min-w-44 flex-1"
                                placeholder="选择要投送的画布项目"
                                value={resendProjectId || undefined}
                                onChange={(value) => setResendProjectId(value || "")}
                                options={projectOptions}
                            />
                            <Button size="small" icon={<Send className="size-3.5" />} disabled={!resendProjectId} onClick={() => onRedeliver(resendProjectId)}>
                                {selectedProjectHasDelivery ? "重送原图" : "投送到画布"}
                            </Button>
                        </div>
                        <p className="text-[11px] text-stone-500 dark:text-stone-400">只重送已有原图，不重新生成、不扣费；同一张图重复补送按原图 ID 去重。</p>
                    </div>
                ) : null}
            </div>
        </article>
    );
}

function SeriesPromptDraftCard({
    draft,
    index,
    isFirst,
    isLast,
    onChange,
    onGenerate,
    onCopy,
    onMoveUp,
    onMoveDown,
    onDelete,
}: {
    draft: SeriesPromptDraft;
    index: number;
    isFirst: boolean;
    isLast: boolean;
    onChange: (patch: Partial<SeriesPromptDraft>) => void;
    onGenerate: () => void;
    onCopy: () => void;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onDelete: () => void;
}) {
    const statusView = {
        draft: { label: "待生成", color: undefined },
        queued: { label: "排队中", color: "default" },
        running: { label: "生成中", color: "processing" },
        partial: { label: "部分成功", color: "warning" },
        success: { label: "已完成", color: "success" },
        failed: { label: "失败", color: "error" },
    }[draft.status];
    return (
        <article className="rounded-lg border border-stone-200 bg-stone-50 p-3 dark:border-stone-800 dark:bg-stone-950">
            <div className="mb-2 flex items-center justify-between gap-2">
                <Input value={draft.title} className="max-w-[280px]" placeholder={`第 ${index + 1} 张标题`} onChange={(event) => onChange({ title: event.target.value })} />
                <div className="flex shrink-0 items-center gap-1">
                    <Tag className="m-0" color={statusView.color}>{statusView.label}</Tag>
                    <Button size="small" icon={<Copy className="size-3.5" />} onClick={onCopy} />
                    <Button size="small" disabled={isFirst} icon={<ArrowUp className="size-3.5" />} onClick={onMoveUp} />
                    <Button size="small" disabled={isLast} icon={<ArrowDown className="size-3.5" />} onClick={onMoveDown} />
                    <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={onDelete} />
                    <Button size="small" type="primary" loading={draft.status === "running" || draft.status === "queued"} disabled={draft.status === "success"} icon={<Play className="size-3.5" />} onClick={onGenerate}>
                        {draft.status === "failed" || draft.status === "partial" ? "补跑失败项" : "生成"}
                    </Button>
                </div>
            </div>
            <Input.TextArea value={draft.prompt} autoSize={{ minRows: 3, maxRows: 7 }} disabled={draft.status === "running" || draft.status === "queued"} onChange={(event) => onChange({ prompt: event.target.value, status: draft.status === "success" ? "draft" : draft.status })} />
            {draft.error ? <div className="mt-2 rounded-md bg-red-100 px-2.5 py-1.5 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-300">{draft.error}</div> : null}
        </article>
    );
}

function WorkflowEditorModal({
    open,
    workflow,
    modelConfig,
    theme,
    onChange,
    onCancel,
    onSave,
}: {
    open: boolean;
    workflow: CreativeWorkflow | null;
    modelConfig: AiConfig;
    theme: CanvasTheme;
    onChange: (workflow: CreativeWorkflow | null) => void;
    onCancel: () => void;
    onSave: (workflow: CreativeWorkflow) => void;
}) {
    if (!workflow) return null;
    const patch = (next: Partial<CreativeWorkflow>) => onChange({ ...workflow, ...next });
    const patchConfig = (next: Partial<WorkflowGenerationConfig>) => patch({ config: { ...workflow.config, ...next } });
    const patchSeriesConfig = (next: Partial<WorkflowSeriesConfig>) => patch({ seriesConfig: { ...workflow.seriesConfig, ...next } });
    const patchVariable = (id: string, next: Partial<WorkflowVariable>) => patch({ variables: workflow.variables.map((item) => (item.id === id ? normalizeVariable({ ...item, ...next }) : item)) });
    const removeVariable = (id: string) => patch({ variables: workflow.variables.filter((item) => item.id !== id) });

    return (
        <Modal title={workflow.createdAt ? "编辑工作流" : "新建工作流"} open={open} width={1080} onCancel={onCancel} onOk={() => onSave(workflow)} okText="保存" cancelText="取消" destroyOnHidden>
            <div className="grid max-h-[72vh] gap-4 overflow-y-auto pr-1 lg:grid-cols-[minmax(0,1fr)_360px]">
                <div className="space-y-4">
                    <section className="space-y-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                        <div className="flex items-center justify-between gap-3">
                            <div className="text-sm font-medium">基础信息</div>
                            <div className="inline-flex rounded-md border border-stone-300 bg-transparent p-0.5 dark:border-stone-700">
                                <button type="button" title="个人工作流" className={`inline-flex size-8 items-center justify-center rounded transition ${workflow.scope !== "public" ? "border border-stone-400 text-stone-950 dark:border-stone-500 dark:text-stone-50" : "text-stone-500 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-100"}`} onClick={() => patch({ scope: "private" })}>
                                    <LockKeyhole className="size-4" />
                                </button>
                                <button type="button" title="公开工作流" className={`inline-flex size-8 items-center justify-center rounded transition ${workflow.scope === "public" ? "border border-stone-400 text-stone-950 dark:border-stone-500 dark:text-stone-50" : "text-stone-500 hover:text-stone-900 dark:text-stone-400 dark:hover:text-stone-100"}`} onClick={() => patch({ scope: "public" })}>
                                    <Globe2 className="size-4" />
                                </button>
                            </div>
                        </div>
                        <Input value={workflow.name} placeholder="工作流名称" onChange={(event) => patch({ name: event.target.value })} />
                        <Input value={workflow.category} placeholder="分类，例如 电商海报" onChange={(event) => patch({ category: event.target.value })} />
                        <Select value={workflow.mode} options={workflowModeOptions} onChange={(mode) => patch({ mode })} />
                        <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} value={workflow.description} placeholder="适用场景说明" onChange={(event) => patch({ description: event.target.value })} />
                    </section>
                    <section className="space-y-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                        <div className="flex items-center justify-between">
                            <span className="text-sm font-medium">输入变量</span>
                            <Button size="small" icon={<Plus className="size-3.5" />} onClick={() => patch({ variables: [...workflow.variables, createVariable()] })}>
                                添加变量
                            </Button>
                        </div>
                        <div className="space-y-2">
                            {workflow.variables.map((variable) => (
                                <div key={variable.id} className="grid gap-2 rounded-md bg-stone-100 p-2 dark:bg-stone-950 lg:grid-cols-[1fr_1fr_120px_auto]">
                                    <Input value={variable.key} placeholder="变量名 product_name" onChange={(event) => patchVariable(variable.id, { key: event.target.value })} />
                                    <Input value={variable.label} placeholder="显示名称" onChange={(event) => patchVariable(variable.id, { label: event.target.value })} />
                                    <Select
                                        value={variable.type}
                                        options={variableTypeOptions}
                                        onChange={(value) => {
                                            const inferredOptions = inferVariableOptions(variable);
                                            patchVariable(variable.id, { type: value, options: value === "select" && !variable.options.length ? inferredOptions : variable.options });
                                        }}
                                    />
                                    <div className="flex items-center gap-2">
                                        <Checkbox checked={variable.required} onChange={(event) => patchVariable(variable.id, { required: event.target.checked })}>
                                            必填
                                        </Checkbox>
                                        <Button danger size="small" icon={<Trash2 className="size-3.5" />} onClick={() => removeVariable(variable.id)} />
                                    </div>
                                    <div className="lg:col-span-4">
                                        <VariableEditorValueControls variable={variable} onChange={(next) => patchVariable(variable.id, next)} />
                                    </div>
                                </div>
                            ))}
                        </div>
                    </section>
                    <section className="space-y-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                        <div className="text-sm font-medium">提示词模板</div>
                        <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} value={workflow.config.systemPrompt} placeholder="系统提示词，可选" onChange={(event) => patchConfig({ systemPrompt: event.target.value })} />
                        <Input.TextArea autoSize={{ minRows: 7, maxRows: 14 }} value={workflow.config.promptTemplate} placeholder="用户提示词模板，使用 {{变量名}} 插入变量" onChange={(event) => patchConfig({ promptTemplate: event.target.value })} />
                        <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} value={workflow.config.negativePrompt} placeholder="负面约束，可选" onChange={(event) => patchConfig({ negativePrompt: event.target.value })} />
                    </section>
                </div>
                <aside className="space-y-3 rounded-lg border border-stone-200 p-3 dark:border-stone-800">
                    <div className="text-sm font-medium">生成配置</div>
                    <ModelPicker config={modelConfig} fullWidth capability="image" value={workflow.config.imageModel || workflow.config.model} channelId={workflow.config.imageChannelId || modelConfig.imageChannelId} onChange={(value, channelId) => patchConfig({ imageModel: value, model: value, ...(channelId ? { imageChannelId: channelId } : {}) })} />
                    {workflow.mode === "multi_image_series" ? (
                        <div className="space-y-3 rounded-md bg-stone-100 p-3 text-sm dark:bg-stone-950">
                            <div className="flex items-center gap-2 font-medium">
                                <Layers3 className="size-4" />
                                多图提示词规划
                            </div>
                            <ModelPicker
                                config={modelConfig}
                                fullWidth
                                capability="text"
                                value={workflow.seriesConfig.promptModel || modelConfig.textModel || ""}
                                channelId={workflow.seriesConfig.promptChannelId || modelConfig.textChannelId}
                                placeholder="选择提示词文本模型"
                                onChange={(model, channelId) => patchSeriesConfig({ promptModel: model, promptChannelId: channelId || "" })}
                            />
                            <div className="grid grid-cols-2 gap-2">
                                <Space.Compact className="w-full">
                                    <span className="inline-flex h-8 shrink-0 items-center rounded-l-md border border-r-0 border-stone-300 bg-stone-50 px-2 text-xs text-stone-500 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-400">张数</span>
                                    <Input value={workflow.seriesConfig.targetCount} onChange={(event) => patchSeriesConfig({ targetCount: event.target.value })} />
                                </Space.Compact>
                                <Space.Compact className="w-full">
                                    <span className="inline-flex h-8 shrink-0 items-center rounded-l-md border border-r-0 border-stone-300 bg-stone-50 px-2 text-xs text-stone-500 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-400">并发</span>
                                    <Input value={workflow.seriesConfig.concurrency} onChange={(event) => patchSeriesConfig({ concurrency: event.target.value })} />
                                </Space.Compact>
                            </div>
                            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} value={workflow.seriesConfig.promptInstruction} placeholder="系列拆分说明，例如：按封面、痛点、功能、场景、对比、总结拆成 6 张图。" onChange={(event) => patchSeriesConfig({ promptInstruction: event.target.value })} />
                            <ToggleRow label="先审核提示词" checked={workflow.seriesConfig.reviewRequired !== false} onChange={(checked) => patchSeriesConfig({ reviewRequired: checked })} />
                        </div>
                    ) : null}
                    <Select
                        className="w-full"
                        value={workflow.config.apiMode}
                        options={[
                            { value: "images", label: "Images API" },
                            { value: "responses", label: "Responses API" },
                            { value: "chat", label: "Chat Completions" },
                        ]}
                        onChange={(value) => patchConfig({ apiMode: value })}
                    />
                    <ImageSettingsPanel
                        config={{ ...defaultConfig, ...workflow.config, model: workflow.config.model || defaultConfig.model, imageModel: workflow.config.imageModel || workflow.config.model || defaultConfig.imageModel }}
                        onConfigChange={(key, value) => patchConfig({ [key]: value } as Partial<WorkflowGenerationConfig>)}
                        theme={theme}
                        showTitle={false}
                        className="space-y-4"
                        maxCount={10}
                        quickCount={6}
                    />
                    <div className="space-y-2 rounded-md bg-stone-100 p-3 text-sm dark:bg-stone-950">
                        <ToggleRow label="流式传输" checked={Boolean(workflow.config.streamImages)} onChange={(checked) => patchConfig({ streamImages: checked ? "1" : "" })} />
                        <ToggleRow label="返回 Base64" checked={Boolean(workflow.config.responseFormatB64Json)} onChange={(checked) => patchConfig({ responseFormatB64Json: checked ? "1" : "" })} />
                        <ToggleRow label="Codex CLI 兼容" checked={Boolean(workflow.config.codexCli)} onChange={(checked) => patchConfig({ codexCli: checked ? "1" : "" })} />
                        <Space.Compact className="w-full">
                            <span className="inline-flex h-8 shrink-0 items-center rounded-l-md border border-r-0 border-stone-300 bg-stone-50 px-3 text-xs text-stone-500 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-400">超时(秒)</span>
                            <Input value={workflow.config.timeout} onChange={(event) => patchConfig({ timeout: event.target.value })} />
                        </Space.Compact>
                    </div>
                </aside>
            </div>
        </Modal>
    );
}

function WorkflowVariableInput({ variable, value, onChange }: { variable: WorkflowVariable; value: string; onChange: (value: string) => void }) {
    return (
        <label className="block space-y-1.5 text-sm">
            <span className="flex items-center gap-1 font-medium">
                {variable.label || variable.key}
                {variable.required ? <span className="text-red-500">*</span> : null}
            </span>
            {variable.type === "textarea" ? (
                <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} value={value} placeholder={variable.placeholder || variable.defaultValue} onChange={(event) => onChange(event.target.value)} />
            ) : variable.type === "select" ? (
                <Select className="w-full" value={value || undefined} placeholder={variable.placeholder || "请选择"} options={variable.options.map((item) => ({ value: item, label: item }))} onChange={onChange} />
            ) : variable.type === "boolean" ? (
                <Switch checked={value === "true"} onChange={(checked) => onChange(String(checked))} />
            ) : (
                <Input type={variable.type === "number" ? "number" : "text"} value={value} placeholder={variable.placeholder || variable.defaultValue} onChange={(event) => onChange(event.target.value)} />
            )}
        </label>
    );
}

function VariableEditorValueControls({ variable, onChange }: { variable: WorkflowVariable; onChange: (next: Partial<WorkflowVariable>) => void }) {
    const [optionDraft, setOptionDraft] = useState(variable.options.join(" / "));
    useEffect(() => {
        if (variable.type === "select") setOptionDraft(variable.options.join(" / "));
    }, [variable.id, variable.type]);

    if (variable.type === "boolean") {
        return (
            <div className="flex items-center gap-3 rounded-md border border-stone-200 px-3 py-2 dark:border-stone-800">
                <span className="text-xs text-stone-500">默认开关</span>
                <Switch size="small" checked={variable.defaultValue === "true"} onChange={(checked) => onChange({ defaultValue: String(checked) })} />
            </div>
        );
    }
    if (variable.type === "select") {
        return (
            <div className="grid gap-2 lg:grid-cols-[minmax(0,1fr)_220px]">
                <Input
                    value={optionDraft}
                    placeholder="选项，例如 自动 / 清冷私房 / 极简韩系"
                    onChange={(event) => {
                        const text = event.target.value;
                        setOptionDraft(text);
                        const options = parseVariableOptions(text);
                        onChange({ options, defaultValue: options.includes(variable.defaultValue) ? variable.defaultValue : options[0] || "" });
                    }}
                />
                <Select className="w-full" value={variable.defaultValue || undefined} placeholder="默认选项" options={variable.options.map((item) => ({ value: item, label: item }))} onChange={(value) => onChange({ defaultValue: value })} />
            </div>
        );
    }
    if (variable.type === "textarea") {
        return <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} value={variable.defaultValue} placeholder="默认长文本" onChange={(event) => onChange({ defaultValue: event.target.value })} />;
    }
    return <Input type={variable.type === "number" ? "number" : "text"} value={variable.defaultValue} placeholder={variable.type === "number" ? "默认数字" : "默认值"} onChange={(event) => onChange({ defaultValue: event.target.value })} />;
}

function ToggleRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
    return (
        <div className="flex items-center justify-between gap-2">
            <span>{label}</span>
            <Switch size="small" checked={checked} onChange={onChange} />
        </div>
    );
}

function InfoPill({ label, value }: { label: string; value: string }) {
    return (
        <div className="rounded-md bg-stone-100 px-3 py-2 dark:bg-stone-950">
            <div>{label}</div>
            <div className="mt-1 truncate text-stone-900 dark:text-stone-100">{value}</div>
        </div>
    );
}

function createBlankWorkflow(config: AiConfig, mode: WorkflowMode = "single_image"): CreativeWorkflow {
    const now = Date.now();
    const series = mode === "multi_image_series";
    return normalizeWorkflow({
        id: nanoid(),
        scope: "private",
        editable: true,
        name: series ? "多图系列生成" : "",
        category: series ? "多图创作" : "",
        description: series ? "根据主题生成一组连贯图片提示词，审核后批量生成图片。" : "",
        mode,
        variables: series ? [createVariable("topic", "主题", "textarea"), createVariable("style", "统一风格"), createVariable("platform", "发布平台")] : [createVariable("product_name", "产品名称"), createVariable("selling_points", "产品卖点", "textarea")],
        config: { ...createWorkflowConfig(config), ...(series ? { count: "1", promptTemplate: "围绕 {{topic}} 生成一组适合 {{platform}} 发布的连贯配图。\n统一风格：{{style}}\n要求：主题一致、画面重点各不相同、适合连续发布。" } : {}) },
        seriesConfig: createWorkflowSeriesConfig(config),
        createdAt: now,
        updatedAt: now,
    });
}

function createStarterWorkflows(config: AiConfig) {
    return [createStarterWorkflow(config), createStarterSeriesWorkflow(config)];
}

function createStarterWorkflow(config: AiConfig): CreativeWorkflow {
    const now = Date.now();
    return normalizeWorkflow({
        id: nanoid(),
        scope: "public",
        editable: true,
        name: "电商海报生成",
        category: "电商海报",
        description: "固定海报构图、商业摄影质感和营销文案结构，只替换产品与卖点。",
        mode: "single_image",
        variables: [createVariable("product_name", "产品名称"), createVariable("selling_points", "核心卖点", "textarea"), createVariable("campaign", "活动信息")],
        config: {
            ...createWorkflowConfig(config),
            promptTemplate: "为 {{product_name}} 生成一张高端电商海报。\n核心卖点：{{selling_points}}\n活动信息：{{campaign}}\n要求：主体清晰、构图高级、商品有强烈质感，画面适合社交媒体和电商首图。",
        },
        seriesConfig: createWorkflowSeriesConfig(config),
        createdAt: now,
        updatedAt: now,
    });
}

function createStarterSeriesWorkflow(config: AiConfig): CreativeWorkflow {
    const now = Date.now();
    return normalizeWorkflow({
        id: nanoid(),
        scope: "public",
        editable: true,
        name: "小红书文章配图组",
        category: "多图创作",
        description: "根据文章主题和内容生成多张风格统一的封面、步骤、要点和总结配图。",
        mode: "multi_image_series",
        variables: [createVariable("article_topic", "文章主题"), createVariable("article_content", "文章内容", "textarea"), createVariable("visual_style", "视觉风格")],
        config: {
            ...createWorkflowConfig(config),
            count: "1",
            promptTemplate: "为小红书/公众号文章《{{article_topic}}》生成系列配图。\n文章内容：{{article_content}}\n视觉风格：{{visual_style}}\n要求：画面适合移动端阅读，主题连贯，每张图表达一个清晰信息点。",
        },
        seriesConfig: {
            ...createWorkflowSeriesConfig(config),
            targetCount: "6",
            promptInstruction: "拆成封面图、问题/痛点图、核心步骤图、细节说明图、对比/案例图和总结图；每张图都需要独立完整的图片提示词。",
            concurrency: "3",
        },
        createdAt: now,
        updatedAt: now,
    });
}

function createWorkflowConfig(config: AiConfig): WorkflowGenerationConfig {
    return {
        model: config.model || defaultConfig.model,
        imageModel: config.imageModel || config.model || defaultConfig.imageModel,
        imageChannelId: config.imageChannelId || "",
        quality: config.quality || defaultConfig.quality,
        size: config.size || defaultConfig.size,
        count: config.count || "1",
        apiMode: config.apiMode || "images",
        timeout: config.timeout || "600",
        streamImages: config.streamImages || "",
        streamPartialImages: config.streamPartialImages || "1",
        responseFormatB64Json: config.responseFormatB64Json || "",
        codexCli: config.codexCli || "",
        systemPrompt: config.systemPrompts.workflow || config.systemPrompt || "",
        promptTemplate: "",
        negativePrompt: "",
    };
}

function createWorkflowSeriesConfig(config: AiConfig): WorkflowSeriesConfig {
    return {
        targetCount: "4",
        promptModel: config.textModel || config.model || defaultConfig.textModel,
        promptChannelId: config.textChannelId || "",
        promptInstruction: "围绕同一主题拆分成封面图、核心信息图、场景图和总结图；每张图需要画面重点不同但视觉风格一致。",
        reviewRequired: true,
        concurrency: "3",
    };
}

function describeModelSelection(config: AiConfig, modelName: string, channelId: string) {
    const selectedModel = modelName || "未选择模型";
    if (config.channelMode === "local") {
        const channel = localChannelForActiveModel({ ...config, model: selectedModel, activeChannelId: channelId });
        return { channelName: channel?.name || "本地直连", modelName: selectedModel };
    }
    const channel =
        config.publicChannels.find((item) => item.id === channelId && item.models?.includes(selectedModel)) ||
        config.publicChannels.find((item) => item.models?.includes(selectedModel)) ||
        config.publicChannels.find((item) => item.id === channelId) ||
        config.publicChannels[0];
    return { channelName: channel?.name || "云端渠道", modelName: selectedModel };
}

function createVariable(key = "", label = "", type: WorkflowVariableType = "text"): WorkflowVariable {
    return normalizeVariable({ id: nanoid(), key, label, type, required: true, defaultValue: "", options: [] });
}

function normalizeAgentDraft(draft: Partial<CreativeWorkflow>, config: AiConfig, scope: "private" | "public"): CreativeWorkflow {
    const now = Date.now();
    return normalizeWorkflow({
        id: nanoid(),
        scope: draft.scope === "public" ? "public" : scope,
        editable: true,
        name: draft.name || "AI 创建工作流",
        category: draft.category || "",
        description: draft.description || "",
        mode: draft.mode === "multi_image_series" ? "multi_image_series" : "single_image",
        variables: (draft.variables || []).map((variable) => ({ ...createVariable(), ...variable, id: variable.id || nanoid() })),
        config: { ...createWorkflowConfig(config), ...(draft.config || {}) },
        seriesConfig: { ...createWorkflowSeriesConfig(config), ...(draft.seriesConfig || {}) },
        createdAt: now,
        updatedAt: now,
    });
}

function normalizeVariable(variable: WorkflowVariable): WorkflowVariable {
    const key = variable.key.replace(/[^\w.-]/g, "_");
    return { ...variable, key, label: variable.label || key, defaultValue: variable.defaultValue == null ? "" : String(variable.defaultValue), options: Array.isArray(variable.options) ? variable.options : parseVariableOptions(String(variable.options || "")) };
}

function normalizeWorkflow(workflow: CreativeWorkflow): CreativeWorkflow {
    return {
        ...workflow,
        scope: workflow.scope === "public" ? "public" : "private",
        editable: workflow.editable !== false,
        mode: workflow.mode === "multi_image_series" ? "multi_image_series" : "single_image",
        variables: (workflow.variables || []).map(normalizeVariable),
        config: { ...createWorkflowConfig(defaultConfig), ...(workflow.config || {}) },
        seriesConfig: { ...createWorkflowSeriesConfig(defaultConfig), ...(workflow.seriesConfig || {}) },
        createdAt: workflow.createdAt || Date.now(),
        updatedAt: workflow.updatedAt || Date.now(),
    };
}

function createDefaultInputValues(workflow: CreativeWorkflow) {
    return Object.fromEntries(workflow.variables.map((variable) => [variable.key, variable.defaultValue || (variable.type === "boolean" ? "false" : "")]));
}

function renderPromptTemplate(template: string, values: Record<string, string>) {
    return template.replace(/{{\s*([\w.-]+)\s*}}/g, (_match, key: string) => values[key] || "");
}

function renderWorkflowPrompt(workflow: CreativeWorkflow, values: Record<string, string>) {
    const formattedValues = Object.fromEntries(workflow.variables.map((variable) => [variable.key, formatWorkflowVariableValue(variable, values[variable.key])]));
    const prompt = renderPromptTemplate(workflow.config.promptTemplate, formattedValues).trim();
    const negativePrompt = workflow.config.negativePrompt.trim();
    return negativePrompt ? `${prompt}\n\n避免：${negativePrompt}` : prompt;
}

/**
 * 批量变量注入：把填了多值（用 `|` 分隔）的变量做笛卡尔积展开。
 * 例：产品名="头饰A|头饰B", 佩戴位="头顶|侧边" -> 4 组组合
 * 返回 null 表示没有多值（单组），返回数组表示 N 组 inputValues。
 */
function countBatchCombinations(workflow: CreativeWorkflow, values: Record<string, string>): number {
    let total = 1;
    for (const variable of workflow.variables) {
        if (variable.type === "boolean") continue;
        const raw = String(values[variable.key] ?? variable.defaultValue ?? "");
        if (!raw.includes("|")) continue;
        const options = raw.split("|").map((item) => item.trim()).filter(Boolean);
        if (options.length > 1) {
            total *= options.length;
            // 只用于上限拦截与界面提示，超过 99 万后无需继续精确累乘。
            if (total > 999999) return total;
        }
    }
    return total;
}

function expandBatchCombinations(workflow: CreativeWorkflow, values: Record<string, string>): Record<string, string>[] | null {
    const multiVars: { key: string; options: string[] }[] = [];
    for (const variable of workflow.variables) {
        if (variable.type === "boolean") continue;
        const raw = String(values[variable.key] ?? variable.defaultValue ?? "");
        if (!raw.includes("|")) continue;
        const options = raw.split("|").map((item) => item.trim()).filter(Boolean);
        if (options.length > 1) multiVars.push({ key: variable.key, options });
    }
    if (!multiVars.length) return null;

    // 笛卡尔积
    let combinations: Record<string, string>[] = [{ ...values }];
    for (const { key, options } of multiVars) {
        const next: Record<string, string>[] = [];
        for (const combo of combinations) {
            for (const option of options) {
                next.push({ ...combo, [key]: option });
                // 兜底保护：任何调用方都不应把这个函数变成无上限笛卡尔积（上限检查在 runWorkflow 中先做）。
                if (next.length > WORKFLOW_MAX_ACTION_TASKS) return next;
            }
        }
        combinations = next;
    }
    return combinations;
}

function formatWorkflowVariableValue(variable: WorkflowVariable, value: string | undefined) {
    const raw = value ?? variable.defaultValue ?? "";
    if (variable.type !== "boolean") return raw;
    return raw === "true" ? "开启" : "关闭";
}

function parseVariableOptions(text: string) {
    return text
        .split(/[\/\n]/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function buildSeriesPromptDraftRequest(workflow: CreativeWorkflow, basePrompt: string, count: number, values: Record<string, string>) {
    const variables = Object.entries(values)
        .filter(([, value]) => String(value).trim())
        .map(([key, value]) => `- ${key}: ${value}`)
        .join("\n");
    return [
        "你是多图创作策划助手。请基于工作流信息，为同一主题生成一组互相连贯但画面重点不同的图片生成提示词。",
        "必须只返回 JSON，不要 Markdown。JSON 结构为：{\"items\":[{\"title\":\"第1张标题\",\"prompt\":\"完整图片提示词\"}]}。",
        `目标张数：${count}`,
        `工作流名称：${workflow.name}`,
        `工作流分类：${workflow.category || "未分类"}`,
        `工作流描述：${workflow.description || "无"}`,
        workflow.seriesConfig.promptInstruction ? `系列拆分规则：${workflow.seriesConfig.promptInstruction}` : "",
        variables ? `用户输入变量：\n${variables}` : "",
        `基础提示词：\n${basePrompt}`,
        "要求：每条 prompt 必须可以独立用于图片生成；保持统一主题、统一风格和连续叙事；避免重复构图；不要包含解释文字。",
    ]
        .filter(Boolean)
        .join("\n\n");
}

function parseSeriesPromptDrafts(content: string, count: number, fallbackPrompt: string): SeriesPromptDraft[] {
    const jsonText = extractJSONText(content);
    if (jsonText) {
        try {
            const payload = JSON.parse(jsonText) as { items?: Array<{ title?: string; prompt?: string }> } | Array<{ title?: string; prompt?: string }>;
            const items = Array.isArray(payload) ? payload : payload.items || [];
            const drafts = items
                .map((item, index) => ({ id: nanoid(), title: item.title?.trim() || `第 ${index + 1} 张`, prompt: item.prompt?.trim() || "", status: "draft" as const }))
                .filter((item) => item.prompt);
            if (drafts.length) return drafts.slice(0, count);
        } catch {
            // Fall back to line parsing below.
        }
    }
    const lines = content
        .split(/\n+/)
        .map((line) => line.replace(/^[-*\d.、\s]+/, "").trim())
        .filter(Boolean)
        .slice(0, count);
    if (lines.length) {
        return lines.map((line, index) => ({ id: nanoid(), title: `第 ${index + 1} 张`, prompt: line, status: "draft" as const }));
    }
    return Array.from({ length: count }, (_, index) => ({ id: nanoid(), title: `第 ${index + 1} 张`, prompt: `${fallbackPrompt}\n\n系列图片：第 ${index + 1} 张，画面重点与其他图片保持差异。`, status: "draft" as const }));
}

function extractJSONText(content: string) {
    const trimmed = content.trim().replace(/^```json/i, "").replace(/^```/, "").replace(/```$/, "").trim();
    const objectStart = trimmed.indexOf("{");
    const objectEnd = trimmed.lastIndexOf("}");
    if (objectStart >= 0 && objectEnd > objectStart) return trimmed.slice(objectStart, objectEnd + 1);
    const arrayStart = trimmed.indexOf("[");
    const arrayEnd = trimmed.lastIndexOf("]");
    if (arrayStart >= 0 && arrayEnd > arrayStart) return trimmed.slice(arrayStart, arrayEnd + 1);
    return "";
}

function seriesDraftStorageKey(scope: string, workflowId: string) {
    return `${SERIES_DRAFT_STORE_PREFIX}${scope}:${workflowId}`;
}

function normalizeSeriesDraft(draft: SeriesPromptDraft): SeriesPromptDraft {
    const status = draft.taskId ? draft.status || "draft" : draft.status === "running" || draft.status === "queued" ? "draft" : draft.status || "draft";
    return {
        id: draft.id || nanoid(),
        title: draft.title || "未命名",
        prompt: draft.prompt || "",
        status,
        error: draft.error,
        resultIds: Array.isArray(draft.resultIds) ? draft.resultIds : [],
        taskId: draft.taskId,
    };
}

function inferVariableOptions(variable: WorkflowVariable) {
    return parseVariableOptions([variable.defaultValue, variable.placeholder, variable.options.join("/")].filter(Boolean).join("/"));
}

function workflowToRecord(workflow: CreativeWorkflow): CreativeWorkflowRecord<CreativeWorkflow> {
    return {
        id: workflow.id,
        ownerUserId: workflow.ownerUserId,
        scope: workflow.scope === "public" ? "public" : "private",
        name: workflow.name,
        category: workflow.category,
        description: workflow.description,
        data: workflow,
        createdAt: new Date(workflow.createdAt).toISOString(),
        updatedAt: new Date(workflow.updatedAt).toISOString(),
        lastRunAt: workflow.lastRunAt ? new Date(workflow.lastRunAt).toISOString() : undefined,
        editable: workflow.editable !== false,
    };
}

function recordToWorkflow(record: CreativeWorkflowRecord<CreativeWorkflow>): CreativeWorkflow {
    const data = record.data || ({} as CreativeWorkflow);
    return normalizeWorkflow({
        ...data,
        id: record.id || data.id,
        ownerUserId: record.ownerUserId,
        scope: record.scope === "public" ? "public" : "private",
        editable: record.editable,
        name: record.name || data.name || "",
        category: record.category || data.category || "",
        description: record.description || data.description || "",
        createdAt: record.createdAt ? Date.parse(record.createdAt) : data.createdAt,
        updatedAt: record.updatedAt ? Date.parse(record.updatedAt) : data.updatedAt,
        lastRunAt: record.lastRunAt ? Date.parse(record.lastRunAt) : data.lastRunAt,
    });
}

function buildWorkflowSingleDedupeKey(workflowId: string, inputSnapshot: Record<string, string>, count: number, outputProjectId: string | null | undefined) {
    return `single:${workflowId}:${JSON.stringify(inputSnapshot)}:${count}:${outputProjectId || "workflow"}`;
}

function resolveWorkflowRuntime(workflow: CreativeWorkflow, baseConfig: AiConfig) {
    const workflowModel = workflow.config.imageModel || workflow.config.model;
    const fallbackModel = baseConfig.imageModel || baseConfig.model;
    const fallbackChannelId = resolveWorkflowImageChannelId(baseConfig, fallbackModel, baseConfig.imageChannelId, baseConfig.activeChannelId);
    if (!workflowModel) return { model: fallbackModel, apiMode: baseConfig.apiMode, channelId: fallbackChannelId };
    if (baseConfig.channelMode === "remote" && workflowModel !== fallbackModel && (!baseConfig.models.length || !baseConfig.models.includes(workflowModel))) {
        return { model: fallbackModel, apiMode: baseConfig.apiMode, channelId: fallbackChannelId };
    }
    return { model: workflowModel, apiMode: workflow.config.apiMode || baseConfig.apiMode, channelId: resolveWorkflowImageChannelId(baseConfig, workflowModel, workflow.config.imageChannelId, baseConfig.imageChannelId, baseConfig.activeChannelId) };
}

function resolveWorkflowImageChannelId(config: AiConfig, model: string, ...preferredIds: Array<string | undefined>) {
    const channels = config.channelMode === "remote"
        ? config.publicChannels.map((channel) => ({ id: channel.id || "", models: channel.models || [] }))
        : normalizeLocalChannels(config).map((channel) => ({ id: channel.id, models: channel.models }));
    for (const id of preferredIds) {
        const channelId = (id || "").trim();
        if (channelId && channels.some((channel) => channel.id === channelId && channel.models.includes(model))) return channelId;
    }
    return channels.find((channel) => channel.models.includes(model))?.id || "";
}

function buildRunConfig(baseConfig: AiConfig, workflowConfig: WorkflowGenerationConfig, runtime: { model: string; apiMode: AiConfig["apiMode"]; channelId: string }): AiConfig {
    return {
        ...baseConfig,
        ...workflowConfig,
        model: runtime.model,
        imageModel: runtime.model,
        imageChannelId: runtime.channelId,
        activeChannelId: runtime.channelId,
        apiMode: runtime.apiMode,
        systemPrompt: workflowConfig.systemPrompt || baseConfig.systemPrompts.workflow || baseConfig.systemPrompt,
        count: workflowConfig.count || "1",
    };
}

function isDisposableReferenceFile(reference: ReferenceImage) {
    const item = reference as ReferenceImage & { temporary?: boolean; source?: string };
    return item.temporary === true || item.source === "upload" || item.source === "clipboard";
}

function referenceUsedByWorkflowTask(reference: ReferenceImage, tasks: WorkflowTask[]) {
    if (!reference.storageKey) return false;
    return tasks.some((task) => task.references.some((item) => item.storageKey === reference.storageKey));
}

function formatDate(value: number) {
    return new Date(value).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}






