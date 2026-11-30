import { VNode } from "vue";
import { Component, Prop } from "vue-property-decorator";
import * as tsx from "vue-tsx-support";
import { CommonDialog, Dialog } from "@/lib/dialog/dialog";
import { MyButton } from "@/lib/my_button";
import { Column, Row } from "@/lib/container";
import {
    connectGatewayAccessUrl,
    exitGatewayMode,
    GatewayConnection,
    gatewayState,
    removeGatewayConnection,
} from "@/common/gateway";

/**
 * 地址栏带有 authorization_code 但校验失败时展示的修复/重试页：
 * 也提供「返回直连模式」按钮，清除 URL 中的 authorization_code 恢复直连 super_sdk。
 */
interface GatewayConnectViewProps {
    initialInput?: string;
    initialError?: string;
}

@Component
export class GatewayConnectView extends tsx.Component<GatewayConnectViewProps> {
    @Prop({ default: "" }) private initialInput!: string;
    @Prop({ default: "" }) private initialError!: string;

    private inputText: string = "";
    private submitting: boolean = false;
    private errorMsg: string = "";

    protected created() {
        this.inputText = this.initialInput || gatewayState.rawAuthParam || "";
        this.errorMsg = this.initialError || gatewayState.initError || "";
    }

    private async onConnect() {
        const lines = this.inputText
            .split(/[,\r\n]+/)
            .map((l) => l.trim())
            .filter(Boolean);
        if (lines.length === 0) {
            this.errorMsg = "请输入授权链接，例如：http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX";
            return;
        }
        this.submitting = true;
        this.errorMsg = "";
        try {
            let first = true;
            for (const line of lines) {
                await connectGatewayAccessUrl(line, first ? "replace" : "add");
                first = false;
            }
            this.$message.success("网关连接成功");
            this.$emit("connected");
        } catch (err: any) {
            this.errorMsg = err?.message || String(err);
        } finally {
            this.submitting = false;
        }
    }

    private onSwitchLocal() {
        exitGatewayMode();
    }

    protected render(): VNode {
        return (
            <div
                style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: "linear-gradient(135deg, #f0f4fa 0%, #e4ecf7 100%)",
                    padding: "24px",
                }}
            >
                <div
                    style={{
                        width: "560px",
                        maxWidth: "100%",
                        background: "#fff",
                        borderRadius: "12px",
                        boxShadow: "0 12px 36px rgba(15, 23, 42, 0.10)",
                        padding: "36px 32px 32px",
                    }}
                >
                    <div style={{ fontSize: "22px", fontWeight: 600, color: "#1f2937", marginBottom: "8px" }}>
                        HEXDEEP 云端网关接入
                    </div>
                    <div style={{ fontSize: "13px", color: "#6b7280", lineHeight: "1.6", marginBottom: "20px" }}>
                        当前已启用网关模式（URL 携带 authorization_code）。请确认或重新输入有效的授权链接，也可以切回局域网直连模式。
                    </div>
                    <el-input
                        type="textarea"
                        rows={3}
                        v-model={this.inputText}
                        placeholder="http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX"
                        disabled={this.submitting}
                    />
                    {this.errorMsg && (
                        <div style={{ color: "#f56c6c", fontSize: "13px", marginTop: "10px", lineHeight: "1.5" }}>
                            {this.errorMsg}
                        </div>
                    )}
                    <Row mainAlign="space-between" style={{ marginTop: "20px" }}>
                        <MyButton
                            disabled={this.submitting}
                            text="切换为本地直连"
                            onClick={() => this.onSwitchLocal()}
                        />
                        <MyButton
                            type="primary"
                            disabled={this.submitting}
                            text={this.submitting ? "正在连接..." : "重新连接网关"}
                            onClick={() => this.onConnect()}
                        />
                    </Row>
                </div>
            </div>
        );
    }
}

/**
 * 网关模式下顶部导航栏打开的「网关授权管理」弹窗：支持新增/替换/移除授权码或退出网关模式
 */
