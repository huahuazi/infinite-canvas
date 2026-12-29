import axios from "axios";

import { dataUrlToFile, readFileAsDataUrl } from "@/lib/image-utils";
import { compressImageFileForUpload } from "@/lib/image-compress";
import { isMiniMaxH3Config, normalizeMiniMaxH3Duration, normalizeMiniMaxH3Ratio, normalizeMiniMaxH3Resolution } from "@/lib/minimax-video";
import { dataUrlToGeminiInlineData, geminiActionUrl, geminiDirectHeaders, geminiErrorMessage, geminiOperationUrl, isGeminiConfig, isGeminiVideoModel } from "@/lib/gemini";
import { isGeminiVeo31Model, normalizeGeminiVideoDuration, normalizeGeminiVideoRatio, normalizeGeminiVideoResolution } from "@/lib/gemini-video";
import { ARK_VIDEO_TASK_PATH, FLATKEY_VIDEO_PATH, SEEDANCE_REFERENCE_LIMITS, boolConfig, isAnmiaoChannel, isArkBaseUrl, isFlatkeyBaseUrl, isSeedanceVideoConfig, isSeedanceVideoModel, normalizeArkBaseUrl, normalizeFlatkeyBaseUrl, normalizeSeedanceDuration, normalizeSeedanceRatio, normalizeSeedanceResolution } from "@/lib/seedance-video";
import { isA6APIBaseUrl, isDepthVideoModelName, isWaveSpeedBaseUrl } from "@/lib/model-channel";
import { normalizeA6APIVideoSeconds } from "@/lib/a6api-video";
import { isKIEGrokVideoModel, isKIEKlingV3Config, kieKlingOmniVariant } from "@/components/video-settings-panel";
import { isAgnesVideoV25Model, isCogVideoX3Model, modelKey, normalizeCogVideoX3Duration, supportsVideoAudioGeneration } from "@/lib/video-model-capabilities";
import { resolveMediaUrl, uploadMediaFile, uploadRemoteMediaToServer } from "@/services/file-storage";
import { imageToDataUrl, resolveImageUrl } from "@/services/image-storage";
import { activeChannelForConfig, buildApiUrl, channelIdForActiveModel, channelProtocolForConfig, directAIProviderForConfig, localChannelForActiveModel, type AiConfig, type VideoElementReference } from "@/stores/use-config-store";
import { useMediaMirrorStore } from "@/stores/use-media-mirror-store";
import { authFetch } from "@/services/http-runner";
import { useUserStore } from "@/stores/use-user-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

export type VideoResponse = { id: string; task_id?: string; video_id?: string; source_id?: string; sourceId?: string; channelId?: string; userChannelId?: string; channelName?: string; channel_id?: string; user_channel_id?: string; channel_name?: string; status?: string; video_url?: string; url?: string; storageKey?: string; progress?: number; error?: { message?: string }; size?: string; seconds?: string; model?: string; created_at?: string | number; createdAt?: string | number; started_at?: string | number; startedAt?: string | number; request_body?: string };
type ApiVideoEnvelope = { code: number; data?: VideoResponse | VideoResponse[] | null; msg?: string; message?: string };
type ApiVideoResponse = VideoResponse | ApiVideoEnvelope;
export type VideoGenerationResult = { id: string; url: string; durationMs: number; width: number; height: number; bytes: number; mimeType: string; task: VideoResponse };
export type CreatedVideoGenerationTask = { task: VideoResponse; pollId: string; startedAt: number; requestBody: unknown };
export type VideoProgressHandler = (progress: number, task: VideoResponse) => void;
export type VideoTaskCreateOptions = { clientTaskId?: string; source?: "video-workbench" | "canvas"; sourceId?: string };
export const VIDEO_POLL_INTERVAL_MS = 5000;

export class VideoRequestError extends Error {
    detail?: string;

    constructor(message: string, detail?: unknown) {
        super(message);
        this.name = "VideoRequestError";
        this.detail = formatErrorDetail(detail);
    }
}

function usesAccountProxy(config: AiConfig) {
    const token = useUserStore.getState().token;
    return config.channelMode === "remote" || (config.channelMode === "local" && Boolean(token));
}

function aiApiUrl(config: AiConfig, path: string) {
    if (usesAccountProxy(config)) return `/api/v1${path}`;
    const channel = localChannelForActiveModel(config);
    return buildApiUrl(channel?.baseUrl || config.baseUrl, path);
}

// 火山方舟（标准 OpenAPI /api/v3 与 Agent Plan /api/plan/v3）走同一套 Ark 协议：
// JSON body + content[] 结构 + 任务式轮询。KIE / APIMart / grok2api 等中转通道上的
// seedance 模型有自己的协议，必须排除，否则会走错格式。
function isArkSeedanceVideoRequest(config: AiConfig, model: string) {
    const protocol = channelProtocolForConfig(config);
    if (protocol === "kie" || protocol === "apimart" || protocol === "grok2api") return false;
    // A6API 是标准 OpenAI 视频协议（/v1/videos），即使挂的是 seedance 模型，
    // 也不能被下面的模型名判定带进 /contents/generations/tasks。
    if (protocol === "a6api") return false;
    // 深度视频渠道是各自独立的协议。WaveSpeed 的地址天然带 /api/v3，
    // 不排除会被下面的 isArkBaseUrl 判定抢走，请求打到 /contents/generations/tasks 必 404。
    if (protocol === "wavespeed") return false;
    if (isDepthVideoRequest(config)) return false;
    // 后台渠道显式选择「火山方舟（Ark）」或「灵智」协议时直接判定，不必再猜接口地址。
    // 灵智是 Ark 的一种方言，任务路径同样是 /contents/generations/tasks。
    if (protocol === "ark" || protocol === "anmiao") return true;
    const channel = activeChannelForConfig(config);
    const baseUrl = channel?.baseUrl || config.baseUrl || "";
    // Flatkey 的视频任务协议与 Ark 同构（content[] 请求体 + 任务式轮询），复用 Ark 的请求体与响应解析；
    // 只有任务路径不同，由 flatkeyVideoApiUrl 单独处理。
    if (protocol === "flatkey" || isFlatkeyBaseUrl(baseUrl)) return true;
    // 渠道地址明确指向火山方舟（官方域名或 /api/v3、/api/plan/v3）时走 Ark 原生协议。
    if (isArkBaseUrl(baseUrl)) return true;
    // 云端渠道在前端拿不到渠道地址，此时退回按模型名判断：seedance 一定属于火山方舟。
    // 有明确地址的第三方中转站不会被这里命中，保持原有 /videos 行为。
    return !baseUrl && isSeedanceVideoModel(model);
}

function arkChannelBaseUrl(config: AiConfig) {
    const channel = activeChannelForConfig(config);
    return normalizeArkBaseUrl(channel?.baseUrl || config.baseUrl || "");
}

function arkVideoApiUrl(config: AiConfig, taskId: string) {
    if (usesAccountProxy(config)) return taskId ? `/api/v1/videos/${encodeURIComponent(taskId)}` : "/api/v1/videos";
    const baseUrl = arkChannelBaseUrl(config);
    if (!baseUrl) throw new VideoRequestError("火山方舟渠道地址不能为空");
    return `${baseUrl}${ARK_VIDEO_TASK_PATH}${taskId ? `/${encodeURIComponent(taskId)}` : ""}`;
}

// Flatkey（router.flatkey.ai）复用 Ark 的请求体与解析，但接口是标准的 /v1/videos：
// 文档里的 /v1/generation/tasks 只对部分通道类型开放，seedance 系列会被上游拒绝。
function isFlatkeyVideoRequest(config: AiConfig) {
    if (channelProtocolForConfig(config) === "flatkey") return true;
    const channel = activeChannelForConfig(config);
    return isFlatkeyBaseUrl(channel?.baseUrl || config.baseUrl || "");
}

function flatkeyVideoApiUrl(config: AiConfig, taskId: string) {
    if (usesAccountProxy(config)) return taskId ? `/api/v1/videos/${encodeURIComponent(taskId)}` : "/api/v1/videos";
    const channel = activeChannelForConfig(config);
    const baseUrl = normalizeFlatkeyBaseUrl(channel?.baseUrl || config.baseUrl || "");
    if (!baseUrl) throw new VideoRequestError("Flatkey 渠道地址不能为空");
    return `${baseUrl}${FLATKEY_VIDEO_PATH}${taskId ? `/${encodeURIComponent(taskId)}` : ""}`;
}

// A6API（api.a6api.vip）走标准 OpenAI 视频协议：POST /v1/videos、GET /v1/videos/{id}、
// 完成后 GET /v1/videos/{id}/content 取片。与 Flatkey 的区别是请求体是 JSON（不是 Ark 的 content[]），
// 所以必须单独构造和解析，不能复用 Ark 分支。
function isA6APIVideoRequest(config: AiConfig) {
    const protocol = channelProtocolForConfig(config);
    if (protocol === "a6api") return true;
    // 显式选了别的协议时不要被地址反向覆盖。
    if (protocol) return false;
    const channel = activeChannelForConfig(config);
    return isA6APIBaseUrl(channel?.baseUrl || config.baseUrl || "");
}

// 深度视频（WaveSpeedAI / Hugging Face Space）。
// 跑的是真实单目深度估计（Video Depth Anything），不是让视频模型「照着提示词画深度图」，
// 因此请求体、参数与轮询都独立于普通视频生成。
//
// 为什么强制走服务端代理（重要，别再误以为是跨域）：
//   1. 密钥不能落浏览器。直连必须把 access key / hf token 交给前端，
//      local 模式下明文存在 localStorage，一次 XSS 就漏光，且无法按用户回收。
//   2. Hugging Face 是「上传 → 取 event_id → 监听 SSE」三步，产物还是 Space 的临时文件，
//      必须由后端转存到 data/reference-media，否则 Space 一重启画面就 404。
//   3. 日志、算力点、错误归一化统一收口在后端。
// 实测两家的 CORS 都是放行的（WaveSpeed 返回 access-control-allow-origin: *，
// HF Space 会回显 Origin），所以这纯粹是密钥与产物管理的架构选择，不是浏览器限制。
export function isDepthVideoRequest(config: AiConfig) {
    const protocol = channelProtocolForConfig(config);
    if (protocol === "wavespeed") return true;
    // 显式选了别的协议时不要被地址反向覆盖（与后端的判定顺序保持一致）。
    if (protocol) return false;
    const channel = activeChannelForConfig(config);
    const baseUrl = channel?.baseUrl || config.baseUrl || "";
    return isWaveSpeedBaseUrl(baseUrl);
}

// 深度视频请求体：WaveSpeed 只认 video 一个字段，多发会被忽略甚至报错。
async function createDepthVideoRequestBody(config: AiConfig, model: string, input: Required<VideoReferenceInput>): Promise<Record<string, unknown>> {
    const source = input.videoReferences[0];
    if (!source) throw new VideoRequestError("深度视频需要先挂一个视频素材：深度是从已有画面估计空间结构，不能凭空生成");
    const channel = activeChannelForConfig(config);
    const body: Record<string, unknown> = {
        model: upstreamModelNameForChannel(channel, model),
        // WaveSpeed 只接受可访问的视频地址，不接受本地文件或 base64。
        video: await arkReferenceVideoUrl(source),
    };
    return body;
}

function aiVideoPollUrl(config: AiConfig, model: string, id: string) {
    // 深度视频没有各自的 REST 查询接口，统一由后端按渠道分发。
    if (isDepthVideoRequest(config)) return `/api/v1/videos/${encodeURIComponent(id)}`;
    if (!usesAccountProxy(config) && isGeminiConfig(config, model)) {
        const channel = activeChannelForConfig(config);
        return geminiOperationUrl(channel?.baseUrl || config.baseUrl, id);
    }
    if (!usesAccountProxy(config) && isMiniMaxH3Config(config, model)) {
        return miniMaxApiUrl(config, `/v2/query/video_generation/${encodeURIComponent(id)}`);
    }
    if (isFlatkeyVideoRequest(config)) {
        return flatkeyVideoApiUrl(config, id);
    }
    if (isArkSeedanceVideoRequest(config, model)) {
        return arkVideoApiUrl(config, id);
    }
    if (!usesAccountProxy(config) && isCogVideoX3Model(model)) {
        return aiApiUrl(config, `/async-result/${encodeURIComponent(id)}`);
    }
    if (!isAgnesVideoModel(model) || !id.startsWith("video_")) {
        return aiApiUrl(config, `/videos/${encodeURIComponent(id)}`);
    }
    if (usesAccountProxy(config)) {
        return `/api/v1/videos/${encodeURIComponent(id)}`;
    }
    const channel = activeChannelForConfig(config);
    const baseUrl = agnesBaseUrl(channel?.baseUrl || config.baseUrl);
    return `${baseUrl}/agnesapi?video_id=${encodeURIComponent(id)}&model_name=${encodeURIComponent(model)}`;
}

