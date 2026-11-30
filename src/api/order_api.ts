import { makeVmApiUrl, timeDiff } from "@/common/common";
import { Config } from "@/common/Config";
import { gatewayFetch, getGatewayConnections, isGatewayMode, resolveGateway } from "@/common/gateway";
import { ApiBase } from "./api_base";
import {
    DeviceVipInfo,
    InstanceQuantityInfo,
    InstanceQuantityPackage,
    OrderDetail,
    OrderInfo,
    RentalRecord,
} from "./order_define";

function extractSlotIndexes(raw: string): string {
    return (raw || "")
        .split(",")
        .map((seg) => seg.trim())
        .filter(Boolean)
        .map((seg) => {
            const idx = seg.lastIndexOf("_");
            return idx >= 0 ? seg.slice(idx + 1) : seg;
        })
        .join(",");
}

class OrderApi extends ApiBase {
    public async queryOrderState(order_id: string, hostIp?: string) {
        const result = isGatewayMode()
            ? await gatewayFetch(`server/order/query_state/${encodeURIComponent(order_id)}`, {}, hostIp)
            : await fetch(makeVmApiUrl("server/order/query_state", Config.host, order_id));
        return await this.handleError(result);
    }

    public async getRental(device_ids: string) {
        if (isGatewayMode()) {
            if (device_ids && device_ids.includes(",")) {
                const conns = getGatewayConnections();
                const all = await Promise.all(
                    conns.map((c) => this.getRentalWithHost(c.address, c.deviceId).catch(() => [] as RentalRecord[]))
                );
                return all.flat();
            }
            return this.getRentalWithHost(device_ids || "", device_ids || "");
        }
        return this.getRentalWithHost(Config.host, device_ids);
    }

    public async getRentalWithHost(hostIp: string, device_ids: string) {
        let re: RentalRecord[];
        if (isGatewayMode()) {
            const conn = resolveGateway(hostIp || device_ids);
            const result = await gatewayFetch("server/device/get", {}, conn.address);
            re = (await this.handleError(result)) ?? [];
            const fullDeviceId = device_ids && !device_ids.includes(",") ? device_ids : conn.deviceId;
            re.forEach((item) => {
                if (fullDeviceId && item.device_id && fullDeviceId.startsWith(item.device_id)) {
                    item.device_id = fullDeviceId;
                }
            });
        } else {
            const result = await fetch(makeVmApiUrl("server/device/get", hostIp) + `?device_ids=${device_ids}`);
            re = (await this.handleError(result)) ?? [];
        }
        re.forEach((item) => {
            (item.device_indexes ?? []).forEach((x) => {
                const d = timeDiff(x.rental_end_time, x.current_time, "second");
                if (d <= 0) x.state = "expired";
                else if (d <= 7 * 24 * 60 * 60) x.state = "expiring";
                else x.state = "normal";
            });
        });
        return re;
    }

    public async queryOrderWithHost(hostIp: string): Promise<OrderInfo[]> {
        const result = await gatewayFetch("server/order/get", {}, hostIp);
        const re: OrderInfo[] = (await this.handleError(result)) ?? [];
        re.forEach((x) => {
            if (typeof x.detail === "string") {
                try {
                    x.detail = JSON.parse(x.detail) as OrderDetail;
                } catch {
                    // ignore
                }
            }
        });
        return re;
    }

    public async queryOrder(device_ids: string): Promise<OrderInfo[]> {
        if (isGatewayMode()) {
            const conns = getGatewayConnections();
            if (conns.length === 0) return [];
            const results = await Promise.allSettled(conns.map((c) => this.queryOrderWithHost(c.address)));
            const byId = new Map<string, OrderInfo>();
            results.forEach((r) => {
                if (r.status === "fulfilled") {
                    r.value.forEach((order) => byId.set(order.id, order));
                }
            });
            return Array.from(byId.values()).sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
        }

        const result = await fetch(makeVmApiUrl("server/order/get", Config.host) + `?device_ids=${device_ids}`);
        const re: OrderInfo[] = await this.handleError(result);
        re.forEach((x) => {
            if (typeof x.detail === "string") {
                x.detail = JSON.parse(x.detail) as OrderDetail;
            }
        });
        return re;
    }

