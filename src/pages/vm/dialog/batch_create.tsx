

import { deviceApi } from '@/api/device_api';
import { DockerBatchCreateParam, HostInfo, ImageInfo, MyConfig, TreeConfig, CreatedVmInfo } from "@/api/device_define";
import { i18n } from "@/i18n/i18n";
import { Row } from "@/lib/container";
import { CommonDialog, Dialog } from "@/lib/dialog/dialog";
import { ErrorProxy } from "@/lib/error_handle";
import { MyButton } from "@/lib/my_button";
import { VNode } from "vue";
import { CreateForm } from "../../../lib/component/create_form";
import { normalizeModelSubmitFields } from "@/lib/component/mobile_model_loader";
import s from './batch_create.module.less';
import { CheckS5Dialog } from "./check_s5";
import { InjectReactive } from 'vue-property-decorator';
import { PullImageDialog } from './pull_image';
import { VipHostSelectDialog } from "./vip_host_select";
import { orderApi } from "@/api/order_api";
import { isImageVersionCompatibleByModelVersion, timeDiff } from "@/common/common";
import { isGatewayMode } from "@/common/gateway";


@Dialog
export class BatchCreateDialog extends CommonDialog<DockerBatchCreateParam, boolean> {
    @InjectReactive() private config!: MyConfig;
    public override width: string = "800px";
    protected images: ImageInfo[] = [];
    private dockerRegistries: string[] = [];
    public override allowEscape: boolean = false;
    protected hasVip = false; // 当前主机是否已开通VIP
    protected allHosts: HostInfo[] = []; // 所有主机列表

    private static readonly CACHE_KEY = "BatchCreateFormCache";
    private static readonly CACHE_FIELDS = ["num", "suffix_name", "sandbox_size", "width", "height", "dpi", "x_dpi", "y_dpi", "fps", "mobile_model_version", "mobile_model_source", "model_id", "model_manufacturer"] as const;

    public override show(data: DockerBatchCreateParam) {
        this.data = data;
        this.title = `${i18n.t("batchCreateVm")} ${data.hostIp.join(",")}`;
        // 从缓存中恢复上次提交的值
        this.loadCachedValues();
        deviceApi.getImages(this.data.hostIp.first).then((images) => {
            this.images = images;
        });
        if (isGatewayMode()) {
            this.dockerRegistries = [];
            this.data.obj.docker_registry = "";
        } else {
            deviceApi.getDockerRegistries(this.data.hostIp.first).then((list) => {
                this.dockerRegistries = Array.isArray(list) ? list : [];
            });
        }
        // 检查当前主机VIP状态
        this.checkVipStatus();
        // 获取所有主机列表（用于打开VIP选择弹框）
        deviceApi.getHosts().then(hosts => {
            this.allHosts = hosts;
        });
        return super.show(data);
    }

    private loadCachedValues() {
        try {
            const cached = localStorage.getItem(BatchCreateDialog.CACHE_KEY);
            if (!cached) return;
            const values = JSON.parse(cached);
            if (values.mobile_model_version === "v1") {
                values.mobile_model_version = "v2";
            }
            for (const field of BatchCreateDialog.CACHE_FIELDS) {
                if (values[field] !== undefined && values[field] !== null) {
                    (this.data.obj as any)[field] = values[field];
                }
            }
        } catch (e) {
            console.warn("Failed to load batch create cache:", e);
        }
    }

    private saveCacheValues() {
        try {
            const values: Record<string, any> = {};
            for (const field of BatchCreateDialog.CACHE_FIELDS) {
                values[field] = (this.data.obj as any)[field];
            }
            localStorage.setItem(BatchCreateDialog.CACHE_KEY, JSON.stringify(values));
        } catch (e) {
            console.warn("Failed to save batch create cache:", e);
        }
    }

    private async checkVipStatus() {
        try {
            const hostId = this.data.hostId?.first;
            if (hostId) {
                const vipInfos = await orderApi.getDeviceVip(hostId);
                const vipInfo = vipInfos.find(v => v.id === hostId);
                if (vipInfo && vipInfo.rental_end_time) {
                    this.hasVip = timeDiff(vipInfo.rental_end_time, vipInfo.current_time, "second") > 0;
                } else {
                    this.hasVip = false;
                }
            }
        } catch (e) {
            console.warn("Failed to check VIP status:", e);
            this.hasVip = false;
        }
    }