function miniMaxApiUrl(config: AiConfig, path: string) {
    const channel = activeChannelForConfig(config);
    return `${(channel?.baseUrl || config.baseUrl).trim().replace(/\/+$/, "")}${path}`;
}

function agnesBaseUrl(baseUrl: string) {
    const normalized = baseUrl.trim().replace(/\/+$/, "");
    return normalized.toLowerCase().endsWith("/v1") ? normalized.slice(0, -3).replace(/\/+$/, "") : normalized;
}

function aiHeaders(config: AiConfig) {
    const token = useUserStore.getState().token;
    if (config.channelMode === "remote" && !token) throw new Error("请先登录后再使用云端渠道");
    if (config.channelMode === "remote") return { Authorization: `Bearer ${token}`, ...(channelIdForActiveModel(config) ? { "X-Model-Channel-ID": channelIdForActiveModel(config) } : {}) };
    if (token) return { Authorization: `Bearer ${token}`, ...(channelIdForActiveModel(config) ? { "X-User-Model-Channel-ID": channelIdForActiveModel(config) } : {}) };
    if (isGeminiConfig(config)) return geminiDirectHeaders(config);
    return { Authorization: `Bearer ${localChannelForActiveModel(config)?.apiKey || config.apiKey}` };
}

function refreshRemoteUser(config: AiConfig) {
    if (usesAccountProxy(config)) void useUserStore.getState().hydrateUser();
}

export type VideoReferenceInput = {
    references?: ReferenceImage[];
    videoReferences?: ReferenceVideo[];
    audioReferences?: ReferenceAudio[];
    firstFrame?: ReferenceImage | null;
    lastFrame?: ReferenceImage | null;
};

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] | VideoReferenceInput = [], videoReferencesOrProgress?: ReferenceVideo[] | ((progress: number) => void), audioReferences: ReferenceAudio[] = []) {
    const legacyVideoReferences = Array.isArray(videoReferencesOrProgress) ? videoReferencesOrProgress : undefined;
    const onProgress = typeof videoReferencesOrProgress === "function" ? videoReferencesOrProgress : undefined;
    const input = legacyVideoReferences ? { references: Array.isArray(references) ? references : references.references || [], videoReferences: legacyVideoReferences, audioReferences } : references;
    const created = await createVideoGenerationTask(config, prompt, input, onProgress ? (progress) => onProgress(progress) : undefined);
    return pollCreatedVideoGenerationTask(config, created.task, { startedAt: created.startedAt, requestBody: created.requestBody, onProgress: onProgress ? (progress) => onProgress(progress) : undefined });
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] | VideoReferenceInput = [], onProgress?: VideoProgressHandler, options?: string | VideoTaskCreateOptions): Promise<CreatedVideoGenerationTask> {
    const model = config.model || config.videoModel;
    const systemPrompt = (config.systemPrompts.video || config.systemPrompt).trim();
    const body = await createVideoRequestBody(config, model, systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt, normalizeVideoReferenceInput(references));
    const startedAt = Date.now();
    try {
        const createOptions = normalizeVideoTaskCreateOptions(options);
        const accountProxy = usesAccountProxy(config);
        const headers = { ...aiHeaders(config), ...(accountProxy && createOptions.clientTaskId ? { "X-Client-Video-Task-ID": createOptions.clientTaskId } : {}), ...(accountProxy && createOptions.source ? { "X-Video-Task-Source": createOptions.source } : {}), ...(accountProxy && createOptions.sourceId ? { "X-Video-Task-Source-ID": createOptions.sourceId } : {}) };
        const directProvider = !accountProxy ? directAIProviderForConfig(config) : null;
        const channel = localChannelForActiveModel(config);
        // 深度视频两家都只能走服务端代理：密钥不能下发到浏览器，
        // Hugging Face 还要先 multipart 上传再监听 SSE。
        if (isDepthVideoRequest(config) && !accountProxy) {
            throw new VideoRequestError("深度视频必须通过服务端调用：渠道密钥不能放在浏览器里，且任务需要后端转存产物。请登录后使用云端渠道。");
        }
        const createUrl = isDepthVideoRequest(config)
            ? "/api/v1/videos"
            : !accountProxy && isGeminiConfig(config, model)
            ? geminiActionUrl(channel?.baseUrl || config.baseUrl, model, "predictLongRunning")
            : !accountProxy && isMiniMaxH3Config(config, model)
                ? miniMaxApiUrl(config, "/v2/video_generation")
                : isFlatkeyVideoRequest(config)
                    ? flatkeyVideoApiUrl(config, "")
                    : isArkSeedanceVideoRequest(config, model)
                        ? arkVideoApiUrl(config, "")
                        : aiApiUrl(config, !accountProxy && (isGrok2APIVideoConfig(config, model) || isCogVideoX3Model(model)) ? "/videos/generations" : "/videos");
        const requestBody = !accountProxy && isGeminiConfig(config, model) ? withoutVideoModel(body) : body;
        const created = directProvider
            ? await (await import("@/services/api/direct-ai")).createDirectVideoTask(config, directProvider, body)
            : unwrapVideoResponseForConfig(config, model, (await axios.post<ApiVideoResponse>(createUrl, requestBody, { headers })).data);
        if (!created.id && !created.video_id) throw new Error("视频接口没有返回任务 ID");
        if (typeof created.progress === "number") onProgress?.(created.progress, created);
        return { task: created, pollId: videoPollId(model, created), startedAt, requestBody: body };
    } catch (error) {
        const { message, detail } = readAxiosError(error, "视频生成失败");
        void writeVideoAICallLog(config, model, "/videos", "POST", startedAt, axios.isAxiosError(error) ? error.response?.status || 0 : 0, stringifyLogPayload(summarizeVideoRequestBody(body)), stringifyLogPayload(detail), message);
        throw new VideoRequestError(message, detail);
    }
}

function normalizeVideoTaskCreateOptions(options?: string | VideoTaskCreateOptions): VideoTaskCreateOptions {
    return typeof options === "string" ? { clientTaskId: options } : options || {};
}

export async function pollCreatedVideoGenerationTask(config: AiConfig, task: VideoResponse, { startedAt = Date.now(), requestBody, initialDelayMs = 0, onProgress, onPoll }: { startedAt?: number; requestBody?: unknown; initialDelayMs?: number; onProgress?: VideoProgressHandler; onPoll?: (task: VideoResponse) => void } = {}) {
    const model = config.model || config.videoModel;
    const pollId = videoPollId(model, task);
    if (!pollId) throw new VideoRequestError("视频接口没有返回任务 ID", task);
    const directProvider = !usesAccountProxy(config) ? directAIProviderForConfig(config) : null;
    const directPoll = directProvider ? (await import("@/services/api/direct-ai")).pollDirectVideoTask : null;
    const pollOnce = directProvider && directPoll
        ? () => directPoll(config, directProvider, pollId)
        : async () => unwrapVideoResponseForConfig(config, model, (await axios.get<ApiVideoResponse>(aiVideoPollUrl(config, model, pollId), { headers: aiHeaders(config), params: usesAccountProxy(config) ? { model } : undefined })).data);
    let completed: VideoResponse | null = null;
    try {
        if (initialDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, initialDelayMs));
        for (; ;) {
            const video = await cacheProtectedArkVideo(config, model, await cacheProtectedGeminiVideo(config, model, await cacheA6APIVideo(config, model, await pollOnce())));
            onPoll?.(video);
            if (isFailedVideoStatus(video.status)) throw new VideoRequestError(video.error?.message || "视频生成失败", video);
            if (typeof video.progress === "number") onProgress?.(video.progress, video);
            if (isCompletedVideoStatus(video.status) || video.video_url || video.url) {
                completed = video;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, VIDEO_POLL_INTERVAL_MS));
        }
        const videoUrl = completed?.video_url || completed?.url || "";
        if (!videoUrl) throw new VideoRequestError("视频生成完成但没有返回视频地址", completed);
        const result = buildVideoGenerationResult(completed, videoUrl, Date.now() - startedAt);
        void writeVideoAICallLog(config, model, "/videos", "POST", startedAt, 200, stringifyLogPayload(requestBody ? summarizeVideoRequestBody(requestBody) : { taskId: pollId }), stringifyLogPayload({ task: completed, video: result }), "");
        refreshRemoteUser(config);
        return result;
    } catch (error) {
        const { message, detail } = readAxiosError(error, "视频生成失败");
        void writeVideoAICallLog(config, model, "/videos", "POST", startedAt, axios.isAxiosError(error) ? error.response?.status || 0 : 0, stringifyLogPayload(requestBody ? summarizeVideoRequestBody(requestBody) : { taskId: pollId }), stringifyLogPayload(detail), message);
        throw new VideoRequestError(message, detail);
    }
}

export async function pollVideoGenerationTaskStatus(config: AiConfig, task: VideoResponse) {
    const model = config.model || config.videoModel;
    const pollId = videoPollId(model, task);
    if (!pollId) throw new VideoRequestError("视频接口没有返回任务 ID", task);
    const directProvider = !usesAccountProxy(config) ? directAIProviderForConfig(config) : null;
    const result = directProvider
        ? await (await import("@/services/api/direct-ai")).pollDirectVideoTask(config, directProvider, pollId)
        : unwrapVideoResponseForConfig(config, model, (await axios.get<ApiVideoResponse>(aiVideoPollUrl(config, model, pollId), { headers: aiHeaders(config), params: usesAccountProxy(config) ? { model } : undefined })).data);
    return cacheProtectedArkVideo(config, model, await cacheProtectedGeminiVideo(config, model, await cacheProtectedGrokVideo(config, model, await cacheA6APIVideo(config, model, result))));
}

export async function listVideoGenerationTasks(config: AiConfig) {
    if (!usesAccountProxy(config)) return [];
    const payload = (await axios.get<ApiVideoEnvelope>("/api/v1/video-tasks", { headers: aiHeaders(config) })).data;
    if (payload.code !== 0) throw new VideoRequestError(payload.msg || payload.message || "读取视频任务失败", payload);
    return Array.isArray(payload.data) ? payload.data.map(normalizeVideoResponse) : [];
}

export async function deleteVideoGenerationTask(config: AiConfig, task?: VideoResponse | null) {
    if (!usesAccountProxy(config) || !task) return;
    const id = task.id || task.task_id || task.video_id;
    if (!id) return;
    const payload = (await axios.delete<ApiVideoEnvelope>(`/api/v1/video-tasks/${encodeURIComponent(id)}`, { headers: aiHeaders(config) })).data;
    if (payload.code !== 0) throw new VideoRequestError(payload.msg || payload.message || "删除视频任务失败", payload);
}

function isGrok2APIVideoConfig(config: AiConfig, model: string) {
    const normalizedModel = model.trim().toLowerCase();
    return (normalizedModel === "grok-imagine-video" || normalizedModel === "grok-imagine-video-1.5") && videoChannelProtocol(config, model) === "grok2api";
}

