/**
 * 跨页面桥梁：工作流（/workflows）→ 画布（/canvas/[id]）
 *
 * 两个页面路由不同，无法直接 import 通信。这里用同源 BroadcastChannel 做实时、单向传递；
 * 同时把消息写进同源 localStorage「收件箱」，直到目标画布确认收到（ackWorkflowImages）才删除：
 *  - 目标画布没开着 / 被刷新 / 稍后才打开，结果都不会丢；
 *  - 消息带 targetProjectId，画布按 projectId 精确投递，不会串到别的画布；
 *  - 消息带唯一 id，重复投递（广播 + 收件箱补投）由订阅端去重；
 *  - 收件箱、回执统一按稳定用户 ID（游客用独立本地会话）隔离，切换账号不会串消息。
 *
 * 逐图接收回执：
 *  - 画布只有在真正确认图片节点已插入 / 已存在后，才调用 recordWorkflowImageReceipt 落回执；
 *  - 回执持久化到 localStorage，刷新后可用 hasWorkflowImageReceipt 查询；
 *  - 同页通过订阅回调即时通知，跨标签通过 BroadcastChannel + storage 事件通知。
 *
 * 通道约定：
 *  - 工作流页：postWorkflowImages(images, targetProjectId?) 推送生成结果并记账
 *  - 画布页：subscribeWorkflowImages(callback) 监听广播 + 补投收件箱；处理完调用 ackWorkflowImages([id])
 */

import { getWorkflowIdentityScope } from "@/components/workflows/workflow-identity";

export type CanvasWorkflowImage = {
    /** 结果图片的稳定 id：同一张图被重复投递时画布用节点 id 去重，避免生成重复节点 */
    imageId?: string;
    imageUrl: string;
    storageKey?: string;
    prompt?: string;
    workflowName?: string;
    width?: number;
    height?: number;
};

export type CanvasWorkflowImagesMessage = {
    __canvasWorkflow: true;
    /** 消息唯一 id：同一批结果重复到达时用于去重与 ack */
    id: string;
    /** 目标画布 projectId；缺省表示任意打开着的画布都可以接收（兼容旧版消息） */
    targetProjectId?: string;
    /** 账号 / 本机会话隔离键；缺省视为旧版消息 */
    scopeKey?: string;
    images: CanvasWorkflowImage[];
    sentAt: number;
};

/** 目标画布确认某张工作流图片已落成图片节点（插入成功或节点已存在）后的逐图回执。 */
export type CanvasWorkflowImageReceipt = {
    targetProjectId: string;
    /** 与 targetProjectId 同值，兼容按 projectId 读取的事件消费者 */
    projectId: string;
    imageId: string;
    receivedAt: number;
};

export type WorkflowImageReceiptListener = (receipt: { targetProjectId: string; imageId: string }) => void;

type ReceiptBroadcastMessage = {
    __canvasWorkflowReceipt: true;
    scopeKey: string;
    receipt: CanvasWorkflowImageReceipt;
};

type ReceiptListenerEntry = {
    scope: string;
    listener: WorkflowImageReceiptListener;
};

const CHANNEL_NAME = "infinite-canvas:workflow-to-canvas";
const RECEIPT_CHANNEL_NAME = "infinite-canvas:workflow-image-receipts";
const INBOX_STORAGE_KEY = "infinite-canvas:workflow-inbox";
const RECEIPTS_STORAGE_KEY = "infinite-canvas:workflow-image-receipts";
const INBOX_LIMIT = 30;
const RECEIPT_LIMIT = 2000;

const receiptListeners = new Set<ReceiptListenerEntry>();

/** 与创作 / 电商任务共用同一身份作用域；身份未就绪或账号 user.id 未知时返回空串，调用方等待。 */
function getSessionScope() {
    return getWorkflowIdentityScope();
}

function inboxStorageKey(scope: string) {
    return `${INBOX_STORAGE_KEY}:${scope}`;
}

function receiptsStorageKey(scope: string) {
    return `${RECEIPTS_STORAGE_KEY}:${scope}`;
}

function getChannel(): BroadcastChannel | null {
    if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
    try {
        return new BroadcastChannel(CHANNEL_NAME);
    } catch {
        return null;
    }
}

function getReceiptChannel(): BroadcastChannel | null {
    if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
    try {
        return new BroadcastChannel(RECEIPT_CHANNEL_NAME);
    } catch {
        return null;
    }
}

function isValidMessage(data: unknown): data is CanvasWorkflowImagesMessage {
    if (!data || typeof data !== "object") return false;
    const message = data as Partial<CanvasWorkflowImagesMessage>;
    return message.__canvasWorkflow === true && Array.isArray(message.images);
}

