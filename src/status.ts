import type {
  HealthCheckResult,
  LocalizedText,
  PluginActionSpec,
  PluginStatusCard,
  PluginStatusPanel,
  PluginStatusRow,
} from "@baocode/kernel-sdk";
import type { AccountSlot } from "./accounts.ts";
import type { QuotaGroup } from "./billing.ts";
import { INSTALL_CLI_ACTION, nativeInstallCommand, supportsNativeInstall } from "./install.ts";
import {
  creditChannel,
  hasResolvedCli,
  limitedFree,
  modelDisplayRows,
  type ModelOffers,
  type WorkBuddyCliEdition,
  type WorkBuddyModelInfo,
  type WorkBuddyPaths,
  type WorkBuddyProxyMode,
  type WorkBuddyRuntimeMode,
} from "./runtime.ts";

function t(en: string, zh: string): { en: string; zh: string } {
  return { en, zh };
}

function getRuntimeInstallHint(mode: WorkBuddyRuntimeMode, native: boolean): { en: string; zh: string } {
  if (mode === "desktop") {
    return t("Install WorkBuddy Desktop or set its application path below.", "请安装 WorkBuddy 桌面端，或在下方设置应用路径。");
  }
  if (!native) return t("See the official installation guide or specify an existing CLI path.", "请查看官方安装指南，或指定已安装的 CLI 路径。");
  return t(
    "Install the official standalone CLI without Node.js, or set the path to an existing installation.",
    "可直接安装官方独立 CLI，无需 Node.js。已安装的话，在设置里指定路径即可。",
  );
}

const OPEN_APP_ACTION: PluginActionSpec = {
  id: "open-app",
  label: t("Open WorkBuddy", "打开 WorkBuddy"),
};

const SIGN_OUT_ACTION: PluginActionSpec = {
  id: "sign-out",
  label: t("Sign out", "退出登录"),
  style: "danger",
  confirm: t(
    "Sign out and remove this browser account from the plugin? Your desktop and terminal logins are separate.",
    "确定退出并从插件中移除当前浏览器账号？桌面端和终端的登录不受影响。",
  ),
};

const DOCS_ACTION: PluginActionSpec = {
  id: "open-docs",
  label: t("WorkBuddy Docs", "WorkBuddy 文档"),
};

export function buildHealthResult(
  paths: WorkBuddyPaths,
  account: AccountSlot | null,
  customModels: readonly WorkBuddyModelInfo[],
  platform: NodeJS.Platform = process.platform,
  mode: WorkBuddyRuntimeMode = "auto",
  arch: string = process.arch,
): HealthCheckResult {
  if (!hasResolvedCli(paths)) {
    const missingNode = paths.backend && (paths.cliEntry || paths.cliCommand);
    const desktop = mode === "desktop" || paths.backend === "desktop";
    return {
      status: "failed",
      message: missingNode
        ? "Node.js was not found. Check the Node.js path in Plugins → WorkBuddy."
        : `No supported runtime was found on ${platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux"}.`,
      detail: getRuntimeInstallHint(desktop ? "desktop" : mode, supportsNativeInstall(platform, arch)).en,
      ...(!desktop && supportsNativeInstall(platform, arch) ? { installCommand: nativeInstallCommand(platform) } : {}),
    };
  }
  if (!account && customModels.length === 0) {
    return {
      status: "failed",
      message: "No active WorkBuddy plugin account or custom model.",
      loginHint: "Sign in once in Plugins → WorkBuddy, add an API key or configure a custom model. Desktop and terminal logins are separate.",
    };
  }

  const parts = paths.backend === "cli"
    ? [paths.cliVersion ? `Standalone CodeBuddy CLI ${paths.cliVersion}` : "Standalone CodeBuddy CLI"]
    : [paths.appVersion ? `WorkBuddy Desktop ${paths.appVersion}` : "WorkBuddy Desktop"];
  if (paths.backend === "desktop" && paths.cliVersion) parts.push(`CLI ${paths.cliVersion}`);
  if (customModels.length > 0) {
    parts.push(`${customModels.length} custom model${customModels.length > 1 ? "s" : ""} (${customModels[0]!.id})`);
  }
  return {
    status: "ready",
    version: paths.appVersion ?? paths.cliVersion ?? undefined,
    message: parts.join(" · "),
  };
}

