import test from "node:test";
import assert from "node:assert/strict";

// 模块顶层不一定访问 window，但游客会话 ID 读写 localStorage，这里先给个最小桩。
const storage = new Map();
globalThis.window = {
    localStorage: {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
    },
};

const {
    hashWorkflowIdentity,
    resolveWorkflowIdentityScope,
    scopedWorkflowStorageKey,
    scopedWorkflowTaskStoreKey,
} = await import("../src/components/workflows/workflow-identity.ts");

test("身份未就绪，或有 token 但未拿到 userId 时返回空串，绝不猜作用域", () => {
    assert.equal(resolveWorkflowIdentityScope({ isReady: false, token: "t", userId: "u1" }), "");
    assert.equal(resolveWorkflowIdentityScope({ isReady: true, token: "t", userId: "" }), "");
    assert.equal(resolveWorkflowIdentityScope({ isReady: true, token: "t" }), "");
});

test("账号作用域只跟 userId 走，token 刷新不换命名空间，且不泄露明文", () => {
    const first = resolveWorkflowIdentityScope({ isReady: true, token: "token-1", userId: "user-42" });
    const refreshed = resolveWorkflowIdentityScope({ isReady: true, token: "token-2", userId: "user-42" });
    const other = resolveWorkflowIdentityScope({ isReady: true, token: "token-1", userId: "user-99" });

    assert.match(first, /^account-[a-z0-9]+$/);
    assert.equal(first, refreshed);
    assert.notEqual(first, other);
    assert.equal(first.includes("user-42"), false);
    assert.equal(first.includes("token"), false);
});

test("游客使用稳定的本地会话 ID，与账号作用域完全隔离", () => {
    const guest1 = resolveWorkflowIdentityScope({ isReady: true, token: "", userId: "" });
    const guest2 = resolveWorkflowIdentityScope({ isReady: true, token: "", userId: "" });
    const account = resolveWorkflowIdentityScope({ isReady: true, token: "t", userId: "u1" });
    assert.match(guest1, /^guest-[a-z0-9]+$/);
    assert.equal(guest1, guest2, "同一浏览器会话内游客作用域应稳定");
    assert.notEqual(guest1, account);
});

test("未就绪时存储 key 为空 / null，调用方等待而不是写到共同命名空间", () => {
    assert.equal(scopedWorkflowStorageKey("infinite-canvas:ecommerce-tasks-v1", ""), "");
    assert.equal(scopedWorkflowTaskStoreKey("infinite-canvas:ecommerce-tasks-v1", ""), null);
    const scope = resolveWorkflowIdentityScope({ isReady: true, token: "t", userId: "u1" });
    assert.equal(scopedWorkflowStorageKey("base", scope), `base:${scope}`);
    assert.equal(scopedWorkflowTaskStoreKey("base", scope), `base:${scope}`);
    assert.match(hashWorkflowIdentity("user:x"), /^[a-z0-9]+$/);
});
