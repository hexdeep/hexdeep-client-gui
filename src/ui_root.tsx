import Vue from "vue";
import { Component, Watch } from "vue-property-decorator";
import s from "./styles/app.module.less";
import "./styles/tabs.less";
import "./styles/common.less";
import { version } from "../package.json";
import { Config } from "@/common/Config";
import {
  gatewayState,
  hasGatewayConnection,
  initGatewayFromLocation,
  isGatewayMode,
} from "@/common/gateway";
import { GatewayConnectView } from "@/pages/gateway/gateway_connect";
import { deviceApi } from "@/api/device_api";

@Component
export class UIRoot extends Vue {
  private get gatewayEnabled(): boolean {
    return isGatewayMode();
  }

  private get connected(): boolean {
    return hasGatewayConnection();
  }

  private get modeSignature(): string {
    if (!gatewayState.enabled) return "local";
    return "gw:" + gatewayState.connections.map((c) => `${c.serverBase}|${c.token}`).join(",");
  }

  protected created() {
    if (isGatewayMode()) {
      initGatewayFromLocation();
    }
  }

  @Watch("modeSignature", { immediate: true })
  private onModeChanged() {
    if (gatewayState.enabled) {
      if (!this.connected) return;
      const first = gatewayState.connections[0];
      if (first) {
        deviceApi.checkDisk(first.address).catch((e: any) => {
          this.$message.error(e?.message ?? "存储检测异常");
        });
      }
      return;
    }
    if (Config.host) {
      deviceApi.checkDisk(Config.host).catch((e: any) => {
        this.$message.error(e?.message ?? "存储检测异常");
      });
    }
  }

  protected render() {
    if (this.gatewayEnabled && gatewayState.initializing) {
      return (
        <div class={s.app}>
          <div
            v-loading={true}
            element-loading-text="正在通过云端网关连接设备..."
            style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}
          />
          <div class={s.version}>{version}</div>
        </div>
      );
    }
    if (this.gatewayEnabled && !this.connected) {
      return (
        <div class={s.app}>
          <GatewayConnectView
            initialInput={gatewayState.rawAuthParam}
            initialError={gatewayState.initError}
          />
          <div class={s.version}>{version}</div>
        </div>
      );
    }
    return (
      <div class={s.app}>
        <router-view name="nav" class="nav" />
        <router-view key={this.modeSignature} class={s.body} />
        <div class={s.version}>{version}</div>
      </div>
    );
  }
}