interface CreditsView {
  remaining: number | null;
  groups: QuotaGroup[];
  expanded: boolean;
  hasDetails: boolean;
  hasOAuth: boolean;
  updatedAt?: number;
}

function creditsCard(credits: CreditsView, models: readonly WorkBuddyModelInfo[], account: AccountSlot | null, offers?: ModelOffers): PluginStatusCard {
  const { remaining, groups, expanded, hasDetails, hasOAuth, updatedAt } = credits;
  const actions: PluginActionSpec[] = [];
  if (hasOAuth) {
    actions.push({ id: "refresh-credits", label: t("Refresh all balances", "刷新全部积分"), busyLabel: t("Refreshing…", "正在刷新…") });
  }
  const rows: PluginStatusRow[] = [];
  if (remaining !== null) {
    rows.push({ label: t("Remaining", "剩余积分"), value: String(remaining) });
    if (updatedAt) {
      rows.push({ label: t("Updated", "上次更新"), value: new Date(updatedAt).toLocaleString() });
    }
  }
  const rates = modelDisplayRows(models, offers).filter(row => row.through || row.rate);
  if (hasDetails || rates.length > 0) {
    actions.push({
      id: "toggle-credits",
      label: expanded ? t("Hide details", "收起明细") : rates.length && hasDetails
        ? t("Packs and rates", "积分包与模型倍率") : rates.length ? t("Model rates", "模型倍率") : t("Credit packs", "积分包明细"),
    });
    if (expanded) {
      for (const { name, paid, through, rate } of rates) {
        rows.push({
          label: paid ? t(`${name} · ${creditChannel.en}`, `${name} · ${creditChannel.zh}`) : name,
          value: through ? t(`${limitedFree.en} (through ${through})`, `${limitedFree.zh}（截至 ${through}）`) : rate,
        });
      }
    }
  }
  const subtitle = account?.kind === "apiKey"
    ? t("Credits and check-in are available for browser accounts only.", "仅浏览器登录的账号支持积分查询和签到。")
    : remaining === null ? t("Refresh to load the balance for this account.", "刷新后查看当前账号的剩余积分。")
      : groups.length === 0 ? t("No active credit packs.", "当前没有有效积分包。") : undefined;
  return {
    id: "credits",
    title: t("Credits", "积分"),
    subtitle,
    quotaGroups: expanded ? groups : groups.slice(0, 1),
    rows,
    actions,
  };
}

