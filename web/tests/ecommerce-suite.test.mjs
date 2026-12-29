import test from "node:test";
import assert from "node:assert/strict";

import {
    buildEcommerceExportManifest,
    buildEcommercePlan,
    buildEcommerceSkuEntries,
    buildSkuCode,
    defaultEcommerceSlotConfig,
    finalizeEcommerceSkuRows,
    validateEcommerceInput,
} from "../src/components/workflows/ecommerce-suite.ts";

const ref = (id) => ({ id, name: `${id}.png`, type: "image/png", dataUrl: "data:image/png;base64,AAAA" });

const product = {
    name: "测试卫衣",
    code: "TS01",
    brand: "TST",
    sellingPoints: "加绒\n不起球",
    specs: "材质:棉",
    category: "apparel",
    platform: "taobao",
    accentColor: "#000000",
    textColor: "#ffffff",
};

const variants = [
    { id: "v-black", name: "黑色", code: "BK", references: [ref("b1")] },
    { id: "v-white", name: "白色", code: "WH", references: [ref("w1")] },
];
const sizes = [
    { id: "s", name: "S", code: "S" },
    { id: "m", name: "M", code: "M" },
    { id: "l", name: "L", code: "L" },
];
const skuOverrides = { "v-black__l": [ref("ov1")] };

function basePlan(overrides = {}) {
    const slots = { ...defaultEcommerceSlotConfig, ...(overrides.slots || {}) };
    return buildEcommercePlan({
        product,
        variants,
        sizes,
        skuOverrides: overrides.skuOverrides ?? skuOverrides,
        slots,
    });
}

function allAvailable(plan) {
    return Object.fromEntries(plan.aiItems.map((item) => [item.id, { available: true }]));
}

const imagePath = (file) => `images/${file.fileName}`;

test("2 色 × 3 码 + 黑 L 覆写：17 张 AI、2 个长图、22 张最终成品", () => {
    const plan = basePlan();
    assert.equal(plan.aiItems.length, 17);
    assert.equal(plan.aiItems.filter((item) => item.group === "main").length, 6);
    assert.equal(plan.aiItems.filter((item) => item.group === "detail").length, 8);
    assert.equal(plan.aiItems.filter((item) => item.group === "sku").length, 3);
    assert.equal(plan.longItems.length, 2);
    assert.equal(plan.skus.length, 6);
    assert.equal(plan.totalOutputCount, 22);
    assert.equal(plan.composedCount, 2 + 6);

    const errors = validateEcommerceInput({ product, variants, sizes, slots: defaultEcommerceSlotConfig, plan });
    assert.deepEqual(errors, []);

    // 长图依赖同颜色的全部 4 张详情分屏
    plan.longItems.forEach((item) => assert.equal(item.dependsOn?.length, 4));
});

test("黑 L 使用独立覆写图，黑 S/M 与白 S/M/L 共享同色 SKU 基础图", () => {
    const plan = basePlan();

    assert.ok(plan.aiItems.find((item) => item.id === "ai:sku:v-black__l:sku"));
    assert.equal(plan.aiItems.filter((item) => item.id.startsWith("ai:sku:")).length, 1);
    assert.ok(plan.aiItems.find((item) => item.id === "ai:variant:v-black:sku"));
    assert.ok(plan.aiItems.find((item) => item.id === "ai:variant:v-white:sku"));

    const skuBlackL = plan.skus.find((sku) => sku.id === "v-black__l");
    assert.equal(skuBlackL.override, true);
    assert.equal(skuBlackL.baseItemId, "ai:sku:v-black__l:sku");
    assert.equal(skuBlackL.overrideItemId, "ai:sku:v-black__l:sku");

    for (const id of ["v-black__s", "v-black__m"]) {
        const sku = plan.skus.find((entry) => entry.id === id);
        assert.equal(sku.override, false);
        assert.equal(sku.baseItemId, "ai:variant:v-black:sku");
    }
    for (const id of ["v-white__s", "v-white__m", "v-white__l"]) {
        const sku = plan.skus.find((entry) => entry.id === id);
        assert.equal(sku.override, false);
        assert.equal(sku.baseItemId, "ai:variant:v-white:sku");
    }
});

