import { makeHostVmApiUrl, makeMacvlanVmApiUrl, makeVmApiUrl } from "@/common/common";
import { Config } from "@/common/Config";
import {
    formatGatewayError,
    gatewayAxios,
    gatewayDownloadFile,
    gatewayFetch,
    gatewaySubscribeSSE,
    gatewayXhrUpload,
    getGatewayConnections,
    isGatewayMode,
    resolveGateway,
    updateGatewayMeta,
} from "@/common/gateway";
import axios, { AxiosProgressEvent } from "axios";
import { decamelizeKeys } from "humps";
import qs from "qs";
import { ApiBase, ApiCodeError } from "./api_base";
import {
    BatchCreateResponse,
    ClearGarbageReq,
    CloneVmParam,
    CreateParam,
    DeviceDetail,
    DeviceInfo,
    DeviceModelInfo,
    DiscoverInfo,
    DiskListInfo,
    DockerEditParam,
    DockerImageUsageInfo,
    FilelistInfo,
    FirmwareVersionInfo,
    HostDetailInfo,
    HostInfo,
    ImageInfo,
    IscsiInfo,
    IscsiTargetInfo,
    MobileModelFile,
    MobileModelList,
    NbdInfo,
    NvmeInfo,
    S5setParam,
    SDKImagesRes,
    StartupInfo,
    StartupRestartPolicy,
    SwapInfo,
} from "./device_define";

// VIP镜像受限错误
export class VipImageRestrictedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "VipImageRestrictedError";
    }
}

class DeviceApi extends ApiBase {
    private httpRelayCache = new Map<
        string,
        {
            session?: { baseUrl: string; token: string; expiresAt: number; ops: string[] };
            inFlight?: Promise<{ baseUrl: string; token: string; expiresAt: number; ops: string[] }>;
            fallbackUntil?: number;
        }
    >();

    /**
     * 获取并缓存当前网关连接的 HTTP Relay 会话：
     * - 并发请求共享同一个 inFlight Promise（避免多台云机同时刷新截图时重复调 POST /access/http-relay）
     * - 距过期时间不足 3 分钟时自动续期，保持边缘网关持续轮询
     */
    private async getOrStartHttpRelay(
        ip: string,
        forceRefresh: boolean = false
    ): Promise<{ baseUrl: string; token: string; expiresAt: number; ops: string[] }> {
        const conn = resolveGateway(ip);
        const key = `${conn.serverBase}|${conn.token}`;
        let entry = this.httpRelayCache.get(key);
        if (!entry) {
            entry = {};
            this.httpRelayCache.set(key, entry);
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const RENEW_AHEAD_SEC = 180;
        if (!forceRefresh && entry.session && entry.session.expiresAt - nowSec > RENEW_AHEAD_SEC) {
            return entry.session;
        }
        if (forceRefresh) {
            entry.session = undefined;
        }
        if (!entry.inFlight) {
            entry.inFlight = this.startHttpRelay(ip)
                .then((session) => {
                    entry!.session = session;
                    entry!.fallbackUntil = undefined;
                    return session;
                })
                .finally(() => {
                    entry!.inFlight = undefined;
                });
        }
        return entry.inFlight;
    }

    private invalidateHttpRelay(ip: string, markFallbackMs?: number) {
        try {
            const conn = resolveGateway(ip);
            const key = `${conn.serverBase}|${conn.token}`;
            const entry = this.httpRelayCache.get(key) ?? {};
            entry.session = undefined;
            if (markFallbackMs && markFallbackMs > 0) {
                entry.fallbackUntil = Date.now() + markFallbackMs;
            }
            this.httpRelayCache.set(key, entry);
        } catch {
            // ignore
        }
    }

    private isHttpRelayInFallback(ip: string): boolean {
        try {
            const conn = resolveGateway(ip);
            const entry = this.httpRelayCache.get(`${conn.serverBase}|${conn.token}`);
            return Boolean(entry?.fallbackUntil && Date.now() < entry.fallbackUntil);
        } catch {
            return false;
        }
    }

    // ---- 代理相关 ----

    public async queryS5(hostIp: string, name: string, androidSdk?: string): Promise<S5setParam> {
        let result: Response;
        if (isGatewayMode()) {
            result = await gatewayFetch(`and_api/proxy_query/${encodeURIComponent(name)}`, {}, hostIp);
        } else if (androidSdk) {
            result = await fetch(makeMacvlanVmApiUrl("and_api/proxy_query", androidSdk));
        } else {
            result = await fetch(makeVmApiUrl("and_api/proxy_query", hostIp, name));
        }
        const obj = (await this.handleError(result)) || {};
        obj.protocol_type = Math.max(1, Math.min(4, obj.protocol_type || 1));
        try {
            if (obj.address) obj.address = atob(obj.address);
        } catch (e) {
            console.warn(e);
        }
        obj.password = obj.password || (obj as any).passwd;
        return decamelizeKeys(obj) as S5setParam;
    }

    public async s5set(ip: string, name: string, param: S5setParam, androidSdk?: string): Promise<void> {
        const clean: Record<string, any> = {};
        Object.entries(param || {}).forEach(([k, v]) => {
            if (k === "isOpenProxy" || v === undefined || v === null) return;
            clean[k] = v;
        });
        const formData = qs.stringify(clean);
        if (isGatewayMode()) {
            const result = await gatewayFetch(
                `and_api/proxy_set/${encodeURIComponent(name)}`,
                {
                    method: "POST",
                    body: formData,
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                },
                ip
            );
            return await this.handleError(result);
        }
        if (androidSdk) {
            const result = await fetch(makeMacvlanVmApiUrl("and_api/proxy_set", androidSdk) + `?${qs.stringify(param)}`);
            return await this.handleError(result);
        }
        const result = await fetch(makeVmApiUrl("and_api/proxy_set", ip, name), {
            method: "POST",
            body: qs.stringify(param),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
        return await this.handleError(result);
    }

    public async closeS5(ip: string, name: string, androidSdk?: string): Promise<void> {
        if (isGatewayMode()) {
            const result = await gatewayFetch(`and_api/proxy_stop/${encodeURIComponent(name)}`, {}, ip);
            return await this.handleError(result);
        }
        if (androidSdk) {
            const result = await fetch(makeMacvlanVmApiUrl("and_api/proxy_stop", androidSdk));
            return await this.handleError(result);
        }
        const result = await fetch(makeVmApiUrl("and_api/proxy_stop", ip, name));
        return await this.handleError(result);
    }

    public async checkS5(ip: string, s5Param: S5setParam, check_url: string, androidSdk?: string): Promise<string> {
        if (isGatewayMode()) {
            throw new Error("云端网关暂不支持代理连通性检测接口");
        }
        const query = Object.assign({}, s5Param, { check_url });
        if (androidSdk) {
            const result = await fetch(makeMacvlanVmApiUrl("and_api/proxy_check", androidSdk) + `?${qs.stringify(query)}`);
            return await this.handleError(result);
        }
        const result = await fetch(makeVmApiUrl("and_api/proxy_check", ip) + `?${qs.stringify(query)}`);
        return await this.handleError(result);
    }

    // ---- 容器生命周期（dc_api）----

    public async cloneVm(hostIp: string, name: string, item: CloneVmParam) {
        const result = isGatewayMode()
            ? await gatewayFetch(
                  `dc_api/move/${encodeURIComponent(name)}/${item.index}/${encodeURIComponent(item.dst_name)}`,
                  {},
                  hostIp
              )
            : await fetch(makeVmApiUrl("dc_api/move", hostIp, name, item.index.toString(), item.dst_name));
        return await this.handleError(result);
    }

    public async importDocker(hostIp: string, index: number, name: string, path: string) {
        const result = isGatewayMode()
            ? await gatewayFetch(
                  `dc_api/import/${index}/${encodeURIComponent(name)}?local=${encodeURIComponent(path)}`,
                  {},
                  hostIp
              )
            : await fetch(makeVmApiUrl("dc_api/import", hostIp, index.toString(), name) + `?local=${encodeURIComponent(path)}`);
        return await this.handleError(result);
    }

    public async exportDocker(hostIp: string, name: string) {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/export/${encodeURIComponent(name)}`, {}, hostIp)
            : await fetch(makeVmApiUrl("dc_api/export", hostIp, name));
        return await this.handleError(result);
    }

    public async batchCreate(hostIp: string, num: number, pre_name: string, param: CreateParam): Promise<BatchCreateResponse> {
        const formData = qs.stringify(param);
        const init: RequestInit = {
            method: "POST",
            body: formData,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/batch_create/${num}/${encodeURIComponent(pre_name)}`, init, hostIp)
            : await fetch(makeVmApiUrl("dc_api/batch_create", hostIp, num.toString(), pre_name), init);
        const text = await result.text();
        let json: any;
        try {
            json = JSON.parse(text);
        } catch (e: any) {
            throw new Error(e.message ?? text ?? "unknown error");
        }
        if (typeof json.code === "string") {
            throw new Error(formatGatewayError(json.code, result.status));
        }
        if (json.code !== 200) {
            throw new ApiCodeError(json.err ?? text ?? "unknown error", json.code);
        }
        return json as BatchCreateResponse;
    }

    public async create(param: DockerEditParam): Promise<void> {
        const formData = qs.stringify(param.obj);
        const init: RequestInit = {
            method: "POST",
            body: formData,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/create/${param.obj.index!}/${encodeURIComponent(param.obj.name)}`, init, param.info.hostIp)
            : await fetch(makeVmApiUrl("dc_api/create", param.info.hostIp, param.obj.index!.toString(), param.obj.name), init);
        return await this.handleError(result);
    }

    public async update(param: DockerEditParam): Promise<void> {
        const formData = qs.stringify(param.obj);
        const init: RequestInit = {
            method: "POST",
            body: formData,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/update/${encodeURIComponent(param.info.name)}`, init, param.info.hostIp)
            : await fetch(makeVmApiUrl("dc_api/update", param.info.hostIp, param.info.name), init);
        return await this.handleError(result);
    }

    public async reboot(ip: string, name: string): Promise<string | undefined> {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/reboot/${encodeURIComponent(name)}`, {}, ip)
            : await fetch(makeVmApiUrl("dc_api/reboot", ip, name));
        const j = await result.json();
        if (typeof j.code === "string") {
            throw new Error(formatGatewayError(j.code, result.status));
        }
        if (j.code == 4) {
            return j.err;
        } else if (j.code == 200) {
            return;
        } else {
            throw j.err;
        }
    }

    public async reset(ip: string, name: string): Promise<string | undefined> {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/reset/${encodeURIComponent(name)}`, {}, ip)
            : await fetch(makeVmApiUrl("dc_api/reset", ip, name));
        const j = await result.json();
        if (typeof j.code === "string") {
            throw new Error(formatGatewayError(j.code, result.status));
        }
        if (j.code == 4) {
            return j.err;
        } else if (j.code == 200) {
            return;
        } else {
            throw j.err;
        }
    }

    public async rename(ip: string, name: string, newName: string): Promise<void> {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/rename/${encodeURIComponent(name)}/${encodeURIComponent(newName)}`, {}, ip)
            : await fetch(makeVmApiUrl("dc_api/rename", ip, name, newName));
        return await this.handleError(result);
    }

    public async shutdown(ip: string, name: string): Promise<void> {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/stop/${encodeURIComponent(name)}`, {}, ip)
            : await fetch(makeVmApiUrl("dc_api/stop", ip, name));
        return await this.handleError(result);
    }

