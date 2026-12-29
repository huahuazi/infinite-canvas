import test from "node:test";
import assert from "node:assert/strict";

import {
    cleanupGroupsAfterNodeRemoval,
    detachNodesFromGroups,
    isNodeCenterInGroup,
    normalizeCanvasGroups,
    reassignMovedNodesToGroups,
    snapNodesIntoGroup,
} from "../src/app/(user)/canvas/utils/canvas-group.ts";

const node = (id, x, y, width = 100, height = 100, extra = {}) => ({
    id,
    type: "image",
    position: { x, y },
    width,
    height,
    metadata: {},
    ...extra,
});

const group = (id, x, y, width, height, metadata = {}) => ({
    id,
    type: "group",
    position: { x, y },
    width,
    height,
    metadata,
});

test("归位对账：清掉悬空 groupId、重建 childIds、移除空分组", () => {
    const nodes = [
        group("g1", 0, 0, 400, 400, { childIds: ["a", "ghost"] }),
        node("a", 10, 10, 100, 100, { metadata: { groupId: "g1" } }),
        node("b", 500, 500, 100, 100, { metadata: { groupId: "missing-group" } }),
        group("g2", 900, 900, 200, 200, { childIds: ["b"] }),
    ];
    const next = normalizeCanvasGroups(nodes);

    assert.equal(next.some((item) => item.id === "g2"), false, "空分组应被移除");
    const g1 = next.find((item) => item.id === "g1");
    assert.deepEqual(g1.metadata.childIds, ["a"], "childIds 只保留真实成员");
    const b = next.find((item) => item.id === "b");
    assert.equal(b.metadata.groupId, undefined, "悬空 groupId 应被清空");
});

test("删除成员 / 删除分组后不留悬空成员或空分组", () => {
    const nodes = [
        group("g1", 0, 0, 400, 400, {}),
        node("a", 10, 10, 100, 100, { metadata: { groupId: "g1" } }),
        node("b", 200, 200, 100, 100, { metadata: { groupId: "g1" } }),
    ];
    const afterRemoveA = cleanupGroupsAfterNodeRemoval(nodes, ["a"]);
    const g1 = afterRemoveA.find((item) => item.id === "g1");
    assert.deepEqual(g1.metadata.childIds, ["b"]);

    const afterRemoveAll = cleanupGroupsAfterNodeRemoval(afterRemoveA, ["b"]);
    assert.equal(afterRemoveAll.some((item) => item.id === "g1"), false, "最后一个成员被删后分组应消失");

    const afterRemoveGroup = cleanupGroupsAfterNodeRemoval(nodes, ["g1"]);
    assert.equal(afterRemoveGroup.some((item) => item.id === "g1"), false);
    afterRemoveGroup.forEach((item) => assert.equal(item.metadata?.groupId, undefined, "删分组后成员不应残留 groupId"));
});

test("取消编组只清目标成员，其他成员仍留在分组里；全部分离后空分组消失", () => {
    const nodes = [
        group("g1", 0, 0, 500, 500, {}),
        node("a", 10, 10, 100, 100, { metadata: { groupId: "g1" } }),
        node("b", 20, 20, 100, 100, { metadata: { groupId: "g1" } }),
    ];
    const one = detachNodesFromGroups(nodes, ["a"]);
    assert.equal(one.find((item) => item.id === "a").metadata.groupId, undefined);
    assert.equal(one.find((item) => item.id === "b").metadata.groupId, "g1");
    assert.deepEqual(one.find((item) => item.id === "g1").metadata.childIds, ["b"]);

    const both = detachNodesFromGroups(one, ["b"]);
    assert.equal(both.some((item) => item.id === "g1"), false);
});

test("多选拖动：只有中心落在分组里的节点被吸进去，同批拖出旧组的节点清空 groupId", () => {
    const groups = [group("g1", 0, 0, 400, 400), group("g2", 600, 0, 400, 400)];
    const a = node("a", 50, 50, 100, 100, { metadata: { groupId: "g1" } }); // 已拖到 g2 的外面（g1 区域附近但居中判断稍后验证）
    const b = node("b", 650, 50, 100, 100); // 拖进 g2
    const c = node("c", 1200, 1200, 100, 100); // 远处，不在任何分组
    // a 的当前位置：中心 (100,100) 仍在 g1 内；把它挪出 g1
    const movedA = { ...a, position: { x: 420, y: 420 } };
    const nodes = [...groups, movedA, b, c];

    const target = snapNodesIntoGroup(new Set(["a", "b", "c"]), nodes, groups[1]);
    assert.equal(target.find((item) => item.id === "b").metadata.groupId, "g2", "中心落在目标分组的节点应被吸进");
    assert.equal(target.find((item) => item.id === "b").metadata.groupId, "g2");
    assert.equal(target.find((item) => item.id === "a").metadata.groupId, undefined, "拖出旧组的节点应清空旧 groupId");
    assert.equal(target.find((item) => item.id === "c").metadata.groupId, undefined, "同批里不在分组的节点不应被一起吸进");

    // 未移动节点的归属不被重算
    const untouched = reassignMovedNodesToGroups(new Set(["b"]), nodes);
    assert.equal(untouched.find((item) => item.id === "a").metadata.groupId, "g1");
});

test("分组判定用节点中心点，边界值含端点", () => {
    const g = group("g", 0, 0, 200, 200);
    assert.equal(isNodeCenterInGroup(node("n", -50, 50, 100, 100), g), true); // 中心 x=0 在左边界
    assert.equal(isNodeCenterInGroup(node("n", 151, 50, 100, 100), g), false); // 中心 x=201 超出
    assert.equal(isNodeCenterInGroup(node("n", 40, 40, 100, 100), g), true);
});