test("某颜色全部 SKU 都被单独覆写时不再生成该颜色的共享 SKU 基础图", () => {
    const plan = basePlan({
        skuOverrides: {
            "v-black__s": [ref("o1")],
            "v-black__m": [ref("o2")],
            "v-black__l": [ref("o3")],
        },
    });
    assert.equal(plan.aiItems.some((item) => item.id === "ai:variant:v-black:sku"), false);
    assert.ok(plan.aiItems.some((item) => item.id === "ai:variant:v-white:sku"));
    // 6 主图 + 8 详情 + 白基础 1 + 黑覆写 3
    assert.equal(plan.aiItems.length, 18);
    plan.skus
        .filter((sku) => sku.variantId === "v-black")
        .forEach((sku) => assert.equal(sku.override, true));
});

test("停用槽位：SKU 槽 / 详情槽 / 长图各自关闭后的口径", () => {
    const noSku = basePlan({ slots: { sku: false } });
    assert.equal(noSku.aiItems.filter((item) => item.group === "sku").length, 0);
    assert.equal(noSku.aiItems.length, 14);
    assert.equal(noSku.totalOutputCount, 16);
    noSku.skus.forEach((sku) => assert.equal(sku.baseItemId, ""));

    const noDetailParams = basePlan({ slots: { detail_params: false } });
    assert.equal(noDetailParams.aiItems.filter((item) => item.group === "detail").length, 6);
    assert.equal(noDetailParams.aiItems.filter((item) => item.group === "sku").length, 3);
    noDetailParams.longItems.forEach((item) => assert.equal(item.dependsOn?.length, 3));

    const noLong = basePlan({ slots: { composeLong: false } });
    assert.equal(noLong.longItems.length, 0);
    assert.equal(noLong.aiItems.length, 17);

    // 一个详情槽都不开却要长图 → 校验拦住
    const noDetailAll = basePlan({
        slots: { detail_hero: false, detail_selling: false, detail_detail: false, detail_params: false, composeLong: false },
    });
    const errors = validateEcommerceInput({
        product,
        variants,
        sizes,
        slots: { ...defaultEcommerceSlotConfig, composeLong: true, detail_hero: false, detail_selling: false, detail_detail: false, detail_params: false },
        plan: noDetailAll,
    });
    assert.ok(errors.some((message) => message.includes("至少启用一个详情分屏")));
});

test("全部成功后导出清单：22 张图、6 行 SKU 对照、引用文件全部真实存在", () => {
    const plan = basePlan();
    const manifest = buildEcommerceExportManifest(plan, product, allAvailable(plan));

    assert.equal(manifest.aiFiles.length, 14);
    assert.equal(manifest.longFiles.length, 2);
    assert.equal(manifest.skuFiles.length, 6);
    assert.equal(manifest.skuRows.length, 6);
    assert.deepEqual(manifest.missing, []);

    const allFiles = [...manifest.aiFiles, ...manifest.longFiles, ...manifest.skuFiles];
    const allPaths = allFiles.map(imagePath);
    assert.equal(new Set(allPaths).size, 22);
    const pathSet = new Set(allPaths);

    for (const row of manifest.skuRows) {
        assert.equal(row.skuImageFile.startsWith("images/"), true);
        const main = row.mainFiles.split(" | ").filter(Boolean);
        const detail = row.detailFiles.split(" | ").filter(Boolean);
        assert.equal(main.length, 3);
        assert.equal(detail.length, 4);
        assert.ok(row.longFile.startsWith("images/"));
        for (const path of [row.skuImageFile, row.longFile, ...main, ...detail]) assert.ok(pathSet.has(path), `引用了不存在的文件：${path}`);
        assert.equal(row.missing, "");
    }

    const overridden = manifest.skuRows.filter((row) => row.override === "是");
    assert.equal(overridden.length, 1);
    assert.equal(overridden[0].color, "黑色");
    assert.equal(overridden[0].size, "L");

    // 走一遍「按实际写入路径重建」：全部命中时与清单一致
    const finalized = finalizeEcommerceSkuRows(manifest, allPaths);
    assert.deepEqual(finalized, manifest.skuRows);
});