async function cacheProtectedGrokVideo(config: AiConfig, model: string, task: VideoResponse) {
    const url = task.video_url || task.url || "";
    if (!isCompletedVideoStatus(task.status) || task.storageKey || !isGrok2APIVideoConfig(config, model) || !/\/v1\/videos\/[^/]+\/content(?:[?#]|$)/.test(url)) return task;
    const taskId = task.task_id || task.id || task.video_id || "";
    const response = await authFetch(`${aiApiUrl(config, `/videos/${encodeURIComponent(taskId)}/content`)}?model=${encodeURIComponent(model)}`, { headers: aiHeaders(config) });
    if (!response.ok) throw new VideoRequestError(`视频内容下载失败：${response.status}`, task);
    const media = await uploadMediaFile(await response.blob(), "generated-video");
    return { ...task, url: media.url, video_url: media.url, storageKey: media.storageKey };
}

// A6API 的 completed 响应可能只给状态、不给地址，成品必须单独 GET /v1/videos/{id}/content。
// 拿到的二进制直接进项目存储——该平台明确说不保证结果 URL 的生命周期，不能把外链交给画布。
async function cacheA6APIVideo(config: AiConfig, model: string, task: VideoResponse) {
    if (!isCompletedVideoStatus(task.status) || task.storageKey) return task;
    if (!isA6APIVideoRequest(config)) return task;
    const taskId = task.task_id || task.id || task.video_id || "";
    if (!taskId) return task;
    try {
        // 带上 model：云端代理要靠它定位渠道，本地直连时上游会忽略这个 query。
        const response = await authFetch(`${aiApiUrl(config, `/videos/${encodeURIComponent(taskId)}/content`)}?model=${encodeURIComponent(model)}`, { headers: aiHeaders(config) });
        if (!response.ok) throw new VideoRequestError(`视频内容下载失败：${response.status}`, task);
        const media = await uploadMediaFile(await response.blob(), "generated-video");
        return { ...task, url: media.url, video_url: media.url, storageKey: media.storageKey };
    } catch (error) {
        // 下载失败但响应里带了可直连地址时，退回镜像，至少让用户拿得到一个能播的链接。
        const fallback = task.video_url || task.url || "";
        if (/^https?:\/\//i.test(fallback)) {
            try {
                const mirrored = await mirrorPublicMediaUrl(fallback, `a6api-video-${taskId}.mp4`);
                return { ...task, url: mirrored, video_url: mirrored };
            } catch {
                console.warn("A6API 视频转存失败：", error);
            }
        }
        return task;
    }
}

// 火山方舟的产物 URL 仅 24 小时有效（Seedance 2.5 还限制最多下载 100 次），
// 生成完成后立即转存到项目存储，避免链接过期后片子直接丢失。
// 灵智按秒通道例外：它的 content.video_url 本身就是平台永久地址，不需要转存。
async function cacheProtectedArkVideo(config: AiConfig, model: string, task: VideoResponse) {
    const url = task.video_url || task.url || "";
    if (!isCompletedVideoStatus(task.status) || task.storageKey || !isArkSeedanceVideoRequest(config, model)) return task;
    if (!/^https?:\/\//i.test(url)) return task;
    const channel = activeChannelForConfig(config);
    if (isAnmiaoChannel(channel?.protocol, channel?.baseUrl || config.baseUrl || "")) return task;
    try {
        const media = await uploadRemoteMediaToServer(url, `ark-video-${task.id || Date.now()}.mp4`);
        return { ...task, url: media.url, video_url: media.url, storageKey: media.storageKey };
    } catch (error) {
        // 本地存储未启用或转存失败：火山原生链接只有 24 小时有效，
        // 退一步镜像到公共托管，至少保证用户手里的链接不会过期。
        try {
            const mirrored = await mirrorPublicMediaUrl(url, `ark-video-${task.id || Date.now()}.mp4`);
            return { ...task, url: mirrored, video_url: mirrored };
        } catch (mirrorError) {
            console.warn("火山方舟产物转存失败，原始链接仅 24 小时有效，请及时下载：", error, mirrorError);
            return task;
        }
    }
}

async function createGrok2APIVideoRequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    const body: Record<string, unknown> = {
        model,
        prompt,
        duration: Number(normalizeVideoSeconds(config.videoSeconds)),
        resolution: normalizeVideoResolution(config.vquality),
    };
    const aspectRatio = normalizeSeedanceRatio(config.size);
    if (aspectRatio !== "adaptive") body.aspect_ratio = aspectRatio;

    const urls = await Promise.all(input.references.map((reference) => imageToDataUrl(reference)));
    if (urls.length === 1) body.image = { url: urls[0] };
    else if (urls.length > 1) body.reference_images = urls.map((url) => ({ url }));

    return body;
}

async function createAgnesVideoV25RequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    const hasFrames = Boolean(input.firstFrame || input.lastFrame);
    const hasReferences = Boolean(input.references.length || input.videoReferences.length || input.audioReferences.length);
    if (hasFrames && hasReferences) throw new VideoRequestError("Agnes Video 2.5 的首尾帧不能和普通参考素材同时使用");

    const ratio = normalizeSeedanceRatio(config.size);
    const body: Record<string, unknown> = {
        model,
        prompt,
        mode: hasFrames ? "keyframe" : hasReferences ? "reference" : "text",
        seconds: String(Math.min(12, Math.max(4, Math.floor(Number(config.videoSeconds) || 5)))),
        size: "720P",
        aspect_ratio: ratio === "adaptive" ? "16:9" : ratio,
    };
    if (input.firstFrame) body.first_frame = await agnesVideoV25ReferenceUrl(input.firstFrame);
    if (input.lastFrame) body.last_frame = await agnesVideoV25ReferenceUrl(input.lastFrame);
    if (input.references.length) body.images = await Promise.all(input.references.map(agnesVideoV25ReferenceUrl));
    if (input.audioReferences.length) body.audios = await Promise.all(input.audioReferences.map(agnesVideoV25ReferenceUrl));
    if (input.videoReferences.length) {
        const urls = await Promise.all(input.videoReferences.map(agnesVideoV25ReferenceUrl));
        body.videos = urls.map((url) => ({ url }));
    }
    return body;
}

async function createVideoRequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    const size = normalizeVideoSize(config.size);
    if (isDepthVideoRequest(config)) return createDepthVideoRequestBody(config, model, input);
    if (isA6APIVideoRequest(config)) return createA6APIVideoRequestBody(config, model, prompt, input);
    if (isGeminiVideoModel(model) && isGeminiConfig(config, model)) return createGeminiVeoRequestBody(config, model, prompt, input);
    if (isGrok2APIVideoConfig(config, model)) return createGrok2APIVideoRequestBody(config, model, prompt, input);
    if (isMiniMaxH3Config(config, model)) return createMiniMaxH3VideoRequestBody(config, model, prompt, input);
    if (isCogVideoX3Model(model)) return createCogVideoX3RequestBody(config, model, prompt, input);
    if (isArkSeedanceVideoRequest(config, model)) return createArkSeedanceVideoRequestBody(config, model, prompt, input);
    if (isAgnesVideoV25Model(model)) return createAgnesVideoV25RequestBody(config, model, prompt, input);
    if (isAgnesVideoModel(model)) {
        const references = input.references;
        const inputReferences = await Promise.all(references.slice(0, 7).map(imageToAgnesReference));
        const dimensions = size ? parseVideoDimensions(size) : null;
        const frameRate = agnesFrameRate(config.videoSeconds);
        const body: Record<string, unknown> = {
            model,
            prompt,
            num_frames: agnesNumFrames(config.videoSeconds, frameRate),
            frame_rate: frameRate,
        };
        if (dimensions) {
            body.width = dimensions.width;
            body.height = dimensions.height;
        }
        if (inputReferences.length === 1) body.image = inputReferences[0];
        if (inputReferences.length > 1) body.extra_body = { image: inputReferences, mode: "keyframes" };
        return body;
    }

    const klingV26 = isAPIMartKlingV26VideoConfig(config, model);
    const apimartKlingV3 = isAPIMartKlingV3VideoConfig(config, model);
    const apimartMotionControl = isAPIMartKlingMotionControlVideoConfig(config, model);
    const kieKlingV3 = isKIEKlingV3Config(config, model);
    const kieKlingOmni = kieKlingOmniVariant(config, model);
    const kieMotionControl = isKIEKlingMotionControlVideoConfig(config, model);
    const motionControl = apimartMotionControl || kieMotionControl;
    const klingV3 = apimartKlingV3 || kieKlingV3;
    const kling = klingV26 || klingV3;
    const body = new FormData();
    body.append("model", model);
    body.append("prompt", prompt);
    if (kling) {
        body.append("mode", klingV3 ? normalizeKlingV3Mode(config.videoMode) : normalizeKlingV26Mode(config.videoMode));
        body.append("duration", klingV3 ? normalizeKlingV3Duration(config.videoSeconds) : normalizeKlingV26Duration(config.videoSeconds));
        body.append("aspect_ratio", normalizeKlingV26AspectRatio(config.size));
        if (!kieKlingV3 && config.videoNegativePrompt?.trim()) body.append("negative_prompt", config.videoNegativePrompt.trim());
        if (klingV3 && kieKlingOmni !== "transformation" && boolConfig(config.videoMultiShot, false)) {
            body.append("multi_shot", "true");
            const supportsSmartShots = !kieKlingV3 || kieKlingOmni === "text-to-video" || kieKlingOmni === "image-to-video";
            if (!supportsSmartShots) {
                body.append("multi_prompt", JSON.stringify(normalizeKIEKlingMultiPrompt(config.videoMultiPrompt)));
            } else {
                const shotType = normalizeKlingShotType(config.videoShotType);
                body.append("shot_type", shotType);
                if (shotType === "customize") body.append("multi_prompt", JSON.stringify(kieKlingV3 ? normalizeKIEKlingMultiPrompt(config.videoMultiPrompt) : normalizeKlingMultiPrompt(config.videoMultiPrompt)));
            }
        }
        if (klingV3 && kieKlingOmni !== "transformation") {
            const elementList = await (kieKlingV3 ? normalizeKIEKlingElementList(config.videoElementList) : normalizeKlingElementList(config.videoElementList));
            if (elementList.length) body.append("element_list", JSON.stringify(elementList));
        }
    } else if (apimartMotionControl) {
        body.append("mode", normalizeAPIMartKlingMotionControlMode(config.vquality));
    } else {
        if (!kieMotionControl && !isGeminiOmniFlashVideoModel(model)) body.append("seconds", normalizeVideoSecondsForModel(model, config.videoSeconds));
        if (isSeedanceVideoConfig(config, channelProtocolForConfig(config))) body.append("size", normalizeSeedanceRatio(config.size));
        else if (size) body.append("size", size);
        body.append("resolution_name", normalizeVideoResolution(config.vquality));
        if (isKIEGrokVideoModel(config, model)) body.append("mode", normalizeGrokVideoMode(config.videoMode));
        else body.append("preset", "normal");
    }
    if (motionControl) body.append("character_orientation", normalizeCharacterOrientation(config.videoCharacterOrientation));
    if (supportsVideoAudioGeneration(model)) body.append("video_generate_audio", String(boolConfig(config.videoGenerateAudio, false)));
    const imageReferenceLimit = kieKlingOmni === "text-to-video" ? 0 : kieKlingOmni === "reference-to-video" ? input.references.length : kieKlingOmni === "transformation" ? 4 : kling ? 2 : 9;
    const files = await Promise.all(input.references.slice(0, imageReferenceLimit).map(imageReferenceToFormValue));
    files.forEach((file) => body.append("input_reference[]", file));
    if (!kling && input.firstFrame) body.append("first_frame_url", await imageReferenceToFormValue(input.firstFrame));
    if (!kling && input.lastFrame) body.append("last_frame_url", await imageReferenceToFormValue(input.lastFrame));
    const videoFiles = kling && kieKlingOmni !== "reference-to-video" && kieKlingOmni !== "transformation" ? [] : await Promise.all(input.videoReferences.slice(0, kieKlingOmni ? 1 : input.videoReferences.length).map(mediaReferenceToFormValue));
    videoFiles.forEach((file) => body.append("video_reference[]", file));
    const audioFiles = kling ? [] : await Promise.all(input.audioReferences.map(mediaReferenceToFormValue));
    audioFiles.forEach((file) => body.append("audio_reference[]", file));
    return body;
}


// A6API 视频请求体：标准 OpenAI 视频 JSON（不是 Ark 的 content[]）。
// 只发有值的字段——该平台对规格是强校验，给不支持音频的模型多塞一个
// generate_audio 就会被判 video_spec_unrecognized。
// A6API 的参考图统一内联 Base64。
//
// 为什么不给公网 URL：它的网关回源到自建素材出口会卡住——实测带 9 张
// `https://<站点>/api/media/references/*.png` 的提交 40 秒没有任何响应，
// 最后按文生视频处理，现象就是「参考图完全没生效」。
// 内联 Base64 把字节直接塞进请求体，不依赖对方能否访问我们的域名。
// 体积按张数摊：总预算约 6MB（base64 后约 8MB），单张不低于 120KB 以保住人像细节。
const A6API_IMAGE_BUDGET_BYTES = 6 * 1024 * 1024;

async function a6apiReferenceImageValue(image: ReferenceImage, targetBytes: number): Promise<string> {
    try {
        const file = await imageReferenceToFile(image);
        const compressed = await compressImageFileForUpload(file, targetBytes);
        return await readFileAsDataUrl(compressed);
    } catch (error) {
        // 压缩或读取失败时退回公网地址，至少还留一次机会。
        console.warn("A6API 参考图内联失败，退回公网地址：", error);
        return arkReferenceImageUrl(image);
    }
}

async function a6apiReferenceImages(images: ReferenceImage[]): Promise<string[]> {
    const picked = images.slice(0, 9);
    if (!picked.length) return [];
    const perImage = Math.max(120 * 1024, Math.floor(A6API_IMAGE_BUDGET_BYTES / picked.length));
    return Promise.all(picked.map((image) => a6apiReferenceImageValue(image, perImage)));
}

async function createA6APIVideoRequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>): Promise<Record<string, unknown>> {
    const channel = activeChannelForConfig(config);
    const body: Record<string, unknown> = {
        model: upstreamModelNameForChannel(channel, model),
        prompt,
        seconds: normalizeA6APIVideoSeconds(model, config.videoSeconds),
    };
    const size = normalizeVideoSize(config.size);
    if (size) body.size = size;
    if (boolConfig(config.videoGenerateAudio, false)) body.generate_audio = true;

    // 首帧/尾帧用独立字段，和普通参考图不要混发，否则上游会判规格冲突。
    // 多张参考图必须走 images 数组：只发第一张会让用户以为用了全部素材，
    // 而画布上明明挂着好几张。
    if (input.firstFrame) {
        body.first_frame_image = await a6apiReferenceImageValue(input.firstFrame, A6API_IMAGE_BUDGET_BYTES);
    } else if (input.references.length === 1) {
        body.image = await a6apiReferenceImageValue(input.references[0], A6API_IMAGE_BUDGET_BYTES);
    } else if (input.references.length > 1) {
        body.images = await a6apiReferenceImages(input.references);
    }
    if (input.lastFrame) body.last_frame_image = await a6apiReferenceImageValue(input.lastFrame, A6API_IMAGE_BUDGET_BYTES);
    if (input.videoReferences.length) body.video = await arkReferenceVideoUrl(input.videoReferences[0]);
    // 注意：文档里的 audio / sound / with_audio 是「是否生成音频」的布尔开关，
    // 不是音频输入。这里绝不能把参考音频的 URL 塞进 body.audio，
    // 否则上游会把它当布尔值解析，直接判规格错误。参考音频当前不发送。
    const negative = config.videoNegativePrompt?.trim();
    if (negative) body.metadata = { negative_prompt: negative };
    return body;
}