    public async start(ip: string, name: string): Promise<string | undefined> {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/run/${encodeURIComponent(name)}`, {}, ip)
            : await fetch(makeVmApiUrl("dc_api/run", ip, name));
        const j = await result.json();
        if (typeof j.code === "string") {
            throw new Error(formatGatewayError(j.code, result.status));
        }
        if (j.code == 4) {
            return j.err;
        } else if (j.code == 200) {
            return;
        } else if (j.code == 1 && typeof j.err === "string" && j.err.includes("VIP")) {
            throw new VipImageRestrictedError(j.err);
        } else {
            throw j.err;
        }
    }

    public async delete(ip: string, name: string): Promise<void> {
        const result = isGatewayMode()
            ? await gatewayFetch(`dc_api/remove/${encodeURIComponent(name)}`, {}, ip)
            : await fetch(makeVmApiUrl("dc_api/remove", ip, name));
        return await this.handleError(result);
    }

    public async getGarbageFiles(ip: string): Promise<string[]> {
        const result = isGatewayMode()
            ? await gatewayFetch("dc_api/get_garbage_files", {}, ip)
            : await fetch(makeVmApiUrl("dc_api/get_garbage_files", ip));
        return await this.handleError(result);
    }

    public async clearGarbageFiles(ip: string, req: ClearGarbageReq) {
        const init: RequestInit = {
            method: "POST",
            body: qs.stringify(req, { arrayFormat: "repeat" }),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch("dc_api/clear_garbage_files", init, ip)
            : await fetch(makeVmApiUrl("dc_api/clear_garbage_files", ip), init);
        return await this.handleError(result);
    }

    public async getDeviceListByHost(hi: HostInfo): Promise<DeviceInfo[]> {
        if (!isGatewayMode() && (!hi.device_id || hi.device_id.trim() === "")) {
            throw new Error(`Host ${hi.address} has no device_id`);
        }
        return this.getDeviceListByIp(hi.address, hi.device_id);
    }

    public async getDeviceListByIp(hostIp: string, hostId: string): Promise<DeviceInfo[]> {
        const result = isGatewayMode()
            ? await gatewayAxios("dc_api/get", { method: "GET", timeout: 30000 }, hostIp)
            : await axios.get(makeVmApiUrl("dc_api/get", hostIp).toString(), { timeout: 10000 });
        const re = (await this.handleAxiosError(result)) as DeviceInfo[];
        (re ?? []).forEach((t) => {
            t.hostIp = hostIp;
            t.hostId = hostId;
            t.key = `${hostIp}-${t.index}-${t.name}`;
            try {
                if (typeof t.create_req === "string") {
                    t.create_req = JSON.parse(t.create_req) as DeviceDetail;
                }
            } catch (ex) {
                console.log(ex);
            }
        });
        return re ?? [];
    }

    public async getDeviceModels(ip: string): Promise<DeviceModelInfo[]> {
        const result = isGatewayMode()
            ? await gatewayFetch("dc_api/device_model/get", {}, ip)
            : await fetch(makeVmApiUrl("dc_api/device_model/get", ip));
        return await this.handleError(result);
    }

    public async pruneImages(ip: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("dc_api/prune_images", {}, ip)
            : await fetch(makeVmApiUrl("dc_api/prune_images", ip));
        return await this.handleError(result);
    }

    // ---- 安卓容器接口（and_api）----

    public async screenshot(ip: string, name: string, level: number = 1, androidSdk?: string): Promise<Blob> {
        if (isGatewayMode()) {
            return this.screenshotViaGateway(ip, name, level);
        }
        const result = androidSdk
            ? await fetch(makeMacvlanVmApiUrl("and_api/screenshots", androidSdk) + `?level=${level.toString()}`)
            : await fetch(makeVmApiUrl("and_api/screenshots", ip, name, level.toString()));
        return result.blob();
    }

    /**
     * 网关模式获取云机截图：
     * 优先调用 POST /api/access/http-relay 申请/复用中继会话，直连
     * GET {baseUrl}/instances/{name}/screenshot?level={level}（Authorization: Bearer <relayToken>）。
     * 若边缘网关版本过旧或未配置 HTTP 中继节点，短时间回退至控制面 and_api/screenshots 路由。
     */
    private async screenshotViaGateway(ip: string, name: string, level: number): Promise<Blob> {
        const clampedLevel = Math.max(1, Math.min(3, Math.trunc(level) || 1));
        const fallbackControlPlane = async (): Promise<Blob> => {
            const result = await gatewayFetch(
                `and_api/screenshots/${encodeURIComponent(name)}/${clampedLevel}`,
                {},
                ip
            );
            if (!result.ok) {
                throw new Error(`screenshot failed: HTTP ${result.status}`);
            }
            return result.blob();
        };

        if (this.isHttpRelayInFallback(ip)) {
            return fallbackControlPlane();
        }

        let session: { baseUrl: string; token: string; expiresAt: number; ops: string[] };
        try {
            session = await this.getOrStartHttpRelay(ip);
        } catch (err: any) {
            const msg = String(err?.message || err || "");
            if (
                msg.includes("不支持") ||
                msg.includes("中继节点") ||
                msg.includes("GATEWAY_UNSUPPORTED") ||
                msg.includes("NO_HTTP_RELAY_NODES") ||
                msg.includes("NO_RELAY_NODES")
            ) {
                this.invalidateHttpRelay(ip, 60 * 1000);
                return fallbackControlPlane();
            }
            throw err;
        }

        if (!session.ops.includes("screenshot")) {
            this.invalidateHttpRelay(ip, 60 * 1000);
            return fallbackControlPlane();
        }

        const fetchFromRelay = async (s: { baseUrl: string; token: string }): Promise<Response> => {
            const baseUrl = s.baseUrl.replace(/\/+$/, "");
            const url = `${baseUrl}/instances/${encodeURIComponent(name)}/screenshot?level=${clampedLevel}`;
            return fetch(url, {
                method: "GET",
                headers: { Authorization: `Bearer ${s.token}` },
            });
        };

        let refreshed = false;
        for (let attempt = 0; attempt < 4; attempt++) {
            const res = await fetchFromRelay(session);
            const contentType = res.headers.get("Content-Type") || "";

            if (res.status === 401 && !refreshed) {
                refreshed = true;
                session = await this.getOrStartHttpRelay(ip, true);
                continue;
            }

            if (res.status === 503 && contentType.includes("application/json") && attempt < 3) {
                let errCode = "";
                try {
                    const j = await res.json();
                    errCode = typeof j?.code === "string" ? j.code : "";
                } catch {
                    // ignore
                }
                if (errCode === "GATEWAY_NOT_CONNECTED") {
                    await new Promise((resolve) => setTimeout(resolve, 500));
                    continue;
                }
                throw new Error(errCode ? formatGatewayError(errCode, res.status) : `screenshot failed: HTTP ${res.status}`);
            }

            if (!res.ok || contentType.includes("application/json")) {
                throw new Error(`screenshot failed: HTTP ${res.status}`);
            }
            return res.blob();
        }

        throw new Error("screenshot failed: relay gateway not connected");
    }

    public async getFilelist(ip: string, name: string, path: string, androidSdk?: string): Promise<FilelistInfo[]> {
        if (isGatewayMode()) {
            const result = await gatewayFetch(
                `and_api/get_file_list/${encodeURIComponent(name)}?path=${encodeURIComponent(path)}`,
                {},
                ip
            );
            return await this.handleError(result);
        }
        const result = androidSdk
            ? await fetch(makeMacvlanVmApiUrl("and_api/get_file_list", androidSdk) + `?path=${path}`)
            : await fetch(makeVmApiUrl("and_api/get_file_list", ip, name) + `?path=${path}`);
        return await this.handleError(result);
    }

    /**
     * 网关模式通过 HTTP Relay 直连下载云机文件：
     * 1. 复用/申请 POST /api/access/http-relay 会话（校验 ops 含 "instance-file-read"）
     * 2. GET {baseUrl}/instances/{name}/file?path=<filePath>（Authorization: Bearer <relayToken>）
     * 文件二进制流不经过控制面；若边缘网关版本过旧或未配置 HTTP 中继节点则返回 null 由调用方回退控制面。
     */
    private async fetchInstanceFileViaHttpRelay(ip: string, name: string, filePath: string): Promise<Response | null> {
        if (this.isHttpRelayInFallback(ip)) {
            return null;
        }

        let session: { baseUrl: string; token: string; expiresAt: number; ops: string[] };
        try {
            session = await this.getOrStartHttpRelay(ip);
        } catch (err: any) {
            const msg = String(err?.message || err || "");
            if (
                msg.includes("不支持") ||
                msg.includes("中继节点") ||
                msg.includes("GATEWAY_UNSUPPORTED") ||
                msg.includes("NO_HTTP_RELAY_NODES") ||
                msg.includes("NO_RELAY_NODES")
            ) {
                this.invalidateHttpRelay(ip, 60 * 1000);
                return null;
            }
            throw err;
        }

        if (!session.ops.includes("instance-file-read")) {
            return null;
        }

        const requestOnce = (s: { baseUrl: string; token: string }) => {
            const baseUrl = s.baseUrl.replace(/\/+$/, "");
            const url = `${baseUrl}/instances/${encodeURIComponent(name)}/file?path=${encodeURIComponent(filePath)}`;
            return fetch(url, {
                method: "GET",
                headers: { Authorization: `Bearer ${s.token}` },
            });
        };

        let refreshed = false;
        const maxAttempts = 8;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const res = await requestOnce(session);
            const contentType = res.headers.get("Content-Type") || "";

            if (res.status === 401 && !refreshed) {
                refreshed = true;
                session = await this.getOrStartHttpRelay(ip, true);
                continue;
            }

            if (res.status === 503 && contentType.includes("application/json") && attempt + 1 < maxAttempts) {
                const text = await res.text();
                let errJson: any = null;
                try {
                    errJson = JSON.parse(text);
                } catch {
                    // ignore
                }
                if (errJson?.code === "GATEWAY_NOT_CONNECTED") {
                    await new Promise((resolve) => setTimeout(resolve, 500));
                    continue;
                }
                const code = typeof errJson?.code === "string" ? errJson.code : "";
                throw new Error(
                    code
                        ? formatGatewayError(code, res.status)
                        : (errJson?.message || errJson?.err || text || `下载失败 (HTTP ${res.status})`)
                );
            }

            if (!res.ok || contentType.includes("application/json")) {
                const text = await res.text();
                let errMsg = res.status === 400
                    ? "文件路径无效（通过中继仅支持下载 /sdcard 等共享存储目录下的文件）"
                    : `下载失败 (HTTP ${res.status})`;
                try {
                    const json = JSON.parse(text);
                    if (typeof json?.code === "string") {
                        errMsg = formatGatewayError(json.code, res.status);
                        if (json.message) errMsg = `${errMsg}: ${json.message}`;
                    } else if (json?.err) {
                        errMsg = json.err;
                    } else if (json?.message) {
                        errMsg = json.message;
                    }
                } catch {
                    if (text && res.status !== 400) errMsg = text;
                }
                throw new Error(errMsg);
            }

            return res;
        }

        throw new Error(formatGatewayError("GATEWAY_NOT_CONNECTED", 503));
    }

    public async download(ip: string, name: string, path: string, localPath: string = ""): Promise<Blob> {
        if (isGatewayMode()) {
            const relayRes = await this.fetchInstanceFileViaHttpRelay(ip, name, path);
            if (relayRes) {
                return relayRes.blob();
            }
            const fallbackRes = await gatewayFetch(
                `and_api/down_file/${encodeURIComponent(name)}?path=${encodeURIComponent(path)}`,
                {},
                ip
            );
            return fallbackRes.blob();
        }
        const result = await fetch(makeVmApiUrl("and_api/down_file", ip, name) + `?path=${path}&local=${localPath}`);
        return result.blob();
    }

    public async downloadContainerFile(ip: string, name: string, filePath: string, androidSdk?: string): Promise<void> {
        const fallback = filePath.substring(filePath.lastIndexOf("/") + 1) || "download";
        if (isGatewayMode()) {
            const relayRes = await this.fetchInstanceFileViaHttpRelay(ip, name, filePath);
            if (relayRes) {
                let filename = fallback;
                const cd = relayRes.headers.get("Content-Disposition") || "";
                const match = /filename\*=UTF-8''([^;\n]+)|filename="?([^";\n]+)"?/i.exec(cd);
                if (match) {
                    try {
                        filename = decodeURIComponent(match[1] || match[2] || fallback);
                    } catch {
                        filename = match[1] || match[2] || fallback;
                    }
                }
                const blob = await relayRes.blob();
                const objectUrl = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = objectUrl;
                a.download = filename || "download";
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
                return;
            }
            await gatewayDownloadFile(
                `and_api/down_file/${encodeURIComponent(name)}?path=${encodeURIComponent(filePath)}`,
                fallback,
                ip
            );
            return;
        }
        const url = androidSdk
            ? makeMacvlanVmApiUrl("and_api/down_file", androidSdk) + `?path=${filePath}`
            : makeVmApiUrl("and_api/down_file", ip, name) + `?path=${filePath}`;
        const a = document.createElement("a");
        a.href = url;
        a.download = fallback;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    private resolveInstanceUploadDir(remotePath: string, fileName: string): string {
        const normalized = (remotePath || "/sdcard").replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
        if (fileName && normalized.endsWith(`/${fileName}`)) {
            const dir = normalized.slice(0, normalized.length - fileName.length - 1);
            return dir || "/";
        }
        return normalized;
    }

    /**
     * 网关模式上传云机文件 / 安装 APK：
     * - .apk 文件自动走 kind="instance_apk"（不传 path，由边缘网关流式安装）
     * - 其他文件走 kind="instance_file"（传目标共享存储目录 path，由边缘网关流式写入）
     */
    private async uploadInstanceFileViaGateway(
        ip: string,
        instanceName: string,
        remotePath: string,
        file: File,
        onProgress?: (progressEvent: AxiosProgressEvent) => void
    ): Promise<void> {
        const isApk = file.name.toLowerCase().endsWith(".apk");
        const createBody: Record<string, any> = isApk
            ? {
                  kind: "instance_apk",
                  instanceName,
                  fileName: file.name,
                  size: file.size,
              }
            : {
                  kind: "instance_file",
                  instanceName,
                  path: this.resolveInstanceUploadDir(remotePath, file.name),
                  fileName: file.name,
                  size: file.size,
              };

        await this.uploadFileViaGateway(ip, file, createBody, {
            createErrorLabel: isApk ? "创建 APK 安装上传任务失败" : "创建云机文件上传任务失败",
            uploadErrorLabel: "云机文件上传失败",
            failErrorLabel: isApk ? "APK 安装失败" : "云机文件写入失败",
            onRawProgress: onProgress
                ? (event) => {
                      const total = event.lengthComputable && event.total > 0 ? event.total : file.size || 0;
                      onProgress({
                          loaded: event.loaded,
                          total,
                          bytes: event.loaded,
                          lengthComputable: event.lengthComputable,
                          progress: total > 0 ? Math.min(1, event.loaded / total) : 0,
                          upload: true,
                          event,
                      });
                  }
                : undefined,
        }).promise;
    }

    public async upload(ip: string, name: string, remotePath: string, file: File, macvlan?: boolean, androidSdk?: string) {
        if (isGatewayMode()) {
            await this.uploadInstanceFileViaGateway(ip, name, remotePath, file);
            return "ok";
        }
        const formData = new FormData();
        formData.append("file", file);
        formData.append("path", remotePath);
        if (macvlan && androidSdk) {
            const result = await fetch(makeMacvlanVmApiUrl("and_api/upload_file", androidSdk), {
                method: "POST",
                body: formData,
            });
            return await this.handleError(result);
        }
        formData.append("names", name);
        const result = await fetch(makeVmApiUrl("and_api/upload_file", ip), {
            method: "POST",
            body: formData,
        });
        return await this.handleError(result);
    }

    public async uploadToDocker(
        ip: string,
        names: string,
        remotePath: string,
        file: File,
        progress: (progressEvent: AxiosProgressEvent) => void
    ) {
        const result = await this.uploadToDockerRaw(ip, names, remotePath, file, progress);
        return await this.handleAxiosError(result);
    }

    public async uploadToDockerRaw(
        ip: string,
        names: string,
        remotePath: string,
        file: File,
        progress: (progressEvent: AxiosProgressEvent) => void,
        androidSdk?: string
    ) {
        if (isGatewayMode()) {
            const targets = names
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
            if (targets.length === 0) {
                throw new Error("目标云机名称不能为空");
            }
            for (const targetName of targets) {
                await this.uploadInstanceFileViaGateway(ip, targetName, remotePath, file, progress);
            }
            return {
                data: { code: 200, err: "", data: "ok" },
                status: 200,
                statusText: "OK",
                headers: {},
                config: {} as any,
            };
        }
        const formData = new FormData();
        formData.append("file", file);
        formData.append("path", remotePath);
        if (androidSdk) {
            return await axios({
                url: makeMacvlanVmApiUrl("and_api/upload_file", androidSdk).toString(),
                method: "POST",
                data: formData,
                onUploadProgress: (progressEvent) => progress(progressEvent),
            });
        }
        formData.append("names", names);
        return await axios({
            url: makeVmApiUrl("and_api/upload_file", ip).toString(),
            method: "POST",
            data: formData,
            onUploadProgress: (progressEvent) => progress(progressEvent),
        });
    }

    public async screenMirrorRun(ip: string, name: string, act: number, androidSdk?: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch(`and_api/screen_mirror_run/${encodeURIComponent(name)}/${act}`, {}, ip)
            : await fetch(makeMacvlanVmApiUrl("and_api/screen_mirror_run", androidSdk!) + `?act=${act}`);
        return await this.handleError(result);
    }

    public async screenMirrorId(ip: string, name: string, act: number, androidSdk?: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch(`and_api/screen_mirror_id/${encodeURIComponent(name)}/${act}`, {}, ip)
            : await fetch(makeMacvlanVmApiUrl("and_api/screen_mirror_id", androidSdk!) + `?act=${act}`);
        return await this.handleError(result);
    }

    public async getShake(ip: string, name: string, androidSdk?: string): Promise<number> {
        const result = isGatewayMode()
            ? await gatewayFetch(`and_api/set_shake/${encodeURIComponent(name)}?act=0`, {}, ip)
            : await fetch(makeMacvlanVmApiUrl("and_api/set_shake", androidSdk!) + `?act=0`);
        return await this.handleError(result);
    }

    public async setShake(ip: string, name: string, count: number, androidSdk?: string): Promise<number> {
        const result = isGatewayMode()
            ? await gatewayFetch(`and_api/set_shake/${encodeURIComponent(name)}?act=1&count=${count}`, {}, ip)
            : await fetch(makeMacvlanVmApiUrl("and_api/set_shake", androidSdk!) + `?act=1&count=${count}`);
        return await this.handleError(result);
    }

    public async changeModel(
        ip: string,
        name: string,
        model_id: number,
        source: string = "",
        macvlan?: boolean,
        androidSdk?: string
    ): Promise<void> {
        if (isGatewayMode()) {
            const params = new URLSearchParams();
            const isCustom = Boolean(source) || model_id === -1;
            params.set("model_type", isCustom ? "1" : "0");
            if (!isCustom) {
                params.set("model_id", String(Math.max(0, model_id || 0)));
            }
            if (source) {
                params.set("model_source", source);
            }
            const result = await gatewayFetch(
                `and_api/random_devinfo/${encodeURIComponent(name)}?${params.toString()}`,
                {},
                ip
            );
            return await this.handleError(result);
        }
        if (macvlan && androidSdk) {
            let url = makeMacvlanVmApiUrl("and_api/random_devinfo", androidSdk) + `?modelid=${model_id}`;
            if (source) url += `&mobile_model_source=${encodeURIComponent(source)}`;
            const result = await fetch(url);
            return await this.handleError(result);
        }
        const result = await fetch(makeVmApiUrl("and_api/random_devinfo", ip, name) + `?modelid=${model_id}`);
        return await this.handleError(result);
    }

    public async getContainerGitCommitId(ip: string, name: string, androidSdk?: string): Promise<string> {
        if (isGatewayMode()) {
            const result = await gatewayFetch(`and_api/git/${encodeURIComponent(name)}`, {}, ip);
            return await this.handleError(result);
        }
        const result = androidSdk
            ? await fetch(makeMacvlanVmApiUrl("and_api/git", androidSdk))
            : await fetch(makeVmApiUrl("and_api/git", ip, name));
        return await this.handleError(result);
    }

    // ---- 机型文件（host/mobile_model 与 OSS 配置）----

    public async getModelList(version: "v2" | "v3" = "v2"): Promise<MobileModelList> {
        const fileName = version === "v2" ? "cfg_v2.txt" : "cfg.txt";
        const result = await fetch(`https://download.hexdeep.com/mobile_cfgs/${version}/${fileName}`);
        return await result.json();
    }

