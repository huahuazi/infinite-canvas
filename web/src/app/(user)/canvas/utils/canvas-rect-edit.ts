"use client";

// 框选修改 —— 主流程编排（画笔版）
// 用户用画笔涂抹多个区域，每块配文字描述，合成为一张「标记图」发给 image-2 编辑。
// 标记图合成：原图铺底，每个区域在自己的离屏图层上「半透明色 → destination-in 按 mask 裁剪」
// 再叠回原图（不能直接在画布上 destination-in，否则后一个区域会把前面区域的高亮擦掉）。
// 每个区域独立显色 + 大号数字编号（AI 依据数字编号对应 prompt 中的"标记区域 N"）。

import type { MattingRect } from "@/lib/explode/segment-matting";

export type RectEditItem = {
    id: string;
    maskCanvas?: HTMLCanvasElement; // 画笔涂抹选区（原图尺寸）
    bbox?: MattingRect; // 归一化包围盒（无 mask 时用）
    prompt: string;
};

export type RectEditMarkerOptions = {
    width: number;
    height: number;
    regionColors?: string[];
};

const DEFAULT_REGION_COLORS = ["#f58220", "#2f80ff", "#e24b4a", "#1d9e75", "#854f0b", "#993556", "#185fa5", "#534ab7"];

// 标记图里的单个区域（已按目标像素尺寸解析好的选区）
type MarkedRegionShape =
    | { kind: "mask"; mask: HTMLCanvasElement; bounds: MattingRect }
    | { kind: "rect"; rect: MattingRect; bounds: MattingRect };

export type MarkedRegion = {
    index: number;
    color: string;
    bounds: MattingRect;
};

// 合成标记图：原图打底 + 每个区域独立成层（半透明高亮 + 编号）再依次叠加。
// 关键点：每个区域必须在自己的离屏图层里做 destination-in 裁剪，再 source-over 叠回原图。
// 旧实现直接在画布上做 destination-in，后一个区域会把前面区域的高亮整块擦掉（多区域只剩最后一个可见）。
export async function buildMarkedReference(source: string, items: RectEditItem[], options: RectEditMarkerOptions): Promise<string> {
    const width = Math.max(1, Math.round(options.width));
    const height = Math.max(1, Math.round(options.height));
    const image = await loadMarkedReferenceImage(source);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("读取标记图失败");
    ctx.drawImage(image, 0, 0, width, height);

    const palette = options.regionColors && options.regionColors.length ? options.regionColors : DEFAULT_REGION_COLORS;
    const regions: MarkedRegion[] = [];

    items.forEach((item, index) => {
        const color = palette[index % palette.length];
        // 遮罩为空（没有笔迹）时退回 bbox；两者都没有就整项跳过，不画高亮也不画编号。
        const shape = resolveRegionShape(item, width, height);
        if (!shape) return;

        const layer = document.createElement("canvas");
        layer.width = width;
        layer.height = height;
        const layerCtx = layer.getContext("2d");
        if (!layerCtx) return;

        if (shape.kind === "mask") {
            layerCtx.save();
            layerCtx.fillStyle = hexWithAlpha(color, 0.45);
            layerCtx.fillRect(0, 0, width, height);
            layerCtx.globalCompositeOperation = "destination-in";
            layerCtx.drawImage(shape.mask, 0, 0, width, height);
            layerCtx.restore();
            // 沿涂抹形状画实线轮廓，标出精确修改边界
            drawMaskOutline(layerCtx, shape.mask, width, height, color);
        } else {
            layerCtx.save();
            layerCtx.fillStyle = hexWithAlpha(color, 0.45);
            layerCtx.fillRect(shape.rect.x, shape.rect.y, shape.rect.width, shape.rect.height);
            layerCtx.strokeStyle = color;
            layerCtx.lineWidth = Math.max(2, Math.round(Math.min(width, height) / 300));
            layerCtx.setLineDash([6, 5]);
            layerCtx.strokeRect(shape.rect.x, shape.rect.y, shape.rect.width, shape.rect.height);
            layerCtx.restore();
        }

        ctx.drawImage(layer, 0, 0);
        regions.push({ index, color, bounds: shape.bounds });
    });

    // 一个区域都没画出来（遮罩为空且没有 bbox）时直接报错：
    // 否则会返回一张没有任何高亮的原图，模型却被告知「修改高亮区域」，只会悄悄生成错图。
    if (!regions.length) throw new Error("没有可修改的区域：请先在画面上涂抹要处理的位置");

    // 统一画大号数字编号（画在所有色块之上，保证可见）；编号沿用条目在 items 中的位置（与 prompt 的「标记区域 N」一致）
    regions.forEach((region) => {
        drawRegionNumber(ctx, region.color, String(region.index + 1), region.bounds, width, height);
    });

    return canvas.toDataURL("image/png");
}

