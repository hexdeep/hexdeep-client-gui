import { animate } from 'animejs';
import Vue from "vue";
import { Component, Ref, Watch } from "vue-property-decorator";
import { EditPassDialog } from "./edit_pass";
import s from './nav.module.less';
import { Config } from '@/common/Config';
import { gatewayDocsUrl, gatewayState, isGatewayMode } from '@/common/gateway';
import { GatewayManageDialog } from '@/pages/gateway/gateway_connect';

@Component
export default class Nav extends Vue {
    @Ref() private animationBgRef!: HTMLDivElement;
    @Ref() private animationBgRef2!: HTMLDivElement;

    private menus: NavData[] = [
        {
            label: 'nav.vms',
            path: '/vm',
            icon: 'icon-a-xunijibeifen2'
        },
        {
            label: 'nav.instances',
            path: '/instance',
            icon: 'icon-a-shebeibeifen2'
        },
        // {
        //     label: 'machines',
        //     path: '/machine',
        //     icon: 'icon-kongxianxuniji'
        // },
        {
            label: 'nav.orders',
            path: '/order',
            icon: 'icon-dingdan'
        },
    ];

    private onCommand(cmd: string) {
        switch (cmd) {
            case 'to_home':
                window.open("https://www.hexdeep.com", '_blank');
                break;
            case 'edit_pass':
                this.$dialog(EditPassDialog).show();
                break;
            case 'logout':
                // this.$router.replace({ name: "login" });
                break;
        }
    }

    protected mounted() {
        const activeLink = document.querySelector(`.${s.menu}.router-link-exact-active`) as HTMLElement;
        if (activeLink) {
            const rect = activeLink.getBoundingClientRect();
            this.animationBgRef.style.width = `${rect.width}px`;
            this.animationBgRef.style.transform = `translateX(${activeLink.offsetLeft - 20}px)`;
            this.animationBgRef.style.opacity = "0";
            this.animationBgRef2.style.width = `${rect.width}px`;
            this.animationBgRef2.style.transform = `translateX(${activeLink.offsetLeft - 20}px)`;
        }
    }

    @Watch('$route')
    protected activeChange() {
        setTimeout(() => {
            const activeLink = document.querySelector(`.${s.menu}.router-link-exact-active`) as HTMLElement;
            if (activeLink) {
                animate(this.animationBgRef2, {
                    transform: `translateX(${activeLink.offsetLeft - 20}px)`, width: `${activeLink.offsetWidth}px`,
                    easing: 'easeOutQuad',
                    duration: 300,
                });
            }
        }, 10);
    }

    private onMouseenter(e: MouseEvent) {
        const target = e.target as HTMLElement;
        animate(this.animationBgRef, {
            transform: `translateX(${target.offsetLeft - 20}px)`, width: `${target.offsetWidth}px`,
            opacity: 1,
            easing: 'easeOutQuad',
            duration: 300,
        });
    }

    private onMouseleave(e: MouseEvent) {
        const activeLink = document.querySelector(`.${s.menu}.router-link-exact-active`) as HTMLElement;
        animate(this.animationBgRef, {
            transform: `translateX(${activeLink.offsetLeft - 20}px)`, width: `${activeLink.offsetWidth}px`,
            opacity: 0,
            easing: 'easeOutQuad',
            duration: 300,
        });
    }

    private selectLang(lang: string) {
        this.$i18n.locale = lang;
        this.activeChange();
        localStorage.setItem('lang', lang);
        location.reload();
    }

    protected onClick(e: any, data: NavData) {
        if (data.path.startsWith("http")) {
            window.open(data.path, '_blank');
            e.stopPropagation();
        }
    }

    private async openGatewayManager() {
        await this.$dialog(GatewayManageDialog).show();
    }

    private get apiDocHref(): string {
        return isGatewayMode() ? (gatewayDocsUrl() || "#") : `http://${Config.host}/api`;
    }