    private makeMobileModelPath(act: 0 | 1 | 2, version: "v2" | "v3", path?: string) {
        const params = new URLSearchParams({
            act: act.toString(),
            mobile_model_version: version,
        });
        if (path) params.set("path", path);
        return `host/mobile_model?${params.toString()}`;
    }

    private makeLocalMobileModelUrl(ip: string, act: 0 | 1 | 2, version: "v2" | "v3", path?: string) {
        const url = makeVmApiUrl("host/mobile_model", ip);
        url.searchParams.set("act", act.toString());
        url.searchParams.set("mobile_model_version", version);
        if (path) url.searchParams.set("path", path);
        return url;
    }

    public async uploadMobileModel(ip: string, version: "v2" | "v3", file: File): Promise<MobileModelFile[]> {
        const formData = new FormData();
        formData.append("file", file);
        const result = isGatewayMode()
            ? await gatewayFetch(this.makeMobileModelPath(1, version), { method: "POST", body: formData }, ip)
            : await fetch(this.makeLocalMobileModelUrl(ip, 1, version), { method: "POST", body: formData });
        return await this.handleError(result);
    }

    public async getMobileModelUploadList(ip: string, version: "v2" | "v3"): Promise<MobileModelFile[]> {
        const result = isGatewayMode()
            ? await gatewayFetch(this.makeMobileModelPath(0, version), { method: "POST" }, ip)
            : await fetch(this.makeLocalMobileModelUrl(ip, 0, version), { method: "POST" });
        return await this.handleError(result);
    }

    public async deleteMobileModel(ip: string, version: "v2" | "v3", path: string): Promise<MobileModelFile[] | string> {
        const result = isGatewayMode()
            ? await gatewayFetch(this.makeMobileModelPath(2, version, path), { method: "POST" }, ip)
            : await fetch(this.makeLocalMobileModelUrl(ip, 2, version, path), { method: "POST" });
        return await this.handleError(result);
    }

    public async exportMobileModelFile(ip: string, name: string, exportRandomData: boolean): Promise<string> {
        if (isGatewayMode()) {
            throw new Error("云端网关请使用 /and_api/export_devinfo 导出设备信息");
        }
        const result = await fetch(
            makeVmApiUrl("dc_api/export_mobile_model", ip, name) + `?export_random_data=${exportRandomData}&async=false`
        );
        return await this.handleError(result);
    }

    public async importMobileModelFile(ip: string, name: string, file: File): Promise<string> {
        if (isGatewayMode()) {
            throw new Error("云端网关请使用 /and_api/import_devinfo 导入设备信息");
        }
        const formData = new FormData();
        formData.append("file", file);
        const result = await fetch(makeVmApiUrl("dc_api/import_mobile_model", ip, name) + `?async=false`, {
            method: "POST",
            body: formData,
        });
        return await this.handleError(result);
    }

    // ---- 主机管理 ----

    public async getHosts(): Promise<HostInfo[]> {
        if (isGatewayMode()) {
            const conns = getGatewayConnections();
            const hosts: HostInfo[] = await Promise.all(
                conns.map(async (conn) => {
                    let address = conn.address;
                    let deviceId = conn.deviceId;
                    let remark = conn.remark || "";
                    let hasError = false;
                    try {
                        const detail: any = await this.getHostDetail(conn.token);
                        if (detail) {
                            if (detail.ip) address = String(detail.ip);
                            if (detail.device_id) deviceId = String(detail.device_id);
                            if (detail.remark !== undefined) remark = String(detail.remark);
                            updateGatewayMeta(conn.token, { address, deviceId, remark });
                        }
                    } catch (e) {
                        console.warn(`Failed to fetch system_info for gateway ${conn.address}:`, e);
                        hasError = true;
                    }
                    return {
                        device_id: deviceId,
                        address,
                        remark,
                        has_error: hasError,
                        devices: [],
                    };
                })
            );
            return hosts;
        }

        const result = await fetch(makeHostVmApiUrl("entry/get", Config.host));
        const hosts: HostInfo[] = await this.handleError(result);
        await Promise.all(
            hosts.map(async (host) => {
                if (!host.device_id || host.device_id.trim() === "") {
                    try {
                        const detail = await this.getDeviceId(host.address);
                        if (detail) host.device_id = detail;
                    } catch (e) {
                        console.warn(`Failed to fetch deviceId for host ${host.address}`, e);
                    }
                }
            })
        );
        return hosts;
    }

    public async getAllDevices() {
        const result = await this.getHosts();
        const tasks: Promise<DeviceInfo[]>[] = [];
        result.forEach((element) => {
            const t = this.getDeviceListByHost(element);
            t.then(
                (e) =>
                    (element.devices = (e ?? []).map((item) => {
                        item.hostIp = element.address;
                        item.hostId = element.device_id;
                        item.key = `${element.address}-${item.index}-${item.name}`;
                        return item;
                    }))
            ).catch((error) => {
                console.log(error);
                element.has_error = true;
                element.devices = [];
            });
            tasks.push(t);

            if (!isGatewayMode()) {
                this.getHostRemark(element.address)
                    .then((e) => {
                        element.remark = e;
                    })
                    .catch((error) => console.log(error));
            }
        });
        await Promise.allSettled(tasks);
        return result;
    }

    public async getDeviceId(ip: string, timeout: number = 200): Promise<string> {
        if (isGatewayMode()) {
            const info = await this.getHostDetail(ip);
            return info.device_id;
        }
        const url = makeHostVmApiUrl("entry/get_device_id", ip).toString();
        const result = await axios.get(url, { timeout });
        return await this.handleAxiosError(result);
    }