async function createMiniMaxH3VideoRequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    const hasFrames = Boolean(input.firstFrame || input.lastFrame);
    const hasReferences = Boolean(input.references.length || input.videoReferences.length || input.audioReferences.length);
    if (hasFrames && hasReferences) throw new VideoRequestError("MiniMax-H3 首尾帧不能与参考图片、视频或音频同时使用");
    if (input.audioReferences.length && !input.references.length && !input.videoReferences.length) {
        throw new VideoRequestError("MiniMax-H3 参考音频需要同时提供参考图片或参考视频");
    }

    const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
    if (hasFrames) {
        const frames = [
            { reference: input.firstFrame, role: "first_frame" },
            { reference: input.lastFrame, role: "last_frame" },
        ].filter((item): item is { reference: ReferenceImage; role: string } => Boolean(item.reference));
        // 素材必须内联 Base64：MiniMax 侧拉公网 URL 会直接报
        // `content[n].image_url: cannot download media URL`，而官方接受 data URI。
        // 别改成 arkReferenceImageUrl —— 那条路是给 A6API 试的，会把 metaso 弄挂。
        const urls = await Promise.all(frames.map((item) => miniMaxReferenceValue(imageReferenceToFormValue(item.reference))));
        frames.forEach((item, index) => content.push({ type: "image_url", image_url: { url: urls[index] }, role: item.role }));
    } else if (hasReferences) {
        const [images, videos, audios] = await Promise.all([
            Promise.all(input.references.map((reference) => miniMaxReferenceValue(imageReferenceToFormValue(reference)))),
            Promise.all(input.videoReferences.map((reference) => miniMaxReferenceValue(mediaReferenceToFormValue(reference)))),
            Promise.all(input.audioReferences.map((reference) => miniMaxReferenceValue(mediaReferenceToFormValue(reference)))),
        ]);
        images.forEach((url) => content.push({ type: "image_url", image_url: { url }, role: "reference_image" }));
        videos.forEach((url) => content.push({ type: "video_url", video_url: { url }, role: "reference_video" }));
        audios.forEach((url) => content.push({ type: "audio_url", audio_url: { url }, role: "reference_audio" }));
    }

    const selectedRatio = normalizeMiniMaxH3Ratio(config.size);
    return {
        model,
        content,
        resolution: normalizeMiniMaxH3Resolution(config.vquality),
        duration: normalizeMiniMaxH3Duration(config.videoSeconds),
        ratio: hasFrames ? "adaptive" : !hasReferences && selectedRatio === "adaptive" ? "16:9" : selectedRatio,
    };
}

async function miniMaxReferenceValue(value: Promise<string | File>) {
    const reference = await value;
    return typeof reference === "string" ? reference : readFileAsDataUrl(reference);
}

async function createCogVideoX3RequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    if (input.videoReferences.length || input.audioReferences.length) throw new VideoRequestError("CogVideoX-3 不支持参考视频或参考音频");
    const frames = [input.firstFrame, input.lastFrame].filter((frame): frame is ReferenceImage => Boolean(frame));
    const references = (frames.length ? frames : input.references).slice(0, 2);
    const imageUrls = await Promise.all(references.map(imageToDataUrl));
    return {
        model,
        prompt,
        quality: normalizeVideoResolution(config.vquality) === "480p" ? "speed" : "quality",
        size: normalizeCogVideoX3Size(config.vquality, config.size),
        duration: Number(normalizeCogVideoX3Duration(config.videoSeconds)),
        with_audio: boolConfig(config.videoGenerateAudio, false),
        ...(imageUrls.length ? { image_url: imageUrls.length === 1 ? imageUrls[0] : imageUrls } : {}),
    };
}

function normalizeCogVideoX3Size(resolutionValue: string, sizeValue: string) {
    const exactSize = normalizeVideoSize(sizeValue);
    if (exactSize && ["1280x720", "720x1280", "1024x1024", "1920x1080", "1080x1920", "2048x1080", "3840x2160"].includes(exactSize)) return exactSize;
    const resolution = normalizeVideoResolution(resolutionValue);
    const ratio = normalizeSeedanceRatio(sizeValue);
    if (ratio === "1:1") return "1024x1024";
    if (ratio === "9:16" || ratio === "3:4") return resolution === "480p" || resolution === "720p" ? "720x1280" : "1080x1920";
    if (resolution === "4k") return "3840x2160";
    if (resolution === "2k") return "2048x1080";
    return resolution === "1080p" ? "1920x1080" : "1280x720";
}

function isAPIMartKlingV26VideoConfig(config: AiConfig, model: string) {
    return isAPIMartKlingVideoConfig(config, model, "kling-v2-6");
}

function isAPIMartKlingV3VideoConfig(config: AiConfig, model: string) {
    return isAPIMartKlingVideoConfig(config, model, "kling-v3");
}

function isAPIMartKlingMotionControlVideoConfig(config: AiConfig, model: string) {
    return isAPIMartKlingVideoConfig(config, model, "kling-v2-6-motion-control") || isAPIMartKlingVideoConfig(config, model, "kling-v3-motion-control");
}

function isKIEKlingMotionControlVideoConfig(config: AiConfig, model: string) {
    return isKIEKlingVideoConfig(config, model, "kling-2-6-motion-control") || isKIEKlingVideoConfig(config, model, "kling-3-0-motion-control");
}

function isAPIMartKlingVideoConfig(config: AiConfig, model: string, key: string) {
    return modelKey(model) === key && videoChannelProtocol(config, model) === "apimart";
}

function isKIEKlingVideoConfig(config: AiConfig, model: string, key: string) {
    return modelKey(model) === key && videoChannelProtocol(config, model) === "kie";
}

function videoChannelProtocol(config: AiConfig, model: string) {
    return channelProtocolForConfig({ ...config, model, videoModel: model });
}

function normalizeCharacterOrientation(value: string | undefined) {
    return value === "image" ? "image" : "video";
}

function normalizeKlingV26Mode(value: string) {
    return value === "pro" ? "pro" : "std";
}

function normalizeAPIMartKlingMotionControlMode(value: string) {
    return normalizeVideoResolution(value) === "1080p" ? "pro" : "std";
}

function normalizeKlingV26Duration(value: string) {
    return String(value).trim() === "10" ? "10" : "5";
}

function normalizeKlingV3Mode(value: string) {
    return value === "4k" ? "4k" : value === "pro" ? "pro" : "std";
}

function normalizeGrokVideoMode(value: string) {
    return value === "fun" || value === "spicy" ? value : "normal";
}

function normalizeKlingV3Duration(value: string) {
    const seconds = Math.floor(Number(value) || 3);
    return String(Math.max(3, Math.min(15, seconds)));
}

function normalizeKlingShotType(value: string) {
    return value === "customize" ? "customize" : "intelligence";
}

function normalizeKlingMultiPrompt(value: AiConfig["videoMultiPrompt"] | undefined) {
    const items = Array.isArray(value) && value.length ? value : [{ prompt: "", duration: "1" }];
    return items.map((item, index) => ({ index: index + 1, prompt: item?.prompt || "", duration: normalizeKlingMultiPromptDuration(item?.duration) }));
}

function normalizeKIEKlingMultiPrompt(value: AiConfig["videoMultiPrompt"] | undefined) {
    const items = Array.isArray(value) && value.length ? value : [{ prompt: "", duration: "1" }];
    return items.map((item) => ({ prompt: item?.prompt || "", duration: normalizeKlingMultiPromptDuration(item?.duration) }));
}

function normalizeKlingMultiPromptDuration(value: string | undefined) {
    const duration = Math.floor(Number(value) || 1);
    return Math.max(1, Math.min(15, duration));
}

async function normalizeKlingElementList(value: AiConfig["videoElementList"] | undefined) {
    const items = Array.isArray(value) ? value.slice(0, 3) : [];
    const result = [];
    for (const item of items) {
        const refs = Array.isArray(item?.references) ? item.references.slice(0, 4) : [];
        if (!refs.length) continue;
        const urls = (await Promise.all(refs.map(elementReferenceToInputUrl))).filter(Boolean).slice(0, 4);
        if (!urls.length) continue;
        result.push({ name: item.name || "", description: item.description || "", element_input_urls: urls });
    }
    return result;
}

async function normalizeKIEKlingElementList(value: AiConfig["videoElementList"] | undefined) {
    const items = Array.isArray(value) ? value.slice(0, 3) : [];
    const result = [];
    for (const item of items) {
        const refs = Array.isArray(item?.references) ? item.references.slice(0, 4) : [];
        if (!refs.length) continue;
        const references = (await Promise.all(refs.map(async (reference) => ({ kind: reference.kind, url: await elementReferenceToInputUrl(reference) })))).filter((reference) => reference.url).slice(0, 4);
        if (!references.length) continue;
        result.push({ name: item.name || "", description: item.description || "", references });
    }
    return result;
}

