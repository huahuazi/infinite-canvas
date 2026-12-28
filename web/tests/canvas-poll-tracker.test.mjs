import test from "node:test";
import assert from "node:assert/strict";

import {
    CANVAS_POLL_FAILURE_LIMIT,
    formatCanvasPollFailure,
    isCanvasPollRequestCurrent,
    recordCanvasPollFailure,
    recordCanvasPollSuccess,
} from "../src/app/(user)/canvas/utils/canvas-poll-tracker.ts";

test("轮询连续失败达到上限才翻转失败，成功一次就清零", () => {
    const counts = new Map();
    for (let i = 1; i < CANVAS_POLL_FAILURE_LIMIT; i += 1) {
        const result = recordCanvasPollFailure(counts, "node-1");
        assert.equal(result.shouldFail, false);
        assert.equal(result.count, i);
    }
    recordCanvasPollSuccess(counts, "node-1");
    assert.equal(counts.has("node-1"), false);
    // 恢复后重新累计，不会沿用之前的失败次数
    const afterRecovery = recordCanvasPollFailure(counts, "node-1");
    assert.equal(afterRecovery.count, 1);
    assert.equal(afterRecovery.shouldFail, false);
    for (let i = 1; i < CANVAS_POLL_FAILURE_LIMIT - 1; i += 1) recordCanvasPollFailure(counts, "node-1");
    const flipped = recordCanvasPollFailure(counts, "node-1");
    assert.equal(flipped.shouldFail, true);
    assert.equal(counts.has("node-1"), false);
    assert.match(formatCanvasPollFailure("HTTP 500"), /任务状态查询连续失败（HTTP 500）/);
});

test("失效请求晚到：已取消或已切换项目时不再允许写回状态", () => {
    assert.equal(isCanvasPollRequestCurrent(false, "project-a", "project-a"), true);
    assert.equal(isCanvasPollRequestCurrent(true, "project-a", "project-a"), false);
    assert.equal(isCanvasPollRequestCurrent(false, null, "project-a"), false);
    assert.equal(isCanvasPollRequestCurrent(false, "project-b", "project-a"), false);
});