    public uploadToHost(
        hostIp: string,
        file: any,
        progress: (progressEvent: ProgressEvent) => void
    ): { promise: Promise<any>; cancel: () => void } {
        const formData = new FormData();
        formData.append("index", "0");
        formData.append("total", "1");
        formData.append("chunk", file instanceof File ? file : file.raw);

        if (isGatewayMode()) {
            return gatewayXhrUpload("host/upload", formData, progress, hostIp);
        }

        const xhr = new XMLHttpRequest();
        const promise = new Promise((resolve, reject) => {
            const url = makeVmApiUrl("host/upload", hostIp);
            xhr.open("POST", url, true);
            xhr.upload.onprogress = progress;
            xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const json = JSON.parse(xhr.responseText);
                        if (json.code == 200) resolve(json.data);
                        else reject(new Error(json.err));
                    } catch {
                        reject(new Error("Invalid JSON response"));
                    }
                } else {
                    reject(new Error(`Upload failed: ${xhr.status} ${xhr.statusText}`));
                }
            };
            xhr.onerror = () => reject(new Error("Network error during upload"));
            xhr.onabort = () => reject("aborted");
            xhr.send(formData);
        });
        return { promise, cancel: () => xhr.abort() };
    }

    /**
     * 网关模式通过 HTTP Relay 直连下载主机文件：
     * 1. 复用/申请 POST /api/access/http-relay 会话（校验 ops 含 "host-file-read"）
     * 2. GET {baseUrl}/host/file?path=<filePath>（Authorization: Bearer <relayToken>）
     * 文件二进制流不经过控制面；若边缘网关版本过旧或未配置 HTTP 中继节点则返回 null 由调用方回退控制面。
     */
    private async fetchHostFileViaHttpRelay(hostIp: string, filePath: string): Promise<Response | null> {
        if (this.isHttpRelayInFallback(hostIp)) {
            return null;
        }

        let session: { baseUrl: string; token: string; expiresAt: number; ops: string[] };
        try {
            session = await this.getOrStartHttpRelay(hostIp);
        } catch (err: any) {
            const msg = String(err?.message || err || "");
            if (
                msg.includes("不支持") ||
                msg.includes("中继节点") ||
                msg.includes("GATEWAY_UNSUPPORTED") ||
                msg.includes("NO_HTTP_RELAY_NODES") ||
                msg.includes("NO_RELAY_NODES")
            ) {
                this.invalidateHttpRelay(hostIp, 60 * 1000);
                return null;
            }
            throw err;
        }

        if (!session.ops.includes("host-file-read")) {
            return null;
        }

        const requestOnce = (s: { baseUrl: string; token: string }) => {
            const baseUrl = s.baseUrl.replace(/\/+$/, "");
            const url = `${baseUrl}/host/file?path=${encodeURIComponent(filePath)}`;
            return fetch(url, {
                method: "GET",
                headers: { Authorization: `Bearer ${s.token}` },
            });
        };

        let refreshed = false;
        const maxAttempts = 8;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const res = await requestOnce(session);
            const contentType = res.headers.get("Content-Type") || "";

            if (res.status === 401 && !refreshed) {
                refreshed = true;
                session = await this.getOrStartHttpRelay(hostIp, true);
                continue;
            }

            if (res.status === 503 && contentType.includes("application/json") && attempt + 1 < maxAttempts) {
                const text = await res.text();
                let errJson: any = null;
                try {
                    errJson = JSON.parse(text);
                } catch {
                    // ignore
                }
                if (errJson?.code === "GATEWAY_NOT_CONNECTED") {
                    await new Promise((resolve) => setTimeout(resolve, 500));
                    continue;
                }
                const code = typeof errJson?.code === "string" ? errJson.code : "";
                throw new Error(
                    code
                        ? formatGatewayError(code, res.status)
                        : (errJson?.message || errJson?.err || text || `下载失败 (HTTP ${res.status})`)
                );
            }

            if (!res.ok || contentType.includes("application/json")) {
                const text = await res.text();
                let errMsg = `下载失败 (HTTP ${res.status})`;
                try {
                    const json = JSON.parse(text);
                    if (typeof json?.code === "string") {
                        errMsg = formatGatewayError(json.code, res.status);
                        if (json.message) errMsg = `${errMsg}: ${json.message}`;
                    } else if (json?.err) {
                        errMsg = json.err;
                    } else if (json?.message) {
                        errMsg = json.message;
                    }
                } catch {
                    if (text) errMsg = text;
                }
                throw new Error(errMsg);
            }

            return res;
        }

        throw new Error(formatGatewayError("GATEWAY_NOT_CONNECTED", 503));
    }

    public async downloadHostFileBlob(hostIp: string, filePath: string): Promise<Blob> {
        if (isGatewayMode()) {
            const relayRes = await this.fetchHostFileViaHttpRelay(hostIp, filePath);
            if (relayRes) {
                return relayRes.blob();
            }
            const result = await gatewayFetch(`host/download?path=${encodeURIComponent(filePath)}`, {}, hostIp);
            const contentType = result.headers.get("Content-Type") ?? "";
            if (!result.ok || contentType.includes("application/json")) {
                const text = await result.text();
                let errMsg = `下载失败 (HTTP ${result.status})`;
                try {
                    const json = JSON.parse(text);
                    if (typeof json?.code === "string") errMsg = formatGatewayError(json.code, result.status);
                    else if (json?.err) errMsg = json.err;
                } catch {
                    if (text) errMsg = text;
                }
                throw new Error(errMsg);
            }
            return result.blob();
        }
        const result = await fetch(makeVmApiUrl("host/download", hostIp) + `?path=${encodeURIComponent(filePath)}`);
        const contentType = result.headers.get("Content-Type") ?? "";
        if (!result.ok || contentType.includes("application/json")) {
            const json = await result.json().catch(() => ({}));
            throw new Error(json?.err ?? `下载失败 (HTTP ${result.status})`);
        }
        return result.blob();
    }

    public async downloadHostFile(hostIp: string, filePath: string): Promise<void> {
        if (isGatewayMode()) {
            const fallback = filePath.substring(filePath.lastIndexOf("/") + 1) || "download";
            const relayRes = await this.fetchHostFileViaHttpRelay(hostIp, filePath);
            if (relayRes) {
                let filename = fallback;
                const cd = relayRes.headers.get("Content-Disposition") || "";
                const match = /filename\*=UTF-8''([^;\n]+)|filename="?([^";\n]+)"?/i.exec(cd);
                if (match) {
                    try {
                        filename = decodeURIComponent(match[1] || match[2] || fallback);
                    } catch {
                        filename = match[1] || match[2] || fallback;
                    }
                }
                const blob = await relayRes.blob();
                const objectUrl = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = objectUrl;
                a.download = filename || "download";
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
                return;
            }
            await gatewayDownloadFile(`host/download?path=${encodeURIComponent(filePath)}`, fallback, hostIp);
            return;
        }
        location.href = makeVmApiUrl("host/download", hostIp) + `?path=${encodeURIComponent(filePath)}`;
    }

    public async getHostRemark(ip: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/get_remark", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/get_remark", ip));
        return await this.handleError(result);
    }

    public async setHostRemark(ip: string, name: string): Promise<void> {
        const result = isGatewayMode()
            ? await gatewayFetch(`host/device/set_remark?name=${encodeURIComponent(name)}`, {}, ip)
            : await fetch(makeVmApiUrl("/host/device/set_remark", ip) + `?name=${name}`);
        return await this.handleError(result);
    }

    public async getDockerRegistries(ip: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/get_docker_registry", {}, ip)
            : await fetch(makeVmApiUrl("/host/device/get_docker_registry", ip));
        return await this.handleError(result);
    }

    public async getDisks(ip: string): Promise<DiskListInfo> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/get_disk", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/get_disk", ip));
        return await this.handleError(result);
    }

    public async getIscsiTargets(
        hostIp: string,
        params: { ip: string; port: number; username?: string; password?: string }
    ): Promise<IscsiTargetInfo[]> {
        const query = new URLSearchParams({
            ip: params.ip,
            port: String(params.port),
            username: params.username ?? "",
            password: params.password ?? "",
        });
        const result = isGatewayMode()
            ? await gatewayFetch(`host/device/get_iscsi_targets?${query.toString()}`, {}, hostIp)
            : await fetch(makeHostVmApiUrl("entry/get_iscsi_targets", hostIp) + "?" + query.toString());
        return await this.handleError(result);
    }

    public async checkDisk(ip: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/check_disk", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/check_disk", ip));
        return await this.handleError(result);
    }

    public async getNvmeInfo(ip: string): Promise<NvmeInfo> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/nvme_info", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/nvme_info", ip));
        return await this.handleError(result);
    }

    public async setSwap(ip: string, act: number = 0, size: string = "0"): Promise<SwapInfo> {
        const result = isGatewayMode()
            ? await gatewayFetch(`host/device/swap?act=${act}&size=${encodeURIComponent(size)}`, {}, ip)
            : await fetch(makeHostVmApiUrl("entry/swap", ip) + `?act=${act}&size=${size}`);
        return await this.handleError(result);
    }

    public async setDiscover(
        ip: string,
        act: number = 0,
        auto: boolean = true,
        host_ips: string = ""
    ): Promise<DiscoverInfo> {
        if (isGatewayMode()) {
            const params = new URLSearchParams({ act: String(act), auto: String(auto), host_ips });
            const result = await gatewayFetch(`host/device/set_discover?${params.toString()}`, {}, ip);
            return await this.handleError(result);
        }
        const result = await fetch(
            makeHostVmApiUrl("entry/set_discover", ip) + `?act=${act}&auto=${auto}&host_ips=${host_ips}`
        );
        return await this.handleError(result);
    }

    public async rebootHost(ip: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/reboot", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/reboot", ip));
        return await this.handleError(result);
    }

    public async shutdownHost(ip: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/shutdown", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/shutdown", ip));
        return await this.handleError(result);
    }

    public async resetHost(ip: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/reset", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/reset", ip));
        return await this.handleError(result);
    }

    public async formatDisk(ip: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/format_disk", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/format_disk", ip));
        return await this.handleError(result);
    }

    public async switchDisk(ip: string, disk: string, iscsiInfo?: IscsiInfo, nbdInfo?: NbdInfo) {
        const params = new URLSearchParams({ disk });
        if (iscsiInfo) {
            params.append("iscsi_ip", iscsiInfo.ip);
            params.append("iscsi_port", String(iscsiInfo.port));
            params.append("iscsi_target", iscsiInfo.target);
            params.append("iscsi_lun", String(iscsiInfo.lun));
            params.append("iscsi_username", iscsiInfo.username ?? "");
            params.append("iscsi_password", iscsiInfo.password ?? "");
        }
        if (nbdInfo) {
            params.append("nbd_ip", nbdInfo.ip);
            params.append("nbd_port", String(nbdInfo.port));
        }
        const result = isGatewayMode()
            ? await gatewayFetch(`host/device/switch_disk?${params.toString()}`, {}, ip)
            : await fetch(makeHostVmApiUrl("entry/switch_disk", ip) + "?" + params.toString());
        return await this.handleError(result);
    }

    public async getHostDetail(ip: string): Promise<HostDetailInfo> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/system_info", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/system_info", ip));
        return await this.handleError(result);
    }

    public subscribeHostDetail(
        ip: string,
        onData: (detail: HostDetailInfo) => void,
        onError?: (e: any) => void
    ): () => void {
        if (isGatewayMode()) {
            return gatewaySubscribeSSE(
                "host/device/system_info_sse",
                (payload) => {
                    try {
                        const msg = JSON.parse(payload);
                        if (msg.code !== 200) throw new Error(msg.err ?? "unknown error");
                        onData(msg.data as HostDetailInfo);
                    } catch (e) {
                        console.warn(e);
                        onError?.(e);
                    }
                },
                { hostKey: ip, onError, reconnect: true }
            );
        }

        const url = makeHostVmApiUrl("entry/system_info_sse", ip);
        const source = new EventSource(url);
        source.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.code !== 200) throw new Error(msg.err ?? "unknown error");
                onData(msg.data as HostDetailInfo);
            } catch (e) {
                console.warn(e);
                onError?.(e);
            }
        };
        source.onerror = (e) => onError?.(e);
        return () => source.close();
    }

    public async getWarehousingInfo(ip: string): Promise<any> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/get_warehousing", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/warehousing/get", ip));
        return await result.json();
    }

    public async getFirmwareVersionList(): Promise<FirmwareVersionInfo[]> {
        const result = await fetch("https://download.hexdeep.com/hexos/3588-node/hot/cfg.txt");
        return await result.json();
    }

    public async getCurrentFirmwareVersion(ip: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch("host/device/switch_firmware?act=0", {}, ip)
            : await fetch(makeHostVmApiUrl("entry/switch_firmware", ip) + `?act=0`);
        return await this.handleError(result);
    }

    public async switchFirmwareVersion(ip: string, version: string): Promise<void> {
        const result = isGatewayMode()
            ? await gatewayFetch(`host/device/switch_firmware?act=1&version=${encodeURIComponent(version)}`, {}, ip)
            : await fetch(makeHostVmApiUrl("entry/switch_firmware", ip) + `?act=1&version=${version}`);
        return await this.handleError(result);
    }

    public uploadCustomFirmware(
        ip: string,
        file: File,
        progress: (progressEvent: ProgressEvent) => void
    ): { promise: Promise<any>; cancel: () => void } {
        if (isGatewayMode()) {
            return this.uploadCustomFirmwareViaGateway(ip, file, progress);
        }
        const xhr = new XMLHttpRequest();
        const promise = new Promise((resolve, reject) => {
            const url = makeHostVmApiUrl("entry/upload_firmware", ip);
            xhr.open("POST", url, true);
            xhr.upload.onprogress = progress;
            xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const json = JSON.parse(xhr.responseText);
                        if (json.code == 200) resolve(json.data);
                        else reject(new Error(json.err));
                    } catch {
                        reject(new Error("Invalid JSON response"));
                    }
                } else {
                    reject(new Error(`Upload failed: ${xhr.status} ${xhr.statusText}`));
                }
            };
            xhr.onerror = () => reject(new Error("Network error during upload"));
            xhr.onabort = () => reject("aborted");
            const formData = new FormData();
            formData.append("file", file);
            xhr.send(formData);
        });
        return { promise, cancel: () => xhr.abort() };
    }

    /**
     * 网关模式上传自定义固件：
     * 1. GET /api/access/relay-nodes 获取在线且支持 HTTP 的中继节点并随机挑选一个
     * 2. POST /api/access/file-uploads?relayId=<id>（kind="firmware_upload"）申请流式上传任务
     * 3. PUT 原始 zip 文件到返回的 uploadUrl（携带 Authorization: Bearer <token>）
     * 4. 轮询 GET /api/access/file-uploads/<taskId> 直到设备刷写完成
     */
    private uploadCustomFirmwareViaGateway(
        ip: string,
        file: File,
        progress: (progressEvent: ProgressEvent) => void
    ): { promise: Promise<any>; cancel: () => void } {
        let cancelled = false;
        let activeXhr: XMLHttpRequest | null = null;
        let pollTimer: any = null;
        let activeTaskId = "";
        let rejectOuter: (reason?: any) => void = () => {};

        const run = async (): Promise<any> => {
            if (!file.name.toLowerCase().endsWith(".zip")) {
                throw new Error("自定义固件包仅支持 .zip 格式");
            }

            // 1. 查询中继节点列表，筛选在线且支持 HTTP 上传的节点并随机打乱
            const nodesRes = await gatewayFetch("access/relay-nodes", {}, ip);
            const rawNodes = (await this.handleError(nodesRes)) as Array<{
                id: number;
                name?: string;
                http?: boolean;
                lastSeenAt?: string;
            }>;
            if (cancelled) throw "aborted";

            const httpNodes = (Array.isArray(rawNodes) ? rawNodes : []).filter((n) => n && n.http && n.id > 0);
            const now = Date.now();
            const ONLINE_WINDOW_MS = 6 * 60 * 1000;
            const onlineNodes = httpNodes.filter((n) => {
                if (!n.lastSeenAt) return false;
                const ts = Date.parse(n.lastSeenAt);
                return Number.isFinite(ts) && now - ts < ONLINE_WINDOW_MS;
            });
            const candidates = onlineNodes.length > 0
                ? [...onlineNodes]
                : httpNodes.filter((n) => Boolean(n.lastSeenAt));
            if (candidates.length === 0) {
                throw new Error("没有可用的在线中继节点（支持 HTTP 上传）");
            }
            for (let i = candidates.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
            }

            // 2. 使用随机选出的在线中继节点创建 firmware_upload 任务（若该节点刚离线则尝试下一个候选节点）
            let uploadInfo: { taskId: string; uploadUrl: string; token: string } | null = null;
            let lastErr: Error | null = null;
            for (const node of candidates) {
                if (cancelled) throw "aborted";
                const createRes = await gatewayFetch(
                    `access/file-uploads?relayId=${encodeURIComponent(String(node.id))}`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            kind: "firmware_upload",
                            fileName: file.name,
                            size: file.size,
                        }),
                    },
                    ip
                );
                const text = await createRes.text();
                let json: any;
                try {
                    json = JSON.parse(text);
                } catch {
                    throw new Error(`创建固件上传任务失败 (HTTP ${createRes.status})`);
                }
                if (createRes.ok && json?.code === "OK" && json.data?.taskId && json.data?.uploadUrl && json.data?.token) {
                    uploadInfo = json.data;
                    break;
                }
                const errCode = typeof json?.code === "string" ? json.code : "";
                lastErr = new Error(errCode ? formatGatewayError(errCode, createRes.status) : `创建固件上传任务失败 (HTTP ${createRes.status})`);
                if (errCode !== "RELAY_NODE_UNAVAILABLE") {
                    throw lastErr;
                }
            }
            if (!uploadInfo) {
                throw lastErr || new Error("没有可用的在线中继节点");
            }

            activeTaskId = uploadInfo.taskId;
            if (cancelled) {
                gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
                throw "aborted";
            }

            // 3. 通过 PUT 流式上传原始文件到中继节点 uploadUrl
            await new Promise<void>((resolve, reject) => {
                const xhr = new XMLHttpRequest();
                activeXhr = xhr;
                xhr.open("PUT", uploadInfo!.uploadUrl, true);
                xhr.setRequestHeader("Authorization", `Bearer ${uploadInfo!.token}`);
                xhr.upload.onprogress = progress;
                xhr.onload = () => {
                    activeXhr = null;
                    if (xhr.status >= 200 && xhr.status < 300) {
                        resolve();
                        return;
                    }
                    let msg = `固件上传失败 (HTTP ${xhr.status})`;
                    try {
                        const j = JSON.parse(xhr.responseText);
                        if (j?.code) msg = formatGatewayError(String(j.code), xhr.status);
                        else if (j?.message) msg = String(j.message);
                    } catch {
                        // ignore
                    }
                    reject(new Error(msg));
                };
                xhr.onerror = () => {
                    activeXhr = null;
                    reject(new Error("上传到中继节点时发生网络错误"));
                };
                xhr.onabort = () => {
                    activeXhr = null;
                    reject("aborted");
                };
                xhr.send(file);
            });

            // 4. 轮询设备刷写结果
            while (!cancelled) {
                const pollRes = await gatewayFetch(
                    `access/file-uploads/${encodeURIComponent(activeTaskId)}`,
                    {},
                    ip
                );
                const task = await this.handleError(pollRes);
                if (cancelled) throw "aborted";
                if (task.state === "succeeded") {
                    return "ok";
                }
                if (task.state === "failed" || task.state === "unknown") {
                    throw new Error(task.error || "固件刷写失败");
                }
                if (task.state === "cancelled") {
                    throw "aborted";
                }
                await new Promise<void>((resolve) => {
                    pollTimer = setTimeout(resolve, 1000);
                });
            }
            throw "aborted";
        };

        const promise = new Promise<any>((resolve, reject) => {
            rejectOuter = reject;
            run()
                .then(resolve)
                .catch((err) => {
                    if (cancelled || err === "aborted" || err?.name === "AbortError") reject("aborted");
                    else reject(err);
                });
        });

        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            if (pollTimer) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
            if (activeXhr) {
                activeXhr.abort();
                activeXhr = null;
            }
            if (activeTaskId) {
                gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
            }
            rejectOuter("aborted");
        };

        return { promise, cancel };
    }

    // ---- 宿主机启动项 ----

    private makeStartupPath(act: 0 | 1 | 2 | 3 | 4 | 5 | 6, extra?: Record<string, string | string[]>) {
        const params = new URLSearchParams({ act: act.toString() });
        if (extra) {
            Object.entries(extra).forEach(([k, v]) => {
                if (Array.isArray(v)) v.forEach((item) => params.append(k, item));
                else params.set(k, v);
            });
        }
        return `host/startup?${params.toString()}`;
    }

    private makeLocalStartupActUrl(ip: string, act: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7) {
        const url = makeHostVmApiUrl("startup", ip);
        url.searchParams.set("act", act.toString());
        return url;
    }

    public async getStartups(ip: string): Promise<StartupInfo[]> {
        const result = isGatewayMode()
            ? await gatewayFetch(this.makeStartupPath(0), {}, ip)
            : await fetch(this.makeLocalStartupActUrl(ip, 0));
        return (await this.handleError(result)) ?? [];
    }

    public async isStartupSupported(ip: string): Promise<boolean> {
        try {
            const result = isGatewayMode()
                ? await gatewayFetch(this.makeStartupPath(0), {}, ip)
                : await fetch(this.makeLocalStartupActUrl(ip, 0));
            const json = await result.json();
            if (json?.code === 200) return true;
            return !String(json?.err ?? "").includes("404");
        } catch {
            return false;
        }
    }

    /**
     * 通用网关流式文件上传：
     * 1. GET /api/access/relay-nodes 获取在线且支持 HTTP 的中继节点并随机打乱
     * 2. POST /api/access/file-uploads?relayId=<id> 创建一次性流式上传任务
     * 3. PUT 原始文件到 uploadUrl（携带 Authorization: Bearer <token>）
     * 4. 轮询 GET /api/access/file-uploads/<taskId> 直到 succeeded 并返回最终 task 对象
     */
    private uploadFileViaGateway(
        ip: string,
        file: File,
        createBody: Record<string, any>,
        options: {
            createErrorLabel: string;
            uploadErrorLabel: string;
            failErrorLabel: string;
            onProgress?: (percent: number, status?: string) => void;
            onRawProgress?: (event: ProgressEvent) => void;
        }
    ): { promise: Promise<any>; cancel: () => void } {
        let cancelled = false;
        let activeXhr: XMLHttpRequest | null = null;
        let pollTimer: any = null;
        let activeTaskId = "";
        let rejectOuter: (reason?: any) => void = () => {};

        const run = async (): Promise<any> => {
            const nodesRes = await gatewayFetch("access/relay-nodes", {}, ip);
            const rawNodes = (await this.handleError(nodesRes)) as Array<{
                id: number;
                name?: string;
                http?: boolean;
                lastSeenAt?: string;
            }>;
            if (cancelled) throw "aborted";

            const httpNodes = (Array.isArray(rawNodes) ? rawNodes : []).filter((n) => n && n.http && n.id > 0);
            const now = Date.now();
            const ONLINE_WINDOW_MS = 6 * 60 * 1000;
            const onlineNodes = httpNodes.filter((n) => {
                if (!n.lastSeenAt) return false;
                const ts = Date.parse(n.lastSeenAt);
                return Number.isFinite(ts) && now - ts < ONLINE_WINDOW_MS;
            });
            const candidates = onlineNodes.length > 0
                ? [...onlineNodes]
                : httpNodes.filter((n) => Boolean(n.lastSeenAt));
            if (candidates.length === 0) {
                throw new Error("没有可用的在线中继节点（支持 HTTP 上传）");
            }
            for (let i = candidates.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
            }

            let uploadInfo: { taskId: string; uploadUrl: string; token: string } | null = null;
            let lastErr: Error | null = null;
            for (const node of candidates) {
                if (cancelled) throw "aborted";
                const createRes = await gatewayFetch(
                    `access/file-uploads?relayId=${encodeURIComponent(String(node.id))}`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(createBody),
                    },
                    ip
                );
                const text = await createRes.text();
                let json: any;
                try {
                    json = JSON.parse(text);
                } catch {
                    throw new Error(`${options.createErrorLabel} (HTTP ${createRes.status})`);
                }
                if (createRes.ok && json?.code === "OK" && json.data?.taskId && json.data?.uploadUrl && json.data?.token) {
                    uploadInfo = json.data;
                    break;
                }
                const errCode = typeof json?.code === "string" ? json.code : "";
                lastErr = new Error(
                    errCode ? formatGatewayError(errCode, createRes.status) : `${options.createErrorLabel} (HTTP ${createRes.status})`
                );
                if (errCode !== "RELAY_NODE_UNAVAILABLE") {
                    throw lastErr;
                }
            }
            if (!uploadInfo) {
                throw lastErr || new Error("没有可用的在线中继节点");
            }

            activeTaskId = uploadInfo.taskId;
            if (cancelled) {
                gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
                throw "aborted";
            }

            options.onProgress?.(0, "uploading");
            try {
                await new Promise<void>((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    activeXhr = xhr;
                    xhr.open("PUT", uploadInfo!.uploadUrl, true);
                    xhr.setRequestHeader("Authorization", `Bearer ${uploadInfo!.token}`);
                    xhr.upload.onprogress = (event) => {
                        options.onRawProgress?.(event);
                        if (options.onProgress && event.lengthComputable) {
                            options.onProgress(Math.round((event.loaded / event.total) * 100), "uploading");
                        }
                    };
                    xhr.onload = () => {
                        activeXhr = null;
                        if (xhr.status >= 200 && xhr.status < 300) {
                            resolve();
                            return;
                        }
                        let msg = `${options.uploadErrorLabel} (HTTP ${xhr.status})`;
                        try {
                            const j = JSON.parse(xhr.responseText);
                            if (j?.code) msg = formatGatewayError(String(j.code), xhr.status);
                            else if (j?.message) msg = String(j.message);
                        } catch {
                            // ignore
                        }
                        reject(new Error(msg));
                    };
                    xhr.onerror = () => {
                        activeXhr = null;
                        reject(new Error("上传到中继节点时发生网络错误"));
                    };
                    xhr.onabort = () => {
                        activeXhr = null;
                        reject("aborted");
                    };
                    xhr.send(file);
                });
            } catch (err) {
                if (!cancelled && activeTaskId) {
                    gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
                }
                throw err;
            }

            options.onProgress?.(100, "processing");
            while (!cancelled) {
                const pollRes = await gatewayFetch(
                    `access/file-uploads/${encodeURIComponent(activeTaskId)}`,
                    {},
                    ip
                );
                const task = await this.handleError(pollRes);
                if (cancelled) throw "aborted";
                if (task.state === "succeeded") {
                    return task;
                }
                if (task.state === "failed" || task.state === "unknown") {
                    throw new Error(task.error || options.failErrorLabel);
                }
                if (task.state === "cancelled") {
                    throw "aborted";
                }
                await new Promise<void>((resolve) => {
                    pollTimer = setTimeout(resolve, 1000);
                });
            }
            throw "aborted";
        };

        const promise = new Promise<any>((resolve, reject) => {
            rejectOuter = reject;
            run()
                .then(resolve)
                .catch((err) => {
                    if (cancelled || err === "aborted" || err?.name === "AbortError") reject("aborted");
                    else reject(err);
                });
        });

        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            if (pollTimer) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
            if (activeXhr) {
                activeXhr.abort();
                activeXhr = null;
            }
            if (activeTaskId) {
                gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
            }
            rejectOuter("aborted");
        };

        return { promise, cancel };
    }

    public addStartup(
        ip: string,
        params: { name: string; file: File; command?: string; restartPolicy?: StartupRestartPolicy; start?: boolean },
        onProgress?: (percent: number) => void
    ): { promise: Promise<StartupInfo>; cancel: () => void } {
        if (isGatewayMode()) {
            const MAX_STARTUP_BYTES = 200 * 1024 * 1024;
            if (params.file.size > MAX_STARTUP_BYTES) {
                return {
                    promise: Promise.reject(new Error("可执行文件不能超过 200MB")),
                    cancel: () => {},
                };
            }
            const body: Record<string, any> = {
                kind: "startup_add",
                fileName: params.file.name,
                size: params.file.size,
                name: params.name,
            };
            if (params.command) body.command = params.command;
            if (params.restartPolicy) body.restartPolicy = params.restartPolicy;
            if (params.start) body.start = true;

            const upload = this.uploadFileViaGateway(ip, params.file, body, {
                createErrorLabel: "创建启动项上传任务失败",
                uploadErrorLabel: "启动项文件上传失败",
                failErrorLabel: "添加启动项失败",
                onProgress: (percent) => onProgress?.(percent),
            });
            const promise = upload.promise.then(async () => {
                const list = await this.getStartups(ip).catch(() => [] as StartupInfo[]);
                const matched = list.find((item) => item.name === params.name);
                if (matched) return matched;
                return {
                    id: 0,
                    name: params.name,
                    filename: params.file.name,
                    command: params.command ?? "",
                    restart_policy: params.restartPolicy ?? "on_failure",
                    auto_update_enabled: false,
                    update_url: "",
                    pid: 0,
                    started_at: 0,
                    created_at: new Date().toISOString(),
                    running: Boolean(params.start),
                    resolved_command: params.command || `./${params.file.name}`,
                };
            });
            return { promise, cancel: upload.cancel };
        }

        const formData = new FormData();
        formData.append("name", params.name);
        formData.append("file", params.file);
        formData.append("command", params.command ?? "");
        formData.append("restart_policy", params.restartPolicy ?? "");
        formData.append("start", params.start ? "1" : "0");

        const xhr = new XMLHttpRequest();
        const promise = new Promise<StartupInfo>((resolve, reject) => {
            xhr.open("POST", makeHostVmApiUrl("startup/add", ip).toString(), true);
            xhr.upload.onprogress = (event) => {
                if (onProgress && event.lengthComputable) {
                    onProgress(Math.round((event.loaded / event.total) * 100));
                }
            };
            xhr.onload = () => {
                try {
                    const json = JSON.parse(xhr.responseText);
                    if (xhr.status >= 200 && xhr.status < 300 && json.code === 200) resolve(json.data);
                    else reject(new Error(json.err || `Upload failed: ${xhr.status} ${xhr.statusText}`));
                } catch {
                    reject(new Error(`Invalid response: ${xhr.status} ${xhr.statusText}`));
                }
            };
            xhr.onerror = () => reject(new Error("Network error during startup upload"));
            xhr.onabort = () => reject("aborted");
            xhr.send(formData);
        });
        return { promise, cancel: () => xhr.abort() };
    }

    public replaceStartup(
        ip: string,
        id: number,
        file: File,
        onProgress?: (percent: number) => void
    ): { promise: Promise<void>; cancel: () => void } {
        if (isGatewayMode()) {
            const MAX_STARTUP_BYTES = 200 * 1024 * 1024;
            if (file.size > MAX_STARTUP_BYTES) {
                return {
                    promise: Promise.reject(new Error("可执行文件不能超过 200MB")),
                    cancel: () => {},
                };
            }
            const upload = this.uploadFileViaGateway(
                ip,
                file,
                {
                    kind: "startup_replace",
                    fileName: file.name,
                    size: file.size,
                    startupId: id,
                },
                {
                    createErrorLabel: "创建替换启动项任务失败",
                    uploadErrorLabel: "启动项文件上传失败",
                    failErrorLabel: "替换启动项文件失败",
                    onProgress: (percent) => onProgress?.(percent),
                }
            );
            return {
                promise: upload.promise.then(() => undefined),
                cancel: upload.cancel,
            };
        }
        const xhr = new XMLHttpRequest();
        const promise = new Promise<void>((resolve, reject) => {
            xhr.open("POST", makeHostVmApiUrl("startup/replace", ip).toString(), true);
            xhr.upload.onprogress = (event) => {
                if (onProgress && event.lengthComputable) {
                    onProgress(Math.round((event.loaded / event.total) * 100));
                }
            };
            xhr.onload = () => {
                try {
                    const json = JSON.parse(xhr.responseText);
                    if (xhr.status >= 200 && xhr.status < 300 && json.code === 200) resolve();
                    else reject(new Error(json.err || `Upload failed: ${xhr.status} ${xhr.statusText}`));
                } catch {
                    reject(new Error(`Invalid response: ${xhr.status} ${xhr.statusText}`));
                }
            };
            xhr.onerror = () => reject(new Error("Network error during startup replace"));
            xhr.onabort = () => reject("aborted");
            const formData = new FormData();
            formData.append("id", id.toString());
            formData.append("file", file);
            xhr.send(formData);
        });
        return { promise, cancel: () => xhr.abort() };
    }

    public async updateStartup(
        ip: string,
        id: number,
        name: string,
        command: string,
        restartPolicy: StartupRestartPolicy
    ) {
        if (isGatewayMode()) {
            const result = await gatewayFetch(
                this.makeStartupPath(4, { id: id.toString(), name, command, restart_policy: restartPolicy }),
                {},
                ip
            );
            return await this.handleError(result);
        }
        const url = this.makeLocalStartupActUrl(ip, 4);
        url.searchParams.set("id", id.toString());
        url.searchParams.set("name", name);
        url.searchParams.set("command", command);
        url.searchParams.set("restart_policy", restartPolicy);
        return await this.handleError(await fetch(url));
    }

    public async startStartup(ip: string, id: number) {
        if (isGatewayMode()) {
            return await this.handleError(await gatewayFetch(this.makeStartupPath(1, { id: id.toString() }), {}, ip));
        }
        const url = this.makeLocalStartupActUrl(ip, 1);
        url.searchParams.set("id", id.toString());
        return await this.handleError(await fetch(url));
    }

    public async stopStartup(ip: string, id: number) {
        if (isGatewayMode()) {
            return await this.handleError(await gatewayFetch(this.makeStartupPath(2, { id: id.toString() }), {}, ip));
        }
        const url = this.makeLocalStartupActUrl(ip, 2);
        url.searchParams.set("id", id.toString());
        return await this.handleError(await fetch(url));
    }

    public async restartStartup(ip: string, id: number) {
        if (isGatewayMode()) {
            return await this.handleError(await gatewayFetch(this.makeStartupPath(3, { id: id.toString() }), {}, ip));
        }
        const url = this.makeLocalStartupActUrl(ip, 3);
        url.searchParams.set("id", id.toString());
        return await this.handleError(await fetch(url));
    }

    public async deleteStartups(ip: string, ids: number[]): Promise<Record<string, string>> {
        if (isGatewayMode()) {
            const result = await gatewayFetch(
                this.makeStartupPath(5, { ids: ids.map((id) => id.toString()) }),
                {},
                ip
            );
            return (await this.handleError(result)) ?? {};
        }
        const url = this.makeLocalStartupActUrl(ip, 5);
        for (const id of ids) url.searchParams.append("ids", id.toString());
        return (await this.handleError(await fetch(url))) ?? {};
    }

    public async getStartupLogs(ip: string, id: number): Promise<string> {
        if (isGatewayMode()) {
            return (await this.handleError(await gatewayFetch(this.makeStartupPath(6, { id: id.toString() }), {}, ip))) ?? "";
        }
        const url = this.makeLocalStartupActUrl(ip, 6);
        url.searchParams.set("id", id.toString());
        return (await this.handleError(await fetch(url))) ?? "";
    }

    public async setStartupAutoUpdate(ip: string, id: number, enabled: boolean, updateUrl: string) {
        if (isGatewayMode()) {
            throw new Error("云端网关暂不支持启动项自动更新设置");
        }
        const url = this.makeLocalStartupActUrl(ip, 7);
        url.searchParams.set("id", id.toString());
        url.searchParams.set("auto_update_enabled", enabled ? "1" : "0");
        url.searchParams.set("update_url", updateUrl);
        return await this.handleError(await fetch(url));
    }

    public subscribeStartupLogs(
        ip: string,
        id: number,
        onEvent: (e: { init: boolean; text: string }) => void,
        onStatusChange?: (connected: boolean) => void
    ): () => void {
        if (isGatewayMode()) {
            return gatewaySubscribeSSE(
                `host/startup/logs_sse?id=${id}`,
                (payload) => {
                    try {
                        const msg = JSON.parse(payload);
                        if (msg.code !== 200) throw new Error(msg.err ?? "unknown error");
                        onEvent(msg.data);
                    } catch (e) {
                        console.warn(e);
                    }
                },
                { hostKey: ip, onStatusChange, reconnect: true }
            );
        }

        const url = makeHostVmApiUrl("startup/logs_sse", ip) + `?id=${id}`;
        const source = new EventSource(url);
        source.onopen = () => onStatusChange?.(true);
        source.onerror = () => onStatusChange?.(false);
        source.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                if (msg.code !== 200) throw new Error(msg.err ?? "unknown error");
                onEvent(msg.data);
            } catch (e) {
                console.warn(e);
            }
        };
        return () => source.close();
    }

    // ---- 镜像管理 ----

    public async getImages(ip: string): Promise<ImageInfo[]> {
        const result = isGatewayMode()
            ? await gatewayFetch("images", {}, ip)
            : await fetch(makeVmApiUrl("image_api/get", ip));
        return await this.handleError(result);
    }

    public pullImages(
        ip: string,
        addr: string,
        repository: string | undefined,
        onProgress?: (percent: number, status: string) => void,
        dockerRegistry?: string
    ): { promise: Promise<any>; cancel: () => void } {
        if (!isGatewayMode()) {
            const url = new URL(makeVmApiUrl("image_api/pull_sse", ip).toString());
            url.searchParams.set("address", addr);
            if (repository) url.searchParams.set("repository", repository);
            if (dockerRegistry) url.searchParams.set("registry_ip", dockerRegistry);

            const source = new EventSource(url.toString());
            let settled = false;
            let rejectFn: (reason?: any) => void = () => {};
            const promise = new Promise<any>((resolve, reject) => {
                rejectFn = reject;
                source.onmessage = (event) => {
                    let msg: any;
                    try {
                        msg = JSON.parse(event.data);
                    } catch {
                        return;
                    }
                    if (msg.code === 3) {
                        if (onProgress && msg.data) onProgress(msg.data.percent, msg.data.status);
                        return;
                    }
                    settled = true;
                    source.close();
                    if (msg.code === 200) resolve(msg.data);
                    else reject(new Error(msg.err || "拉取失败"));
                };
                source.onerror = () => {
                    source.close();
                    if (settled) return;
                    settled = true;
                    reject(new Error("与后端的连接中断"));
                };
            });
            const cancel = () => {
                if (settled) return;
                settled = true;
                source.close();
                rejectFn("aborted");
            };
            return { promise, cancel };
        }

        let cancelled = false;
        let activeCancel: (() => void) | null = null;
        let rejectOuter: (reason?: any) => void = () => {};

        // 网关模式拉取镜像强制不使用镜像缓存（忽略 dockerRegistry），直接走 /access/image-pulls 任务接口
        const runAccessImagePull = async (): Promise<any> => {
            const isUrl = /^https?:\/\//i.test(addr);
            const body: Record<string, any> = {
                imageAddress: addr,
                source: isUrl ? "url" : "catalog",
            };
            if (isUrl && repository) body.repository = repository;
            const startRes = await gatewayFetch(
                "access/image-pulls",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                },
                ip
            );
            const startText = await startRes.text();
            let startJson: any;
            try {
                startJson = JSON.parse(startText);
            } catch {
                throw new Error(`拉取启动失败 (HTTP ${startRes.status})`);
            }
            if (!startRes.ok || startJson.code !== "OK") {
                throw new Error(formatGatewayError(startJson.code, startRes.status));
            }

            const taskId: string = startJson.data.taskId;
            let timer: any = null;
            activeCancel = () => {
                if (timer) clearTimeout(timer);
                gatewayFetch(`access/image-pulls/${encodeURIComponent(taskId)}`, { method: "DELETE" }, ip).catch(() => {});
            };

            while (!cancelled) {
                const pollRes = await gatewayFetch(`access/image-pulls/${encodeURIComponent(taskId)}`, {}, ip);
                const task = await this.handleError(pollRes);
                if (cancelled) throw "aborted";
                if (task.progress) {
                    onProgress?.(task.progress.percent ?? -1, task.progress.status ?? "");
                }
                if (task.state === "succeeded") {
                    onProgress?.(100, "完成");
                    return "ok";
                }
                if (task.state === "failed" || task.state === "unknown") {
                    throw new Error(task.error || "拉取失败");
                }
                if (task.state === "cancelled") throw "aborted";
                await new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 1000);
                });
            }
            throw "aborted";
        };

        const promise = new Promise<any>((resolve, reject) => {
            rejectOuter = reject;
            runAccessImagePull()
                .then(resolve)
                .catch((err) => {
                    if (cancelled || err === "aborted" || err?.name === "AbortError") reject("aborted");
                    else reject(err);
                });
        });

        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            activeCancel?.();
            rejectOuter("aborted");
        };

        return { promise, cancel };
    }

    public async getSDKImages(ip: string): Promise<SDKImagesRes> {
        const result = isGatewayMode()
            ? await gatewayFetch("super_sdk_api/get", {}, ip)
            : await fetch(makeVmApiUrl("super_sdk_api/get", ip));
        return await this.handleError(result);
    }

    public async switchSDKImages(ip: string, addr: string): Promise<ImageInfo[]> {
        const result = isGatewayMode()
            ? await gatewayFetch(`super_sdk_api/switch_version?address=${encodeURIComponent(addr)}`, {}, ip)
            : await fetch(makeVmApiUrl("super_sdk_api/switch_version", ip) + `?address=${addr}`);
        return await this.handleError(result);
    }

    public async rebootSDK(ip: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("super_sdk_api/restart", {}, ip)
            : await fetch(makeHostVmApiUrl("super_sdk/restart", ip));
        return await this.handleError(result);
    }

    public async getDockerImagesWithUsage(ip: string): Promise<DockerImageUsageInfo[]> {
        const result = isGatewayMode()
            ? await gatewayFetch("image_api/list_with_usage", {}, ip)
            : await fetch(makeVmApiUrl("image_api/list_with_usage", ip));
        return await this.handleError(result);
    }

    public async deleteDockerImages(ip: string, ids: string[]): Promise<Record<string, string>> {
        const init: RequestInit = {
            method: "POST",
            body: qs.stringify({ ids }, { arrayFormat: "repeat" }),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch("image_api/remove", init, ip)
            : await fetch(makeVmApiUrl("image_api/remove", ip), init);
        return (await this.handleError(result)) ?? {};
    }

    public uploadImageFile(
        ip: string,
        file: File,
        onProgress?: (percent: number, status?: string) => void
    ): { promise: Promise<{ token: string }>; cancel: () => void } {
        if (isGatewayMode()) {
            return this.uploadImageFileViaGateway(ip, file, onProgress);
        }
        const xhr = new XMLHttpRequest();
        const promise = new Promise<any>((resolve, reject) => {
            xhr.open("POST", makeVmApiUrl("image_api/upload", ip), true);
            xhr.upload.onprogress = (event) => {
                if (onProgress && event.lengthComputable) {
                    onProgress(Math.round((event.loaded / event.total) * 100), "uploading");
                }
            };
            xhr.onload = () => {
                try {
                    const json = JSON.parse(xhr.responseText);
                    if (xhr.status >= 200 && xhr.status < 300 && json.code === 200) resolve(json.data);
                    else reject(new Error(json.err || `Upload failed: ${xhr.status} ${xhr.statusText}`));
                } catch {
                    reject(new Error(`Invalid response: ${xhr.status} ${xhr.statusText}`));
                }
            };
            xhr.onerror = () => reject(new Error("Network error during image upload"));
            xhr.onabort = () => reject("aborted");
            const formData = new FormData();
            formData.append("file", file);
            xhr.send(formData);
        });
        return { promise, cancel: () => xhr.abort() };
    }

    /**
     * 网关模式上传本地镜像归档：
     * 1. GET /api/access/relay-nodes 获取在线且支持 HTTP 的中继节点并随机挑选
     * 2. POST /api/access/file-uploads?relayId=<id>（kind="image_upload"）创建流式上传任务
     * 3. PUT 原始镜像包到 uploadUrl（携带 Authorization: Bearer <token>）
     * 4. 轮询 GET /api/access/file-uploads/<taskId> 直到 succeeded，取出 data.result.token
     */
    private uploadImageFileViaGateway(
        ip: string,
        file: File,
        onProgress?: (percent: number, status?: string) => void
    ): { promise: Promise<{ token: string }>; cancel: () => void } {
        let cancelled = false;
        let activeXhr: XMLHttpRequest | null = null;
        let pollTimer: any = null;
        let activeTaskId = "";
        let rejectOuter: (reason?: any) => void = () => {};

        const isValidArchiveName = (name: string) => {
            const lower = name.toLowerCase();
            return [".tar", ".tar.gz", ".tgz", ".tar.xz", ".txz"].some(
                (ext) => lower.endsWith(ext) && lower.length > ext.length
            );
        };

        const run = async (): Promise<{ token: string }> => {
            if (!isValidArchiveName(file.name)) {
                throw new Error("镜像归档仅支持 .tar / .tar.gz / .tgz / .tar.xz / .txz 格式");
            }

            // 1. 查询在线且支持 HTTP 的中继节点并随机打乱
            const nodesRes = await gatewayFetch("access/relay-nodes", {}, ip);
            const rawNodes = (await this.handleError(nodesRes)) as Array<{
                id: number;
                name?: string;
                http?: boolean;
                lastSeenAt?: string;
            }>;
            if (cancelled) throw "aborted";

            const httpNodes = (Array.isArray(rawNodes) ? rawNodes : []).filter((n) => n && n.http && n.id > 0);
            const now = Date.now();
            const ONLINE_WINDOW_MS = 6 * 60 * 1000;
            const onlineNodes = httpNodes.filter((n) => {
                if (!n.lastSeenAt) return false;
                const ts = Date.parse(n.lastSeenAt);
                return Number.isFinite(ts) && now - ts < ONLINE_WINDOW_MS;
            });
            const candidates = onlineNodes.length > 0
                ? [...onlineNodes]
                : httpNodes.filter((n) => Boolean(n.lastSeenAt));
            if (candidates.length === 0) {
                throw new Error("没有可用的在线中继节点（支持 HTTP 上传）");
            }
            for (let i = candidates.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
            }

            // 2. 创建 image_upload 任务（若选中节点刚离线则尝试下一个候选节点）
            let uploadInfo: { taskId: string; uploadUrl: string; token: string } | null = null;
            let lastErr: Error | null = null;
            for (const node of candidates) {
                if (cancelled) throw "aborted";
                const createRes = await gatewayFetch(
                    `access/file-uploads?relayId=${encodeURIComponent(String(node.id))}`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            kind: "image_upload",
                            fileName: file.name,
                            size: file.size,
                        }),
                    },
                    ip
                );
                const text = await createRes.text();
                let json: any;
                try {
                    json = JSON.parse(text);
                } catch {
                    throw new Error(`创建镜像上传任务失败 (HTTP ${createRes.status})`);
                }
                if (createRes.ok && json?.code === "OK" && json.data?.taskId && json.data?.uploadUrl && json.data?.token) {
                    uploadInfo = json.data;
                    break;
                }
                const errCode = typeof json?.code === "string" ? json.code : "";
                lastErr = new Error(
                    errCode ? formatGatewayError(errCode, createRes.status) : `创建镜像上传任务失败 (HTTP ${createRes.status})`
                );
                if (errCode !== "RELAY_NODE_UNAVAILABLE") {
                    throw lastErr;
                }
            }
            if (!uploadInfo) {
                throw lastErr || new Error("没有可用的在线中继节点");
            }

            activeTaskId = uploadInfo.taskId;
            if (cancelled) {
                gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
                throw "aborted";
            }

            // 3. 通过 PUT 流式上传原始镜像包到中继节点 uploadUrl
            onProgress?.(0, "uploading");
            try {
                await new Promise<void>((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    activeXhr = xhr;
                    xhr.open("PUT", uploadInfo!.uploadUrl, true);
                    xhr.setRequestHeader("Authorization", `Bearer ${uploadInfo!.token}`);
                    xhr.upload.onprogress = (event) => {
                        if (onProgress && event.lengthComputable) {
                            onProgress(Math.round((event.loaded / event.total) * 100), "uploading");
                        }
                    };
                    xhr.onload = () => {
                        activeXhr = null;
                        if (xhr.status >= 200 && xhr.status < 300) {
                            resolve();
                            return;
                        }
                        let msg = `镜像上传失败 (HTTP ${xhr.status})`;
                        try {
                            const j = JSON.parse(xhr.responseText);
                            if (j?.code) msg = formatGatewayError(String(j.code), xhr.status);
                            else if (j?.message) msg = String(j.message);
                        } catch {
                            // ignore
                        }
                        reject(new Error(msg));
                    };
                    xhr.onerror = () => {
                        activeXhr = null;
                        reject(new Error("上传到中继节点时发生网络错误"));
                    };
                    xhr.onabort = () => {
                        activeXhr = null;
                        reject("aborted");
                    };
                    xhr.send(file);
                });
            } catch (err) {
                if (!cancelled && activeTaskId) {
                    gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
                }
                throw err;
            }

            // 4. 轮询板卡落盘结果并取出 super_sdk 返回的暂存 token
            onProgress?.(100, "processing");
            while (!cancelled) {
                const pollRes = await gatewayFetch(
                    `access/file-uploads/${encodeURIComponent(activeTaskId)}`,
                    {},
                    ip
                );
                const task = await this.handleError(pollRes);
                if (cancelled) throw "aborted";
                if (task.state === "succeeded") {
                    const stageToken = task.result?.token ? String(task.result.token) : "";
                    if (!stageToken) {
                        throw new Error("镜像上传完成，但未返回暂存 token");
                    }
                    return { token: stageToken };
                }
                if (task.state === "failed" || task.state === "unknown") {
                    throw new Error(task.error || "镜像上传失败");
                }
                if (task.state === "cancelled") {
                    throw "aborted";
                }
                await new Promise<void>((resolve) => {
                    pollTimer = setTimeout(resolve, 1000);
                });
            }
            throw "aborted";
        };

        const promise = new Promise<{ token: string }>((resolve, reject) => {
            rejectOuter = reject;
            run()
                .then(resolve)
                .catch((err) => {
                    if (cancelled || err === "aborted" || err?.name === "AbortError") reject("aborted");
                    else reject(err);
                });
        });

        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            if (pollTimer) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
            if (activeXhr) {
                activeXhr.abort();
                activeXhr = null;
            }
            if (activeTaskId) {
                gatewayFetch(`access/file-uploads/${encodeURIComponent(activeTaskId)}`, { method: "DELETE" }, ip).catch(() => {});
            }
            rejectOuter("aborted");
        };

        return { promise, cancel };
    }

    public loadImageSSE(
        ip: string,
        token: string,
        repository: string,
        onProgress?: (percent: number, status: string) => void
    ): {
        promise: Promise<{ status: "loaded" } | { status: "need_confirm"; conflicts: string[]; token: string }>;
        cancel: () => void;
    } {
        if (isGatewayMode()) {
            const params = new URLSearchParams({ token });
            if (repository) params.set("repository", repository);
            const path = `image_api/load_sse?${params.toString()}`;
            let settled = false;
            let rejectFn: (reason?: any) => void = () => {};
            let unsubscribe: () => void = () => {};

            const promise = new Promise<any>((resolve, reject) => {
                rejectFn = reject;
                unsubscribe = gatewaySubscribeSSE(
                    path,
                    (rawData) => {
                        if (settled) return;
                        let msg: any;
                        try {
                            msg = JSON.parse(rawData);
                        } catch {
                            return;
                        }
                        if (msg.code === 3) {
                            if (onProgress && msg.data) onProgress(msg.data.percent, msg.data.status);
                            return;
                        }
                        settled = true;
                        unsubscribe();
                        if (msg.code === 200) {
                            resolve(msg.data);
                        } else if (typeof msg.code === "string") {
                            reject(new Error(formatGatewayError(msg.code)));
                        } else {
                            reject(new Error(msg.err || "导入失败"));
                        }
                    },
                    {
                        hostKey: ip,
                        onError: (err) => {
                            if (settled) return;
                            settled = true;
                            unsubscribe();
                            reject(err instanceof Error ? err : new Error(String(err || "与后端的连接中断")));
                        },
                        onStatusChange: (connected) => {
                            if (!connected && !settled) {
                                settled = true;
                                unsubscribe();
                                reject(new Error("与后端的连接中断"));
                            }
                        },
                    }
                );
            });
            return {
                promise,
                cancel: () => {
                    if (settled) return;
                    settled = true;
                    unsubscribe();
                    rejectFn("aborted");
                },
            };
        }
        const url = new URL(makeVmApiUrl("image_api/load_sse", ip).toString());
        url.searchParams.set("token", token);
        if (repository) url.searchParams.set("repository", repository);

        const source = new EventSource(url.toString());
        let settled = false;
        let rejectFn: (reason?: any) => void = () => {};
        const promise = new Promise<any>((resolve, reject) => {
            rejectFn = reject;
            source.onmessage = (event) => {
                let msg: any;
                try {
                    msg = JSON.parse(event.data);
                } catch {
                    return;
                }
                if (msg.code === 3) {
                    if (onProgress && msg.data) onProgress(msg.data.percent, msg.data.status);
                    return;
                }
                settled = true;
                source.close();
                if (msg.code === 200) resolve(msg.data);
                else reject(new Error(msg.err || "导入失败"));
            };
            source.onerror = () => {
                source.close();
                if (settled) return;
                settled = true;
                reject(new Error("与后端的连接中断"));
            };
        });
        return {
            promise,
            cancel: () => {
                if (settled) return;
                settled = true;
                source.close();
                rejectFn("aborted");
            },
        };
    }

    public exportImageArchiveSSE(
        ip: string,
        imageName: string,
        format: "tar" | "gz",
        onProgress?: (percent: number, status: string) => void
    ): { promise: Promise<{ token: string; filename: string }>; cancel: () => void } {
        if (isGatewayMode()) {
            const path = `image_api/export_archive_sse?image_name=${encodeURIComponent(imageName)}&format=${encodeURIComponent(format)}`;
            let settled = false;
            let rejectFn: (reason?: any) => void = () => {};
            let unsubscribe: () => void = () => {};

            const promise = new Promise<{ token: string; filename: string }>((resolve, reject) => {
                rejectFn = reject;
                unsubscribe = gatewaySubscribeSSE(
                    path,
                    (rawData) => {
                        if (settled) return;
                        let msg: any;
                        try {
                            msg = JSON.parse(rawData);
                        } catch {
                            return;
                        }
                        if (msg.code === 3) {
                            if (onProgress && msg.data) onProgress(msg.data.percent, msg.data.status);
                            return;
                        }
                        settled = true;
                        unsubscribe();
                        if (msg.code === 200 && msg.data?.token) {
                            resolve(msg.data);
                        } else if (typeof msg.code === "string") {
                            reject(new Error(formatGatewayError(msg.code)));
                        } else {
                            reject(new Error(msg.err || "导出失败"));
                        }
                    },
                    {
                        hostKey: ip,
                        onError: (err) => {
                            if (settled) return;
                            settled = true;
                            unsubscribe();
                            reject(err instanceof Error ? err : new Error(String(err || "与后端的连接中断")));
                        },
                        onStatusChange: (connected) => {
                            if (!connected && !settled) {
                                settled = true;
                                unsubscribe();
                                reject(new Error("与后端的连接中断"));
                            }
                        },
                    }
                );
            });
            return {
                promise,
                cancel: () => {
                    if (settled) return;
                    settled = true;
                    unsubscribe();
                    rejectFn("aborted");
                },
            };
        }

        const url = new URL(makeVmApiUrl("image_api/export_archive_sse", ip).toString());
        url.searchParams.set("image_name", imageName);
        url.searchParams.set("format", format);

        const source = new EventSource(url.toString());
        let settled = false;
        let rejectFn: (reason?: any) => void = () => {};
        const promise = new Promise<any>((resolve, reject) => {
            rejectFn = reject;
            source.onmessage = (event) => {
                let msg: any;
                try {
                    msg = JSON.parse(event.data);
                } catch {
                    return;
                }
                if (msg.code === 3) {
                    if (onProgress && msg.data) onProgress(msg.data.percent, msg.data.status);
                    return;
                }
                settled = true;
                source.close();
                if (msg.code === 200) resolve(msg.data);
                else reject(new Error(msg.err || "导出失败"));
            };
            source.onerror = () => {
                source.close();
                if (settled) return;
                settled = true;
                reject(new Error("与后端的连接中断"));
            };
        });
        return {
            promise,
            cancel: () => {
                if (settled) return;
                settled = true;
                source.close();
                rejectFn("aborted");
            },
        };
    }

    /**
     * 网关模式申请 HTTP Relay 直连会话：
     * POST /api/access/http-relay -> { baseUrl, token, expiresAt, ops }
     */
    public async startHttpRelay(
        ip: string,
        signal?: AbortSignal
    ): Promise<{ baseUrl: string; token: string; expiresAt: number; ops: string[] }> {
        const res = await gatewayFetch("access/http-relay", { method: "POST", signal }, ip);
        const text = await res.text();
        let json: any;
        try {
            json = JSON.parse(text);
        } catch {
            throw new Error(`申请中继会话失败 (HTTP ${res.status})`);
        }
        if (res.ok && json?.code === "OK" && json.data?.baseUrl && json.data?.token) {
            return {
                baseUrl: String(json.data.baseUrl),
                token: String(json.data.token),
                expiresAt: Number(json.data.expiresAt || 0),
                ops: Array.isArray(json.data.ops) ? json.data.ops : [],
            };
        }
        const errCode = typeof json?.code === "string" ? json.code : "";
        throw new Error(
            errCode ? formatGatewayError(errCode, res.status) : (json?.err || `申请中继会话失败 (HTTP ${res.status})`)
        );
    }

    /**
     * 网关模式通过 HTTP Relay 直连下载已导出的镜像归档：
     * 1. POST /api/access/http-relay 申请会话并确认 ops 包含 "image-export"
     * 2. GET {baseUrl}/images/export_archive_download?token=<exportToken>（携带 Authorization: Bearer <relayToken>）
     */
    public downloadExportedImageArchiveViaRelay(
        ip: string,
        exportToken: string,
        fallbackFilename: string,
        onProgress?: (loaded: number, total: number) => void
    ): { promise: Promise<{ objectUrl: string; filename: string }>; cancel: () => void } {
        const controller = new AbortController();
        let cancelled = false;

        const waitWithAbort = (ms: number) =>
            new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    controller.signal.removeEventListener("abort", onAbort);
                    resolve();
                }, ms);
                const onAbort = () => {
                    clearTimeout(timer);
                    reject("aborted");
                };
                controller.signal.addEventListener("abort", onAbort, { once: true });
            });

        const run = async (): Promise<{ objectUrl: string; filename: string }> => {
            const session = await this.startHttpRelay(ip, controller.signal);
            if (cancelled) throw "aborted";

            if (!session.ops.includes("image-export")) {
                throw new Error("当前边缘网关版本暂不支持通过中继节点导出镜像（缺少 image-export 能力）");
            }

            const baseUrl = session.baseUrl.replace(/\/+$/, "");
            const downloadUrl = `${baseUrl}/images/export_archive_download?token=${encodeURIComponent(exportToken)}`;

            // 边缘网关收到 CONNECT_HTTP_RELAY 后会异步建立到中继节点的长轮询；
            // 若首次请求时轮询尚未连上，中继会返回 503 GATEWAY_NOT_CONNECTED（一次性 exportToken 未被消费），
            // 短暂退避重试即可。
            let res: Response | null = null;
            const maxAttempts = 8;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                if (cancelled) throw "aborted";
                res = await fetch(downloadUrl, {
                    method: "GET",
                    headers: { Authorization: `Bearer ${session.token}` },
                    signal: controller.signal,
                });
                const ct = res.headers.get("Content-Type") || "";
                if (res.status === 503 && ct.includes("application/json") && attempt + 1 < maxAttempts) {
                    const text = await res.text();
                    let errJson: any = null;
                    try {
                        errJson = JSON.parse(text);
                    } catch {
                        // ignore
                    }
                    if (errJson?.code === "GATEWAY_NOT_CONNECTED") {
                        await waitWithAbort(500);
                        continue;
                    }
                    const code = typeof errJson?.code === "string" ? errJson.code : "";
                    throw new Error(
                        code ? formatGatewayError(code, res.status) : (errJson?.message || errJson?.err || text || `下载失败 (HTTP ${res.status})`)
                    );
                }
                break;
            }

            if (!res) {
                throw new Error("无法连接到中继节点下载镜像");
            }

            const contentType = res.headers.get("Content-Type") || "";
            if (!res.ok || contentType.includes("application/json")) {
                const text = await res.text();
                let errMsg = `下载镜像失败 (HTTP ${res.status})`;
                try {
                    const json = JSON.parse(text);
                    if (typeof json?.code === "string") {
                        errMsg = formatGatewayError(json.code, res.status);
                        if (json.message) errMsg = `${errMsg}: ${json.message}`;
                    } else if (json?.err) {
                        errMsg = json.err;
                    } else if (json?.message) {
                        errMsg = json.message;
                    }
                } catch {
                    if (text) errMsg = text;
                }
                throw new Error(errMsg);
            }

            let filename = fallbackFilename || "image.tar";
            const cd = res.headers.get("Content-Disposition") || "";
            const match = /filename\*=UTF-8''([^;\n]+)|filename="?([^";\n]+)"?/i.exec(cd);
            if (match) {
                try {
                    filename = decodeURIComponent(match[1] || match[2] || filename);
                } catch {
                    filename = match[1] || match[2] || filename;
                }
            }

            const total = Number(res.headers.get("Content-Length") || 0) || 0;
            let blob: Blob;
            if (res.body) {
                const reader = res.body.getReader();
                const chunks: BlobPart[] = [];
                let loaded = 0;
                onProgress?.(0, total);
                while (true) {
                    if (cancelled) {
                        await reader.cancel().catch(() => {});
                        throw "aborted";
                    }
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value && value.byteLength > 0) {
                        chunks.push(value);
                        loaded += value.byteLength;
                        onProgress?.(loaded, total);
                    }
                }
                blob = new Blob(chunks, { type: contentType || "application/octet-stream" });
            } else {
                blob = await res.blob();
                onProgress?.(blob.size, total || blob.size);
            }

            if (cancelled) throw "aborted";
            const objectUrl = URL.createObjectURL(blob);
            return { objectUrl, filename };
        };

        const promise = run().catch((err) => {
            if (cancelled || err === "aborted" || err?.name === "AbortError") {
                throw "aborted";
            }
            throw err;
        });

        return {
            promise,
            cancel: () => {
                cancelled = true;
                controller.abort();
            },
        };
    }

    public exportImageArchiveDownloadUrl(ip: string, token: string): string {
        if (isGatewayMode()) return "";
        const url = makeVmApiUrl("image_api/export_archive_download", ip);
        url.searchParams.set("token", token);
        return url.toString();
    }

    public async confirmLoadDockerImage(ip: string, token: string): Promise<void> {
        const init: RequestInit = {
            method: "POST",
            body: qs.stringify({ token }),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch("image_api/load_confirm", init, ip)
            : await fetch(makeVmApiUrl("image_api/load_confirm", ip), init);
        await this.handleError(result);
    }

    public async cancelLoadDockerImage(ip: string, token: string): Promise<void> {
        const init: RequestInit = {
            method: "POST",
            body: qs.stringify({ token, cancel: "true" }),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        };
        const result = isGatewayMode()
            ? await gatewayFetch("image_api/load_confirm", init, ip)
            : await fetch(makeVmApiUrl("image_api/load_confirm", ip), init);
        await this.handleError(result);
    }
}

export const deviceApi = new DeviceApi();