async function elementReferenceToInputUrl(reference: VideoElementReference) {
    if (reference.kind === "image") {
        const resolvedUrl = await resolveImageUrl(reference.storageKey, "");
        for (const url of [reference.url, resolvedUrl]) {
            const publicUrl = publicHttpUrl(url);
            if (publicUrl) return publicUrl;
        }
        if (reference.dataUrl) return reference.dataUrl;
        return imageToDataUrl({ dataUrl: reference.dataUrl || reference.url || resolvedUrl, storageKey: reference.storageKey });
    }
    const resolvedUrl = await resolveMediaUrl(reference.storageKey, reference.url || "");
    return publicHttpUrl(resolvedUrl) || publicHttpUrl(reference.url) || resolvedUrl || reference.url || "";
}

function normalizeKlingV26AspectRatio(value: string) {
    const normalized = String(value || "").trim().toLowerCase();
    if (["9:16", "720x1280", "1080x1920"].includes(normalized)) return "9:16";
    if (["1:1", "1024x1024", "1080x1080"].includes(normalized)) return "1:1";
    return "16:9";
}

function normalizeVideoReferenceInput(input: ReferenceImage[] | VideoReferenceInput): Required<VideoReferenceInput> {
    if (Array.isArray(input)) return { references: input, videoReferences: [], audioReferences: [], firstFrame: null, lastFrame: null };
    return { references: input.references || [], videoReferences: input.videoReferences || [], audioReferences: input.audioReferences || [], firstFrame: input.firstFrame || null, lastFrame: input.lastFrame || null };
}

async function imageReferenceToFile(image: ReferenceImage) {
    return dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) });
}

async function imageReferenceToFormValue(image: ReferenceImage) {
    const resolvedUrl = await resolveImageUrl(image.storageKey, "");
    for (const url of [image.url, resolvedUrl, image.dataUrl]) {
        const publicUrl = publicHttpUrl(url);
        if (publicUrl) return publicUrl;
    }
    return imageReferenceToFile(image);
}

async function mediaReferenceToFile(media: ReferenceVideo | ReferenceAudio) {
    const url = await resolveMediaUrl(media.storageKey, media.url);
    const response = await authFetch(url);
    if (!response.ok) throw new Error(`参考素材读取失败：${response.status}`);
    const blob = await response.blob();
    return new File([blob], media.name || "reference", { type: media.type || blob.type || "application/octet-stream" });
}

async function mediaReferenceToFormValue(media: ReferenceVideo | ReferenceAudio) {
    const resolvedUrl = await resolveMediaUrl(media.storageKey, media.url);
    const publicUrl = publicHttpUrl(resolvedUrl) || publicHttpUrl(media.url);
    if (publicUrl) return publicUrl;
    return mediaReferenceToFile(media);
}

async function imageToAgnesReference(image: ReferenceImage) {
    const resolvedUrl = await resolveImageUrl(image.storageKey, "");
    for (const url of [image.dataUrl, image.url, resolvedUrl]) {
        const publicUrl = publicHttpUrl(url);
        if (publicUrl) return publicUrl;
    }
    return imageToDataUrl(image);
}

async function agnesVideoV25ReferenceUrl(reference: ReferenceImage | ReferenceVideo | ReferenceAudio) {
    const resolvedUrl = "dataUrl" in reference
        ? await resolveImageUrl(reference.storageKey, reference.url || "")
        : await resolveMediaUrl(reference.storageKey, reference.url);
    const url = publicHttpUrl(reference.url) || ("dataUrl" in reference ? publicHttpUrl(reference.dataUrl) : "") || publicHttpUrl(resolvedUrl);
    if (!url) throw new VideoRequestError("Agnes Video 2.5 的参考素材必须具有公网访问地址");
    return url;
}

function publicHttpUrl(value?: string) {
    if (!value || value.startsWith("blob:") || value.startsWith("data:")) return "";
    try {
        const url = new URL(value, typeof window === "undefined" ? undefined : window.location.origin);
        if (!["http:", "https:"].includes(url.protocol)) return "";
        if (["localhost", "127.0.0.1", "::1"].includes(url.hostname)) return "";
        return url.href;
    } catch {
        return "";
    }
}

function agnesFrameRate(secondsValue: string) {
    const seconds = Number(normalizeVideoSeconds(secondsValue));
    return seconds > 18 ? Math.max(1, Math.floor(440 / seconds)) : 24;
}

function agnesNumFrames(secondsValue: string, frameRate: number) {
    const target = Math.round(Number(normalizeVideoSeconds(secondsValue)) * frameRate) + 1;
    const capped = Math.min(441, Math.max(9, target));
    return capped - ((capped - 1) % 8);
}

function isAgnesVideoModel(model: string) {
    return model.toLowerCase().includes("agnes-video");
}

function videoPollId(model: string, task: VideoResponse) {
    return isAgnesVideoModel(model) ? task.video_id || task.id : task.id || task.task_id || task.video_id || "";
}

function normalizeVideoSeconds(value: string) {
    const seconds = Math.floor(Number(value) || 6);
    return String(Math.max(1, Math.min(30, seconds)));
}

function isGeminiOmniFlashVideoModel(model: string) {
    return modelKey(model) === "gemini-omni-flash-preview";
}

function normalizeVideoSecondsForModel(model: string, value: string) {
    const seconds = Number(normalizeVideoSeconds(value));
    const key = modelKey(model);
    if (key.includes("sora-2")) return closestAllowedSeconds(seconds, [4, 8, 12, 16, 20]);
    if (key.includes("veo3-1") || key.includes("veo-3-1")) return "8";
    if (key.includes("minimax-hailuo-02")) return closestAllowedSeconds(seconds, [5, 10]);
    if (key.includes("minimax-hailuo-2-3")) return closestAllowedSeconds(seconds, [6, 10]);
    if (key.includes("omni-flash-ext")) return closestAllowedSeconds(seconds, [4, 6, 8, 10]);
    if (key.includes("wan2-5") || key.includes("wan2.5")) return closestAllowedSeconds(seconds, [5, 10]);
    if (key === "wan2-6") return closestAllowedSeconds(seconds, [5, 10, 15]);
    return String(seconds);
}

function closestAllowedSeconds(seconds: number, allowed: number[]) {
    return String(allowed.reduce((best, item) => Math.abs(item - seconds) < Math.abs(best - seconds) ? item : best, allowed[0]));
}

function normalizeVideoSize(value: string) {
    if (value === "auto") return null;
    const size = value || "1280x720";
    if (/^\d+x\d+$/.test(size)) return size;
    return ["9:16", "2:3", "3:4"].includes(size) ? "720x1280" : "1280x720";
}

function parseVideoDimensions(size: string) {
    const match = size.match(/^(\d+)x(\d+)$/);
    return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.trim().replace(/p$/i, "") || "720";
    return /k$/i.test(resolution) ? resolution.toLowerCase() : `${resolution}p`;
}

// 火山方舟响应：{ id, model, status: queued|running|succeeded|failed, content: { video_url, last_frame_url }, error }
// 这里把嵌套在 content 里的视频地址提到顶层，前端其余逻辑即可直接复用。
function normalizeArkVideoResponse(payload: ApiVideoResponse): VideoResponse {
    // 后端代理统一用 { code, msg, data } 信封返回，真正的任务字段在 data 里。
    // 不解包就读不到 status / error / content——任务失败后前端会一直停在
    // 「正在创作 0%」（status 变空串，canvasVideoTaskFailed 认不出来）。
    const outer = payload as unknown as Record<string, unknown>;
    const root = outer.data && typeof outer.data === "object" && !Array.isArray(outer.data)
        ? (outer.data as Record<string, unknown>)
        : outer;
    const content = root.content && typeof root.content === "object" ? (root.content as Record<string, unknown>) : {};
    const errorMessage = firstString(nestedMessage(root.error));
    const status = firstString(root.status, root.state, errorMessage ? "failed" : "");
    const succeeded = isCompletedVideoStatus(status);
    // 仅在任务成功时才提取视频地址，避免把 content 里的尾帧图误当成视频。
    const videoUrl = succeeded ? firstString(content.video_url, content.videoUrl, root.video_url, root.url, firstVideoUrl(root)) : "";
    return normalizeVideoResponse({
        ...root,
        task_id: firstString(root.task_id, root.id),
        status,
        ...(videoUrl ? { video_url: videoUrl, url: videoUrl } : {}),
        ...(errorMessage ? { error: { message: errorMessage } } : {}),
    });
}

// Flatkey 的响应没有统一信封：创建返回 { id }，轮询可能返回 { status, video_url }、
// { data: {...} } 或 Ark 风格的 content[]，这里做一次宽松归一化。
function normalizeFlatkeyVideoResponse(payload: ApiVideoResponse): VideoResponse {
    const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
    const inner = root.data && typeof root.data === "object" && !Array.isArray(root.data) ? (root.data as Record<string, unknown>) : root;
    const status = firstString(inner.status, inner.state, inner.task_status, root.status, root.state);
    const videoUrl = firstString(inner.video_url, inner.videoUrl, inner.url, root.video_url, root.url, firstVideoUrl(inner), firstVideoUrl(root));
    const errorMessage = firstString(nestedMessage(inner.error), nestedMessage(root.error), firstString(inner.message, root.message));
    return normalizeVideoResponse({
        ...root,
        ...inner,
        task_id: firstString(inner.id, inner.task_id, root.id, root.task_id),
        status: status || (videoUrl ? "completed" : errorMessage ? "failed" : "queued"),
        ...(videoUrl ? { video_url: videoUrl, url: videoUrl } : {}),
        ...(errorMessage ? { error: { message: errorMessage } } : {}),
    });
}

// A6API 的视频任务对象是标准 OpenAI 形态：{ id, task_id, status: queued|in_progress|completed|failed }。
// 它和 Ark 最大的不同是 completed 时可能只给状态、不给地址，成品要另走 /videos/{id}/content，
// 所以这里不强制要求 video_url，交给 cacheA6APIVideo 兜底下载。
function normalizeA6APIVideoResponse(payload: ApiVideoResponse): VideoResponse {
    const outer = payload as unknown as Record<string, unknown>;
    const root = outer.data && typeof outer.data === "object" && !Array.isArray(outer.data)
        ? (outer.data as Record<string, unknown>)
        : outer;
    const output = root.output && typeof root.output === "object" ? (root.output as Record<string, unknown>) : {};
    const errorMessage = firstString(nestedMessage(root.error), output.error ? nestedMessage(output.error) : "", root.message);
    const status = firstString(root.status, root.state, output.status, errorMessage ? "failed" : "");
    const videoUrl = firstString(root.video_url, root.videoUrl, root.url, output.video_url, output.url);
    return normalizeVideoResponse({
        ...root,
        task_id: firstString(root.task_id, root.id),
        status: status || (videoUrl ? "completed" : "queued"),
        ...(videoUrl ? { video_url: videoUrl, url: videoUrl } : {}),
        ...(errorMessage ? { error: { message: errorMessage } } : {}),
    });
}

function unwrapVideoResponse(payload: ApiVideoResponse): VideoResponse {
    if (!payload) throw new Error("接口没有返回视频任务");
    if (isVideoEnvelope(payload)) {
        if (payload.code !== 0) throw new VideoRequestError(payload.msg || payload.message || "请求失败", payload);
        if (!payload.data || Array.isArray(payload.data)) throw new Error("接口没有返回视频任务");
        return normalizeVideoResponse(payload.data);
    }
    const error = videoPayloadErrorMessage(payload);
    if (error) throw new VideoRequestError(error, payload);
    if (payload.error?.message) throw new VideoRequestError(payload.error.message, payload);
    return normalizeVideoResponse(payload);
}

function unwrapVideoResponseForConfig(config: AiConfig, model: string, payload: ApiVideoResponse) {
    // 后端代理统一用 { code, msg, data } 信封返回，code !== 0 时 msg 才是上游真实原因。
    // 各渠道分支必须在解析前先检查，否则真实错误会被吞掉，界面只剩「视频接口没有返回任务 ID」。
    if (isVideoEnvelope(payload) && payload.code !== 0) {
        throw new VideoRequestError(payload.msg || payload.message || "视频生成失败", payload);
    }
    if (isA6APIVideoRequest(config)) return normalizeA6APIVideoResponse(payload);
    if (isFlatkeyVideoRequest(config)) return normalizeFlatkeyVideoResponse(payload);
    if (isGeminiVideoModel(model) && isGeminiConfig(config, model)) return normalizeGeminiVideoResponse(payload);
    if (isArkSeedanceVideoRequest(config, model)) return normalizeArkVideoResponse(payload);
    if (isMiniMaxH3Config(config, model)) {
        const root = payload as unknown as Record<string, unknown>;
        const task = root.task && typeof root.task === "object" ? root.task as Record<string, unknown> : null;
        if (task) {
            const content = task.content && typeof task.content === "object" ? task.content as Record<string, unknown> : {};
            return normalizeVideoResponse({
                ...task,
                task_id: firstString(task.id),
                video_url: firstString(content.url, task.video_url),
                seconds: task.duration == null ? undefined : String(task.duration),
                size: firstString(task.resolution, task.size),
            });
        }
    }
    return unwrapVideoResponse(payload);
}