// 收件箱把旧版消息（没有 id）补一个 id 后统一处理
function normalizeMessage(data: CanvasWorkflowImagesMessage): CanvasWorkflowImagesMessage {
    return {
        ...data,
        id: typeof data.id === "string" && data.id ? data.id : `wf-legacy-${data.sentAt || Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        images: data.images.filter(Boolean),
        sentAt: typeof data.sentAt === "number" ? data.sentAt : Date.now(),
    };
}

function readInbox(scope = getSessionScope()): CanvasWorkflowImagesMessage[] {
    if (typeof window === "undefined" || !scope) return [];
    try {
        const raw = window.localStorage.getItem(inboxStorageKey(scope));
        if (!raw) return [];
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isValidMessage).map(normalizeMessage);
    } catch {
        return [];
    }
}

function writeInbox(messages: CanvasWorkflowImagesMessage[], scope = getSessionScope()) {
    if (typeof window === "undefined" || !scope) return;
    try {
        const key = inboxStorageKey(scope);
        if (!messages.length) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, JSON.stringify(messages.slice(-INBOX_LIMIT)));
    } catch {
        // localStorage 不可用（隐私模式 / 配额满）时退化为纯广播，不阻塞投递
    }
}

function normalizeReceipt(value: unknown): CanvasWorkflowImageReceipt | null {
    if (!value || typeof value !== "object") return null;
    const raw = value as Partial<CanvasWorkflowImageReceipt> & { projectId?: unknown; targetProjectId?: unknown };
    const targetProjectId = typeof raw.targetProjectId === "string" && raw.targetProjectId
        ? raw.targetProjectId
        : typeof raw.projectId === "string"
            ? raw.projectId
            : "";
    const imageId = typeof raw.imageId === "string" ? raw.imageId : "";
    if (!targetProjectId || !imageId) return null;
    return {
        targetProjectId,
        projectId: targetProjectId,
        imageId,
        receivedAt: typeof raw.receivedAt === "number" ? raw.receivedAt : 0,
    };
}

function parseStoredReceipts(raw: string | null): CanvasWorkflowImageReceipt[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.map(normalizeReceipt).filter((receipt): receipt is CanvasWorkflowImageReceipt => Boolean(receipt));
    } catch {
        return [];
    }
}

function readReceipts(scope = getSessionScope()): CanvasWorkflowImageReceipt[] {
    if (typeof window === "undefined" || !scope) return [];
    try {
        return parseStoredReceipts(window.localStorage.getItem(receiptsStorageKey(scope)));
    } catch {
        return [];
    }
}

function writeReceipts(receipts: CanvasWorkflowImageReceipt[], scope = getSessionScope()) {
    if (typeof window === "undefined" || !scope) return false;
    try {
        const key = receiptsStorageKey(scope);
        if (!receipts.length) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, JSON.stringify(receipts.slice(-RECEIPT_LIMIT)));
        return true;
    } catch {
        // 写入失败不能算成功：不通知、不落回执，由调用方保留收件箱消息等待重试
        return false;
    }
}

function receiptEventKey(receipt: CanvasWorkflowImageReceipt) {
    return `${receipt.targetProjectId}\u0000${receipt.imageId}\u0000${receipt.receivedAt}`;
}

function notifyLocalReceipt(scope: string, receipt: CanvasWorkflowImageReceipt) {
    receiptListeners.forEach((entry) => {
        if (entry.scope !== scope) return;
        try {
            // 固定发送对象载荷：只带 targetProjectId / imageId，保持稳定 ID 且兼容只读对象的监听方。
            entry.listener({ targetProjectId: receipt.targetProjectId, imageId: receipt.imageId });
        } catch {
            // 单个监听器异常不能影响其他订阅者 / 画布落库
        }
    });
}

function broadcastReceipt(scope: string, receipt: CanvasWorkflowImageReceipt) {
    const channel = getReceiptChannel();
    if (!channel) return;
    try {
        const message: ReceiptBroadcastMessage = { __canvasWorkflowReceipt: true, scopeKey: scope, receipt };
        channel.postMessage(message);
    } catch {
        // 广播失败时其他标签页仍可通过 storage 事件收到通知
    } finally {
        channel.close();
    }
}

/**
 * 画布侧：确认某张工作流图片已经落成图片节点（插入成功或已存在）后记录逐图回执。
 * 返回是否已持久化成功；localStorage 写入失败时返回 false，调用方不应 ack 收件箱消息。
 */
export function recordWorkflowImageReceipt(targetProjectId: string, imageId: string): boolean {
    if (typeof window === "undefined") return false;
    const project = typeof targetProjectId === "string" ? targetProjectId.trim() : "";
    const image = typeof imageId === "string" ? imageId.trim() : "";
    if (!project || !image) return false;
    const scope = getSessionScope();
    if (!scope) return false;
    const receipts = readReceipts(scope);
    const existingIndex = receipts.findIndex((receipt) => receipt.targetProjectId === project && receipt.imageId === image);
    const previous = existingIndex >= 0 ? receipts[existingIndex] : null;
    // 同一张图再次被画布确认（重送时节点已存在）：刷新回执时间并重新通知，
    // receivedAt 单调递增，保证事件 key 变化，不会被跨页去重误判为旧事件吞掉。
    const receipt: CanvasWorkflowImageReceipt = {
        targetProjectId: project,
        projectId: project,
        imageId: image,
        receivedAt: Math.max(Date.now(), previous ? previous.receivedAt + 1 : 0),
    };
    const nextReceipts = existingIndex >= 0
        ? [...receipts.filter((_, index) => index !== existingIndex), receipt]
        : [...receipts, receipt];
    if (!writeReceipts(nextReceipts, scope)) return false;
    notifyLocalReceipt(scope, receipt);
    broadcastReceipt(scope, receipt);
    return true;
}

/** 读取当前身份下指定「目标画布 + 图片」的最新回执；没有则返回 null。 */
export function getWorkflowImageReceipt(targetProjectId: string, imageId: string): CanvasWorkflowImageReceipt | null {
    if (typeof window === "undefined") return null;
    const project = typeof targetProjectId === "string" ? targetProjectId.trim() : "";
    const image = typeof imageId === "string" ? imageId.trim() : "";
    if (!project || !image) return null;
    const scope = getSessionScope();
    if (!scope) return null;
    const receipts = readReceipts(scope);
    for (let index = receipts.length - 1; index >= 0; index -= 1) {
        const receipt = receipts[index];
        if (receipt.targetProjectId === project && receipt.imageId === image) return receipt;
    }
    return null;
}

/** 工作流侧：查询目标画布是否已记录某张图片的接收回执（支持刷新后查询）。 */
export function hasWorkflowImageReceipt(targetProjectId: string, imageId: string): boolean {
    return getWorkflowImageReceipt(targetProjectId, imageId) !== null;
}

/**
 * 工作流侧：订阅逐图接收回执。
 * 同页回执通过本地监听即时通知；跨标签页通过 BroadcastChannel + storage 事件通知并去重。
 * 回调始终接收对象 { targetProjectId, imageId }；返回取消订阅函数。
 */
export function subscribeWorkflowImageReceipts(listener: (receipt: { targetProjectId: string; imageId: string }) => void): () => void {
    if (typeof window === "undefined" || typeof listener !== "function") return () => undefined;
    const scope = getSessionScope();
    if (!scope) return () => undefined;
    const entry: ReceiptListenerEntry = { scope, listener };
    receiptListeners.add(entry);

    const seenExternalEvents = new Map<string, number>();
    const callListener = (receipt: CanvasWorkflowImageReceipt, origin: "broadcast" | "storage") => {
        if (getSessionScope() !== scope) return;
        const key = receiptEventKey(receipt);
        if (seenExternalEvents.has(key)) return;
        seenExternalEvents.set(key, Date.now());
        if (seenExternalEvents.size > 200) {
            const cutoff = Date.now() - 60_000;
            seenExternalEvents.forEach((timestamp, eventKey) => {
                if (timestamp < cutoff) seenExternalEvents.delete(eventKey);
            });
        }
        try {
            listener({ targetProjectId: receipt.targetProjectId, imageId: receipt.imageId });
        } catch {
            // 单个监听器异常不能打断后续通知
        }
    };

    const channel = getReceiptChannel();
    const handleChannelMessage = (event: MessageEvent) => {
        const data = event.data as unknown;
        if (!data || typeof data !== "object") return;
        const envelope = data as Partial<ReceiptBroadcastMessage>;
        let raw: unknown = data;
        if (envelope.__canvasWorkflowReceipt === true) {
            if (envelope.scopeKey !== scope) return;
            raw = envelope.receipt;
        }
        const receipt = normalizeReceipt(raw);
        if (!receipt) return;
        callListener(receipt, "broadcast");
    };
    channel?.addEventListener("message", handleChannelMessage);

    const handleStorage = (event: StorageEvent) => {
        if (event.key !== receiptsStorageKey(scope)) return;
        const previousKeys = new Set(parseStoredReceipts(event.oldValue).map(receiptEventKey));
        parseStoredReceipts(event.newValue).forEach((receipt) => {
            if (!previousKeys.has(receiptEventKey(receipt))) callListener(receipt, "storage");
        });
    };
    window.addEventListener("storage", handleStorage);

    let active = true;
    return () => {
        if (!active) return;
        active = false;
        receiptListeners.delete(entry);
        if (channel) {
            channel.removeEventListener("message", handleChannelMessage);
            channel.close();
        }
        window.removeEventListener("storage", handleStorage);
    };
}

/**
 * 工作流侧：把一批生成结果推送到画布页。
 * @param targetProjectId 目标画布 projectId；传了就只有该画布会接收
 * 返回一个可选的清理函数（当前实现消息已落收件箱，无需清理）。
 */
export function postWorkflowImages(images: CanvasWorkflowImage[], targetProjectId?: string): () => void {
    const validImages = images.filter((image) => image && (image.imageUrl || image.storageKey));
    if (!validImages.length) return () => undefined;
    const scope = getSessionScope();
    if (!scope) return () => undefined;
    const message: CanvasWorkflowImagesMessage = {
        __canvasWorkflow: true,
        id: `wf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        targetProjectId: targetProjectId || undefined,
        scopeKey: scope,
        images: validImages,
        sentAt: Date.now(),
    };
    // 先记账再广播：广播送达前页面就被关掉也不会丢
    writeInbox([...readInbox(scope), message], scope);
    const channel = getChannel();
    if (!channel) return () => undefined;
    try {
        channel.postMessage(message);
    } finally {
        // 发送完即可关闭本端通道（监听端不受影响）
        channel.close();
    }
    return () => undefined;
}