test("未写入压缩包的路径不会留在 CSV 引用里，并写明原因", () => {
    const plan = basePlan();
    const manifest = buildEcommerceExportManifest(plan, product, allAvailable(plan));
    const allPaths = [...manifest.aiFiles, ...manifest.longFiles, ...manifest.skuFiles].map(imagePath);

    // 模拟：黑色第一张详情图读写失败、黑色 L 的 SKU 图未写入
    const blackDetail = manifest.aiFiles.find((file) => file.variantId === "v-black" && file.usageLabel === "详情分屏");
    const blackL = manifest.skuRows.find((row) => row.color === "黑色" && row.size === "L");
    const blackLSku = manifest.skuFiles.find((file) => file.skuId === "v-black__l");
    const skipped = new Set([imagePath(blackDetail), imagePath(blackLSku)]);
    const written = allPaths.filter((path) => !skipped.has(path));

    const finalized = finalizeEcommerceSkuRows(manifest, written);
    const blackLFinal = finalized.find((row) => row.color === "黑色" && row.size === "L");
    assert.equal(blackLFinal.skuImageFile, "");
    assert.ok(blackLFinal.missing.includes("SKU图缺图"));
    assert.equal(blackLFinal.detailFiles.split(" | ").length, 3);
    for (const row of finalized) {
        for (const path of [row.skuImageFile, row.longFile, ...row.mainFiles.split(" | "), ...row.detailFiles.split(" | ")].filter(Boolean)) {
            assert.ok(written.includes(path), `CSV 引用了未写入的文件：${path}`);
        }
    }
});

test("缺 1 张详情分屏：引用保留在可写入部分，长图与相关 SKU 行写明缺因", () => {
    const plan = basePlan();
    const status = allAvailable(plan);
    const blackHero = plan.aiItems.find((item) => item.variantId === "v-black" && item.slotId === "detail_hero");
    status[blackHero.id] = { available: false, missing: "生成失败：上游超时" };

    const manifest = buildEcommerceExportManifest(plan, product, status);
    const file = manifest.aiFiles.find((entry) => entry.itemId === blackHero.id);
    assert.equal(file.available, false);
    assert.equal(file.missing, "生成失败：上游超时");
    assert.ok(manifest.missing.some((line) => line.includes("生成失败：上游超时")));

    const blackLong = manifest.longFiles.find((entry) => entry.variantId === "v-black");
    assert.equal(blackLong.available, false);
    assert.match(blackLong.missing, /详情分屏缺图/);
    assert.equal(manifest.longFiles.find((entry) => entry.variantId === "v-white").available, true);

    for (const row of manifest.skuRows.filter((entry) => entry.color === "黑色")) {
        assert.equal(row.detailFiles.split(" | ").length, 3);
        assert.equal(row.longFile, "");
        assert.ok(row.missing.includes("详情长图缺图"));
    }
    for (const row of manifest.skuRows.filter((entry) => entry.color === "白色")) {
        assert.equal(row.detailFiles.split(" | ").length, 4);
        assert.ok(row.longFile.startsWith("images/"));
    }
});

test("关闭 SKU 槽：skuImageFile 留空且不把「未启用 SKU 图」重复计入全局缺图", () => {
    const plan = basePlan({ slots: { sku: false } });
    const manifest = buildEcommerceExportManifest(plan, product, allAvailable(plan));

    assert.equal(manifest.skuFiles.length, 6);
    manifest.skuFiles.forEach((file) => assert.equal(file.available, false));
    manifest.skuRows.forEach((row) => {
        assert.equal(row.skuImageFile, "");
        assert.equal(row.override, "否");
        assert.ok(row.missing.includes("未启用 SKU 图"));
    });
    // 其余 14 张主图/详情 + 2 张长图完整
    assert.equal(manifest.aiFiles.length, 14);
    assert.equal(manifest.longFiles.filter((file) => file.available).length, 2);
    assert.equal(manifest.missing.some((line) => line.includes("未启用 SKU 图")), false);
});

test("SKU 编码自动去重，重复的颜色/尺码组合不会撞码", () => {
    const entries = buildEcommerceSkuEntries(
        product,
        [
            { id: "a", name: "黑色", code: "BK", references: [] },
            { id: "b", name: "黑色", code: "BK", references: [] },
        ],
        [
            { id: "s", name: "S", code: "" },
            { id: "m", name: "M", code: "" },
        ],
    );
    assert.equal(entries.length, 4);
    assert.equal(new Set(entries.map((entry) => entry.code.toLowerCase())).size, 4);
    const used = new Set(["ts01-bk-s"]);
    assert.equal(buildSkuCode("TS01", { name: "黑色", code: "BK" }, { name: "S", code: "S" }, used), "TS01-BK-S-2");
});