// 火山方舟官方视频生成请求体（标准 Ark 协议）。
// POST {base}/contents/generations/tasks
// body: { model, content: [{type:"text"|"image_url"|...}], ratio, resolution, duration, watermark }
// 注意：这里必须是 JSON，绝不能走下面的 FormData 兜底分支，Ark 不接受 multipart。
async function createArkSeedanceVideoRequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    const hasFrames = Boolean(input.firstFrame || input.lastFrame);
    const hasReferences = Boolean(input.references.length || input.videoReferences.length || input.audioReferences.length);
    // 灵智 / 火山同一口径：last_frame 必须与 first_frame 同传，只给尾帧会被上游 400。
    if (input.lastFrame && !input.firstFrame) {
        throw new VideoRequestError("尾帧必须与首帧一起提交：请补充首帧图片，或移除尾帧");
    }
    // 官方约束：图生视频-首帧/首尾帧 与 全模态参考生视频（参考图/视频/音频）是互斥场景，不可混用。
    if (hasFrames && hasReferences) {
        throw new VideoRequestError("火山方舟的首尾帧模式与参考素材模式互斥，请只保留首帧/尾帧，或只保留参考图、参考视频、参考音频");
    }
    // 灵智按秒通道不支持 asset:// 素材库引用（火山素材 ID 是账号级授权，中转站无法透传），
    // 提前拦下并给可操作的提示，而不是让上游返回一个看不懂的错。
    const channel = activeChannelForConfig(config);
    const channelBaseUrl = channel?.baseUrl || config.baseUrl || "";
    const anmiao = isAnmiaoChannel(channel?.protocol, channelBaseUrl);
    if (anmiao) {
        const allRefs = [input.firstFrame, input.lastFrame, ...input.references, ...input.videoReferences, ...input.audioReferences];
        if (allRefs.filter((item): item is NonNullable<typeof item> => Boolean(item)).some((item) => hasArkAssetReference(item))) {
            throw new VideoRequestError("当前渠道不支持火山素材库（asset://）引用，请改用上传图片/视频/音频文件，或换用支持素材库的火山方舟官方渠道");
        }
    }
    const content: Record<string, unknown>[] = [{ type: "text", text: prompt }];

    if (hasFrames) {
        if (input.firstFrame) {
            content.push({ type: "image_url", image_url: { url: await arkReferenceImageUrl(input.firstFrame) }, role: "first_frame" });
        }
        if (input.lastFrame) {
            if (!supportsArkLastFrame(model)) throw new VideoRequestError("当前 Seedance 模型不支持尾帧（1.0 pro fast 仅支持首帧）");
            content.push({ type: "image_url", image_url: { url: await arkReferenceImageUrl(input.lastFrame) }, role: "last_frame" });
        }
    } else {
        // 参考图（role=reference_image）仅 Seedance 2.5 / 2.0 系列支持。
        if (input.references.length && !supportsArkReferenceImage(model)) {
            throw new VideoRequestError("当前 Seedance 模型不支持参考图，请改用 Seedance 2.5 / 2.0 系列，或改为首帧模式");
        }
        for (const reference of input.references.slice(0, arkReferenceImageLimit(model))) {
            content.push({ type: "image_url", image_url: { url: await arkReferenceImageUrl(reference) }, role: "reference_image" });
        }
        if ((input.videoReferences.length || input.audioReferences.length) && !supportsArkReferenceMedia(model)) {
            throw new VideoRequestError("参考视频/参考音频仅 Seedance 2.5 / 2.0 系列支持");
        }
        // 灵智文档：2.0 按秒「不支持仅传音频，需搭配参考图或参考视频」，2.5 才支持仅音频生成。
        // 提前拦下，否则上游只会回一句强校验失败的 400。
        if (!input.references.length && !input.videoReferences.length && input.audioReferences.length && !isArkSeedance25Model(model)) {
            throw new VideoRequestError("当前 Seedance 模型不支持只传参考音频，请补充参考图或参考视频，或改用 Seedance 2.5 系列");
        }
        for (const video of input.videoReferences.slice(0, arkReferenceVideoLimit(model))) {
            content.push({ type: "video_url", video_url: { url: await arkReferenceVideoUrl(video) }, role: "reference_video" });
        }
        for (const audio of input.audioReferences.slice(0, arkReferenceAudioLimit(model))) {
            content.push({ type: "audio_url", audio_url: { url: await arkReferenceAudioUrl(audio) }, role: "reference_audio" });
        }
    }

    // 灵智等中转站对外暴露的是计费 SKU，请求体 model 必须传上游真名，
    // 映射没配时原样透传（本地渠道直连场景由这里兜底，云端渠道由后端改写）。
    const upstreamModel = upstreamModelNameForChannel(channel, model);

    const duration = normalizeSeedanceDuration(config.videoSeconds, model, channelBaseUrl);
    const body: Record<string, unknown> = {
        model: upstreamModel,
        content,
        ratio: arkRatioForRequest(model, config.size, Boolean(input.firstFrame || input.lastFrame)),
        resolution: normalizeSeedanceResolution(config.vquality, model),
    };
    if (!anmiao) {
        // 灵智按秒通道「收下但不生效」watermark，省掉不发。
        body.watermark = boolConfig(config.videoWatermark, false);
    }
    // 火山方舟用 duration=-1 表示「智能」；Flatkey 只接受 4-30，选了智能就不传，交给上游默认。
    // 灵智按秒通道已在 normalizeSeedanceDuration 里把 -1 收敛成具体秒数。
    if (!(isFlatkeyVideoRequest(config) && duration === -1)) body.duration = duration;
    const taskType = arkTaskType(config, input);
    // omni_reference_task_type 是火山官方字段；灵智的接入文档里没有这个参数
    // （模式由 content[].role 自动判定），本地直连时不要发，免得被强校验拒掉。
    if (!anmiao && taskType) body.omni_reference_task_type = taskType;
    // 以下均为可选参数，只在用户显式启用时才写入。
    // 官方对参数是强校验，未启用就不传，避免旧模型（1.0 / 1.5）收到不支持的字段直接报错。
    // 灵智按秒通道对 seed / watermark / generate_audio / service_tier 等一律「收下但不生效」，
    // 发了只是徒增被强校验拒绝的风险，直接不发。
    if (!anmiao) {
        if (arkServiceTier(config, model) === "flex") body.service_tier = "flex";
        if (arkOutputFormat(config) === "mov") body.output_format = "mov";
        if (boolConfig(config.videoArkDraft, false)) body.draft = true;
        if (boolConfig(config.videoArkCameraFixed, false)) body.camera_fixed = true;
        if (boolConfig(config.videoArkReturnLastFrame, false)) body.return_last_frame = true;
        const seed = Number(String(config.videoArkSeed || "").trim());
        if (String(config.videoArkSeed || "").trim() !== "" && Number.isFinite(seed)) body.seed = Math.trunc(seed);
        if (supportsArkSeedanceAudio(model)) body.generate_audio = boolConfig(config.videoGenerateAudio, false);
    }
    // Base64 内联素材会显著撑大请求体，官方上限 64MB，超出直接给可操作的提示。
    if (JSON.stringify(body).length >= ARK_REQUEST_BODY_LIMIT) {
        throw new VideoRequestError("请求体超过火山方舟 64MB 上限：请减少参考素材数量，或配置 PUBLIC_BASE_URL 改用公网素材地址");
    }
    return body;
}

// Seedance 2.5 在首帧/首尾帧生视频任务中只接受 ratio=adaptive，
// 指定具体宽高比会被上游拒绝，这里直接对齐官方约束。
function arkRatioForRequest(model: string, size: string, hasFrame: boolean) {
    const ratio = normalizeSeedanceRatio(size);
    if (hasFrame && isArkSeedance25Model(model)) return "adaptive";
    return ratio;
}

function isArkSeedance25Model(model: string) {
    return modelKey(model).includes("seedance-2-5");
}

// 任务类型：用户显式选择优先；auto 时按素材推断 ——
// 图片与视频/音频混合属于官方「全模态参考生视频」，显式声明可避免 auto 误判成编辑/延长；
// 只有单类素材时才交回默认的 auto。
function arkTaskType(config: AiConfig, input: Required<VideoReferenceInput>) {
    const selected = String(config.videoArkTaskType || "auto").trim().toLowerCase();
    if (selected === "reference" || selected === "edit" || selected === "extend") return selected;
    if (input.references.length > 0 && (input.videoReferences.length > 0 || input.audioReferences.length > 0)) return "reference";
    return "";
}

// 离线推理（flex）价格约为在线推理的 50%，但官方明确 Seedance 2.0 / 2.0 fast 不支持。
function arkServiceTier(config: AiConfig, model: string) {
    if (String(config.videoArkServiceTier || "default").trim().toLowerCase() !== "flex") return "default";
    if (modelKey(model).includes("seedance-2-0")) return "default";
    return "flex";
}

function arkOutputFormat(config: AiConfig) {
    return String(config.videoArkOutputFormat || "mp4").trim().toLowerCase() === "mov" ? "mov" : "mp4";
}

// 火山方舟请求体上限：64MB（官方硬约束），Base64 内联会按 4/3 膨胀，必须留足余量。
const ARK_REQUEST_BODY_LIMIT = 64 * 1024 * 1024;

