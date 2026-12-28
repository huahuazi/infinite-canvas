"use client";

import { requestCreditCost, type ModelCreditCost } from "@/constant/credits";
import { getProxyUrl, getImageBlob, resolveImageUrl } from "@/services/image-storage";
import type { ReferenceImage } from "@/types/image";

export const ECOMMERCE_MAX_AI_ITEMS = 60;

export type EcommerceCategoryId = "apparel" | "shoes" | "bags" | "accessories" | "beauty" | "electronics" | "home" | "food" | "other";
export type EcommercePlatformId = "taobao" | "tmall" | "jd" | "douyin" | "pinduoduo" | "amazon" | "shopify";
export type EcommerceSlotId = "main_white" | "main_scene" | "main_selling" | "detail_hero" | "detail_selling" | "detail_detail" | "detail_params" | "sku";
export type EcommercePlanGroup = "main" | "detail" | "sku" | "long";

export type EcommerceSlotConfig = Record<EcommerceSlotId, boolean> & { composeLong: boolean };

export type EcommerceProductInfo = {
    name: string;
    code: string;
    brand: string;
    sellingPoints: string;
    specs: string;
    category: EcommerceCategoryId;
    platform: EcommercePlatformId;
    accentColor: string;
    textColor: string;
};

export type EcommerceVariant = {
    id: string;
    name: string;
    code: string;
    references: ReferenceImage[];
};

export type EcommerceSize = {
    id: string;
    name: string;
    code: string;
};

export type EcommerceSkuOverrideMap = Record<string, ReferenceImage[]>;

export type EcommercePlanItem = {
    id: string;
    kind: "ai" | "compose";
    group: EcommercePlanGroup;
    slotId?: EcommerceSlotId;
    title: string;
    usageLabel: string;
    order: number;
    variantId: string;
    variantName: string;
    variantCode: string;
    skuId?: string;
    skuCode?: string;
    sizeName?: string;
    size: string;
    width: number;
    height: number;
    prompt: string;
    references: ReferenceImage[];
    textOverlay: boolean;
    dependsOn?: string[];
    fingerprint: string;
};

export type EcommerceSkuEntry = {
    id: string;
    code: string;
    variantId: string;
    variantName: string;
    variantCode: string;
    variantNameKey: string;
    sizeId: string;
    sizeName: string;
    sizeCode: string;
    baseItemId: string;
    overrideItemId?: string;
    override: boolean;
};

export type EcommercePlan = {
    items: EcommercePlanItem[];
    aiItems: EcommercePlanItem[];
    longItems: EcommercePlanItem[];
    skus: EcommerceSkuEntry[];
    dedupedAiCount: number;
    composedCount: number;
    totalOutputCount: number;
};

export const defaultEcommerceSlotConfig: EcommerceSlotConfig = {
    main_white: true,
    main_scene: true,
    main_selling: true,
    detail_hero: true,
    detail_selling: true,
    detail_detail: true,
    detail_params: true,
    sku: true,
    composeLong: true,
};

type PlatformPreset = {
    label: string;
    mainSize: string;
    skuSize: string;
    detailWidth: number;
    detailHeights: Record<Exclude<EcommerceSlotId, "main_white" | "main_scene" | "main_selling" | "sku">, number>;
    note: string;
};

export const ecommercePlatformPresets: Record<EcommercePlatformId, PlatformPreset> = {
    taobao: { label: "淘宝 / 天猫", mainSize: "1024x1024", skuSize: "1024x1024", detailWidth: 750, detailHeights: { detail_hero: 1000, detail_selling: 800, detail_detail: 750, detail_params: 600 }, note: "主图 1:1 1000/1024，详情分屏 750 宽" },
    tmall: { label: "天猫", mainSize: "1024x1024", skuSize: "1024x1024", detailWidth: 750, detailHeights: { detail_hero: 1000, detail_selling: 800, detail_detail: 750, detail_params: 600 }, note: "主图 1:1 1000/1024，详情分屏 750 宽" },
    jd: { label: "京东", mainSize: "1024x1024", skuSize: "1024x1024", detailWidth: 750, detailHeights: { detail_hero: 1000, detail_selling: 800, detail_detail: 750, detail_params: 600 }, note: "主图 1:1，详情分屏 750 宽" },
    douyin: { label: "抖音电商", mainSize: "1024x1024", skuSize: "1024x1024", detailWidth: 750, detailHeights: { detail_hero: 1000, detail_selling: 800, detail_detail: 750, detail_params: 600 }, note: "主图 1:1，详情分屏 750 宽" },
    pinduoduo: { label: "拼多多", mainSize: "1024x1024", skuSize: "1024x1024", detailWidth: 750, detailHeights: { detail_hero: 1000, detail_selling: 800, detail_detail: 750, detail_params: 600 }, note: "主图 1:1，详情分屏 750 宽" },
    amazon: { label: "亚马逊", mainSize: "2000x2000", skuSize: "2000x2000", detailWidth: 970, detailHeights: { detail_hero: 1200, detail_selling: 900, detail_detail: 850, detail_params: 700 }, note: "白底主图 2000×2000，详情分屏 970 宽" },
    shopify: { label: "Shopify / 独立站", mainSize: "1600x1600", skuSize: "1024x1024", detailWidth: 1200, detailHeights: { detail_hero: 1500, detail_selling: 1100, detail_detail: 1000, detail_params: 800 }, note: "主图 1600×1600，详情分屏 1200 宽" },
};

export const ecommercePlatformOptions = Object.entries(ecommercePlatformPresets).map(([value, preset]) => ({ value: value as EcommercePlatformId, label: preset.label, title: preset.note }));

export const ecommerceCategoryOptions: Array<{ value: EcommerceCategoryId; label: string; cue: string }> = [
    { value: "apparel", label: "服装 / 内衣", cue: "突出面料质感、版型剪裁、上身效果与尺码信息" },
    { value: "shoes", label: "鞋靴", cue: "突出鞋型轮廓、材质纹理、鞋底细节与上脚效果" },
    { value: "bags", label: "箱包", cue: "突出包型结构、容量、五金与皮革纹理" },
    { value: "accessories", label: "配饰 / 头饰", cue: "突出佩戴效果、材质光泽、尺寸比例与细节工艺" },
    { value: "beauty", label: "美妆 / 护肤", cue: "突出质地、成分卖点、使用前后对比与干净高级的视觉" },
    { value: "electronics", label: "3C / 数码", cue: "突出产品结构、接口、屏幕与科技感使用场景" },
    { value: "home", label: "家居 / 日用", cue: "突出居家场景、材质、功能与尺寸适配" },
    { value: "food", label: "食品 / 生鲜", cue: "突出食材新鲜度、色泽、包装与食用场景" },
    { value: "other", label: "其他", cue: "突出商品主体特征、真实材质与核心卖点" },
];

export const ecommerceMainSlots: Array<{ id: EcommerceSlotId; label: string; usageLabel: string }> = [
    { id: "main_white", label: "白底主图", usageLabel: "主图" },
    { id: "main_scene", label: "场景主图", usageLabel: "主图" },
    { id: "main_selling", label: "卖点主图", usageLabel: "主图" },
];

