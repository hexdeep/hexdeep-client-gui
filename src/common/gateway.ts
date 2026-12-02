import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import Vue from "vue";

export interface GatewayConnection {
    /** 完整授权链接，例如 http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX */
    rawUrl: string;
    /** 网关服务端基址（不含末尾斜杠和 /api），例如 http://192.168.31.166:8082 */
    serverBase: string;
    /** 授权码（调用云端 API 的 Bearer token） */
    token: string;
    /** 目标板卡的局域网 IP（或回退展示标识） */
    address: string;
    /** 目标板卡的设备 ID（来自 system_info） */
    deviceId: string;
    /** 备注 */
    remark?: string;
    /** 授权码签发与过期时间 */
    issuedAt?: string;
    expiresAt?: string;
}

export const AUTH_CODE_QUERY_KEY = "authorization_code";

/**
 * 从当前浏览器地址栏读取 authorization_code 查询参数：
 * 例如 http://192.168.31.54/?authorization_code=http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX
 * 若未携带该参数，返回空字符串（保持原有直连 super_sdk 逻辑）。
 */
export function readAuthorizationCodeFromLocation(): string {
    try {
        const params = new URLSearchParams(window.location.search);
        return (params.get(AUTH_CODE_QUERY_KEY) || "").trim();
    } catch {
        return "";
    }
}

/**
 * 解析授权链接，例如：
 *   http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX
 * -> serverBase = "http://192.168.31.166:8082", token = "HbyzTrr2gahissxZwc8oQX"
 * 也兼容带子路径前缀的部署，例如 https://gw.example.com/prefix/TOKEN
 */
export function parseGatewayAccessUrl(input: string): { serverBase: string; token: string; rawUrl: string } {
    const trimmed = (input || "").trim();
    if (!trimmed) {
        throw new Error("请输入授权链接");
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error("授权链接格式无效，示例：http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("授权链接必须以 http:// 或 https:// 开头");
    }
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
        throw new Error("授权链接末尾缺少授权码");
    }
    const token = decodeURIComponent(segments[segments.length - 1]).trim();
    if (!token) {
        throw new Error("授权码不能为空");
    }
    const prefixSegments = segments.slice(0, -1);
    const basePath = prefixSegments.length > 0 ? "/" + prefixSegments.join("/") : "";
    const serverBase = `${parsed.origin}${basePath}`.replace(/\/+$/, "");
    return {
        serverBase,
        token,
        rawUrl: `${serverBase}/${encodeURIComponent(token)}`,
    };
}

const initialAuthCode = readAuthorizationCodeFromLocation();

/** 响应式状态，供 UIRoot / Nav / 连接弹窗直接观察 */
export const gatewayState = Vue.observable<{
    /** 是否处于网关转发模式（仅当地址栏带有 authorization_code 参数时为 true） */
    enabled: boolean;
    /** 正在校验 URL 中传入的 authorization_code */
    initializing: boolean;
    /** 初始化失败时的错误提示 */
    initError: string;
    /** 初始地址栏中的 authorization_code 原始值（路由跳转时自动保留） */
    rawAuthParam: string;
    connections: GatewayConnection[];
    activeToken: string;
}>({
    enabled: Boolean(initialAuthCode),
    initializing: Boolean(initialAuthCode),
    initError: "",
    rawAuthParam: initialAuthCode,
    connections: [],
    activeToken: "",
});

/** 当前是否通过 core-gateway 网关转发调用接口 */
export function isGatewayMode(): boolean {
    return gatewayState.enabled;
}

export function hasGatewayConnection(): boolean {
    return gatewayState.connections.length > 0;
}

export function getGatewayConnections(): GatewayConnection[] {
    return gatewayState.connections;
}

export function getPrimaryGateway(): GatewayConnection | undefined {
    if (gatewayState.connections.length === 0) return undefined;
    return (
        gatewayState.connections.find((c) => c.token === gatewayState.activeToken) ||
        gatewayState.connections[0]
    );
}