export function buildStatusPanel(params: {
  paths: WorkBuddyPaths;
  account: AccountSlot | null;
  models: readonly WorkBuddyModelInfo[];
  offers?: ModelOffers;
  updatesExpanded?: boolean;
  defaultModel: string | null;
  credits?: CreditsView;
  checkin?: PluginStatusCard | null;
  byok?: PluginStatusCard;
  platform?: NodeJS.Platform;
  arch?: string;
  mode?: WorkBuddyRuntimeMode;
  cliEdition?: WorkBuddyCliEdition;
  network?: {
    proxyMode: WorkBuddyProxyMode;
    hostProxyUrl: string | null;
    envProxyUrl?: string | null;
  };
}): PluginStatusPanel {
  const {
    paths, account, models, defaultModel, credits, checkin, byok,
    platform = process.platform, mode = "auto", cliEdition = "domestic", network,
  } = params;
  const customModels = models.filter((m) => m.isCustom);
  const canOpenApp = platform === "darwin"
    ? paths.appPath?.toLowerCase().endsWith(".app")
    : Boolean(paths.appExecutable);
  const backend = paths.backend ?? (mode === "auto" ? null : mode);
  const runtimeLabel = backend === "cli" ? t("Standalone CodeBuddy CLI", "独立 CodeBuddy CLI")
    : backend === "desktop" ? t("WorkBuddy Desktop", "WorkBuddy 桌面端")
    : t("Auto (desktop first)", "自动（桌面端优先）");
  const binary = paths.backend === "cli" ? paths.cliCommand : paths.cliEntry;
  const version = paths.appVersion ?? paths.cliVersion;
  const runtimeRows: PluginStatusRow[] = [
    { label: t("Runtime mode", "运行模式"), value: runtimeLabel },
    ...(backend === "cli"
      ? [{
          label: t("CLI edition", "CLI 站点"),
          value: cliEdition === "international"
            ? t("International (codebuddy.ai)", "国际版（codebuddy.ai）")
            : t("China (Domestic · codebuddy.cn)", "国内版（codebuddy.cn）"),
        }]
      : []),
    {
      label: backend === "cli" ? t("CLI path", "CLI 路径") : t("Install path", "安装路径"),
      value: paths.backend === "desktop" ? paths.appPath ?? binary : binary,
      monospace: true,
    },
    { label: t("Model directory", "模型目录"), value: paths.configDir, monospace: true },
  ];
  const runtimeActions = [...(canOpenApp ? [OPEN_APP_ACTION] : []), DOCS_ACTION];
  if (!hasResolvedCli(paths)) {
    const platformName = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux";
    const desktop = mode === "desktop" || paths.backend === "desktop";
    const canInstall = !desktop && supportsNativeInstall(platform, params.arch ?? process.arch);
    return {
      setupStage: "needsInstall",
      setupMessage: binary
        ? t("Node.js was not found for the selected runtime.", "未找到当前运行模式所需的 Node.js。")
        : t(`No supported runtime was found on ${platformName}.`, `未在当前 ${platformName} 设备发现可用的运行环境。`),
      version,
      account: null,
      cards: [{
        id: "runtime",
        title: t("Local Runtime", "本地运行环境"),
        badge: { label: binary ? t("Node Missing", "缺少 Node") : t("Missing", "未找到"), tone: "error" },
        banner: {
          tone: "error",
          message: binary && desktop
            ? t("Launch WorkBuddy Desktop once or set the Node.js path below.", "请先启动一次 WorkBuddy 桌面端，或在下方设置 Node.js 路径。")
            : getRuntimeInstallHint(mode, canInstall),
        },
        rows: runtimeRows,
        actions: desktop ? runtimeActions : [
          ...(canInstall ? [INSTALL_CLI_ACTION] : []),
          { id: "open-cli-docs", label: t("Installation guide", "官方安装指南") },
        ],
      }],
    };
  }

  runtimeActions.push({
    id: "toggle-updates",
    label: params.updatesExpanded ? t("Hide updates", "收起更新") : t("What's new", "本次更新"),
  });
  const ready = Boolean(account) || customModels.length > 0;
  const versionSummary = [
    paths.appVersion ? `App ${paths.appVersion}` : null,
    paths.cliVersion ? `CLI ${paths.cliVersion}` : null,
  ].filter(Boolean).join(" · ");
  if (versionSummary) runtimeRows.push({ label: t("Version", "版本"), value: versionSummary, monospace: true });
  if (paths.nodePath) runtimeRows.push({ label: t("Node.js", "Node.js"), value: paths.nodePath, monospace: true });
  if (network) {
    const { proxyMode, hostProxyUrl, envProxyUrl = null } = network;
    const followRule = (withExceptions: boolean): LocalizedText => {
      const enSuffix = withExceptions ? ", keeping local/bypass rules" : "";
      const zhSuffix = withExceptions ? "，保留本机与已有直连例外" : "";
      if (hostProxyUrl) {
        return t(
          `Follow BaoCode (${hostProxyUrl}${enSuffix})`,
          `跟随 BaoCode（${hostProxyUrl}${zhSuffix}）`,
        );
      }
      if (envProxyUrl) {
        return t(
          `Use environment proxy (${envProxyUrl}${enSuffix})`,
          `使用环境代理（${envProxyUrl}${zhSuffix}）`,
        );
      }
      return t(
        withExceptions ? "No proxy configured (keeping local/bypass rules)" : "No proxy configured",
        withExceptions ? "未配置代理（保留本机与已有直连例外）" : "未配置代理",
      );
    };
    if (proxyMode === "system") {
      runtimeRows.push(
        {
          label: t("Network mode", "网络模式"),
          value: t("Do not use BaoCode proxy", "不使用 BaoCode 代理"),
        },
        {
          label: t("Official domestic", "官方国内服务"),
          value: t("Credits & check-in direct", "积分与签到直连"),
        },
        {
          label: t("Other services", "其他服务"),
          value: t("Handled by WorkBuddy", "由 WorkBuddy 自行处理"),
        },
      );
    } else if (proxyMode === "follow") {
      runtimeRows.push(
        {
          label: t("Network mode", "网络模式"),
          value: t("Follow BaoCode", "跟随 BaoCode"),
        },
        { label: t("Official domestic", "官方国内服务"), value: followRule(false) },
        { label: t("Other services", "其他服务"), value: followRule(true) },
      );
    } else {
      runtimeRows.push(
        {
          label: t("Network mode", "网络模式"),
          value: t("Smart routing (Recommended)", "智能分流（推荐）"),
        },
        {
          label: t("Official domestic", "官方国内服务"),
          value: t("Direct (incl. credits & check-in)", "直连（含积分和签到）"),
        },
        {
          label: t("Other services", "其他服务"),
          value: followRule(true),
        },
      );
    }
  }

  if (params.updatesExpanded) {
    runtimeRows.push(
      {
        label: t("New features", "新增功能"),
        value: t(
          "• Smart proxy routing for domestic services\n• Model rates and limited-time free offers\n• Models under “Use Credits Directly” cost credits even if you have free quota left\n• Auto-compaction follows the selected context size",
          "• 智能代理分流，国内官方服务可直连\n• 模型列表显示倍率和限时免费活动\n• 选择「直接消耗积分」组的模型，即使还有限免额度也会扣积分\n• 自动压缩跟随所选上下文档位调整",
        ),
      },
      {
        label: t("Bug fixes", "问题修复"),
        value: t(
          "• Balance refresh and check-in timeouts\n• Incorrect context usage\n• Models incorrectly marked as free",
          "• 积分刷新和签到超时\n• 上下文用量显示错误\n• 部分模型被误标为免费",
        ),
      },
    );
  }
  const cards: PluginStatusCard[] = [{
    id: "models-account",
    title: t("Models & Account", "模型与账号"),
    badge: ready
      ? { label: t("Ready", "就绪"), tone: "success" }
      : { label: t("Sign in needed", "需要登录"), tone: "warning" },
    subtitle: account?.kind === "apiKey"
      ? t("API key stored in the system keychain.", "API Key 由系统密钥链保管。")
      : t("Browser accounts are separate from your desktop and terminal logins.", "浏览器账号独立保存，不共用桌面端或终端的登录。"),
    rows: [
      {
        label: t("Account", "当前账号"),
        value: account?.label ?? (ready ? t("Custom models only", "仅自定义模型") : t("Not signed in", "未登录")),
      },
      { label: t("Default model", "默认模型"), value: defaultModel ?? t("Auto", "自动"), monospace: Boolean(defaultModel) },
      {
        label: t("Available models", "可用模型"),
        value: t(`${models.length} total (${customModels.length} custom)`, `共 ${models.length} 个（含 ${customModels.length} 个自定义模型）`),
      },
    ],
    actions: [
      {
        id: "sign-in",
        label: t("Sign in with browser", "浏览器登录"),
        style: account ? "default" : "primary",
        busyLabel: t("Signing in…", "正在登录…"),
      },
      { id: "add-api-key", label: t("Add API key", "添加 API Key") },
      { id: "refresh-models", label: t("Refresh models", "刷新模型"), busyLabel: t("Refreshing…", "正在刷新…") },
      ...(account?.kind === "oauth" ? [SIGN_OUT_ACTION] : []),
    ],
  }];
  if (account && credits) cards.push(creditsCard(credits, models, account, params.offers));
  if (checkin) cards.push(checkin);
  if (byok) cards.push(byok);
  cards.push({ id: "runtime", title: t("Local Runtime", "本地运行环境"), rows: runtimeRows, actions: runtimeActions });

  return {
    setupStage: ready ? "ready" : "needsSignIn",
    setupMessage: ready ? undefined : t(
      "Sign in with your browser, add an API key or set up a custom model.",
      "请用浏览器登录、添加 API Key 或配置自定义模型。",
    ),
    version,
    account: account?.label ?? null,
    cards,
  };
}
