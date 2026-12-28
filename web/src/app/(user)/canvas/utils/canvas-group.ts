import { CanvasNodeType, type CanvasNodeData } from "../types";

export const GROUP_PADDING = 24;

export function getNodeBounds(nodes: CanvasNodeData[]) {
    return nodes.reduce(
        (bounds, node) => ({
            left: Math.min(bounds.left, node.position.x),
            top: Math.min(bounds.top, node.position.y),
            right: Math.max(bounds.right, node.position.x + node.width),
            bottom: Math.max(bounds.bottom, node.position.y + node.height),
        }),
        { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
}

// 判断节点中心点是否落在分组范围内（判断「拖进分组」的唯一口径，findGroupDropTarget / snapNodesIntoGroup / findContainingGroupId 共用）
export function isNodeCenterInGroup(node: CanvasNodeData, group: CanvasNodeData) {
    const centerX = node.position.x + node.width / 2;
    const centerY = node.position.y + node.height / 2;
    return centerX >= group.position.x && centerX <= group.position.x + group.width && centerY >= group.position.y && centerY <= group.position.y + group.height;
}

// 多选拖动结束：逐个重算已移动的非分组节点归属；移出原分组的节点清空 groupId。
// 不能只处理落进 targetGroup 的节点，否则同批中拖出旧组的节点会残留旧 groupId。
export function reassignMovedNodesToGroups(movedIds: Set<string>, nodes: CanvasNodeData[]) {
    return nodes.map((node) => {
        if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
        const groupId = findContainingGroupId(node, nodes);
        return node.metadata?.groupId === groupId ? node : { ...node, metadata: { ...node.metadata, groupId } };
    });
}

export function findGroupDropTarget(movedIds: Set<string>, nodes: CanvasNodeData[]) {
    if (nodes.some((node) => movedIds.has(node.id) && node.type === CanvasNodeType.Group)) return null;

    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    return [...nodes].reverse().find((group) => {
        if (group.type !== CanvasNodeType.Group || movedIds.has(group.id)) return false;
        return movingNodes.some((node) => isNodeCenterInGroup(node, group));
    }) || null;
}

export function snapNodesIntoGroup(movedIds: Set<string>, nodes: CanvasNodeData[], group: CanvasNodeData) {
    // 先逐个重算本批已移动节点的归属（移出旧组的先清空），再只收编「中心点真的落在分组里」的节点：
    // 多选拖动时只要有一个节点碰到分组，旧实现会把同批里所有节点（哪怕远在分组外）全部吸进分组。
    const reassignedNodes = reassignMovedNodesToGroups(movedIds, nodes);
    const snapIds = new Set(
        reassignedNodes
            .filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group && isNodeCenterInGroup(node, group))
            .map((node) => node.id),
    );
    if (!snapIds.size) return normalizeCanvasGroups(reassignedNodes);

    const bounds = getNodeBounds(reassignedNodes.filter((node) => snapIds.has(node.id)));
    const left = group.position.x + GROUP_PADDING;
    const top = group.position.y + GROUP_PADDING;
    const right = group.position.x + group.width - GROUP_PADDING;
    const bottom = group.position.y + group.height - GROUP_PADDING;
    const dx = bounds.left < left ? left - bounds.left : bounds.right > right ? right - bounds.right : 0;
    const dy = bounds.top < top ? top - bounds.top : bounds.bottom > bottom ? bottom - bounds.bottom : 0;

    const nextNodes = reassignedNodes.map((node) => {
        if (!snapIds.has(node.id)) return node;
        return {
            ...node,
            position: { x: node.position.x + dx, y: node.position.y + dy },
            metadata: { ...node.metadata, groupId: group.id },
        };
    });
    return normalizeCanvasGroups(nextNodes);
}

// 分组归属以成员的 metadata.groupId 为准；分组节点上的 childIds / memberIds 只是反向引用缓存。
// 这里统一做一次对账：
// - 成员 groupId 指向不存在（或非分组）节点时清掉悬空引用；
// - 只保留真实成员的 childIds，避免删成员后还残留 id；
// - 成员数为 0 的空分组直接移除，避免画布上留下空框。
export function normalizeCanvasGroups(nodes: CanvasNodeData[]) {
    const groupIds = new Set(nodes.filter((node) => node.type === CanvasNodeType.Group).map((node) => node.id));
    const withMembership = nodes.map((node) => {
        if (node.type === CanvasNodeType.Group) return node;
        const groupId = node.metadata?.groupId;
        if (!groupId || groupIds.has(groupId)) return node;
        return { ...node, metadata: { ...node.metadata, groupId: undefined } };
    });
    const memberIdsByGroup = new Map<string, string[]>();
    withMembership.forEach((node) => {
        if (node.type === CanvasNodeType.Group) return;
        const groupId = node.metadata?.groupId;
        if (!groupId || groupId === node.id) return;
        const ids = memberIdsByGroup.get(groupId) || [];
        ids.push(node.id);
        memberIdsByGroup.set(groupId, ids);
    });
    return withMembership.flatMap((node) => {
        if (node.type !== CanvasNodeType.Group) return [node];
        const memberIds = memberIdsByGroup.get(node.id) || [];
        if (!memberIds.length) return [];
        const metadata = { ...node.metadata, childIds: memberIds };
        if (Array.isArray(node.metadata?.memberIds)) metadata.memberIds = memberIds;
        return [{ ...node, metadata }];
    });
}

// 把指定成员移出所属分组（如取消编组 / 拖出分组）：
// 只清空被移出成员自己的 groupId，其他未移出成员的 groupId 保持不变；空分组会自动移除。
export function detachNodesFromGroups(nodes: CanvasNodeData[], nodeIds: Iterable<string>) {
    const targetIds = new Set(nodeIds);
    const nextNodes = nodes.map((node) => {
        if (node.type === CanvasNodeType.Group || !targetIds.has(node.id) || !node.metadata?.groupId) return node;
        return { ...node, metadata: { ...node.metadata, groupId: undefined } };
    });
    return normalizeCanvasGroups(nextNodes);
}

// 删除成员时同步清理所属分组的 childIds 等引用；删除分组本身时清掉成员指向它的悬空 groupId。
// 最后一个成员被删除后，分组会自动消失（不保留空分组）。
export function cleanupGroupsAfterNodeRemoval(nodes: CanvasNodeData[], removedNodeIds: Iterable<string>) {
    const removedIds = new Set(removedNodeIds);
    return normalizeCanvasGroups(nodes.filter((node) => !removedIds.has(node.id)));
}

export const ungroupNodes = detachNodesFromGroups;
export const removeNodesFromGroups = detachNodesFromGroups;
export const removeNodesAndCleanupGroups = cleanupGroupsAfterNodeRemoval;

export function findContainingGroupId(node: CanvasNodeData, nodes: CanvasNodeData[]) {
    return [...nodes].reverse().find((group) => group.type === CanvasNodeType.Group && isNodeCenterInGroup(node, group))?.id;
}
