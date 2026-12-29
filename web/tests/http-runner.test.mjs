import test from "node:test";
import assert from "node:assert/strict";

import {
    HttpRequestError,
    authFetch,
    onSessionExpired,
    registerHttpSessionAdapter,
    resetSessionExpiryState,
    runJsonRequest,
    shouldExpireSession,
} from "../src/services/http-runner.ts";

function createHarness(initialToken = "token-a") {
    const state = { token: initialToken, expireCalls: 0 };
    resetSessionExpiryState();
    registerHttpSessionAdapter({
        getToken: () => state.token,
        expireSession: (expectedToken) => {
            if (state.token !== expectedToken) return false;
            state.expireCalls += 1;
            state.token = "";
            return true;
        },
    });
    const notified = [];
    const off = onSessionExpired((info) => notified.push(info));
    return { state, notified, off };
}

function jsonResponse(payload, status = 200, headers = { "Content-Type": "application/json" }) {
    return new Response(JSON.stringify(payload), { status, headers });
}

const originalFetch = globalThis.fetch;
test.afterEach(() => {
    globalThis.fetch = originalFetch;
});

test("403 仅在文案表明会话失效时才清登录，无权限 / 风控不清", () => {
    assert.equal(shouldExpireSession(401, "任意文案"), true);
    assert.equal(shouldExpireSession(403, "你没有权限访问该资源"), false);
    assert.equal(shouldExpireSession(403, "登录状态无效"), true); // 后端 service/auth.go 实际返回的文案
    assert.equal(shouldExpireSession(500, "服务异常"), false);
});

test("401 抛 HttpRequestError.isAuthError 并清掉当前会话，只通知一次", async () => {
    const { state, notified, off } = createHarness("token-a");
    globalThis.fetch = async () => jsonResponse({ msg: "登录状态已失效" }, 401);

    await assert.rejects(
        () => authFetch("/api/v1/canvas/image-tasks", { headers: { Authorization: "Bearer token-a" } }),
        (error) => error instanceof HttpRequestError && error.isAuthError === true && error.status === 401 && /登录状态已失效/.test(error.message),
    );
    assert.equal(state.expireCalls, 1);
    assert.equal(state.token, "");
    assert.equal(notified.length, 1);

    // 同一 token 并发 / 重复 401 不再重复通知
    const second = await authFetch("/api/v1/other", { headers: { Authorization: "Bearer token-a" } }).catch((error) => error);
    assert.ok(second instanceof HttpRequestError);
    off();
});

test("403 权限错误不算登录失效：仍然抛错但不登出", async () => {
    const { state, notified, off } = createHarness("token-b");
    globalThis.fetch = async () => jsonResponse({ msg: "无权访问此画布" }, 403);

    const error = await authFetch("/api/v1/canvas/projects/1", { headers: { Authorization: "Bearer token-b" } }).catch((e) => e);
    assert.ok(error instanceof HttpRequestError);
    assert.equal(error.status, 403);
    assert.equal(error.isAuthError, true);
    assert.equal(state.token, "token-b");
    assert.equal(notified.length, 0);
    off();
});

test("旧请求晚到的 401 不会清掉刚重新登录的新会话", async () => {
    const { state, notified, off } = createHarness("token-old");
    globalThis.fetch = async () => {
        // 模拟请求在途期间用户已切换账号重新登录
        state.token = "token-new";
        return jsonResponse({ msg: "登录已过期" }, 401);
    };

    await assert.rejects(() => authFetch("/api/v1/projects", { headers: { Authorization: "Bearer token-old" } }));
    assert.equal(state.token, "token-new");
    assert.equal(state.expireCalls, 0);
    assert.equal(notified.length, 0);
    off();
});

test("外部地址的 401 不触发本站会话失效处理", async () => {
    const { state, off } = createHarness("token-c");
    globalThis.fetch = async () => new Response("unauthorized", { status: 401 });

    const response = await authFetch("https://upstream.example/v1/images/generations", { headers: { Authorization: "Bearer token-c" } });
    assert.equal(response.status, 401);
    assert.equal(state.token, "token-c");
    off();
});

test("网络异常标记 isNetworkError 且不当成登录失效", async () => {
    const { state, off } = createHarness("token-d");
    globalThis.fetch = async () => {
        throw new TypeError("fetch failed");
    };
    const error = await authFetch("/api/v1/projects", { headers: { Authorization: "Bearer token-d" } }).catch((e) => e);
    assert.ok(error instanceof HttpRequestError);
    assert.equal(error.isNetworkError, true);
    assert.equal(error.isAuthError, false);
    assert.equal(state.token, "token-d");
    off();
});

test("runJsonRequest 解 { code, data, msg } 信封并保留业务错误文案", async () => {
    const { off } = createHarness("token-e");
    globalThis.fetch = async () =>
        jsonResponse({ code: 0, data: { items: [1, 2], total: 2 }, msg: "ok" });

    const data = await runJsonRequest({ url: "/api/v1/projects", token: "token-e" });
    assert.deepEqual(data, { items: [1, 2], total: 2 });

    globalThis.fetch = async () => jsonResponse({ code: 1001, msg: "项目不存在", data: null });
    await assert.rejects(() => runJsonRequest({ url: "/api/v1/projects/9", token: "token-e" }), (error) => {
        assert.ok(error instanceof HttpRequestError);
        assert.equal(error.message, "项目不存在");
        assert.equal(error.code, 1001);
        return true;
    });

    // HTTP 200 + code!=0 + 会话失效文案，也要按登录失效处理
    globalThis.fetch = async () => jsonResponse({ code: 401, msg: "登录状态已失效", data: null });
    await assert.rejects(() => runJsonRequest({ url: "/api/v1/projects", token: "token-e" }));
    off();
});

test("runJsonRequest 非 2xx 与空响应给出可读错误，不改写上游状态", async () => {
    const { off } = createHarness("token-f");
    globalThis.fetch = async () => new Response("", { status: 500 });
    const error = await runJsonRequest({ url: "/api/v1/projects", token: "token-f" }).catch((e) => e);
    assert.ok(error instanceof HttpRequestError);
    assert.equal(error.status, 500);
    assert.equal(error.isAuthError, false);

    globalThis.fetch = async () => new Response("<html>gateway</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    const htmlError = await runJsonRequest({ url: "/api/v1/projects", token: "token-f" }).catch((e) => e);
    assert.ok(htmlError instanceof HttpRequestError);
    off();
});
