// 兼容服务层旧引用路径：认证接口统一走 services/api/auth，会话失效处理统一走 http-runner。
export { AUTH_TOKEN_KEY, fetchCurrentUser, login, register } from "./api/auth";
export type { AuthPayload, AuthSession, AuthUser, UserRole } from "./api/auth";
export {
    HttpRequestError,
    authFetch,
    ensureAxiosAuthInterceptor,
    expireSessionForToken,
    getCurrentSessionToken,
    handleAuthFailure,
    isAuthStatus,
    onSessionExpired,
    registerHttpSessionAdapter,
    resetSessionExpiryState,
    runJsonRequest,
    shouldExpireSession,
} from "./http-runner";