    private async onVipRequired() {
        // 打开VIP选择弹框
        if (this.allHosts.length === 0) {
            this.allHosts = await deviceApi.getHosts();
        }
        // 找到当前主机
        const currentHost = this.allHosts.find(h => h.device_id === this.data.hostId?.first);
        const result = await this.$dialog(VipHostSelectDialog).show({
            hosts: this.allHosts,
            currentHost: currentHost
        });
        if (result) {
            // 用户完成了购买或试用，重新检查VIP状态
            await this.checkVipStatus();
        }
    }

    @ErrorProxy({ validatForm: "formRef" })
    protected override async onConfirm() {
        const image_addr = this.data.obj.image_addr == "[customImage]" ? this.data.obj.custom_image : this.data.obj.image_addr;
        const selectedImage = this.images.find(x => x.address === image_addr);
        if (!isImageVersionCompatibleByModelVersion(this.data.obj.mobile_model_version, selectedImage?.major_version)) {
            throw new Error(this.$t("changeImage.versionMismatch").toString());
        }
        if (image_addr && ((image_addr.includes('.') && image_addr.includes('/')))) {
            for (var ip of this.data.hostIp) {
                var imgs = await this.getImages(ip);
                var image = imgs.find(x => x.address == image_addr);
                if (!image || !image.download) {
                    const re = await this.$dialog(PullImageDialog).show({
                        hostIp: ip,
                        imageAddress: image_addr!,
                        dockerRegistry: isGatewayMode() ? undefined : this.data.obj.docker_registry,
                    });
                    if (re?.canceled) return;
                    if (re?.error) throw new Error(re.error);
                }
            }
        }

        this.config.suffixName = this.data.obj.suffix_name || "";
        this.saveCacheValues();
        this.confirming();
    }

    private async getImages(ip: string) {
        const loading = this.$loading({
            lock: true,
            text: i18n.t("loading").toString(),
        });
        try {
            return await deviceApi.getImages(ip);
        } catch (error) {
            throw error;
        } finally {
            loading.close();
        }
    }

    @ErrorProxy({ success: i18n.t("batchCreate.success"), loading: i18n.t("loading") })
    protected async confirming() {
        const createdVms: CreatedVmInfo[] = [];
        const errors: string[] = [];

        for (const ip of this.data.hostIp) {
            const obj = Object.assign({}, this.data.obj);
            obj.mobile_model_version = obj.mobile_model_version === "v3" ? "v3" : "v2";
            if (obj.image_addr === "[customImage]") {
                obj.image_addr = obj.custom_image;
                delete obj.custom_image;
            } else {
                delete obj.custom_image;
            }
            normalizeModelSubmitFields(obj);
            try {
                const result = await deviceApi.batchCreate(ip, this.data.obj.num!, this.data.obj.suffix_name!, obj);
                if (result.created && result.created.length > 0) {
                    result.created.forEach(vm => {
                        createdVms.push({ index: vm.index, name: vm.name });
                    });
                }
            } catch (e: any) {
                errors.push(e.message ?? String(e));
            }
        }

        if (createdVms.length > 0) {
            this.addCreatedVmsToTreeConfig(createdVms);
        }

        if (errors.length > 0) {
            throw new Error(errors.join('\n'));
        }

        this.close(true);
    }

    // 将新创建的云机加入 TreeConfig
    private addCreatedVmsToTreeConfig(createdVms: CreatedVmInfo[]) {
        try {
            const str = localStorage.getItem("TreeConfig") || "[]";
            const treeConfig: TreeConfig[] = JSON.parse(str);
            
            // 为每个新创建的云机生成 key 并添加到配置
            // key 格式: ${hostIp}-${index}-${name}
            createdVms.forEach(vm => {
                const hostIp = this.data.hostIp[0]; // 批量创建时只有一个 hostIp
                const hostId = this.data.hostId?.first || "";
                const key = `${hostIp}-${vm.index}-${hostId}_${vm.index}_${vm.name}`;
                
                // 检查是否已存在，避免重复
                if (!treeConfig.find(t => t.key === key)) {
                    treeConfig.push({
                        key: key,
                        selected: true,
                        opened: false,
                    });
                }
            });
            
            localStorage.setItem("TreeConfig", JSON.stringify(treeConfig));
        } catch (e) {
            console.warn("Failed to update TreeConfig:", e);
        }
    }