function loadMarkedReferenceImage(source: string) {
    return new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.crossOrigin = "anonymous";
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("读取原图失败"));
        image.src = source;
    });
}

// 解析单个条目的选区（目标图像素坐标）：
//   1) 遮罩有笔迹 → 缩放到目标尺寸后按 alpha 取包围盒
//   2) 遮罩为空 / 没有遮罩 → 退回归一化 bbox
//   3) 都没有 → null（调用方跳过该条目）
function resolveRegionShape(item: RectEditItem, width: number, height: number): MarkedRegionShape | null {
    const mask = item.maskCanvas;
    if (mask && mask.width > 0 && mask.height > 0) {
        const scaled = document.createElement("canvas");
        scaled.width = width;
        scaled.height = height;
        const scaledCtx = scaled.getContext("2d");
        if (scaledCtx) {
            scaledCtx.imageSmoothingEnabled = true;
            scaledCtx.drawImage(mask, 0, 0, width, height);
            const bounds = measureMaskBounds(scaled);
            if (bounds) return { kind: "mask", mask: scaled, bounds };
        }
        // 空遮罩：没有可高亮的像素，继续尝试 bbox，避免整项消失/编号跑到左上角。
    }
    const rect = normalizeRegionRect(item.bbox, width, height);
    if (rect) return { kind: "rect", rect, bounds: rect };
    return null;
}