export const ecommerceDetailSlots: Array<{ id: EcommerceSlotId; label: string; usageLabel: string }> = [
    { id: "detail_hero", label: "首屏", usageLabel: "详情分屏" },
    { id: "detail_selling", label: "卖点", usageLabel: "详情分屏" },
    { id: "detail_detail", label: "细节", usageLabel: "详情分屏" },
    { id: "detail_params", label: "参数", usageLabel: "详情分屏" },
];

export function findVariant(variants: EcommerceVariant[], variantId: string) {
    return variants.find((item) => item.id === variantId);
}

export function findSkuOverride(skuId: string, skuOverrides: EcommerceSkuOverrideMap) {
    return skuOverrides[skuId] || [];
}

export function parseEcommerceLines(value: string) {
    return value
        .split(/[\n\r;；]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

export function parseSellingPoints(value: string) {
    return value
        .split(/[\n\r,，;；|]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

export function parseSpecRows(value: string) {
    return parseEcommerceLines(value).map((line) => {
        const match = line.match(/^(.{1,24}?)[：:]\s*(.+)$/);
        return match ? { label: match[1].trim(), value: match[2].trim() } : { label: "参数", value: line };
    });
}

export function buildSkuCode(productCode: string, variant: EcommerceVariant, size: EcommerceSize, used: Set<string>) {
    const raw = [productCode.trim(), (variant.code || variant.name).trim(), (size.code || size.name).trim()].filter(Boolean).join("-") || "SKU";
    let code = raw;
    let index = 2;
    while (used.has(code.toLowerCase())) {
        code = `${raw}-${index}`;
        index += 1;
    }
    used.add(code.toLowerCase());
    return code;
}

export function buildEcommerceSkuEntries(product: EcommerceProductInfo, variants: EcommerceVariant[], sizes: EcommerceSize[]): EcommerceSkuEntry[] {
    const used = new Set<string>();
    const entries: EcommerceSkuEntry[] = [];
    variants.forEach((variant) => {
        sizes.forEach((size) => {
            const code = buildSkuCode(product.code, variant, size, used);
            entries.push({
                id: `${variant.id}__${size.id}`,
                code,
                variantId: variant.id,
                variantName: variant.name,
                variantCode: variant.code,
                variantNameKey: `${variant.name}${variant.code ? `(${variant.code})` : ""}`,
                sizeId: size.id,
                sizeName: size.name,
                sizeCode: size.code,
                baseItemId: "",
                override: false,
            });
        });
    });
    return entries;
}

export function getSlotSize(platform: EcommercePlatformId, slotId: EcommerceSlotId) {
    const preset = ecommercePlatformPresets[platform] || ecommercePlatformPresets.taobao;
    if (slotId === "sku") return parseDimension(preset.skuSize);
    if (slotId === "main_white" || slotId === "main_scene" || slotId === "main_selling") return parseDimension(preset.mainSize);
    return { width: preset.detailWidth, height: preset.detailHeights[slotId] };
}

function parseDimension(size: string) {
    const match = size.trim().match(/^(\d+)x(\d+)$/i);
    if (!match) return { width: 1024, height: 1024 };
    return { width: Math.max(64, Number(match[1]) || 1024), height: Math.max(64, Number(match[2]) || 1024) };
}

function categoryCue(category: EcommerceCategoryId) {
    return ecommerceCategoryOptions.find((item) => item.value === category)?.cue || ecommerceCategoryOptions[ecommerceCategoryOptions.length - 1].cue;
}

function buildSlotPrompt(product: EcommerceProductInfo, variant: EcommerceVariant, slotId: EcommerceSlotId, size: string) {
    const preset = ecommercePlatformPresets[product.platform] || ecommercePlatformPresets.taobao;
    // 只把会影响画面的信息写进提示词：品牌、货号、SKU 编码、尺码文案、核心卖点、规格参数、配色等
    // 都是本地排版文字，改动时不改变提示词与方案指纹，避免仅修改排版文字就强制重新付费生图。
    const base = [
        `商品：${product.name || "未命名商品"}；颜色/款式：${variant.name}。`,
        `类目要求：${categoryCue(product.category)}。`,
        "商品一致性：严格以参考图中的商品为主体，保持外观、颜色、材质、图案、结构、比例完全一致，不得改造型，不添加未出现的部件。",
        `画面规格：${size}，${preset.label} 电商视觉规范，专业商业摄影，干净统一的光影与色彩。`,
        "画面中不要生成任何文字、数字、价格、条码、水印、logo 或平台标识；需要文字的区域保持干净留白，由后期真实排版合成。",
    ];
    const slotText: Record<EcommerceSlotId, string> = {
        main_white: "白底主图：纯白背景 RGB(255,255,255)，商品完整居中，填充率约 85%，四周均匀留白，无道具、无文字、无阴影干扰，符合平台白底主图规范。",
        main_scene: "场景主图：围绕商品使用方式布置真实、克制的场景道具，主体突出清晰，背景不抢商品，留出少量干净区域用于后期排版。",
        main_selling: "卖点主图：突出商品核心卖点，商品主体清晰醒目，背景简洁有层次，底部预留主标题和卖点排版区。",
        detail_hero: "详情首屏：品牌氛围与商品全貌，构图高级、有视觉冲击力，上方或下方预留标题区。",
        detail_selling: "详情卖点分屏：围绕商品核心卖点组织画面，信息层级清楚，底部预留卖点列表排版区。",
        detail_detail: "详情细节分屏：微距或近景展示材质、纹理、做工、接口、边缘等细节，高清锐利，顶部或底部预留说明文字区。",
        detail_params: "详情参数分屏：干净简洁的浅色或纯色背景，展示商品完整外观或结构，画面下方预留大面积纯色区域，用于后期绘制真实参数表。",
        sku: `SKU 规格图：${variant.name}，商品标准正面展示，轮廓清晰，背景统一干净，底部预留 SKU 信息排版区。`,
    };
    return [...base, slotText[slotId]].join("\n");
}

function hashString(value: string) {
    let hash = 5381;
    for (let index = 0; index < value.length; index += 1) hash = (hash * 33) ^ value.charCodeAt(index);
    return (hash >>> 0).toString(36);
}

function referenceSignature(references: ReferenceImage[]) {
    return references.map((item) => item.storageKey || `${item.id}:${item.name}:${item.dataUrl?.length || 0}:${item.dataUrl?.slice(-32) || ""}`).join("|");
}

function itemFingerprint(item: Omit<EcommercePlanItem, "fingerprint">) {
    return hashString([item.id, item.prompt, item.size, item.slotId || "", item.order, item.textOverlay ? "1" : "0", referenceSignature(item.references)].join("###"));
}

export function buildEcommercePlan(input: {
    product: EcommerceProductInfo;
    variants: EcommerceVariant[];
    sizes: EcommerceSize[];
    skuOverrides: EcommerceSkuOverrideMap;
    slots: EcommerceSlotConfig;
}): EcommercePlan {
    const { product, variants, sizes, skuOverrides, slots } = input;
    const preset = ecommercePlatformPresets[product.platform] || ecommercePlatformPresets.taobao;
    const items: EcommercePlanItem[] = [];
    const skus = buildEcommerceSkuEntries(product, variants, sizes);

    const pushItem = (item: Omit<EcommercePlanItem, "fingerprint">) => {
        const withFingerprint = { ...item, fingerprint: itemFingerprint(item) };
        items.push(withFingerprint);
        return withFingerprint;
    };

    const enabledDetailSlots = ecommerceDetailSlots.filter((slot) => slots[slot.id]);
    variants.forEach((variant) => {
        const references = variant.references || [];
        ecommerceMainSlots.forEach((slot, index) => {
            if (!slots[slot.id]) return;
            const { width, height } = getSlotSize(product.platform, slot.id);
            const size = `${width}x${height}`;
            pushItem({
                id: `ai:variant:${variant.id}:${slot.id}`,
                kind: "ai",
                group: "main",
                slotId: slot.id,
                title: `${variant.name} · ${slot.label}`,
                usageLabel: slot.usageLabel,
                order: index + 1,
                variantId: variant.id,
                variantName: variant.name,
                variantCode: variant.code,
                size,
                width,
                height,
                prompt: buildSlotPrompt(product, variant, slot.id, size),
                references,
                textOverlay: slot.id === "main_selling",
            });
        });

        const detailItemIds: string[] = [];
        ecommerceDetailSlots.forEach((slot, index) => {
            if (!slots[slot.id]) return;
            const { width, height } = getSlotSize(product.platform, slot.id);
            const size = `${width}x${height}`;
            const item = pushItem({
                id: `ai:variant:${variant.id}:${slot.id}`,
                kind: "ai",
                group: "detail",
                slotId: slot.id,
                title: `${variant.name} · ${slot.label}`,
                usageLabel: slot.usageLabel,
                order: index + 1,
                variantId: variant.id,
                variantName: variant.name,
                variantCode: variant.code,
                size,
                width,
                height,
                prompt: buildSlotPrompt(product, variant, slot.id, size),
                references,
                textOverlay: true,
            });
            detailItemIds.push(item.id);
        });

        const variantSkus = skus.filter((entry) => entry.variantId === variant.id);
        const hasSkuOverride = (skuId: string) => (skuOverrides[skuId] || []).filter(Boolean).length > 0;
        const allSkusOverridden = variantSkus.length > 0 && variantSkus.every((entry) => hasSkuOverride(entry.id));
        if (slots.sku && !allSkusOverridden) {
            const { width, height } = getSlotSize(product.platform, "sku");
            const size = `${width}x${height}`;
            pushItem({
                id: `ai:variant:${variant.id}:sku`,
                kind: "ai",
                group: "sku",
                slotId: "sku",
                title: `${variant.name} · SKU 基础图（同色共用）`,
                usageLabel: "SKU图",
                order: 1,
                variantId: variant.id,
                variantName: variant.name,
                variantCode: variant.code,
                size,
                width,
                height,
                prompt: buildSlotPrompt(product, variant, "sku", size),
                references,
                textOverlay: false,
            });
        }

        if (slots.composeLong && detailItemIds.length) {
            const totalHeight = enabledDetailSlots.reduce((sum, slot) => sum + getSlotSize(product.platform, slot.id).height, 0);
            const width = preset.detailWidth;
            pushItem({
                id: `compose:long:${variant.id}`,
                kind: "compose",
                group: "long",
                title: `${variant.name} · 详情长图`,
                usageLabel: "详情长图",
                order: 1,
                variantId: variant.id,
                variantName: variant.name,
                variantCode: variant.code,
                size: `${width}x${totalHeight}`,
                width,
                height: totalHeight,
                prompt: "",
                references: [],
                textOverlay: true,
                dependsOn: detailItemIds,
            });
        }
    });

    skus.forEach((sku) => {
        const variant = variants.find((item) => item.id === sku.variantId);
        if (!variant) return;
        const overrideReferences = (skuOverrides[sku.id] || []).filter(Boolean);
        if (slots.sku && overrideReferences.length) {
            const { width, height } = getSlotSize(product.platform, "sku");
            const size = `${width}x${height}`;
            const overrideItem = pushItem({
                id: `ai:sku:${sku.id}:sku`,
                kind: "ai",
                group: "sku",
                slotId: "sku",
                title: `${sku.variantName} · ${sku.sizeName} · 单SKU覆写图`,
                usageLabel: "SKU覆写图",
                order: 1,
                variantId: sku.variantId,
                variantName: sku.variantName,
                variantCode: sku.variantCode,
                skuId: sku.id,
                skuCode: sku.code,
                sizeName: sku.sizeName,
                size,
                width,
                height,
                prompt: buildSlotPrompt(product, variant, "sku", size),
                references: overrideReferences,
                textOverlay: false,
            });
            sku.baseItemId = overrideItem.id;
            sku.overrideItemId = overrideItem.id;
            sku.override = true;
        } else if (slots.sku) {
            sku.baseItemId = `ai:variant:${sku.variantId}:sku`;
        }
    });

    const aiItems = items.filter((item) => item.kind === "ai");
    const longItems = items.filter((item) => item.kind === "compose");
    const finalAiCount = aiItems.filter((item) => item.group !== "sku").length;
    const finalSkuCount = skus.filter((sku) => Boolean(sku.baseItemId)).length;
    return {
        items,
        aiItems,
        longItems,
        skus,
        dedupedAiCount: aiItems.length,
        composedCount: longItems.length + finalSkuCount,
        totalOutputCount: finalAiCount + finalSkuCount + longItems.length,
    };
}

export function validateEcommerceInput(input: {
    product: EcommerceProductInfo;
    variants: EcommerceVariant[];
    sizes: EcommerceSize[];
    slots: EcommerceSlotConfig;
    plan: EcommercePlan;
}) {
    const errors: string[] = [];
    const { product, variants, sizes, slots, plan } = input;
    if (!product.name.trim()) errors.push("请填写商品名称");
    if (!product.code.trim()) errors.push("请填写货号 / 商品编码");
    if (!variants.length) errors.push("至少添加一个颜色 / 款式");
    if (!sizes.length) errors.push("至少添加一个尺码");
    const variantNames = new Set<string>();
    variants.forEach((variant, index) => {
        const label = variant.name.trim() || `颜色 ${index + 1}`;
        if (!variant.name.trim() && !variant.code.trim()) errors.push(`第 ${index + 1} 个颜色 / 款式缺少名称或编码`);
        const key = `${variant.name.trim().toLowerCase()}::${variant.code.trim().toLowerCase()}`;
        if (variantNames.has(key)) errors.push(`颜色 / 款式重复：${label}`);
        variantNames.add(key);
        if (!variant.references.length) errors.push(`请为「${variant.name || label}」添加至少一张参考图`);
    });
    const sizeCodes = new Set<string>();
    sizes.forEach((size) => {
        if (!size.name.trim() && !size.code.trim()) errors.push("存在未填写名称或编码的尺码");
        const key = `${size.name.trim().toLowerCase()}::${size.code.trim().toLowerCase()}`;
        if (sizeCodes.has(key)) errors.push(`尺码重复：${size.name || size.code}`);
        sizeCodes.add(key);
    });
    if (!plan.aiItems.length) errors.push("请至少启用一个生成分屏或 SKU 图");
    if (plan.dedupedAiCount > ECOMMERCE_MAX_AI_ITEMS) errors.push(`单次电商套图最多 ${ECOMMERCE_MAX_AI_ITEMS} 张 AI 图，当前去重后为 ${plan.dedupedAiCount} 张；请减少颜色 / 款式或关闭部分分屏`);
    if (slots.composeLong && !ecommerceDetailSlots.some((slot) => slots[slot.id])) errors.push("合成长图需要至少启用一个详情分屏");
    return errors;
}

export function estimateEcommerceCost(options: { aiCount: number; model: string; executionMode: "local" | "remote"; modelCosts?: ModelCreditCost[] }) {
    const count = Math.max(0, Math.floor(Number(options.aiCount) || 0));
    if (options.executionMode !== "remote") {
        return { known: false, credits: 0, text: "未知（本地直连不扣平台算力点，模型渠道按实际用量计费，无法预估）" };
    }
    if (count === 0) return { known: true, credits: 0, text: "0 算力点（当前没有剩余待生成任务）" };
    const hasCost = Boolean(options.modelCosts?.some((item) => item.model === options.model));
    if (!hasCost) return { known: false, credits: 0, text: `未知（模型 ${options.model || "未选择"} 未配置算力点单价，无法估算）` };
    const credits = requestCreditCost({ channelMode: "remote", modelCosts: options.modelCosts, model: options.model, count });
    return { known: true, credits, text: `${credits.toLocaleString()} 算力点（剩余 ${count} 张 × 现有模型单价）` };
}

export type EcommerceOverlay =
    | { layout: "bottom"; eyebrow?: string; title: string; bullets?: string[] }
    | { layout: "hero"; eyebrow?: string; title: string; bullets?: string[] }
    | { layout: "panel"; eyebrow?: string; title?: string; bullets: string[] }
    | { layout: "table"; eyebrow: string; title?: string; rows: Array<{ label: string; value: string }> }
    | { layout: "sku"; eyebrow?: string; title: string; bullets: string[] };

export function getEcommerceOverlay(slotId: EcommerceSlotId, product: EcommerceProductInfo, variant: EcommerceVariant, sku?: EcommerceSkuEntry): EcommerceOverlay | null {
    const points = parseSellingPoints(product.sellingPoints);
    const firstPoint = points[0] || product.name || "商品核心卖点";
    if (slotId === "main_white" || slotId === "main_scene") return null;
    if (slotId === "main_selling") return { layout: "bottom", eyebrow: product.brand || product.code, title: firstPoint, bullets: [] };
    if (slotId === "detail_hero") return { layout: "hero", eyebrow: product.brand || product.code, title: product.name || "商品详情", bullets: [firstPoint] };
    if (slotId === "detail_selling") return { layout: "panel", eyebrow: "核心卖点", bullets: points.length ? points.slice(0, 5) : [product.name || firstPoint] };
    if (slotId === "detail_detail") return { layout: "panel", eyebrow: "细节展示", bullets: points.slice(1, 4).length ? points.slice(1, 4) : [firstPoint] };
    if (slotId === "detail_params") return { layout: "table", eyebrow: "产品参数", rows: parseSpecRows(product.specs) };
    if (slotId === "sku") {
        if (!sku) return null;
        return { layout: "sku", eyebrow: product.brand || product.code, title: sku.code, bullets: [`${variant.name}${sku.sizeName ? ` / ${sku.sizeName}` : ""}`] };
    }
    return null;
}

type SlotComposeContext = {
    slotId: EcommerceSlotId;
    size: string;
    product: EcommerceProductInfo;
    variant: EcommerceVariant;
    sku?: EcommerceSkuEntry;
};

function loadBlobImage(blob: Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const image = new Image();
        image.onload = () => {
            URL.revokeObjectURL(url);
            resolve(image);
        };
        image.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error("图片解码失败"));
        };
        image.src = url;
    });
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number) {
    const paragraphs = String(text || "").split("\n");
    const lines: string[] = [];
    paragraphs.forEach((paragraph) => {
        let current = "";
        Array.from(paragraph).forEach((char) => {
            const next = current + char;
            if (current && ctx.measureText(next).width > maxWidth) {
                lines.push(current);
                current = char.trim() ? char : "";
            } else {
                current = next;
            }
        });
        if (current) lines.push(current);
    });
    return lines.length ? lines : [""];
}