/**
 * 同步当前已连接授权码到浏览器地址栏的 authorization_code 参数，
 * 保证刷新页面或切换菜单时保持网关模式。
 */
function syncUrlAuthParam() {
    try {
        const url = new URL(window.location.href);
        if (gatewayState.connections.length > 0) {
            const joined = gatewayState.connections.map((c) => c.rawUrl).join(",");
            gatewayState.rawAuthParam = joined;
            url.searchParams.set(AUTH_CODE_QUERY_KEY, joined);
        } else {
            gatewayState.rawAuthParam = "";
            url.searchParams.delete(AUTH_CODE_QUERY_KEY);
        }
        window.history.replaceState(window.history.state, "", url.toString());
    } catch {
        // ignore
    }
}

/** 启动时若地址栏带有 authorization_code，则校验并初始化网关连接 */
export async function initGatewayFromLocation(): Promise<void> {
    if (!gatewayState.enabled) return;
    const raw = gatewayState.rawAuthParam || readAuthorizationCodeFromLocation();
    if (!raw) {
        gatewayState.enabled = false;
        gatewayState.initializing = false;
        return;
    }
    gatewayState.initializing = true;
    gatewayState.initError = "";
    const parts = raw
        .split(/[,\r\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    try {
        let first = true;
        for (const item of parts) {
            await connectGatewayAccessUrl(item, first ? "replace" : "add", false);
            first = false;
        }
        syncUrlAuthParam();
    } catch (err: any) {
        gatewayState.initError = err?.message || String(err);
    } finally {
        gatewayState.initializing = false;
    }
}

/**
 * 根据页面侧传入的 hostKey（可能是板卡 IP、deviceId 或 token）定位对应的网关连接；
 * 未匹配或未传时回退到当前默认连接。
 */
export function resolveGateway(hostKey?: string): GatewayConnection {
    const list = gatewayState.connections;
    if (list.length === 0) {
        throw new Error("未配置网关授权码，请先输入授权链接");
    }
    if (hostKey) {
        const matched = list.find(
            (c) =>
                c.address === hostKey ||
                c.deviceId === hostKey ||
                c.token === hostKey ||
                c.rawUrl === hostKey
        );
        if (matched) return matched;
    }
    return getPrimaryGateway()!;
}

/** 更新某条连接的设备元数据（IP / deviceId / remark） */
export function updateGatewayMeta(
    token: string,
    patch: Partial<Pick<GatewayConnection, "address" | "deviceId" | "remark">>
) {
    const item = gatewayState.connections.find((c) => c.token === token);
    if (!item) return;
    if (patch.address) item.address = patch.address;
    if (patch.deviceId) item.deviceId = patch.deviceId;
    if (patch.remark !== undefined) item.remark = patch.remark;
}

export function removeGatewayConnection(token: string) {
    const idx = gatewayState.connections.findIndex((c) => c.token === token);
    if (idx < 0) return;
    gatewayState.connections.splice(idx, 1);
    if (gatewayState.activeToken === token) {
        gatewayState.activeToken = gatewayState.connections[0]?.token || "";
    }
    if (gatewayState.connections.length === 0) {
        gatewayState.enabled = false;
    }
    syncUrlAuthParam();
}

export function exitGatewayMode() {
    gatewayState.connections.splice(0, gatewayState.connections.length);
    gatewayState.activeToken = "";
    gatewayState.enabled = false;
    gatewayState.initializing = false;
    gatewayState.initError = "";
    syncUrlAuthParam();
}

/**
 * 验证并保存一条授权链接（可覆盖或追加）：
 * 1. GET /api/access/credential 校验授权码有效性并读取租期
 * 2. GET /api/host/device/system_info 获取板卡局域网 IP / device_id / remark（失败不阻断连接）
 */
export async function connectGatewayAccessUrl(
    input: string,
    mode: "replace" | "add" = "add",
    syncUrl: boolean = true
): Promise<GatewayConnection> {
    const { serverBase, token, rawUrl } = parseGatewayAccessUrl(input);

    const credRes = await fetch(`${serverBase}/api/access/credential`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    const credText = await credRes.text();
    let credJson: any;
    try {
        credJson = JSON.parse(credText);
    } catch {
        throw new Error(`网关响应异常 (HTTP ${credRes.status})`);
    }
    if (!credRes.ok || credJson.code !== "OK") {
        throw new Error(formatGatewayError(credJson.code, credRes.status));
    }

    let address = `board-${token.slice(0, 6)}`;
    let deviceId = token.slice(0, 12);
    let remark = "";

    try {
        const infoRes = await fetch(`${serverBase}/api/host/device/system_info`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (infoRes.ok) {
            const infoJson = await infoRes.json();
            if (infoJson?.code === 200 && infoJson.data) {
                if (infoJson.data.ip) address = String(infoJson.data.ip);
                if (infoJson.data.device_id) deviceId = String(infoJson.data.device_id);
                if (infoJson.data.remark) remark = String(infoJson.data.remark);
            }
        }
    } catch (e) {
        console.warn("Fetch initial system_info failed:", e);
    }

    const conn: GatewayConnection = {
        rawUrl,
        serverBase,
        token,
        address,
        deviceId,
        remark,
        issuedAt: credJson.data?.issuedAt,
        expiresAt: credJson.data?.expiresAt,
    };

    if (mode === "replace") {
        gatewayState.connections.splice(0, gatewayState.connections.length, conn);
    } else {
        const existingIdx = gatewayState.connections.findIndex(
            (c) => c.token === conn.token && c.serverBase === conn.serverBase
        );
        if (existingIdx >= 0) {
            gatewayState.connections.splice(existingIdx, 1, conn);
        } else {
            const sameAddrIdx = gatewayState.connections.findIndex(
                (c) => c.address === conn.address && c.deviceId === conn.deviceId
            );
            if (sameAddrIdx >= 0) {
                gatewayState.connections.splice(sameAddrIdx, 1, conn);
            } else {
                gatewayState.connections.push(conn);
            }
        }
    }
    gatewayState.enabled = true;
    gatewayState.initError = "";
    gatewayState.activeToken = conn.token;
    if (syncUrl) {
        syncUrlAuthParam();
    }
    return conn;
}

/** 构造云端 API 完整 URL：${serverBase}/api/${path} */
export function gatewayApiUrl(path: string, hostKey?: string): URL {
    const conn = resolveGateway(hostKey);
    const cleanPath = path.replace(/^\/+/, "");
    return new URL(`${conn.serverBase}/api/${cleanPath}`);
}

/** 构造带 token 查询参数的 WebSocket URL（浏览器 WebSocket 不支持自定义 Authorization 头） */
export function gatewayWsUrl(path: string, hostKey?: string): URL {
    const conn = resolveGateway(hostKey);
    const httpUrl = gatewayApiUrl(path, hostKey);
    httpUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
    httpUrl.searchParams.set("token", conn.token);
    return httpUrl;
}

/** 获取网关 API 文档地址 */
export function gatewayDocsUrl(hostKey?: string): string {
    const conn = hostKey
        ? gatewayState.connections.find((c) => c.address === hostKey) || getPrimaryGateway()
        : getPrimaryGateway();
    return conn ? `${conn.serverBase}/api/docs` : "";
}

/** 带 Bearer 授权码的 fetch */
export function gatewayFetch(path: string, init: RequestInit = {}, hostKey?: string): Promise<Response> {
    const conn = resolveGateway(hostKey);
    const url = gatewayApiUrl(path, hostKey);
    const headers = new Headers(init.headers || {});
    if (!headers.has("Authorization")) {
        headers.set("Authorization", `Bearer ${conn.token}`);
    }
    return fetch(url.toString(), { ...init, headers });
}

/** 带 Bearer 授权码的 axios 请求 */
export function gatewayAxios<T = any>(
    path: string,
    config: AxiosRequestConfig = {},
    hostKey?: string
): Promise<AxiosResponse<T>> {
    const conn = resolveGateway(hostKey);
    const url = gatewayApiUrl(path, hostKey).toString();
    const headers = {
        ...(config.headers || {}),
        Authorization: `Bearer ${conn.token}`,
    };
    return axios({ ...config, url, headers });
}

/** 带 Bearer 授权码与上传进度回调的 XHR multipart 上传 */
export function gatewayXhrUpload<T = any>(
    path: string,
    formData: FormData,
    onProgress?: (event: ProgressEvent) => void,
    hostKey?: string
): { promise: Promise<T>; cancel: () => void } {
    const conn = resolveGateway(hostKey);
    const url = gatewayApiUrl(path, hostKey).toString();
    const xhr = new XMLHttpRequest();

    const promise = new Promise<T>((resolve, reject) => {
        xhr.open("POST", url, true);
        xhr.setRequestHeader("Authorization", `Bearer ${conn.token}`);
        if (onProgress) {
            xhr.upload.onprogress = onProgress;
        }
        xhr.onload = () => {
            try {
                const json = JSON.parse(xhr.responseText);
                if (xhr.status >= 200 && xhr.status < 300 && json.code === 200) {
                    resolve(json.data);
                } else if (typeof json.code === "string" && json.code !== "OK") {
                    reject(new Error(formatGatewayError(json.code, xhr.status)));
                } else {
                    reject(new Error(json.err || `Upload failed: ${xhr.status} ${xhr.statusText}`));
                }
            } catch {
                reject(new Error(`Invalid response: ${xhr.status} ${xhr.statusText}`));
            }
        };
        xhr.onerror = () => reject(new Error("Network error during upload"));
        xhr.onabort = () => reject("aborted");
        xhr.send(formData);
    });

    return { promise, cancel: () => xhr.abort() };
}

/**
 * 通过 fetch 流式读取 SSE（替代不支持 Authorization 请求头的 EventSource）。
 * 返回取消订阅函数，调用后立即中止连接。
 */
export function gatewaySubscribeSSE(
    path: string,
    onData: (rawData: string) => void,
    options: {
        hostKey?: string;
        onError?: (e: any) => void;
        onStatusChange?: (connected: boolean) => void;
        reconnect?: boolean;
    } = {}
): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let retryTimer: any = null;

    const connect = async () => {
        if (closed) return;
        controller = new AbortController();
        try {
            const res = await gatewayFetch(
                path,
                {
                    method: "GET",
                    headers: { Accept: "text/event-stream" },
                    signal: controller.signal,
                },
                options.hostKey
            );
            if (!res.ok || !res.body) {
                let errMsg = `SSE failed: HTTP ${res.status}`;
                try {
                    const j = await res.json();
                    if (typeof j?.code === "string") errMsg = formatGatewayError(j.code, res.status);
                    else if (j?.err) errMsg = j.err;
                } catch {
                    // ignore
                }
                throw new Error(errMsg);
            }
            options.onStatusChange?.(true);
            const reader = res.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let buffer = "";

            while (!closed) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() ?? "";
                for (const line of lines) {
                    if (line.startsWith("data:")) {
                        const payload = line.slice(5).trimStart();
                        if (payload) onData(payload);
                    }
                }
            }
            options.onStatusChange?.(false);
        } catch (err: any) {
            if (closed || err?.name === "AbortError") return;
            options.onStatusChange?.(false);
            options.onError?.(err);
        }

        if (!closed && options.reconnect) {
            retryTimer = setTimeout(connect, 3000);
        }
    };

    connect();

    return () => {
        closed = true;
        if (retryTimer) clearTimeout(retryTimer);
        controller?.abort();
    };
}

/** 带 Bearer 授权码的文件下载（用于替代无法携带请求头的 location.href / <a href>） */
export async function gatewayDownloadFile(
    path: string,
    fallbackFilename: string,
    hostKey?: string
): Promise<void> {
    const res = await gatewayFetch(path, { method: "GET" }, hostKey);
    const contentType = res.headers.get("Content-Type") || "";
    if (!res.ok || contentType.includes("application/json")) {
        const text = await res.text();
        let errMsg = `下载失败 (HTTP ${res.status})`;
        try {
            const json = JSON.parse(text);
            if (typeof json.code === "string") {
                errMsg = formatGatewayError(json.code, res.status);
            } else if (json.err) {
                errMsg = json.err;
            }
        } catch {
            if (text) errMsg = text;
        }
        throw new Error(errMsg);
    }

    let filename = fallbackFilename;
    const cd = res.headers.get("Content-Disposition") || "";
    const match = /filename\*=UTF-8''([^;\n]+)|filename="?([^";\n]+)"?/i.exec(cd);
    if (match) {
        filename = decodeURIComponent(match[1] || match[2] || fallbackFilename);
    }

    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename || "download";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
}

