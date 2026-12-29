// 让 node --test 直接运行 web/src 下的 TS/TSX 模块：
// 1) 解析 "@/..." 别名与无扩展名导入；2) 用项目自带的 typescript 转译 .ts/.tsx。
import { registerHooks } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

const root = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const require = createRequire(import.meta.url);
const ts = require("typescript");

function resolveFile(base) {
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return "";
}

const STYLE_EXT = /\.(css|less|scss)$/i;

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (STYLE_EXT.test(specifier)) {
            return { url: "data:text/javascript,export default {}", shortCircuit: true };
        }
        if (specifier.startsWith("@/")) {
            const file = resolveFile(path.join(root, "src", specifier.slice(2)));
            if (file) return { url: pathToFileURL(file).href, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
            const parent = path.dirname(fileURLToPath(context.parentURL));
            const file = resolveFile(path.resolve(parent, specifier));
            if (file) return { url: pathToFileURL(file).href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
        if (url.startsWith("file:") && /\.(ts|tsx)$/.test(url)) {
            const source = readFileSync(fileURLToPath(url), "utf8");
            const out = ts.transpileModule(source, {
                fileName: fileURLToPath(url),
                compilerOptions: {
                    module: ts.ModuleKind.ESNext,
                    target: ts.ScriptTarget.ES2022,
                    jsx: ts.JsxEmit.ReactJSX,
                    verbatimModuleSyntax: false,
                },
            }).outputText;
            return { format: "module", source: out, shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});
