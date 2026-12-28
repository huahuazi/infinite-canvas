/** 任务状态轮询连续失败多少次后判定为失败（按 5 秒一次约 60 秒）。 */
export const CANVAS_POLL_FAILURE_LIMIT = 12;

/** 记录一次轮询失败；达到上限时清空计数并返回 shouldFail=true。 */
export function recordCanvasPollFailure(counts: Map<string, number>, nodeId: string, limit = CANVAS_POLL_FAILURE_LIMIT) {
    const count = (counts.get(nodeId) || 0) + 1;
    if (count < limit) {
        counts.set(nodeId, count);
        return { count, shouldFail: false };
    }
    counts.delete(nodeId);
    return { count, shouldFail: true };
}

/** 任意一次轮询成功就把连续失败计数清零。 */
export function recordCanvasPollSuccess(counts: Map<string, number>, nodeId: string) {
    counts.delete(nodeId);
}

export function formatCanvasPollFailure(detail: string) {
    return `任务状态查询连续失败（${detail}），请检查网络或登录状态后重试`;
}

/**
 * 请求发出后是否还允许写回状态：effect 已清理（取消）或画布已切换到别的项目时返回 false。
 * 失效请求即使晚到，也不能覆盖新项目 / 新状态。
 */
export function isCanvasPollRequestCurrent(cancelled: boolean, loadedProjectId: string | null, projectId: string) {
    return !cancelled && loadedProjectId === projectId;
}
