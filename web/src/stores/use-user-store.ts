"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

import { AUTH_TOKEN_KEY, fetchCurrentUser, login, register, type AuthPayload, type AuthUser } from "@/services/api/auth";
import { registerHttpSessionAdapter } from "@/services/http-runner";

function errorStatus(error: unknown) {
    if (!error || typeof error !== "object") return undefined;
    const candidate = error as { status?: unknown; response?: { status?: unknown } };
    const status = candidate.status ?? candidate.response?.status;
    return typeof status === "number" ? status : undefined;
}

type UserStore = {
    token: string;
    user: AuthUser | null;
    isReady: boolean;
    isLoading: boolean;
    setSession: (token: string, user: AuthUser) => void;
    clearSession: () => void;
    /** 仅当当前 token 仍等于 expectedToken 时才清空；并发 401 或旧请求不会清掉新登录。 */
    expireSession: (expectedToken?: string) => boolean;
    hydrateUser: () => Promise<void>;
    login: (payload: AuthPayload) => Promise<AuthUser>;
    register: (payload: AuthPayload) => Promise<AuthUser>;
};

export const useUserStore = create<UserStore>()(
    persist(
        (set, get) => ({
            token: "",
            user: null,
            isReady: false,
            isLoading: false,
            setSession: (token, user) => set({ token, user, isReady: true }),
            clearSession: () => set({ token: "", user: null, isReady: true }),
            expireSession: (expectedToken) => {
                let expired = false;
                set((state) => {
                    if (!state.token) return state;
                    if (expectedToken !== undefined && state.token !== expectedToken) return state;
                    expired = true;
                    return { token: "", user: null, isReady: true, isLoading: false };
                });
                return expired;
            },
            hydrateUser: async () => {
                const token = get().token;
                if (!token) {
                    set({ user: null, isReady: true });
                    return;
                }
                set({ isLoading: true });
                const isSameSession = () => get().token === token;
                try {
                    const user = await fetchCurrentUser(token);
                    // 请求期间可能已退出或切换账号：旧会话的用户信息绝不能写进新会话。
                    if (!isSameSession()) return;
                    if (user.role === "guest") {
                        set({ token: "", user: null, isReady: true, isLoading: false });
                        return;
                    }
                    set({ user, isReady: true, isLoading: false });
                } catch (error) {
                    if (!isSameSession()) return;
                    // 只有明确的 401 才代表 token 失效；网络抖动 / 服务 5xx / 403 权限不足
                    // 不能把本地有效登录清掉，保留 token 等待下次请求重试。
                    if (errorStatus(error) === 401) {
                        set((state) => {
                            if (state.token !== token) return state;
                            return { token: "", user: null, isReady: true, isLoading: false };
                        });
                        return;
                    }
                    set({ isReady: true, isLoading: false });
                }
            },
            login: async (payload) => {
                set({ isLoading: true });
                try {
                    const session = await login(payload);
                    set({ token: session.token, user: session.user, isReady: true, isLoading: false });
                    return session.user;
                } catch (error) {
                    set({ isLoading: false });
                    throw error;
                }
            },
            register: async (payload) => {
                set({ isLoading: true });
                try {
                    const session = await register(payload);
                    set({ token: session.token, user: session.user, isReady: true, isLoading: false });
                    return session.user;
                } catch (error) {
                    set({ isLoading: false });
                    throw error;
                }
            },
        }),
        {
            name: AUTH_TOKEN_KEY,
            partialize: (state) => ({ token: state.token }),
            onRehydrateStorage: () => (state) => {
                if (state) state.isReady = false;
            },
        },
    ),
);

// 把 store 的会话能力注册给共享请求执行器（避免 http-runner 反向依赖 store 形成初始化环）。
registerHttpSessionAdapter({
    getToken: () => useUserStore.getState().token,
    expireSession: (expectedToken) => useUserStore.getState().expireSession(expectedToken),
});