// 计算遮罩里有笔迹像素的包围盒（遮罩自身像素坐标）；没有任何 alpha > 阈值 的像素时返回 null。
export function measureMaskBounds(maskCanvas: HTMLCanvasElement): MattingRect | null {
    const { width, height } = maskCanvas;
    if (!width || !height) return null;
    const ctx = maskCanvas.getContext("2d");
    if (!ctx) return null;
    let data: Uint8ClampedArray;
    try {
        data = ctx.getImageData(0, 0, width, height).data;
    } catch {
        return null;
    }
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
        const rowOffset = y * width * 4;
        for (let x = 0; x < width; x += 1) {
            if (data[rowOffset + x * 4 + 3] > MASK_ALPHA_THRESHOLD) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    if (maxX < minX || maxY < minY) return null;
    return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

const MASK_ALPHA_THRESHOLD = 8;

// 归一化 bbox（0~1）→ 目标图像素矩形；bbox 缺失/非法/退化为零面积时返回 null。
export function normalizeRegionRect(bbox: MattingRect | undefined, width: number, height: number): MattingRect | null {
    if (!bbox) return null;
    const values = [bbox.x, bbox.y, bbox.width, bbox.height];
    if (!values.every((value) => Number.isFinite(value))) return null;
    if (bbox.width <= 0 || bbox.height <= 0) return null;
    const x = clamp(bbox.x, 0, 1) * width;
    const y = clamp(bbox.y, 0, 1) * height;
    const w = clamp(bbox.width, 0.02, 1) * width;
    const h = clamp(bbox.height, 0.02, 1) * height;
    const rectWidth = Math.min(w, width - x);
    const rectHeight = Math.min(h, height - y);
    if (rectWidth < 1 || rectHeight < 1) return null;
    return { x, y, width: rectWidth, height: rectHeight };
}

// 在区域左上角画大号编号（彩色底 + 白字 + 白描边，确保 AI 可见可读）
function drawRegionNumber(ctx: CanvasRenderingContext2D, color: string, label: string, rect: MattingRect, canvasWidth: number, canvasHeight: number) {
    ctx.save();
    const fontSize = Math.max(30, Math.round(Math.min(canvasWidth, canvasHeight) / 26));
    ctx.font = `bold ${fontSize}px sans-serif`;
    const metrics = ctx.measureText(label);
    const pad = Math.round(fontSize * 0.4);
    const bw = metrics.width + pad * 2;
    const bh = fontSize + pad * 1.6;
    const bx = clamp(rect.x, 4, Math.max(4, canvasWidth - bw - 4));
    const by = clamp(rect.y, 4, Math.max(4, canvasHeight - bh - 4));
    // 白描边让编号在任意背景下可见
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(5, Math.round(fontSize / 5));
    ctx.strokeStyle = "rgba(255,255,255,0.95)";
    ctx.textBaseline = "middle";
    ctx.strokeText(label, bx + pad, by + bh / 2 + 2);
    // 彩色底
    ctx.fillStyle = color;
    ctx.fillRect(bx - 3, by - 3, bw + 6, bh + 6);
    // 白字
    ctx.fillStyle = "#fff";
    ctx.fillText(label, bx + pad, by + bh / 2 + 2);
    ctx.restore();
}

// 组装多区域修改 prompt —— 措辞对齐「局部编辑」验证可行的直白风格
// 不用"数字 N 对区域 N"的抽象映射，直接用「颜色名 + 编号」双锚定：
// 每个区域是什么颜色我明确告诉模型（颜色视觉识别比读数字可靠得多），
// 编号仅作为辅助区分。
// marked[i] 表示第 i 个条目在标记图里真的画出来了（见 isRectEditItemMarked）；
// 没画出来的条目不写进 prompt，避免模型去找一个图上根本不存在的编号 / 颜色区域。
export function buildRectEditPrompt(items: RectEditItem[], marked?: boolean[]): string {
    const regionLines = items
        .map((item, index) => ({ item, index }))
        .filter(({ index }) => !marked || marked[index])
        .map(({ item, index }) => {
            const colorName = regionColorName(index % REGION_COLOR_NAMES.length);
            const prompt = item.prompt.trim();
            return `${colorName}区域（编号${index + 1}标记处）：${prompt}`;
        });

    const lines = [
        "参考图中被彩色高亮覆盖的区域是需要修改的位置，不同区域用不同颜色区分，颜色只是编辑标记。",
        "修改要求（按你看到的各颜色区域对应）：",
        ...regionLines,
        "要求：",
        "- 只修改被彩色高亮覆盖的区域，且严格按上面各颜色区域的要求分别修改",
        "- 彩色高亮只是编辑标记，不要保留在最终图像中",
        "- 未标记区域的构图、人物、文字、光影和风格保持不变",
    ];
    return lines.join("\n");
}

// 区域颜色 → 中文颜色名（与标记图渲染色一致，辅助模型锚定）
const REGION_COLOR_NAMES = ["橙色", "蓝色", "红色", "绿色", "棕色", "紫红色", "深蓝色", "紫色"];
function regionColorName(index: number): string {
    return REGION_COLOR_NAMES[index % REGION_COLOR_NAMES.length];
}

// 该条目在标记图里是否会被画出来：遮罩有笔迹，或者有合法的 bbox（与 resolveRegionShape 的判定保持一致）。
// 调用方用它在拼 prompt 时跳过画不出来的条目，保证 prompt 里的编号/颜色与图上标记一一对应。
export function isRectEditItemMarked(item: RectEditItem): boolean {
    if (item.maskCanvas && measureMaskBounds(item.maskCanvas)) return true;
    const bbox = item.bbox;
    return Boolean(bbox && [bbox.x, bbox.y, bbox.width, bbox.height].every((value) => Number.isFinite(value)) && bbox.width > 0 && bbox.height > 0);
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}

// hex 颜色 + alpha 透明度（0~1）→ rgba 字符串
function hexWithAlpha(hex: string, alpha: number): string {
    const value = hex.replace("#", "");
    const r = parseInt(value.slice(0, 2), 16);
    const g = parseInt(value.slice(2, 4), 16);
    const b = parseInt(value.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// 沿涂抹 mask 边缘画细实线轮廓（让模型知道修改范围是笔迹形状本身）。
// maskCanvas 必须已经是目标像素尺寸（resolveRegionShape 里缩放好的那份）。
function drawMaskOutline(ctx: CanvasRenderingContext2D, maskCanvas: HTMLCanvasElement, targetWidth: number, targetHeight: number, color: string) {
    const maskCtx = maskCanvas.getContext("2d");
    if (!maskCtx || maskCanvas.width !== targetWidth || maskCanvas.height !== targetHeight) return;
    let data: Uint8ClampedArray;
    try {
        data = maskCtx.getImageData(0, 0, targetWidth, targetHeight).data;
    } catch {
        return;
    }
    const alphaAt = (x: number, y: number) => data[(y * targetWidth + x) * 4 + 3];
    const step = Math.max(1, Math.round(Math.max(targetWidth, targetHeight) / 900));
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(2, Math.round(Math.min(targetWidth, targetHeight) / 400));
    ctx.beginPath();
    for (let y = step; y < targetHeight - step; y += step) {
        for (let x = step; x < targetWidth - step; x += step) {
            if (alphaAt(x, y) <= MASK_ALPHA_THRESHOLD) continue;
            const isEdge =
                alphaAt(x - step, y) <= MASK_ALPHA_THRESHOLD ||
                alphaAt(x + step, y) <= MASK_ALPHA_THRESHOLD ||
                alphaAt(x, y - step) <= MASK_ALPHA_THRESHOLD ||
                alphaAt(x, y + step) <= MASK_ALPHA_THRESHOLD;
            if (isEdge) ctx.rect(x, y, step, step);
        }
    }
    ctx.stroke();
    ctx.restore();
}