export function formatGatewayError(code: string, status?: number): string {
    const map: Record<string, string> = {
        UNAUTHORIZED: "授权码无效或已失效，请重新检查 authorization_code",
        ACCESS_CODE_EXPIRED: "授权码已过期，请联系管理员重新获取",
        ACCESS_CODE_REVOKED: "授权码已被吊销",
        ACCESS_CODE_LOCKED: "授权码已绑定其他客户端，无法在此设备使用",
        HOST_OFFLINE: "目标设备离线",
        GATEWAY_OFFLINE: "边缘网关离线",
        HOST_BUSY: "目标设备繁忙，请稍后重试",
        INSTRUCTION_TIMEOUT: "网关指令执行超时",
        HOST_NOT_FOUND: "设备不存在",
        SUPER_SDK_UNREACHABLE: "板卡服务不可达",
        SUPER_SDK_ERROR: "板卡服务返回异常",
        GATEWAY_UNSUPPORTED: "当前边缘网关版本暂不支持该操作",
        INVALID_REQUEST: "请求参数无效",
        INVALID_REQUEST_BODY: "请求体参数无效",
        INVALID_INSTANCE_PATH: "目标路径无效，仅支持上传到 /sdcard 等共享存储目录",
        UPLOAD_TOO_LARGE: "上传文件超出大小限制",
        UPLOAD_IN_PROGRESS: "当前设备已有上传任务正在进行",
        IMAGE_NOT_IN_CATALOG: "该镜像不在官方镜像目录中",
        IMAGE_CATALOG_UNREACHABLE: "官方镜像目录服务暂不可达",
        INVALID_IMAGE_SOURCE: "镜像来源类型无效",
        INVALID_IMAGE_URL: "自定义镜像仅支持合法的 HTTPS 地址",
        INVALID_IMAGE_REPOSITORY: "自定义镜像的 repository:tag 格式无效",
        TASK_NOT_FOUND: "拉取任务不存在或已过期",
        TASK_NOT_CANCELLABLE: "当前任务状态不可取消",
        NO_RELAY_NODES: "当前网关未配置可用的中继节点",
        NO_HTTP_RELAY_NODES: "当前网关没有支持 HTTP 转发的在线中继节点",
        RELAY_NODE_UNAVAILABLE: "所选中继节点当前不可用",
        HOST_UNREACHABLE: "目标板卡不可达",
        GATEWAY_NOT_CONNECTED: "边缘网关尚未连接到中继节点，请稍后重试",
        RELAY_BUSY: "中继节点当前繁忙，请稍后重试",
        GATEWAY_TIMEOUT: "等待边缘网关响应超时",
        GATEWAY_ERROR: "边缘网关转发请求失败",
    };
    return map[code] || (status ? `${code} (HTTP ${status})` : code);
}