@Dialog
export class GatewayManageDialog extends CommonDialog<void, boolean> {
    public override width = "640px";
    private newUrl: string = "";
    private submitting: boolean = false;
    private errorMsg: string = "";
    private changed: boolean = false;

    public override show() {
        this.title = "网关授权码管理";
        this.newUrl = "";
        this.errorMsg = "";
        this.changed = false;
        return super.show();
    }

    private get connections(): GatewayConnection[] {
        return gatewayState.connections;
    }

    private async onAdd(mode: "add" | "replace") {
        const lines = this.newUrl
            .split(/[,\r\n]+/)
            .map((l) => l.trim())
            .filter(Boolean);
        if (lines.length === 0) {
            this.errorMsg = "请输入授权链接";
            return;
        }
        this.submitting = true;
        this.errorMsg = "";
        try {
            let curMode: "add" | "replace" = mode;
            for (const line of lines) {
                await connectGatewayAccessUrl(line, curMode);
                curMode = "add";
            }
            this.newUrl = "";
            this.changed = true;
            this.$message.success("授权码已生效");
        } catch (err: any) {
            this.errorMsg = err?.message || String(err);
        } finally {
            this.submitting = false;
        }
    }

    private onRemove(token: string) {
        removeGatewayConnection(token);
        this.changed = true;
    }

    private onExitGateway() {
        exitGatewayMode();
        this.changed = true;
        this.close(true);
    }

    protected override renderFooter() {
        return (
            <Row class="dialog-footer" padding={16} mainAlign="space-between">
                <MyButton
                    type="danger"
                    text="退出网关模式（直连本地）"
                    onClick={() => this.onExitGateway()}
                />
                <MyButton
                    type="primary"
                    text="完成"
                    onClick={() => this.close(this.changed)}
                />
            </Row>
        );
    }

    protected renderDialog(): VNode {
        return (
            <Column gap={16} style={{ padding: "20px" }}>
                <div>
                    <div style={{ fontSize: "13px", color: "#606266", marginBottom: "8px" }}>
                        添加或切换授权链接（格式：http://网关地址:端口/授权码，支持多行）：
                    </div>
                    <el-input
                        type="textarea"
                        rows={2}
                        v-model={this.newUrl}
                        placeholder="http://192.168.31.166:8082/HbyzTrr2gahissxZwc8oQX"
                        disabled={this.submitting}
                    />
                    {this.errorMsg && (
                        <div style={{ color: "#f56c6c", fontSize: "12px", marginTop: "6px" }}>{this.errorMsg}</div>
                    )}
                    <Row gap={10} style={{ marginTop: "10px" }}>
                        <MyButton
                            size="small"
                            type="primary"
                            disabled={this.submitting}
                            text={this.submitting ? "校验中..." : "添加设备"}
                            onClick={() => this.onAdd("add")}
                        />
                        <MyButton
                            size="small"
                            disabled={this.submitting}
                            text="替换当前连接"
                            onClick={() => this.onAdd("replace")}
                        />
                    </Row>
                </div>

                <div>
                    <div style={{ fontSize: "13px", fontWeight: 500, color: "#303133", marginBottom: "8px" }}>
                        已连接设备 ({this.connections.length})
                    </div>
                    <el-table data={this.connections} size="small" border max-height="240">
                        <el-table-column prop="address" label="设备IP" width="130" />
                        <el-table-column prop="serverBase" label="网关服务端" min-width="180" show-overflow-tooltip />
                        <el-table-column
                            label="授权码"
                            width="120"
                            formatter={(row: GatewayConnection) =>
                                row.token.length > 10 ? `${row.token.slice(0, 6)}...${row.token.slice(-4)}` : row.token
                            }
                        />
                        <el-table-column
                            label="操作"
                            width="80"
                            align="center"
                            scopedSlots={{
                                default: ({ row }: { row: GatewayConnection }) => (
                                    <el-button type="text" style={{ color: "#f56c6c" }} onClick={() => this.onRemove(row.token)}>
                                        移除
                                    </el-button>
                                ),
                            }}
                        />
                    </el-table>
                </div>
            </Column>
        );
    }
}