// 火山方舟素材库引用（预置虚拟人像 / 已授权真人素材）。
// 素材 ID 由火山平台签发，必须与 API Key 属于同一账号；官方要求以 asset:// 原样传入，
// 不能转成公网地址或 Base64，否则会丢失素材库的身份授权。
function arkAssetReferenceUrl(value?: string) {
    const text = String(value || "").trim();
    if (!text) return "";
    if (/^asset:\/\//i.test(text)) return text;
    // 用户可能只粘贴了素材 ID（asset-...），自动补齐协议前缀。
    if (/^asset-[0-9a-z-]+$/i.test(text)) return `asset://${text}`;
    return "";
}

// 素材是否引用了火山素材库（asset:// 或裸素材 ID）。
// 灵智等中转站无法透传这类账号级授权引用，需要提前拦下并给出可操作提示。
function hasArkAssetReference(item?: { url?: string; storageKey?: string }) {
    if (!item) return false;
    return Boolean(arkAssetReferenceUrl(item.url) || arkAssetReferenceUrl(item.storageKey));
}

// 把前端看到的模型名解析成上游真实 model 名。
// 中转站对外暴露计费 SKU（灵智 seedance-2.5-guanfang-anmiao），
// 但 Ark 接口只认火山真名（doubao-seedance-2-5-260628）。
// 映射表在渠道的 modelAliases 里配置，没配就原样返回。
function upstreamModelNameForChannel(channel: { modelAliases?: Record<string, string> } | undefined, model: string) {
    const name = String(model || "").trim();
    const aliases = channel?.modelAliases;
    if (!name || !aliases) return model;
    for (const [alias, upstream] of Object.entries(aliases)) {
        if (String(alias || "").trim().toLowerCase() === name.toLowerCase() && String(upstream || "").trim()) {
            return String(upstream).trim();
        }
    }
    return model;
}

async function arkReferenceImageUrl(image: ReferenceImage) {
    // 素材库引用优先：直接透传，不做公网化或内联。
    const assetUrl = arkAssetReferenceUrl(image.url) || arkAssetReferenceUrl(image.storageKey);
    if (assetUrl) return assetUrl;
    const resolvedUrl = await resolveImageUrl(image.storageKey, "");
    for (const url of [image.url, resolvedUrl, image.dataUrl]) {
        const publicUrl = publicHttpUrl(url);
        if (publicUrl) return publicUrl;
    }
    // 本地图片：优先转存成公网地址；失败再内联 Base64（官方允许，单张需 < 30MB）。
    const dataUrl = await imageToDataUrl(image);
    const file = await dataUrlToFile({ ...image, dataUrl });
    const uploaded = await uploadArkReferenceToPublicUrl(file, file.name || "reference.png", false).catch(() => "");
    if (uploaded) return uploaded;
    if (dataUrl.length >= ARK_REQUEST_BODY_LIMIT) {
        throw new VideoRequestError("图片过大无法内联传给上游：请在后端配置 PUBLIC_BASE_URL 走公网素材，或把图片压到 10MB 以内");
    }
    return dataUrl;
}

// 参考视频官方只接受公网 URL 或 asset:// 素材 ID，不支持 Base64（单文件最大 200MB）。
async function arkReferenceVideoUrl(video: ReferenceVideo) {
    // 素材库引用优先：asset:// 必须原样透传，否则丢失素材授权身份。
    const assetUrl = arkAssetReferenceUrl(video.url) || arkAssetReferenceUrl(video.storageKey);
    if (assetUrl) return assetUrl;
    const resolvedUrl = await resolveMediaUrl(video.storageKey, video.url);
    const publicUrl = publicHttpUrl(resolvedUrl) || publicHttpUrl(video.url);
    if (publicUrl) return publicUrl;
    const response = await authFetch(resolvedUrl || video.url).catch(() => null);
    if (!response || !response.ok) throw new VideoRequestError("参考视频读取失败，请重新上传后再试");
    const blob = await response.blob();
    try {
        return await uploadArkReferenceToPublicUrl(blob, video.name || `reference-${Date.now()}.mp4`, true);
    } catch (error) {
        const reason = error instanceof Error && error.message ? error.message : "转存失败";
        throw new VideoRequestError(`火山方舟的参考视频必须使用公网地址（官方不支持视频 Base64 内联）：${reason}`);
    }
}

// 参考音频支持 Base64 内联（单段 < 15MB），同样优先走公网地址。
async function arkReferenceAudioUrl(audio: ReferenceAudio) {
    // 素材库引用优先：asset:// 必须原样透传，否则丢失素材授权身份。
    const assetUrl = arkAssetReferenceUrl(audio.url) || arkAssetReferenceUrl(audio.storageKey);
    if (assetUrl) return assetUrl;
    const resolvedUrl = await resolveMediaUrl(audio.storageKey, audio.url);
    const publicUrl = publicHttpUrl(resolvedUrl) || publicHttpUrl(audio.url);
    if (publicUrl) return publicUrl;
    const response = await authFetch(resolvedUrl || audio.url).catch(() => null);
    if (!response || !response.ok) throw new VideoRequestError("参考音频读取失败，请重新上传后再试");
    const blob = await response.blob();
    const uploaded = await uploadArkReferenceToPublicUrl(blob, audio.name || `reference-${Date.now()}.mp3`, false).catch(() => "");
    if (uploaded) return uploaded;
    if (blob.size > SEEDANCE_REFERENCE_LIMITS.audioMaxBytes) {
        throw new VideoRequestError("参考音频超过 15MB 无法内联，请在后端配置 PUBLIC_BASE_URL 改用公网素材");
    }
    return blobToArkDataUrl(blob, "audio/mpeg");
}

function blobToArkDataUrl(blob: Blob, fallbackMimeType: string) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || "");
            if (!result.startsWith("data:")) return reject(new Error("参考素材读取失败"));
            const [header, payload] = [result.slice(0, result.indexOf(",")), result.slice(result.indexOf(",") + 1)];
            // 官方要求 MIME 小写，格式形如 data:audio/mpeg;base64,xxx。
            const normalizedHeader = header.includes("/") ? header.toLowerCase() : `data:${fallbackMimeType};base64`;
            resolve(`${normalizedHeader},${payload}`);
        };
        reader.onerror = () => reject(new Error("参考素材读取失败"));
        reader.readAsDataURL(blob);
    });
}

// 火山方舟在生成阶段会主动回源拉取参考素材，本地文件必须先变成公网可访问地址。
// 首选后端 /api/v1/media/references（数据留在自己服务器）；
// 该出口不可用（未配 PUBLIC_BASE_URL、只有 IPv6、上行打满）时，
// 自动兜底到公共文件托管换一条直链，全程对用户无感。
async function uploadArkReferenceToPublicUrl(blob: Blob, filename: string, allowPublicMirror: boolean) {
    const mirror = useMediaMirrorStore.getState();
    mirror.begin("正在为参考素材准备公网地址…");
    try {
        const selfHosted = await uploadReferenceToSelfHosted(blob, filename).catch((error) => {
            console.warn("本机素材出口不可用：", error);
            if (allowPublicMirror) {
                mirror.update("本机素材出口不可用，正在改用公共直链（x0.at / uguu.se）…");
            }
            return "";
        });
        if (selfHosted) return selfHosted;
        // 只有视频必须走公网直链（协议不支持 Base64）；图片 / 音频仍由调用方退回 Base64，
        // 不把可内联的素材也推到公开托管上。
        if (!allowPublicMirror) throw new Error("本机素材出口不可用，已回退到内联提交");
        return await mirrorPublicMediaBlob(blob, filename);
    } finally {
        mirror.end();
    }
}

async function uploadReferenceToSelfHosted(blob: Blob, filename: string) {
    const token = useUserStore.getState().token;
    const formData = new FormData();
    formData.append("file", blob, filename);
    const response = await authFetch("/api/v1/media/references", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
    });
    const payload = (await response.json().catch(() => null)) as { code?: number; msg?: string; data?: { url?: string } } | null;
    if (!response.ok || payload?.code !== 0 || !payload.data?.url) {
        throw new Error(payload?.msg || `参考素材转存失败：${response.status}`);
    }
    const url = publicHttpUrl(payload.data.url);
    // PUBLIC_BASE_URL 若填的是本机或内网地址，火山方舟同样回源不到，这里提前拦下并说明原因。
    if (!url) throw new Error("PUBLIC_BASE_URL 不是公网可访问地址，火山方舟无法回源拉取参考素材");
    return url;
}

// 公共托管兜底：后端按 PUBLIC_MIRROR_PROVIDERS 的顺序依次尝试，任一成功即返回直链。
async function mirrorPublicMediaBlob(blob: Blob, filename: string) {
    const formData = new FormData();
    formData.append("file", blob, filename);
    return postPublicMirror(formData);
}

// 生成产物兜底：让后端直接去拉上游地址再转存，避免浏览器二次下载。
async function mirrorPublicMediaUrl(url: string, filename: string) {
    return postPublicMirror(JSON.stringify({ url, filename }), "application/json");
}

async function postPublicMirror(body: FormData | string, contentType?: string) {
    const token = useUserStore.getState().token;
    if (!token) throw new Error("公共直链需要登录后使用");
    const response = await authFetch("/api/v1/media/public-mirror", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            ...(contentType ? { "Content-Type": contentType } : {}),
        },
        body,
    });
    const payload = (await response.json().catch(() => null)) as { code?: number; msg?: string; data?: { url?: string } } | null;
    if (!response.ok || payload?.code !== 0 || !payload.data?.url) {
        throw new Error(payload?.msg || `公共直链转存失败：${response.status}`);
    }
    return payload.data.url;
}

// 参考图 / 参考视频 / 参考音频（全模态参考生视频）仅 Seedance 2.5 与 2.0 系列支持。
function supportsArkReferenceMedia(model: string) {
    return modelKey(model).includes("seedance-2");
}

// 参考图 role=reference_image 同样仅 Seedance 2.5 / 2.0 系列支持；
// 1.5 pro 与 1.0 系列只能走首帧 / 首尾帧。
function supportsArkReferenceImage(model: string) {
    return supportsArkReferenceMedia(model);
}

// 首尾帧：仅 Seedance 1.0 pro fast 不支持尾帧，其余模型均支持首帧 + 尾帧。
function supportsArkLastFrame(model: string) {
    const key = modelKey(model);
    return !(key.includes("seedance-1-0") && key.includes("fast"));
}

function arkReferenceImageLimit(model: string) {
    return modelKey(model).includes("seedance-2-5") ? 30 : SEEDANCE_REFERENCE_LIMITS.images;
}

function arkReferenceVideoLimit(model: string) {
    return modelKey(model).includes("seedance-2-5") ? 10 : SEEDANCE_REFERENCE_LIMITS.videos;
}

function arkReferenceAudioLimit(model: string) {
    return modelKey(model).includes("seedance-2-5") ? 10 : SEEDANCE_REFERENCE_LIMITS.audios;
}

// 有声视频：Seedance 2.5 / 2.0 系列与 1.5 pro 支持 generate_audio。
function supportsArkSeedanceAudio(model: string) {
    const key = modelKey(model);
    return key.includes("seedance-2") || key.includes("seedance-1-5");
}

async function createGeminiVeoRequestBody(config: AiConfig, model: string, prompt: string, input: Required<VideoReferenceInput>) {
    if (input.videoReferences.length) throw new VideoRequestError("Gemini Veo 不支持普通参考视频，请移除后重试");
    if (input.audioReferences.length) throw new VideoRequestError("Gemini Veo 不支持参考音频，请移除后重试");
    if (input.lastFrame && !input.firstFrame) throw new VideoRequestError("请先添加首帧图片");
    const hasFrames = Boolean(input.firstFrame || input.lastFrame);
    if (hasFrames && input.references.length) throw new VideoRequestError("首尾帧模式不能与普通参考图同时使用");
    if ((input.lastFrame || input.references.length) && !isGeminiVeo31Model(model)) throw new VideoRequestError("当前 Veo 模型不支持尾帧或普通参考图");
    if (input.references.length > 3) throw new VideoRequestError("Veo 3.1 参考图最多 3 张");

    const instance: Record<string, unknown> = { prompt };
    if (input.firstFrame) instance.image = dataUrlToGeminiInlineData(await imageToDataUrl(input.firstFrame));
    if (input.lastFrame) instance.lastFrame = dataUrlToGeminiInlineData(await imageToDataUrl(input.lastFrame));
    if (input.references.length) {
        const images = await Promise.all(input.references.map(imageToDataUrl));
        instance.referenceImages = images.map((image) => ({ image: dataUrlToGeminiInlineData(image), referenceType: "asset" }));
    }
    const resolution = normalizeGeminiVideoResolution(config.vquality);
    const forceEightSeconds = resolution !== "720p" || hasFrames || input.references.length > 0;
    const aspectRatio = normalizeGeminiVideoRatio(config.size);
    return {
        model,
        instances: [instance],
        parameters: {
            ...(aspectRatio ? { aspectRatio } : {}),
            durationSeconds: normalizeGeminiVideoDuration(config.videoSeconds, forceEightSeconds),
            resolution,
        },
    };
}

function normalizeGeminiVideoResponse(payload: ApiVideoResponse): VideoResponse {
    const root = payload as unknown as Record<string, unknown>;
    if (typeof root.code === "number") return unwrapVideoResponse(payload);
    const name = firstString(root.name);
    const error = root.error && typeof root.error === "object" ? root.error as Record<string, unknown> : {};
    const videoUrl = geminiVideoUri(root);
    const done = root.done === true;
    return normalizeVideoResponse({
        ...root,
        id: name,
        task_id: name,
        status: Object.keys(error).length ? "failed" : done && videoUrl ? "completed" : done ? "failed" : "processing",
        progress: done ? 100 : 0,
        video_url: videoUrl,
        error: Object.keys(error).length ? { message: geminiErrorMessage(root, "视频生成失败") } : done && !videoUrl ? { message: "Gemini Veo 任务完成但没有返回视频地址" } : undefined,
    });
}