    protected get formRules() {
        return {
            name: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
                { min: 1, max: 20, message: i18n.t("create.nameRule"), trigger: 'blur' },
                { pattern: /^[a-zA-Z0-9_]*$/, message: i18n.t("noMinus"), trigger: 'blur' },
            ],
            image_addr: [
                { required: true, message: i18n.t("notNull"), trigger: 'change' }
            ],
            custom_image: [
                { required: true, message: i18n.t("notNull"), trigger: 'change' }
            ],
            width: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
            ],
            height: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
            ],
            fps: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
            ],
            dpi: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
            ],
            model_id: [
                { required: true, message: i18n.t("notNull"), trigger: 'change' },
            ],
            num: [
                {
                    required: true, message: i18n.t("create.numRule", { 0: this.data.maxNum }), min: 1,
                    max: this.data.maxNum, trigger: 'blur', type: "integer", transform(value) {
                        return Number(value);
                    }
                },
            ],
            suffix_name: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
                { min: 1, max: 20, message: i18n.t("create.nameRule"), trigger: 'blur' },
                { pattern: /^[a-zA-Z0-9_]*$/, message: i18n.t("noMinus"), trigger: 'blur' },

            ],
            ip: [
                { required: this.data.obj.mac_vlan == 1, message: i18n.t("notNull"), trigger: 'blur' },
                { pattern: /^((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})(\.((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})){3}$/, message: i18n.t("invalidIp"), trigger: 'blur' },
            ],
            subnet: [
                { pattern: /^((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})(\.((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})){3}\/([0-9]|[1-2][0-9]|3[0-2])$/, message: i18n.t("invalidSubnet"), trigger: 'blur' },
            ],
            dns_urls: [
                { required: true, message: i18n.t("notNull"), trigger: 'blur' },
                { pattern: /^(((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})(\.((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})){3})(,((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})(\.((2(5[0-5]|[0-4]\d))|[0-1]?\d{1,2})){3})*$/, message: i18n.t("invalidDnsUrls"), trigger: 'blur' },
            ],
            // 自定义机型来源可留空（留空表示由后端随机选取一个自定义机型），故不再强制必填
        };
    }

    protected renderDialog(): VNode {
        return (
            <el-form ref="formRef" props={{ model: this.data.obj }} rules={this.formRules} label-width="100px" class={s.form}>
                <div class={s.tip}>{this.$t("create.tip", { 0: this.data.maxNum })}</div>
                <CreateForm data={this.data.obj} needName={false} images={this.images} dockerRegistries={this.dockerRegistries} hasVip={this.hasVip} isBatchCreate={true} ip={this.data.hostIp.first} on={{ "vip-required": () => this.onVipRequired() }}>
                    <Row>
                        <el-form-item label={this.$t("batchCreate.num")} prop="num" style={{ "width": "100%" }}>
                            <el-input v-model={this.data.obj.num} min={1} max={this.data.maxNum} type="number" />
                        </el-form-item>
                        <el-form-item label={this.$t("batchCreate.suffixName")} prop="suffix_name" style={{ "width": "100%" }}>
                            <el-input v-model={this.data.obj.suffix_name} maxlength={20} />
                        </el-form-item>
                    </Row>
                </CreateForm>
            </el-form>
        );
    }

    // @ErrorProxy()
    // private checkS5() {
    //     if (!this.data.obj.host) throw new Error(i18n.t("checkS5.ipNotNull").toString());
    //     if (!this.data.obj.port) throw new Error(i18n.t("checkS5.portNotNull").toString());
    //     let checkS5FormData = {
    //         hostIp: this.data.hostIp[0],
    //         s5Param: this.data.obj,
    //     };
    //     this.$dialog(CheckS5Dialog).show(checkS5FormData);
    // }

    // protected override renderFooter() {
    //     return (
    //         <Row gap={10} padding={20}>
    //             <MyButton text={i18n.t("confirm.ok")} onClick={() => this.onConfirm()} type="primary" />
    //             <MyButton text={i18n.t("confirm.cancel")} onClick={() => this.close()} />
    //         </Row>
    //         // <Row class={"dialog-footer"} padding={20} mainAlign="flex-end">
    //         // {/* <MyButton text={i18n.t("checkS5.check")} onClick={() => this.checkS5()} plain /> */}

    //         // </Row>
    //     );
    // }
}