function drawLines(ctx: CanvasRenderingContext2D, lines: string[], x: number, y: number, lineHeight: number) {
    lines.forEach((line, index) => ctx.fillText(line, x, y + index * lineHeight));
    return y + lines.length * lineHeight;
}

function drawPanelText(ctx: CanvasRenderingContext2D, overlay: EcommerceOverlay, x: number, y: number, width: number, height: number, style: { accentColor: string; textColor: string }) {
    const unit = width / 100;
    if (overlay.layout === "sku") {
        ctx.fillStyle = style.accentColor;
        ctx.fillRect(x, y, unit * 9, Math.max(3, unit * 0.65));
        let cursorY = y + unit * 4.5;
        if (overlay.eyebrow) {
            ctx.fillStyle = style.textColor;
            ctx.font = `700 ${unit * 2.7}px "PingFang SC", "Microsoft YaHei", sans-serif`;
            ctx.fillText(overlay.eyebrow, x, cursorY);
            cursorY += unit * 4.2;
        }
        ctx.fillStyle = style.textColor;
        ctx.font = `700 ${unit * 4.2}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        const titleLines = wrapCanvasText(ctx, overlay.title || "", width).slice(0, 2);
        cursorY = drawLines(ctx, titleLines, x, cursorY, unit * 5.2) + unit * 0.4;
        if (overlay.bullets?.length) {
            ctx.fillStyle = style.textColor;
            ctx.font = `500 ${unit * 2.7}px "PingFang SC", "Microsoft YaHei", sans-serif`;
            cursorY = drawLines(ctx, wrapCanvasText(ctx, overlay.bullets[0], width).slice(0, 2), x, cursorY, unit * 3.7);
        }
        ctx.fillStyle = "rgba(15,23,42,0.54)";
        ctx.font = `500 ${unit * 2.5}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.fillText("SKU 规格图 · 实拍参考", x, y + height - unit * 2.8);
        return;
    }
    if (overlay.layout === "table") {
        ctx.fillStyle = style.textColor;
        ctx.font = `700 ${unit * 4.8}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.fillText(overlay.eyebrow, x, y + unit * 6);
        let rowY = y + unit * 10.5;
        const rows = overlay.rows.length ? overlay.rows : [{ label: "参数", value: "请在商品信息中填写规格参数" }];
        const available = height - (rowY - y) - unit * 4;
        const rowHeight = Math.max(unit * 4.2, Math.min(unit * 7.2, available / rows.length));
        ctx.font = `500 ${Math.max(14, Math.min(unit * 3.2, rowHeight * 0.48))}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        rows.slice(0, 12).forEach((row, index) => {
            const lineY = rowY + index * rowHeight;
            if (lineY + rowHeight > y + height) return;
            ctx.strokeStyle = "rgba(15,23,42,0.12)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, lineY + rowHeight - 4);
            ctx.lineTo(x + width, lineY + rowHeight - 4);
            ctx.stroke();
            ctx.fillStyle = "rgba(15,23,42,0.56)";
            ctx.font = `500 ${Math.max(14, Math.min(unit * 2.7, rowHeight * 0.42))}px "PingFang SC", "Microsoft YaHei", sans-serif`;
            ctx.fillText(row.label, x, lineY + rowHeight * 0.62);
            ctx.fillStyle = style.textColor;
            ctx.font = `600 ${Math.max(14, Math.min(unit * 2.8, rowHeight * 0.44))}px "PingFang SC", "Microsoft YaHei", sans-serif`;
            const valueX = x + width * 0.32;
            const maxValueWidth = width * 0.68;
            const valueLines = wrapCanvasText(ctx, row.value, maxValueWidth).slice(0, 2);
            ctx.fillText(valueLines.join(" "), valueX, lineY + rowHeight * 0.62);
        });
        return;
    }
    ctx.fillStyle = style.accentColor;
    ctx.fillRect(x, y, unit * 9, Math.max(3, unit * 0.65));
    let cursorY = y + unit * 5.5;
    if (overlay.eyebrow) {
        ctx.fillStyle = style.textColor;
        ctx.font = `700 ${unit * 3.1}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.fillText(overlay.eyebrow, x, cursorY);
        cursorY += unit * 5.2;
    }
    if (overlay.title) {
        ctx.fillStyle = style.textColor;
        ctx.font = `700 ${unit * 4.8}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        const lines = wrapCanvasText(ctx, overlay.title, width).slice(0, 2);
        cursorY = drawLines(ctx, lines, x, cursorY, unit * 6) + unit * 1.2;
    }
    if ("bullets" in overlay && overlay.bullets?.length) {
        ctx.font = `500 ${unit * 3}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        overlay.bullets.slice(0, 6).forEach((bullet) => {
            const lines = wrapCanvasText(ctx, `• ${bullet}`, width).slice(0, 2);
            ctx.fillStyle = style.textColor;
            cursorY = drawLines(ctx, lines, x, cursorY, unit * 4.3) + unit * 0.6;
        });
    }
}

export async function composeEcommerceSlotBlob(args: { baseBlob: Blob } & SlotComposeContext): Promise<{ blob: Blob; textApplied: boolean }> {
    const { baseBlob, slotId, size, product, variant, sku } = args;
    const { width, height } = parseDimension(size);
    const baseImage = await loadBlobImage(baseBlob);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前浏览器不支持 Canvas 2D，无法合成图片");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    const sourceWidth = Math.max(1, baseImage.naturalWidth || baseImage.width || width);
    const sourceHeight = Math.max(1, baseImage.naturalHeight || baseImage.height || height);
    const coverScale = Math.max(width / sourceWidth, height / sourceHeight);
    const cropWidth = Math.min(sourceWidth, width / coverScale);
    const cropHeight = Math.min(sourceHeight, height / coverScale);
    const cropX = Math.max(0, (sourceWidth - cropWidth) / 2);
    const cropY = Math.max(0, (sourceHeight - cropHeight) / 2);
    ctx.drawImage(baseImage, cropX, cropY, cropWidth, cropHeight, 0, 0, width, height);
    const overlay = getEcommerceOverlay(slotId, product, variant, sku);
    const style = { accentColor: product.accentColor || "#1f2937", textColor: product.textColor || "#111827" };
    if (overlay) {
        const unit = width / 100;
        if (overlay.layout === "bottom" || overlay.layout === "hero") {
            const gradient = ctx.createLinearGradient(0, height * (overlay.layout === "hero" ? 0.36 : 0.5), 0, height);
            gradient.addColorStop(0, "rgba(8,12,18,0)");
            gradient.addColorStop(0.55, "rgba(8,12,18,0.62)");
            gradient.addColorStop(1, "rgba(8,12,18,0.9)");
            ctx.fillStyle = gradient;
            ctx.fillRect(0, 0, width, height);
            const x = width * 0.065;
            const contentWidth = width * 0.87;
            ctx.textBaseline = "alphabetic";
            if (overlay.eyebrow) {
                ctx.fillStyle = style.accentColor === "#1f2937" ? "#ffffff" : style.accentColor;
                ctx.font = `700 ${unit * 3}px "PingFang SC", "Microsoft YaHei", sans-serif`;
                ctx.fillText(overlay.eyebrow, x, height - unit * 30);
            }
            ctx.fillStyle = "#ffffff";
            ctx.font = `700 ${Math.min(unit * 6.4, (width * 0.88) / 8)}px "PingFang SC", "Microsoft YaHei", sans-serif`;
            const titleLines = wrapCanvasText(ctx, overlay.title || "", contentWidth).slice(0, 3);
            const titleY = height - unit * 22;
            let cursor = drawLines(ctx, titleLines, x, titleY, unit * 7.5);
            if ("bullets" in overlay && overlay.bullets?.length) {
                ctx.font = `500 ${unit * 3.2}px "PingFang SC", "Microsoft YaHei", sans-serif`;
                cursor += unit * 2;
                overlay.bullets.slice(0, 3).forEach((bullet) => {
                    cursor = drawLines(ctx, wrapCanvasText(ctx, bullet, contentWidth).slice(0, 2), x, cursor, unit * 4.4) + unit * 0.6;
                });
            }
            ctx.fillStyle = style.accentColor;
            ctx.fillRect(x, Math.max(unit * 6, height - unit * 39), unit * 10, Math.max(4, unit * 0.8));
        } else if (overlay.layout === "panel") {
            const lines = (overlay.bullets || []).slice(0, 6);
            const panelHeight = Math.min(height * 0.48, unit * (18 + lines.length * 9));
            const panelY = height - panelHeight;
            ctx.fillStyle = "rgba(255,255,255,0.94)";
            ctx.fillRect(0, panelY, width, panelHeight);
            ctx.fillStyle = style.accentColor;
            ctx.fillRect(width * 0.065, panelY, width * 0.11, unit * 1.2);
            drawPanelText(ctx, overlay, width * 0.065, panelY + unit * 2, width * 0.87, panelHeight - unit * 4, style);
        } else if (overlay.layout === "table") {
            const panelHeight = Math.min(height * 0.58, height * 0.42 + overlay.rows.length * height * 0.035);
            const panelY = height - panelHeight;
            ctx.fillStyle = "rgba(255,255,255,0.96)";
            ctx.fillRect(0, panelY, width, panelHeight);
            ctx.fillStyle = style.accentColor;
            ctx.fillRect(width * 0.065, panelY, width * 0.11, unit * 1.2);
            drawPanelText(ctx, overlay, width * 0.065, panelY + unit * 2, width * 0.87, panelHeight - unit * 4, style);
        } else if (overlay.layout === "sku") {
            const panelHeight = height * 0.3;
            const panelY = height - panelHeight;
            const gradient = ctx.createLinearGradient(0, panelY - height * 0.08, 0, height);
            gradient.addColorStop(0, "rgba(255,255,255,0)");
            gradient.addColorStop(0.32, "rgba(255,255,255,0.97)");
            gradient.addColorStop(1, "rgba(255,255,255,1)");
            ctx.fillStyle = gradient;
            ctx.fillRect(0, panelY - height * 0.08, width, panelHeight + height * 0.08);
            drawPanelText(ctx, overlay, width * 0.065, panelY + unit * 2.4, width * 0.87, panelHeight - unit * 5, style);
        }
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("图片合成失败"))), "image/jpeg", 0.92);
    });
    return { blob, textApplied: Boolean(overlay) };
}

export async function composeLongImageBlob(panelBlobs: Blob[], width: number): Promise<Blob> {
    if (!panelBlobs.length) throw new Error("没有可合成的详情分屏");
    const images = await Promise.all(panelBlobs.map(loadBlobImage));
    const heights = images.map((image) => Math.max(1, Math.round((image.height / image.width) * width)));
    const totalHeight = heights.reduce((sum, height) => sum + height, 0);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = totalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前浏览器不支持 Canvas 2D，无法合成详情长图");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, totalHeight);
    let y = 0;
    images.forEach((image, index) => {
        ctx.drawImage(image, 0, y, width, heights[index]);
        y += heights[index];
    });
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("详情长图合成失败"))), "image/jpeg", 0.92);
    });
}

export async function getExportImageBlob(imageUrl: string, storageKey?: string) {
    const errors: string[] = [];
    if (storageKey?.startsWith("image:")) {
        try {
            const local = await getImageBlob(storageKey);
            if (local?.size) return local;
        } catch (error) {
            errors.push(error instanceof Error ? error.message : "读取本地图片失败");
        }
    }
    let resolved = "";
    if (storageKey) {
        try {
            resolved = await resolveImageUrl(storageKey, "");
        } catch (error) {
            errors.push(error instanceof Error ? error.message : "解析图片地址失败");
        }
    }
    const candidates = Array.from(new Set([imageUrl, resolved].filter(Boolean)));
    for (const candidate of candidates) {
        const urls = Array.from(new Set([getProxyUrl(candidate), candidate].filter(Boolean)));
        for (const url of urls) {
            try {
                const response = await fetch(url);
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const blob = await response.blob();
                if (!blob.size) throw new Error("文件为空");
                if (!blob.type.startsWith("image/")) throw new Error(`返回的不是图片（${blob.type || "unknown"}）`);
                return blob;
            } catch (error) {
                errors.push(error instanceof Error ? error.message : "图片读取失败");
            }
        }
    }
    throw new Error(errors[0] || "图片文件缺失或跨域读取失败");
}

export type EcommerceAiState = "empty" | "queued" | "running" | "success" | "stale" | "locked" | "failed" | "cancelled";

export type EcommerceAiStatus = { available: boolean; state?: EcommerceAiState; missing?: string };

export function getEcommerceExportBlocker(product: EcommerceProductInfo) {
    if (!product.name.trim()) return "请先填写商品名称后再导出";
    if (!product.code.trim()) return "请先填写货号 / 商品编码后再导出";
    return "";
}

export type EcommerceExportFile = {
    itemId: string;
    fileName: string;
    group: EcommercePlanGroup;
    variantId?: string;
    skuId?: string;
    usageLabel: string;
    slotId?: EcommerceSlotId;
    available: boolean;
    missing?: string;
};

export type EcommerceSkuExportRow = {
    productName: string;
    productCode: string;
    brand: string;
    color: string;
    colorCode: string;
    size: string;
    sizeCode: string;
    skuCode: string;
    skuImageFile: string;
    mainFiles: string;
    detailFiles: string;
    longFile: string;
    override: string;
    missing: string;
};

export type EcommerceExportManifest = {
    aiFiles: EcommerceExportFile[];
    longFiles: EcommerceExportFile[];
    skuFiles: EcommerceExportFile[];
    skuRows: EcommerceSkuExportRow[];
    missing: string[];
};

export function safeFileName(value: string) {
    const cleaned = String(value || "")
        .trim()
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
        .replace(/\s+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^[._-]+|[._-]+$/g, "")
        .slice(0, 90);
    return cleaned || "未命名";
}

function makeFileAllocator() {
    const used = new Set<string>();
    return (base: string) => {
        const safeBase = safeFileName(base) || "未命名";
        let candidate = `${safeBase}.jpg`;
        let index = 2;
        while (used.has(candidate.toLowerCase())) {
            candidate = `${safeBase}_${index}.jpg`;
            index += 1;
        }
        used.add(candidate.toLowerCase());
        return candidate;
    };
}

function padOrder(order: number) {
    return String(Math.max(1, order)).padStart(2, "0");
}

function zipImagePath(fileName: string) {
    return fileName ? `images/${fileName}` : "";
}

export function buildEcommerceExportManifest(plan: EcommercePlan, product: EcommerceProductInfo, aiStatus: Record<string, EcommerceAiStatus>): EcommerceExportManifest {
    const alloc = makeFileAllocator();
    const missing: string[] = [];
    const code = product.code || "商品";
    const aiFiles: EcommerceExportFile[] = [];
    const longFiles: EcommerceExportFile[] = [];
    const skuFiles: EcommerceExportFile[] = [];

    plan.aiItems.filter((item) => item.group !== "sku").forEach((item) => {
        const status = aiStatus[item.id];
        const fileName = alloc(`${code}_${item.variantName}_${item.usageLabel}_${padOrder(item.order)}`);
        const available = Boolean(status?.available);
        const missingText = available ? undefined : status?.missing || "尚未生成";
        if (missingText) missing.push(`${item.title}：${missingText}`);
        aiFiles.push({ itemId: item.id, fileName, group: item.group, variantId: item.variantId, usageLabel: item.usageLabel, slotId: item.slotId, available, missing: missingText });
    });

    plan.longItems.forEach((item) => {
        const dependencyStatuses = (item.dependsOn || []).map((id) => ({ id, status: aiStatus[id] }));
        const failed = dependencyStatuses.find((entry) => !entry.status?.available);
        const ownStatus = aiStatus[item.id];
        const ownFailed = ownStatus && !ownStatus.available;
        const available = Boolean(dependencyStatuses.length) && !failed && !ownFailed;
        const missingText = available
            ? undefined
            : ownFailed
              ? ownStatus?.missing || "详情长图合成失败"
              : `详情分屏缺图${failed ? `（${plan.aiItems.find((ai) => ai.id === failed.id)?.title || failed.id}）` : ""}`;
        if (missingText) missing.push(`${item.title}：${missingText}`);
        const fileName = alloc(`${code}_${item.variantName}_${item.usageLabel}_${padOrder(item.order)}`);
        longFiles.push({ itemId: item.id, fileName, group: "long", variantId: item.variantId, usageLabel: item.usageLabel, available, missing: missingText });
    });

    const skuSequence = new Map<string, number>();
    const skuRows: EcommerceSkuExportRow[] = [];
    const variantSharedFiles = (variantId: string) => {
        // 只有可实际写入的共享成品才写进 SKU 对照；缺图留空并在缺图说明中写明原因。
        const main = aiFiles.filter((file) => file.variantId === variantId && file.group === "main" && file.available).map((file) => zipImagePath(file.fileName));
        const detail = aiFiles.filter((file) => file.variantId === variantId && file.group === "detail" && file.available).map((file) => zipImagePath(file.fileName));
        const longFile = longFiles.find((file) => file.variantId === variantId);
        const long = longFile?.available ? zipImagePath(longFile.fileName) : "";
        return { main, detail, long, longFile };
    };

    plan.skus.forEach((sku) => {
        const sequence = (skuSequence.get(sku.variantId) || 0) + 1;
        skuSequence.set(sku.variantId, sequence);
        const shared = variantSharedFiles(sku.variantId);
        const baseItem = plan.aiItems.find((item) => item.id === sku.baseItemId);
        const baseStatus = sku.baseItemId ? aiStatus[sku.baseItemId] : undefined;
        const skuFileName = alloc(`${code}_${sku.variantName}_SKU图_${padOrder(sequence)}`);
        const available = Boolean(sku.baseItemId && baseStatus?.available);
        const missingText = available ? "" : !sku.baseItemId ? "未启用 SKU 图" : baseStatus?.missing || "SKU 基础图尚未生成";
        const skuSlotDisabled = !sku.baseItemId;
        const sharedMissing: string[] = [];
        aiFiles.filter((file) => file.variantId === sku.variantId && (file.group === "main" || file.group === "detail") && !file.available).forEach((file) => sharedMissing.push(`${file.usageLabel}缺图${file.missing ? `：${file.missing}` : ""}`));
        if (shared.longFile && !shared.longFile.available) sharedMissing.push(`详情长图缺图${shared.longFile.missing ? `：${shared.longFile.missing}` : ""}`);
        if (!available && !skuSlotDisabled) missing.push(`${sku.code}：${missingText}`);
        // 关闭 SKU 输出时只在该行写明共享图缺因，不把该 SKU 的衍生缺失重复计入全局缺图。
        if (!skuSlotDisabled && sharedMissing.length) missing.push(`${sku.code}：${Array.from(new Set(sharedMissing)).join("、")}`);
        skuFiles.push({ itemId: baseItem?.id || "", fileName: skuFileName, group: "sku", variantId: sku.variantId, skuId: sku.id, usageLabel: "SKU图", slotId: "sku", available, missing: missingText || undefined });
        const rowReasons = [
            ...(available ? [] : [skuMissingReason(missingText)]),
            ...sharedMissing,
        ];
        skuRows.push({
            productName: product.name,
            productCode: product.code,
            brand: product.brand,
            color: sku.variantName,
            colorCode: sku.variantCode,
            size: sku.sizeName,
            sizeCode: sku.sizeCode,
            skuCode: sku.code,
            skuImageFile: available ? zipImagePath(skuFileName) : "",
            mainFiles: shared.main.join(" | "),
            detailFiles: shared.detail.join(" | "),
            longFile: shared.long,
            override: sku.override ? "是" : "否",
            missing: Array.from(new Set(rowReasons.filter(Boolean))).join("；"),
        });
    });

    return { aiFiles, longFiles, skuFiles, skuRows, missing: Array.from(new Set(missing)) };
}

function skuMissingReason(missingText: string) {
    return missingText || "尚未生成";
}

/** 以实际成功写入 ZIP 的文件路径为准重建六行 SKU 对照，未写入的字段留空并保留失败原因。 */
export function finalizeEcommerceSkuRows(manifest: EcommerceExportManifest, writtenPaths: Iterable<string>): EcommerceSkuExportRow[] {
    const written = new Set(Array.from(writtenPaths, (path) => String(path)));
    const pathOf = (file: EcommerceExportFile) => {
        const path = zipImagePath(file.fileName);
        return path && written.has(path) ? path : "";
    };
    const rows: EcommerceSkuExportRow[] = [];
    manifest.skuFiles.forEach((skuFile, index) => {
        const row = manifest.skuRows[index];
        if (!row) return;
        const variantId = skuFile.variantId || "";
        const variantAiFiles = manifest.aiFiles.filter((file) => file.variantId === variantId);
        const mainFiles = variantAiFiles.filter((file) => file.group === "main").map(pathOf).filter(Boolean);
        const detailFiles = variantAiFiles.filter((file) => file.group === "detail").map(pathOf).filter(Boolean);
        const longFile = manifest.longFiles.find((file) => file.variantId === variantId);
        const longPath = longFile ? pathOf(longFile) : "";
        const skuPath = pathOf(skuFile);
        const reasons: string[] = [];
        variantAiFiles.filter((file) => file.group === "main" || file.group === "detail").forEach((file) => {
            if (pathOf(file)) return;
            reasons.push(`${file.usageLabel}缺图${file.missing ? `：${file.missing}` : ""}`);
        });
        if (longFile && !longPath) reasons.push(`详情长图缺图${longFile.missing ? `：${longFile.missing}` : ""}`);
        if (!skuPath) {
            const reason = skuFile.missing || (skuFile.available ? "未写入压缩包" : "尚未生成");
            reasons.push(reason === "未启用 SKU 图" ? reason : `SKU图缺图：${reason}`);
        }
        rows.push({
            ...row,
            skuImageFile: skuPath,
            mainFiles: mainFiles.join(" | "),
            detailFiles: detailFiles.join(" | "),
            longFile: longPath,
            missing: Array.from(new Set(reasons)).join("；"),
        });
    });
    return rows;
}

export type EcommerceLocalOutput = {
    key: string;
    kind: "main" | "detail" | "long" | "sku";
    fileName: string;
    blob: Blob;
    width: number;
    height: number;
    order: number;
    variantId: string;
    variantName: string;
    usageLabel: string;
    title: string;
    itemId?: string;
    skuId?: string;
    skuCode?: string;
};

export type EcommerceLocalComposeResult = {
    outputs: EcommerceLocalOutput[];
    runtimeAiStatus: Record<string, EcommerceAiStatus>;
    failedSkuReasons: Map<string, string>;
    skipReasons: string[];
};

/**
 * 只使用已经生成好的任务底图做本地 Canvas 合成：主图、详情分屏、长图、最终 SKU 成品。
 * 不会调用 AI、不会重新生图；SKU 基础图只在内存中作为中间层，不会作为成品输出或投送。
 */
export async function composeEcommerceLocalOutputs(args: {
    plan: EcommercePlan;
    product: EcommerceProductInfo;
    variants: EcommerceVariant[];
    manifest: EcommerceExportManifest;
    aiStatus: Record<string, EcommerceAiStatus>;
    getSourceImage: (itemId: string) => { imageUrl: string; storageKey?: string } | undefined;
    onlyKeys?: Iterable<string>;
}): Promise<EcommerceLocalComposeResult> {
    const { plan, product, variants, manifest, aiStatus, getSourceImage } = args;
    const only = args.onlyKeys ? new Set(args.onlyKeys) : null;
    const includeAll = !only;
    const selectedAi = new Set<string>();
    const selectedLong = new Set<string>();
    const selectedSku = new Set<string>();
    if (only) {
        only.forEach((key) => {
            const separator = key.indexOf(":");
            const kind = separator >= 0 ? key.slice(0, separator) : "";
            const id = separator >= 0 ? key.slice(separator + 1) : key;
            if (kind === "ai") selectedAi.add(id);
            else if (kind === "long") selectedLong.add(id);
            else if (kind === "sku") selectedSku.add(id);
        });
    }
    const runtimeAiStatus: Record<string, EcommerceAiStatus> = { ...aiStatus };
    const skipReasons: string[] = [];
    const failedSkuReasons = new Map<string, string>();
    const outputs: EcommerceLocalOutput[] = [];
    const composedByItem = new Map<string, Blob>();
    const variantById = new Map(variants.map((variant) => [variant.id, variant]));
    const variantRank = new Map(variants.map((variant, index) => [variant.id, index]));
    const markMissing = (id: string, title: string, reason: string) => {
        runtimeAiStatus[id] = { ...(runtimeAiStatus[id] || { available: false }), available: false, missing: reason };
        skipReasons.push(`${title}：${reason}`);
    };
    const detailDependencies = new Set<string>();
    if (!includeAll) {
        plan.longItems.forEach((item) => {
            if (!selectedLong.has(item.id)) return;
            (item.dependsOn || []).forEach((id) => detailDependencies.add(id));
        });
    }
    const needAiItem = (item: EcommercePlanItem) => includeAll || selectedAi.has(item.id) || detailDependencies.has(item.id);

    for (const file of manifest.aiFiles) {
        if (file.group !== "main" && file.group !== "detail") continue;
        const item = plan.aiItems.find((entry) => entry.id === file.itemId);
        if (!item || !needAiItem(item) || !file.available) continue;
        const source = getSourceImage(item.id);
        if (!source || (!source.imageUrl && !source.storageKey)) {
            markMissing(item.id, item.title, "结果图片缺失");
            continue;
        }
        try {
            const baseBlob = await getExportImageBlob(source.imageUrl, source.storageKey);
            const variant = variantById.get(item.variantId) || { id: item.variantId, name: item.variantName, code: item.variantCode, references: [] };
            const composed = await composeEcommerceSlotBlob({ baseBlob, slotId: item.slotId || "main_scene", size: item.size, product, variant });
            composedByItem.set(item.id, composed.blob);
            if (!includeAll && !selectedAi.has(item.id)) continue;
            const { width, height } = getSlotSize(product.platform, item.slotId || "main_scene");
            outputs.push({
                key: `ai:${item.id}`,
                kind: item.group === "main" ? "main" : "detail",
                fileName: file.fileName,
                blob: composed.blob,
                width,
                height,
                order: item.order,
                variantId: item.variantId,
                variantName: item.variantName,
                usageLabel: item.usageLabel,
                title: item.title,
                itemId: item.id,
            });
        } catch (error) {
            markMissing(item.id, item.title, error instanceof Error ? error.message : "图片读取/合成失败");
        }
    }

    const selectedSkus = plan.skus.filter((sku) => includeAll || selectedSku.has(sku.id));
    const baseSkuItems = new Map<string, (typeof plan.skus)[number]>();
    selectedSkus.forEach((sku) => {
        if (sku.baseItemId && !baseSkuItems.has(sku.baseItemId)) baseSkuItems.set(sku.baseItemId, sku);
    });
    for (const [baseItemId, sku] of baseSkuItems) {
        if (composedByItem.has(baseItemId)) continue;
        const item = plan.aiItems.find((entry) => entry.id === baseItemId);
        const skuFile = manifest.skuFiles.find((file) => file.skuId === sku.id);
        if (!item || !skuFile?.available) continue;
        const source = getSourceImage(item.id);
        if (!source || (!source.imageUrl && !source.storageKey)) {
            markMissing(item.id, item.title, "SKU 基础图结果缺失");
            continue;
        }
        try {
            const baseBlob = await getExportImageBlob(source.imageUrl, source.storageKey);
            const variant = variantById.get(item.variantId) || { id: item.variantId, name: item.variantName, code: item.variantCode, references: [] };
            const composed = await composeEcommerceSlotBlob({ baseBlob, slotId: "sku", size: item.size, product, variant });
            composedByItem.set(item.id, composed.blob);
        } catch (error) {
            markMissing(item.id, item.title, error instanceof Error ? `SKU 基础图${error.message}` : "SKU 基础图读取/合成失败");
        }
    }

    for (const file of manifest.longFiles) {
        const item = plan.longItems.find((entry) => entry.id === file.itemId);
        if (!item) continue;
        if (!includeAll && !selectedLong.has(item.id)) continue;
        if (!file.available) continue;
        const dependencyIds = item.dependsOn || [];
        const panelBlobs = dependencyIds.map((id) => composedByItem.get(id)).filter((blob): blob is Blob => Boolean(blob));
        if (!dependencyIds.length || panelBlobs.length !== dependencyIds.length) {
            markMissing(item.id, item.title, "详情分屏未全部成功，跳过合成");
            continue;
        }
        try {
            const blob = await composeLongImageBlob(panelBlobs, item.width);
            outputs.push({
                key: `long:${item.id}`,
                kind: "long",
                fileName: file.fileName,
                blob,
                width: item.width,
                height: item.height,
                order: item.order,
                variantId: item.variantId,
                variantName: item.variantName,
                usageLabel: item.usageLabel,
                title: item.title,
                itemId: item.id,
            });
        } catch (error) {
            markMissing(item.id, item.title, error instanceof Error ? error.message : "长图合成失败");
        }
    }

    const preset = ecommercePlatformPresets[product.platform] || ecommercePlatformPresets.taobao;
    for (const sku of selectedSkus) {
        const skuFile = manifest.skuFiles.find((file) => file.skuId === sku.id);
        if (!skuFile?.available || !sku.baseItemId) continue;
        const baseComposed = composedByItem.get(sku.baseItemId);
        if (!baseComposed) {
            const reason = "SKU 基础图未成功导出";
            failedSkuReasons.set(sku.id, reason);
            skipReasons.push(`${sku.code}：${reason}`);
            continue;
        }
        const variant = variantById.get(sku.variantId) || { id: sku.variantId, name: sku.variantName, code: sku.variantCode, references: [] };
        try {
            const composed = await composeEcommerceSlotBlob({ baseBlob: baseComposed, slotId: "sku", size: preset.skuSize, product, variant, sku });
            const size = parseDimension(preset.skuSize);
            const skuOrder = plan.skus.filter((entry) => entry.variantId === sku.variantId).findIndex((entry) => entry.id === sku.id) + 1;
            outputs.push({
                key: `sku:${sku.id}`,
                kind: "sku",
                fileName: skuFile.fileName,
                blob: composed.blob,
                width: size.width,
                height: size.height,
                order: skuOrder,
                variantId: sku.variantId,
                variantName: sku.variantName,
                usageLabel: "SKU图",
                title: `${sku.variantName}${sku.sizeName ? ` · ${sku.sizeName}` : ""} · SKU图`,
                itemId: sku.baseItemId,
                skuId: sku.id,
                skuCode: sku.code,
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : "SKU 图合成失败";
            failedSkuReasons.set(sku.id, reason);
            skipReasons.push(`${sku.code}：${reason}`);
        }
    }

    const kindRank = { main: 0, detail: 1, long: 2, sku: 3 } as const;
    outputs.sort((a, b) => {
        const kindDiff = kindRank[a.kind] - kindRank[b.kind];
        if (kindDiff) return kindDiff;
        const variantDiff = (variantRank.get(a.variantId) ?? 999) - (variantRank.get(b.variantId) ?? 999);
        if (variantDiff) return variantDiff;
        if (a.order !== b.order) return a.order - b.order;
        return (a.skuCode || "").localeCompare(b.skuCode || "");
    });

    return { outputs, runtimeAiStatus, failedSkuReasons, skipReasons };
}

export function buildEcommerceSkuCsv(rows: EcommerceSkuExportRow[]) {
    const headers = ["商品名称", "货号", "品牌", "颜色/款式", "颜色编码", "尺码", "尺码编码", "SKU编码", "SKU图文件", "同色主图文件", "同色详情分屏文件", "详情长图文件", "是否单SKU覆写", "缺图/失败说明"];
    const escape = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;
    const lines = rows.map((row) => [row.productName, row.productCode, row.brand, row.color, row.colorCode, row.size, row.sizeCode, row.skuCode, row.skuImageFile, row.mainFiles, row.detailFiles, row.longFile, row.override, row.missing].map(escape).join(","));
    return `\uFEFF${[headers.map(escape).join(","), ...lines].join("\r\n")}\r\n`;
}

export function resolveEcommerceStyleColors(product: Pick<EcommerceProductInfo, "accentColor" | "textColor">) {
    return {
        accentColor: product.accentColor || "#1f2937",
        textColor: product.textColor || "#111827",
    };
}
