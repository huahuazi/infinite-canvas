"use client";

import { useMemo } from "react";

import { useUserStore } from "@/stores/use-user-store";

const GUEST_SESSION_STORAGE_KEY = "infinite-canvas:workflow-local-session";
let guestSessionIdMemory = "";

/** 非加密稳定哈希，仅用于隔离本地存储命名空间；不把账号 ID / 令牌原文写进 key。 */
export function hashWorkflowIdentity(value: string) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
        hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
    }
    return (hash >>> 0).toString(36);
}

function getGuestSessionId() {
    if (typeof window === "undefined") return "";
    try {
        const existing = window.localStorage.getItem(GUEST_SESSION_STORAGE_KEY);
        if (existing) return existing;
        const created = `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        window.localStorage.setItem(GUEST_SESSION_STORAGE_KEY, created);
        return created;
    } catch {
        if (!guestSessionIdMemory) guestSessionIdMemory = `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        return guestSessionIdMemory;
    }
}

export type WorkflowIdentityState = {
    token?: string | null;
    userId?: string | null;
    isReady?: boolean;
};

/**
 * 统一身份作用域：
 * - 账号只使用稳定的 user.id（令牌刷新不变），不再用 token 哈希兜底；
 * - 游客使用跨刷新稳定的本地会话 ID，与账号完全隔离；
 * - 身份未就绪，或已持有 token 但尚未拿到 user.id 时返回空串，调用方先等待，绝不猜作用域。
 */
export function resolveWorkflowIdentityScope(input: WorkflowIdentityState): string {
    if (typeof window === "undefined") return "";
    if (!input.isReady) return "";
    const token = typeof input.token === "string" ? input.token.trim() : "";
    if (token) {
        const userId = typeof input.userId === "string" ? input.userId.trim() : "";
        if (!userId) return "";
        return `account-${hashWorkflowIdentity(`user:${userId}`)}`;
    }
    const guestSessionId = getGuestSessionId();
    if (!guestSessionId) return "";
    return `guest-${hashWorkflowIdentity(guestSessionId)}`;
}

/** 非 React 环境（桥、任务引擎异步回调）读取当前作用域；未就绪返回空串。 */
export function getWorkflowIdentityScope(): string {
    if (typeof window === "undefined") return "";
    const state = useUserStore.getState();
    return resolveWorkflowIdentityScope({
        token: state.token,
        userId: state.user?.id,
        isReady: state.isReady,
    });
}

export function useWorkflowIdentityScope(): string {
    const token = useUserStore((state) => state.token);
    const userId = useUserStore((state) => state.user?.id || "");
    const isReady = useUserStore((state) => state.isReady);
    return useMemo(() => resolveWorkflowIdentityScope({ token, userId, isReady }), [token, userId, isReady]);
}

export function scopedWorkflowStorageKey(baseKey: string, scope: string): string {
    return scope ? `${baseKey}:${scope}` : "";
}

export function scopedWorkflowTaskStoreKey(baseKey: string, scope: string): string | null {
    return scope ? `${baseKey}:${scope}` : null;
}