    public async getPackages(hostIp?: string) {
        const result = isGatewayMode()
            ? await gatewayFetch("server/rental_config/get", {}, hostIp)
            : await fetch(makeVmApiUrl("server/rental_config/get", Config.host));
        return await this.handleError(result);
    }

    public async purchase(package_id: number, device_ids: string, hostIp?: string) {
        if (isGatewayMode()) {
            const payload = {
                rental_config_id: package_id,
                device_indexes: extractSlotIndexes(device_ids),
                rental_type: 0,
            };
            const result = await gatewayFetch(
                "server/order/add",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                },
                hostIp
            );
            return await this.handleError(result);
        }

        const formData = new FormData();
        formData.append("rental_config_id", package_id.toString());
        formData.append("device_indexes", device_ids);
        const result = await fetch(makeVmApiUrl("server/order/add", Config.host), {
            method: "POST",
            body: formData,
        });
        return await this.handleError(result);
    }

    public async getInstanceQuantity(device_ids: string): Promise<InstanceQuantityInfo[]> {
        if (isGatewayMode()) return [];
        const result = await fetch(makeVmApiUrl("server/device_instance_quantity/get", Config.host) + `?device_ids=${device_ids}`);
        return (await this.handleError(result)) ?? [];
    }

    public async getInstanceQuantityPackages(hostIp?: string): Promise<InstanceQuantityPackage[]> {
        const result = isGatewayMode()
            ? await gatewayFetch("server/vip_rental_config/get", {}, hostIp)
            : await fetch(makeVmApiUrl("server/vip_rental_config/get", Config.host));
        return (await this.handleError(result)) ?? [];
    }

    public async purchaseInstanceQuantity(package_id: number, device_ids: string): Promise<any> {
        if (isGatewayMode()) {
            throw new Error("云端网关请使用账号下单接口购买设备 VIP");
        }
        const formData = new FormData();
        formData.append("rental_config_id", package_id.toString());
        formData.append("device_indexes", device_ids);
        formData.append("rental_type", "1");
        const result = await fetch(makeVmApiUrl("server/order/add", Config.host), {
            method: "POST",
            body: formData,
        });
        return await this.handleError(result);
    }

    public async getDeviceVip(device_ids: string): Promise<DeviceVipInfo[]> {
        if (isGatewayMode()) {
            return this.getDeviceVipWithHost(device_ids || "", device_ids || "");
        }
        return this.getDeviceVipWithHost(Config.host, device_ids);
    }

    public async getDeviceVipWithHost(hostIp: string, device_ids: string): Promise<DeviceVipInfo[]> {
        if (isGatewayMode()) {
            const conn = resolveGateway(hostIp || device_ids);
            const result = await gatewayFetch("server/device_vip/get", {}, conn.address);
            const list: DeviceVipInfo[] = (await this.handleError(result)) ?? [];
            const fullDeviceId = device_ids && !device_ids.includes(",") ? device_ids : conn.deviceId;
            list.forEach((item: any) => {
                if (fullDeviceId && item?.id && fullDeviceId.startsWith(item.id)) {
                    item.id = fullDeviceId;
                }
            });
            return list;
        }
        const result = await fetch(makeVmApiUrl("server/device_vip/get", hostIp) + `?device_ids=${device_ids}`);
        return (await this.handleError(result)) ?? [];
    }

    public async trialDeviceVip(device_id: string): Promise<string> {
        const result = isGatewayMode()
            ? await gatewayFetch("server/device_vip/trial", {}, device_id)
            : await fetch(makeVmApiUrl("server/device_vip/trial", Config.host) + `?device_id=${device_id}`);
        return await this.handleError(result);
    }
}

export const orderApi = new OrderApi();