    private get gatewayEnabled(): boolean {
        return isGatewayMode();
    }

    private get gatewayLabel(): string {
        const count = gatewayState.connections.length;
        if (count === 0) return "未接入网关";
        if (count === 1) return gatewayState.connections[0].address;
        return `${count} 台网关设备`;
    }

    protected render() {
        return (
            <div class={s.header}>
                <div class={s.top}>
                    <div class={s.title}>HEXDEEP</div>
                    <div class={s.menuBox}>
                        <div ref="animationBgRef" class={s.animationBg} style={{ filter: "blur(5px)", }} />
                        <div ref="animationBgRef2" class={s.animationBg} />
                        {this.menus.map(menu => (
                            <router-link nativeOnClick={(e) => this.onClick(e, menu)} nativeOnMouseenter={this.onMouseenter} target={menu.blank ? "_blank" : "_self"} nativeOnMouseleave={this.onMouseleave} draggable={false} exact to={menu.path} class={s.menu} >
                                <i class={`iconfont ${menu.icon}`} />
                                <span>{this.$t(menu.label)}</span>
                            </router-link>
                        ))}
                        <a href={this.apiDocHref} onMouseenter={this.onMouseenter} target="_blank" onMouseleave={this.onMouseleave} draggable={false} class={s.menu} >
                            <i class={`iconfont icon-shiyongwendang`} />
                            <span>{this.$t("nav.apiDoc")}</span>
                        </a>
                        <a href={`https://github.com/hexdeep`} onMouseenter={this.onMouseenter} target="_blank" onMouseleave={this.onMouseleave} draggable={false} class={s.menu} >
                            <i class={`iconfont icon-github-fill`} />
                            <span>{this.$t("nav.openSource")}</span>
                        </a>
                        <a href="https://shop.hexdeep.com" onMouseenter={this.onMouseenter} target="_blank" onMouseleave={this.onMouseleave} draggable={false} class={s.menu} >
                            <i class="el-icon-shopping-cart-2" />
                            <span>{this.$t("nav.shop")}</span>
                        </a>
                    </div>
                    {this.gatewayEnabled && (
                        <el-button
                            size="mini"
                            type="primary"
                            plain
                            icon="el-icon-key"
                            style={{ marginRight: "12px" }}
                            onClick={() => this.openGatewayManager()}
                        >
                            {this.gatewayLabel}
                        </el-button>
                    )}
                    <el-dropdown onCommand={this.selectLang}>
                        <div class={s.tools}>
                            <i class="iconfont icon-fanyi-01" style={{ fontSize: "25px" }} />
                        </div>
                        <el-dropdown-menu slot="dropdown">
                            <el-dropdown-item command="zh">中文</el-dropdown-item>
                            <el-dropdown-item command="en">English</el-dropdown-item>
                        </el-dropdown-menu>
                    </el-dropdown>
                    <el-dropdown onCommand={this.onCommand}>
                        <div class={s.tools}>
                            <div class={s.avatar}><i class="iconfont icon-a-weibiaoti-1_huaban1fuben7" /></div>
                            <div>Admin</div>
                        </div>
                        <el-dropdown-menu slot="dropdown">
                            {/* <el-dropdown-item command="to_home">{this.$t("officialWebsite")}</el-dropdown-item> */}
                            {/* <el-dropdown-item command="edit_pass" divided>{this.$t("changePassword")}</el-dropdown-item>
                            <el-dropdown-item command="logout">{this.$t("logout")}</el-dropdown-item> */}
                        </el-dropdown-menu>
                    </el-dropdown>
                    <a href="https://www.hexdeep.com" target="_blank" style={{ fontSize: "14px", marginLeft: "10px", color: "inherit", textDecoration: "none" }}>
                        {this.$t("officialWebsite")}
                    </a>
                </div>
            </div>
        );
    }
}

interface NavData {
    label: string;
    path: string;
    icon: string;
    blank?: boolean;
}