/**
 * 画布侧：确认已收到并落进画布的消息，从收件箱删除（下次打开画布不再重复补投）。
 * 属于别的 projectId 的消息不要 ack，留给目标画布打开时接收。
 */
export function ackWorkflowImages(messageIds: string[]) {
    const ids = new Set(messageIds.filter(Boolean));
    if (!ids.size) return;
    const scope = getSessionScope();
    if (!scope) return;
    const inbox = readInbox(scope);
    const remaining = inbox.filter((message) => !ids.has(message.id));
    if (remaining.length !== inbox.length) writeInbox(remaining, scope);
}

/**
 * 画布侧：订阅工作流推送。返回取消订阅函数。
 * 订阅时会先把收件箱里未确认的消息补投一遍（页面刷新 / 稍后打开画布不丢）。
 * 回调把图片真正落进画布并记录逐图回执后调用 ackWorkflowImages([message.id])；没 ack 的消息留在收件箱，下次打开画布继续补投。
 * 已在非 Next 服务端环境（SSR）安全降级为 no-op。
 */
export function subscribeWorkflowImages(callback: (images: CanvasWorkflowImage[], message: CanvasWorkflowImagesMessage) => void | boolean | Promise<void | boolean>): () => void {
    if (typeof window === "undefined") return () => undefined;
    const scope = getSessionScope();
    if (!scope) return () => undefined;
    const seen = new Set<string>();
    const deliver = (raw: CanvasWorkflowImagesMessage) => {
        if (getSessionScope() !== scope) return;
        const message = normalizeMessage(raw);
        if (message.scopeKey && message.scopeKey !== scope) return;
        if (seen.has(message.id)) return;
        seen.add(message.id);
        const retry = () => {
            seen.delete(message.id);
        };
        try {
            const result = callback(message.images, message);
            if (result === false) {
                retry();
                return;
            }
            if (result && typeof (result as Promise<unknown>).catch === "function") {
                // 回调失败 / 返回 false 时允许同一会话内后续重投（例如收件箱补投 / 广播重复到达）再次尝试，而不是被 seen 永久拦住。
                (result as Promise<unknown>).then(
                    (value) => {
                        if (value === false) retry();
                    },
                    () => retry(),
                );
            }
        } catch {
            // 回调自行负责错误提示；失败的消息允许后续重投
            retry();
        }
    };
    const inbox = readInbox(scope);
    inbox.forEach(deliver);
    const channel = getChannel();
    if (!channel) return () => undefined;
    const handleMessage = (event: MessageEvent) => {
        const data = event.data as unknown;
        if (!isValidMessage(data)) return;
        deliver(data);
    };
    channel.addEventListener("message", handleMessage);
    return () => {
        channel.removeEventListener("message", handleMessage);
        channel.close();
    };
}
