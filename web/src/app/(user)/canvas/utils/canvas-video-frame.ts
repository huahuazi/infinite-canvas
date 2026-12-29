"use client";

export type VideoFramePosition = "first" | "last" | "current";

// 等待视频事件的上限：视频卡住 / 编码异常时事件永远不会触发，
// 没有超时的话「截取视频帧」会一直转圈不返回。
const VIDEO_EVENT_TIMEOUT = 15000;

export async function captureVideoFrame(source: string, position: VideoFramePosition, currentTime: number) {
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    try {
        const metadataLoaded = waitForVideo(video, "loadedmetadata");
        video.src = source;
        video.load();

        await metadataLoaded;
        if (!video.videoWidth || !video.videoHeight) throw new Error("视频还没有可用的画面");
        // 流式 / 未写入时长的视频 duration 是 Infinity，seek 到 Infinity 永远等不到 seeked，这里当作 0 处理
        const duration = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.001) : 0;
        const requested = position === "first" ? 0 : position === "last" ? duration : Math.min(Math.max(0, currentTime), duration);
        const time = Number.isFinite(requested) && requested > 0 ? requested : 0;
        if (time && Math.abs(video.currentTime - time) > 0.001) {
            const seeked = waitForVideo(video, "seeked");
            video.currentTime = time;
            await seeked;
        } else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
            await waitForVideo(video, "loadeddata");
        }

        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("当前浏览器无法截取视频画面");
        context.drawImage(video, 0, 0);
        return await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => (result ? resolve(result) : reject(new Error("Failed to capture video frame"))), "image/png"));
    } catch (error) {
        // 读取失败时给出明确原因（视频损坏 / 格式不支持 / 地址不可访问），而不是一句泛泛的读取失败
        if (error instanceof Error && error.message === "Failed to read video frame") throw new Error("无法读取视频帧：视频可能已损坏、格式不受支持或地址不可访问");
        throw error;
    } finally {
        video.removeAttribute("src");
        video.load();
    }
}

function waitForVideo(video: HTMLVideoElement, eventName: "loadedmetadata" | "loadeddata" | "seeked") {
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => fail(new Error(`读取视频画面超时（等待 ${eventName}）`)), VIDEO_EVENT_TIMEOUT);
        const finish = () => {
            cleanup();
            resolve();
        };
        const fail = (error: Error) => {
            cleanup();
            reject(error);
        };
        const onError = () => fail(new Error("Failed to read video frame"));
        const cleanup = () => {
            clearTimeout(timer);
            video.removeEventListener(eventName, finish);
            video.removeEventListener("error", onError);
        };
        video.addEventListener(eventName, finish);
        video.addEventListener("error", onError);
    });
}