function geminiVideoUri(value: unknown, depth = 0): string {
    if (depth > 8 || value == null) return "";
    if (typeof value === "string") return /^https?:\/\//.test(value) ? value : "";
    if (Array.isArray(value)) return value.map((item) => geminiVideoUri(item, depth + 1)).find(Boolean) || "";
    if (typeof value !== "object") return "";
    const record = value as Record<string, unknown>;
    const direct = firstString(record.uri, record.videoUri, record.video_url, record.url);
    if (/^https?:\/\//.test(direct)) return direct;
    for (const item of Object.values(record)) {
        const found = geminiVideoUri(item, depth + 1);
        if (found) return found;
    }
    return "";
}

async function cacheProtectedGeminiVideo(config: AiConfig, model: string, task: VideoResponse) {
    const url = task.video_url || task.url || "";
    if (!isGeminiConfig(config, model) || !isCompletedVideoStatus(task.status) || task.storageKey || !url) return task;
    const localTaskId = task.id || task.task_id || "";
    const response = await authFetch(
        usesAccountProxy(config) ? `${aiApiUrl(config, `/videos/${encodeURIComponent(localTaskId)}/content`)}?model=${encodeURIComponent(model)}` : url,
        { headers: usesAccountProxy(config) ? aiHeaders(config) : geminiDirectHeaders(config) },
    );
    if (!response.ok) throw new VideoRequestError(`视频内容下载失败：${response.status}`, task);
    const media = await uploadMediaFile(await response.blob(), "generated-video");
    return { ...task, url: media.url, video_url: media.url, storageKey: media.storageKey };
}

function withoutVideoModel(body: FormData | Record<string, unknown>) {
    if (body instanceof FormData) return body;
    const { model: _model, ...nativeBody } = body;
    return nativeBody;
}

function isVideoEnvelope(payload: ApiVideoResponse): payload is ApiVideoEnvelope {
    return "code" in payload && typeof payload.code === "number";
}

function readAxiosError(error: unknown, fallback: string) {
    if (error instanceof VideoRequestError) return { message: humanizeVideoError(error.message), detail: error.detail || error.stack || error.message };
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        const responseData = error.response?.data;
        // flatkey 的错误体是 { code, message, data }，message 在顶层，必须一并读取。
        const message = responseData?.msg || responseData?.error?.message || responseData?.message || (error.response?.status ? `${fallback}：${error.response.status}` : fallback);
        return { message: humanizeVideoError(message), detail: responseData || error.message };
    }
    return { message: humanizeVideoError(error instanceof Error ? error.message : fallback), detail: error instanceof Error ? error.stack || error.message : error };
}

// 上游（尤其火山方舟）的错误原文多为英文，这里补一句可执行的中文说明，
// 否则用户只看到一行英文报错，不知道该改素材还是改配置。
const videoErrorHints: Array<{ pattern: RegExp; hint: string }> = [
    { pattern: /real person|PrivacyInformation/i, hint: "火山方舟不允许含真人人脸的参考素材。" },
    { pattern: /asset.{0,24}(not.{0,10}(found|exist)|invalid|expired|unauthorized|forbidden|permission|access denied)/i, hint: "素材库引用异常：请确认素材与当前渠道的 API Key 属于同一火山账号、素材 ID 填写完整（asset://asset-xxx），且授权仍在有效期内。" },
    { pattern: /SensitiveContent/i, hint: "素材触发了内容安全审核，请更换素材后重试。" },
    { pattern: /quota|insufficient|balance|arrears/i, hint: "账户额度或余额不足，请到渠道控制台确认模型已开通、线路有余额。" },
    { pattern: /(invalid|missing).{0,12}api.?key|AuthenticationError/i, hint: "API Key 无效或未携带，请在后台渠道配置里更新该渠道的 sk- 密钥。" },
    { pattern: /ModelNotOpen|not activated|InvalidModel|model.{0,14}not.{0,14}(found|exist)/i, hint: "模型不可用：请确认模型 ID 正确，且渠道的「模型名映射」把平台 SKU 映射成了上游真名（灵智需映射成 doubao-*）。" },
    { pattern: /content.{0,24}(type|format).{0,24}(not|invalid)|Unsupported/i, hint: "素材格式不被支持，请检查格式与体积是否符合火山方舟要求。" },
    // 必须加单词边界：旧写法让 /ratio/ 命中了 "gene(ratio)ns"，导致「通道不支持该接口」也被误判成参数越界。
    { pattern: /\b(?:resolution|ratio|duration)\b/i, hint: "参数超出该模型允许范围，请调整时长 / 分辨率 / 比例。" },
];

function humanizeVideoError(message: string) {
    const text = String(message || "").trim();
    if (!text) return text;
    // 已经带过中文说明时不再重复追加。
    if (text.includes("火山方舟不允许")) return text;

    // 真人检测错误必须区分图片还是视频：火山只报 content[N]，不翻译的话用户不知道该动哪个素材。
    if (/real person|PrivacyInformation/i.test(text)) {
        const target = /input video/i.test(text) ? "参考视频" : /input image/i.test(text) ? "参考图片" : "参考素材";
        return `${text}\n\n（火山方舟不允许${target}含真人人脸。若已用素材库（asset://）授权了同一素材，请在「参考内容」栏把原始的${target}断开 —— 原始素材和素材库素材同时提交仍会被整单拒绝；也可改用预置虚拟人像，或先对素材做去人脸处理。）`;
    }

    const hit = videoErrorHints.find((item) => item.pattern.test(text));
    if (!hit) return text;
    if (text.includes(hit.hint.slice(0, 12))) return text;
    return `${text}\n\n（${hit.hint}）`;
}

async function writeVideoAICallLog(config: AiConfig, model: string, endpoint: string, method: "GET" | "POST", startedAt: number, status: number, requestBody: string, responseBody: string, error: string) {
    if (config.channelMode !== "local" || usesAccountProxy(config)) return;
    const token = useUserStore.getState().token;
    if (!token) return;
    const channel = localChannelForActiveModel(config);
    await authFetch("/api/v1/ai-logs", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
            endpoint,
            method,
            model,
            channelId: channel?.id || config.activeChannelId || "",
            channelName: channel?.name || "本地直连",
            status,
            durationMs: Date.now() - startedAt,
            credits: 0,
            requestBody,
            responseBody,
            error,
        }),
    }).catch(() => { });
}

function summarizeVideoRequestBody(value: unknown) {
    if (value instanceof FormData) {
        const fields: Record<string, string[]> = {};
        const files: Array<{ field: string; name: string; size: number; type: string }> = [];
        value.forEach((item, key) => {
            if (item instanceof File) {
                files.push({ field: key, name: item.name, size: item.size, type: item.type });
                return;
            }
            fields[key] = [...(fields[key] || []), String(item)];
        });
        return { fields, files };
    }
    return value;
}

function formatErrorDetail(detail: unknown) {
    if (detail == null) return "";
    if (typeof detail === "string") return detail;
    try {
        return JSON.stringify(detail, null, 2);
    } catch {
        return String(detail);
    }
}

function stringifyLogPayload(value: unknown) {
    if (typeof value === "string") return value;
    try {
        const cloned = JSON.parse(JSON.stringify(value)) as unknown;
        redactLogMedia(cloned);
        return JSON.stringify(cloned, null, 2);
    } catch {
        return String(value || "");
    }
}

function redactLogMedia(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
        value.forEach(redactLogMedia);
        return;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        const item = record[key];
        if (typeof item === "string" && (item.startsWith("data:image/") || item.startsWith("data:video/") || item.startsWith("data:audio/") || item.includes("data:image/") || item.includes("data:video/") || item.includes("data:audio/") || item.length > 2048 && looksLikeBase64(item))) {
            record[key] = `[redacted media/string len=${item.length}]`;
            continue;
        }
        redactLogMedia(item);
    }
}

function looksLikeBase64(value: string) {
    return /^[A-Za-z0-9+/=]+$/.test(value.slice(0, 200));
}

function normalizeVideoResponse(value: unknown): VideoResponse {
    const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    const id = firstString(record.id, record.request_id, record.task_id, record.video_id, firstTaskId(record));
    return {
        ...(record as VideoResponse),
        id,
        task_id: firstString(record.task_id, record.id),
        video_id: firstString(record.video_id),
        source_id: firstString(record.source_id, record.sourceId),
        sourceId: firstString(record.sourceId, record.source_id),
        channelId: firstString(record.channelId, record.channel_id),
        userChannelId: firstString(record.userChannelId, record.user_channel_id),
        channelName: firstString(record.channelName, record.channel_name),
        status: firstString(record.status, record.state, record.task_status),
        video_url: firstString(record.video_url, record.videoUrl, record.remixed_from_video_id, record.output_url, record.download_url, firstVideoUrl(record)),
        progress: typeof record.progress === "number" ? record.progress : (typeof record.progress === "string" ? parseFloat(record.progress) : undefined),
    };
}

function buildVideoGenerationResult(task: VideoResponse, url: string, durationMs: number): VideoGenerationResult {
    const size = parseVideoSize((task as Record<string, unknown>).size);
    return { id: task.id, url, durationMs, width: size.width, height: size.height, bytes: 0, mimeType: "video/mp4", task };
}

function parseVideoSize(value: unknown) {
    const match = typeof value === "string" ? value.match(/^(\d+)x(\d+)$/) : null;
    return { width: match ? Number(match[1]) : 1280, height: match ? Number(match[2]) : 720 };
}

function firstString(...values: unknown[]) {
    return values.find((value): value is string => typeof value === "string" && !!value.trim())?.trim() || "";
}

function isCompletedVideoStatus(status?: string) {
    return ["completed", "complete", "done", "succeeded", "success"].includes((status || "").toLowerCase());
}

function isFailedVideoStatus(status?: string) {
    return ["failed", "fail", "error", "cancelled", "canceled"].includes((status || "").toLowerCase());
}

function videoPayloadErrorMessage(value: unknown): string {
    const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    if (typeof record.code === "number" && record.code !== 0) return firstString(record.msg, record.message, nestedMessage(record.error)) || "视频下载失败";
    if (typeof record.code === "string" && /fail|error/i.test(record.code)) return firstString(nestedMessage(record.error), record.msg, record.message, record.code);
    return firstString(nestedMessage(record.error));
}

function nestedMessage(value: unknown) {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object") return "";
    return firstString((value as Record<string, unknown>).message);
}

function firstVideoUrl(value: unknown, depth = 0): string {
    if (depth > 5 || value == null) return "";
    if (typeof value === "string") return /^https?:\/\//.test(value) ? value : "";
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = firstVideoUrl(item, depth + 1);
            if (found) return found;
        }
        return "";
    }
    if (typeof value !== "object") return "";
    const record = value as Record<string, unknown>;
    const direct = firstString(record.video_url, record.videoUrl, record.url, record.remixed_from_video_id, record.output_url, record.download_url, record.file_url);
    if (/^https?:\/\//.test(direct)) return direct;
    // video_url 也可能是对象或数组（例如 Flatkey 的 content[].video_url.url），继续往里找。
    for (const key of ["video_url", "videoUrl"]) {
        const found = firstVideoUrl(record[key], depth + 1);
        if (found) return found;
    }
    for (const key of ["video_result", "video", "data", "output", "result", "content", "metadata"]) {
        const found = firstVideoUrl(record[key], depth + 1);
        if (found) return found;
    }
    return "";
}

function firstTaskId(value: unknown, depth = 0): string {
    if (depth > 4 || value == null) return "";
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = firstTaskId(item, depth + 1);
            if (found) return found;
        }
        return "";
    }
    if (typeof value !== "object") return "";
    const record = value as Record<string, unknown>;
    const direct = firstString(record.id, record.request_id, record.task_id, record.video_id);
    if (direct) return direct;
    for (const key of ["data", "result", "output", "video"]) {
        const found = firstTaskId(record[key], depth + 1);
        if (found) return found;
    }
    return "";
}

// 兼容旧版 video/page.tsx 的导出名
export type { VideoGenerationResult as VideoGenerationTask };

export async function pollVideoGenerationTask(taskId: string): Promise<VideoResponse> {
    const config = { channelMode: "remote" as const, model: "", videoModel: "" } as AiConfig;
    const token = useUserStore.getState().token;
    if (!token) throw new Error("请先登录");
    const response = await axios.get<ApiVideoEnvelope>(aiApiUrl(config, `/videos/${encodeURIComponent(taskId)}?model=`), { headers: { Authorization: `Bearer ${token}` } });
    return unwrapVideoResponse(response.data);
}

export function storeGeneratedVideo(result: VideoGenerationResult) {
    return result;
}
