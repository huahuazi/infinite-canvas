import test from "node:test";
import assert from "node:assert/strict";

import {
    collectPortableStorageKeys,
    isCollectableStorageKey,
    isPortableStorageKey,
    isServerStorageKey,
    portableStorageKeyPrefixForMime,
    serverObjectId,
} from "../src/app/(user)/canvas/utils/canvas-storage-keys.ts";

test("导入只接受项目实际会产生的本地素材键形态", () => {
    assert.equal(isPortableStorageKey("image:abc_123"), true);
    assert.equal(isPortableStorageKey("file:abc-123"), true);
    assert.equal(isPortableStorageKey("asset-media:xyz"), true);
    assert.equal(isPortableStorageKey("audio-reference:xyz"), true);
    assert.equal(isPortableStorageKey("server:object-1"), false);
    assert.equal(isPortableStorageKey("https://evil.example/a.png"), false);
    assert.equal(isPortableStorageKey("data:image/png;base64,xxx"), false);
    assert.equal(isPortableStorageKey("evil:abc"), false);
    assert.equal(isPortableStorageKey("../image:abc"), false);
    assert.equal(isPortableStorageKey(undefined), false);
});

test("导出识别本地键与云端键，并排除会话地址与非法键", () => {
    assert.equal(isCollectableStorageKey("image:abc"), true);
    assert.equal(isCollectableStorageKey("server:object-1"), true);
    assert.equal(isCollectableStorageKey("server:webdav:canvas%2Fuser%2Fa.png"), true);
    assert.equal(isCollectableStorageKey("server:"), false);
    assert.equal(isCollectableStorageKey("server:webdav:"), false);
    assert.equal(isCollectableStorageKey("blob:http://localhost/abc"), false);
    assert.equal(isCollectableStorageKey("https://cdn.example/a.png"), false);
    assert.equal(isCollectableStorageKey("javascript:alert(1)"), false);
    assert.equal(isServerStorageKey("server:object-1"), true);
    assert.equal(serverObjectId("server:object-1"), "object-1");
    assert.equal(serverObjectId("server:webdav:canvas%2Fa.png"), "");
    assert.equal(portableStorageKeyPrefixForMime("image/webp", "image"), "image");
    assert.equal(portableStorageKeyPrefixForMime("video/mp4", "media"), "video");
    assert.equal(portableStorageKeyPrefixForMime("application/octet-stream", "image"), "image");
});

test("导入反查能收集生效画布内容里的合法本地引用并忽略云端与会话地址", () => {
    const keys = collectPortableStorageKeys({
        nodes: [
            { type: "image", metadata: { storageKey: "image:node-1", content: "blob:http://localhost/1" } },
            { type: "video", metadata: { storageKey: "server:old-cloud", content: "https://old.example/v.mp4" } },
        ],
        chatSessions: [{ messages: [{ references: ["image:ref-1", "server:old-cloud", "https://x/y.png"] }] }],
    });
    assert.deepEqual([...keys].sort(), ["image:node-1", "image:ref-1"]);
});
