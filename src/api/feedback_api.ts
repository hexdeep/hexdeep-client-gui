import { deviceApi } from "@/api/device_api";
import { HostInfo } from "@/api/device_define";
import { makeHostVmApiUrl, makeVmApiUrl } from "@/common/common";
import { Config } from "@/common/Config";
import { gatewayFetch, isGatewayMode } from "@/common/gateway";
import { ApiBase } from "./api_base";
import { FeedbackPublicItem, FeedbackSubmitParam } from "./feedback_define";

const HOST_SERVER_LOG_PATH = "/usr/bin/log/log.txt";
const SUPER_SDK_LOG_PATH = "/st/log/log.txt";
const DOCKER_LOG_PATH = "/var/log/docker.log";
const HEXDEEP_SERVER_BASE = "https://api.hexdeep.com";

class FeedbackApi extends ApiBase {
    public async getMachines(): Promise<HostInfo[]> {
        if (isGatewayMode()) {
            return await deviceApi.getHosts();
        }
        const result = await fetch(makeHostVmApiUrl("entry/get", Config.host));
        return (await this.handleError(result)) ?? [];
    }

    public async submit(param: FeedbackSubmitParam): Promise<string> {
        const formData = new FormData();
        formData.append("description", param.description);
        formData.append("machines", param.machines.map((m) => m.device_id || m.address).join(","));
        formData.append("send_log", param.sendLog ? "1" : "0");
        param.files.forEach((file) => formData.append("files", file));

        if (param.sendLog && param.machines.isNotEmpty) {
            await Promise.all(param.machines.map((host) => this.appendHostLogs(formData, host)));
        }

        const result = await fetch(`${HEXDEEP_SERVER_BASE}/feedback/add`, {
            method: "POST",
            body: formData,
        });
        const data = await this.handleError(result);
        return data.uuid;
    }

    public async queryByUuid(uuids: string[]): Promise<FeedbackPublicItem[]> {
        if (uuids.isEmpty) return [];
        const url = new URL(`${HEXDEEP_SERVER_BASE}/feedback/query_by_uuid`);
        url.searchParams.set("uuids", uuids.join(","));
        const result = await fetch(url.toString());
        return (await this.handleError(result)) ?? [];
    }

    public async sendMessage(uuid: string, message: string, files: File[] = []): Promise<void> {
        const formData = new FormData();
        formData.append("uuid", uuid);
        formData.append("message", message);
        files.forEach((file) => formData.append("files", file));

        const result = await fetch(`${HEXDEEP_SERVER_BASE}/feedback/message/add`, {
            method: "POST",
            body: formData,
        });
        await this.handleError(result);
    }

    public messageAttachmentUrl(uuid: string, path: string): string {
        const url = new URL(`${HEXDEEP_SERVER_BASE}/feedback/reply_attachment`);
        url.searchParams.set("uuid", uuid);
        url.searchParams.set("path", path);
        return url.toString();
    }

    private async appendHostLogs(formData: FormData, host: HostInfo) {
        const key = host.device_id || host.address;

        try {
            const blob = isGatewayMode()
                ? await this.downloadGatewayLogFile(host.address, HOST_SERVER_LOG_PATH)
                : await this.downloadLocalLogFile(makeHostVmApiUrl("entry/download", host.address), HOST_SERVER_LOG_PATH);
            formData.append(`host_${key}`, blob, `host_${key}.log`);
        } catch (error) {
            console.warn(`获取主机${host.address}的host_server日志失败`, error);
        }

        try {
            const blob = isGatewayMode()
                ? await this.downloadGatewayLogFile(host.address, SUPER_SDK_LOG_PATH)
                : await this.downloadLocalLogFile(makeVmApiUrl("host/download", host.address), SUPER_SDK_LOG_PATH);
            formData.append(`sdk_${key}`, blob, `sdk_${key}.log`);
        } catch (error) {
            console.warn(`获取主机${host.address}的super_sdk日志失败`, error);
        }

        try {
            const blob = isGatewayMode()
                ? await this.downloadGatewayLogFile(host.address, DOCKER_LOG_PATH)
                : await this.downloadLocalLogFile(makeHostVmApiUrl("entry/download", host.address), DOCKER_LOG_PATH);
            formData.append(`docker_${key}`, blob, `docker_${key}.log`);
        } catch (error) {
            console.warn(`获取主机${host.address}的docker日志失败`, error);
        }
    }

    private async downloadGatewayLogFile(hostIp: string, path: string): Promise<Blob> {
        const result = await gatewayFetch(`host/download?path=${encodeURIComponent(path)}`, {}, hostIp);
        const contentType = result.headers.get("Content-Type") ?? "";
        if (!result.ok || contentType.includes("application/json")) {
            const json = await result.json();
            throw new Error(json.err ?? json.code ?? "download failed");
        }
        return result.blob();
    }

    private async downloadLocalLogFile(base: URL, path: string): Promise<Blob> {
        const url = new URL(base.toString());
        url.searchParams.set("path", path);
        const result = await fetch(url);
        const contentType = result.headers.get("Content-Type") ?? "";
        if (contentType.includes("application/json")) {
            const json = await result.json();
            throw new Error(json.err ?? "download failed");
        }
        return result.blob();
    }
}

export const feedbackApi = new FeedbackApi();
