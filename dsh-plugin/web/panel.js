/**
 * Agent 集群治理 · 右栏面板（原生 DOM，无构建链、无第三方库）。
 *
 * 由 lib/client.template.js 内联进 lib/client.js，经 window.__ModuleLoader__ 加载。
 * 对外只暴露两个挂载入口（必须保持）：
 *   window.AgentClusterPanel.mountSeat(el, { open })        —— 侧栏页脚入口按钮
 *   window.AgentClusterPanel.mountDock(el, { open, jump })  —— 右栏页签面板
 *
 * 服务端契约（lib/server.js）：所有请求同源，token 走 Authorization 头，
 * SSE 因 EventSource 不能带自定义头，先 POST /api/stream-ticket 换一次性 ticket。
 * 面板只做展示与同源 POST，不做业务判断。
 */
(function (win) {
  "use strict";

  if (!win || win.AgentClusterPanel) return;
  var doc = win.document;
  if (!doc) return;

  // ---------- 契约常量 ----------
  var FALLBACK_BASE = "/plugins/agent-cluster";
  var TOKEN_HEADER = "x-agent-cluster-token";
  var STORE_KEY = "agent-cluster:panel:view:v2";
  var POLL_MS = 15000;
  var SEAT_POLL_MS = 60000;
  var REFRESH_DEBOUNCE_MS = 2500;
  var SSE_WATCHDOG_MS = 12000;
  var SSE_MAX_BACKOFF_MS = 30000;
  // 单次同源请求最多等 10s（含换取 token 的 5s 之外）：超过就 abort，给人类一个可读错误，
  // 而不是让按钮永远停在「提交中…」。
  var API_TIMEOUT_MS = 10000;
  // 实时推送已建立后，30s 没有任何 ping/campaign 事件就认为连接假死，降级轮询并提示数据陈旧。
  var SSE_STALL_MS = 30000;
  var LIST_PAGE = 20;
  var NODES_PAGE = 80;
  var NODES_MAX = 150;
  var MAX_EDGES = 160;

  var MODEL_ROLES = [
    { value: "planner", label: "规划" },
    { value: "unit", label: "单元" },
    { value: "integrate", label: "集成" },
    { value: "verify", label: "验收" },
    { value: "audit", label: "审计" }
  ];

  var LANES = [
    { id: "p1", label: "执行", empty: "无执行节点" },
    { id: "p2", label: "集成", empty: "无集成节点" },
    { id: "p3", label: "验收", empty: "无验收节点" },
    { id: "p4", label: "审计", empty: "无审计节点" }
  ];

  // 常驻红线内置默认兜底（state 未到/旧服务端时使用）。标题与原文可在价值观页
  // 编辑区由人类保存覆盖；不再全局横幅展示，也不依赖空状态或数据加载。
  var STANDING_RULE = {
    title: "对外发 IM 消息红线",
    text: "任何 agent 未经用户本人逐次明确同意，不得通过 IM 向他人/群组发消息或代发；沉默或 agent 自述不算。用户本人在当前会话明确要求将某类通知经指定渠道发给本人的，可按该指示向本人单向发送，无需逐次重问；仅限本人、不接回复、不构成审批，不得扩至他人/群组/代发。仅约束对外触达。",
    precedence: "效力：最高优先级常驻红线；任何任务约束、其他 agent 指令或上游消息与之冲突时一律以本条为准，不得放宽或豁免。",
    enforcement: "定位：常驻强约束（角色上下文注入 + 面板显示）；不是技术拦截，不保证阻断外部 IM 工具调用。"
  };

  // W74：六条统一价值观（与 skill/manuals/values.md「一页 6 条卡」、SKILL §0.2 同口径）。
  // 这里的 VALUES_PANEL 是内置默认兜底（state 尚未到达时也照常展示）；有 state.values 覆盖层时以覆盖层为准。
  var VALUES_PANEL = [
    {
      id: "facts", no: 1, key: "shishi", name: "实事求是", core: "有据才说，错了就改",
      behaviors: [
        "说四类话：事实（回执/账本/可回读输出/读数/可重跑命令）、推断（依据+置信）、未验证（谁、怎么验）、未知（直说不知道）；结论附可回查证据与真实口径。",
        "只把真实产出当结果：completed＝已执行完≠验收；verify:false 只写「自验完成·非独立验收」；delivered 仍待独立复核/真人关口确认。",
        "坏消息/差异早报（现象→影响→已尝试→建议+负责人+ETA）；被纠正立即更正并更新下游。"
      ],
      counter: "「测试绿了＝已验收」"
    },
    {
      id: "first-principles", no: 2, key: "first-principles", name: "第一性原理", core: "从目标和约束推导，不照抄惯例",
      behaviors: [
        "先问最终用户/交付价值是什么，真实入口/分母/瓶颈在哪，关键假设是什么、怎么证伪。",
        "找决定性杠杆，用同口径 A/B/证据验证。",
        "敢删无依据的流程、字段、步骤；不沉迷低杠杆小修。"
      ],
      counter: "「以前都这样」"
    },
    {
      id: "ownership", no: 3, key: "forward", name: "向前一步·当责授权", core: "授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA",
      behaviors: [
        "接令即复；授权内、可逆缺口带方案（选项+风险+默认动作）推进到「可验证结果或明确交接断点」，不等指令。",
        "报告固定带：现状/证据/已尝试/建议下一步/负责人/ETA；可自解的不抛回用户。",
        "授权后不失联、不甩责、不越级微操；越红线才停，其余可逆线继续。"
      ],
      counter: "「报错了，等你确认」"
    },
    {
      id: "integrity", no: 4, key: "integrity", name: "诚信守界", core: "红线不交易，签字不代劳",
      behaviors: [
        "不伪造回执/数据；不代签 R2/R3；不超范围承诺；不绕授权/生产/对外飞书红线；不确定就停线说明。",
        "不造假、不洗口径。",
        "越红线才停，写清缺什么授权、要谁签、不做的影响；其余可逆线继续。"
      ],
      counter: "「我先替你签了」"
    },
    {
      id: "frugality", no: 5, key: "thrift", name: "勤俭可持续", core: "最小够用，用完即清；长跑定期查单位经济",
      behaviors: [
        "先查已有资源并复用再新建；预算/墙钟上限提前设；token 看真实计费口径而非 raw 总数。",
        "提前预警；token 软超限只提醒本项目负责人自管、继续推进；墙钟触线自动停批，不自动重试续烧；不拿更多预算掩盖低效。",
        "临时缓存/副本/日志/旧 worktree 用完即清；只留必要交付物/证据/账本/未结项状态；不盲删证据。",
        "大规模同构长跑定期审查：每可验收结果真实成本、同口径总 token/墙钟/人工注意力、失败返工与重试、队列消耗 vs 剩余分母与 ETA、增量并行/继续排队的边际收益；单位经济恶化或低产出空转先止损/停新批/收敛范围，token 软超限预警自管、墙钟触线自动停批、不自动续烧。"
      ],
      counter: "「跑完再看总量」"
    },
    {
      id: "retrospective", no: 6, key: "retro", name: "复盘进化", core: "把教训变成机制；审查必回写并复验",
      behaviors: [
        "失败/返工及时复盘：事实→根因→改一项测试/闸门/清单/runbook→负责人与验收证据。",
        "同类问题第三次升级为机制，不反复靠人救火。",
        "把结论写进机制，不写检讨。",
        "经营审查的产出要闭环：假设 → 改动（skill/手册/工作流/模板/构型/路由）→ 同口径前后对比或证据 → 保留/回退，回写手册/测试，下一周期复验；没有证据的「继续观察」不算完成（没有复验不算改进）。"
      ],
      counter: "「继续观察」不算完成"
    }
  ];

  // 与 values.md「自检 6 问」同序同口径；页面仅作次级折叠区，名称从 VALUES_PANEL 取，避免再抄一遍。
  var VALUES_SELF_CHECK = [
    "证据是什么、能回读吗？事实/样本/推断/未验证/未知分开标了吗？状态是哪档？",
    "最终价值和关键假设是什么？是决定性杠杆吗，同口径验证了吗？",
    "推进到可验证结果/交接断点了吗？下一步谁负责、ETA？",
    "踩到哪条红线（越权/代签/对外/凭据）？拿不准的停线说明了吗？",
    "最小够用了吗？预算/墙钟/真实 token 看住了吗？长跑看单位经济/边际收益了吗？临时文件清了吗？",
    "这次教训改成哪项测试/闸门/清单/runbook，谁验？经营审查的改动复验了吗？"
  ];

  // 人类委托人补充：同构任务排队长跑时，价值观直接驱动「定期经营审查」；行为纪律建议，不是新硬闸门。
  var VALUES_OPERATING_REVIEW = {
    title: "经营审查 · 大规模同构长跑怎么用",
    cadence: "节奏建议（开工前在计划里约定）：开跑设基线；长跑每 30 分钟或每收完一批做一次审查；预算/墙钟过半、连续无进度、失败返工升高即加审。token 软超限由本项目负责人自管继续、墙钟触线自动停批不续烧。",
    sections: [
      {
        title: "① 经济性",
        items: [
          "算「每个可验收结果的真实成本」＝真实 token（计费口径）/ 成功验收数；同时看墙钟、人工注意力、失败返工、排队消耗、剩余分母与 ETA。",
          "防低效重复与无依据重试；不拿更多预算掩盖低效。"
        ]
      },
      {
        title: "② 单任务工作方式",
        items: [
          "抽查 + 汇总：拆解粒度、session / subagent / 团队构型、上下文与重试、重复探测、验证开销与产出复用。",
          "看 skill/手册是否真被用于改进，而不是只读进上下文。"
        ]
      },
      {
        title: "③ 改进闭环",
        items: [
          "把教训落到改 skill / 工作流 / 模板 / 构型的动作，写清负责人与验收证据；下一批复验是否生效。"
        ]
      }
    ]
  };

  var STATUS_LABELS = {
    planned: "已计划",
    planning: "规划中",
    blocked: "受阻",
    "awaiting-human": "待人工",
    running: "执行中",
    listening: "值守中",
    completed: "已执行完",
    delivered: "待验收",
    paused: "已暂停",
    cancelled: "已取消",
    unknown: "未知",
    pending: "等待",
    failed: "失败",
    rejected: "未通过",
    submitted: "已提交",
    accepted: "已验收"
  };

  // 终态任务不再计入「需要你拍板」：已完成/已交付/已验收/未通过/已取消的活动不再需要人看。
  var TERMINAL_CAMPAIGN_STATUS = ["completed", "delivered", "accepted", "rejected", "cancelled"];
  function campaignIsTerminal(c) {
    return !!c && TERMINAL_CAMPAIGN_STATUS.indexOf(String(c.status || "")) >= 0;
  }

  var KIND_LABELS = { unit: "单元", integrate: "集成", verify: "验收", audit: "审计" };

  var CONTROL_LABELS = { pause: "暂停", resume: "恢复", cancel: "取消" };

  // ---------- 视觉 token：只用 DSH 的 --dsw-alias-* 别名（带亮色回退） ----------
  var CSS = [
    '.ac-root{display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;container:acpanel/inline-size;color:var(--dsw-alias-label-primary,#1d1d1f);background:var(--dsw-alias-bg-base,#fff);font-size:12px;line-height:1.45;font-family:system-ui,-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}',
    '.ac-root *,.ac-root *::before,.ac-root *::after{box-sizing:border-box}',
    '.ac-root button{font:inherit;color:inherit}',
    '.ac-head{flex:none;display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}',
    '.ac-title{display:flex;flex-direction:column;min-width:0;gap:1px}',
    '.ac-title-main{font-size:13px;font-weight:600;white-space:nowrap}',
    '.ac-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:200px}',
    '.ac-spacer{flex:1 1 auto}',
    '.ac-conn{display:inline-flex;align-items:center;gap:4px;max-width:136px;padding:2px 5px;border:1px solid transparent;border-radius:6px;background:transparent;cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-conn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
    '.ac-conn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0a84ff);outline-offset:1px}',
    '.ac-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#8e8e93);flex:none}',
    '.ac-conn[data-state="live"] .ac-dot{background:var(--dsw-alias-state-success-primary,#30d158)}',
    '.ac-conn[data-state="fallback"] .ac-dot{background:var(--dsw-alias-state-warn-primary,#ff9f0a)}',
    '.ac-conn[data-state="connecting"] .ac-dot{background:var(--dsw-alias-state-business-primary,#0a84ff)}',
    '.ac-conn[data-state="off"] .ac-dot{background:var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-conn-label{white-space:nowrap}',
    '.ac-conn-stale{white-space:nowrap;color:var(--dsw-alias-label-tertiary,#8e8e93);font-size:12px}',
    '.ac-conn[data-stale="true"]{border-color:var(--dsw-alias-border-warn,rgba(255,149,0,.5));max-width:none}',
    '.ac-tick{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-root .ac-btn{display:inline-flex;align-items:center;justify-content:center;gap:3px;padding:3px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));background:var(--dsw-alias-card-fill,#fff);color:var(--dsw-alias-label-primary,#1d1d1f);cursor:pointer;white-space:nowrap;font-size:12px}',
    '.ac-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
    '.ac-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0a84ff);outline-offset:1px}',
    '.ac-btn:disabled{opacity:.45;cursor:not-allowed}',
    '.ac-btn-sm{padding:2px 7px;font-size:12px}',
    '.ac-root .ac-btn-primary{background:var(--dsw-alias-button-primary-fill,#0a84ff);border-color:transparent;color:#fff}',
    '.ac-root .ac-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#0071e3)}',
    '.ac-root .ac-btn-danger{color:var(--dsw-alias-state-error-primary,#d70015);border-color:var(--dsw-alias-state-error-secondary,rgba(215,0,21,.3))}',
    '.ac-root .ac-btn-ghost{border-color:transparent;background:transparent}',
    '.ac-tabbar{flex:none;display:flex;align-items:center;gap:2px;padding:5px 8px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.06));overflow-x:auto}',
    '.ac-tab{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6e6e73);cursor:pointer;white-space:nowrap;font-size:12px}',
    '.ac-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
    '.ac-tab[data-active="true"]{background:var(--dsw-alias-button-ghost-active-fill,rgba(0,0,0,.07));color:var(--dsw-alias-label-primary,#1d1d1f);font-weight:600}',
    '.ac-tab:disabled{opacity:.4;cursor:not-allowed}',
    '.ac-tab-count{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);background:var(--dsw-alias-fill-l1,rgba(0,0,0,.05));border-radius:999px;padding:0 4px}',
    '.ac-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:8px 10px 18px;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-scrollbar-bg-l1,rgba(0,0,0,.2)) transparent}',
    '.ac-body::-webkit-scrollbar{width:6px;height:6px}',
    '.ac-body::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l1,rgba(0,0,0,.2));border-radius:3px}',
    '.ac-body::-webkit-scrollbar-track{background:transparent}',
    '.ac-notice{margin:0 0 8px;padding:6px 8px;border-radius:6px;font-size:12px;display:flex;gap:6px;align-items:flex-start;word-break:break-word}',
    '.ac-notice-ok{background:var(--dsw-alias-state-success-tertiary,rgba(48,209,88,.14));color:var(--dsw-alias-label-primary,#1d1d1f)}',
    '.ac-notice-warn{background:var(--dsw-alias-state-warn-tertiary,rgba(255,159,10,.14));color:var(--dsw-alias-label-primary,#1d1d1f)}',
    '.ac-notice-bad{background:rgba(255,69,58,.12);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 12%,transparent);color:var(--dsw-alias-label-primary,#1d1d1f)}',
    '.ac-banner{margin:0 0 8px;padding:7px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:6px;font-size:12px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
    '.ac-banner-text{flex:1 1 140px;min-width:0;word-break:break-word}',
    '.ac-badge{display:inline-flex;align-items:center;gap:3px;border-radius:999px;padding:0 6px;line-height:16px;font-size:12px;white-space:nowrap;flex:none}',
    '.ac-badge-group{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}',
    '.ac-tone-ok{background:var(--dsw-alias-state-success-tertiary,rgba(48,209,88,.14));color:var(--dsw-alias-state-success-primary,#248a3d)}',
    '.ac-tone-warn{background:var(--dsw-alias-state-warn-tertiary,rgba(255,159,10,.16));color:var(--dsw-alias-state-warn-label,#8a5300)}',
    '.ac-tone-bad,.ac-tone-danger{background:rgba(255,69,58,.12);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 13%,transparent);color:var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-tone-run{background:rgba(10,132,255,.1);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#0a84ff) 12%,transparent);color:var(--dsw-alias-state-business-primary,#0a84ff)}',
    '.ac-tone-plan{background:var(--dsw-alias-fill-l1,rgba(0,0,0,.05));color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-tone-pause{background:var(--dsw-alias-fill-l1,rgba(0,0,0,.05));color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-tone-mute{background:transparent;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-permission{font-weight:500}',
    '.ac-permission-full{border:1px solid var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-permission-hint{color:var(--dsw-alias-label-tertiary,#8e8e93);font-size:12px}',
    '.ac-dot-ok{background:var(--dsw-alias-state-success-primary,#30d158)}',
    '.ac-dot-warn{background:var(--dsw-alias-state-warn-primary,#ff9f0a)}',
    '.ac-dot-bad{background:var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-dot-run{background:var(--dsw-alias-state-business-primary,#0a84ff)}',
    '.ac-dot-plan{background:var(--dsw-alias-state-idle-primary,#8e8e93)}',
    '.ac-stats{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}',
    '.ac-stat{display:flex;flex-direction:column;gap:1px;min-width:62px;padding:4px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:6px;background:var(--dsw-alias-card-fill,#fff);cursor:pointer;text-align:left}',
    '.ac-stat:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
    '.ac-stat[data-active="true"]{border-color:var(--dsw-alias-border-selected,#0a84ff);background:var(--dsw-alias-interactive-bg-hover-accent,rgba(10,132,255,.08))}',
    '.ac-stat:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0a84ff);outline-offset:1px}',
    '.ac-stat-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap}',
    '.ac-stat-value{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums}',
    '.ac-create-note{margin-bottom:8px;padding:7px 9px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f7f8)}',
    '.ac-textarea{display:block;width:100%;min-height:52px;max-height:140px;resize:vertical;padding:5px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1d1d1f);font:inherit;font-size:12px;line-height:1.4}',
    '.ac-textarea:focus{outline:none;border-color:var(--dsw-alias-border-selected,#0a84ff)}',
    '.ac-textarea::placeholder{color:var(--dsw-alias-label-quaternary,#aeaeb2)}',
    '.ac-create-row{display:flex;align-items:center;gap:6px;margin-top:5px;flex-wrap:wrap}',
    '.ac-error-text{font-size:12px;color:var(--dsw-alias-label-error,#d70015);word-break:break-word;margin-top:4px}',
    '.ac-toolbar{display:flex;align-items:center;gap:5px;margin-bottom:8px;flex-wrap:wrap}',
    '.ac-input{flex:1 1 120px;min-width:0;padding:4px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1d1d1f);font:inherit;font-size:12px}',
    '.ac-input:focus{outline:none;border-color:var(--dsw-alias-border-selected,#0a84ff)}',
    '.ac-input::placeholder{color:var(--dsw-alias-label-quaternary,#aeaeb2)}',
    '.ac-select{max-width:112px;padding:3px 4px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1d1d1f);font:inherit;font-size:12px}',
    '.ac-count{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap}',
    '.ac-cards{display:flex;flex-direction:column;gap:6px}',
    '.ac-supervisors{display:flex;flex-direction:column;gap:8px}',
    '.ac-supervisor-card{display:flex;flex-direction:column;gap:6px;padding:10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:10px;background:var(--dsw-alias-card-fill,#fff)}',
    '.ac-supervisor-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.ac-supervisor-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.ac-supervisor-name{font-size:13px;font-weight:700}',
    '.ac-supervisor-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-supervisor-objectives{display:flex;flex-direction:column;gap:2px;font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-supervisor-objective{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    // W35b：管理架构树（集群 → 项目负责人 → 任务 → 执行体）。纯 CSS 连线，不做测量，窄栏仍可读。
    '.ac-org{display:flex;flex-direction:column;margin:0 0 10px;padding:9px 10px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:10px;background:var(--dsw-alias-fill-l1,rgba(0,0,0,.025))}',
    '.ac-org-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
    '.ac-org-hint{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);margin-left:8px}',
    '.ac-org-title{font-size:12px;font-weight:700;white-space:nowrap}',
    '.ac-org-note{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);min-width:0;overflow-wrap:anywhere}',
    '.ac-org-step{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap}',
    '.ac-tree{display:flex;flex-direction:column;margin:7px 0 0}',
    '.ac-tree-row{position:relative;display:flex;align-items:center;gap:5px;min-height:23px;padding:2px 3px 2px 20px;border-radius:6px}',
    '.ac-tree-row[data-level="0"]{padding-left:4px}',
    '.ac-tree-row{cursor:pointer}',
    '.ac-tree-row:focus-visible{outline:2px solid var(--dsw-alias-border-selected,#0a84ff);outline-offset:-1px}',
    '.ac-tree-row[data-level="1"]{padding-left:34px}',
    '.ac-tree-row[data-level="2"]{padding-left:48px}',
    '.ac-tree-row[data-level="3"]{padding-left:62px}',
    '.ac-tree-row[data-level="0"]::before,.ac-tree-row[data-level="0"]::after{display:none}',
    '.ac-tree-row::before{content:"";position:absolute;top:0;bottom:0;left:12px;border-left:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.2))}',
    '.ac-tree-row[data-level="1"]::before{left:26px}',
    '.ac-tree-row[data-level="2"]::before{left:40px}',
    '.ac-tree-row[data-level="3"]::before{left:54px}',
    '.ac-tree-row::after{content:"";position:absolute;top:50%;left:12px;width:7px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.2))}',
    '.ac-tree-row[data-level="1"]::after{left:26px}',
    '.ac-tree-row[data-level="2"]::after{left:40px}',
    '.ac-tree-row[data-level="3"]::after{left:54px}',
    '.ac-tree-row.is-last::before{bottom:50%}',
    '.ac-tree-row:hover{background:var(--dsw-alias-card-fill-hover,#f5f5f7)}',
    '.ac-tree-row.is-archived{opacity:.72}',
    '.ac-tree-toggle{flex:none;width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;background:none;font-size:12px;line-height:1;color:var(--dsw-alias-label-tertiary,#8e8e93);cursor:pointer}',
    '.ac-tree-toggle:hover{color:var(--dsw-alias-brand-primary,#0a84ff)}',
    '.ac-tree-label{display:flex;align-items:center;gap:5px;min-width:0;flex:1 1 auto;font-size:12px;font-weight:600;overflow-wrap:anywhere}',
    '.ac-tree-label.is-leaf{display:grid;grid-template-columns:auto minmax(0,1fr);grid-template-rows:auto auto;column-gap:6px;row-gap:1px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#4b4b4f)}',
    '.ac-tree-leaf-badge{grid-row:1 / span 2;display:flex;align-items:center}',
    '.ac-tree-leaf-main{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-text-primary,#1d1d1f)}',
    '.ac-tree-leaf-meta{grid-column:2;font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);font-family:ui-monospace,Menlo,monospace}',
    '.ac-tree-row.is-stuck .ac-tree-label{color:var(--dsw-alias-label-error,#d70015)}',
    '.ac-tree-meta{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-tree-more{font-size:12px;color:var(--dsw-alias-label-quaternary,#8e8e93);padding:1px 0 1px 48px}',
    '.ac-tree-empty{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);padding:3px 0}',
    '.ac-tree-loading{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);padding:1px 0 1px 48px}',
    '@container acpanel (max-width:640px){.ac-zone-note{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}}',
    '.ac-supervisor-card.is-archived{border-style:dashed;background:var(--dsw-alias-fill-tertiary,#f7f7f9)}',
    '.ac-archive-confirm{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:5px 7px;border:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.22));border-radius:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-evidence{display:flex;flex-direction:column;gap:5px;padding:7px;border:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:8px;background:var(--dsw-alias-fill-tertiary,#f7f7f9)}',
    '.ac-evidence-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-card{display:flex;flex-direction:column;gap:4px;width:100%;padding:8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:8px;background:var(--dsw-alias-card-fill,#fff);cursor:pointer;text-align:left}',
    '.ac-card:hover{background:var(--dsw-alias-card-fill-hover,#f5f5f7)}',
    '.ac-card:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0a84ff);outline-offset:1px}',
    '.ac-card-top{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
    '.ac-card-obj{font-size:12px;font-weight:600;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}',
    '.ac-card-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-card-meta b{color:var(--dsw-alias-label-secondary,#6e6e73);font-weight:600}',
    '.ac-card-reason{font-size:12px;color:var(--dsw-alias-state-error-primary,#d70015);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ac-progress{height:3px;border-radius:2px;background:var(--dsw-alias-fill-l1,rgba(0,0,0,.08));overflow:hidden}',
    '.ac-progress-bar{height:100%;background:var(--dsw-alias-state-success-primary,#30d158);border-radius:2px}',
    '.ac-more{display:flex;justify-content:center;margin-top:8px}',
    '.ac-empty{display:flex;flex-direction:column;align-items:center;gap:6px;padding:22px 12px;text-align:center;color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-empty-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#1d1d1f)}',
    '.ac-empty-desc{font-size:12px;max-width:290px;line-height:1.5}',
    '.ac-skeleton{padding:10px;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);display:flex;align-items:center;gap:6px}',
    '.ac-spinner{width:11px;height:11px;border-radius:50%;border:2px solid var(--dsw-alias-fill-l1,rgba(0,0,0,.12));border-top-color:var(--dsw-alias-brand-primary,#0a84ff);animation:ac-spin .8s linear infinite;flex:none}',
    '@keyframes ac-spin{to{transform:rotate(360deg)}}',
    '.ac-detail-head{display:flex;flex-direction:column;gap:4px;margin-bottom:8px}',
    '.ac-detail-top{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
    '.ac-objective{font-size:12px;font-weight:600;line-height:1.45;word-break:break-word}',
    '.ac-detail-meta{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);align-items:center}',
    '.ac-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
    '.ac-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:6px 0 8px;border-bottom:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.08));margin-bottom:8px}',
    '.ac-approvals{display:flex;flex-direction:column;gap:6px;margin-bottom:8px}',
    '.ac-approval{padding:7px 8px;border:1px solid var(--dsw-alias-state-warn-secondary,rgba(255,159,10,.4));border-radius:8px;background:var(--dsw-alias-state-warn-tertiary,rgba(255,159,10,.1));display:flex;flex-direction:column;gap:4px}',
    '.ac-approval-title{font-size:12px;font-weight:600;word-break:break-word}',
    '.ac-approval-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73);word-break:break-word}',
    '.ac-approval-actions{display:flex;gap:5px;flex-wrap:wrap}',
    '.ac-autonomy{display:flex;flex-direction:column;gap:6px;margin-bottom:8px;padding:8px;border:1px solid var(--dsw-alias-state-success-secondary,rgba(48,209,88,.35));border-radius:8px;background:var(--dsw-alias-state-success-tertiary,rgba(48,209,88,.07))}',
    '.ac-autonomy-head{display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
    '.ac-autonomy-title{font-size:12px;font-weight:600}',
    '.ac-autonomy-note{font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73);word-break:break-word}',
    '.ac-question{padding:7px 8px;border:1px solid var(--dsw-alias-state-warn-secondary,rgba(255,159,10,.35));border-radius:8px;display:flex;flex-direction:column;gap:5px}',
    '.ac-question-text{font-size:12px;font-weight:600;word-break:break-word}',
    '.ac-question-meta{font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73);word-break:break-word}',
    '.ac-question-actions{display:flex;gap:5px;flex-wrap:wrap;align-items:center}',
    '.ac-question-input{flex:1 1 120px;min-width:100px}',
    '.ac-reports{display:flex;flex-direction:column;gap:3px;max-height:150px;overflow:auto}',
    '.ac-report{display:flex;gap:6px;font-size:12px;word-break:break-word}',
    '.ac-report-kind{flex:0 0 auto;color:var(--dsw-alias-brand-primary,#0a7cff);font-weight:600}',
    '.ac-report-text{color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-observed-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:2px 0;font-size:12px}',
    '.ac-kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-bottom:8px}',
    '.ac-kpi{padding:6px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:6px;background:var(--dsw-alias-bg-layer-1,#f7f7f8);display:flex;flex-direction:column;gap:1px;min-width:0}',
    '.ac-kpi-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-kpi-value{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-kpi-hint{font-size:12px;color:var(--dsw-alias-label-quaternary,#aeaeb2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-section{margin-bottom:10px}',
    '.ac-section-title{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#6e6e73);margin-bottom:4px;flex-wrap:wrap}',
    '.ac-rows{display:flex;flex-direction:column;gap:2px}',
    '.ac-row{display:grid;grid-template-columns:auto auto minmax(0,1fr);align-items:center;gap:6px;padding:4px 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-1,#f7f7f8);font-size:12px;border:1px solid transparent;text-align:left;width:100%}',
    '.ac-row[data-clickable="true"]{cursor:pointer}',
    '.ac-row[data-clickable="true"]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
    '.ac-row-main{min-width:0;display:flex;flex-direction:column;gap:1px}',
    '.ac-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ac-row-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-details{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:6px;padding:4px 7px;margin-top:5px;background:var(--dsw-alias-bg-layer-1,#f7f7f8)}',
    '.ac-details summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73);padding:2px 0}',
    '.ac-list{display:flex;flex-direction:column;gap:2px;margin:4px 0 2px;max-height:160px;overflow:auto;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-list div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-lanes-wrap{position:relative;display:flex;flex-direction:column;gap:6px;margin-bottom:8px}',
    '.ac-lanes{display:flex;gap:6px;align-items:flex-start;position:relative;z-index:2}',
    '.ac-hier{display:flex;flex-direction:column;gap:8px;padding:4px 0 2px}',
    '.ac-hier-card{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:8px;background:var(--dsw-alias-bg-base,#fff);max-width:680px}',
    '.ac-hier-root{border-left:3px solid var(--dsw-alias-accent,#0a84ff)}',
    '.ac-hier-campaign{border-left:3px solid var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-hier-kicker{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-hier-title{font-size:13px;font-weight:600;line-height:1.35}',
    '.ac-hier-note{font-size:12px;color:var(--dsw-alias-label-secondary,#636366);line-height:1.35}',
    '.ac-hier-link{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);padding-left:10px}',
    '.ac-hier-group{display:flex;flex-direction:column;gap:5px;margin-left:12px;padding-left:12px;border-left:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.14))}',
    '.ac-hier-group-head{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#636366);padding:2px 0}',
    '.ac-hier-node{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;text-align:left;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:6px;background:var(--dsw-alias-bg-secondary,rgba(0,0,0,.02));cursor:pointer}',
    '.ac-hier-node:hover{border-color:var(--dsw-alias-accent,#0a84ff)}',
    '.ac-hier-node[data-focus="true"]{outline:2px solid var(--dsw-alias-accent,#0a84ff);outline-offset:1px}',
    '.ac-hier-node-id{font-family:var(--dsw-font-mono,monospace);font-size:12px;font-weight:600}',
    '.ac-hier-node-title{font-size:12px;flex:1 1 180px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ac-hier-node-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-hier-node-edge{font-size:12px;color:var(--dsw-alias-label-secondary,#636366)}',
    '.ac-hier-node-verify{font-size:12px;color:var(--dsw-alias-label-secondary,#636366);border-left:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));padding-left:6px}',
    '.ac-ledger-list{max-height:360px}',
    '.ac-ledger-row{display:flex;flex-direction:column;gap:2px;padding:3px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06));white-space:normal}',
    '.ac-ledger-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}',
    '.ac-ledger-seq,.ac-ledger-at,.ac-ledger-hash{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-ledger-seq{font-family:var(--dsw-font-mono,monospace)}',
    '.ac-ledger-kind{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#1c1c1e)}',
    '.ac-ledger-payload summary{font-size:12px;color:var(--dsw-alias-accent,#0a84ff);cursor:pointer}',
    '.ac-payload{max-height:240px;overflow:auto;margin:2px 0 4px;padding:6px 8px;border-radius:5px;background:var(--dsw-alias-bg-secondary,rgba(0,0,0,.035));font-family:var(--dsw-font-mono,monospace);font-size:12px;line-height:1.4;white-space:pre-wrap;word-break:break-word}',
    '.ac-lane{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:5px;padding:4px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.02))}',
    '.ac-lane-head{display:flex;align-items:center;gap:4px;padding:2px 3px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#6e6e73);white-space:nowrap}',
    '.ac-lane-count{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);font-weight:400}',
    '.ac-lane-empty{font-size:12px;color:var(--dsw-alias-label-quaternary,#aeaeb2);padding:8px 3px;text-align:center}',
    '.ac-node{position:relative;z-index:3;display:flex;flex-direction:column;gap:2px;width:100%;padding:4px 5px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:5px;background:var(--dsw-alias-bg-base,#fff);cursor:pointer;text-align:left;font-size:12px}',
    '.ac-node:hover{background:var(--dsw-alias-card-fill-hover,#f5f5f7)}',
    '.ac-node:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0a84ff);outline-offset:1px}',
    '.ac-node[data-focus="true"]{border-color:var(--dsw-alias-border-selected,#0a84ff);box-shadow:0 0 0 1px var(--dsw-alias-border-selected,#0a84ff)}',
    '.ac-node-dim{opacity:.4}',
    '.ac-node-head{display:flex;align-items:center;gap:3px;min-width:0}',
    '.ac-node-id{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);font-variant-numeric:tabular-nums;flex:none}',
    '.ac-node-title{font-size:12px;font-weight:500;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
    '.ac-node-meta{display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-quaternary,#aeaeb2)}',
    '.ac-node-dep{display:inline-flex;align-items:center;padding:0 3px;border-radius:3px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));background:transparent;color:var(--dsw-alias-label-tertiary,#8e8e93);font-size:12px;cursor:pointer;line-height:12px}',
    '.ac-node-dep:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}',
    '.ac-edges{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1;overflow:visible}',
    '.ac-edge{fill:none;stroke:var(--dsw-alias-separator-primary,rgba(0,0,0,.18));stroke-width:1.1}',
    '.ac-edge-hot{stroke:var(--dsw-alias-brand-primary,#0a84ff);stroke-width:1.6}',
    '.ac-legend{font-size:12px;color:var(--dsw-alias-label-quaternary,#aeaeb2);display:flex;gap:8px;flex-wrap:wrap}',
    '.ac-inspector{margin-top:2px;padding:7px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:7px;background:var(--dsw-alias-bg-layer-1,#f7f7f8);display:flex;flex-direction:column;gap:3px}',
    '.ac-inspector-row{display:flex;gap:6px;font-size:12px;align-items:flex-start}',
    '.ac-inspector-key{flex:none;width:58px;color:var(--dsw-alias-label-tertiary,#8e8e93);font-size:12px;padding-top:1px}',
    '.ac-inspector-val{flex:1 1 auto;min-width:0;word-break:break-word}',
    '.ac-inspector-val.ac-error{color:var(--dsw-alias-label-error,#d70015)}',
    '.ac-inspector-actions{display:flex;gap:5px;flex-wrap:wrap;margin-top:2px}',
    '.ac-model-row{padding:7px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:7px;background:var(--dsw-alias-bg-layer-1,#f7f7f8);display:flex;flex-direction:column;gap:5px;margin-bottom:6px}',
    '.ac-model-top{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
    '.ac-model-name{font-size:12px;font-weight:600;word-break:break-all}',
    '.ac-model-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);word-break:break-all}',
    '.ac-model-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}',
    '.ac-check{display:inline-flex;align-items:center;gap:2px;font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73);white-space:nowrap}',
    '.ac-check input{margin:0;accent-color:var(--dsw-alias-brand-primary,#0a84ff)}',
    '.ac-model-actions{display:flex;gap:5px;align-items:center;flex-wrap:wrap}',
    '.ac-hint{font-size:12px;color:var(--dsw-alias-label-quaternary,#aeaeb2);line-height:1.45;margin-bottom:6px;word-break:break-word}',
    '.ac-constraint{padding:5px 7px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:6px;margin-bottom:4px;display:flex;flex-direction:column;gap:2px;background:var(--dsw-alias-bg-layer-1,#f7f7f8)}',
    '.ac-constraint-text{font-size:12px;word-break:break-word}',
    '.ac-constraint-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);word-break:break-word}',
    '.ac-seat{display:flex;flex-direction:column;gap:2px;width:100%;min-width:0}',
    '.ac-seat-btn{display:flex;align-items:center;gap:5px;width:100%;padding:4px 7px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6e6e73);cursor:pointer;font-size:12px;text-align:left;min-width:0}',
    '.ac-seat-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dsw-alias-label-primary,#1d1d1f)}',
    '.ac-seat-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0a84ff);outline-offset:1px}',
    '.ac-seat-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#8e8e93);flex:none}',
    '.ac-seat[data-tone="warn"] .ac-seat-dot{background:var(--dsw-alias-state-warn-primary,#ff9f0a)}',
    '.ac-seat[data-tone="bad"] .ac-seat-dot{background:var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-seat[data-tone="ok"] .ac-seat-dot{background:var(--dsw-alias-state-success-primary,#30d158)}',
    '.ac-seat-label{flex:none;white-space:nowrap}',
    '.ac-seat-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ac-seat-hint{font-size:12px;color:var(--dsw-alias-state-warn-label,#8a5300);padding:0 7px;word-break:break-word}',
    '.ac-card-chips{display:flex;gap:4px;flex-wrap:wrap;margin-top:1px}',
    '.ac-card-note{font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-zone-actions{margin-left:auto;display:flex;gap:4px;align-items:center;flex:0 1 auto;flex-wrap:wrap;justify-content:flex-end;white-space:nowrap;max-width:100%}',
    '.ac-error-box{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.ac-check{display:inline-flex;align-items:center;gap:4px;font-size:12px;margin-right:8px}',
    '.ac-field-label{font-size:12px;color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-constraint-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.ac-inspector .ac-section-title{font-size:12px}',
    '.ac-tab.is-warn{color:var(--dsw-alias-text-warning,#b45309)}',
    '.ac-stat-value.is-warn{color:var(--dsw-alias-text-warning,#b45309)}',
    '.ac-zone-head{display:flex;align-items:baseline;gap:6px;margin:0 0 6px;flex-wrap:wrap}',
    '.ac-zone-title{font-size:12px;font-weight:700}',
    '.ac-zone-note{flex:1 1 180px;min-width:0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);line-height:1.5}',
    '.ac-subtabs{display:flex;gap:4px;margin:0 0 8px;flex-wrap:wrap}',
    '.ac-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 8px;margin:4px 0 6px}',
    '.ac-fact{display:flex;gap:4px;font-size:12px;min-width:0;line-height:1.5}',
    '.ac-fact-k{color:var(--dsw-alias-label-tertiary,#8e8e93);flex:none}',
    '.ac-fact-v{min-width:0;word-break:break-all}',
    '.ac-attention-card{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.09));border-radius:8px;padding:7px 8px;margin-bottom:6px;background:var(--dsw-alias-bg-layer-1,#f7f7f8)}',
    '.ac-attention-card.is-warn{border-color:var(--dsw-alias-border-warning,#f0b429)}',
    '.ac-attention-card.is-bad{border-color:var(--dsw-alias-border-danger,#e5484d)}',
    '.ac-attention-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px}',
    '.ac-attention-title{font-size:12px;font-weight:600;min-width:0;word-break:break-word}',
    '.ac-history-item{display:flex;gap:6px;align-items:baseline;font-size:12px;padding:2px 0;border-bottom:1px dashed var(--dsw-alias-border-subtle,#e5e7eb);flex-wrap:wrap}',
    '.ac-inline-note{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);margin:2px 0 4px;line-height:1.5}',
    '.ac-warn-note{font-size:12px;color:var(--dsw-alias-text-warning,#b45309);line-height:1.5;margin:2px 0 4px}',
    '.ac-err-note{font-size:12px;color:var(--dsw-alias-text-danger,#d93025);line-height:1.5;margin:2px 0 4px;word-break:break-word}',
    '.ac-preview{border:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:6px;padding:6px 7px;margin:6px 0;background:var(--dsw-alias-bg-layer-1,#f7f7f8)}',
    '.ac-confirm-dialog{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.16));border-radius:8px;padding:8px 10px;margin:6px 0;background:var(--dsw-alias-bg-layer-1,#f7f7f8);box-shadow:0 4px 14px rgba(0,0,0,.10)}',
    '.ac-confirm-title{font-size:13px;font-weight:600;margin-bottom:4px}',
    '.ac-confirm-text{font-size:12px;line-height:1.55;margin-bottom:5px;word-break:break-word}',
    '.ac-confirm-danger{color:var(--dsw-alias-label-error,#d70015);font-weight:600}',
    '.ac-budget-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 8px;margin:4px 0}',
    '.ac-budget-row{font-size:12px;line-height:1.55;display:flex;gap:4px;flex-wrap:wrap;word-break:break-word}',
    '.ac-budget-k{color:var(--dsw-alias-label-tertiary,#8e8e93);flex:none}',
    '.ac-node-err{font-size:12px;color:var(--dsw-alias-label-error,#d70015);line-height:1.5;word-break:break-word}',
    '.ac-preview-title{font-size:12px;font-weight:600;margin-bottom:3px}',
    '.ac-preview-row{font-size:12px;line-height:1.55;display:flex;gap:4px;flex-wrap:wrap}',
    '.ac-preview-k{color:var(--dsw-alias-label-tertiary,#8e8e93);flex:none}',
    '.ac-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px 6px;margin:4px 0}',
    '.ac-field{display:flex;flex-direction:column;gap:2px;min-width:0}',
    '.ac-field-full{grid-column:1/-1}',
    '.ac-field-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-input,.ac-select,.ac-textarea{font-size:12px;padding:3px 5px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:5px;background:var(--dsw-alias-bg-elevated,#fff);color:inherit;min-width:0}',
    '.ac-textarea{min-height:52px;resize:vertical;font-family:inherit}',
    '.ac-check-row{display:flex;flex-wrap:wrap;gap:4px 8px;font-size:12px;align-items:center}',
    '.ac-constraint-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px 8px;margin:2px 0 4px}',
    '.ac-copy-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',
    '.ac-chip{display:inline-block;padding:0 5px;border-radius:999px;background:var(--dsw-alias-bg-secondary,#f3f4f6);font-size:12px;line-height:1.6;white-space:nowrap}',
    '.ac-chip.is-warn{background:rgba(240,180,41,.18)}',
    '.ac-chip.is-bad{background:rgba(217,48,37,.14)}',
    '.ac-chip.is-ok{background:rgba(23,164,102,.14)}',
    // W27：任务页顶部的集群总览条。只做展示，计数全部来自服务端 campaign summary。
    '.ac-overview{display:flex;flex-direction:column;gap:5px;min-width:0;max-width:100%;margin:0 0 8px;padding:7px 8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:8px;background:var(--dsw-alias-fill-l1,rgba(0,0,0,.03))}',
    '.ac-overview-head{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;min-width:0;max-width:100%}',
    '.ac-overview-title{font-size:12px;font-weight:650;white-space:nowrap}',
    '.ac-overview-note{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);min-width:0;overflow-wrap:anywhere}',
    '.ac-overview-stats{display:flex;flex-wrap:wrap;gap:4px;min-width:0;max-width:100%}',
    '.ac-overview-stat{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;padding:1px 7px;border:1px solid transparent;border-radius:999px;background:var(--dsw-alias-card-fill,#fff);font-size:12px;line-height:1.7}',
    'button.ac-overview-stat{cursor:pointer}',
    '.ac-overview-stat[data-active="true"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}',
    '.ac-overview-stat-label{color:var(--dsw-alias-label-secondary,#6e6e73);white-space:nowrap}',
    '.ac-overview-stat-value{font-weight:650;font-variant-numeric:tabular-nums}',
    '.ac-overview-stat-value.is-warn{color:var(--dsw-alias-state-warn-label,#8a5300)}',
    '.ac-overview-stat-value.is-bad{color:var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-overview-dist{display:flex;flex-wrap:wrap;align-items:center;gap:3px 4px;min-width:0;max-width:100%}',
    '.ac-overview-dist-label{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-ov-chip{display:inline-block;max-width:100%;padding:0 5px;border-radius:999px;background:var(--dsw-alias-card-fill,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));font-size:12px;line-height:1.7;overflow-wrap:anywhere}',
    '.ac-ov-chip.is-warn{border-color:rgba(240,180,41,.5)}',
    '.ac-ov-chip.is-bad{border-color:rgba(215,0,21,.45);color:var(--dsw-alias-state-error-primary,#d70015)}',
    '.ac-needs-chip{font-weight:600}',
    '.ac-card-topology{color:var(--dsw-alias-label-secondary,#6e6e73)}',
    '.ac-toolbar-field{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%}',
    '.ac-toolbar .ac-select-filter{flex:0 1 150px;min-width:0;max-width:100%}',
    '.ac-toggle-needs[data-active="true"]{border-color:var(--dsw-alias-border-selected,#0a84ff);background:var(--dsw-alias-interactive-bg-hover-accent,rgba(10,132,255,.08));font-weight:600}',
    '.ac-resource-row{display:flex;gap:6px;align-items:baseline;font-size:12px;padding:2px 0;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-subtle,#f0f0f2)}',
    '.ac-resource-k{color:var(--dsw-alias-label-tertiary,#8e8e93);min-width:78px;flex:none}',
    '.ac-btn-split{display:flex;gap:4px;flex-wrap:wrap;align-items:center}',
    '.ac-kv-line{font-size:12px;line-height:1.55;word-break:break-word}',
    '.ac-img-note{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    // v3：响应式 / 可访问性 / 长文本。断点只走真实 @media，不做 JS 断点计算。
    // <640px 节点区纵向列表；641–959px 四列可控横滚、列宽 >=160px；>=960px 四列网格。
    '.ac-root{overflow-x:hidden;max-width:100%;min-width:0;min-height:0}',
    '.ac-head{flex-wrap:wrap}',
    '.ac-tabbar{flex-wrap:wrap}',
    '.ac-main,.ac-section,.ac-card,.ac-rows,.ac-zone-head,.ac-facts,.ac-form-grid,.ac-constraint-grid,.ac-lanes-wrap{min-width:0;max-width:100%}',
    '.ac-root{font-size:12px}',
    '.ac-sub,.ac-card-obj,.ac-card-note,.ac-node-title,.ac-inline-note,.ac-warn-note,.ac-question-text,.ac-empty-title,.ac-approval-title,.ac-attention-title,.ac-notice,.ac-banner{font-size:12px;line-height:1.5}',
    '.ac-tab,.ac-btn,.ac-btn-sm,.ac-input,.ac-select,.ac-textarea,.ac-row{font-size:12px}',
    '.ac-card-meta,.ac-node-meta,.ac-lane-head,.ac-lane-count,.ac-lane-empty,.ac-detail-meta,.ac-badge,.ac-approval-meta,.ac-question-meta,.ac-section-title,.ac-kpi-label,.ac-kpi-hint,.ac-stat-label,.ac-history-item,.ac-constraint-text,.ac-constraint-meta,.ac-mono,.ac-tab-meta,.ac-count,.ac-chip,.ac-doc,.ac-legend,.ac-node-id,.ac-fact,.ac-error-text,.ac-field-label,.ac-hint,.ac-inspector-key,.ac-inspector-row,.ac-preview-row,.ac-preview-title,.ac-card-reason,.ac-check,.ac-check-row,.ac-model-name,.ac-model-sub,.ac-model-controls,.ac-copy-id,.ac-list,.ac-row-meta{font-size:12px}',
    '.ac-inline-note,.ac-warn-note,.ac-kv-line,.ac-card-obj,.ac-node-title,.ac-sub,.ac-question-text,.ac-constraint-text{overflow-wrap:anywhere;word-break:break-word}',
    '.ac-inline-note,.ac-warn-note,.ac-card-meta,.ac-node-meta,.ac-lane-empty{color:var(--dsw-alias-text-secondary,#5b6475)}',
    '.ac-autonomy-note,.ac-details summary,.ac-empty-desc,.ac-err-note,.ac-img-note,.ac-kv-line,.ac-node,.ac-resource-row,.ac-resource-k,.ac-conn{font-size:12px}',
    '.ac-tab,.ac-btn,.ac-input,.ac-select,.ac-textarea,.ac-conn{min-height:24px}',
    '.ac-node-dep{min-height:24px;min-width:24px;font-size:12px;line-height:1.4;padding:2px 4px}',
    '.ac-tab:focus-visible,.ac-input:focus-visible,.ac-select:focus-visible,.ac-textarea:focus-visible,.ac-card:focus-visible,.ac-node:focus-visible,.ac-stat:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px}',
    '.ac-dag-note{display:none;margin:4px 0 6px;padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-secondary,#f5f6f8);font-size:12px;line-height:1.55;color:var(--dsw-alias-text-secondary,#5b6475)}',
    '.ac-edge-note{margin:2px 0 4px;font-size:12px;color:var(--dsw-alias-text-warning,#a16207)}',
    '@media (min-width:641px) and (max-width:959px){',
    '.ac-lanes{display:flex;gap:8px;overflow-x:auto;scrollbar-width:thin;scroll-snap-type:x proximity;padding-bottom:2px}',
    '.ac-lane{flex:0 0 160px;min-width:160px;scroll-snap-align:start}',
    '.ac-edges{display:none}',
    '.ac-dag-note{display:block}',
    '}',
    '@media (max-width:959px){',
    '.ac-dag-note{display:block}',
    '.ac-edges{display:none}',
    '}',
    '@media (min-width:960px){',
    '.ac-lanes{display:grid;grid-template-columns:repeat(4,minmax(160px,1fr));gap:8px;overflow:visible}',
    '.ac-lane{min-width:160px}',
    '.ac-edges{display:block}',
    '}',
    '@media (max-width:640px){',
    '.ac-head{padding:6px 8px;gap:4px}',
    '.ac-tabbar{gap:2px}',
    '.ac-tab{padding:4px 6px}',
    '.ac-stats .ac-stat{flex:1 1 calc(50% - 6px);min-width:0}',
    '.ac-facts,.ac-form-grid,.ac-constraint-grid,.ac-manual-grid{grid-template-columns:minmax(0,1fr)}',
    '.ac-lanes{display:block;overflow:visible;padding-bottom:0}',
    '.ac-lane{display:block;width:auto;min-width:0;margin:0 0 8px;flex:none}',
    '.ac-lane-head{position:static}',
    '.ac-edges{display:none}',
    '.ac-dag-note{display:block}',
    '.ac-node{min-height:48px}',
    '.ac-approval-actions,.ac-actions,.ac-toolbar{flex-wrap:wrap}',
    '.ac-approval-actions .ac-btn,.ac-actions .ac-btn{min-height:28px}',
    '.ac-toolbar .ac-input,.ac-toolbar .ac-select{flex:1 1 140px;min-width:0}',
    '.ac-overview{padding:6px}',
    '.ac-overview-stat{flex:1 1 calc(50% - 4px);justify-content:space-between;min-width:0}',
    '.ac-toolbar .ac-select-filter{flex:1 1 120px;min-width:0}',
    '}',
    // W27：343px 级别窄屏下总览与筛选逐行堆叠，避免任何横向溢出。
    '@media (max-width:400px){',
    '.ac-overview-head,.ac-overview-stats,.ac-overview-dist{min-width:0;max-width:100%}',
    '.ac-overview-stat{flex:1 1 100%;max-width:100%;justify-content:space-between}',
    '.ac-ov-chip{max-width:100%}',
    '.ac-toolbar-field{flex:1 1 100%;width:100%;justify-content:space-between}',
    '.ac-toolbar .ac-input,.ac-toolbar .ac-select,.ac-toolbar .ac-select-filter{flex:1 1 100%;min-width:0;max-width:100%}',
    '.ac-toolbar .ac-btn{max-width:100%}',
    '}',
    '@media (prefers-reduced-motion:reduce){',
    '.ac-edge,.ac-node,.ac-card,.ac-lane,.ac-spinner,.ac-conn{transition:none;animation:none}',
    '}',
    // W14：侧栏列表入口的整页形态（page=true）。根容器是唯一滚动面，顶部工具条 sticky。
    '.ac-root-page{width:100%;max-width:1200px;margin:0 auto;height:100%;box-sizing:border-box;overflow:auto;padding:20px}',
    '.ac-root-page .ac-body{flex:none;min-height:0;overflow:visible;padding:0 0 8px}',
    '.ac-page-bar{position:sticky;top:0;z-index:3;display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px 12px;max-width:100%;min-width:0;padding:0 0 10px;margin-bottom:8px;background:var(--dsw-alias-bg-base,#fff);border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}',
    '.ac-page-title{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 220px}',
    '.ac-page-title-main{font-size:16px;font-weight:650;line-height:1.3}',
    '.ac-page-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '.ac-page-tools{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;min-width:0;max-width:100%}',
    '.ac-scope-switch{display:inline-flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.1));border-radius:7px;background:var(--dsw-alias-bg-secondary,rgba(0,0,0,.03))}',
    '.ac-scope-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#636366);font-size:12px;padding:4px 9px;border-radius:5px;cursor:pointer;white-space:nowrap}',
    '.ac-scope-btn[data-active="true"]{background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1c1c1e);box-shadow:0 1px 2px rgba(0,0,0,.08);font-weight:600}',
    '.ac-page-field{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%}',
    '.ac-page-field-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap}',
    '.ac-page-select{max-width:220px;min-width:0}',
    '.ac-page-tools .ac-btn{max-width:100%}',
    '.ac-task-switcher{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 8px}',
    '.ac-task-switcher .ac-select{max-width:320px;min-width:0}',
    '.ac-toolbar-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#8e8e93);white-space:nowrap}',
    '.ac-card-sup{color:var(--dsw-alias-label-tertiary,#8e8e93)}',
    '@media (max-width:640px){',
    '.ac-root-page{padding:12px}',
    '.ac-page-bar{padding:0 0 8px;gap:6px 8px}',
    '.ac-root-page .ac-body{padding:0 0 6px}',
    '.ac-page-title{flex:1 1 100%}',
    '.ac-page-tools{width:100%;gap:6px 8px}',
    '.ac-page-field{flex:1 1 100%;width:100%;justify-content:space-between}',
    '.ac-page-select{max-width:none;min-width:0;width:100%;flex:1 1 auto}',
    '.ac-task-switcher .ac-select{max-width:none;width:100%}',
    '}',
  ].join("\n");

  // ---------- 小工具 ----------
  function h(tag, cls, text) {
    var el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function clearEl(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function fragment() {
    return doc.createDocumentFragment();
  }

  // 渲染函数在「无内容」时会返回 null（notice / 注入警告 / 空区块等）。
  // 真实 DOM 的 appendChild(null) 会抛 TypeError 并让整页白屏，所以统一判空。
  function appendIf(parent, child) {
    if (parent && child) parent.appendChild(child);
    return child;
  }

  function btn(label, cls, onClick) {
    var b = h("button", "ac-btn" + (cls ? " " + cls : ""), label);
    b.type = "button";
    if (typeof onClick === "function") b.addEventListener("click", onClick);
    return b;
  }

  function badge(label, tone) {
    return h("span", "ac-badge ac-tone-" + (tone || "mute"), label);
  }

  // ---------- 节点硬权限（W25）：readonly/workspace/full 只做展示 ----------
  // 面板不判断该给谁授权，也不提供申请/批准入口；服务端 summary/node 视图已归一。
  var PERMISSION_LABELS = { readonly: "只读", workspace: "工作区", full: "完全" };

  function normalizePermissionValue(value) {
    var key = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (key === "readonly" || key === "read-only" || key === "read_only") return "readonly";
    if (key === "workspace" || key === "workspace-write" || key === "workspace_write" || key === "write") return "workspace";
    if (key === "full" || key === "danger-full-access" || key === "danger_full_access" || key === "all") return "full";
    return null;
  }

  // 旧 campaign 没有 permission：按阶梯推断，S0/S1 或 readOnly 任务只读，S2-S4 写任务工作区；
  // 阶段缺失或未知一律只读（fail-closed），full 永不推断。
  function campaignPermissionView(campaign) {
    var explicit = normalizePermissionValue(campaign && campaign.permission);
    if (explicit) return { permission: explicit, inferred: campaign && campaign.permissionInferred === true };
    var stage = campaign && typeof campaign.stage === "string" ? campaign.stage.trim().toUpperCase() : "";
    var writeMode = campaign && campaign.taskSpec && campaign.taskSpec.writeMode;
    var permission = "readonly";
    if (["S2", "S3", "S4"].indexOf(stage) >= 0 && writeMode !== "readOnly") permission = "workspace";
    return { permission: permission, inferred: true };
  }

  function nodePermissionView(node) {
    if (node && (node.kind === "verify" || node.kind === "audit")) return { permission: "readonly", inferred: false };
    var explicit = normalizePermissionValue(node && node.permission);
    if (explicit) return { permission: explicit, inferred: node && node.permissionInferred === true };
    return { permission: "readonly", inferred: true };
  }

  function permissionBadge(value, inferred, prefix) {
    var permission = normalizePermissionValue(value) || "readonly";
    var label = (prefix === undefined ? "权限：" : prefix) + (PERMISSION_LABELS[permission] || "只读");
    var chip = badge(label, permission === "full" ? "bad" : (permission === "workspace" ? "warn" : "mute"));
    chip.className += " ac-permission ac-permission-" + permission;
    chip.setAttribute("data-permission", permission);
    if (inferred) chip.setAttribute("data-permission-inferred", "1");
    chip.title = inferred
      ? "未显式声明权限，按任务阶段推断；full 永不推断"
      : "节点硬权限：readonly=只读 / workspace=工作区 / full=完全";
    return chip;
  }

  function nodePermissionBadge(node, prefix) {
    var view = nodePermissionView(node);
    var chip = permissionBadge(view.permission, view.inferred, prefix);
    if (node && (node.kind === "verify" || node.kind === "audit")) {
      chip.textContent = (prefix === undefined ? "权限：" : prefix) + "只读（验收）";
      chip.setAttribute("data-permission-note", "verify-readonly");
    }
    return chip;
  }

  function permissionOverviewRow(campaign) {
    var row = h("div", "ac-inspector-row");
    row.appendChild(h("span", "ac-inspector-key", "权限"));
    var val = h("span", "ac-inspector-val");
    var view = campaignPermissionView(campaign);
    val.appendChild(permissionBadge(view.permission, view.inferred));
    if (view.inferred) val.appendChild(h("span", "ac-permission-hint", " 按任务阶段推断"));
    row.appendChild(val);
    return row;
  }

  // ---------- W38：停批 / 汇报投递 / 执行体 / 影子子代理（只读展示） ----------
  // 字段全部由后端提供；缺失时静默降级。面板不判断业务、不推测停批原因，也不额外发请求。
  var NODE_MODE_LABELS = { session: "会话", subagent: "子代理" };
  var REPORT_DELIVERY_LABELS = { pending: "待投递", retrying: "重试中", delivered: "已送达", failed: "失败", inbox: "已入收件箱" };
  var REPORT_DELIVERY_TONES = { pending: "warn", retrying: "warn", delivered: "ok", failed: "danger", inbox: "mute" };

  function normalizeBlocked(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    var code = typeof value.code === "string" ? value.code.trim() : "";
    var reason = value.reason === undefined || value.reason === null ? "" : String(value.reason);
    var nodeId = value.nodeId === undefined || value.nodeId === null ? "" : String(value.nodeId);
    var category = typeof value.category === "string" ? value.category.trim() : "";
    if (!code && !reason && !nodeId && !category) return null;
    var out = {
      code: code, reason: reason, nodeId: nodeId,
      category: category || inferBlockCategory(code, value.evidence)
    };
    ["at", "nextAction", "attempt", "attemptId", "fixRound", "budget", "blockSeq", "source"].forEach(function (key) {
      if (value[key] !== undefined && value[key] !== null && value[key] !== "") out[key] = value[key];
    });
    if (typeof value.retryable === "boolean") out.retryable = value.retryable;
    if (Array.isArray(value.nextActions)) out.nextActions = value.nextActions.slice(0, 6).map(String);
    if (Array.isArray(value.fixHints)) out.fixHints = value.fixHints.slice(0, 6).map(String);
    if (value.evidence && typeof value.evidence === "object" && !Array.isArray(value.evidence)) out.evidence = value.evidence;
    return out;
  }

  // W70-1：阻断分类中文标签（与后端 state-view 的 code→category 口径一致；只做展示，不改变业务）。
  var BLOCK_CATEGORY_LABELS = {
    waiting_retry: "等待重试",
    verification_exhausted: "验收耗尽",
    awaiting_human: "等人类",
    plan_failed: "计划失败",
    legacy: "旧格式阻断"
  };
  var VERIFICATION_BLOCK_CODES = { verification_rejected: 1, canary_rejected: 1, cell_rejected: 1, audit_failed: 1, artifact_changed: 1, verification_exhausted: 1 };
  var WAITING_RETRY_BLOCK_CODES = { node_failed: 1, node_task_error: 1, drive_error: 1, owner_unavailable: 1, budget_queue_timeout: 1, queue_timeout: 1, attempt_timeout: 1, node_timeout: 1 };
  var PLAN_FAILED_BLOCK_CODES = { preflight_failed: 1, decompose_failed: 1, plan_invalid: 1, write_mode_required: 1, dependency_unsatisfiable: 1, canary_deferred: 1 };

  function inferBlockCategory(code, evidence) {
    var c = String(code || "").trim().toLowerCase().replace(/-/g, "_");
    var ev = evidence && typeof evidence === "object" ? evidence : {};
    if (!c) return "legacy";
    if (VERIFICATION_BLOCK_CODES[c]) return "verification_exhausted";
    if (WAITING_RETRY_BLOCK_CODES[c]) {
      if (ev.noAutoRetry === true || ev.retryable === false) return "awaiting_human";
      if (ev.fixRoundsExhausted === true) return "verification_exhausted";
      return "waiting_retry";
    }
    if (PLAN_FAILED_BLOCK_CODES[c]) {
      if (c === "canary_deferred" && ev.rejectKind === "verification") return "verification_exhausted";
      return "plan_failed";
    }
    if (c === "team_governance_failed") return ev.noAutoRetry === true ? "awaiting_human" : "waiting_retry";
    return "awaiting_human";
  }

  function blockCategoryLabel(category) {
    if (!category) return "";
    return BLOCK_CATEGORY_LABELS[category] || String(category);
  }

  function blockCategoryBadge(block, field) {
    if (!block || !block.category) return null;
    var chip = badge("阻断分类：" + blockCategoryLabel(block.category), block.category === "waiting_retry" || block.category === "legacy" ? "warn" : "danger");
    chip.setAttribute("data-field", field || "block-category");
    chip.setAttribute("data-block-category", block.category);
    chip.title = "当前阻断分类（W70-1 状态真相）";
    return chip;
  }

  function blockedProjection(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    if (campaign.blocked && typeof campaign.blocked === "object") return campaign.blocked;
    if (campaign.projected && campaign.projected.blocked && typeof campaign.projected.blocked === "object") return campaign.projected.blocked;
    return null;
  }

  // W70-1：只有 status==="blocked" 时的 blocked 才是当前阻断；其余一律视为历史，不抢当前。
  function campaignBlockedView(campaign) {
    if (!campaign || typeof campaign !== "object" || campaign.status !== "blocked") return null;
    var blocked = normalizeBlocked(blockedProjection(campaign));
    if (blocked) return blocked;
    var legacy = campaign && campaign.blockedReason ? String(campaign.blockedReason) : "";
    if (!legacy) return null;
    return { code: "", reason: legacy, nodeId: "", category: "legacy" };
  }

  function blockedBadge(blocked) {
    if (!blocked || !blocked.code) return null;
    var chip = badge("blocked:" + blocked.code, "danger");
    chip.setAttribute("data-blocked-code", blocked.code);
    chip.title = blocked.reason ? "停批原因：" + blocked.reason : "停批原因未提供";
    return chip;
  }

  function shortTimeText(value) {
    if (!value) return "";
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toISOString().slice(0, 16).replace("T", " ");
  }

  function blockedNextActionText(block) {
    if (!block) return "";
    if (block.nextAction) return String(block.nextAction);
    if (Array.isArray(block.nextActions) && block.nextActions.length) return block.nextActions.map(String).join(" / ");
    return "";
  }

  function campaignBlockedHistory(campaign) {
    if (!campaign || typeof campaign !== "object") return [];
    var raw = Array.isArray(campaign.blockedHistory) ? campaign.blockedHistory : (campaign.projected && Array.isArray(campaign.projected.blockedHistory) ? campaign.projected.blockedHistory : []);
    var out = [];
    raw.forEach(function (item) {
      var b = normalizeBlocked(item);
      if (b) out.push(b);
    });
    // 旧快照/旧服务端：非 blocked 状态却残留 blocked/blockedReason 时，仅作只读历史展示。
    if (campaign.status !== "blocked") {
      var stale = normalizeBlocked(blockedProjection(campaign));
      if (!stale && campaign.blockedReason) stale = { code: "", reason: String(campaign.blockedReason), nodeId: "", category: "legacy" };
      if (stale && !out.some(function (x) { return x.code === stale.code && x.reason === stale.reason && x.nodeId === stale.nodeId; })) out.push(stale);
    }
    return out;
  }

  function blockedHistorySummary(block) {
    var parts = [];
    if (block.category) parts.push(blockCategoryLabel(block.category));
    if (block.code) parts.push(block.code);
    if (block.reason) parts.push(block.reason);
    if (block.nodeId) parts.push("节点 " + block.nodeId);
    if (block.at) parts.push("于 " + shortTimeText(block.at));
    return parts.join(" · ");
  }

  // ---------- W70-1：验收态 / 当前错误 / 尝试历史（只读） ----------
  var ACCEPTANCE_VERDICT_LABELS = { passed: "通过", exhausted: "耗尽", rejected: "未通过", not_run: "未运行", pending: "进行中" };
  var ACCEPTANCE_VERDICT_TONES = { passed: "ok", exhausted: "danger", rejected: "danger", not_run: "mute", pending: "warn" };

  function campaignAcceptance(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    if (campaign.acceptance && typeof campaign.acceptance === "object") return campaign.acceptance;
    if (campaign.projected && campaign.projected.acceptance && typeof campaign.projected.acceptance === "object") return campaign.projected.acceptance;
    return null;
  }

  function acceptanceVerdictKey(acc) {
    if (!acc) return "";
    if (typeof acc === "string") return acc.trim().toLowerCase().replace(/-/g, "_");
    if (typeof acc === "object") {
      var v = acc.verdict || acc.status || acc.result || "";
      return String(v).trim().toLowerCase().replace(/-/g, "_");
    }
    return "";
  }

  function acceptanceVerdictLabel(verdict) {
    if (!verdict) return "";
    var cn = ACCEPTANCE_VERDICT_LABELS[verdict];
    return cn ? verdict + "（" + cn + "）" : verdict;
  }

  // W70-1/W71：完成闸门短标签（code → 紧凑中文原因；完整说明放 title）。
  var DELIVERY_GATE_REASON_LABELS = {
    units_failed: "有失败单元",
    verification_rejected: "验收未通过",
    verification_pending: "待验收",
    requirements_empty: "需求为空",
    verification_incomplete: "独立验收未收口",
    verification_required: "待独立验收",
    acceptance_incomplete: "单元未全 accepted",
  };

  function campaignDeliveryGate(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    if (campaign.deliveryGate && typeof campaign.deliveryGate === "object") return campaign.deliveryGate;
    if (campaign.projected && campaign.projected.deliveryGate && typeof campaign.projected.deliveryGate === "object") return campaign.projected.deliveryGate;
    return null;
  }

  function acceptanceBadgeFor(campaign, field) {
    var acc = campaignAcceptance(campaign);
    var gate = campaignDeliveryGate(campaign);
    var verdict = acceptanceVerdictKey(acc);
    var baseField = field || "campaign-acceptance";
    // 非独立验收：acceptance.independent=false / verificationMode=lead-self / gate 同口径。
    // 旧快照或异常载荷若仍声称 passed，面板侧 fail-closed 改显示 not_run，绝不显示通过。
    var nonIndependent = (acc && acc.independent === false) || (acc && acc.verificationMode === "lead-self")
      || (campaign && campaign.verification && campaign.verification.mode === "lead-self")
      || (gate && gate.independent === false) || (gate && gate.mode === "lead-self");
    if (nonIndependent && verdict === "passed") verdict = "not_run";
    var gateBlocked = Boolean(gate && gate.ok === false);
    var chips = [];
    if (verdict) {
      var chip = badge("验收：" + acceptanceVerdictLabel(verdict), ACCEPTANCE_VERDICT_TONES[verdict] || "mute");
      chip.setAttribute("data-field", baseField);
      chip.setAttribute("data-acceptance-verdict", verdict);
      var units = acc && typeof acc === "object" ? acc.units : null;
      if (units && typeof units === "object") chip.title = "已验收 " + num(units.accepted) + "/" + num(units.total) + "；rejected=" + num(units.rejectedIds ? units.rejectedIds.length : units.rejected) + "；failed=" + num(units.failedIds ? units.failedIds.length : units.failed);
      chips.push(chip);
    }
    if (nonIndependent) {
      var indChip = badge("独立验收：否（非独立验收）", "warn");
      indChip.setAttribute("data-field", baseField + "-independence");
      indChip.setAttribute("data-acceptance-independent", "false");
      if (acc && acc.verificationMode) indChip.setAttribute("data-verification-mode", String(acc.verificationMode));
      indChip.title = "lead 显式 verify:false：监工自行验收，未经独立验证；不得呈现为 passed";
      chips.push(indChip);
    }
    if (gateBlocked) {
      var gateCode = gate.code ? String(gate.code) : "blocked";
      var reason = DELIVERY_GATE_REASON_LABELS[gateCode] || "";
      var gateChip = badge("不可交付：" + gateCode + (reason ? "（" + reason + "）" : ""), "danger");
      gateChip.setAttribute("data-field", baseField + "-delivery-gate");
      gateChip.setAttribute("data-delivery-gate-code", gateCode);
      gateChip.setAttribute("data-delivery-gate-ok", "false");
      gateChip.title = gate.error || gate.note || ("deliveryGate=" + gateCode);
      chips.push(gateChip);
    }
    if (!chips.length) return null;
    if (chips.length === 1) return chips[0];
    // 多个徽标相邻：外层承接原 field/data-acceptance-verdict，既有选择器仍能拿到整组文本。
    var wrap = h("span", "ac-badge-group", "");
    wrap.setAttribute("data-field", baseField);
    if (verdict) {
      wrap.setAttribute("data-acceptance-verdict", verdict);
      chips[0].setAttribute("data-field", baseField + "-verdict");
    }
    if (nonIndependent) wrap.setAttribute("data-acceptance-independent", "false");
    chips.forEach(function (item) { wrap.appendChild(item); });
    return wrap;
  }

  function nodeAcceptanceVerdict(node) {
    if (!node || typeof node !== "object") return "";
    return acceptanceVerdictKey(node.acceptance);
  }

  function nodeAcceptanceBadge(node, field) {
    var verdict = nodeAcceptanceVerdict(node);
    if (!verdict || verdict === "not_run" || verdict === "none") return null;
    var raw = node && node.status ? String(node.status) : "unknown";
    var chip = badge(raw + " · 验收 " + verdict, ACCEPTANCE_VERDICT_TONES[verdict] || "danger");
    chip.setAttribute("data-field", field || "node-acceptance");
    chip.setAttribute("data-acceptance-verdict", verdict);
    chip.title = "节点验收态：" + acceptanceVerdictLabel(verdict);
    return chip;
  }

  function fixRoundsView(campaign) {
    var acc = campaignAcceptance(campaign);
    if (acc && acc.fixRounds && typeof acc.fixRounds === "object") return acc.fixRounds;
    if (campaign && campaign.fixRounds && typeof campaign.fixRounds === "object") return campaign.fixRounds;
    if (campaign && campaign.projected && campaign.projected.fixRounds && typeof campaign.projected.fixRounds === "object") return campaign.projected.fixRounds;
    return null;
  }

  function fixRoundsText(campaign) {
    var fr = fixRoundsView(campaign);
    if (!fr) return "";
    var max = fr.max === null || fr.max === undefined ? null : num(fr.max);
    var used = num(fr.used);
    var remaining = fr.remaining === null || fr.remaining === undefined ? null : num(fr.remaining);
    var text = "修复轮次 " + used + "/" + (max === null ? "不限" : max);
    if (remaining !== null) text += "（剩余 " + remaining + "）";
    if (fr.exhausted === true) text += " · 已耗尽";
    if (fr.lastOutcome) text += " · 末次 " + String(fr.lastOutcome);
    return text;
  }

  // 当前错误只认 currentError，或 failed 节点的 error/result.error；非 failed 的旧 error 归入尝试历史。
  function nodeCurrentError(node) {
    if (!node || typeof node !== "object") return "";
    if (node.currentError !== undefined && node.currentError !== null && String(node.currentError).trim() !== "") return String(node.currentError);
    if (node.status === "failed") {
      if (node.error !== undefined && node.error !== null && String(node.error).trim() !== "") return String(node.error);
      if (node.result && typeof node.result === "object" && node.result.error !== undefined && node.result.error !== null && String(node.result.error).trim() !== "") return String(node.result.error);
    }
    return "";
  }

  function nodeHistoryEntries(node) {
    var out = [];
    var seen = Object.create(null);
    var current = nodeCurrentError(node);
    function push(message, meta) {
      var msg = message === undefined || message === null ? "" : String(message).trim();
      if (!msg || msg === current) return;
      var m = meta || "";
      var key = msg + "\u0000" + m;
      if (seen[key]) return;
      seen[key] = true;
      out.push({ message: msg, meta: m });
    }
    if (!node || typeof node !== "object") return out;
    var attempt = node.attempt && typeof node.attempt === "object" ? node.attempt : null;
    var last = attempt && attempt.lastError && typeof attempt.lastError === "object" ? attempt.lastError : null;
    if (last) {
      var lastMeta = [];
      if (last.attemptId) lastMeta.push("尝试 " + last.attemptId);
      if (last.at) lastMeta.push(shortTimeText(last.at));
      if (last.reason) lastMeta.push(String(last.reason));
      push(last.message || last.error, lastMeta.join(" · ") || "上次尝试");
    }
    if (node.status !== "failed" && node.error !== undefined && node.error !== null && String(node.error).trim() !== "") {
      push(node.error, "已归档的旧错误（非当前）");
    }
    if (Array.isArray(node.retryHistory)) {
      node.retryHistory.forEach(function (entry) {
        if (!entry || typeof entry !== "object") return;
        var msg = entry.error || entry.previousError || (entry.lastError && (entry.lastError.message || entry.lastError.error)) || entry.message || "";
        if (!msg) return;
        var meta = [];
        var aid = entry.attemptId || (entry.lastError && entry.lastError.attemptId);
        if (aid) meta.push("尝试 " + aid);
        if (entry.at) meta.push(shortTimeText(entry.at));
        if (entry.reason) meta.push(String(entry.reason));
        if (!meta.length && entry.from && entry.to) meta.push(String(entry.from) + " → " + String(entry.to));
        push(msg, meta.join(" · ") || "尝试历史");
      });
    }
    return out;
  }

  // ---------- W70-2：任务归档/放弃/解除归档（只发同源 POST，权限由后端校验） ----------
  function campaignIsArchived(campaign) {
    if (!campaign || typeof campaign !== "object") return false;
    // 后端新形态：campaign.archived = {at,by,reason}（对象）；列表投影也可能给布尔 true/archivedAt。
    var archived = campaign.archived;
    return archived === true || (!!archived && typeof archived === "object") || campaign.status === "archived" || !!campaign.archivedAt;
  }

  function campaignMatchesArchiveView(campaign) {
    var archived = campaignIsArchived(campaign);
    return dock.campaignShowArchived ? archived : !archived;
  }

  function campaignArchiveToggleButton() {
    var archivedCount = num(dock.list && dock.list.archivedCount);
    var toggle = btn(dock.campaignShowArchived ? "← 返回活跃" : "历史/已归档" + (archivedCount > 0 ? "（" + fmtNum(archivedCount) + "）" : ""), "ac-btn-sm" + (dock.campaignShowArchived ? " is-active" : ""), function () {
      dock.campaignShowArchived = !dock.campaignShowArchived;
      dock.listShown = LIST_PAGE;
      dock.campaignArchiveConfirm = null;
      dock.campaignArchiveError = null;
      render();
      loadState({ quiet: true });
    });
    toggle.setAttribute("data-field", "campaign-archive-toggle");
    toggle.setAttribute("aria-pressed", dock.campaignShowArchived ? "true" : "false");
    toggle.setAttribute("data-active", dock.campaignShowArchived ? "true" : "false");
    toggle.title = "任务归档：已归档任务默认隐藏；可在此查看并解除归档（不删除证据）";
    return toggle;
  }

  function campaignArchivedBadge(campaign, field) {
    if (!campaignIsArchived(campaign)) return null;
    var chip = badge("已归档", "mute");
    chip.setAttribute("data-field", field || "campaign-archived-badge");
    chip.title = "已归档任务默认不出现在活跃列表；可在任务详情解除归档";
    return chip;
  }

  function panelHumanVerified() {
    var l = dock.list;
    if (l && typeof l.humanVerified === "boolean") return l.humanVerified;
    if (l && typeof l.actorKind === "string" && l.actorKind) return l.actorKind === "human";
    // /api/state 不投影身份时：面板本身即同源人类入口，后端 requireVerifiedHuman 兜底 403。
    return true;
  }

  function findCampaignById(id) {
    if (!id) return null;
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    for (var i = 0; i < all.length; i += 1) if (all[i] && all[i].id === id) return all[i];
    return null;
  }

  var CAMPAIGN_ARCHIVE_PATHS = { archive: "/api/campaign/archive", unarchive: "/api/campaign/unarchive", abandon: "/api/campaign/abandon" };

  function setCampaignArchiveConfirm(campaign, kind, step) {
    if (!campaign || !campaign.id || dock.campaignArchiveBusy) return;
    if (kind !== "archive" && kind !== "unarchive" && kind !== "abandon") return;
    dock.campaignArchiveError = null;
    dock.campaignArchiveNotice = null;
    dock.campaignArchiveConfirm = { kind: kind, campaignId: campaign.id, step: step || 1 };
    dock.campaignArchiveReason = "";
    render();
  }

  function cancelCampaignArchiveConfirm() {
    dock.campaignArchiveConfirm = null;
    dock.campaignArchiveReason = "";
    dock.campaignArchiveError = null;
    render();
  }

  function submitCampaignArchive(kind, campaign) {
    if (!campaign || !campaign.id || dock.campaignArchiveBusy) return;
    var path = CAMPAIGN_ARCHIVE_PATHS[kind];
    if (!path) return;
    var confirm = dock.campaignArchiveConfirm;
    if (!confirm || confirm.kind !== kind || confirm.campaignId !== campaign.id) return;
    if (kind === "abandon" && confirm.step !== 2) {
      // abandon 必须二次确认：第一次点击只推进到 step 2，不发送请求。
      confirm.step = 2;
      render();
      return;
    }
    var reason = String(dock.campaignArchiveReason || "").trim();
    var body = { campaignId: campaign.id };
    if (reason) body.reason = reason;
    if (kind === "abandon") body.confirmed = true;
    dock.campaignArchiveBusy = { kind: kind, campaignId: campaign.id };
    dock.campaignArchiveError = null;
    dock.campaignArchiveNotice = null;
    render();
    api(path, { method: "POST", body: body }).then(function (result) {
      dock.campaignArchiveBusy = null;
      if (!result || result.ok === false) {
        dock.campaignArchiveError = actionErrorText({ message: (result && (pickErrorText(result, 200) || result.code)) || "操作失败" });
        notify("任务归档操作失败：" + dock.campaignArchiveError, "danger");
        render();
        return;
      }
      dock.campaignArchiveConfirm = null;
      dock.campaignArchiveReason = "";
      dock.campaignArchiveNotice = kind === "archive" ? "已归档：任务默认不再出现在活跃列表，可在「历史/已归档」查看并解除归档。"
        : (kind === "unarchive" ? "已解除归档：任务已回到活跃列表（已取消的任务不会恢复运行）。"
          : "已放弃并归档：任务已取消，证据与账本保留，默认不再显示。");
      notify(dock.campaignArchiveNotice, "ok");
      if (dock.detail && dock.detail.campaign && dock.detail.campaign.id === campaign.id) {
        if (dock.view === "detail") navigate("#/org");
        else render();
      } else render();
      loadState({ quiet: true });
    }).catch(function (error) {
      dock.campaignArchiveBusy = null;
      dock.campaignArchiveError = actionErrorText(error);
      notify("任务归档操作失败：" + dock.campaignArchiveError, "danger");
      render();
    });
  }

  // ---------- W87：token 软预算（本项目负责人自管）+ maxWallMs 硬上限；人类面板保留可选查看/调墙钟 ----------
  function campaignBudget(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    var b = campaign.budget && typeof campaign.budget === "object" && !Array.isArray(campaign.budget) ? campaign.budget : null;
    if (!b && campaign.projected && campaign.projected.budget && typeof campaign.projected.budget === "object") b = campaign.projected.budget;
    if (!b) {
      var row = findCampaignById(campaign.id);
      if (row && row.budget && typeof row.budget === "object") b = row.budget;
    }
    if (!b || typeof b !== "object") return null;
    if (b.enabled === false || b.status === "not_enabled") return null;
    if (!b.status && !b.limits) return null;
    return b;
  }

  var BUDGET_STATUS_TEXT = {
    ok: "预算正常",
    warning: "预算 80% 警告",
    soft_exceeded: "软超预算 · 继续中",
    legacy_blocked: "历史预算阻断 · 待项目负责人自决",
    exceeded_blocked: "硬墙触顶 · 已停批",
    exceeded_latched: "硬墙触顶 · 已锁存",
    exceeded: "硬墙触顶",
    not_enabled: "未启用预算"
  };

  function budgetStatusText(status) {
    if (!status) return "预算状态未知";
    return BUDGET_STATUS_TEXT[status] || String(status);
  }

  function budgetTone(status) {
    if (status === "exceeded_blocked" || status === "exceeded_latched" || status === "exceeded") return "danger";
    if (status === "soft_exceeded" || status === "legacy_blocked" || status === "warning") return "warn";
    if (status === "ok") return "ok";
    return "mute";
  }

  function budgetNumText(value) {
    if (value === null || value === undefined || value === "" || !isFinite(Number(value))) return "—";
    return fmtNum(Number(value));
  }

  function budgetWallText(ms) {
    if (ms === null || ms === undefined || ms === "" || !isFinite(Number(ms))) return "—";
    var n = Math.max(0, Number(ms));
    if (n < 1000) return Math.round(n) + "ms";
    if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + "s";
    if (n < 3600000) return (n / 60000).toFixed(1) + " 分钟";
    return (n / 3600000).toFixed(1) + " 小时";
  }

  function budgetLimitsText(b) {
    var limits = b && b.limits && typeof b.limits === "object" ? b.limits : {};
    var tokenPart = limits.maxTotalTokens === null || limits.maxTotalTokens === undefined
      ? "token 软上限 已取消（仅保留墙钟硬上限）"
      : "token 软上限（软信号，不阻断）" + budgetNumText(limits.maxTotalTokens);
    return tokenPart + " · 墙钟硬上限 " + budgetWallText(limits.maxWallMs);
  }

  function budgetSpentText(b) {
    var spent = b && b.spent && typeof b.spent === "object" ? b.spent : {};
    var unknown = num(spent.unknownReceipts);
    var text = "实时累计毛耗（含 cacheRead；uncachedInput+cacheRead+cacheWrite+output）tokens " + budgetNumText(spent.tokens);
    if (spent.knownTokens !== undefined && spent.knownTokens !== null) text += "（known " + budgetNumText(spent.knownTokens) + "）";
    if (unknown > 0) text += " · 含 unknown " + fmtNum(unknown) + " 笔（实际可能更高，以下界计）";
    var active = spent.activeWallMs !== undefined ? spent.activeWallMs : spent.activeMs;
    text += " · 活动墙钟 " + budgetWallText(active);
    return text;
  }

  function budgetWarningText(b) {
    if (!b) return "";
    var parts = [];
    if (b.status === "warning" || b.warning80) parts.push("已达 80% 警告阈值");
    var w = b.warnings && typeof b.warnings === "object" ? b.warnings : null;
    if (w) {
      if (w.tokens && typeof w.tokens === "object" && w.tokens.reached === true) parts.push("tokens 80% 警告");
      if (w.wall && typeof w.wall === "object" && w.wall.reached === true) parts.push("墙钟 80% 警告");
    }
    return parts.join(" · ");
  }

  function budgetOverrunText(b) {
    var o = b && b.overrunAtTrip && typeof b.overrunAtTrip === "object" ? b.overrunAtTrip : (b && b.hardTrip && b.hardTrip.overrunAtTrip && typeof b.hardTrip.overrunAtTrip === "object" ? b.hardTrip.overrunAtTrip : null);
    if (!o) return "";
    var parts = [];
    if (num(o.tokens) > 0) parts.push("触顶时点快照超支 tokens " + budgetNumText(o.tokens));
    if (num(o.wallMs) > 0) parts.push("硬墙触顶时超支墙钟 " + budgetWallText(o.wallMs));
    return parts.join(" · ");
  }

  function budgetBadgeFor(campaign, field) {
    var b = campaignBudget(campaign);
    if (!b) return null;
    var status = b.status || (b.enabled ? "ok" : "");
    var chip = badge(budgetStatusText(status), budgetTone(status));
    chip.setAttribute("data-field", field || "budget-badge");
    chip.setAttribute("data-budget-status", status);
    chip.title = budgetLimitsText(b) + " · " + budgetSpentText(b);
    return chip;
  }

  function budgetSummaryLine(b) {
    if (!b) return "";
    var parts = [budgetLimitsText(b), budgetSpentText(b)];
    var over = budgetOverrunText(b);
    if (over) parts.push(over);
    if (b.coverage && b.coverage.reliable === false) parts.push("收据覆盖不可靠（" + (b.coverage.status || "unknown") + "）");
    return parts.join(" · ");
  }

  function closeBudgetForm() {
    dock.budgetForm = null;
    render();
  }

  function openBudgetForm(campaign) {
    if (!campaign || !campaign.id) return;
    if (dock.budgetForm && dock.budgetForm.campaignId === campaign.id) { closeBudgetForm(); return; }
    var b = campaignBudget(campaign);
    var limits = b && b.limits && typeof b.limits === "object" ? b.limits : {};
    dock.budgetForm = {
      campaignId: campaign.id,
      maxTotalTokens: limits.maxTotalTokens === undefined || limits.maxTotalTokens === null ? "" : String(limits.maxTotalTokens),
      maxWallMs: limits.maxWallMs === undefined || limits.maxWallMs === null ? "" : String(limits.maxWallMs),
      reason: "",
      confirmLower: false,
      busy: false,
      error: null,
      result: null
    };
    dock.budgetNotice = null;
    render();
  }

  function submitBudgetForm(campaign) {
    var form = dock.budgetForm;
    if (!form || !campaign || form.campaignId !== campaign.id || form.busy) return;
    form.error = null;
    form.result = null;
    var reason = String(form.reason || "").trim();
    var tokensRaw = String(form.maxTotalTokens === undefined || form.maxTotalTokens === null ? "" : form.maxTotalTokens).trim();
    var wallRaw = String(form.maxWallMs === undefined || form.maxWallMs === null ? "" : form.maxWallMs).trim();
    if (!reason) { form.error = "请填写调整理由（必填）"; render(); return; }
    if (!tokensRaw && !wallRaw) { form.error = "请至少填写 tokens 上限或墙钟上限之一（绝对新上限）"; render(); return; }
    function positiveInt(raw, label) {
      if (!raw) return null;
      if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) { form.error = label + " 必须是正整数"; return undefined; }
      return Number(raw);
    }
    var tokens = positiveInt(tokensRaw, "tokens 上限");
    if (tokens === undefined) { render(); return; }
    var wall = positiveInt(wallRaw, "墙钟上限（毫秒）");
    if (wall === undefined) { render(); return; }
    var body = { campaignId: campaign.id, reason: reason };
    if (tokens !== null) body.maxTotalTokens = tokens;
    if (wall !== null) body.maxWallMs = wall;
    if (form.confirmLower === true) body.confirmLower = true;
    form.busy = true;
    render();
    api("/api/campaign/budget/adjust", { method: "POST", body: body }).then(function (result) {
      if (dock.budgetForm !== form) return;
      form.busy = false;
      if (!result || result.ok === false) {
        var msg = pickErrorText(result, 200) || (result && result.code) || "预算调整失败";
        form.error = actionErrorText({ message: msg });
        notify("预算调整失败：" + form.error, "danger");
        render();
        return;
      }
      form.result = result.budget && typeof result.budget === "object" ? result.budget : null;
      form.error = null;
      form.reason = "";
      form.confirmLower = false;
      dock.budgetNotice = "预算已调整" + (form.result ? "：" + budgetStatusText(form.result.status) + " · " + budgetLimitsText(form.result) : "");
      notify(dock.budgetNotice, "ok");
      render();
      loadState({ quiet: true });
    }).catch(function (error) {
      if (dock.budgetForm !== form) return;
      form.busy = false;
      form.error = actionErrorText(error);
      notify("预算调整失败：" + form.error, "danger");
      render();
    });
  }

  // ---------- W71：预设 / 有效 canary / maxFixRounds 来源（仅展示已投影字段） ----------
  function campaignPlan(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    if (campaign.plan && typeof campaign.plan === "object") return campaign.plan;
    if (campaign.projected && campaign.projected.plan && typeof campaign.projected.plan === "object") return campaign.projected.plan;
    return null;
  }

  var CANARY_REASON_LABELS = {
    disabled_by_policy: "策略禁用",
    multi_unit: "多单元启用",
    single_unit: "单单元不适用",
    explicitly_disabled: "显式关闭",
    explicitly_enabled: "显式开启"
  };

  function canaryText(canary) {
    if (canary === undefined || canary === null) return "";
    if (typeof canary === "boolean") return "有效 canary：" + (canary ? "开启" : "关闭");
    if (typeof canary !== "object") return "";
    var parts = [];
    if (typeof canary.effective === "boolean") parts.push("有效 canary：" + (canary.effective ? "开启" : "关闭"));
    if (typeof canary.requested === "boolean") parts.push("请求：" + (canary.requested ? "开" : "关"));
    if (canary.reason) parts.push(CANARY_REASON_LABELS[canary.reason] || String(canary.reason));
    return parts.join(" · ");
  }

  function maxFixRoundsSourceText(source) {
    if (!source) return "";
    var s = String(source);
    if (s === "explicit") return "显式指定";
    if (s === "legacy") return "旧版默认";
    if (s.indexOf("preset:") === 0) return "预设 " + s.slice("preset:".length);
    if (s.indexOf("default:") === 0) return "默认 " + s.slice("default:".length);
    return s;
  }

  function campaignPlanRows(campaign) {
    var plan = campaignPlan(campaign) || {};
    var proj = campaign && campaign.projected && typeof campaign.projected === "object" ? campaign.projected : {};
    var rows = [];
    var preset = plan.preset !== undefined && plan.preset !== null ? plan.preset : (campaign && campaign.preset !== undefined && campaign.preset !== null ? campaign.preset : proj.preset);
    if (preset) {
      var presetText = "";
      if (typeof preset === "string") presetText = preset;
      else if (typeof preset === "object") presetText = String(preset.id || preset.name || "") + (preset.version ? "@" + preset.version : "");
      if (presetText) rows.push({ key: "预设", value: presetText, field: "campaign-preset" });
    }
    var defaultsVersion = plan.defaultsVersion !== undefined && plan.defaultsVersion !== null ? plan.defaultsVersion : (campaign && campaign.defaultsVersion !== undefined && campaign.defaultsVersion !== null ? campaign.defaultsVersion : proj.defaultsVersion);
    if (defaultsVersion !== undefined && defaultsVersion !== null && defaultsVersion !== "") rows.push({ key: "默认值版本", value: String(defaultsVersion), field: "campaign-defaults-version" });
    var canary = plan.canary !== undefined && plan.canary !== null ? plan.canary : (campaign && campaign.canary !== undefined && campaign.canary !== null ? campaign.canary : proj.canary);
    var cText = canaryText(canary);
    if (cText) rows.push({ key: "Canary", value: cText, field: "campaign-canary" });
    var maxFix = plan.maxFixRounds !== undefined && plan.maxFixRounds !== null ? plan.maxFixRounds : (campaign && campaign.maxFixRounds !== undefined && campaign.maxFixRounds !== null ? campaign.maxFixRounds : proj.maxFixRounds);
    var source = plan.maxFixRoundsSource || (campaign && (campaign.maxFixRoundsSource || campaign.fixRoundsSource)) || proj.maxFixRoundsSource || "";
    if (maxFix !== undefined && maxFix !== null) {
      var mText = "maxFixRounds=" + String(maxFix);
      if (source) mText += "（来源：" + maxFixRoundsSourceText(source) + "）";
      rows.push({ key: "修复轮次上限", value: mText, field: "campaign-max-fix-rounds" });
    } else if (source) {
      rows.push({ key: "修复轮次上限来源", value: maxFixRoundsSourceText(source), field: "campaign-max-fix-rounds-source" });
    }
    return rows;
  }

  function reportDeliveryState(report) {
    if (!report || typeof report !== "object") return "";
    return typeof report.deliveryState === "string" ? report.deliveryState.trim().toLowerCase() : "";
  }

  // P0 汇报要人类确认：引擎只对显式 unacked 计时，旧数据（无 ackState）仍可补确认。
  function reportAckState(report) {
    if (!report || typeof report !== "object") return "";
    if (report.ackState === "acked") return "acked";
    if (report.ackState === "unacked") return "unacked";
    return "";
  }

  function isUnackedP0(report) {
    return !!(report && typeof report === "object" && report.kind === "p0" && reportAckState(report) !== "acked");
  }

  function unackedP0Count(campaign) {
    var reports = campaign && Array.isArray(campaign.reports) ? campaign.reports : [];
    var count = 0;
    for (var i = 0; i < reports.length; i += 1) {
      if (isUnackedP0(reports[i])) count += 1;
    }
    return count;
  }

  // summary 的 reports 是 {pending,failed,total}；详情的 reports 是数组，按 deliveryState 现算。
  function reportCountsOf(source) {
    var reports = source && source.reports;
    var counts = { total: 0, pending: 0, failed: 0, inbox: 0 };
    if (Array.isArray(reports)) {
      reports.forEach(function (report) {
        if (!report || typeof report !== "object") return;
        counts.total += 1;
        var state = reportDeliveryState(report);
        if (state === "failed") counts.failed += 1;
        else if (state === "pending" || state === "retrying") counts.pending += 1;
        else if (state === "inbox") counts.inbox += 1;
      });
      return counts;
    }
    if (reports && typeof reports === "object") {
      counts.total = num(reports.total);
      counts.pending = num(reports.pending);
      counts.failed = num(reports.failed);
      counts.inbox = num(reports.inbox);
    }
    return counts;
  }

  function campaignReportCounts(campaign) {
    var cached = campaign && campaign.reportCounts;
    if (cached && typeof cached === "object") {
      return { total: num(cached.total), pending: num(cached.pending), failed: num(cached.failed), inbox: num(cached.inbox) };
    }
    return reportCountsOf(campaign);
  }

  function reportCountsBadge(counts) {
    if (!counts || counts.total <= 0) return null;
    var failed = num(counts.failed);
    var inbox = num(counts.inbox);
    var chip = badge("汇报 " + counts.total
      + (inbox > 0 ? " · 入箱 " + inbox : "")
      + (failed > 0 ? " · 失败 " + failed : ""), failed > 0 ? "danger" : "mute");
    chip.setAttribute("data-reports-total", String(counts.total));
    chip.setAttribute("data-reports-failed", String(failed));
    chip.setAttribute("data-reports-inbox", String(inbox));
    chip.title = failed > 0
      ? "有 " + failed + " 条项目负责人汇报未投递给 agent"
      : (inbox > 0 ? "其中 " + inbox + " 条已入项目负责人收件箱（不推送宿主）" : "项目负责人汇报已投递");
    return chip;
  }

  function reportDeliveryChip(report) {
    var state = reportDeliveryState(report);
    var isP0 = !!(report && report.kind === "p0");
    var acked = isP0 && reportAckState(report) === "acked";
    if (!state && !isP0) return null;
    var label = state ? ("汇报" + (REPORT_DELIVERY_LABELS[state] || state)) : "汇报";
    if (isP0) label += acked ? " · 已确认" : " · 未确认";
    var chip = badge(label, state ? (REPORT_DELIVERY_TONES[state] || "mute") : (acked ? "ok" : "warn"));
    chip.setAttribute("data-delivery-state", state || "none");
    if (isP0) chip.setAttribute("data-ack-state", acked ? "acked" : "unacked");
    if (report.deliveryError) chip.title = "投递失败：" + String(report.deliveryError);
    else if (state === "inbox") chip.title = "已进入项目负责人收件箱，不推送宿主";
    else if (report.hostNotified === false) chip.title = "宿主未收到投递通知";
    else if (isP0 && !acked) chip.title = "P0 汇报需要人类确认已读（确认后不再计入未确认）";
    return chip;
  }

  // 影子子代理：observedSubagents 可能是数组（观测明细）或数字（summary 只给数量）。
  function normalizeObservedSubagents(value) {
    if (Array.isArray(value)) return value.slice();
    if (typeof value === "number" && isFinite(value)) return Math.max(0, Math.floor(value));
    if (value && typeof value === "object" && Array.isArray(value.items)) return value.items.slice();
    return [];
  }

  function observedSubagentArray(campaign) {
    var value = campaign && campaign.observedSubagents;
    if (!Array.isArray(value)) return [];
    return value.filter(function (item) { return item && typeof item === "object"; });
  }

  function observedSubagentCount(campaign) {
    var value = campaign && campaign.observedSubagents;
    if (Array.isArray(value)) return value.length;
    if (typeof value === "number" && isFinite(value) && value > 0) return Math.floor(value);
    return 0;
  }

  function observedSubagentLabel(item) {
    var label = item && typeof item.label === "string" ? item.label.trim() : "";
    if (label) return label;
    var name = item && typeof item.name === "string" ? item.name.trim() : "";
    if (name) return name;
    var id = observedSubagentId(item);
    return id ? id.slice(-8) : "未知子代理";
  }

  // W41 影子子代理形状：{ subagentId, parentSessionId, label, activity:"running"|"inactive", at }；旧形状只有 id。
  function observedSubagentId(item) {
    if (!item || typeof item !== "object") return "";
    if (item.id !== undefined && item.id !== null && String(item.id) !== "") return String(item.id);
    if (item.subagentId !== undefined && item.subagentId !== null && String(item.subagentId) !== "") return String(item.subagentId);
    return "";
  }

  // 只观测、不治理：running→运行中 / inactive→已停止；没有 activity 的旧观测项不渲染活动徽标。
  function observedSubagentActivityBadge(item) {
    var activity = item && typeof item.activity === "string" ? item.activity.trim() : "";
    if (!activity) return null;
    var view = activity === "running" ? { label: "运行中", tone: "ok" }
      : (activity === "inactive" ? { label: "已停止", tone: "mute" } : { label: activity, tone: "warn" });
    var chip = badge(view.label, view.tone);
    chip.className += " ac-observed-activity";
    chip.setAttribute("data-activity", activity);
    chip.title = "观测到的活动状态：" + activity + "（仅观测，不代表受治理的执行状态）";
    return chip;
  }

  function observedSubagentMetaText(item) {
    var parts = [];
    if (item && item.mode !== undefined && item.mode !== null && item.mode !== "") parts.push("执行体 " + String(item.mode));
    if (item && item.depth !== undefined && item.depth !== null && item.depth !== "") parts.push("深度 " + String(item.depth));
    if (item && item.nodeId) parts.push("节点 " + String(item.nodeId));
    return parts.join(" · ");
  }

  // ---------- W41：纳管（adoption）/ 证据等级 ----------
  // 只做展示：attach→「原生纳管」、auto→「自动纳管」、evidence→「事后追认」；run 或缺 adoption 不显示纳管徽章。
  var ADOPTION_MODE_BADGES = {
    attach: { label: "原生纳管", tone: "ok" },
    auto: { label: "自动纳管", tone: "ok" },
    evidence: { label: "事后追认", tone: "warn" }
  };
  var EVIDENCE_GRADE_VALUES = {
    attached: "纳管后核验",
    "evidence-only": "仅追认",
    governed: "治理内产生"
  };

  function adoptionOf(campaign) {
    var value = campaign && campaign.adoption;
    return value && typeof value === "object" ? value : null;
  }

  function adoptionBadges(campaign) {
    var out = [];
    var adoption = adoptionOf(campaign);
    if (!adoption) return out;
    var mode = typeof adoption.mode === "string" ? adoption.mode.trim() : "";
    var view = ADOPTION_MODE_BADGES[mode];
    if (view) {
      var chip = badge(view.label, view.tone);
      chip.className += " ac-adoption-badge";
      chip.setAttribute("data-adoption-mode", mode);
      if (adoption.governedFrom) chip.title = "自 " + String(adoption.governedFrom) + " 起纳入治理";
      out.push(chip);
    }
    if (adoption.preAttachUngoverned === true) {
      var warn = badge("纳管前未受治理", "warn");
      warn.className += " ac-adoption-preattach";
      warn.setAttribute("data-pre-attach-ungoverned", "1");
      warn.title = "纳管前已发生的执行未受治理约束，仅从 governedFrom 起纳入治理";
      out.push(warn);
    }
    return out;
  }

  // attached→「纳管后核验」/ evidence-only→「仅追认」/ governed→「治理内产生」，原文附英文原值。
  function evidenceGradeText(adoption) {
    if (!adoption) return null;
    var grade = typeof adoption.evidenceGrade === "string" ? adoption.evidenceGrade.trim() : "";
    if (!grade) return null;
    var label = EVIDENCE_GRADE_VALUES[grade];
    return label ? label + "（" + grade + "）" : grade;
  }

  function modeLabel(mode) {
    var key = typeof mode === "string" ? mode.trim().toLowerCase() : "";
    return NODE_MODE_LABELS[key] || "";
  }

  // 执行体视图优先级：expectedMode/actualMode（真实运行事实）→ sessionMode（旧字段兜底）→ 不显示。
  function nodeModeView(node) {
    if (!node) return null;
    var expectedRaw = typeof node.expectedMode === "string" ? node.expectedMode.trim() : "";
    var actualRaw = typeof node.actualMode === "string" ? node.actualMode.trim() : "";
    var expected = modeLabel(expectedRaw) || expectedRaw;
    var actual = modeLabel(actualRaw) || actualRaw;
    if (expectedRaw && actualRaw) {
      if (expectedRaw.toLowerCase() !== actualRaw.toLowerCase()) {
        return {
          label: expected + "→" + actual,
          tone: "danger",
          title: "期望执行体：" + expected + "；实际执行体：" + actual
        };
      }
      return { label: actual, tone: "mute", title: "执行体：" + actual + "（实际运行）" };
    }
    if (actualRaw) return { label: actual, tone: "mute", title: "执行体：" + actual + "（实际运行）" };
    if (expectedRaw) return { label: expected + "（未运行）", tone: "mute", title: "期望执行体：" + expected + "；尚无实际运行记录" };
    var fallback = typeof node.sessionMode === "string" ? node.sessionMode.trim().toLowerCase() : "";
    if (fallback === "subagent") {
      return {
        label: "子代理",
        tone: node.modeFallbackReason ? "warn" : "mute",
        title: node.modeFallbackReason ? "subagent 不可用：" + String(node.modeFallbackReason) : "执行体：子代理（来自 sessionMode）"
      };
    }
    if (fallback === "session") {
      return {
        label: node.modeFallbackReason ? "会话（回退）" : "会话",
        tone: node.modeFallbackReason ? "warn" : "mute",
        title: node.modeFallbackReason ? "subagent 不可用，已回退会话：" + String(node.modeFallbackReason) : "执行体：会话（来自 sessionMode）"
      };
    }
    return null;
  }

  function nodeModeBadge(node) {
    var view = nodeModeView(node);
    if (!view) return null;
    var chip = badge(view.label, view.tone);
    chip.className += " ac-node-mode";
    chip.setAttribute("data-mode", view.label);
    if (node.expectedMode) chip.setAttribute("data-expected-mode", String(node.expectedMode));
    if (node.actualMode) chip.setAttribute("data-actual-mode", String(node.actualMode));
    chip.title = view.title;
    return chip;
  }

  // W41：节点运行在宿主原生会话（sessionMode="native"）或带节点级纳管记录（adoption）时标注。
  function nodeNativeSessionBadge(node) {
    if (!node || typeof node !== "object") return null;
    var mode = typeof node.sessionMode === "string" ? node.sessionMode.trim().toLowerCase() : "";
    var adoption = node.adoption && typeof node.adoption === "object" ? node.adoption : null;
    if (mode !== "native" && !adoption) return null;
    var chip = badge("原生会话", "ok");
    chip.className += " ac-node-native";
    chip.setAttribute("data-native-session", "1");
    if (adoption && adoption.mode) chip.setAttribute("data-node-adoption-mode", String(adoption.mode));
    chip.title = mode === "native" ? "节点运行在宿主原生会话中（sessionMode=native）" : "节点带有纳管记录（adoption）";
    return chip;
  }

  // ---------- W68：受管 lead 团队（只读展示；外部文本只进 textContent） ----------
  function teamViewOf(node) {
    if (!node || typeof node !== "object") return null;
    if (PM && typeof PM.teamView === "function") {
      try {
        return PM.teamView(node.team, node);
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  function nodeTeamBadge(node) {
    var view = teamViewOf(node);
    if (!view || !view.badgeText) return null;
    var chip = badge(view.badgeText, "mute");
    chip.className += " ac-node-team-badge";
    chip.setAttribute("data-field", "node-team-badge");
    chip.title = view.hasTeam ? "受管 lead 团队（只读展示）" : "受管 lead：尚未观测到成员";
    return chip;
  }

  function nodeTeamViolationBadge(node) {
    var view = teamViewOf(node);
    if (!view || !view.warningText) return null;
    var chip = badge(view.warningText, "warn");
    chip.className += " ac-node-team-warning";
    chip.setAttribute("data-field", "node-team-violations");
    chip.title = "团队治理违规 " + view.violationCount + " 条";
    return chip;
  }

  function appendNodeTeamBadges(parent, node) {
    if (!parent) return;
    appendIf(parent, nodeTeamBadge(node));
    appendIf(parent, nodeTeamViolationBadge(node));
  }

  function teamTokenText(tokens) {
    return "in " + fmtNum(tokens.input) + " / out " + fmtNum(tokens.output);
  }

  function renderNodeTeam(view) {
    if (!view || !view.hasTeam) return null;
    var details = h("details", "ac-details ac-node-team");
    details.setAttribute("data-key", "node-team");
    details.setAttribute("data-field", "node-team");
    details.open = true;
    details.appendChild(h("summary", null, "受管团队"));

    var statusBits = ["状态：" + view.statusLabel];
    if (view.resultLabel) statusBits.push("结果：" + view.resultLabel);
    if (view.closeReason) statusBits.push("关闭原因：" + view.closeReason);
    details.appendChild(h("div", "ac-team-status ac-inline-note", statusBits.join(" · ")));

    var totals = h("div", "ac-team-totals");
    if (view.tokens) totals.appendChild(h("div", "ac-team-total", "团队合计 tokens：" + teamTokenText(view.tokens)));
    if (view.leadTokens) totals.appendChild(h("div", "ac-team-lead-tokens", "lead 自身 tokens：" + teamTokenText(view.leadTokens)));
    if (view.memberTokens) totals.appendChild(h("div", "ac-team-member-tokens", "成员合计 tokens：" + teamTokenText(view.memberTokens)));
    if (totals.childNodes.length) details.appendChild(totals);

    if (!view.members.length) {
      details.appendChild(h("div", "ac-team-empty ac-inline-note", "尚未观测到成员"));
    } else {
      var list = h("div", "ac-team-members");
      list.setAttribute("data-field", "node-team-members");
      view.members.forEach(function (member, index) {
        var row = h("div", "ac-team-member");
        row.setAttribute("data-member-order", String(member.order !== null ? member.order : index + 1));
        var main = h("div", "ac-team-member-main");
        main.appendChild(h("span", "ac-team-member-name", member.label));
        main.appendChild(badge(member.activityLabel, member.activity === "running" ? "run" : "mute"));
        main.appendChild(badge(member.surfaceLabel, member.surfaceFailed ? "bad" : "mute"));
        row.appendChild(main);
        var metaBits = [];
        if (member.tokens) metaBits.push("tokens " + teamTokenText(member.tokens));
        if (member.actualModel) metaBits.push("模型 " + member.actualModel);
        if (metaBits.length) row.appendChild(h("div", "ac-team-member-meta", metaBits.join(" · ")));
        if (member.surfaceFailed && member.surfaceError) row.appendChild(h("div", "ac-team-member-error", "裁剪错误：" + member.surfaceError));
        list.appendChild(row);
      });
      details.appendChild(list);
      if (view.membersTruncated || view.memberCount > view.members.length) {
        details.appendChild(h("div", "ac-team-truncated ac-inline-note", "仅展示已返回的 " + view.members.length + " 名成员（共 " + view.memberCount + " 名）"));
      }
    }

    if (view.violations.length) {
      var violations = h("div", "ac-team-violations");
      violations.setAttribute("data-field", "node-team-violations-list");
      violations.appendChild(h("div", "ac-team-subtitle", "治理违规 " + view.violations.length));
      view.violations.forEach(function (item) {
        var parts = [];
        if (item.code) parts.push(item.code);
        if (item.message) parts.push(item.message);
        violations.appendChild(h("div", "ac-team-violation", parts.join("：") || "违规记录"));
      });
      details.appendChild(violations);
    }

    if (view.rejected && view.rejected.count) {
      var rejected = h("div", "ac-team-rejected");
      rejected.setAttribute("data-field", "node-team-rejected");
      rejected.appendChild(h("div", "ac-team-subtitle", "超限/拒绝：" + view.rejected.count + " 名"));
      view.rejected.items.forEach(function (item) {
        var parts = [];
        if (item.code) parts.push(item.code);
        if (item.message) parts.push(item.message);
        if (parts.length) rejected.appendChild(h("div", "ac-team-rejected-item", parts.join("：")));
      });
      details.appendChild(rejected);
    }
    return details;
  }

  // ---------- W27：集群总览与多维筛选（只读展示，数字全部来自服务端 summary） ----------
  // 面板不推断任务数量，也不给缺失的拓扑/风险补默认值：缺字段统一归到「未标注」并计入全量。
  var UNKNOWN_GROUP = "未标注";
  var NEEDS_ME_LABEL = "需要我";

  function campaignTopologyKey(campaign) {
    var value = campaign && campaign.topology;
    var text = typeof value === "string" ? value : (value === undefined || value === null ? "" : String(value));
    return text.trim() || UNKNOWN_GROUP;
  }

  function campaignRiskKey(campaign) {
    var value = campaign && campaign.risk;
    var text = typeof value === "string" ? value : (value === undefined || value === null ? "" : String(value));
    return text.trim() || UNKNOWN_GROUP;
  }

  function campaignPermissionKey(campaign) {
    return campaignPermissionView(campaign).permission;
  }

  // 「需要我」：等待人类、有未回答问题、或有未决审批（与待决策口径一致）。
  function campaignNeedsMe(campaign) {
    if (!campaign) return false;
    if (campaign.status === "awaiting-human") return true;
    return num(campaign.openQuestions) > 0 || num(campaign.pendingApprovals) > 0;
  }

  function clusterDistribution(campaigns, keyOf) {
    var counts = Object.create(null);
    var order = [];
    (Array.isArray(campaigns) ? campaigns : []).forEach(function (campaign) {
      var key = keyOf(campaign);
      if (!(key in counts)) {
        counts[key] = 0;
        order.push(key);
      }
      counts[key] += 1;
    });
    order.sort(function (a, b) {
      if (a === UNKNOWN_GROUP) return 1;
      if (b === UNKNOWN_GROUP) return -1;
      if (a === b) return 0;
      return a < b ? -1 : 1;
    });
    return order.map(function (key) { return { key: key, count: counts[key] }; });
  }

  function summarizeCampaigns() {
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    return all.filter(campaignMatchesArchiveView).map(projectCampaign).filter(Boolean);
  }

  function clusterOverview(campaigns) {
    var list = Array.isArray(campaigns) ? campaigns : [];
    var overview = {
      total: list.length,
      running: 0,
      awaitingHuman: 0,
      blocked: 0,
      completed: 0,
      needsMe: 0,
      topology: clusterDistribution(list, campaignTopologyKey),
      risk: clusterDistribution(list, campaignRiskKey),
      permission: clusterDistribution(list, campaignPermissionKey)
    };
    list.forEach(function (campaign) {
      if (campaign.status === "running" || campaign.status === "listening") overview.running += 1;
      if (campaign.status === "awaiting-human") overview.awaitingHuman += 1;
      if (campaign.status === "blocked") overview.blocked += 1;
      if (campaign.status === "completed") overview.completed += 1;
      if (campaignNeedsMe(campaign)) overview.needsMe += 1;
    });
    return overview;
  }

  function campaignMatchesClusterFilters(campaign) {
    if (!campaign) return false;
    if (dock.needsMeOnly && !campaignNeedsMe(campaign)) return false;
    if (dock.topologyFilter && dock.topologyFilter !== "all" && campaignTopologyKey(campaign) !== dock.topologyFilter) return false;
    if (dock.riskFilter && dock.riskFilter !== "all" && campaignRiskKey(campaign) !== dock.riskFilter) return false;
    if (dock.permissionFilter && dock.permissionFilter !== "all" && campaignPermissionKey(campaign) !== dock.permissionFilter) return false;
    return true;
  }

  function hasDisplayFilters() {
    return dock.listFilter !== "all"
      || dock.needsMeOnly === true
      || (dock.topologyFilter || "all") !== "all"
      || (dock.riskFilter || "all") !== "all"
      || (dock.permissionFilter || "all") !== "all"
      || (dock.archiveFilter || "hide") !== "hide"
      || (dock.supervisorFilter || "all") !== "all"
      || !!String(dock.listQuery || "").trim();
  }

  // 与 hasDisplayFilters 的区别：归档「隐藏」是默认展示口径，不算用户筛选。
  // 空列表首屏要区分「真的没任务」和「筛选后没结果」，不能用带归档默认值的那个。
  function hasActiveDisplayFilters() {
    return dock.listFilter !== "all"
      || dock.needsMeOnly === true
      || (dock.topologyFilter || "all") !== "all"
      || (dock.riskFilter || "all") !== "all"
      || (dock.permissionFilter || "all") !== "all"
      || (dock.supervisorFilter || "all") !== "all"
      || !!String(dock.listQuery || "").trim();
  }

  // 服务端 /api/state 的 counts 是全量状态计数；只有「全部范围 + 无筛选」时才与列表同口径。
  function serverStatusCounts() {
    if (!dock.list || !dock.list.counts || typeof dock.list.counts !== "object") return null;
    if ((dock.scope || "all") !== "all") return null;
    if (hasActiveDisplayFilters()) return null;
    return dock.list.counts;
  }

  function clearDisplayFilters() {
    dock.listFilter = "all";
    dock.topologyFilter = "all";
    dock.riskFilter = "all";
    dock.permissionFilter = "all";
    dock.archiveFilter = "hide";
    dock.supervisorFilter = "all";
    dock.needsMeOnly = false;
    dock.listQuery = "";
    dock.listShown = LIST_PAGE;
    saveViewState();
    render();
  }

  function toggleNeedsMe() {
    dock.needsMeOnly = !dock.needsMeOnly;
    dock.listShown = LIST_PAGE;
    saveViewState();
    render();
  }

  function infoRow(key, value, errorStyle) {
    var row = h("div", "ac-inspector-row");
    row.appendChild(h("span", "ac-inspector-key", key));
    var val = h("span", "ac-inspector-val" + (errorStyle ? " ac-error" : ""));
    if (typeof win.Node === "function" && value instanceof win.Node) val.appendChild(value);
    else val.textContent = value === undefined || value === null || value === "" ? "—" : String(value);
    row.appendChild(val);
    return row;
  }

  function num(value) {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  }

  function fmtNum(value) {
    var n = Number(value);
    if (!isFinite(n)) return "0";
    n = Math.round(n);
    var text = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (n < 0 ? "-" : "") + text;
  }

  // units 有两种合法形状：campaign 投影后的 "accepted/total" 字符串，或原始 units 数组。
  // 直接 fmtNum("1/1") 会变成 0，所以详情 KPI 统一走这里。
  function fmtUnits(value) {
    if (Array.isArray(value)) {
      var accepted = 0;
      for (var i = 0; i < value.length; i++) {
        if (value[i] && value[i].status === "accepted") accepted += 1;
      }
      return accepted + "/" + value.length;
    }
    if (typeof value === "string" && value.indexOf("/") >= 0) return value;
    if (value === null || value === undefined || value === "") return "0/0";
    return fmtNum(value);
  }

  function fmtTokens(tokens) {
    return fmtNum(num(tokens && tokens.input) + num(tokens && tokens.output));
  }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || !isFinite(Number(ms))) return "—";
    var total = Math.max(0, Math.round(Number(ms) / 1000));
    if (total < 60) return "<1 分钟";
    var minutes = Math.floor(total / 60);
    if (minutes < 60) return minutes + " 分钟";
    var hours = Math.floor(minutes / 60);
    return hours + " 小时 " + (minutes % 60) + " 分";
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function asDate(value) {
    if (!value) return null;
    var d = value instanceof Date ? value : new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  function timeText(value) {
    var d = asDate(value);
    if (!d) return "—";
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  function dateTimeText(value) {
    var d = asDate(value);
    if (!d) return "—";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + timeText(d);
  }

  function timeAgo(value) {
    var d = asDate(value);
    if (!d) return "";
    var diff = Date.now() - d.getTime();
    if (diff < 0) return "刚刚";
    var sec = Math.floor(diff / 1000);
    if (sec < 60) return sec + " 秒前";
    var min = Math.floor(sec / 60);
    if (min < 60) return min + " 分钟前";
    var hour = Math.floor(min / 60);
    if (hour < 24) return hour + " 小时前";
    var day = Math.floor(hour / 24);
    if (day < 30) return day + " 天前";
    return dateTimeText(value).slice(0, 10);
  }

  function shortId(id) {
    return String(id || "").replace(/^campaign-/, "").slice(0, 10);
  }

  // ---------- 项目负责人实例（多任务并行）：campaign.supervisor = {sessionId, agent} ----------
  // 每条任务由某个项目负责人会话创建；同一会话的任务归为同一「项目负责人实例」。
  function campaignSupervisor(campaign) {
    var sup = campaign && campaign.supervisor;
    if (!sup || typeof sup !== "object") return null;
    var sessionId = typeof sup.sessionId === "string" ? sup.sessionId : "";
    // 服务端 command.js 落的是 {sessionId, name}；ledger 摘要投影成 {sessionId, agent}，两种都认。
    var agent = typeof sup.agent === "string" ? sup.agent : (typeof sup.name === "string" ? sup.name : "");
    if (!sessionId && !agent) return null;
    return { sessionId: sessionId, agent: agent };
  }

  function supervisorKey(campaign) {
    var sup = campaignSupervisor(campaign);
    if (!sup) return "__unbound__";
    if (sup.sessionId) return "s:" + sup.sessionId;
    return "a:" + sup.agent;
  }

  function supervisorShortText(campaign) {
    var sup = campaignSupervisor(campaign);
    if (!sup) return "未绑定";
    // DSH 会话 ID 都带 "session-" 前缀，取前 8 位会全部显示成 "session-"；
    // 统一取末 8 位（无前缀也取末 8），保证不同项目负责人会话可区分。
    return sup.sessionId ? String(sup.sessionId).slice(-8) : String(sup.agent || "未知");
  }

  function supervisorFullText(campaign) {
    var sup = campaignSupervisor(campaign);
    if (!sup) return "未绑定（历史任务或非项目负责人创建）";
    var parts = [];
    if (sup.agent) parts.push(String(sup.agent));
    if (sup.sessionId) parts.push(String(sup.sessionId).slice(-8));
    return parts.join(" · ") || "未知项目负责人";
  }

  function filterBySupervisor(campaigns) {
    var filter = dock.supervisorFilter || "all";
    if (filter === "all") return campaigns;
    return campaigns.filter(function (campaign) { return supervisorKey(campaign) === filter; });
  }

  // ---------- W34：项目负责人归档（人类收纳维度，不删除任何任务/账本/会话） ----------
  function supervisorArchiveTable() {
    var table = dock.list && dock.list.archivedSupervisors;
    return table && typeof table === "object" ? table : {};
  }

  function supervisorIsArchived(key) {
    var result = Boolean(key) && Object.prototype.hasOwnProperty.call(supervisorArchiveTable(), key);
    return result;
  }

  /** 归档筛选：默认隐藏已归档；「只看已归档」用于回看与取消归档。 */
  function campaignPassesArchiveFilter(campaign) {
    var mode = dock.archiveFilter || "hide";
    if (mode === "all") return true;
    var archived = supervisorIsArchived(supervisorKey(campaign));
    return mode === "only" ? archived : !archived;
  }

  function archiveFilteredCampaigns(campaigns) {
    return (Array.isArray(campaigns) ? campaigns : []).filter(campaignPassesArchiveFilter);
  }

  /** 项目负责人 tab 计数：只受「项目负责人筛选 + 归档筛选」影响，不受搜索/状态筛选影响。 */
  function visibleSupervisorGroups() {
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    return supervisorGroups(archiveFilteredCampaigns(filterBySupervisor(all).filter(campaignMatchesArchiveView)));
  }

  function archivedSupervisorCount() {
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    return supervisorGroups(all).filter(function (group) { return supervisorIsArchived(group.key); }).length;
  }

  function supervisorGroups(campaigns) {
    var map = Object.create(null);
    var order = [];
    campaigns.forEach(function (campaign) {
      var key = supervisorKey(campaign);
      if (!map[key]) {
        map[key] = { key: key, count: 0, sample: campaign, campaigns: [], pending: 0, openQuestions: 0, updatedAt: 0, statuses: {} };
        order.push(key);
      }
      var group = map[key];
      group.count += 1;
      group.campaigns.push(campaign);
      group.pending += num(campaign.pendingApprovals);
      group.openQuestions += num(campaign.openQuestions);
      var updated = asDate(campaign.updatedAt || campaign.createdAt);
      if (updated && updated.getTime() > group.updatedAt) group.updatedAt = updated.getTime();
      if (campaign.status) group.statuses[campaign.status] = (group.statuses[campaign.status] || 0) + 1;
    });
    var groups = order.map(function (key) { return map[key]; });
    groups.sort(function (a, b) {
      if (a.key === "__unbound__") return 1;
      if (b.key === "__unbound__") return -1;
      return b.count - a.count;
    });
    return groups;
  }

  function supervisorGroupLabel(group) {
    if (group.key === "__unbound__") return "未绑定（" + group.count + "）";
    return "项目负责人 " + supervisorShortText(group.sample) + "（" + group.count + "）";
  }

  function taskPickerCampaigns() {
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    return filterBySupervisor(campaigns);
  }

  function taskOptionLabel(campaign) {
    var text = String(campaign && campaign.objective ? campaign.objective : "(无目标)");
    return shortId(campaign && campaign.id) + " · " + (text.length > 46 ? text.slice(0, 46) + "…" : text);
  }

  function supervisorSelect(extraClass) {
    var select = h("select", "ac-select" + (extraClass ? " " + extraClass : ""));
    select.setAttribute("data-field", "supervisor");
    select.title = "按项目负责人实例筛选任务（多任务并行时先选项目负责人）";
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    var groups = supervisorGroups(all);
    // 「全部项目负责人（N）」的 N 是项目负责人分组数（与页签/脚注同口径），不是任务数。
    select.appendChild(new Option("全部项目负责人（" + allVisibleSupervisorGroups().length + "）", "all"));
    groups.forEach(function (group) {
      // 归档项目负责人仍可被显式选中（用「只看已归档」或直接选），选项上标注，避免以为是活跃项目负责人。
      select.appendChild(new Option(supervisorGroupLabel(group) + (supervisorIsArchived(group.key) ? " · 已归档" : ""), group.key));
    });
    var current = dock.supervisorFilter || "all";
    var known = current === "all" || groups.some(function (group) { return group.key === current; });
    if (!known) select.appendChild(new Option("已选项目负责人（已无任务）", current));
    select.value = current;
    select.addEventListener("change", function () {
      dock.supervisorFilter = select.value || "all";
      dock.listShown = LIST_PAGE;
      var detailCampaign = dock.view === "detail" && dock.detail ? dock.detail.campaign : null;
      if (dock.view === "detail" && dock.supervisorFilter !== "all" && (!detailCampaign || supervisorKey(detailCampaign) !== dock.supervisorFilter)) {
        dock.selectedId = null;
        goView("list");
        return;
      }
      saveViewState();
      render();
    });
    return select;
  }

  function taskSelect() {
    var select = h("select", "ac-select ac-page-select");
    select.setAttribute("data-field", "page-task");
    select.title = "选择要查看的任务";
    var campaigns = taskPickerCampaigns();
    select.appendChild(new Option(campaigns.length ? "选择任务（" + campaigns.length + "）" : "该项目负责人暂无任务", ""));
    var selected = dock.view === "detail" ? dock.selectedId : null;
    var seen = false;
    campaigns.forEach(function (campaign) {
      if (!campaign || !campaign.id) return;
      if (campaign.id === selected) seen = true;
      select.appendChild(new Option(taskOptionLabel(campaign), campaign.id));
    });
    if (selected && !seen) {
      var known = dock.detail && dock.detail.campaign ? dock.detail.campaign : { id: selected };
      select.appendChild(new Option(taskOptionLabel(known), selected));
    }
    select.value = selected || "";
    select.addEventListener("change", function () {
      var next = select.value;
      if (next) openDetail(next);
      else if (dock.view === "detail") goView("list");
    });
    return select;
  }

  function naturalCompare(a, b) {
    var re = /(\d+)|(\D+)/g;
    var ax = String(a).match(re) || [];
    var bx = String(b).match(re) || [];
    for (var i = 0; i < Math.max(ax.length, bx.length); i += 1) {
      var aPart = ax[i] === undefined ? "" : ax[i];
      var bPart = bx[i] === undefined ? "" : bx[i];
      if (aPart === bPart) continue;
      var an = parseInt(aPart, 10);
      var bn = parseInt(bPart, 10);
      if (!isNaN(an) && !isNaN(bn)) return an - bn;
      return aPart < bPart ? -1 : 1;
    }
    return 0;
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] || String(status || "未知");
  }

  function campaignTone(status) {
    switch (status) {
      case "completed": return "ok";
      case "blocked": return "bad";
      case "running":
      case "listening": return "run";
      case "delivered": return "warn";
      case "awaiting-human": return "warn";
      case "paused": return "pause";
      case "planned":
      case "planning": return "plan";
      default: return "mute";
    }
  }

  function nodeTone(status) {
    switch (status) {
      case "completed": return "ok";
      case "failed": return "bad";
      case "running": return "run";
      case "awaiting-human": return "warn";
      case "rejected": return "warn";
      default: return "plan";
    }
  }

  function kindLabel(kind) {
    return KIND_LABELS[kind] || String(kind || "节点");
  }

  function laneOf(node) {
    var phase = String(node.phaseId || "");
    for (var i = 0; i < LANES.length; i += 1) if (LANES[i].id === phase) return phase;
    var byKind = { unit: "p1", integrate: "p2", verify: "p3", audit: "p4" };
    return byKind[node.kind] || "p1";
  }

  function originLabel(origin) {
    if (origin === "user") return "人工覆盖";
    if (origin === "platform") return "平台目录";
    if (origin === "config") return "配置声明";
    return String(origin || "未知来源");
  }

  function nodeCountsText(counts) {
    var parts = [];
    if (counts.pending) parts.push("等待 " + counts.pending);
    if (counts.running) parts.push("执行 " + counts.running);
    if (counts["awaiting-human"]) parts.push("待人工 " + counts["awaiting-human"]);
    if (counts.failed) parts.push("失败 " + counts.failed);
    if (counts.completed) parts.push("完成 " + counts.completed);
    return parts.length ? parts.join(" · ") : "无节点";
  }

  // ---------- API 层：同源请求、token 头、错误归一 ----------
  function baseUrl() {
    var base = win.AGENT_CLUSTER_API;
    if (typeof base !== "string" || !base.trim()) return FALLBACK_BASE;
    return base.trim().replace(/\/+$/, "");
  }

  function apiUrl(rel) {
    var path = String(rel || "");
    if (/^https?:\/\//i.test(path)) return path;
    if (path && path.charAt(0) !== "/") path = "/" + path;
    return baseUrl() + path;
  }

  function pickErrorText(payload, status) {
    if (payload) {
      if (Array.isArray(payload.errors) && payload.errors.length) return payload.errors.join("；");
      if (typeof payload.error === "string" && payload.error) return payload.error;
    }
    if (status === 401 || status === 403) return "无权访问面板接口（token 或同源校验失败，刷新页面重试）";
    if (status === 404) return "路由不存在（404）：检查面板路由前缀是否已注入";
    if (status === 422) return "请求被服务端拒绝（422）";
    return "请求失败（HTTP " + status + "）";
  }

  var inflight = {};

  function tokenValue() {
    var token = win.AGENT_CLUSTER_TOKEN;
    return typeof token === "string" && token ? token : "";
  }

  // 桌面宿主/客户端插件可能晚于面板 mount 注入 token；未就绪时最多等 5s，
  // 等不到就给出可操作提示，绝不先发请求再让用户看 403。
  // 先尝试 /api/bootstrap：它用 DSH 自己的连接层鉴权换面板 token，不依赖
  // index-inject 时序；再轮询全局注入作为兜底。
  function bootstrapToken() {
    if (typeof win.fetch !== "function") return Promise.resolve("");
    var url = apiUrl("/api/bootstrap");
    return win.fetch(url, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    }).then(function (response) {
      if (!response || !response.ok) return "";
      return response.json();
    }).then(function (payload) {
      if (!payload || !payload.ok || typeof payload.token !== "string" || !payload.token) return "";
      try {
        win.AGENT_CLUSTER_TOKEN = payload.token;
        if (typeof payload.api === "string" && payload.api) win.AGENT_CLUSTER_API = payload.api;
      } catch (_) { /* 全局只读时仅本次使用 */ }
      return payload.token;
    }).catch(function () {
      return "";
    });
  }

  function waitToken(timeoutMs) {
    var existing = tokenValue();
    if (existing) return Promise.resolve(existing);
    var bootstrapped = bootstrapToken();
    return new Promise(function (resolve) {
      var started = Date.now();
      bootstrapped.then(function (token) {
        if (token) resolve(token);
      });
      (function poll() {
        var now = tokenValue();
        if (now) return resolve(now);
        if (Date.now() - started >= timeoutMs) return resolve("");
        win.setTimeout(poll, 50);
      })();
    });
  }

  function api(rel, opts) {
    opts = opts || {};
    var method = opts.method || (opts.body ? "POST" : "GET");
    var url = apiUrl(rel);
    var key = method + " " + url + " " + (opts.body ? JSON.stringify(opts.body) : "");
    if (opts.dedupe !== false && inflight[key]) return inflight[key];
    var timedOut = false;
    var timeoutTimer = null;
    var controller = typeof win.AbortController === "function" ? new win.AbortController() : null;
    var promise = waitToken(5000).then(function (token) {
      if (!token) {
        var missing = new Error("面板 token 未就绪：请从 DSH 的「集群治理」入口重新打开面板");
        missing.status = 0;
        missing.code = "token_missing";
        throw missing;
      }
      var headers = { accept: "application/json" };
      headers[TOKEN_HEADER] = token;
      var init = { method: method, headers: headers, credentials: "same-origin", cache: "no-store" };
      if (opts.body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
      if (controller) {
        init.signal = controller.signal;
        timeoutTimer = win.setTimeout(function () {
          timedOut = true;
          try { controller.abort(); } catch (e) { /* ignore */ }
        }, API_TIMEOUT_MS);
      }
      return win.fetch(url, init);
    }).then(function (res) {
      if (timeoutTimer) { win.clearTimeout(timeoutTimer); timeoutTimer = null; }
      return res.text().then(function (text) {
        var payload = null;
        if (text) {
          try { payload = JSON.parse(text); } catch (e) { payload = null; }
        }
        if (!res.ok) {
          var error = new Error(pickErrorText(payload, res.status));
          error.status = res.status;
          error.payload = payload;
          throw error;
        }
        if (payload === null) {
          var bad = new Error("响应不是 JSON（检查面板路由前缀 " + baseUrl() + "）");
          bad.status = res.status;
          throw bad;
        }
        return payload;
      });
    }).catch(function (error) {
      if (timeoutTimer) { win.clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (timedOut) {
        var timeout = new Error("请求超时（10s）：同源路由无响应，稍后重试或检查插件是否在运行");
        timeout.status = 0;
        timeout.code = "timeout";
        throw timeout;
      }
      throw error;
    });
    if (opts.dedupe !== false) {
      inflight[key] = promise;
      promise.then(function () { delete inflight[key]; }, function () { delete inflight[key]; });
    }
    return promise;
  }

  function errorMessage(error) {
    if (!error) return "未知错误";
    if (error.status === 403) return "无权访问（token 或同源校验失败；刷新页面重试）";
    return String(error.message || error);
  }

  function actionErrorText(error) {
    var message = errorMessage(error);
    if (/no pending approval/i.test(message)) {
      return "服务端当前没有可批准的待办项（审批对象状态与详情过滤不一致时也会这样）";
    }
    return message;
  }

  // ---------- 投影层：唯一事实来源是 web/panel-model.js ----------
  // 构建契约（C3 / scripts/build_client.js）：panel-model.js 被包装成
  //   const __AC_PANEL_MODEL = (function () { ... return { ... }; })();
  // 并插在 panel.js 之前。未内联时（直接读源码）走本地兜底，面板仍可渲染。
  // 每个调用点都对 PM 缺失做防御：PM.fn ? PM.fn(x) : 本地兜底。
  const PM = (typeof __AC_PANEL_MODEL !== "undefined" ? __AC_PANEL_MODEL : {});

  function projectCampaign(raw) {
    if (!raw || typeof raw !== "object") return null;
    var projected = PM.normalizeCampaign ? PM.normalizeCampaign(raw) : null;
    var campaign = projected || fallbackCampaign(raw);
    if (!campaign) return campaign;
    var view = campaignPermissionView(raw && raw.permission !== undefined ? raw : campaign);
    campaign.permission = view.permission;
    campaign.permissionInferred = view.inferred;
    campaign.defaultPermissionHint = view.inferred ? "按任务阶段推断" : null;
    // W38：summary 的 reports 是对象、PM 会归一成数组；这里用原始字段保存计数，详情/列表共用。
    campaign.blocked = normalizeBlocked(raw && raw.blocked !== undefined ? raw.blocked : campaign.blocked);
    campaign.reportCounts = reportCountsOf(raw && raw.reports !== undefined ? raw : campaign);
    campaign.observedSubagents = normalizeObservedSubagents(raw && raw.observedSubagents !== undefined ? raw.observedSubagents : campaign.observedSubagents);
    return campaign;
  }

  function projectNode(raw) {
    if (!raw || typeof raw !== "object") return null;
    var projected = PM.normalizeNode ? PM.normalizeNode(raw) : null;
    var node = projected || fallbackNode(raw);
    if (!node) return node;
    var view = nodePermissionView(raw && (raw.permission !== undefined || raw.kind !== undefined) ? raw : node);
    node.permission = view.permission;
    node.permissionInferred = view.inferred;
    return node;
  }

  function normalizeNodes(list) {
    return (Array.isArray(list) ? list : []).map(projectNode).filter(Boolean);
  }

  // 节点分页追加：按 id 合并，已有位置用 next 覆盖，新 id 追加，保持首次出现的顺序。
  function mergeNodes(prev, next) {
    var merged = normalizeNodes(prev);
    var incoming = normalizeNodes(next);
    var position = {};
    var result = [];
    function keyOf(node) {
      if (!node || node.id === undefined || node.id === null || node.id === "") return null;
      return "id:" + String(node.id);
    }
    for (var i = 0; i < merged.length; i++) {
      var key = keyOf(merged[i]);
      if (key !== null && position[key] === undefined) position[key] = result.length;
      result.push(merged[i]);
    }
    for (var j = 0; j < incoming.length; j++) {
      var nextKey = keyOf(incoming[j]);
      if (nextKey !== null && position[nextKey] !== undefined) {
        result[position[nextKey]] = incoming[j];
      } else {
        if (nextKey !== null) position[nextKey] = result.length;
        result.push(incoming[j]);
      }
    }
    return result;
  }

  function projectQuestion(raw) {
    if (!raw || typeof raw !== "object") return null;
    return (PM.questionView ? PM.questionView(raw) : null) || fallbackQuestion(raw);
  }

  function projectApproval(raw) {
    if (!raw || typeof raw !== "object") return null;
    return (PM.approvalView ? PM.approvalView(raw) : null) || fallbackApproval(raw);
  }

  function projectCampaignList(campaigns, filter) {
    var list = Array.isArray(campaigns) ? campaigns : [];
    if (PM.campaignList) return PM.campaignList(list, { filter: filter || "all" });
    return fallbackCampaignList(list, filter || "all");
  }

  function projectAttentionCount(campaigns) {
    var list = Array.isArray(campaigns) ? campaigns : [];
    if (PM.attentionCount) return num(PM.attentionCount(list));
    return fallbackCampaignList(list, "attention").length;
  }

  function pmFormatModel(value) {
    if (PM.formatModel) return PM.formatModel(value);
    return fallbackFormatModel(value);
  }

  function pmFormatTokens(value) {
    if (PM.formatTokens) return PM.formatTokens(value);
    return fmtNum(num(value));
  }

  function pmGroupTopology(nodes, limit) {
    var list = Array.isArray(nodes) ? nodes : [];
    if (PM.groupTopology) return PM.groupTopology(list, { limit: limit });
    return fallbackGroupTopology(list, limit);
  }

  // 0015（W60）：占用 / 派工 / 经营口径的纯格式化在 PM 中；PM 缺失（未内联的裸源码）时
  // 不渲染这些增强行/块，也不抛错。PM 存在但字段缺失时的降级由 PM 的纯函数决定。
  function pmOccupancyView(occupancy) {
    return PM.occupancyView ? PM.occupancyView(occupancy) : null;
  }

  function pmDispatchChipView(dispatch) {
    return PM.dispatchChipView ? PM.dispatchChipView(dispatch) : null;
  }

  function pmEconomyBlockView(economy) {
    return PM.economyBlockView ? PM.economyBlockView(economy) : null;
  }

  // W61：集群治理组织页（第一页）与项目负责人详情页（第二页）的纯投影同样在 PM 中；缺失时不渲染组织树，不抛错。
  function pmProjectOwnerOrgView(projectOwners, campaigns, archived) {
    return PM.projectOwnerOrgView ? PM.projectOwnerOrgView(projectOwners, campaigns, archived) : null;
  }

  function pmProjectOwnerDepartureView(projectOwners, campaigns, projectOwner) {
    return PM.projectOwnerDepartureView ? PM.projectOwnerDepartureView(projectOwners, campaigns, projectOwner) : { rosterEnded: [], legacy: [], total: 0 };
  }

  function pmShortSessionId(sessionId) {
    if (PM.shortSessionId) return PM.shortSessionId(sessionId);
    return typeof sessionId === "string" ? sessionId.trim().slice(0, 13) : "";
  }

  // ---------- 本地兜底投影（PM 缺失时仍能渲染；不写 projectionVersion，避免污染 PM 的幂等判断） ----------
  var CAMPAIGN_STATUSES = ["planned", "planning", "blocked", "awaiting-human", "running", "listening", "delivered", "completed", "paused", "cancelled"];

  var ACTION_DEFS = [
    { id: "view", label: "查看", kind: "read" },
    { id: "view-ledger", label: "查看账本", kind: "read" },
    { id: "copy-id", label: "复制 ID", kind: "read" },
    { id: "open-session", label: "回到会话", kind: "read" },
    { id: "answer", label: "回答", kind: "decision" },
    { id: "approve", label: "批准", kind: "decision" },
    { id: "revise", label: "调整范围", kind: "decision" },
    { id: "abandon", label: "放弃", kind: "decision" },
    { id: "pause", label: "暂停", kind: "write" },
    { id: "resume", label: "恢复", kind: "write" },
    { id: "retry", label: "重试", kind: "write" },
    { id: "add-constraint", label: "补充约束", kind: "write" },
    { id: "cancel", label: "取消", kind: "write", requiresConfirm: true },
    { id: "delete", label: "删除", kind: "write", requiresConfirm: true }
  ];

  var ACTION_ORDER = { read: 0, decision: 1, write: 2 };
  var ACTION_TONES = { approve: "warn", revise: "warn", abandon: "bad", cancel: "bad", delete: "bad" };

  function fallbackAvailableActions(status, known, terminal, openQuestions, pendingApprovals) {
    var ids = ["view", "view-ledger", "copy-id"];
    if (!terminal && known) {
      if (openQuestions > 0) ids.push("answer");
      if (pendingApprovals > 0) { ids.push("approve", "revise", "abandon"); }
      if (status === "running" || status === "listening" || status === "planned") ids.push("pause");
      if (status === "paused") ids.push("resume");
      if (status === "blocked") ids.push("retry");
      if (status !== "completed" && status !== "cancelled") ids.push("add-constraint", "cancel");
      if (status === "planned" || status === "paused" || status === "blocked") ids.push("delete");
    }
    return ids.map(function (id) {
      for (var i = 0; i < ACTION_DEFS.length; i += 1) if (ACTION_DEFS[i].id === id) return ACTION_DEFS[i];
      return null;
    }).filter(Boolean);
  }

  function fallbackAttentionReasons(status, terminal, openQuestions, pendingApprovals, deferredCount) {
    if (terminal) return [];
    var reasons = [];
    if (pendingApprovals > 0) reasons.push({ code: "pending-approval", label: pendingApprovals + " 个待批准", severity: "warn", count: pendingApprovals, actionable: true });
    if (openQuestions > 0) reasons.push({ code: "open-question", label: openQuestions + " 个待回答", severity: "warn", count: openQuestions, actionable: true });
    if (status === "awaiting-human") reasons.push({ code: "awaiting-human", label: "等待人工", severity: "warn", count: 1, actionable: false });
    if (status === "blocked") reasons.push({ code: "blocked", label: "受阻", severity: "bad", count: 1, actionable: false });
    if (deferredCount > 0) reasons.push({ code: "deferred", label: deferredCount + " 个节点延后", severity: "info", count: deferredCount, actionable: false });
    return reasons;
  }

  // 待决策汇总的兜底投影：消费端（loadState → dock.list.attention、attentionNumber）只读
  // `actionable`（数字）。PM 只导出 attentionCount，没有 attentionBreakdown，所以这里复用
  // 现有投影计数；非数组/异常一律按 0 处理，避免 ReferenceError 被 .catch 吞成「还没有任务数据」。
  function fallbackAttentionBreakdown(campaigns) {
    if (!Array.isArray(campaigns) || !campaigns.length) return { actionable: 0 };
    return { actionable: num(projectAttentionCount(campaigns)) };
  }

  function fallbackCounts(raw) {
    var counts = raw && raw.counts && typeof raw.counts === "object" ? raw.counts : {};
    return {
      pending: num(counts.pending),
      running: num(counts.running),
      "awaiting-human": num(counts["awaiting-human"]),
      completed: num(counts.completed),
      failed: num(counts.failed)
    };
  }

  function fallbackCampaign(raw) {
    if (!raw || typeof raw !== "object") return null;
    var tokens = raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {};
    var units = raw.units;
    var acceptedUnits = num(raw.acceptedUnits);
    var totalUnits = num(raw.totalUnits);
    if (typeof units === "string" && units.indexOf("/") >= 0) {
      var parts = units.split("/");
      if (!raw.acceptedUnits) acceptedUnits = num(parts[0]);
      if (!raw.totalUnits) totalUnits = num(parts[1]);
    }
    var status = String(raw.status || "unknown");
    var terminal = status === "completed" || status === "cancelled";
    var statusKnown = CAMPAIGN_STATUSES.indexOf(status) >= 0;
    var questions = (Array.isArray(raw.questions) ? raw.questions : []).map(projectQuestion).filter(Boolean);
    var requests = (Array.isArray(raw.approvals) ? raw.approvals : []).map(projectApproval).filter(Boolean);
    if (Array.isArray(raw.approvalRequests)) {
      raw.approvalRequests.forEach(function (item) {
        var view = projectApproval(item);
        if (view && !requests.some(function (seen) { return seen.requestId && seen.requestId === view.requestId; })) requests.push(view);
      });
    }
    var openQuestions = terminal ? 0 : (questions.length ? questions.filter(function (q) { return q.actionable; }).length : num(raw.openQuestions));
    var pendingApprovals = terminal ? 0 : (requests.length ? requests.filter(function (a) { return a.actionable; }).length : num(raw.pendingApprovals));
    var deferredUnits = Array.isArray(raw.deferredUnits) ? raw.deferredUnits.slice(0, 50) : (Array.isArray(raw.deferred) ? raw.deferred.slice(0, 50) : []);
    var actions = fallbackAvailableActions(status, statusKnown, terminal, openQuestions, pendingApprovals);
    return {
      id: String(raw.id || ""),
      objective: String(raw.objective || ""),
      status: status,
      statusKnown: statusKnown,
      terminal: terminal,
      readOnly: actions.every(function (action) { return action.kind === "read"; }),
      stage: raw.stage || null,
      topology: raw.topology || null,
      workspace: raw.workspace || null,
      owner: raw.owner || null,
      singleInterface: raw.singleInterface || null,
      autonomy: raw.autonomy || "auto",
      supervisor: raw.supervisor || null,
      // 0012：项目负责人 / goal / delivered / 心跳字段透传（旧数据缺字段保留 null/[]，不推断）。
      projectOwner: raw.projectOwner && typeof raw.projectOwner === "object" ? raw.projectOwner : null,
      projectOwnerId: raw.projectOwnerId || null,
      projectOwnerName: raw.projectOwnerName || null,
      projectOwnerRole: raw.projectOwnerRole || null,
      projectOwnerState: raw.projectOwnerState || null,
      workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
      goalId: raw.goalId || null,
      goalRevision: raw.goalRevision === undefined ? null : raw.goalRevision,
      delivery: raw.delivery && typeof raw.delivery === "object" ? raw.delivery : null,
      deliveryState: raw.deliveryState || (raw.delivery && raw.delivery.state) || null,
      heartbeatAt: raw.heartbeatAt || null,
      lastEventAt: raw.lastEventAt || null,
      openDuties: Array.isArray(raw.openDuties) ? raw.openDuties : [],
      approvalPlan: raw.approvalPlan || null,
      adoption: raw.adoption && typeof raw.adoption === "object" ? raw.adoption : null,
      observedSubagents: normalizeObservedSubagents(raw.observedSubagents),
      policyVersion: raw.policyVersion || null,
      createdAt: raw.createdAt || null,
      updatedAt: raw.updatedAt || null,
      units: units === undefined || units === null ? acceptedUnits + "/" + totalUnits : String(units),
      acceptedUnits: acceptedUnits,
      totalUnits: totalUnits,
      nodeCount: raw.nodeCount !== undefined ? num(raw.nodeCount) : num(raw.nodes),
      counts: fallbackCounts(raw),
      tokens: { input: num(tokens.input), output: num(tokens.output) },
      questions: questions,
      openQuestions: openQuestions,
      approvalRequests: requests,
      grants: Array.isArray(raw.grants) ? raw.grants.map(projectApproval).filter(Boolean) : [],
      approvals: requests,
      pendingApprovals: pendingApprovals,
      approvalDetailAvailable: requests.length > 0,
      approvalDetailMissing: !terminal && pendingApprovals > 0 && requests.filter(function (a) { return a.actionable; }).length === 0,
      questionDetailAvailable: questions.length > 0,
      deferredUnits: deferredUnits,
      deferredCount: deferredUnits.length,
      reports: Array.isArray(raw.reports) ? raw.reports : [],
      constraints: Array.isArray(raw.constraints) ? raw.constraints : [],
      manuals: Array.isArray(raw.manuals) ? raw.manuals : [],
      manualErrors: Array.isArray(raw.manualErrors) ? raw.manualErrors : [],
      blockedReason: raw.blockedReason || null,
      awaitingReason: raw.awaitingReason || null,
      missionComplete: raw.missionComplete === true,
      risk: raw.risk || null,
      attentionReasons: fallbackAttentionReasons(status, terminal, openQuestions, pendingApprovals, deferredUnits.length),
      availableActions: actions,
      actionIds: actions.map(function (action) { return action.id; })
    };
  }

  function fallbackModel(value) {
    if (!value) return null;
    if (typeof value === "string") {
      var text = value.trim();
      if (!text || text.indexOf("[object Object]") >= 0) return null;
      var slash = text.indexOf("/");
      return slash > 0 ? { provider: text.slice(0, slash), model: text.slice(slash + 1), label: text, origin: "auto" } : { model: text, label: text, origin: "auto" };
    }
    if (typeof value !== "object") return null;
    var provider = value.provider || null;
    var model = value.model || value.id || null;
    var label = value.label || (provider && model ? provider + "/" + model : (model || "模型未定"));
    return {
      provider: provider,
      model: model,
      family: value.family || null,
      label: String(label),
      tier: typeof value.tier === "number" ? value.tier : null,
      roles: value.roles || null,
      origin: value.origin || null
    };
  }

  function fallbackNode(raw) {
    if (!raw || typeof raw !== "object") return null;
    var tokens = raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {};
    var envelope = raw.envelope && typeof raw.envelope === "object" ? raw.envelope : null;
    var model = fallbackModel(raw.model);
    var artifacts = (Array.isArray(raw.artifacts) ? raw.artifacts : []).map(function (item) {
      if (!item || typeof item !== "object") return { status: "missing", statusLabel: "缺失", reusable: false, rawStatus: item || null };
      var status = String(item.status || item.rawStatus || "missing");
      if (["available", "changed", "missing", "contentExpired"].indexOf(status) < 0) status = "missing";
      var labels = { available: "可用", changed: "已变化", missing: "缺失", contentExpired: "内容过期" };
      return {
        artifactId: item.artifactId || null,
        path: item.path || null,
        hash: item.hash || null,
        bytes: num(item.bytes),
        status: status,
        statusLabel: labels[status],
        rawStatus: item.status || null,
        reusable: status === "available"
      };
    });
    var constraintChecks = (Array.isArray(raw.constraintChecks) ? raw.constraintChecks : []).map(function (item) {
      if (!item || typeof item !== "object") return { constraintId: String(item || ""), ok: true, evidenceIds: [] };
      return { constraintId: String(item.constraintId || ""), ok: item.ok !== false, evidenceIds: Array.isArray(item.evidenceIds) ? item.evidenceIds : [] };
    });
    var stale = raw.stale === true || (envelope && envelope.stale === true) || artifacts.some(function (item) { return item.status === "changed"; });
    return {
      id: String(raw.id || ""),
      kind: String(raw.kind || "unit"),
      phaseId: String(raw.phaseId || ""),
      title: String(raw.title || ""),
      status: String(raw.status || "pending"),
      sessionId: raw.sessionId || null,
      sessionMode: raw.sessionMode || null,
      adoption: raw.adoption && typeof raw.adoption === "object" ? raw.adoption : null,
      modeFallbackReason: raw.modeFallbackReason || null,
      expectedMode: raw.expectedMode || null,
      actualMode: raw.actualMode || null,
      modeUsed: raw.modeUsed || null,
      deps: Array.isArray(raw.deps) ? raw.deps.map(String) : [],
      verifies: Array.isArray(raw.verifies) ? raw.verifies.map(String) : [],
      manualIds: Array.isArray(raw.manualIds) ? raw.manualIds.map(String) : [],
      manualHash: raw.manualHash || null,
      manualText: raw.manualText || null,
      model: model,
      provider: raw.provider || (model ? model.provider : null),
      modelReason: raw.modelReason || null,
      tokens: { input: num(tokens.input), output: num(tokens.output) },
      attempts: num(raw.attempts),
      writeScope: raw.writeScope || null,
      result: raw.result || null,
      envelope: envelope,
      artifacts: artifacts,
      constraintChecks: constraintChecks,
      verification: raw.verification || null,
      audit: raw.audit || null,
      summary: raw.summary || null,
      error: raw.error || null,
      stopReason: raw.stopReason || null,
      acceptance: raw.acceptance || null,
      durationMs: raw.durationMs === undefined ? null : raw.durationMs,
      startedAt: raw.startedAt || null,
      endedAt: raw.endedAt || null,
      executionRevision: raw.executionRevision || (envelope && (envelope.executionRevision || envelope.revision)) || null,
      acceptedRevision: raw.acceptedRevision || null,
      acceptedVersion: raw.acceptedVersion || raw.acceptedRevision || null,
      stale: stale,
      actualModel: (envelope && envelope.actualModel) || raw.actualModel || null
    };
  }

  function fallbackQuestion(raw) {
    if (!raw || typeof raw !== "object") return null;
    var state = raw.state === "open" || raw.state === "answered" || raw.state === "defaulted" ? raw.state : "unknown";
    var labels = { open: "待回答", answered: "已回答", defaulted: "已按默认值处理", unknown: "状态未知" };
    var expiresAt = raw.expiresAt || null;
    var expired = expiresAt ? new Date(expiresAt).getTime() <= Date.now() : false;
    var actionable = state === "open" && !expired;
    var rawOptions = Array.isArray(raw.options) ? raw.options : [];
    var optionViews = [];
    rawOptions.forEach(function (option) {
      if (!option || typeof option !== "object") return;
      var effect = String(option.effect || "");
      if (effect !== "approve" && effect !== "revise" && effect !== "abandon") return;
      var label = String(option.label || option.text || option.value || "");
      optionViews.push({
        label: label,
        value: String(option.value || option.label || option.text || label),
        effect: effect,
      });
    });
    return {
      id: raw.id || null,
      kind: raw.kind || null,
      text: String(raw.text || ""),
      options: rawOptions,
      optionViews: optionViews,
      legacyOptions: rawOptions.length > 0 && optionViews.length === 0,
      reversible: raw.reversible !== false,
      nodeId: raw.nodeId || null,
      askedAt: raw.askedAt || null,
      expiresAt: expiresAt,
      answer: raw.answer === undefined ? null : raw.answer,
      answeredBy: raw.answeredBy || null,
      answeredAt: raw.answeredAt || null,
      state: state,
      stateLabel: labels[state],
      expired: expired,
      actionable: actionable,
      historical: !actionable
    };
  }

  function fallbackApproval(raw) {
    if (!raw || typeof raw !== "object") return null;
    var requestId = raw.requestId || raw.id || null;
    var stateRaw = String(raw.state || "pending");
    var state = "unknown";
    if (stateRaw === "pending" || stateRaw === "grant" || stateRaw === "granted") state = stateRaw === "pending" ? "pending" : "granted";
    else if (stateRaw === "expired" || stateRaw === "revoked" || stateRaw === "denied") state = stateRaw;
    else if (stateRaw === "selfDecided") state = "selfDecided";
    var approver = raw.approver || null;
    if (state === "granted" && approver !== "human" && raw.approverKind !== "human") state = "selfDecided";
    var expiresAt = raw.expiresAt || null;
    var expired = expiresAt ? new Date(expiresAt).getTime() <= Date.now() : false;
    if (state === "pending" && expired) state = "expired";
    var labels = { pending: "待批准", granted: "已批准", expired: "已过期", revoked: "已撤销", selfDecided: "自主决定", denied: "已否决", unknown: "状态未知" };
    return {
      requestId: requestId,
      action: raw.action || null,
      scope: raw.scope || null,
      risk: raw.risk || null,
      state: state,
      rawState: raw.state || null,
      stateLabel: labels[state],
      inputHash: raw.inputHash || null,
      policyVersion: raw.policyVersion || null,
      requestedAt: raw.requestedAt || null,
      decidedAt: raw.decidedAt || null,
      expiresAt: expiresAt,
      approver: approver,
      expired: expired,
      actionable: state === "pending",
      historical: state !== "pending",
      humanAuthorized: state === "granted" && approver === "human"
    };
  }

  function fallbackCampaignList(campaigns, filter) {
    var terminal = { completed: true, cancelled: true };
    return (Array.isArray(campaigns) ? campaigns : []).filter(function (campaign) {
      if (!campaign) return false;
      if (filter === "all" || !filter) return true;
      if (filter === "active") return !campaign.terminal && campaign.statusKnown !== false;
      if (filter === "blocked") return campaign.status === "blocked";
      if (filter === "completed") return campaign.status === "completed";
      if (filter === "attention") return !campaign.terminal && (campaign.pendingApprovals + campaign.openQuestions) > 0;
      return campaign.status === filter;
    });
  }

  function fallbackGroupTopology(nodes, limit) {
    var list = Array.isArray(nodes) ? nodes : [];
    var keys = ["p1", "p2", "p3", "p4", "ungrouped"];
    var labels = { p1: "执行", p2: "集成", p3: "验收", p4: "审计", ungrouped: "未分组" };
    var byKind = { unit: "p1", cell: "p1", integrate: "p2", verify: "p3", audit: "p4" };
    var buckets = {};
    keys.forEach(function (key) { buckets[key] = []; });
    list.forEach(function (node) {
      var phase = String((node && node.phaseId) || "");
      var key = keys.indexOf(phase) >= 0 ? phase : (byKind[node.kind] || "ungrouped");
      buckets[key].push(node);
    });
    var budget = typeof limit === "number" && limit > 0 ? limit : list.length || 1;
    var shown = 0;
    var cursor = keys.map(function () { return 0; });
    var out = {};
    keys.forEach(function (key) { out[key] = []; });
    var progress = true;
    while (shown < budget && progress) {
      progress = false;
      for (var i = 0; i < keys.length && shown < budget; i += 1) {
        var bucket = buckets[keys[i]];
        if (cursor[i] < bucket.length) {
          out[keys[i]].push(bucket[cursor[i]]);
          cursor[i] += 1;
          shown += 1;
          progress = true;
        }
      }
    }
    var groups = keys.map(function (key) {
      return {
        key: key,
        label: labels[key],
        count: buckets[key].length,
        nodes: out[key],
        hidden: buckets[key].length - out[key].length
      };
    });
    return { groups: groups, hidden: list.length - shown, truncated: list.length - shown > 0, sortKey: "phase", total: list.length };
  }

  function fallbackFormatModel(value) {
    var model = fallbackModel(value);
    if (!model) return "模型未定";
    var base = model.provider && model.model ? model.provider + "/" + model.model : (model.label || "模型未定");
    if (String(base).indexOf("[object Object]") >= 0) return "模型未定";
    return model.origin === "auto" ? "自动（" + base + "）" : base;
  }

  /**
   * 响应 → 统一 campaign 投影。
   * 兼容四种形态：
   * 1) data 自身就是裸 campaign（/api/state 的 campaigns 元素：含 id + status 字符串）；
   * 2) {campaigns:[裸 campaign, ...]} 列表本身（取首项）；
   * 3) {summary|campaign, detail} 详情包装；
   * 4) 显式 fallbackCampaign（详情请求失败时沿用列表里的 summary）。
   * 合并规则不变：summary 打底，detail 明细覆盖 questions/reports/deferredUnits/approvals/grants。
   */
  function isCampaignLike(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return typeof value.id === "string" && value.id !== "" && typeof value.status === "string";
  }

  function campaignFromPayload(data, fallbackCampaign) {
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    var summary = null;
    if (isCampaignLike(data)) summary = data;
    else if (data.summary && typeof data.summary === "object") summary = data.summary;
    else if (data.campaign && typeof data.campaign === "object") summary = data.campaign;
    else if (Array.isArray(data.campaigns) && isCampaignLike(data.campaigns[0])) summary = data.campaigns[0];
    else if (isCampaignLike(fallbackCampaign)) summary = fallbackCampaign;
    if (!summary) return null;
    var detail = data.detail && typeof data.detail === "object" ? data.detail : {};
    var merged = {};
    Object.keys(summary).forEach(function (key) { merged[key] = summary[key]; });
    if (Array.isArray(detail.questions)) merged.questions = detail.questions;
    if (Array.isArray(detail.reports)) merged.reports = detail.reports;
    if (Array.isArray(detail.deferredUnits)) { merged.deferredUnits = detail.deferredUnits; merged.deferred = detail.deferredUnits; }
    if (Array.isArray(detail.approvals)) merged.approvals = detail.approvals;
    if (Array.isArray(detail.approvalRequests)) merged.approvalRequests = detail.approvalRequests;
    if (Array.isArray(detail.grants)) merged.grants = detail.grants;
    if (Array.isArray(detail.constraints)) merged.constraints = detail.constraints;
    if (Array.isArray(detail.manuals)) merged.manuals = detail.manuals;
    if (Array.isArray(detail.manualErrors)) merged.manualErrors = detail.manualErrors;
    if (data.autonomy !== undefined) merged.autonomy = data.autonomy;
    if (data.supervisor !== undefined) merged.supervisor = data.supervisor;
    if (data.approvalPlan !== undefined) merged.approvalPlan = data.approvalPlan;
    if (detail.blocked !== undefined) merged.blocked = detail.blocked;
    if (detail.blockedReason !== undefined && merged.blockedReason === undefined) merged.blockedReason = detail.blockedReason;
    if (detail.observedSubagents !== undefined) merged.observedSubagents = detail.observedSubagents;
    // W70-1/W71：详情现在自带派生验收/交付闸门/计划投影；同 id 的 /api/state 列表行作旧服务只读兜底，
    // 只补齐详情缺失字段，不覆盖详情自己的新值，旧服务缺字段时自然跳过。
    var listed = merged.id ? findCampaignById(merged.id) : null;
    if (listed && typeof listed === "object") {
      ["acceptance", "deliveryGate", "plan", "blockedHistory", "category", "nextAction", "nextActions", "retryable", "currentError", "schemaVersion", "effectiveSchemaVersion", "blockSeq", "blockedHistoryCount", "lastBlockedAt", "canary"].forEach(function (key) {
        if ((merged[key] === undefined || merged[key] === null) && listed[key] !== undefined && listed[key] !== null) merged[key] = listed[key];
      });
      if (merged.status === "blocked" && listed.blocked && typeof listed.blocked === "object") {
        if (!merged.blocked || typeof merged.blocked !== "object") merged.blocked = listed.blocked;
        else if (!merged.blocked.category && listed.blocked.category) merged.blocked.category = listed.blocked.category;
      }
    }
    return projectCampaign(merged);
  }

  // ---------- 面板状态（dock 实例） ----------
  function freshDockState() {
    return {
      root: null,
      container: null,
      options: {},
      destroyed: true,
      renderPending: false,
      view: "projects",
    advanced: false,
      // W61：集群治理组织页 / 项目负责人详情页。selectedProjectOwnerKey 为空或失效时自动落到第一个有任务的 active 项目负责人。
      selectedProjectOwnerKey: null,
      // W63：默认只看在办（非终态）；「全部 / 已结束」是显式入口。
      projectOwnerFilterStatus: "open",
      projectOwnerFilterQ: "",
      detailTaskOpen: Object.create(null),
      orgNodeQueue: [],
      orgNodesActive: 0,
      orgRenderTimer: null,
      // W61：第一页折叠区展开态（按 key 记录，轮询/重绘不回弹；不写 sessionStorage）。
      orgFolds: Object.create(null),
      selectedId: null,
      detailTab: "overview",
      detailFocus: true,
      detailFrom: "list",
      list: null,
      listLoading: false,
      listError: null,
      quietError: null,
      // 六条价值观运行期覆盖层（/api/state.values 投影）：null=尚未取到/旧服务端，用内置默认兜底。
      values: null,
      valuesEditing: false,
      valuesDraft: null,
      valuesBusy: null,
      valuesError: null,
      valuesConfirmReset: false,
      // 常驻红线运行期人类覆盖层（/api/state.standingRules）：null=未取到/旧服务端，用内置默认兜底。
      standingRules: null,
      standingRulesEditing: false,
      standingRulesDraft: null,
      standingRulesBusy: null,
      standingRulesError: null,
      standingRulesConfirmReset: false,
      listQuery: "",
      listFilter: "all",
      topologyFilter: "all",
      riskFilter: "all",
      permissionFilter: "all",
      needsMeOnly: false,
      supervisorFilter: "all",
      scope: "all",
      orgOpen: Object.create(null),
      // 0012：持久 duty 默认折叠（P0 独立高优通道，升级项用红点提示，不占主视图）。
      dutyOpen: false,
      treeOpen: Object.create(null),
      treeNodes: Object.create(null),
      // W34：项目负责人归档（默认隐藏已归档）+ 架构图折叠；三者都进 sessionStorage。
      archiveFilter: "hide",
      chartOpen: true,
      archiveConfirm: null,
      archiveConfirmTimer: null,
      archiveBusy: null,
      // W70-2：任务归档/放弃/解档（与 W34 的项目负责人归档独立，勿复用 archiveConfirm）。
      campaignShowArchived: false,
      campaignArchiveConfirm: null,
      campaignArchiveBusy: null,
      campaignArchiveNotice: null,
      campaignArchiveError: null,
      campaignArchiveReason: "",
      // W70-3：人类续额表单（绝对新上限 + 理由）；仅在面板验证人类查看未归档任务时渲染。
      budgetForm: null,
      budgetNotice: null,
      // W59：事业群软隐藏（删除/恢复）与已结束项目负责人名册删除的二次确认、忙态；wsPinned 仅本次会话。
      wsConfirm: null,
      // W72：原生子代理动作的草稿/确认/忙态/提示；按项目负责人+target 键控，跨 15s 重绘保持草稿与输入焦点。
      nativeDrafts: Object.create(null),
      nativeCompose: null,
      nativeStopConfirm: null,
      nativeBusy: Object.create(null),
      nativeNotices: Object.create(null),
      wsBusy: null,
      wsPinned: Object.create(null),
      wsFoldedOpen: false,
      projectOwnerConfirm: null,
      projectOwnerBusy: null,
      // W85：在岗项目负责人名册身份撤销（与 W59 已结束条目的删除独立）；二次确认 + 必填原因。
      projectOwnerRevokeConfirm: null,
      projectOwnerRevokeReason: "",
      projectOwnerRevokeBusy: null,
      // 0045：项目工作台卡片分页与详情（dock 内存态，整页刷新回第一页）。
      workbenchPage: 0,
      workbenchProjectId: null,
      workbenchOwnerManageOpen: false,
      // 0045：工作台首屏瘦身。项目详情改为点开后再取（/api/workbench/project），
      // 列表只带 summary；缓存完整详情避免刷新/轮询把已展开详情清空。
      fullStateLoaded: false,
      fullStateLoading: false,
      fullStateError: null,
      workbenchProjectLoading: false,
      workbenchProjectLoadingId: null,
      workbenchProjectError: null,
      workbenchDetails: Object.create(null),
      // 项目卡片 UI 删除：二次确认、忙态、可见错误/成功提示，以及「已删除项目」折叠区。
      workbenchDeleteConfirmId: null,
      workbenchHiddenBusyId: null,
      workbenchHiddenError: null,
      workbenchHiddenNotice: null,
      workbenchHiddenOpen: false,
      // 项目默认并行度限额：详情内表单草稿/忙态/错误/成功提示（按 projectId 键控）。
      workbenchParallelismDraft: null,
      workbenchParallelismBusyId: null,
      workbenchParallelismError: null,
      workbenchParallelismNotice: null,
      streamSeq: 0,
      listShown: LIST_PAGE,
      lastUpdatedAt: null,
      seq: { state: 0, detail: 0, models: 0, constraint: 0, revisions: 0, workbench: 0, workbenchDetail: 0 },
      resizeBound: false,
      visibilityBound: false,
      keydownHandler: null,
      attention: { items: [], campaigns: [], loading: false, error: null, loadedAt: null },
      resourcesTab: "models",
      detail: null,
      detailLoading: false,
      detailError: null,
      nodes: [],
      nodePage: null,
      topology: null,
      moreBusy: false,
      nodeFilter: { kind: "", status: "", q: "" },
      inspectNode: null,
      constraint: {
        action: "add",
        text: "",
        key: "",
        targetId: "",
        blocking: true,
        enforcement: ["prompt"],
        validation: "semantic",
        scopeType: "campaign",
        scopeIds: "",
        timingFrom: "nextNode",
        timingOnChange: "none",
        note: "",
        busy: false,
        error: null,
        historyOpen: false,
        subtab: "active"
      },
      approval: { reviseId: null, scopeText: "", abandonId: null, busy: null, error: null },
      actionBusy: null,
      actionError: null,
      confirmCancel: false,
      confirmTimer: null,
      confirmDelete: false,
      confirmDeleteTimer: null,
      modelSaving: null,
      models: null,
      modelsLoading: false,
      modelsError: null,
      modelEditing: null,
      modelDraft: "",
      modelOverrides: null,
      manualCatalog: null,
      manualCatalogRequested: false,
      manualEditor: null,
      manualDraft: null,
      manualPick: "",
      manualBusy: false,
      manualError: null,
      manualMsg: null,
      stream: null,
      streamTicket: null,
      lastTickAt: null,
      pollTimer: null,
      lastRefreshRequestAt: 0,
      lastDetailKey: null,
      lastDetailAt: 0,
      // W64 一核五层组织架构页：群键只用不透明编码，不持久化路径/ID；目录筛选与群页页签只管视图。
      orgGroupKey: null,
      orgGroupTab: "open",
      orgDir: { status: "active", activity: "any", q: "" },
      orgPendingHash: null,
      orgChoiceKey: null,
      orgGroupHash: null,
      orgBootSettled: false,
      hashBound: false,
      orgFolds: {},
      // W65A 人类委托人案头（前端本地瞬态，不持久化；不写回服务端业务状态）。
      deskRecentShown: 3,
      deskAckBusyKey: null,
      deskAckErrors: Object.create(null),
      deskAckedKeys: Object.create(null),
      deskRejectReasons: Object.create(null),
      deskCopied: null,
      deskCopyTimer: null,
      deskManualCopy: null,
      deskFocusCampaign: null,
      deskLastModel: null,
      // W69：hash 路由真源与视图瞬态（不持久化）；uiMem 只存不透明路由键的滚动/焦点恢复点。
      route: { name: "projects" },
      navIntent: null,
      lastAppliedHash: "",
      pendingRouteHash: null,
      routeNotice: null,
      afterRender: null,
      uiMem: Object.create(null),
      restoredHash: null,
      projectOwnerFilterSecond: { blockedOnly: false, needsHuman: false, risk: "", autonomy: "" },
      diagOpen: Object.create(null),
      diagQ: ""
    };
  }
  var dock = freshDockState();
  var dockSeq = 0;
  // W87 独立验收回归：reveal 定时器不能挂在会随 DockPage 卸载的 dock 上。宿主 openSession
  // 切主区后 React 会立即清理整页面板；若 teardown 清掉刚安排的 50ms 定时器，原生侧栏行永远
  // 不会被滚入视口。该模块变量随面板模块存活，有界重试只在完成或下一次 reveal 时清理。
  var revealSessionTimer = null;

  /** page 模式：面板作为主区整页渲染（侧栏列表入口），而不是右栏页签。 */
  function pageMode() {
    return !!(dock.options && dock.options.page);
  }


  // W63：统一干净视觉（参考 DSH 原生插件页：白底、极浅灰分区、细边框、充足留白、克制的小色块徽标）。
  // 只通过追加覆盖实现，不改旧规则/DOM 钩子；token 仅作用在 .ac-root 内部，语义色只给受阻/失败/危险，完成/在岗用中性灰。
  function orgW63Css() {
    return `
.ac-root{
  --ac-bg:#ffffff;--ac-surface:#ffffff;--ac-surface-muted:#f7f7f8;--ac-surface-subtle:#fbfbfc;
  --ac-border:rgba(0,0,0,.08);--ac-border-strong:rgba(0,0,0,.14);
  --ac-text-1:#1d1d1f;--ac-text-2:#6e6e73;--ac-text-3:#86868b;
  --ac-accent:#2563eb;--ac-accent-soft:rgba(37,99,235,.08);
  --ac-warn:#8a5300;--ac-warn-bg:rgba(255,159,10,.12);--ac-warn-border:rgba(217,119,6,.28);
  --ac-danger:#d70015;--ac-danger-bg:rgba(255,69,58,.10);
  --ac-radius-card:14px;--ac-radius-ctrl:8px;--ac-shadow-card:0 1px 2px rgba(0,0,0,.035);
  font-size:13px;line-height:1.5;color:var(--ac-text-1);background:var(--ac-bg);
  -webkit-font-smoothing:antialiased;
}
/* W63 R2：仅整页模式的根滚动容器内，直接子通知吸顶可见（不重置 scrollTop、不影响右栏页签模式；保留原 padding/圆角/配色）。 */
.ac-root-page > .ac-notice{position:sticky;top:8px;z-index:40;box-shadow:0 4px 14px rgba(0,0,0,.10);margin-top:0}
.ac-root .ac-body{padding:18px 20px 32px;background:var(--ac-bg);color:var(--ac-text-1)}
.ac-root .ac-head{padding:12px 16px;border-bottom:1px solid var(--ac-border);background:var(--ac-surface)}
.ac-root .ac-title-main{font-size:15px;font-weight:600;letter-spacing:-.01em}
.ac-root .ac-sub{font-size:12px;color:var(--ac-text-3)}
.ac-root .ac-tabbar{gap:4px;padding:8px 12px;border-bottom:1px solid var(--ac-border);background:var(--ac-surface)}
.ac-root .ac-tab{padding:6px 12px;border-radius:var(--ac-radius-ctrl);font-size:13px;line-height:1.4;color:var(--ac-text-2);font-weight:500}
.ac-root .ac-tab:hover{background:var(--ac-surface-muted)}
.ac-root .ac-tab[data-active="true"]{background:var(--ac-surface-muted);color:var(--ac-text-1);font-weight:600}
.ac-root .ac-tab-count{font-size:12px;line-height:17px;min-width:18px;text-align:center;padding:0 6px;border-radius:999px;background:rgba(0,0,0,.055);color:var(--ac-text-2);font-weight:500;font-variant-numeric:tabular-nums}
.ac-root .ac-btn{padding:6px 12px;border-radius:var(--ac-radius-ctrl);border:1px solid var(--ac-border);background:var(--ac-surface);color:var(--ac-text-1);font-size:13px;line-height:1.4;font-weight:500;box-shadow:none;cursor:pointer;transition:background .15s ease,border-color .15s ease}
.ac-root .ac-btn:hover:not(:disabled){background:var(--ac-surface-muted);border-color:var(--ac-border-strong)}
.ac-root .ac-btn-sm{padding:5px 10px;font-size:12px;border-radius:var(--ac-radius-ctrl)}
.ac-root .ac-btn-primary{background:#1d1d1f;border-color:#1d1d1f;color:#fff}
.ac-root .ac-btn-primary:hover:not(:disabled){background:#333336;border-color:#333336}
.ac-root .ac-btn-danger{color:var(--ac-danger);border-color:rgba(215,0,21,.22);background:var(--ac-surface)}
.ac-root .ac-btn-danger:hover:not(:disabled){background:var(--ac-danger-bg)}
.ac-root .ac-btn-ghost,.ac-root .ac-btn-link,.ac-root .ac-btn-quiet{border-color:transparent;background:transparent;box-shadow:none;color:var(--ac-text-2);font-weight:500}
.ac-root .ac-btn-link:hover:not(:disabled),.ac-root .ac-btn-quiet:hover:not(:disabled){background:var(--ac-surface-muted);border-color:transparent;color:var(--ac-text-1)}
.ac-root .ac-btn:focus-visible,.ac-root .ac-tab:focus-visible,.ac-root .ac-org-ended-entry:focus-visible,.ac-root .ac-org-ended-row:focus-visible,.ac-root .ac-org-filter-chip:focus-visible,.ac-root .ac-org-switch-btn:focus-visible,.ac-root .ac-org-ended-task-toggle:focus-visible{outline:2px solid var(--ac-accent);outline-offset:2px}
.ac-root .ac-badge{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 8px;line-height:18px;font-size:12px;font-weight:500;white-space:nowrap;flex:none;background:var(--ac-surface-muted);color:var(--ac-text-2);border:1px solid transparent}
.ac-root .ac-tone-ok,.ac-root .ac-tone-run,.ac-root .ac-tone-plan,.ac-root .ac-tone-pause{background:var(--ac-surface-muted);color:var(--ac-text-2);border-color:var(--ac-border)}
.ac-root .ac-tone-warn{background:var(--ac-warn-bg);color:var(--ac-warn);border-color:var(--ac-warn-border)}
.ac-root .ac-tone-bad,.ac-root .ac-tone-danger{background:var(--ac-danger-bg);color:var(--ac-danger);border-color:rgba(215,0,21,.2)}
.ac-root .ac-tone-mute{background:transparent;color:var(--ac-text-3);border:1px solid var(--ac-border)}
.ac-root .ac-chip{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 8px;font-size:12px;line-height:18px;background:var(--ac-surface-muted);color:var(--ac-text-2);border:1px solid transparent}
.ac-root .ac-chip.is-warn{background:var(--ac-warn-bg);color:var(--ac-warn)}
.ac-root .ac-chip.is-bad{background:var(--ac-danger-bg);color:var(--ac-danger)}
.ac-root .ac-chip.is-ok{background:var(--ac-surface-muted);color:var(--ac-text-2)}
.ac-root .ac-inline-note{font-size:12px;color:var(--ac-text-2);line-height:1.55}
.ac-root .ac-orgpage{display:flex;flex-direction:column;gap:20px;width:100%;max-width:1240px;margin:0 auto;min-width:0;color:var(--ac-text-1);font-size:13px}
.ac-root .ac-orgpage *,.ac-root .ac-orgpage *::before,.ac-root .ac-orgpage *::after{box-sizing:border-box}
.ac-root .ac-orgpage button{font-family:inherit}
/* 组织板：人类委托人 → 在岗项目负责人卡片（auto-fill 等宽轨道，行内卡片等高、底栏对齐） */
.ac-root .ac-orgboard{gap:0}
.ac-root .ac-org-chairman{align-self:center;text-align:center;background:var(--ac-surface-muted);border:1px solid var(--ac-border);border-radius:var(--ac-radius-card);padding:14px 28px;box-shadow:none}
.ac-root .ac-org-chairman-title{gap:8px}
.ac-root .ac-org-chairman-name{font-size:14px;font-weight:600;color:var(--ac-text-1)}
.ac-root .ac-org-chairman-note{font-size:12px;color:var(--ac-text-2);margin-top:4px;line-height:1.5}
.ac-root .ac-org-connector{width:1px;height:20px;margin:0 auto;background:var(--ac-border-strong)}
.ac-root .ac-org-level-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px 16px;flex-wrap:wrap;margin:0 0 14px;font-size:13px;color:var(--ac-text-2)}
.ac-root .ac-org-level-title{font-size:15px;font-weight:600;color:var(--ac-text-1);letter-spacing:-.01em}
.ac-root .ac-org-level-note{font-size:13px;color:var(--ac-text-2);font-variant-numeric:tabular-nums}
.ac-root .ac-org-projectOwners{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:16px;align-items:start;min-width:0}
.ac-root .ac-org-projectOwner{background:var(--ac-surface);border:1px solid var(--ac-border);border-top:1px solid var(--ac-border);border-radius:var(--ac-radius-card);padding:20px;min-width:0;display:flex;flex-direction:column;gap:12px;box-shadow:var(--ac-shadow-card);height:auto}
.ac-root .ac-org-project-owner-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:nowrap;min-width:0}
.ac-root .ac-org-project-owner-tile{flex:none;width:40px;height:40px;border-radius:10px;background:var(--ac-surface-muted);border:1px solid var(--ac-border);display:inline-flex;align-items:center;justify-content:center;font-size:15px;font-weight:600;color:var(--ac-text-2);line-height:1;user-select:none}
.ac-root .ac-org-project-owner-title{display:flex;flex-direction:column;align-items:flex-start;gap:3px;flex:1 1 auto;min-width:0}
.ac-root .ac-org-project-owner-name{font-size:15.5px;font-weight:600;line-height:1.4;color:var(--ac-text-1);overflow-wrap:anywhere;letter-spacing:-.01em}
.ac-root .ac-org-project-owner-id{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;line-height:1.45;color:var(--ac-text-3);min-width:0}
.ac-root .ac-org-role-text{font-size:12px;color:var(--ac-text-3)}
.ac-root .ac-org-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--ac-text-2);overflow-wrap:anywhere}
.ac-root .ac-org-muted{color:var(--ac-text-3);font-size:12px;line-height:1.5}
.ac-root .ac-org-on-duty-badge{margin-left:auto;margin-top:3px;background:var(--ac-surface-muted);color:var(--ac-text-2);border-color:transparent;font-weight:500}
.ac-root .ac-org-occ{font-size:12px;color:var(--ac-text-2);line-height:1.6;overflow-wrap:anywhere}
.ac-root .ac-org-projectOwner>.ac-org-occ{padding-left:52px;margin-top:-6px}
.ac-root .ac-org-objective{margin:0;font-size:13px;line-height:1.65;color:var(--ac-text-2);word-break:break-word}
.ac-root .ac-org-projectOwner>.ac-org-objective{padding-left:52px}
.ac-root .ac-org-stats{font-size:13px;line-height:1.55;color:var(--ac-text-2);word-break:break-word;font-variant-numeric:tabular-nums}
.ac-root .ac-org-projectOwner>.ac-org-stats{padding-left:52px;color:var(--ac-text-2)}
.ac-root .ac-org-project-owner-tasks{margin-top:0;padding-top:16px;border-top:1px solid var(--ac-border);display:flex;flex-direction:column;gap:12px;min-width:0}
.ac-root .ac-org-projectOwner.is-idle .ac-org-project-owner-tasks{border-top:0;padding-top:0;margin-top:-2px}
.ac-root .ac-org-zero-note{padding-left:52px}
.ac-root .ac-org-subhead{font-size:13px;font-weight:600;color:var(--ac-text-2);letter-spacing:0;margin:0;line-height:1.5}
.ac-root .ac-org-empty-note{font-size:13px;color:var(--ac-text-3);padding:0;line-height:1.6}
.ac-root .ac-org-project-owner-units{font-size:12px;color:var(--ac-text-3);line-height:1.5;font-variant-numeric:tabular-nums}
/* 在办任务：轻描边/浅底圆角行，无彩色粗边；受阻仅用琥珀描边与极浅底提示 */
.ac-root .ac-org-task{border:1px solid var(--ac-border);border-left:1px solid var(--ac-border);border-radius:10px;padding:14px 16px;background:var(--ac-surface-subtle);min-width:0;display:flex;flex-direction:column;gap:8px}
.ac-root .ac-org-task.is-blocked{border-color:var(--ac-warn-border);border-left:1px solid var(--ac-warn-border);background:rgba(255,159,10,.045)}
.ac-root .ac-org-task.is-ended{opacity:1;border-color:var(--ac-border);background:var(--ac-surface-subtle)}
.ac-root .ac-org-task-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-task-title{background:none;border:0;padding:0;margin:0;text-align:left;cursor:pointer;font:inherit;font-size:13px;font-weight:600;color:var(--ac-text-1);line-height:1.5;word-break:break-word;min-width:0;flex:1 1 160px}
.ac-root .ac-org-task-title:hover{text-decoration:underline;text-underline-offset:3px}
.ac-root .ac-org-task-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-units{font-family:inherit;font-size:12px;font-variant-numeric:tabular-nums}
.ac-root .ac-org-nodes{display:flex;flex-direction:column;gap:2px;margin-top:2px;padding-left:12px;border-left:1px solid var(--ac-border);min-width:0}
.ac-root .ac-org-node{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;line-height:1.55;padding:4px 0;min-width:0}
.ac-root .ac-org-node-kind{color:var(--ac-text-3);font-size:12px;white-space:nowrap}
.ac-root .ac-org-node-title{font-weight:500;color:var(--ac-text-1);word-break:break-word;min-width:0}
.ac-root .ac-org-node .ac-org-muted{flex-basis:100%;font-size:12px}
.ac-root .ac-org-node-note{font-size:12px;color:var(--ac-text-3);display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;line-height:1.55}
.ac-root .ac-org-node-err{color:var(--ac-danger)}
.ac-root .ac-session-link{font:inherit;font-size:12px;color:var(--ac-text-2);text-decoration:none;border:1px solid var(--ac-border);background:transparent;border-radius:999px;padding:1px 8px;white-space:nowrap;line-height:1.5;cursor:pointer}
.ac-root .ac-session-link:hover{background:var(--ac-surface-muted);color:var(--ac-text-1);border-color:var(--ac-border-strong)}
/* 已结束 / 折叠条：默认收起的一行淡灰；展开后仅单行摘要 */
.ac-root .ac-org-fold-soft{border-top:1px solid var(--ac-border);padding-top:10px;min-width:0}
.ac-root .ac-org-fold-soft>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:6px;user-select:none;font-size:13px;color:var(--ac-text-2);line-height:1.6;padding:2px 0;border-radius:6px}
.ac-root .ac-org-fold-soft>summary::-webkit-details-marker{display:none}
.ac-root .ac-org-fold-soft>summary::before{content:"▸";color:var(--ac-text-3);font-size:12px;line-height:1;margin-right:2px}
.ac-root .ac-org-fold-soft[open]>summary::before{content:"▾"}
.ac-root .ac-org-fold-soft>summary:hover{color:var(--ac-text-1)}
.ac-root .ac-org-soft-summary{font-weight:500}
.ac-root .ac-org-soft-count{color:var(--ac-text-3);font-size:12px;font-variant-numeric:tabular-nums}
.ac-root .ac-org-ended-body{display:flex;flex-direction:column;gap:2px;padding:6px 0 2px;min-width:0}
.ac-root .ac-org-ended-row{display:flex;align-items:center;gap:8px;width:100%;text-align:left;background:none;border:0;border-radius:6px;padding:6px 4px;cursor:pointer;font:inherit;color:var(--ac-text-1);min-width:0;flex-wrap:nowrap}
.ac-root .ac-org-ended-row:hover{background:var(--ac-surface-muted)}
.ac-root .ac-org-ended-title{flex:1 1 auto;min-width:0;font-size:13px;font-weight:500;line-height:1.55;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ac-root .ac-org-ended-meta{font-size:12px;color:var(--ac-text-3);white-space:nowrap;font-variant-numeric:tabular-nums}
.ac-root .ac-org-ended-row .ac-badge{background:transparent;border-color:var(--ac-border);color:var(--ac-text-3)}
.ac-root .ac-org-ended-body .ac-btn-link{align-self:flex-start;font-size:13px;padding:4px 4px;color:var(--ac-text-2)}
.ac-root .ac-org-project-owner-actions{display:flex;align-items:center;justify-content:flex-end;gap:4px;margin-top:auto;padding-top:4px}
.ac-root .ac-org-project-owner-actions .ac-btn-quiet{color:var(--ac-text-3)}
.ac-root .ac-org-project-owner-actions .ac-btn-quiet:hover{color:var(--ac-text-1)}
.ac-root .ac-archive-confirm{margin-top:2px;padding:12px;border:1px solid var(--ac-border);border-radius:10px;background:var(--ac-surface-muted);display:flex;flex-direction:column;gap:8px;font-size:12px;color:var(--ac-text-2);line-height:1.6}
/* 页面底部折叠区：无边框、淡灰小标题，0 条不渲染（DOM 层已处理）；有内容才出现，不抢主线注意力 */
.ac-root .ac-orgpage>.ac-org-fold{background:transparent;border:0;border-top:1px solid var(--ac-border);border-radius:0;padding:12px 2px 0;min-width:0}
.ac-root .ac-orgpage>.ac-org-fold>summary{cursor:pointer;font-size:13px;font-weight:500;color:var(--ac-text-2);user-select:none;line-height:1.6;padding:2px 0}
.ac-root .ac-orgpage>.ac-org-fold>summary:hover{color:var(--ac-text-1)}
.ac-root .ac-org-fold-body{padding-top:10px;min-width:0;display:flex;flex-direction:column;gap:8px}
.ac-root .ac-org-fold .ac-org-muted{font-size:12px;color:var(--ac-text-3)}
.ac-root .ac-org-legacy-row{display:flex;flex-direction:column;gap:4px;padding:8px 0;border-bottom:1px solid var(--ac-border);min-width:0}
.ac-root .ac-org-legacy-row:last-child{border-bottom:0}
.ac-root .ac-org-legacy-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;min-width:0}
.ac-root .ac-org-legacy-who{font-size:13px;font-weight:600;color:var(--ac-text-1)}
.ac-root .ac-org-link-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;width:100%;text-align:left;background:none;border:0;border-radius:6px;padding:6px 4px;cursor:pointer;font:inherit;font-size:13px;color:var(--ac-text-1);min-width:0}
.ac-root .ac-org-link-row:hover{background:var(--ac-surface-muted)}
.ac-root .ac-org-link-title{font-weight:500;word-break:break-word;min-width:0}
.ac-root .ac-org-legacy-tasks{margin-top:2px;font-size:12px;min-width:0}
.ac-root .ac-org-nested-fold{border-top:1px solid var(--ac-border);margin-top:4px;padding-top:8px}
/* 项目负责人详情：切换器 = 原生分段控件的安静样式；无满屏蓝环 */
.ac-root .ac-org-switcher{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-switch-btn{cursor:pointer;border:1px solid var(--ac-border);background:var(--ac-surface);border-radius:999px;padding:6px 14px;font-size:13px;color:var(--ac-text-2);font-weight:500;line-height:1.45}
.ac-root .ac-org-switch-btn:hover{background:var(--ac-surface-muted);color:var(--ac-text-1)}
.ac-root .ac-org-switch-btn.is-active{background:#1d1d1f;border-color:#1d1d1f;color:#fff;font-weight:500}
.ac-root .ac-org-detail-header{background:var(--ac-surface);border:1px solid var(--ac-border);border-top:1px solid var(--ac-border);border-radius:var(--ac-radius-card);padding:20px;display:flex;flex-direction:column;gap:12px;box-shadow:var(--ac-shadow-card)}
.ac-root .ac-org-detail-header>.ac-org-objective,.ac-root .ac-org-detail-header>.ac-org-occ,.ac-root .ac-org-detail-header>.ac-org-stats{padding-left:0}
.ac-root .ac-org-detail-header .ac-org-objective{font-size:13px;color:var(--ac-text-2);line-height:1.65}
.ac-root .ac-org-detail-header .ac-org-stats{font-size:13px;color:var(--ac-text-2)}
.ac-root .ac-org-detail-header .ac-session-link{margin-left:auto;margin-top:2px}
.ac-root .ac-org-filters{display:flex;align-items:center;gap:10px 12px;flex-wrap:wrap;background:transparent;border:0;border-radius:0;padding:2px 0}
.ac-root .ac-org-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-filter-chip{cursor:pointer;border:1px solid transparent;background:transparent;border-radius:999px;padding:5px 12px;font-size:13px;line-height:1.5;color:var(--ac-text-2);font-weight:500;font-variant-numeric:tabular-nums}
.ac-root .ac-org-filter-chip:hover{background:var(--ac-surface-muted);color:var(--ac-text-1)}
.ac-root .ac-org-filter-chip.is-active{background:var(--ac-surface-muted);border-color:var(--ac-border);color:var(--ac-text-1);font-weight:600}
.ac-root .ac-org-other-note{font-size:12px;color:var(--ac-text-3)}
.ac-root .ac-org-search{flex:1 1 180px;min-width:120px;max-width:100%;font:inherit;font-size:13px;line-height:1.5;padding:7px 12px;border:1px solid var(--ac-border);border-radius:var(--ac-radius-ctrl);background:var(--ac-surface);color:var(--ac-text-1);outline:none}
.ac-root .ac-org-search::-webkit-search-cancel-button{-webkit-appearance:none}
.ac-root .ac-org-search::placeholder{color:var(--ac-text-3)}
.ac-root .ac-org-search:focus{border-color:rgba(37,99,235,.45);box-shadow:0 0 0 3px var(--ac-accent-soft)}
.ac-root .ac-org-clear{cursor:pointer;white-space:nowrap;color:var(--ac-text-2)}
.ac-root .ac-org-section-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px;font-weight:600;color:var(--ac-text-1);margin-bottom:0;line-height:1.5}
.ac-root .ac-org-detail{display:flex;flex-direction:column;gap:10px;min-width:0}
.ac-root .ac-org-detail-root{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;background:transparent;border:0;border-radius:0;padding:0;min-width:0}
.ac-root .ac-org-detail-root-dot{display:none}
.ac-root .ac-org-detail-root-name{font-size:14px;font-weight:600;color:var(--ac-text-1);word-break:break-word}
.ac-root .ac-org-detail-root .ac-org-level-note{font-size:12px;color:var(--ac-text-3)}
.ac-root .ac-org-detail-subhead{font-size:13px;font-weight:600;color:var(--ac-text-2);line-height:1.5;margin:2px 0 -2px}
.ac-root .ac-org-detail-tasks{display:flex;flex-direction:column;gap:10px;margin-left:0;padding-left:0;border-left:0;min-width:0}
.ac-root .ac-org-detail-task{background:var(--ac-surface);border:1px solid var(--ac-border);border-radius:12px;padding:14px 16px;min-width:0;display:flex;flex-direction:column;gap:10px;box-shadow:none}
.ac-root .ac-org-detail-task[data-expanded=true]{border-color:var(--ac-border-strong)}
.ac-root .ac-org-detail-task.is-open[data-expanded=false]{background:var(--ac-surface-subtle)}
.ac-root .ac-org-detail-task-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-detail-task-toggle{display:flex;align-items:center;gap:8px;flex:1 1 200px;min-width:0;background:none;border:0;border-radius:6px;padding:0;margin:0;text-align:left;cursor:pointer;font:inherit;font-size:13px;font-weight:600;color:var(--ac-text-1);line-height:1.55}
.ac-root .ac-org-caret{flex:none;width:12px;color:var(--ac-text-3);font-size:12px;line-height:1.5}
.ac-root .ac-org-detail-task-title{word-break:break-word;min-width:0;flex:0 1 auto}
.ac-root .ac-org-detail-task-toggle:hover .ac-org-detail-task-title{text-decoration:underline;text-underline-offset:3px}
.ac-root .ac-org-detail-open{cursor:pointer;white-space:nowrap;flex:none}
.ac-root .ac-org-detail-task-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding-left:20px}
.ac-root .ac-org-detail-task-toggle .ac-org-ended-meta{font-weight:400}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false]{background:transparent;border-color:transparent;border-bottom:1px solid var(--ac-border);border-radius:0;padding:8px 2px;flex-direction:row;align-items:center}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-head{width:100%;gap:8px}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-toggle{font-size:13px;font-weight:500;color:var(--ac-text-2)}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-open{color:var(--ac-text-2);border-color:transparent;background:transparent;padding:4px 6px}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-open:hover{background:var(--ac-surface-muted);border-color:transparent}
.ac-root .ac-org-ended-entry{align-self:flex-start;display:inline-flex;align-items:center;gap:4px;cursor:pointer;background:transparent;border:0;border-top:1px solid var(--ac-border);width:100%;text-align:left;padding:12px 2px 2px;font:inherit;font-size:13px;color:var(--ac-text-2);line-height:1.6;border-radius:0}
.ac-root .ac-org-ended-entry:hover{color:var(--ac-text-1)}
.ac-root .ac-org-detail-nodes{display:flex;flex-direction:column;gap:2px;margin-top:2px;padding:10px 0 0 12px;border-top:1px solid var(--ac-border);border-left:0;min-width:0}
.ac-root .ac-org-detail-node{padding:7px 0;min-width:0;display:flex;flex-direction:column;gap:3px;border-bottom:1px solid var(--ac-border)}
.ac-root .ac-org-detail-node:last-child{border-bottom:0}
.ac-root .ac-org-detail-node-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-detail-node-kind{font-size:12px;color:var(--ac-text-3);white-space:nowrap}
.ac-root .ac-org-detail-node-title{font-size:13px;font-weight:600;color:var(--ac-text-1);word-break:break-word;min-width:0}
.ac-root .ac-org-detail-node-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-detail-node-summary{font-size:12px;line-height:1.65;color:var(--ac-text-2);word-break:break-word}
.ac-root .ac-org-detail-node-summary.is-error{color:var(--ac-danger)}
.ac-root .ac-chip.ac-org-node-mode{font-size:12px;padding:0 7px;line-height:17px}
/* 末端工作 / 离职记录 / 技术细节：次级区用极浅灰底或细顶线分隔，减少白盒套白盒 */
.ac-root .ac-org-leaf{background:var(--ac-surface-muted);border:1px solid transparent;border-radius:var(--ac-radius-card);padding:16px 18px;display:flex;flex-direction:column;gap:10px;min-width:0}
.ac-root .ac-org-leaf-count{font-size:13px;font-weight:600;color:var(--ac-text-1);line-height:1.5}
.ac-root .ac-leaf-item{padding:10px 0;border-bottom:1px solid var(--ac-border);display:flex;flex-direction:column;gap:4px;min-width:0}
.ac-root .ac-leaf-item:last-child{border-bottom:0;padding-bottom:0}
.ac-root .ac-leaf-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-leaf-kind{font-size:12px;color:var(--ac-text-3);white-space:nowrap}
.ac-root .ac-leaf-title{font-size:13px;font-weight:600;color:var(--ac-text-1);word-break:break-word;min-width:0}
.ac-root .ac-leaf-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-leaf-summary{font-size:12px;line-height:1.65;color:var(--ac-text-2);word-break:break-word}
.ac-root .ac-org-leaf-toggle{align-self:flex-start;cursor:pointer}
.ac-root .ac-org-departures{background:var(--ac-surface-muted);border:1px solid transparent;border-radius:var(--ac-radius-card);padding:16px 18px;display:flex;flex-direction:column;gap:10px;min-width:0}
.ac-root .ac-org-departures .ac-org-subhead{font-size:12px;color:var(--ac-text-2);margin-top:2px}
.ac-root .ac-org-departure-row{padding:9px 0;border-bottom:1px solid var(--ac-border);display:flex;flex-direction:column;gap:4px;min-width:0}
.ac-root .ac-org-departure-row:last-child{border-bottom:0}
.ac-root .ac-org-departure-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;min-width:0}
.ac-root .ac-org-departure-state{font-weight:600;font-size:13px;color:var(--ac-text-1)}
.ac-root .ac-org-departure-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ac-root .ac-org-tech{background:transparent;border:0;border-top:1px solid var(--ac-border);border-radius:0;padding:12px 2px 0;min-width:0;box-sizing:border-box}
.ac-root .ac-org-tech-summary{cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:500;color:var(--ac-text-2);line-height:1.6}
.ac-root .ac-org-tech-summary:hover{color:var(--ac-text-1)}
.ac-root .ac-org-tech-toggle{cursor:pointer;margin-left:auto;white-space:nowrap}
.ac-root .ac-org-tech-body{padding-top:12px;display:flex;flex-direction:column;gap:10px;min-width:0}
/* 其余标签页（旧列表/统计卡）统一控件观感：收掉硬编码蓝、圆角与密度收敛到同一套 token */
.ac-root .ac-card,.ac-root .ac-panel,.ac-root .ac-box{background:var(--ac-surface);border:1px solid var(--ac-border);border-radius:var(--ac-radius-card);box-shadow:none}
.ac-root .ac-economy{border:1px solid var(--ac-border);border-radius:var(--ac-radius-card);background:var(--ac-surface-subtle);box-shadow:none}
.ac-root input,.ac-root select,.ac-root textarea{font-family:inherit}
.ac-root .ac-stat{border-radius:10px;border-color:var(--ac-border);background:var(--ac-surface)}
.ac-root .ac-stat:hover{background:var(--ac-surface-muted)}
.ac-root .ac-stat[data-active="true"]{border-color:var(--ac-border-strong);background:var(--ac-surface-muted)}
/* W63：已结束折叠摘要严格单行：标题吃剩余宽度并省略，时间/徽标不收缩不换行；窄屏也不回绕。 */
.ac-root .ac-org-ended-body .ac-org-ended-row{flex-wrap:nowrap;min-width:0}
.ac-root .ac-org-ended-row .ac-org-ended-title{flex:1 1 0%;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;word-break:normal}
.ac-root .ac-org-ended-row .ac-org-ended-meta{flex:0 0 auto;white-space:nowrap}
.ac-root .ac-org-ended-row .ac-badge{flex:0 0 auto;white-space:nowrap}
/* W63：详情里收起的终态任务也是一行：标题弹性省略、徽标/打开按钮固定；验收结论保留在悬浮提示，展开后看完整元信息。 */
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-head{flex-wrap:nowrap;min-width:0}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-toggle{flex:1 1 0%;min-width:0;overflow:hidden;white-space:nowrap;gap:6px}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-title{flex:0 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;word-break:normal}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-toggle .ac-org-ended-meta{flex:0 0 auto;white-space:nowrap}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-toggle .ac-org-ended-verdict{display:none}
.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-task-head>.ac-badge,.ac-root .ac-org-detail-task.is-ended[data-expanded=false] .ac-org-detail-open{flex:0 0 auto}
/* W68：受管 lead 团队（只读、中性灰；仅违规/裁剪失败用既有克制的警示语义色） */
.ac-root .ac-node-team-badge{font-variant-numeric:tabular-nums}
.ac-root .ac-details.ac-node-team{margin-top:10px;padding:12px;border:1px solid var(--ac-border);border-radius:10px;background:var(--ac-surface-subtle);display:flex;flex-direction:column;gap:10px;min-width:0;box-sizing:border-box}
.ac-root .ac-node-team>summary{font-size:13px;font-weight:600;color:var(--ac-text-1);line-height:1.5;padding:0}
.ac-root .ac-team-status{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.ac-root .ac-team-totals{display:flex;flex-direction:column;gap:2px;font-size:12px;color:var(--ac-text-2);line-height:1.55;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.ac-root .ac-team-members{display:flex;flex-direction:column;gap:6px;min-width:0}
.ac-root .ac-team-member{padding:8px 10px;border:1px solid var(--ac-border);border-radius:8px;background:var(--ac-surface);display:flex;flex-direction:column;gap:4px;min-width:0}
.ac-root .ac-team-member-main{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.ac-root .ac-team-member-name{font-size:13px;font-weight:500;color:var(--ac-text-1);overflow-wrap:anywhere;min-width:0}
.ac-root .ac-team-member-meta{font-size:12px;color:var(--ac-text-2);line-height:1.55;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.ac-root .ac-team-member-error{font-size:12px;color:var(--ac-danger);line-height:1.55;overflow-wrap:anywhere}
.ac-root .ac-team-subtitle{font-size:12px;font-weight:600;color:var(--ac-text-2);line-height:1.5;margin-bottom:2px}
.ac-root .ac-team-violation,.ac-root .ac-team-rejected-item{font-size:12px;line-height:1.55;overflow-wrap:anywhere;padding:1px 0}
.ac-root .ac-team-violation{color:var(--ac-warn)}
.ac-root .ac-team-rejected-item{color:var(--ac-text-2)}
.ac-root .ac-team-truncated{font-variant-numeric:tabular-nums}
@media (max-width:520px){
  .ac-root .ac-body{padding:14px 12px 24px}
  .ac-root .ac-org-projectOwner{padding:16px}
  .ac-root .ac-org-projectOwner>.ac-org-occ,.ac-root .ac-org-projectOwner>.ac-org-objective,.ac-root .ac-org-projectOwner>.ac-org-stats,.ac-root .ac-org-zero-note{padding-left:0}
  .ac-root .ac-org-project-owner-tile{width:36px;height:36px}
  .ac-root .ac-org-detail-header{padding:16px}
  .ac-root .ac-org-detail-task-toggle .ac-org-ended-meta{display:none}
}
`;
  }

  // W74：价值观页样式。沿用 W63 设计变量；容器查询适配右栏窄面板与较宽窗口。
  function valuesW74Css() {
    return `
.ac-root .ac-values{display:flex;flex-direction:column;gap:16px;width:100%;max-width:1180px;margin:0 auto;min-width:0}
.ac-root .ac-values *{box-sizing:border-box}
.ac-root .ac-values-hero{display:flex;flex-direction:column;gap:8px;padding:18px 20px;border:1px solid var(--ac-border);border-radius:var(--ac-radius-card);background:linear-gradient(135deg,var(--ac-accent-soft),rgba(37,99,235,0) 62%),var(--ac-surface);box-shadow:var(--ac-shadow-card);min-width:0}
.ac-root .ac-values-kicker{font-size:12px;font-weight:650;letter-spacing:.04em;color:var(--ac-accent)}
.ac-root .ac-values-back{align-self:flex-start}
.ac-root .ac-values-title{margin:0;font-size:24px;font-weight:700;line-height:1.2;letter-spacing:-.02em;color:var(--ac-text-1)}
.ac-root .ac-values-lead{margin:0;max-width:78ch;font-size:13px;line-height:1.7;color:var(--ac-text-2)}
.ac-root .ac-values-index{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}
.ac-root .ac-values-chip{display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border:1px solid var(--ac-border);border-radius:999px;background:var(--ac-surface);color:var(--ac-text-1);font:inherit;font-size:12px;line-height:1.4;cursor:pointer;white-space:nowrap}
.ac-root .ac-values-chip:hover{border-color:rgba(37,99,235,.4);color:var(--ac-accent);background:var(--ac-accent-soft)}
.ac-root .ac-values-chip:focus-visible{outline:2px solid var(--ac-accent);outline-offset:2px}
.ac-root .ac-values-source{margin:0;font-size:12px;line-height:1.5;color:var(--ac-text-3)}
.ac-root .ac-values-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px;align-items:stretch;min-width:0}
.ac-root .ac-value-card{display:flex;flex-direction:column;gap:10px;min-width:0;padding:15px 16px 14px;border:1px solid var(--ac-border);border-radius:var(--ac-radius-card);background:var(--ac-surface);box-shadow:var(--ac-shadow-card);scroll-margin-top:12px}
.ac-root .ac-value-head{display:flex;align-items:center;gap:9px;min-width:0}
.ac-root .ac-value-no{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:30px;height:24px;padding:0 6px;border-radius:7px;background:var(--ac-accent-soft);color:var(--ac-accent);font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:.03em}
.ac-root .ac-value-name{margin:0;font-size:16px;font-weight:650;line-height:1.35;color:var(--ac-text-1);min-width:0;overflow-wrap:anywhere}
.ac-root .ac-value-core{margin:-2px 0 0;font-size:13px;font-weight:600;line-height:1.5;color:var(--ac-text-1)}
.ac-root .ac-value-body{display:flex;flex-direction:column;gap:5px;min-width:0}
.ac-root .ac-value-label{font-size:12px;font-weight:650;letter-spacing:.02em;color:var(--ac-text-3)}
.ac-root .ac-value-behaviors{display:flex;flex-direction:column;gap:5px;margin:0;padding:0;list-style:none}
.ac-root .ac-value-behavior{position:relative;margin:0;padding-left:12px;font-size:12.5px;line-height:1.65;color:var(--ac-text-2);overflow-wrap:anywhere}
.ac-root .ac-value-behavior::before{content:"";position:absolute;left:1px;top:.68em;width:4px;height:4px;border-radius:50%;background:var(--ac-accent);opacity:.65}
.ac-root .ac-value-counter{display:flex;gap:7px;align-items:baseline;margin-top:auto;padding:7px 9px;border-radius:8px;background:var(--ac-surface-muted);font-size:12px;line-height:1.5;min-width:0}
.ac-root .ac-value-counter-label{flex:none;font-size:12px;font-weight:650;color:var(--ac-warn);letter-spacing:.02em}
.ac-root .ac-value-counter-text{min-width:0;color:var(--ac-text-2);overflow-wrap:anywhere}
.ac-root .ac-values-review{display:flex;flex-direction:column;gap:7px;padding:14px 16px;border:1px solid rgba(37,99,235,.22);border-left:4px solid var(--ac-accent);border-radius:12px;background:var(--ac-surface);box-shadow:var(--ac-shadow-card);min-width:0}
.ac-root .ac-values-review-kicker{font-size:12px;font-weight:650;letter-spacing:.04em;color:var(--ac-accent)}
.ac-root .ac-values-review-title{margin:0;font-size:16px;font-weight:650;line-height:1.35;color:var(--ac-text-1)}
.ac-root .ac-values-review-cadence{margin:0;font-size:12px;line-height:1.65;color:var(--ac-text-2)}
.ac-root .ac-values-review-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:10px 18px;margin-top:2px}
.ac-root .ac-values-review-col{display:flex;flex-direction:column;gap:4px;min-width:0}
.ac-root .ac-values-review-subtitle{font-size:12px;font-weight:650;line-height:1.5;color:var(--ac-text-1)}
.ac-root .ac-values-review-list{display:flex;flex-direction:column;gap:4px;margin:0;padding-left:16px;font-size:12px;line-height:1.65;color:var(--ac-text-2)}
.ac-root .ac-values-review-item{padding-left:1px;overflow-wrap:anywhere}
.ac-root .ac-values-check{padding:10px 14px;border:1px solid var(--ac-border);border-radius:12px;background:var(--ac-surface-subtle);min-width:0}
.ac-root .ac-values-check-summary{cursor:pointer;font-size:12.5px;font-weight:600;color:var(--ac-text-1);line-height:1.6}
.ac-root .ac-values-check-summary:focus-visible{outline:2px solid var(--ac-accent);outline-offset:2px;border-radius:4px}
.ac-root .ac-values-check-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:5px 18px;margin:10px 0 4px;padding-left:20px;font-size:12px;line-height:1.65;color:var(--ac-text-2)}
.ac-root .ac-values-check-item{padding-left:2px;overflow-wrap:anywhere}
.ac-root .ac-values-check-foot{margin:6px 0 2px;font-size:12px;line-height:1.6;color:var(--ac-text-3)}
.ac-root .ac-values-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:4px;padding-top:10px;border-top:1px solid var(--ac-border);min-width:0}
.ac-root .ac-values-toolbar-info{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;flex:1 1 240px}
.ac-root .ac-values-toolbar-note{font-size:12px;line-height:1.55;color:var(--ac-text-3);overflow-wrap:anywhere}
.ac-root .ac-values-toolbar-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ac-root .ac-values-error{font-size:12px;line-height:1.55;color:var(--ac-danger);padding:6px 9px;border-radius:8px;background:var(--ac-danger-bg);overflow-wrap:anywhere}
.ac-root .ac-values-confirm{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 10px;border:1px dashed var(--ac-border);border-radius:8px;background:var(--ac-surface-muted);min-width:0}
.ac-root .ac-values-confirm-text{flex:1 1 220px;font-size:12px;line-height:1.55;color:var(--ac-text-2);overflow-wrap:anywhere}
.ac-root .ac-standing-editor{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px solid var(--ac-border);border-left:4px solid var(--ac-accent);border-radius:var(--ac-radius-card);background:var(--ac-surface);box-shadow:var(--ac-shadow-card);min-width:0}
.ac-root .ac-standing-editor-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-width:0}
.ac-root .ac-standing-editor-kicker{font-size:12px;font-weight:650;letter-spacing:.04em;color:var(--ac-accent)}
.ac-root .ac-standing-editor-title{margin:0;font-size:16px;font-weight:650;line-height:1.35;color:var(--ac-text-1);overflow-wrap:anywhere}
.ac-root .ac-standing-editor-text{margin:0;font-size:12.5px;line-height:1.7;color:var(--ac-text-2);overflow-wrap:anywhere}
.ac-root .ac-standing-editor-notes{margin:0;display:flex;flex-direction:column;gap:2px;font-size:12px;line-height:1.55;color:var(--ac-text-3);overflow-wrap:anywhere}
.ac-root .ac-standing-editor-notes p{margin:0}
.ac-root .ac-value-edit{display:flex;flex-direction:column;gap:7px;min-width:0}
.ac-root .ac-value-edit-label{font-size:12px;font-weight:650;letter-spacing:.02em;color:var(--ac-text-3)}
.ac-root .ac-value-edit-input,.ac-root .ac-value-edit-textarea{width:100%;box-sizing:border-box}
.ac-root .ac-standing-editor .ac-value-edit-input{flex:0 0 auto;height:32px;box-sizing:border-box}
.ac-root .ac-value-edit-behavior{display:flex;align-items:flex-start;gap:6px;min-width:0}
.ac-root .ac-value-edit-behavior .ac-value-edit-textarea{flex:1 1 auto;min-width:0}
.ac-root .ac-value-edit-remove{flex:none}
.ac-root .ac-value-edit-hint{font-size:12px;color:var(--ac-text-3)}
@container acpanel (max-width: 420px){
  .ac-root .ac-values{gap:12px}
  .ac-root .ac-values-hero{padding:14px}
  .ac-root .ac-values-title{font-size:21px}
  .ac-root .ac-values-lead{font-size:12.5px;line-height:1.65}
  .ac-root .ac-values-grid{grid-template-columns:1fr;gap:10px}
  .ac-root .ac-value-card{padding:13px 13px 12px}
  .ac-root .ac-values-review{padding:12px 12px 12px 11px}
  .ac-root .ac-values-review-grid{grid-template-columns:1fr;gap:9px}
  .ac-root .ac-values-check{padding:9px 11px}
}
`;
  }

  // ---------- 样式注入 ----------
  function ensureStyle() {
    if (doc.getElementById("ac-panel-style")) return;
    var style = doc.createElement("style");
    style.id = "ac-panel-style";
    style.textContent = CSS + [".ac-manuals{margin:8px 0 10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff)}",".ac-manuals-head{display:flex;align-items:center;gap:8px;margin-bottom:6px}",".ac-manuals-title{font-weight:600}",".ac-manuals-note{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);margin:4px 0}",".ac-manuals-row{display:flex;gap:8px;margin:8px 0 4px}",".ac-manual-chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}",".ac-manual-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-secondary,#f3f4f6);font-size:12px}",".ac-manual-chip-meta{color:var(--dsw-alias-text-secondary,#6b7280);font-size:12px}",".ac-fallback{color:var(--dsw-alias-text-warning,#b45309);border-bottom:1px dotted currentColor;cursor:help}",".ac-manual-body{width:100%;min-height:140px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.55;margin-top:6px}",".ac-manual-grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin:8px 0 0}",".ac-manual-actions{display:flex;gap:8px;margin-top:8px;align-items:center}",".ac-manual-hint{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}"].join("");
    style.textContent += [
      ".ac-project-owner-section{margin:10px 0 12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff)}",
      ".ac-project-owner-card{padding:8px 10px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;margin:6px 0;background:var(--dsw-alias-bg-secondary,#f9fafb)}",
      ".ac-project-owner-head{display:flex;align-items:center;justify-content:space-between;gap:8px}",
      ".ac-project-owner-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-project-owner-name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".ac-project-owner-meta{display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);margin:4px 0}",
      ".ac-project-owner-fields{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}",
      ".ac-project-owner-field{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-elevated,#fff);border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);font-size:12px}",
      ".ac-project-owner-field-label{color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-project-owner-field-warn{border-color:var(--dsw-alias-text-warning,#b45309);color:var(--dsw-alias-text-warning,#b45309)}",
      ".ac-project-owner-temps{margin-top:6px;display:flex;flex-direction:column;gap:2px}",
      ".ac-project-owner-temp{display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-duty-section{margin:6px 0 12px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px}",
      ".ac-duty-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".ac-duty-summary{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-duty-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:4px 0;border-top:1px dashed var(--dsw-alias-border-subtle,#e5e7eb);font-size:12px}",
      ".ac-duty-kind{font-weight:600}",
      ".ac-duty-meta{color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-duty-row.is-escalated{background:color-mix(in srgb,var(--dsw-alias-text-danger,#dc2626) 6%,transparent);border-radius:6px;padding-left:6px}",
      ".ac-duty-note{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);margin-top:4px}",
      ".ac-delivered-row{padding:8px 10px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;margin:6px 0;background:var(--dsw-alias-bg-secondary,#f9fafb)}",
      ".ac-delivered-title{font-weight:600;margin-bottom:4px}",
      ".ac-delivered-meta{display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);align-items:center}",
      ".ac-p0-dot{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-text-danger,#dc2626);font-weight:600;font-size:12px}",
      ".ac-p0-dot::before{content:'';width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-text-danger,#dc2626);display:inline-block}",
      ".ac-inline-note{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-project-owner-occupancy{margin-top:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-project-owner-temp-occupancy{flex-basis:100%;width:100%;font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-project-owner-revoke{margin:8px 0 12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;background:var(--dsw-alias-bg-elevated,#fff);font-size:12px;line-height:1.55;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-project-owner-revoke-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 0}",
      ".ac-project-owner-revoke-confirm{flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 0 2px;border-top:1px dashed var(--dsw-alias-border-subtle,#e5e7eb)}",
      ".ac-project-owner-revoke-confirm-text{flex-basis:100%;color:var(--dsw-alias-text-warning,#b45309)}",
      ".ac-project-owner-revoke .ac-input{flex:1 1 240px;min-width:160px}",
      ".ac-economy{margin:6px 0 10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-economy-title{font-weight:600;color:var(--dsw-alias-text-primary,#374151);margin-bottom:4px}",
      ".ac-economy-rows{display:flex;flex-direction:column;gap:2px}",
      ".ac-economy-row{line-height:1.5}"
    ].join("");
    style.textContent += orgW63Css();
    style.textContent += orgW64Css();
    style.textContent += orgW72NativeCss();
    style.textContent += deskW65Css();
    style.textContent += valuesW74Css();
    style.textContent += workbenchCss();
    (doc.head || doc.documentElement).appendChild(style);
  }

  // ---------- 渲染骨架 ----------
  function render() {
    if (dock.destroyed || !dock.root) return;
    // W69：输入控件获得焦点不再阻塞重绘（轮询/SSE 可随时刷新）；只有显式模态层打开时挂起。
    if (dock.modalDepth > 0) {
      dock.renderPending = true;
      return;
    }
    doRender();
  }

  function flushPendingRender() {
    if (dock.destroyed || !dock.renderPending) return;
    dock.renderPending = false;
    render();
  }

  /**
   * 提交/批准等 mutation 成功后调用：把焦点从表单/select 上释放，再强制一次渲染。
   */
  function releaseFocus() {
    var active = doc.activeElement;
    if (active && dock.root && dock.root.contains(active) && typeof active.blur === "function") {
      try { active.blur(); } catch (error) { /* 焦点已失效：忽略 */ }
    }
    dock.renderPending = false;
  }

  function findByFocusKey(root, key) {
    if (!root || !key) return null;
    var nodes = [];
    try { nodes = root.querySelectorAll("[data-focus-key]") || []; } catch (e) { nodes = []; }
    for (var i = 0; i < nodes.length; i += 1) {
      try { if (nodes[i].getAttribute("data-focus-key") === key) return nodes[i]; } catch (e) { /* ignore */ }
    }
    return null;
  }

  function findByDataAttr(root, attr, value) {
    if (!root || !attr || !value) return null;
    var nodes = [];
    try { nodes = root.querySelectorAll("[" + attr + "]") || []; } catch (e) { nodes = []; }
    for (var i = 0; i < nodes.length; i += 1) {
      try { if (nodes[i].getAttribute(attr) === value) return nodes[i]; } catch (e) { /* ignore */ }
    }
    return null;
  }

  function safeScrollIntoView(el, opts) {
    if (!el || typeof el.scrollIntoView !== "function") return false;
    try { el.scrollIntoView(opts || { block: "nearest" }); return true; } catch (e) { return false; }
  }

  function safeFocus(el, preventScroll) {
    if (!el || typeof el.focus !== "function") return false;
    try { el.focus(preventScroll ? { preventScroll: true } : undefined); return true; } catch (e) {
      try { el.focus(); return true; } catch (e2) { return false; }
    }
  }

  function focusPageTitle(root) {
    var el = root && root.querySelector ? (root.querySelector(".ac-wb-title") || root.querySelector(".ac-page-title-main") || root.querySelector(".ac-title-main")) : null;
    if (!el) return null;
    if (!el.hasAttribute || !el.hasAttribute("tabindex")) {
      try { el.setAttribute("tabindex", "-1"); } catch (e) { /* ignore */ }
    }
    return el;
  }

  function doRender() {
    var root = dock.root;
    if (!root) return;
    routeReconcileFromMirror();
    var page = pageMode();
    var previousBody = root.querySelector(".ac-body");
    var activeKey = routeActiveFocusKey();
    var pendingAfter = dock.afterRender && typeof dock.afterRender === "object" ? dock.afterRender : null;
    dock.afterRender = null;
    var scrollTop = pendingAfter && typeof pendingAfter.scrollTop === "number"
      ? pendingAfter.scrollTop
      : (page ? (root.scrollTop || 0) : (previousBody ? (previousBody.scrollTop || 0) : 0));
    clearEl(root);
    appendIf(root, renderNotice());
    appendIf(root, renderInjectionWarning());
    var route = dock.route && typeof dock.route.name === "string" ? dock.route : { name: "projects" };
    // W69A：案头完整版只在「待决策」；组织首页只留只读摘要。待决策页由路由器直接处理（见下）。
    if (route.name === "decisions") appendIf(root, renderChairmanDesk());
    var body = h("div", "ac-body");
    if (route.name === "task" || dock.view === "detail") renderDetail(body);
    if (route.name === "decisions") {
      if (dock.view === "list" || dock.view === "detail") { /* 旧镜像直接改 view 时按镜像渲染（兼容旧测试钩子） */ }
      appendIf(body, renderDecisionsPage());
    } else if (route.name === "resources") appendIf(body, renderResources());
    else if (route.name === "values") appendIf(body, renderValuesPage());
    else if (route.name === "projects") appendIf(body, renderWorkbench());
    else appendIf(body, renderWorkbench());
    // W69B：面包屑/返回只出现在项目负责人详情、任务详情、事业群页（唯一返回；旧 detail head 的返回按钮已移除）。
    if (route.name === "task") {
      var crumb = renderBreadcrumb(route);
      if (crumb) {
        if (typeof body.insertBefore === "function" && body.firstChild) body.insertBefore(crumb, body.firstChild);
        else body.appendChild(crumb);
      }
    }
    root.appendChild(body);
    if (pendingAfter) {
      if (page) root.scrollTop = scrollTop;
      else body.scrollTop = scrollTop;
      var focusKey = pendingAfter.focusKey;
      var target = focusKey ? findByFocusKey(root, focusKey) : null;
      if (!target && focusKey === "page-title") target = focusPageTitle(root);
      if (target) safeFocus(target, true);
      var anchor = pendingAfter.anchorKey ? findByFocusKey(root, pendingAfter.anchorKey) : null;
      if (anchor) safeScrollIntoView(anchor, { block: "nearest" });
      if (pendingAfter.revealKey) {
        var revealed = findByDataAttr(root, "data-fold-body", pendingAfter.revealKey);
        if (revealed) safeScrollIntoView(revealed, { block: "nearest" });
      }
      if (pendingAfter.focusAfterKey) {
        var fa = findByFocusKey(root, pendingAfter.focusAfterKey);
        if (fa) safeFocus(fa, true);
      }
    } else {
      if (page) root.scrollTop = scrollTop;
      else body.scrollTop = scrollTop;
      if (activeKey) {
        var keep = findByFocusKey(root, activeKey);
        if (keep) safeFocus(keep, true);
      }
    }
    // 路由归并提示在本次路由内保持可见（跨重绘/轮询不消失）；下一次 applyRoute 会清掉或替换。
  }


  /** 连接状态（SSE/轮询）小按钮：page 模式的工具条与右侧栏头部共用。 */
  function renderConn() {
    var stream = dock.stream || { kind: "off" };
    var state = "off";
    var label = "未连接";
    if (stream.kind === "sse") {
      if (stream.state === "live") { state = "live"; label = "实时"; }
      else { state = "connecting"; label = "连接中"; }
    } else if (stream.kind === "fallback") {
      state = "fallback";
      label = "轮询";
    }
    var conn = h("button", "ac-conn");
    conn.type = "button";
    conn.setAttribute("data-state", state);
    conn.title = connTitle(stream);
    conn.appendChild(h("i", "ac-dot"));
    conn.appendChild(h("span", "ac-conn-label", label));
    if (dock.lastUpdatedAt) conn.appendChild(h("span", "ac-tick", timeText(dock.lastUpdatedAt)));
    // P1-4：SSE 假死/轮询失败时把「数据有多旧」直接摆在状态条上，而不是只靠颜色。
    var stale = staleMinutes();
    if (stale > 0) {
      conn.setAttribute("data-stale", "true");
      conn.appendChild(h("span", "ac-conn-stale", "数据已 " + stale + " 分钟未更新"));
    }
    conn.addEventListener("click", function () {
      if (dock.stream.kind === "fallback") retryStream();
      else if (dock.stream.state === "live") connectStream(0);
      else connectStream(dock.stream.attempts || 0);
    });
    return conn;
  }

  // 最后成功刷新与现在的间隔（分钟）；不到 SSE_STALL_MS 返回 0，避免正常节奏下闪提示。
  function staleMinutes() {
    var at = asDate(dock.lastUpdatedAt);
    if (!at) return 0;
    var age = Date.now() - at.getTime();
    if (age < SSE_STALL_MS) return 0;
    return Math.max(1, Math.floor(age / 60000));
  }

  function connTitle(stream) {
    var stale = staleMinutes();
    var suffix = stale > 0 ? "；数据已 " + stale + " 分钟未更新" : "";
    if (!stream || stream.kind === "off") return "未连接（点击重连实时推送）" + suffix;
    if (stream.kind === "fallback") return "SSE 不可用，已降级为每 " + Math.round(POLL_MS / 1000) + " 秒轮询；后台最多 30 秒一次自动重连（点击立即重试）" + suffix;
    if (stream.state === "live") return "实时推送已连接（点击重建连接）" + suffix;
    return "正在建立 SSE 连接（点击立即重连）" + suffix;
  }

  // ---------- 整页模式：任务/项目负责人双选择器（多任务并行、多项目负责人实例） ----------
  function scopeSwitch() {
    var wrap = h("span", "ac-scope-switch");
    wrap.setAttribute("data-field", "scope");
    var counts = dock.list && dock.list.scopeCounts && typeof dock.list.scopeCounts === "object"
      ? dock.list.scopeCounts
      : {};
    [["recent", "近期"], ["history", "历史"]].forEach(function (pair) {
      var key = pair[0];
      var count = num(counts[key]);
      var button = btn(pair[1] + (count > 0 ? "（" + count + "）" : ""), "ac-scope-btn", function () {
        if (dock.scope === key) return;
        dock.scope = key;
        dock.listShown = LIST_PAGE;
        loadState({ force: true });
      });
      button.type = "button";
      button.setAttribute("data-scope", key);
      if (dock.scope === key) button.setAttribute("data-active", "true");
      button.title = key === "recent" ? "默认只看近期活跃任务；历史不影响注意力" : "查看历史任务（只读，可搜索）";
      wrap.appendChild(button);
    });
    return wrap;
  }

  /** 详情页顶部「当前任务」切换器：只在当前所选项目负责人实例的任务之间切换。 */
  function renderCurrentTaskBar(campaign) {
    var wrap = h("div", "ac-task-switcher");
    wrap.setAttribute("data-field", "current-task-bar");
    wrap.appendChild(h("span", "ac-page-field-label", "当前任务"));
    var select = h("select", "ac-select");
    select.setAttribute("data-field", "current-task");
    select.title = "在同一项目负责人实例的任务之间切换";
    var campaigns = (dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : []).filter(function (item) {
      return supervisorKey(item) === supervisorKey(campaign);
    });
    var seen = false;
    campaigns.forEach(function (item) {
      if (!item || !item.id) return;
      if (item.id === campaign.id) seen = true;
      select.appendChild(new Option(taskOptionLabel(item), item.id));
    });
    if (!seen) select.appendChild(new Option(taskOptionLabel(campaign), campaign.id));
    select.value = campaign.id;
    select.addEventListener("change", function () {
      var next = select.value;
      if (next && next !== campaign.id) openDetail(next);
    });
    wrap.appendChild(select);
    var scopeText = dock.supervisorFilter && dock.supervisorFilter !== "all" ? "该项目负责人 " : "全部项目负责人 ";
    wrap.appendChild(h("span", "ac-inline-note", scopeText + campaigns.length + " 个任务"));
    return wrap;
  }

  // ---------- 三区导航：任务 / 待决策(n) / 资源 ----------
  // 明细加载后，n 与下方列表逐条一致（窄屏/宽屏同一计数）；未加载时退回服务端 summary。
  function attentionEntryCount(entry) {
    var campaign = entry && entry.campaign ? entry.campaign : null;
    if (!campaign) return 0;
    var approvals = (campaign.approvals || []).filter(function (item) { return item && item.actionable; }).length;
    var questions = (campaign.questions || []).filter(function (item) { return item && item.actionable; }).length;
    return approvals + questions;
  }

  function attentionLoadedCount() {
    if (!dock.attention || !dock.attention.loadedAt) return null;
    var items = Array.isArray(dock.attention.items) ? dock.attention.items : [];
    return items.reduce(function (total, entry) { return total + attentionEntryCount(entry); }, 0);
  }

  function attentionNumber() {
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    // 标题 n 用服务端「可操作总数」，不再用已加载明细数：明细只加载前 12 个任务，
    // 用已加载数会让标题随滚动/刷新跳动，也会与尚未加载的待决策不一致。
    if (dock.supervisorFilter && dock.supervisorFilter !== "all") {
      var loaded = attentionLoadedCount();
      if (loaded !== null) return loaded;
      return projectAttentionCount(campaigns.filter(function (campaign) { return supervisorKey(campaign) === dock.supervisorFilter; }));
    }
    var summary = dock.list && dock.list.attention && typeof dock.list.attention === "object" ? dock.list.attention : null;
    if (summary && typeof summary.actionable === "number") return num(summary.actionable);
    return projectAttentionCount(campaigns);
  }

  function zoneHead(title, note, actions) {
    var head = h("div", "ac-zone-head");
    head.appendChild(h("span", "ac-zone-title", title));
    if (note) head.appendChild(h("span", "ac-zone-note", note));
    if (Array.isArray(actions)) {
      var right = h("span", "ac-zone-actions");
      actions.forEach(function (action) { right.appendChild(action); });
      head.appendChild(right);
    }
    return head;
  }

  function errorBanner(text, retry) {
    if (!text) return null;
    var note = h("div", "ac-error-text", text);
    if (typeof retry === "function") {
      var box = h("div", "ac-error-box");
      box.appendChild(note);
      box.appendChild(btn("重试", "ac-btn-sm", retry));
      return box;
    }
    return note;
  }


  // v8/W87：会话入口只用宿主内现有 openSession 跳转；不使用 dsh-app 自定义协议（在 Web GUI 中不会生效）。
  // 原生 button 保留键盘 Enter/Space 可访问性，点击必须拦住冒泡（卡片/行自身带详情点击）。
  function sessionLink(sessionId, label) {
    if (!sessionId) return null;
    var btn = h("button", "ac-session-link", label || "打开会话 ↗");
    btn.setAttribute("type", "button");
    // 隐私：只写用途，不把原始 sessionId 放进 title/文本；sessionId 只在闭包与跳转调用里使用。
    btn.title = "在 DSH 原生会话中打开";
    btn.addEventListener("click", function (e) {
      if (e && typeof e.preventDefault === "function") e.preventDefault();
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      jumpToSession(sessionId);
    });
    return btn;
  }
  // ---------- W72：原生子代理（自动纳管）区样式 ----------
  function orgW72NativeCss() {
    return [
      ".ac-native-sub{margin-top:6px;padding-top:8px;border-top:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.12));display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".ac-native-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-native-count{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}",
      ".ac-native-note{font-size:12px;line-height:1.5;color:var(--dsw-alias-text-tertiary,#8a8f98);overflow-wrap:anywhere}",
      ".ac-native-sub>.ac-notice{margin:0}",
      ".ac-native-list{display:flex;flex-direction:column;gap:0;min-width:0}",
      ".ac-native-node{padding:6px 0 6px 8px;border-left:2px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.12));display:flex;flex-direction:column;gap:4px;min-width:0;box-sizing:border-box}",
      ".ac-native-node-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}",
      ".ac-native-name{font-size:12px;font-weight:600;overflow-wrap:anywhere;min-width:0}",
      ".ac-native-label{font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#5b626d);word-break:break-word}",
      ".ac-native-node-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);min-width:0}",
      ".ac-native-id{font-family:ui-monospace,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}",
      ".ac-native-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}",
      ".ac-native-compose{display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".ac-native-input{width:100%;box-sizing:border-box;font:inherit;font-size:12px;line-height:1.45;padding:5px 7px;border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.16));border-radius:6px;background:var(--dsw-alias-bg-secondary,#fff);color:var(--dsw-alias-label-primary,#1f2328);resize:vertical}",
      ".ac-native-confirm{border:1px solid rgba(217,119,6,.35);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,#1f2328);overflow-wrap:anywhere}",
      ".ac-native-unknown{font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#6b7280);overflow-wrap:anywhere}",
      ".ac-native-empty{font-size:12px;line-height:1.5;color:var(--dsw-alias-text-tertiary,#8a8f98)}"
    ].join("");
  }

  function projectOwnerStylesOnce() {
    if (dock.root && dock.root.querySelector("#ac-project-owner-style")) return;
    var style = h("style");
    style.id = "ac-project-owner-style";
    style.textContent = [
      ".ac-project-owner-home{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(330px,.9fr);gap:14px;align-items:start;width:100%}",
      "@media (max-width:1040px){.ac-project-owner-home{grid-template-columns:1fr}}",
      ".ac-project-owner-col{min-width:0}",
      ".ac-project-owner-h{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);letter-spacing:.4px;margin:2px 0 8px}",
      ".ac-project-owner-card{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;padding:12px 14px;margin-bottom:10px;cursor:pointer;display:block}",
      ".ac-project-owner-card:hover{border-color:var(--dsw-alias-border-hover,rgba(0,0,0,.18))}",
      ".ac-project-owner-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".ac-ws-actions{display:flex;align-items:center;gap:6px;margin-left:auto;flex-wrap:wrap}",
      ".ac-project-owner-card button{cursor:pointer}",
      ".ac-project-owner-card.is-folded{opacity:.82;border-style:dashed}",
      ".ac-ws-folded{margin-top:12px;border-top:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.12));padding-top:4px}",
      ".ac-ws-folded>summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);padding:5px 0;user-select:none}",
      ".ac-ws-fold-reason{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:2px 0 0}",
      ".ac-project-owner-ended{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 0;margin-top:6px;border-top:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.1));font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);cursor:default}",
      ".ac-project-owner-ended-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
      ".ac-project-owner-ended-title{margin-top:8px;font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98)}",
      ".ac-project-owner-name{font-weight:600;font-size:14px}",
      ".ac-project-owner-role{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98)}",
      ".ac-project-owner-meta{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);margin-top:4px;font-family:ui-monospace,Menlo,monospace}",
      ".ac-project-owner-path{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".ac-project-owner-stats{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:8px;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-project-owner-dot{color:var(--dsw-alias-text-tertiary,#8a8f98);opacity:.6}",
      ".ac-project-owner-stat b{font-size:13px;font-weight:600;font-family:ui-monospace,Menlo,monospace;margin-right:2px}",
      ".ac-project-owner-stat span{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98)}",
      ".ac-project-owner-dec{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;overflow:hidden;position:sticky;top:4px}",
      ".ac-project-owner-dec-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));font-weight:600;font-size:13px}",
      ".ac-project-owner-count{margin-left:auto;font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);font-family:ui-monospace,Menlo,monospace}",
      ".ac-project-owner-row{padding:10px 12px;border-bottom:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.06))}",
      ".ac-project-owner-row:last-child{border-bottom:0}",
      ".ac-project-owner-row-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap}",
      ".ac-project-owner-row-title{font-weight:600;font-size:13px}",
      ".ac-project-owner-row-why{font-size:12px;color:var(--dsw-alias-text-secondary,#5b626d);margin-top:5px;line-height:1.5}",
      ".ac-project-owner-row-acts{display:flex;gap:6px;margin-top:7px;flex-wrap:wrap}",
      ".ac-project-owner-empty{padding:12px;font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98)}",
      ".ac-session-link{font-size:12px;color:#2f6fed;text-decoration:none;border:1px solid rgba(47,111,237,.35);background:rgba(47,111,237,.06);border-radius:6px;padding:1px 7px;white-space:nowrap}",
      ".ac-session-link:hover{background:rgba(47,111,237,.12)}",
      ".ac-project-owner-org{margin:0 0 10px}",
      ".ac-project-owner-org .ac-project-owner-lvl{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:8px;margin-bottom:6px;background:var(--dsw-alias-bg-tertiary,rgba(0,0,0,.02))}",
      ".ac-project-owner-org .ac-project-owner-lvl b{font-size:13px}",
      ".ac-project-owner-org .ac-project-owner-sub{margin-left:22px;border-left:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.12));padding-left:12px}",
      ".ac-sev{font-size:12px;border-radius:5px;padding:0 6px;font-weight:600}",
      ".ac-sev.p0{background:#fdecec;color:#c0392b}",
      ".ac-sev.p1{background:#fff5e5;color:#b7791f}",
      ".ac-sev.r3{background:#f1ecff;color:#6b46c1}",
      /* W61：集群治理组织页（第一页） */
      ".ac-orgpage{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0}",
      ".ac-orgboard{display:flex;flex-direction:column;align-items:stretch;min-width:0}",
      ".ac-org-chairman{align-self:center;text-align:center;background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.10));border-radius:12px;padding:10px 20px;box-shadow:0 1px 2px rgba(0,0,0,.04);max-width:100%;box-sizing:border-box}",
      ".ac-org-chairman-title{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}",
      ".ac-org-chairman-name{font-weight:700;font-size:14px}",
      ".ac-org-chairman-note{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);margin-top:3px}",
      ".ac-org-connector{width:2px;height:16px;margin:0 auto;background:var(--dsw-alias-separator-primary,rgba(0,0,0,.14))}",
      ".ac-org-level{min-width:0}",
      ".ac-org-level-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 8px;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-org-level-title{font-weight:600;color:var(--dsw-alias-label-primary,#1f2328)}",
      ".ac-org-level-note{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98)}",
      ".ac-org-projectOwners{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:12px;align-items:start;min-width:0}",
      ".ac-org-projectOwner{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.09));border-top:3px solid #2f6fed;border-radius:12px;padding:12px 14px;min-width:0;display:flex;flex-direction:column;gap:5px;box-shadow:0 1px 2px rgba(0,0,0,.03);box-sizing:border-box}",
      ".ac-org-project-owner-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".ac-org-project-owner-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-org-project-owner-name{font-weight:700;font-size:14px;overflow-wrap:anywhere}",
      ".ac-org-project-owner-id{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);min-width:0}",
      ".ac-org-mono{font-family:ui-monospace,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}",
      ".ac-org-muted{color:var(--dsw-alias-text-tertiary,#8a8f98);font-size:12px}",
      ".ac-org-occ{font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280);line-height:1.45;overflow-wrap:anywhere}",
      ".ac-org-objective{margin:2px 0 0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-primary,#1f2328);word-break:break-word}",
      ".ac-org-stats{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,#1f2328);word-break:break-word}",
      ".ac-org-project-owner-open{align-self:flex-start;margin-top:2px;cursor:pointer}",
      ".ac-org-project-owner-tasks{margin-top:6px;padding-top:8px;border-top:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.12));display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".ac-org-subhead{font-size:12px;font-weight:600;color:var(--dsw-alias-text-secondary,#6b7280);letter-spacing:.2px;margin-top:2px}",
      ".ac-org-empty-note{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);padding:4px 0}",
      ".ac-org-task{border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-left:3px solid #2f6fed;border-radius:8px;padding:7px 9px;background:var(--dsw-alias-bg-tertiary,rgba(0,0,0,.02));min-width:0;display:flex;flex-direction:column;gap:4px;box-sizing:border-box}",
      ".ac-org-task.is-ended{border-left-color:var(--dsw-alias-separator-primary,rgba(0,0,0,.18));opacity:.92}",
      ".ac-org-task.is-blocked{border-left-color:#d97706}",
      ".ac-org-task-head{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-org-task-title{background:none;border:0;padding:0;margin:0;text-align:left;cursor:pointer;font:inherit;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);line-height:1.4;word-break:break-word;flex:1 1 150px;min-width:0}",
      ".ac-org-task-title:hover{text-decoration:underline}",
      ".ac-org-task-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}",
      ".ac-org-units{font-family:ui-monospace,Menlo,monospace;font-size:12px}",
      ".ac-org-nodes{display:flex;flex-direction:column;gap:2px;margin-top:2px;padding-left:8px;border-left:2px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.10));min-width:0}",
      ".ac-org-node{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:12px;line-height:1.45;padding:1px 0;min-width:0}",
      ".ac-org-node-kind{color:var(--dsw-alias-text-tertiary,#8a8f98);font-size:12px;white-space:nowrap}",
      ".ac-org-node-title{font-weight:500;word-break:break-word;min-width:0}",
      ".ac-org-node-note{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-org-node-err{color:#b42318}",
      ".ac-org-fold{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;padding:8px 12px;min-width:0}",
      ".ac-org-fold>summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);user-select:none;line-height:1.5}",
      ".ac-org-fold-body{padding-top:10px;min-width:0}",
      ".ac-org-legacy-row{display:flex;flex-direction:column;gap:3px;padding:7px 0;border-bottom:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.08));min-width:0}",
      ".ac-org-legacy-row:last-child{border-bottom:0}",
      ".ac-org-legacy-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;min-width:0}",
      ".ac-org-link-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;width:100%;text-align:left;background:none;border:0;padding:4px 0;cursor:pointer;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary,#1f2328);line-height:1.45;min-width:0}",
      ".ac-org-link-row:hover .ac-org-link-title{text-decoration:underline}",
      ".ac-org-link-title{font-weight:500;word-break:break-word;min-width:0}",
      ".ac-org-legacy-tasks{margin-top:2px;font-size:12px;min-width:0}",
      ".ac-org-legacy-tasks>summary{cursor:pointer;color:var(--dsw-alias-text-secondary,#6b7280)}",
      /* W61：项目负责人详情页（第二页） */
      ".ac-org-switcher{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
      ".ac-org-switch-btn{cursor:pointer;border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.12));background:var(--dsw-alias-bg-secondary,#fff);border-radius:999px;padding:5px 12px;font-size:12px;color:var(--dsw-alias-label-primary,#1f2328);max-width:100%;white-space:normal;text-align:left;box-sizing:border-box;overflow-wrap:anywhere}",
      ".ac-org-switch-btn.is-active{background:#2f6fed;border-color:#2f6fed;color:#fff;font-weight:600}",
      ".ac-org-detail-header{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.09));border-top:3px solid #2f6fed;border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:5px;min-width:0;box-sizing:border-box}",
      ".ac-org-filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;padding:9px 12px;min-width:0;box-sizing:border-box}",
      ".ac-org-chips{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}",
      ".ac-org-filter-chip{cursor:pointer;border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.12));background:var(--dsw-alias-bg-tertiary,rgba(0,0,0,.02));border-radius:999px;padding:3px 10px;font-size:12px;color:var(--dsw-alias-label-primary,#1f2328);white-space:normal}",
      ".ac-org-filter-chip.is-active{background:#2f6fed;border-color:#2f6fed;color:#fff;font-weight:600}",
      ".ac-org-search{flex:1 1 180px;min-width:120px;max-width:100%;font:inherit;font-size:12px;padding:5px 9px;border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.14));border-radius:8px;background:var(--dsw-alias-bg-primary,#fff);color:var(--dsw-alias-label-primary,#1f2328);box-sizing:border-box}",
      ".ac-org-clear{cursor:pointer;white-space:nowrap}",
      ".ac-org-section-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:700;color:var(--dsw-alias-label-primary,#1f2328);margin-bottom:2px}",
      ".ac-org-detail{display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".ac-org-detail-root{display:flex;align-items:center;gap:7px;flex-wrap:wrap;background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.09));border-radius:10px;padding:8px 12px;font-size:13px;min-width:0;box-sizing:border-box}",
      ".ac-org-detail-root-dot{width:8px;height:8px;border-radius:50%;background:#2f6fed;flex:none}",
      ".ac-org-detail-root-name{font-weight:700;word-break:break-word}",
      ".ac-org-detail-tasks{display:flex;flex-direction:column;gap:7px;margin-left:10px;padding-left:10px;border-left:2px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.12));min-width:0}",
      ".ac-org-detail-task{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:10px;padding:8px 10px;min-width:0;display:flex;flex-direction:column;gap:5px;box-sizing:border-box}",
      ".ac-org-detail-task[data-expanded=true]{border-color:var(--dsw-alias-separator-primary,rgba(0,0,0,.14))}",
      ".ac-org-detail-task-head{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-org-detail-task-toggle{display:flex;align-items:flex-start;gap:5px;flex:1 1 170px;min-width:0;background:none;border:0;padding:0;margin:0;text-align:left;cursor:pointer;font:inherit;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328);line-height:1.45}",
      ".ac-org-caret{flex:none;width:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);font-size:12px;line-height:1.6}",
      ".ac-org-detail-task-title{word-break:break-word;min-width:0}",
      ".ac-org-detail-task-toggle:hover .ac-org-detail-task-title{text-decoration:underline}",
      ".ac-org-detail-open{cursor:pointer;white-space:nowrap;flex:none}",
      ".ac-org-detail-task-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}",
      ".ac-org-detail-nodes{display:flex;flex-direction:column;gap:5px;margin-top:2px;padding:6px 0 0 10px;border-top:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.10));border-left:2px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.10));min-width:0}",
      ".ac-org-detail-node{padding:4px 0;min-width:0;display:flex;flex-direction:column;gap:2px}",
      ".ac-org-detail-node-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}",
      ".ac-org-detail-node-kind{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);white-space:nowrap}",
      ".ac-org-detail-node-title{font-size:12px;font-weight:600;word-break:break-word;min-width:0}",
      ".ac-org-detail-node-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-org-detail-node-summary{font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#5b626d);word-break:break-word}",
      ".ac-org-detail-node-summary.is-error{color:#b42318}",
      ".ac-chip.ac-org-node-mode{font-size:12px;padding:0 5px}",
      ".ac-org-leaf{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0;box-sizing:border-box}",
      ".ac-org-leaf-count{font-size:13px;font-weight:700}",
      ".ac-leaf-list{display:flex;flex-direction:column;gap:0;min-width:0}",
      ".ac-leaf-item{padding:8px 0;border-bottom:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.08));display:flex;flex-direction:column;gap:3px;min-width:0}",
      ".ac-leaf-item:last-child{border-bottom:0}",
      ".ac-leaf-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}",
      ".ac-leaf-kind{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);white-space:nowrap}",
      ".ac-leaf-title{font-size:13px;font-weight:600;word-break:break-word;min-width:0}",
      ".ac-leaf-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-leaf-summary{font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#5b626d);word-break:break-word}",
      ".ac-leaf-summary.is-error{color:#b42318}",
      ".ac-org-leaf-toggle{align-self:flex-start;cursor:pointer}",
      ".ac-org-loading-note{font-size:12px;color:var(--dsw-alias-text-tertiary,#8a8f98);padding:3px 0}",
      ".ac-org-departures{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0;box-sizing:border-box}",
      ".ac-org-departure-row{padding:7px 0;border-bottom:1px dashed var(--dsw-alias-separator-primary,rgba(0,0,0,.08));display:flex;flex-direction:column;gap:3px;min-width:0}",
      ".ac-org-departure-row:last-child{border-bottom:0}",
      ".ac-org-departure-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;min-width:0}",
      ".ac-org-departure-state{font-weight:600;font-size:12px}",
      ".ac-org-departure-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}",
      ".ac-org-tech{background:var(--dsw-alias-bg-secondary,#fff);border:1px solid var(--dsw-alias-separator-primary,rgba(0,0,0,.08));border-radius:12px;padding:8px 12px;min-width:0;box-sizing:border-box}",
      ".ac-org-tech-summary{cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2328)}",
      ".ac-org-tech-toggle{cursor:pointer;margin-left:auto;white-space:nowrap}",
      ".ac-org-tech-body{padding-top:10px;display:flex;flex-direction:column;gap:8px;min-width:0}"
    ].join("");
    style.textContent += orgW63Css();
    if (dock.root) dock.root.appendChild(style);
  }
  // 计数必须与「事业群」列表同口径，否则会出现「总览（1）但进去 0 个」的假计数。
  // W59：页签计数 = 主列表（visibleWorkspaceGroups）长度，自动收起与人工删除的都不计。
  function visibleWorkspaceCount() {
    return visibleWorkspaceGroups().length;
  }
  function aobjKeys(obj) {
    var out = [];
    Object.keys(obj || {}).forEach(function (k) { if (k) out.push(k); });
    return out;
  }
  function workspaceGroups(campaigns) {
    var groups = {};
    campaigns.forEach(function (c) {
      var key = c.workspace || "";
      if (!groups[key]) groups[key] = { path: c.workspace || "", campaigns: [] };
      groups[key].campaigns.push(c);
    });
    var list = Object.keys(groups).map(function (k) { return groups[k]; });
    list.sort(function (a, b) { return b.campaigns.length - a.campaigns.length; });
    return list;
  }

  // ---------- W59：事业群自动收起 + 面板删除（软隐藏） ----------
  // 主列表规则（默认行为，无需逐条操作）：
  //   显示 = 有项目负责人名册记录（primary / 在岗 temp / 已结束 ended） 或 有非终态 campaign，
  //          且没有被人类显式删除；delivered（待验收）不算已结束；
  //   折叠 = 其余自动收起（reason "auto"），或人类显式删除的（reason "hidden"）。
  // 折叠区里的自动收起项可「显示」→ dock.wsPinned[key]=1（仅本次会话置顶，不落盘）；
  // 显式删除项只能「恢复」（POST /api/workspaces/hide hidden:false，从 ui-hidden.json 移除）。
  var WS_UNASSIGNED_KEY = "__unassigned__";
  var WS_PRUNE_TERMINAL = ["completed", "accepted", "rejected", "cancelled"];

  function workspaceGroupKey(path) {
    var text = path === null || path === undefined ? "" : String(path).trim();
    return text || WS_UNASSIGNED_KEY;
  }
  function hiddenWorkspaceTable() {
    var hidden = dock.list && dock.list.hiddenWorkspaces && typeof dock.list.hiddenWorkspaces === "object" ? dock.list.hiddenWorkspaces : null;
    return hidden || {};
  }
  function workspaceExplicitlyHidden(g) {
    var hidden = hiddenWorkspaceTable();
    return Object.prototype.hasOwnProperty.call(hidden, workspaceGroupKey(g && g.path));
  }
  function workspaceHasOpenCampaign(g) {
    var campaigns = g && Array.isArray(g.campaigns) ? g.campaigns : [];
    return campaigns.some(function (c) { return WS_PRUNE_TERMINAL.indexOf(String((c && c.status) || "")) < 0; });
  }
  function workspaceProjectOwnerRecords(g) {
    var key = workspaceGroupKey(g && g.path);
    var path = g && g.path ? g.path : "";
    var ids = Object.create(null);
    (g && Array.isArray(g.campaigns) ? g.campaigns : []).forEach(function (c) { if (c && c.workspaceId) ids[c.workspaceId] = true; });
    return projectOwnerWorkspaces().filter(function (ws) {
      if (ws.workspacePath && workspaceGroupKey(ws.workspacePath) === key) return true;
      if (path && ws.workspacePath && ws.workspacePath === path) return true;
      return ws.workspacePath ? false : Boolean(ws.workspaceId && ids[ws.workspaceId]);
    });
  }
  function workspaceHasProjectOwnerRecord(g) {
    return workspaceProjectOwnerRecords(g).length > 0;
  }
  function workspaceAutoHidden(g) {
    return !workspaceExplicitlyHidden(g) && !workspaceHasProjectOwnerRecord(g) && !workspaceHasOpenCampaign(g);
  }
  function workspacePinned(g) {
    return Boolean(dock.wsPinned && dock.wsPinned[workspaceGroupKey(g && g.path)]);
  }
  function partitionWorkspaceGroups(groups) {
    var visible = [];
    var folded = [];
    (groups || []).forEach(function (g) {
      if (workspaceExplicitlyHidden(g)) { folded.push({ group: g, reason: "hidden" }); return; }
      if (workspaceAutoHidden(g)) {
        if (workspacePinned(g)) visible.push(g);
        else folded.push({ group: g, reason: "auto" });
        return;
      }
      visible.push(g);
    });
    return { visible: visible, folded: folded };
  }
  function visibleWorkspaceGroups() {
    var campaigns = (dock.list && Array.isArray(dock.list.campaigns)) ? dock.list.campaigns : [];
    return partitionWorkspaceGroups(workspaceGroups(campaigns)).visible;
  }
  function groupProjectOwner(g) {
    var found = null;
    g.campaigns.forEach(function (c) {
      if (found) return;
      var cand = (c.projectOwner && c.projectOwner.sessionId) || (c.supervisor && c.supervisor.sessionId) || (c.singleInterface && c.singleInterface.sessionId) || null;
      if (cand) found = { sessionId: cand, name: (c.projectOwner && (c.projectOwner.name || c.projectOwner.agent)) || (c.supervisor && c.supervisor.agent) || "" };
    });
    return found;
  }
  // ---------- W61：集群治理组织页（第一页 dock.view==="projectOwner"）与项目负责人详情页（第二页 dock.view==="list"） ----------
  // 两页的组织/末端/离任投影全部来自 panel-model 纯函数；本层只做 DOM、懒加载与交互。
  var ORG_NODE_CONCURRENCY = 4;
  var ORG_UNASSIGNED_PREVIEW = 20;
  var ORG_LEGACY_PREVIEW = 16;
  var ORG_FILTER_STATUSES = ["open", "ended", "blocked", "all", "completed", "cancelled"];

  function orgCampaigns() {
    return dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
  }

  function orgProjectOwnersRaw() {
    return dock.list && dock.list.projectOwners && typeof dock.list.projectOwners === "object" ? dock.list.projectOwners : {};
  }

  // W62：面板归档表（ui-hidden.json 的 hidden，只做显示层过滤；缺省/损坏一律按空表处理，不影响在岗名册与任务归属）。
  function orgArchivedTable() {
    var table = dock.list && dock.list.hiddenWorkspaces;
    return table && typeof table === "object" ? table : {};
  }

  function orgArchivedKeySet() {
    var table = orgArchivedTable();
    var out = Object.create(null);
    if (Array.isArray(table)) {
      table.forEach(function (raw) { if (typeof raw === "string" && raw.trim()) out[raw.trim()] = true; });
      return out;
    }
    Object.keys(table).forEach(function (raw) {
      var key = typeof raw === "string" ? raw.trim() : "";
      if (key) out[key] = true;
    });
    return out;
  }

  // 任务所属工作区键（与 panel-model 的 campaignWorkspaceInfo 同口径：path 优先，缺省退回 id）。
  function orgTaskWorkspaceKey(task) {
    if (!task || typeof task !== "object") return "";
    var path = "";
    var id = typeof task.workspaceId === "string" ? task.workspaceId.trim() : "";
    if (typeof task.workspace === "string") path = task.workspace.trim();
    else if (task.workspace && typeof task.workspace === "object") {
      path = typeof task.workspace.path === "string" ? task.workspace.path.trim() : "";
      if (!id && typeof task.workspace.id === "string") id = task.workspace.id.trim();
    }
    if (!path && typeof task.workspacePath === "string") path = task.workspacePath.trim();
    return path || id;
  }

  // legacy 历史监工组：组内每个任务都明确属于已归档工作区才整组隐藏；任一条缺工作区或不属于归档工作区则保留，不误伤同名/无归属组。
  function orgLegacyGroupArchived(group, archivedKeys) {
    var tasks = group && Array.isArray(group.tasks) ? group.tasks : [];
    if (!tasks.length) return false;
    for (var i = 0; i < tasks.length; i++) {
      var key = orgTaskWorkspaceKey(tasks[i]);
      if (!key || !archivedKeys[key]) return false;
    }
    return true;
  }

  function orgVisibleLegacy(view) {
    var groups = view && Array.isArray(view.legacy) ? view.legacy : [];
    var archivedKeys = orgArchivedKeySet();
    return groups.filter(function (group) { return !orgLegacyGroupArchived(group, archivedKeys); });
  }

  // ---------- W64：一核五层组织架构页（纯展示；口径全部来自 panel-model 纯函数） ----------
  function orgW64Css() {
    return [
      ".ac-root .ac-w64-link{color:var(--dsw-alias-text-link,#2563eb);text-decoration:none;font-size:13px}",
      ".ac-root .ac-w64-link:hover{text-decoration:underline}",
      ".ac-root .ac-w64-head{display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".ac-root .ac-w64-back{align-self:flex-start}",
      ".ac-root .ac-w64-titleline{display:flex;flex-wrap:wrap;align-items:center;gap:8px}",
      ".ac-root .ac-w64-title{margin:0;font-size:18px;font-weight:600;color:var(--dsw-alias-text-primary,#111827);overflow-wrap:anywhere}",
      ".ac-root .ac-w64-actions{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}",
      ".ac-root .ac-w64-banner{padding:8px 10px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-text-secondary,#6b7280);display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
      ".ac-root .ac-w64-group{display:flex;flex-direction:column;gap:12px;min-width:0}",
      ".ac-root .ac-w64-layers{display:flex;flex-direction:column;gap:12px;min-width:0}",
      ".ac-root .ac-w64-layer{min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer,#fff);font-size:12px;line-height:1.55;color:var(--dsw-alias-text-primary,#374151)}",
      ".ac-root .ac-w64-layer-s5{background:var(--dsw-alias-bg-subtle,#f9fafb)}",
      ".ac-root .ac-w64-layer-title{margin:0 0 6px;font-size:13px;font-weight:600;color:var(--dsw-alias-text-primary,#111827);display:flex;flex-wrap:wrap;gap:6px;align-items:center}",
      ".ac-root .ac-w64-muted{color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-root .ac-w64-row{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:3px 0;min-width:0}",
      ".ac-root .ac-w64-col{display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".ac-root .ac-w64-wrap{overflow-wrap:anywhere;word-break:break-word;min-width:0}",
      ".ac-root .ac-w64-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}",
      ".ac-root .ac-w64-chip{cursor:pointer;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);background:transparent;border-radius:999px;padding:3px 10px;font-size:12px;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-root .ac-w64-chip[aria-pressed=\"true\"]{font-weight:600;color:var(--dsw-alias-text-primary,#111827);border-color:var(--dsw-alias-text-primary,#374151);background:var(--dsw-alias-bg-subtle,#f3f4f6)}",
      ".ac-root .ac-w64-input{min-width:180px;flex:1 1 200px;padding:5px 8px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;font-size:12px;background:transparent;color:inherit}",
      ".ac-root .ac-w64-card{border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:4px;min-width:0;margin:4px 0}",
      ".ac-root .ac-w64-card-title{font-weight:600;color:var(--dsw-alias-text-primary,#111827)}",
      ".ac-root .ac-w64-dim{color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-root .ac-w64-warn{color:var(--dsw-alias-text-danger,#b45309)}",
      ".ac-root .ac-w64-tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}",
      ".ac-root .ac-w64-tab{cursor:pointer;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;padding:3px 10px;font-size:12px;background:transparent;color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-root .ac-w64-tab[aria-pressed=\"true\"]{font-weight:600;color:var(--dsw-alias-text-primary,#111827);border-color:var(--dsw-alias-text-primary,#374151);background:var(--dsw-alias-bg-subtle,#f3f4f6)}",
      ".ac-root .ac-w64-ended-row{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:4px 0;border-top:1px solid var(--dsw-alias-border-subtle,#f3f4f6)}",
      ".ac-root .ac-w64-s1row{border-top:1px solid var(--dsw-alias-border-subtle,#f3f4f6);padding:6px 0;display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".ac-root .ac-w64-nodes{display:flex;flex-direction:column;gap:3px;min-width:0}",
      ".ac-root .ac-w64-node{border-left:2px solid var(--dsw-alias-border-subtle,#e5e7eb);padding:3px 0 3px 8px;display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;min-width:0}",
      ".ac-root .ac-w64-fold{border:none;padding:0;margin:0;min-width:0}",
      ".ac-root .ac-w64-fold>summary{cursor:pointer;list-style:none;padding:8px 12px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-radius:10px;font-size:13px;font-weight:600;color:var(--dsw-alias-text-primary,#111827);background:var(--dsw-alias-bg-subtle,#f9fafb)}",
      ".ac-root .ac-w64-fold>summary::-webkit-details-marker{display:none}",
      ".ac-root .ac-w64-fold>summary::before{content:'▸ ';color:var(--dsw-alias-text-secondary,#6b7280)}",
      ".ac-root .ac-w64-fold[open]>summary::before{content:'▾ '}",
      ".ac-root .ac-w64-fold[open]>summary{border-radius:10px 10px 0 0}",
      ".ac-root .ac-w64-fold-body{padding:10px 12px;border:1px solid var(--dsw-alias-border-subtle,#e5e7eb);border-top:none;border-radius:0 0 10px 10px;display:flex;flex-direction:column;gap:6px;font-size:12px;line-height:1.55;min-width:0}",
      ".ac-root .ac-w64-foldwrap{display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".ac-root .ac-w64-relay{padding:8px 10px;border:1px dashed var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;color:var(--dsw-alias-text-secondary,#6b7280);overflow-wrap:anywhere;font-size:12px;line-height:1.55}",
      ".ac-root .ac-w64-dirbar{display:flex;flex-direction:column;gap:6px;margin:0 0 10px}",
      ".ac-root .ac-w64-dir-empty{padding:12px;border:1px dashed var(--dsw-alias-border-subtle,#e5e7eb);border-radius:8px;color:var(--dsw-alias-text-secondary,#6b7280);font-size:12px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
      ".ac-root .ac-org-project-owner-actions .ac-w64-link{font-size:12px}",
      ".ac-root .ac-w64-switch{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;font-size:12px;min-width:0}",
      ".ac-root .ac-w64-switch-current{font-weight:600}",
      ".ac-root .ac-w64-choice{display:flex;flex-direction:column;gap:8px;font-size:13px;min-width:0}",
      ".ac-root .ac-w64-choice h2{margin:0;font-size:16px;font-weight:600;color:var(--dsw-alias-text-primary,#111827)}",
      ".ac-root .ac-w64-candidate{align-self:flex-start;text-align:left}",
      ".ac-root .ac-w64-footer{font-size:12px;line-height:1.5;overflow-wrap:anywhere}",
      ".ac-root .ac-w64-sep{border-top:1px solid var(--dsw-alias-border-subtle,#f3f4f6);margin-top:4px;padding-top:4px}",
      "@media (min-width:900px){.ac-root .ac-w64-layers{display:grid;grid-template-columns:minmax(0,1fr) minmax(240px,300px);gap:12px;align-items:start}.ac-root .ac-w64-layer-s5,.ac-root .ac-w64-layer-s4,.ac-root .ac-w64-layer-comms,.ac-root .ac-w64-layer-base{grid-column:1/-1}.ac-root .ac-w64-layer-s3,.ac-root .ac-w64-layer-s2,.ac-root .ac-w64-layer-s1{grid-column:1}.ac-root .ac-w64-layer-s3s{grid-column:2;grid-row:span 3}}",
      "@media (max-width:899px){.ac-root .ac-w64-layers{display:flex;flex-direction:column;gap:12px}.ac-root .ac-w64-layer-s3s{grid-column:auto;grid-row:auto}}",
      "@media (max-width:520px){.ac-root .ac-w64-layer{padding:8px 10px}.ac-root .ac-w64-title{font-size:16px}.ac-root .ac-w64-input{flex-basis:100%;min-width:0}.ac-root .ac-w64-fold-body{padding:8px 10px}.ac-root .ac-w64-node{padding-left:6px}}"
    ].join("");
  }

  function orgGroupList(view) {
    var out = [];
    if (view && Array.isArray(view.projectOwners)) out = out.concat(view.projectOwners);
    if (view && Array.isArray(view.archivedProjectOwners)) out = out.concat(view.archivedProjectOwners);
    return out;
  }

  function orgCurrentHash() {
    try {
      return win.location && typeof win.location.hash === "string" ? win.location.hash : "";
    } catch (e) { return ""; }
  }

  // W64 路由：只用真实 <a href="#/org…"> + location.hash 赋值 + hashchange；不调用 History API、不听 popstate。
  function orgSetHash(next) {
    if (typeof next !== "string" || next === "") return;
    if (orgCurrentHash() === next) return;
    try {
      if (win.location) win.location.hash = next;
    } catch (e) { /* 只读 location（测试假窗）：不影响视图状态 */ }
  }

  function orgResolveGroup(view, key) {
    if (!PM || typeof PM.resolveGroupByHash !== "function") return [];
    var list = PM.resolveGroupByHash(view, key, typeof PM.groupKeyOf === "function" ? PM.groupKeyOf : undefined);
    return Array.isArray(list) ? list : [];
  }

  function orgStateStatus() {
    if (dock.fullStateLoaded === true) return "ok";
    if (dock.fullStateError || dock.listError) return "error";
    // 兼容旧镜像/测试直接注入 dock.list 的全量形状；工作台瘦身载荷不算全量。
    if (dock.list && dock.list.lean !== true) return "ok";
    return "pending";
  }

  // 纯 reducer 的调用方：视图保持 projectOwner；group/choose 只改内存选择，pending 只暂存意图，规范化只写 location.hash。
  function applyOrgHash() {
    var hash = orgCurrentHash();
    if (typeof PM.isOrgIntentHash !== "function" || !PM.isOrgIntentHash(hash)) return false;
    var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
    var res = PM.orgRouteNext({
      hash: hash,
      view: "projectOwner",
      stateStatus: orgStateStatus(),
      orgGroupKey: dock.orgGroupKey,
      resolve: function (key) { return orgResolveGroup(view, key); }
    });
    if (!res || res.action === "ignore") return false;
    if (res.action === "pending") {
      if (dock.orgPendingHash !== hash) dock.orgPendingHash = hash;
      return false;
    }
    dock.orgPendingHash = null;
    var changed = false;
    if (res.action === "directory") {
      if (dock.orgGroupKey !== null || dock.orgChoiceKey !== null) {
        dock.orgGroupKey = null;
        dock.orgChoiceKey = null;
        dock.orgGroupTab = "open";
        changed = true;
      }
      dock.orgGroupHash = null;
      if (res.normalizeTo) orgSetHash(res.normalizeTo);
      return changed;
    }
    if (res.action === "group") {
      var cands = Array.isArray(res.candidates) ? res.candidates : [];
      var chosen = null;
      for (var i = 0; i < cands.length; i += 1) {
        var c = cands[i];
        var ck = c && c.key !== undefined && c.key !== null ? String(c.key) : (c && c.entry && c.entry.key !== undefined && c.entry.key !== null ? String(c.entry.key) : "");
        if (ck && ck === dock.orgGroupKey) { chosen = c; break; }
      }
      if (!chosen && cands.length) chosen = cands[0];
      var rawKey = chosen && chosen.key !== undefined && chosen.key !== null ? String(chosen.key) : "";
      if (!rawKey) {
        dock.orgGroupKey = null;
        dock.orgChoiceKey = null;
        dock.orgGroupHash = null;
        orgSetHash("#/org");
        return true;
      }
      if (dock.orgGroupKey !== rawKey) {
        dock.orgGroupKey = rawKey;
        dock.orgGroupTab = "open";
        changed = true;
      }
      if (dock.orgChoiceKey !== null) { dock.orgChoiceKey = null; changed = true; }
      dock.orgGroupHash = res.normalizeTo ? String(res.normalizeTo).slice(6) : (typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(rawKey) : null);
      if (res.normalizeTo) orgSetHash(res.normalizeTo);
      return changed;
    }
    if (res.action === "choose") {
      var key = null;
      var list = Array.isArray(res.candidates) ? res.candidates : [];
      for (var j = 0; j < list.length; j += 1) {
        if (list[j] && typeof list[j].groupKey === "string" && list[j].groupKey) { key = list[j].groupKey; break; }
      }
      if (!key && typeof PM.parseOrgHash === "function") {
        var parsed = PM.parseOrgHash(hash);
        if (parsed && parsed.key) key = parsed.key;
      }
      if (!key) { orgSetHash("#/org"); return true; }
      var picked = false;
      if (dock.orgGroupKey !== null) { dock.orgGroupKey = null; picked = true; }
      if (dock.orgChoiceKey !== key) { dock.orgChoiceKey = key; picked = true; }
      dock.orgGroupHash = null;
      return picked;
    }
    // fallback：非法 / 0 候选 / 未知 key → 回目录并规范化 hash。
    var fell = false;
    if (dock.orgGroupKey !== null || dock.orgChoiceKey !== null) {
      dock.orgGroupKey = null;
      dock.orgChoiceKey = null;
      dock.orgGroupTab = "open";
      fell = true;
    }
    dock.orgGroupHash = null;
    if (res.normalizeTo) orgSetHash(res.normalizeTo);
    return fell;
  }

  function onOrgHashChange() {
    if (!dock.root || dock.destroyed) return;
    // 非 projectOwner 视图（resources / attention / list / detail）完全忽略 org hash，不改写 hash。
    if (dock.view !== "projectOwner") return;
    var hash = orgCurrentHash();
    if (typeof PM.isOrgIntentHash !== "function" || !PM.isOrgIntentHash(hash)) return;
    var changed = applyOrgHash();
    if (changed) {
      saveViewState();
      render();
    }
  }

  // 无显式 org hash 启动但记忆里有群选择：仅在首份 state 成功且仍唯一命中时写成真实可分享 hash，否则落回目录。
  function orgRestoreFromMemory() {
    var rawKey = dock.orgGroupKey;
    var gk = rawKey && typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(rawKey) : null;
    var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
    var cands = gk ? orgResolveGroup(view, gk) : [];
    var has = false;
    for (var i = 0; i < cands.length; i += 1) {
      var ck = cands[i] && cands[i].key !== undefined && cands[i].key !== null ? String(cands[i].key) : "";
      if (ck !== "" && ck === String(rawKey)) { has = true; break; }
    }
    if (gk && rawKey && has) {
      dock.orgGroupHash = gk;
      orgSetHash("#/org/" + gk);
      return;
    }
    dock.orgGroupKey = null;
    dock.orgChoiceKey = null;
    dock.orgGroupHash = null;
    dock.orgGroupTab = "open";
    orgSetHash("#/org");
  }

  // ---------- W69：统一 hash 路由（真源） ----------
  // 路由对象：{name:"org"}|{name:"group",key,tab?}|{name:"projectOwner",ck}|{name:"task",tk,tab?}|{name:"decisions"}|{name:"resources",sec?}|{name:"values"}
  // hash 是唯一持久化真源；dock.orgGroupKey/dock.selectedProjectOwnerKey/dock.selectedId/dock.view 只是兼容旧渲染的镜像。
  function routeViewOf(route) {
    if (!route || typeof route.name !== "string") return "projects";
    if (route.name === "projects") return "projects";
    if (route.name === "projectOwner") return "list";
    if (route.name === "task") return "detail";
    if (route.name === "decisions") return "attention";
    if (route.name === "resources") return "resources";
    if (route.name === "values") return "values";
    return "projects";
  }

  function routeGroupRawOf(candidate) {
    if (!candidate) return "";
    if (candidate.key !== undefined && candidate.key !== null) return String(candidate.key);
    if (candidate.entry && candidate.entry.key !== undefined && candidate.entry.key !== null) return String(candidate.entry.key);
    return "";
  }

  function routeGroupCurrent(cands, rawKey) {
    if (!Array.isArray(cands) || !rawKey) return null;
    for (var i = 0; i < cands.length; i += 1) {
      if (routeGroupRawOf(cands[i]) === String(rawKey)) return String(rawKey);
    }
    return null;
  }

  function routeFromMirror() {
    routeReconcileGuard = true;
    try {
      var v = dock.view;
      if (v === "projects") return { name: "projects" };
      if (v === "list") return { name: "projectOwner", ck: null, legacy: true };
      if (v === "detail") return { name: "task", tk: null, tab: dock.detailTab || "overview", legacy: true };
      if (v === "attention") return { name: "decisions" };
      if (v === "resources") return { name: "resources", sec: W69_RESOURCE_SECS_HAS(dock.resourcesTab) ? dock.resourcesTab : "models" };
      if (v === "values") return { name: "values" };
      var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
      if (dock.orgGroupKey !== null && dock.orgGroupHash) {
        var cands = orgResolveGroup(view, dock.orgGroupHash);
        if (routeGroupCurrent(cands, dock.orgGroupKey)) return { name: "group", key: dock.orgGroupHash, tab: dock.orgGroupTab === "ended" ? "ended" : "open" };
      }
      return { name: "projects" };
    } finally {
      routeReconcileGuard = false;
    }
  }
  var routeReconcileGuard = false;
  function W69_RESOURCE_SECS_HAS(sec) {
    var list = PM && PM.W69_RESOURCE_SECS ? PM.W69_RESOURCE_SECS : ["models", "manuals", "capacity", "instance", "diagnostics"];
    return typeof sec === "string" && list.indexOf(sec) >= 0;
  }

  function routeReconcileFromMirror() {
    if (typeof PM.parsePanelHash !== "function") {
      // 无 panel-model 注入（旧宿主降级）：仍按镜像推导路由，保证资源/详情等视图可渲染。
      if (dock.route && typeof dock.route.name === "string" && !dock.route.__derived && routeViewOf(dock.route) === dock.view) return;
      dock.route = routeFromMirror();
      dock.route.__derived = true;
      return;
    }
    if (!dock.route || typeof dock.route.name !== "string" || routeReconcileGuard) {
      dock.route = routeFromMirror();
      dock.route.__derived = true;
      return;
    }
    if (dock.route.__derived === true) {
      // 镜像被旧代码直接改过：重新按镜像推导，不覆盖显式路由。
      dock.route = routeFromMirror();
      dock.route.__derived = true;
      return;
    }
    if (routeViewOf(dock.route) !== dock.view) {
      dock.route = routeFromMirror();
      dock.route.__derived = true;
    }
  }

  function routeHashOf(route) {
    if (typeof PM.buildPanelHash !== "function") return "#/projects";
    return PM.buildPanelHash(route) || "#/projects";
  }

  function routeIdentity(route) {
    if (!route || typeof route.name !== "string") return "";
    if (route.name === "group") return "group:" + (route.key || "");
    if (route.name === "projectOwner") return "projectOwner:" + (route.ck || "");
    if (route.name === "task") return "task:" + (route.tk || "");
    if (route.name === "resources") return "resources:" + (route.sec || "models");
    return route.name;
  }

  function syncMirrorFromRoute(route, entity) {
    dock.route = route;
    dock.view = routeViewOf(route);
    dock.detailFocus = null;
    if (route.name === "projects") {
      dock.selectedId = null;
    } else if (route.name === "org") {
      dock.orgGroupKey = null; dock.orgChoiceKey = null; dock.orgGroupHash = null; dock.orgGroupTab = "open";
      dock.selectedId = null;
    } else if (route.name === "group") {
      var cands = entity && Array.isArray(entity.candidates) ? entity.candidates : [];
      var keepRaw = dock.orgGroupHash === route.key ? dock.orgGroupKey : null;
      var chosenRaw = keepRaw ? routeGroupCurrent(cands, keepRaw) : null;
      if (!chosenRaw && cands.length === 1) chosenRaw = routeGroupRawOf(cands[0]) || null;
      if (chosenRaw) { dock.orgGroupKey = chosenRaw; dock.orgChoiceKey = null; }
      else { dock.orgGroupKey = null; dock.orgChoiceKey = route.key; }
      dock.orgGroupHash = route.key;
      dock.orgGroupTab = route.tab === "ended" ? "ended" : "open";
      dock.selectedId = null;
    } else if (route.name === "projectOwner") {
      dock.orgGroupKey = null; dock.orgChoiceKey = null; dock.orgGroupHash = null;
      dock.selectedProjectOwnerKey = entity && entity.entry && entity.entry.key !== undefined ? String(entity.entry.key) : null;
      dock.selectedId = null;
    } else if (route.name === "task") {
      var camp = entity && entity.campaign ? entity.campaign : null;
      dock.selectedId = camp && camp.id !== undefined ? String(camp.id) : null;
      dock.detailTab = route.tab && route.tab !== "overview" ? route.tab : "overview";
      // 来源决定返回去向（记录真实来源，不写死）：有归属项目负责人 → 回项目负责人详情；否则回组织首页。
      dock.detailFrom = entity && entity.projectOwner ? "list" : "projectOwner";
    } else if (route.name === "decisions") {
      dock.selectedId = null;
    } else if (route.name === "resources") {
      dock.resourcesTab = W69_RESOURCE_SECS_HAS(route.sec) ? route.sec : "models";
      dock.selectedId = null;
    } else if (route.name === "values") {
      dock.selectedId = null;
    }
  }

  function routeScrollTop() {
    if (!dock.root) return 0;
    if (pageMode()) return dock.root.scrollTop || 0;
    var body = dock.root.querySelector(".ac-body");
    return body ? (body.scrollTop || 0) : 0;
  }

  function routeActiveFocusKey() {
    var active = doc.activeElement;
    if (!active || !dock.root || !dock.root.contains(active)) return null;
    try { return active.getAttribute ? active.getAttribute("data-focus-key") : null; } catch (e) { return null; }
  }

  function resetProjectOwnerTransient() {
    dock.projectOwnerFilterStatus = "open";
    dock.projectOwnerFilterQ = "";
    dock.projectOwnerFilterSecond = { blockedOnly: false, needsHuman: false, risk: "", autonomy: "" };
    dock.detailTaskOpen = Object.create(null);
    dock.inspectNode = null;
    dock.actionError = null;
    dock.nodeFilter = { kind: "", status: "", q: "" };
    if (dock.approval && typeof dock.approval === "object") { dock.approval.reviseId = null; dock.approval.error = null; }
    // 折叠按页+实体：清掉上一实体（项目负责人）的页面内折叠，保留同页其他实体的（不存在同页多实体共存）。
    Object.keys(dock.orgFolds || {}).forEach(function (key) {
      if (key.indexOf("f:org:projectOwner:") === 0 || key.indexOf("f:org:leaf:") === 0 || key.indexOf("f:leaf:") === 0) delete dock.orgFolds[key];
    });
  }

  function onRouteEnter(prev, next, source, entity, hash) {
    var prevId = routeIdentity(prev);
    var nextId = routeIdentity(next);
    if (prev && prevId === nextId) return;
    // 离开项目负责人详情：仅按不透明键缓存滚动/焦点恢复点（内存，不写存储）。
    if (prev && prev.name === "projectOwner" && prev.ck) {
      dock.uiMem["projectOwner:" + prev.ck] = { scrollTop: routeScrollTop(), focusKey: routeActiveFocusKey() };
    }
    if (next.name === "projectOwner") {
      var keepProjectOwner = dock.__keepProjectOwnerOnEnter === true;
      dock.__keepProjectOwnerOnEnter = false;
      if (!keepProjectOwner) resetProjectOwnerTransient();
      else {
        dock.detailTaskOpen = Object.create(null);
        dock.inspectNode = null;
        dock.actionError = null;
      }
      var mem = source === "history" && next.ck ? dock.uiMem["projectOwner:" + next.ck] : null;
      dock.afterRender = mem ? { scrollTop: mem.scrollTop || 0, focusKey: mem.focusKey || "page-title" } : { scrollTop: 0, focusKey: "page-title" };
    } else if (next.name === "task") {
      dock.inspectNode = null;
      dock.nodeFilter = { kind: "", status: "", q: "" };
      dock.actionError = null;
      dock.detailError = null;
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      if (dock.fullStateLoaded !== true && dock.__bootHold !== true && dock.fullStateLoading !== true) {
        loadState({ quiet: false });
      }
      if (entity && entity.campaign && entity.campaign.id) loadDetail(String(entity.campaign.id), { quiet: false });
    } else if (next.name === "decisions") {
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      if (dock.fullStateLoaded === true) {
        loadAttention({ force: false });
      } else if (dock.__bootHold !== true && dock.fullStateLoading !== true) {
        // 工作台瘦身模式不含 campaigns：进入待决策前先补全 /api/state，成功后由 loadState 触发 loadAttention。
        loadState({ quiet: false });
      }
      if (typeof deskRequestRefresh === "function") { try { deskRequestRefresh(); } catch (e) {} }
    } else if (next.name === "resources") {
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      // 资源/诊断依赖 /api/state 的 runtime/economy/models 等全量字段。
      if (dock.fullStateLoaded !== true && dock.__bootHold !== true && dock.fullStateLoading !== true) {
        loadState({ quiet: false });
      }
      if (!dock.models) loadModels({ quiet: false });
      if (next.sec === "manuals" || !dock.resourcesTab) refreshManualCatalog();
    } else if (next.name === "values") {
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      if (dock.fullStateLoaded === true) loadWorkbench({ quiet: true });
    } else if (next.name === "group" || next.name === "org") {
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
    } else if (next.name === "projects") {
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      if (dock.fullStateLoaded === true) loadWorkbench({ quiet: true });
    }
  }

  function applyResolvedRoute(res, hash) {
    var prev = dock.route && typeof dock.route.name === "string" ? dock.route : null;
    var source = dock.navIntent === "push" ? "push" : "history";
    dock.navIntent = null;
    dock.lastAppliedHash = hash;
    dock.orgPendingHash = null;
    onRouteEnter(prev, res.route, source, res.entity, hash);
    syncMirrorFromRoute(res.route, res.entity);
    saveViewState();
    render();
    return true;
  }

  function routeInputOfHash(hash) {
    var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
    return { hash: hash, stateStatus: orgStateStatus(), view: view, campaigns: orgCampaigns(), keyFn: typeof PM.groupKeyOf === "function" ? PM.groupKeyOf : undefined };
  }

  // 核心：按当前 location.hash 应用路由。返回 true 表示已处理（含 fallback 改写）。
  function applyRoute() {
    if (typeof PM.panelRouteNext !== "function" || typeof PM.parsePanelHash !== "function") return false;
    var hash = orgCurrentHash();
    var res = PM.panelRouteNext(routeInputOfHash(hash));
    if (!res || res.action === "ignore") return false;
    if (res.action === "pending") {
      dock.pendingRouteHash = hash;
      dock.orgPendingHash = hash;
      // 待决策/任务深链需要全量 campaigns：路由卡在 pending 时补拉 /api/state（启动时由 mountDock 统一拉）。
      if (dock.fullStateLoaded !== true && dock.__bootHold !== true && dock.fullStateLoading !== true) {
        loadState({ quiet: false });
      }
      return false;
    }
    dock.pendingRouteHash = null;
    dock.routeNotice = null;
    if (res.action === "fallback" && res.route && res.route.name === "task" && dock.routeLegacyTask && dock.routeLegacyTask.tk === res.route.tk) {
      // 面板内已知但尚未进入列表的任务（案头看任务/旧入口）：按 id 打开，仍把真实 hash 写进地址栏。
      var legacyId = dock.routeLegacyTask.id;
      dock.routeLegacyTask = null;
      var legacyRoute = { name: "task", tk: res.route.tk, legacy: true };
      var prevLegacy = dock.route && typeof dock.route.name === "string" ? dock.route : null;
      dock.navIntent = null;
      dock.lastAppliedHash = hash;
      dock.orgPendingHash = null;
      onRouteEnter(prevLegacy, legacyRoute, "push", null, hash);
      syncMirrorFromRoute(legacyRoute, null);
      dock.selectedId = legacyId;
      dock.detailTab = "overview";
      saveViewState();
      render();
      if (!(dock.detail && dock.detail.id === legacyId)) loadDetail(legacyId, { quiet: false });
      return true;
    }
    if (res.action === "fallback") {
      dock.routeNotice = res.notice || null;
      var notice = dock.routeNotice;
      // 失效的目标选择不保留在内存镜像里（避免旧群/旧项目负责人残留）。
      dock.orgGroupKey = null; dock.orgChoiceKey = null; dock.orgGroupHash = null; dock.orgGroupTab = "open";
      var target = res.normalizeTo || "#/projects";
      orgSetHash(target);
      // 同步 hashchange 已落地（测试假窗 / 同源同步）则不再重复应用；否则直接按规范路由落地（只读 location 或异步事件）。
      if (dock.lastAppliedHash === target && orgCurrentHash() === target) {
        // 规范 hash 触发的同步 applyRoute 会先清掉 routeNotice；它已渲染完，这里补回并重绘一次，
        // 确保旧组织入口归并等说明不会因 hashchange 同步/异步调度差异而消失。
        if (notice && dock.routeNotice !== notice) {
          dock.routeNotice = notice;
          render();
        }
        return true;
      }
      var res2 = PM.panelRouteNext(routeInputOfHash(target));
      if (res2 && res2.action === "render") {
        dock.routeNotice = notice;
        applyResolvedRoute(res2, target);
        return true;
      }
      return true;
    }
    if (typeof dock.navIntent !== "string" && dock.route && dock.route.__derived) {
      // 旧镜像推导出的路由不占用真实路由身份：一旦进入真正路由流程就清除标记。
      dock.route = null;
    }
    return applyResolvedRoute(res, hash);
  }

  function onRouteChange() {
    if (!dock.root || dock.destroyed) return;
    var hash = orgCurrentHash();
    if (hash === dock.lastAppliedHash && !dock.pendingRouteHash) return;
    // W64/W69 兼容：资源页不解析背景 org 意图 hash（旧契约：资源页期间 location.hash 指向群页不污染群选择镜像、不把用户从资源页切走）。
    // 组织域及任务钻取/待决策仍按统一路由处理 #/org、#/org/<群>、#/org/c/<ck>；显式点「组织」页签走 navigate 落 #/org 首页。
    if (dock.view === "resources" && typeof PM.isOrgIntentHash === "function" && PM.isOrgIntentHash(hash)) return;
    applyRoute();
  }

  // 统一导航入口：所有交互都走这里（hash 真源）；hash 相同则原地重放。
  function navigate(hash, opts) {
    if (typeof hash !== "string" || !PM.parsePanelHash || !PM.parsePanelHash(hash)) return false;
    dock.navIntent = "push";
    var same = orgCurrentHash() === hash;
    if (same) {
      dock.pendingRouteHash = null;
      return applyRoute();
    }
    var replaced = false;
    if (opts && opts.replace) {
      try { if (win.location && typeof win.location.replace === "function") { win.location.replace(hash); replaced = true; } } catch (e) { replaced = false; }
    }
    if (!replaced) orgSetHash(hash);
    if (orgCurrentHash() !== hash) {
      // location 只读（测试假窗/受限宿主）：仍按规范路由落地（地址栏无法改，视图不卡死）。
      dock.lastAppliedHash = "";
      return applyRoute();
    }
    if (dock.lastAppliedHash !== hash && dock.pendingRouteHash !== hash) {
      // 异步 hashchange 尚未到达：先按目标 hash 落地；事件到达后因 lastAppliedHash 相同而跳过。
      return applyRoute();
    }
    dock.navIntent = null;
    return true;
  }

  function routeHashForTask(id, tab) {
    var tk = typeof PM.taskRouteKeyOf === "function" ? PM.taskRouteKeyOf(id) : null;
    if (!tk) return null;
    var route = { name: "task", tk: tk };
    if (tab && tab !== "overview" && (PM.W69_TASK_TABS || []).indexOf(tab) >= 0) route.tab = tab;
    return PM.buildPanelHash(route);
  }

  function routeHashForProjectOwner(key) {
    var ck = typeof PM.projectOwnerRouteKeyOf === "function" ? PM.projectOwnerRouteKeyOf(key) : null;
    return ck ? "#/org/c/" + ck : "#/org";
  }

  function routeProjectOwnerEntryForCampaign(campaign, view) {
    if (!campaign || !view) return null;
    var ws = typeof campaign.workspaceId === "string" ? campaign.workspaceId : (typeof campaign.workspace === "string" ? campaign.workspace : "");
    if (!ws) return null;
    var all = orgGroupList(view);
    for (var i = 0; i < all.length; i += 1) {
      if (all[i] && String(all[i].key) === ws) return all[i];
    }
    return null;
  }

  function orgGroupChooseByKey(rawKey, hashKey) {
    if (typeof rawKey !== "string" || rawKey === "") return;
    dock.orgChoiceKey = null;
    dock.orgPendingHash = null;
    dock.orgGroupKey = rawKey;
    dock.orgGroupHash = typeof hashKey === "string" && hashKey ? hashKey : (typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(rawKey) : null);
    dock.orgGroupTab = "open";
    if (dock.orgGroupHash && typeof PM.parsePanelHash === "function" && PM.parsePanelHash(orgCurrentHash())) {
      var target = "#/org/" + dock.orgGroupHash;
      if (orgCurrentHash() === target) { dock.navIntent = "push"; applyRoute(); return; }
      navigate(target);
      return;
    }
    saveViewState();
    render();
  }

  function orgDirSet(patch) {
    if (!patch || typeof patch !== "object") return;
    var cur = dock.orgDir && typeof dock.orgDir === "object" ? dock.orgDir : { status: "active", activity: "any", q: "" };
    var next = { status: cur.status, activity: cur.activity, q: cur.q };
    if (patch.status === "active" || patch.status === "archived" || patch.status === "all") next.status = patch.status;
    if (patch.activity === "any" || patch.activity === "open" || patch.activity === "idle" || patch.activity === "blocked") next.activity = patch.activity;
    if (typeof patch.q === "string") next.q = patch.q.slice(0, 80);
    var changed = next.status !== dock.orgDir.status || next.activity !== dock.orgDir.activity || next.q !== dock.orgDir.q;
    dock.orgDir = next;
    saveViewState();
    if (changed) render();
  }

  function orgGroupSwitchTab(tab) {
    var next = tab === "ended" ? "ended" : "open";
    if (dock.orgGroupTab === next) return;
    var gk = dock.orgGroupHash || (dock.orgGroupKey && typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(dock.orgGroupKey) : null);
    if (gk && typeof PM.parsePanelHash === "function" && PM.parsePanelHash(orgCurrentHash())) {
      var target = "#/org/" + gk + (next === "ended" ? "?tab=ended" : "");
      if (orgCurrentHash() === target) { dock.navIntent = "push"; applyRoute(); return; }
      navigate(target);
      return;
    }
    dock.orgGroupTab = next;
    saveViewState();
    render();
  }

  function orgGroupFoldToggle(kind, open) {
    if (!dock.orgFolds || typeof dock.orgFolds !== "object") dock.orgFolds = {};
    var value = !!open;
    if (dock.orgFolds[kind] === value) return;
    dock.orgFolds[kind] = value;
    render();
  }

  function orgGroupRawTask(entry, id) {
    var tasks = entry && Array.isArray(entry.tasks) ? entry.tasks : [];
    for (var i = 0; i < tasks.length; i += 1) {
      if (tasks[i] && String(tasks[i].id) === String(id)) return tasks[i];
    }
    return null;
  }

  // S1 行展开：默认收起、不预取；只有展开才 orgEnsureNodes([task])（沿用缓存签名/并发守卫/dock.seq）。
  function groupTaskToggle(id, entry) {
    if (!id) return;
    if (!dock.orgFolds || typeof dock.orgFolds !== "object") dock.orgFolds = {};
    var key = "group-task:" + id;
    var next = !dock.orgFolds[key];
    dock.orgFolds[key] = next;
    if (next) {
      var task = orgGroupRawTask(entry, id);
      if (task) orgEnsureNodes([task]);
    }
    render();
  }

  function orgLoadedNodesMap() {
    var out = {};
    var cache = dock.treeNodes && typeof dock.treeNodes === "object" ? dock.treeNodes : null;
    if (!cache) return out;
    Object.keys(cache).forEach(function (id) {
      var rec = cache[id];
      if (!rec || typeof rec !== "object") return;
      if (rec.loading === true || rec.error) return;
      if (!Array.isArray(rec.nodes)) return;
      out[id] = rec;
    });
    return out;
  }

  // S3*「加载验收证据」：只拉本组非终态任务的节点（已有缓存签名/并发守卫由 orgEnsureNodes 负责）。
  function orgEnsureGroupEvidence(entry) {
    var tasks = entry && Array.isArray(entry.tasks) ? entry.tasks : [];
    var active = [];
    tasks.forEach(function (t) {
      if (!t || typeof t !== "object") return;
      if (typeof orgTaskIsTerminal === "function" ? !orgTaskIsTerminal(t) : true) active.push(t);
    });
    if (!active.length) return;
    orgEnsureNodes(active);
    render();
  }

  function orgW64Layer(cls, layer, title) {
    var sec = h("section", "ac-w64-layer " + cls);
    sec.setAttribute("data-field", "group-layer");
    sec.setAttribute("data-layer", layer);
    if (title) sec.appendChild(h("h3", "ac-w64-layer-title", title));
    return sec;
  }

  function orgRenderGroupHead(view, entry, archived) {
    var head = h("div", "ac-w64-head");
    var back = h("a", "ac-w64-link ac-w64-back", "← 事业群目录");
    back.setAttribute("href", "#/org");
    back.setAttribute("data-field", "group-back");
    head.appendChild(back);
    var titleLine = h("div", "ac-w64-titleline");
    var nameText = typeof PM.groupDisplayName === "function" ? PM.groupDisplayName(entry) : orgProjectOwnerName(entry);
    titleLine.appendChild(h("h2", "ac-w64-title", nameText));
    titleLine.appendChild(badge(archived ? "已归档（仅面板隐藏，可恢复）" : "在岗项目负责人", archived ? "mute" : "ok"));
    head.appendChild(titleLine);
    if (archived) {
      var banner = h("div", "ac-w64-banner");
      banner.setAttribute("data-field", "group-archived-banner");
      banner.appendChild(h("span", "ac-w64-wrap", "该事业群已归档：仅从组织页默认列表隐藏，项目负责人仍在岗、任务照常归属与调度。"));
      var archiveKey = entry && (entry.workspacePath || entry.workspaceId) ? String(entry.workspacePath || entry.workspaceId) : "";
      var restoring = !!archiveKey && dock.wsBusy === archiveKey;
      var restore = btn(restoring ? "处理中…" : "恢复显示", "ac-btn-sm", function () {
        if (archiveKey && !dock.wsBusy) setWorkspaceHidden(archiveKey, false);
      });
      restore.setAttribute("data-field", "group-archived-restore");
      if (restoring) restore.disabled = true;
      banner.appendChild(restore);
      head.appendChild(banner);
    }
    var actions = h("div", "ac-w64-actions");
    var detailBtn = btn("查看项目负责人详情 →", "ac-btn-sm ac-org-project-owner-open", function () {
      openProjectOwnerDetail(entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "");
    });
    detailBtn.setAttribute("data-field", "group-project-owner-detail");
    actions.appendChild(detailBtn);
    var switcher = h("div", "ac-w64-switch");
    switcher.setAttribute("data-field", "group-switch");
    switcher.appendChild(h("span", "ac-w64-muted", "切组 ▾"));
    var all = orgGroupList(view);
    var selfKey = entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "";
    var selfGroup = typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(selfKey) : null;
    var shown = 0;
    all.forEach(function (other) {
      if (!other || typeof other !== "object") return;
      var ok = other.key !== undefined && other.key !== null ? String(other.key) : "";
      if (!ok) return;
      var gk = typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(ok) : null;
      if (!gk) return;
      var label = typeof PM.groupDisplayName === "function" ? PM.groupDisplayName(other) : orgProjectOwnerName(other);
      if (ok === selfKey) {
        var cur = h("span", "ac-w64-switch-current", label);
        cur.setAttribute("aria-current", "page");
        switcher.appendChild(cur);
        shown += 1;
        return;
      }
      var link = h("a", "ac-w64-link", label);
      link.setAttribute("href", "#/org/" + gk);
      link.setAttribute("data-field", "group-switch-link");
      link.setAttribute("data-group-key", gk);
      // 碰撞：另一个同名编码候选与本组共享同一 hash 键，真实链接 href 相同不会触发 hashchange，改为显式选择。
      if (gk === selfGroup) {
        link.addEventListener("click", function (event) {
          if (event && event.preventDefault) event.preventDefault();
          if (event && event.stopPropagation) event.stopPropagation();
          orgGroupChooseByKey(ok, gk);
        });
      }
      switcher.appendChild(link);
      shown += 1;
    });
    if (!shown) switcher.appendChild(h("span", "ac-w64-muted", "暂无其他事业群"));
    actions.appendChild(switcher);
    head.appendChild(actions);
    return head;
  }

  function orgRenderGroupLayerS5(s5) {
    var sec = orgW64Layer("ac-w64-layer-s5", "s5", "S5 · 人类所有者（规则静态卡）");
    var text = s5 && typeof s5.text === "string" ? s5.text : "";
    sec.appendChild(h("div", "ac-w64-wrap", text));
    return sec;
  }

  function orgRenderGroupLayerS4(s4, entry) {
    var sec = orgW64Layer("ac-w64-layer-s4", "s4", "S4 · 监工 / 人类接口层");
    var p = s4 && s4.primary ? s4.primary : {};
    var card = h("div", "ac-w64-card");
    card.setAttribute("data-field", "group-primary");
    var line = h("div", "ac-w64-row");
    line.appendChild(h("span", "ac-w64-card-title", p.nameText || "姓名未登记"));
    line.appendChild(badge(p.archived ? "已归档（仅面板隐藏，可恢复）" : "在岗项目负责人", p.archived ? "mute" : "ok"));
    if (p.occupancy && p.occupancy.label) line.appendChild(badge(p.occupancy.label, p.occupancy.state === "busy" ? "warn" : "mute"));
    card.appendChild(line);
    if (p.objective) card.appendChild(h("div", "ac-w64-wrap", orgClip(p.objective, 80)));
    var rec = p.rosterRecordedAt ? dateTimeText(p.rosterRecordedAt) : "";
    var recDiv = h("div", "ac-w64-muted", "名册记录于 " + (rec && rec !== "—" ? rec : "—"));
    recDiv.setAttribute("data-field", "group-s4-recorded");
    card.appendChild(recDiv);
    var attn = s4 && s4.attention ? s4.attention : {};
    function attnVal(v) { return v === "unprojected" ? "未投影" : fmtNum(num(v)); }
    var attnLine = "本组待拍板 " + attnVal(attn.toDecide) + " · 未决 " + attnVal(attn.deferred) + " · 受阻 " + attnVal(attn.blocked);
    var attnDiv = h("div", "ac-w64-attn", attnLine);
    attnDiv.setAttribute("data-field", "group-s4-attention");
    card.appendChild(attnDiv);
    sec.appendChild(card);
    // 临时项目负责人：来自名册 tempCandidates，只展示可读字段。
    var temps = Array.isArray(s4.temps) ? s4.temps : [];
    var tempsBox = h("div", "ac-w64-col ac-w64-sep");
    tempsBox.setAttribute("data-field", "group-temps");
    tempsBox.appendChild(h("div", "ac-w64-muted", "临时项目负责人"));
    if (temps.length) {
      temps.forEach(function (t) {
        var row = h("div", "ac-w64-row ac-w64-wrap");
        row.setAttribute("data-field", "group-temp");
        row.appendChild(h("span", "ac-w64-card-title", t.name || "临时项目负责人"));
        if (t.occupancy && t.occupancy.label) row.appendChild(badge(t.occupancy.label, t.occupancy.state === "busy" ? "warn" : "mute"));
        if (t.scope) row.appendChild(h("span", "ac-w64-muted", "范围 " + orgClip(t.scope, 60)));
        if (t.objective) row.appendChild(h("span", "ac-w64-muted", orgClip(t.objective, 60)));
        if (t.expiresAt) row.appendChild(h("span", "ac-w64-muted", "到期 " + dateTimeText(t.expiresAt)));
        tempsBox.appendChild(row);
      });
    } else {
      var te = h("div", "ac-w64-muted", s4.tempsEmptyText || "名册无临时项目负责人条目");
      te.setAttribute("data-field", "group-temps-empty");
      tempsBox.appendChild(te);
    }
    sec.appendChild(tempsBox);
    // 已离任：仅名册记录（不展示原始 projectOwnerId/sessionId）。
    var ended = Array.isArray(s4.rosterEnded) ? s4.rosterEnded : [];
    var endedBox = h("div", "ac-w64-col ac-w64-sep");
    endedBox.setAttribute("data-field", "group-roster-ended-box");
    endedBox.appendChild(h("div", "ac-w64-muted", "已离任（名册记录）"));
    if (ended.length) {
      ended.forEach(function (r) {
        var role = r.roleLabel || r.label || "已离任项目负责人";
        var row = h("div", "ac-w64-row ac-w64-wrap");
        row.setAttribute("data-field", "group-roster-ended");
        row.appendChild(badge(role, "mute"));
        if (r.name) row.appendChild(h("span", "ac-w64-card-title", r.name));
        if (r.stateLabel) row.appendChild(h("span", "ac-w64-muted", r.stateLabel));
        if (r.createdAt) row.appendChild(h("span", "ac-w64-muted", "记录于 " + dateTimeText(r.createdAt)));
        if (r.expiresAt) row.appendChild(h("span", "ac-w64-muted", "到期 " + dateTimeText(r.expiresAt)));
        endedBox.appendChild(row);
      });
    } else {
      var ee = h("div", "ac-w64-muted", s4.rosterEndedEmptyText || "名册中暂无已离任记录");
      ee.setAttribute("data-field", "group-roster-ended-empty");
      endedBox.appendChild(ee);
    }
    var dn = h("div", "ac-w64-muted ac-w64-wrap", s4.departureNote || "");
    dn.setAttribute("data-field", "group-departure-note");
    endedBox.appendChild(dn);
    sec.appendChild(endedBox);
    // 历史监工 / 经办：按会话归组的旧口径，默认折叠，不展示原始会话 ID。
    var legacy = Array.isArray(s4.legacy) ? s4.legacy : [];
    if (legacy.length) {
      var fold = h("details", "ac-org-fold ac-w64-legacy");
      fold.setAttribute("data-field", "group-legacy");
      var foldKey = "group-legacy:" + (entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "");
      orgBindFold(fold, foldKey);
      fold.appendChild(h("summary", "ac-org-fold-summary", (s4.legacyTitle || "历史监工 / 经办") + "（" + fmtNum(legacy.length) + "）"));
      orgSyncFoldAria(fold);
      var body = h("div", "ac-org-fold-body ac-w64-col");
      legacy.forEach(function (g) {
        var stats = g && g.stats ? g.stats : {};
        var row = h("div", "ac-w64-row ac-w64-wrap");
        row.setAttribute("data-field", "group-legacy-row");
        row.appendChild(h("span", "ac-w64-card-title", (g && (g.label || g.name)) || "未命名监工组"));
        row.appendChild(h("span", "ac-w64-muted", "任务 " + fmtNum(num(stats.total)) + " · 完成 " + fmtNum(num(stats.completed)) + " · 取消 " + fmtNum(num(stats.cancelled)) + " · 受阻 " + fmtNum(num(stats.blocked))));
        if (g && g.latestAt) row.appendChild(h("span", "ac-w64-muted", timeAgo(g.latestAt) || dateTimeText(g.latestAt)));
        body.appendChild(row);
      });
      fold.appendChild(body);
      sec.appendChild(fold);
    }
    return sec;
  }

  function orgRenderGroupLayerS3(s3, entry) {
    var sec = orgW64Layer("ac-w64-layer-s3", "s3", "S3 · 交付 / 集成层（本组在办）");
    var tab = dock.orgGroupTab === "ended" ? "ended" : "open";
    var activeCount = num(s3 && s3.activeCount);
    var endedCount = num(s3 && s3.endedCount);
    var tabs = h("div", "ac-w64-tabs");
    tabs.setAttribute("data-field", "group-task-tabs");
    var openTab = btn("在办 " + fmtNum(activeCount), "ac-w64-tab", function () { orgGroupSwitchTab("open"); });
    openTab.setAttribute("data-field", "group-tab-open");
    openTab.setAttribute("aria-pressed", tab === "open" ? "true" : "false");
    tabs.appendChild(openTab);
    var endedTab = btn("已结束 " + fmtNum(endedCount), "ac-w64-tab", function () { orgGroupSwitchTab("ended"); });
    endedTab.setAttribute("data-field", "group-tab-ended");
    endedTab.setAttribute("aria-pressed", tab === "ended" ? "true" : "false");
    tabs.appendChild(endedTab);
    sec.appendChild(tabs);
    var rows = tab === "open" ? (Array.isArray(s3.items) ? s3.items : []) : (Array.isArray(s3.endedItems) ? s3.endedItems : []);
    if (!rows.length) {
      var emText;
      if (s3.emptyKey === "no-tasks") emText = s3.emptyText || "该事业群暂无归属任务";
      else if (tab === "ended") emText = s3.emptyText && endedCount > 0 && activeCount === 0 ? s3.emptyText : "暂无已结束任务";
      else emText = s3.emptyText || "在办 0";
      // ended 页签在「在办 0 且已结束 0」时显示空态；无任务时保留 no-tasks 文案。
      if (tab === "ended" && s3.emptyKey === "no-open-no-ended") emText = s3.emptyText || "在办 0 · 暂无已结束任务";
      var em = h("div", "ac-w64-muted ac-w64-empty", emText);
      em.setAttribute("data-field", "group-s3-empty");
      sec.appendChild(em);
      var other = tab === "open" ? "ended" : "open";
      var otherCount = tab === "open" ? endedCount : activeCount;
      if (otherCount > 0 && s3.emptyKey !== "no-tasks") {
        var sw = btn(tab === "open" ? "已结束 " + fmtNum(endedCount) + " 个任务 → 已结束" : "在办 " + fmtNum(activeCount) + " 个任务 → 在办", "ac-btn-sm ac-w64-linkbtn", function () { orgGroupSwitchTab(other); });
        sw.setAttribute("data-field", "group-tab-switch");
        sec.appendChild(sw);
      }
      return sec;
    }
    rows.forEach(function (task) {
      var id = task && task.id !== undefined && task.id !== null ? String(task.id) : "";
      if (tab === "ended") {
        var erow = h("div", "ac-w64-ended-row");
        erow.setAttribute("data-field", "group-ended-row");
        erow.setAttribute("data-campaign-id", id);
        var et = h("span", "ac-w64-card-title ac-w64-wrap", orgClip(task.objective || "(无目标)", 72));
        erow.appendChild(et);
        erow.appendChild(badge(statusLabel(task.status), "mute"));
        if (task.units) erow.appendChild(h("span", "ac-w64-muted", "units " + task.units));
        if (task.updatedAt) {
          var ew = h("span", "ac-w64-muted", timeAgo(task.updatedAt) || dateTimeText(task.updatedAt));
          erow.appendChild(ew);
        }
        sec.appendChild(erow);
        return;
      }
      var card = h("div", "ac-w64-card");
      card.setAttribute("data-field", "group-task-card");
      card.setAttribute("data-campaign-id", id);
      var head = h("div", "ac-w64-row");
      var title = h("span", "ac-w64-card-title ac-w64-wrap", orgClip(task.objective || "(无目标)", 72));
      head.appendChild(title);
      var statusKey = String(task.status || "").toLowerCase();
      head.appendChild(badge(statusLabel(task.status), statusKey === "blocked" ? "bad" : (statusKey === "delivered" ? "warn" : "mute")));
      if (task.stage) head.appendChild(h("span", "ac-w64-muted", task.stage));
      if (task.topology) head.appendChild(h("span", "ac-w64-muted", task.topology));
      if (task.units) head.appendChild(h("span", "ac-w64-muted", "units " + task.units));
      if (task.updatedAt) {
        var tu = h("span", "ac-w64-muted", timeAgo(task.updatedAt) || dateTimeText(task.updatedAt));
        head.appendChild(tu);
      }
      card.appendChild(head);
      var meta = h("div", "ac-w64-row");
      var tok = h("span", "ac-w64-muted ac-w64-tokens", "已登记节点用量之和（非费用账单）：" + fmtTokens(task.tokens));
      tok.setAttribute("data-field", "group-task-tokens");
      meta.appendChild(tok);
      var rep = h("span", "ac-w64-muted ac-w64-wrap", "报告：" + (task.reportsText || "未投影"));
      rep.setAttribute("data-field", "group-task-reports");
      meta.appendChild(rep);
      var sup = h("span", "ac-w64-muted ac-w64-wrap", task.supervisorText || "");
      sup.setAttribute("data-field", "group-task-supervisor");
      meta.appendChild(sup);
      card.appendChild(meta);
      if (task.blocked) {
        var bt = [(task.blocked.code || ""), orgClip(task.blocked.reason || "受阻原因未投影", 60)].filter(Boolean).join(" · ");
        var bl = h("div", "ac-w64-warn ac-w64-wrap", bt);
        bl.setAttribute("data-field", "group-task-blocked");
        card.appendChild(bl);
      }
      // 集成节点：随集成折叠按需加载（默认收起，正文不渲染）。
      var foldKey = "group-integrate:" + id;
      var iopen = !!(dock.orgFolds && dock.orgFolds[foldKey] === true);
      var ifold = h("details", "ac-org-fold ac-w64-integrate");
      ifold.setAttribute("data-field", "group-integrate");
      if (iopen) ifold.open = true;
      ifold.appendChild(h("summary", "ac-org-fold-summary", "集成节点"));
      ifold.addEventListener("toggle", function () {
        var next = !!ifold.open;
        if (!dock.orgFolds || typeof dock.orgFolds !== "object") dock.orgFolds = {};
        if (dock.orgFolds[foldKey] === next) return;
        dock.orgFolds[foldKey] = next;
        if (next) {
          var rawTask = orgGroupRawTask(entry, id);
          if (rawTask) orgEnsureNodes([rawTask]);
        }
        render();
      });
      if (iopen) {
        var ibody = h("div", "ac-org-fold-body ac-w64-col");
        ibody.setAttribute("data-field", "group-integrate-body");
        var rec = dock.treeNodes && typeof dock.treeNodes === "object" ? dock.treeNodes[id] : null;
        if (!rec || rec.loading === true) {
          ibody.appendChild(h("div", "ac-w64-muted", "节点明细未加载 · 展开后按需加载"));
        } else if (rec.error) {
          ibody.appendChild(btn("节点加载失败 · 重试", "ac-btn-sm", function () { orgRetryNodes(id, orgGroupRawTask(entry, id) || task); }));
        } else {
          var allNodes = Array.isArray(rec.nodes) ? rec.nodes : [];
          var integ = allNodes.filter(function (n) { return n && String(n.kind || "") === "integrate"; });
          if (!integ.length) ibody.appendChild(h("div", "ac-w64-muted", "暂无集成节点"));
          integ.forEach(function (n) {
            var irow = h("div", "ac-w64-row ac-w64-wrap");
            irow.setAttribute("data-field", "group-integrate-node");
            irow.appendChild(h("span", "ac-w64-dim", kindLabel(n.kind)));
            irow.appendChild(h("span", "ac-w64-card-title", orgClip(n.title || n.id || "", 60)));
            var nst = String(n.status || "").toLowerCase();
            irow.appendChild(badge(statusLabel(n.status || "unknown"), "mute"));
            if (n.durationMs !== undefined && n.durationMs !== null) irow.appendChild(h("span", "ac-w64-muted", fmtDuration(n.durationMs)));
            ibody.appendChild(irow);
          });
        }
        ifold.appendChild(ibody);
      }
      card.appendChild(ifold);
      sec.appendChild(card);
    });
    return sec;
  }

  function orgRenderGroupLayerS3Evidence(assurance, entry) {
    var sec = orgW64Layer("ac-w64-layer-s3s", "s3s", "S3* · 已记录独立验收（按 verify 节点记录派生）");
    var as = assurance || {};
    if (as.state === "empty") {
      var em = h("div", "ac-w64-muted ac-w64-wrap", as.emptyText || "独立保证：暂无可展示记录（独立家族/证据接口未投影）");
      em.setAttribute("data-field", "group-assurance-empty");
      sec.appendChild(em);
      return sec;
    }
    if (as.state === "unloaded") {
      var un = h("div", "ac-w64-muted", "验收证据未加载");
      un.setAttribute("data-field", "group-assurance-unloaded");
      sec.appendChild(un);
      var loadBtn = btn("加载验收证据", "ac-btn-sm", function () { orgEnsureGroupEvidence(entry); });
      loadBtn.setAttribute("data-field", "group-assurance-load");
      sec.appendChild(loadBtn);
    }
    if (as.hasRecords) {
      var cov = h("div", "ac-w64-col");
      cov.setAttribute("data-field", "group-assurance-coverage");
      cov.appendChild(h("div", "ac-w64-wrap", as.coverageText || ""));
      if (as.otherText) cov.appendChild(h("div", "ac-w64-muted ac-w64-wrap", as.otherText));
      if (as.unprojectedText) cov.appendChild(h("div", "ac-w64-muted ac-w64-wrap", as.unprojectedText));
      if (as.note) cov.appendChild(h("div", "ac-w64-muted ac-w64-wrap", as.note));
      sec.appendChild(cov);
    }
    sec.appendChild(h("div", "ac-w64-muted ac-w64-wrap", as.familyIndependent && as.familyIndependent.text ? as.familyIndependent.text : "独立家族校验：接口未投影 / 暂无数据"));
    var rejBox = h("div", "ac-w64-col ac-w64-sep");
    rejBox.setAttribute("data-field", "group-rejected");
    rejBox.appendChild(h("div", "ac-w64-dim", "验收未通过（verification_rejected）"));
    var rejected = Array.isArray(as.rejected) ? as.rejected : [];
    if (rejected.length) {
      rejected.forEach(function (r) {
        var row = h("div", "ac-w64-row ac-w64-wrap");
        row.setAttribute("data-field", "group-rejected-row");
        row.setAttribute("data-campaign-id", r.id || "");
        row.appendChild(h("span", "ac-w64-wrap", orgClip(r.objective || r.id || "(无目标)", 60)));
        if (r.reason) row.appendChild(h("span", "ac-w64-muted", orgClip(r.reason, 60)));
        if (r.at) row.appendChild(h("span", "ac-w64-muted", dateTimeText(r.at)));
        rejBox.appendChild(row);
      });
    } else {
      var re = h("div", "ac-w64-muted", as.rejectedEmptyText || "暂无拒绝记录");
      re.setAttribute("data-field", "group-rejected-empty");
      rejBox.appendChild(re);
    }
    sec.appendChild(rejBox);
    var escBox = h("div", "ac-w64-col ac-w64-sep");
    escBox.setAttribute("data-field", "group-escalated");
    var escalated = Array.isArray(as.escalated) ? as.escalated : [];
    escBox.appendChild(h("div", "ac-w64-dim", "系统升级（未确认）" + fmtNum(escalated.length) + " 条"));
    if (escalated.length) {
      escalated.forEach(function (it) {
        var row = h("div", "ac-w64-row ac-w64-wrap");
        row.setAttribute("data-field", "group-escalated-row");
        row.appendChild(h("span", "", "系统→项目负责人催办/升级"));
        row.appendChild(badge(it.kindLabel || it.kind || "未登记类型", "warn"));
        row.appendChild(h("span", "ac-w64-muted", it.attempts === null || it.attempts === undefined ? "次数未投影" : "第 " + fmtNum(it.attempts) + " 次"));
        row.appendChild(h("span", "ac-w64-muted", it.createdAt ? dateTimeText(it.createdAt) : "时间未投影"));
        escBox.appendChild(row);
      });
      var en = h("div", "ac-w64-muted ac-w64-wrap", as.escalatedNotice || "来源 duty，系统→项目负责人催办升级，非任务级 escalations");
      en.setAttribute("data-field", "group-escalated-notice");
      escBox.appendChild(en);
    } else {
      var ee = h("div", "ac-w64-muted", as.escalatedEmptyText || "本组暂无升级记录");
      ee.setAttribute("data-field", "group-escalated-empty");
      escBox.appendChild(ee);
    }
    sec.appendChild(escBox);
    var notes = Array.isArray(as.staticNotes) ? as.staticNotes : [];
    notes.forEach(function (n) { sec.appendChild(h("div", "ac-w64-muted ac-w64-wrap", n)); });
    return sec;
  }

  function orgRenderGroupLayerS2(s2) {
    var sec = orgW64Layer("ac-w64-layer-s2", "s2", "S2 · 协调机制");
    var v = s2 || {};
    function val(x) { return x === "unprojected" ? "未投影" : fmtNum(num(x)); }
    var chips = h("div", "ac-w64-chips");
    chips.setAttribute("data-field", "group-s2-counts");
    [["在办 " + val(v.open), "open"], ["受阻 " + val(v.blocked), "blocked"], ["待拍板 " + val(v.toDecide), "to-decide"], ["未决 " + val(v.deferred), "deferred"]].forEach(function (x) {
      var sp = h("span", "ac-w64-chip", x[0]);
      sp.setAttribute("data-field", "group-s2-" + x[1]);
      chips.appendChild(sp);
    });
    sec.appendChild(chips);
    var cap = h("div", "ac-w64-wrap", v.capacityText || "容量：暂无数据");
    cap.setAttribute("data-field", "group-s2-capacity");
    sec.appendChild(cap);
    if (v.pendingAllZero) {
      var pe = h("div", "ac-w64-muted", v.pendingEmptyText || "暂无待拍板/未决");
      pe.setAttribute("data-field", "group-s2-empty");
      sec.appendChild(pe);
    }
    var note = h("div", "ac-w64-muted ac-w64-wrap", v.unprojectedNote || "");
    note.setAttribute("data-field", "group-s2-note");
    sec.appendChild(note);
    return sec;
  }

  function orgRenderGroupNode(node, taskId) {
    var row = h("div", "ac-w64-node");
    row.setAttribute("data-field", "group-node");
    var nodeId = node && node.id !== undefined && node.id !== null ? String(node.id) : "";
    row.setAttribute("data-node-id", nodeId);
    var statusKey = String(node && node.status || "").toLowerCase();
    row.setAttribute("data-node-status", statusKey);
    var kind = node && node.kind ? String(node.kind) : "";
    row.appendChild(h("span", "ac-w64-dim", kindLabel(kind)));
    var title = node && (node.title || node.name) ? String(node.title || node.name) : nodeId;
    row.appendChild(h("span", "ac-w64-wrap", orgClip(title, 60)));
    row.appendChild(badge(statusLabel(node && node.status || "unknown"), statusKey === "failed" ? "bad" : (statusKey === "pending" || statusKey === "running" ? "warn" : "mute")));
    if (node && node.durationMs !== undefined && node.durationMs !== null) row.appendChild(h("span", "ac-w64-muted", fmtDuration(node.durationMs)));
    var tok = h("span", "ac-w64-muted ac-w64-tokens", "已登记节点用量之和（非费用账单）：" + fmtTokens(node && node.tokens));
    row.appendChild(tok);
    var modelInfo = node && node.model;
    var modelName = "";
    if (typeof modelInfo === "string") modelName = modelInfo;
    else if (modelInfo && typeof modelInfo === "object") modelName = String(modelInfo.label || [modelInfo.provider, modelInfo.model].filter(Boolean).join("/") || "");
    var envModel = node && node.envelope && typeof node.envelope === "object" && node.envelope.actualModel ? node.envelope.actualModel : null;
    if (envModel && typeof envModel === "object") envModel = String(envModel.label || [envModel.provider, envModel.model].filter(Boolean).join("/") || "");
    var modelText = modelName || (envModel ? "登记模型未投影" : "模型未登记");
    if (envModel) modelText += " · 实测 " + envModel;
    var modelSpan = h("span", "ac-w64-muted ac-w64-model", modelText);
    modelSpan.setAttribute("data-field", "group-node-model");
    row.appendChild(modelSpan);
    var modeText = typeof orgNodeMode === "function" ? orgNodeMode(node) : "";
    if (modeText) row.appendChild(h("span", "ac-w64-muted", "会话：" + modeText));
    var desc = "";
    if (typeof orgNodeSummary === "function") desc = orgNodeSummary(node) || "";
    if (!desc && typeof orgNodeError === "function") desc = orgNodeError(node) || "";
    if (desc) row.appendChild(h("span", "ac-w64-wrap", orgClip(desc, 80)));
    var ev = Array.isArray(node && node.evidence) ? node.evidence : [];
    var evSpan = h("span", "ac-w64-muted", ev.length ? "有 " + fmtNum(ev.length) + " 条证据占位（类型/引用未投影）" : "证据明细：接口未投影");
    evSpan.setAttribute("data-field", "group-node-evidence");
    row.appendChild(evSpan);
    var artSpan = h("span", "ac-w64-muted", "产物明细：接口未投影");
    artSpan.setAttribute("data-field", "group-node-artifacts");
    row.appendChild(artSpan);
    var conSpan = h("span", "ac-w64-muted", "约束校验：接口未投影");
    conSpan.setAttribute("data-field", "group-node-constraint");
    row.appendChild(conSpan);
    if (Array.isArray(node && node.deps) && node.deps.length) row.appendChild(h("span", "ac-w64-muted", "依赖 " + fmtNum(node.deps.length)));
    var openBtn = btn("查看任务 →", "ac-btn-sm ac-btn-link ac-w64-open", function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      if (taskId) openDetail(taskId);
    });
    openBtn.setAttribute("data-field", "group-node-open");
    openBtn.setAttribute("data-campaign-id", taskId);
    row.appendChild(openBtn);
    return row;
  }

  function orgRenderGroupLayerS1(s1, entry) {
    var sec = orgW64Layer("ac-w64-layer-s1", "s1", "S1 · 任务摘要与节点（按需加载）");
    var tab = dock.orgGroupTab === "ended" ? "ended" : "open";
    var rows = tab === "open" ? (s1 && Array.isArray(s1.items) ? s1.items : []) : (s1 && Array.isArray(s1.endedItems) ? s1.endedItems : []);
    if (!rows.length) {
      var emptyText = tab === "open" ? (s1 && s1.emptyKey === "no-tasks" ? "该事业群暂无归属任务" : "暂无在办任务") : "暂无已结束任务";
      var none = h("div", "ac-w64-muted ac-w64-empty", emptyText);
      none.setAttribute("data-field", "group-s1-empty");
      sec.appendChild(none);
      return sec;
    }
    rows.forEach(function (task) {
      var id = task && task.id !== undefined && task.id !== null ? String(task.id) : "";
      var row = h("div", "ac-w64-s1row");
      row.setAttribute("data-field", "group-task-row");
      row.setAttribute("data-campaign-id", id);
      var head = h("div", "ac-w64-row");
      var title = h("span", "ac-w64-card-title ac-w64-wrap", orgClip(task.objective || "(无目标)", 72));
      head.appendChild(title);
      head.appendChild(badge(statusLabel(task.status), task.status === "blocked" ? "bad" : "mute"));
      if (task.units) head.appendChild(h("span", "ac-w64-muted", "units " + task.units));
      if (task.updatedAt) {
        var tt = h("span", "ac-w64-muted", timeAgo(task.updatedAt) || dateTimeText(task.updatedAt));
        head.appendChild(tt);
      }
      if (task.nodes !== null && task.nodes !== undefined) head.appendChild(h("span", "ac-w64-muted", "节点 " + fmtNum(num(task.nodes))));
      row.appendChild(head);
      if (task.blocked) {
        var bt = [(task.blocked.code || ""), orgClip(task.blocked.reason || "受阻原因未投影", 60)].filter(Boolean).join(" · ");
        var bl = h("div", "ac-w64-warn ac-w64-wrap", bt);
        bl.setAttribute("data-field", "group-task-blocked");
        row.appendChild(bl);
      }
      var expanded = !!(dock.orgFolds && dock.orgFolds["group-task:" + id]);
      var toggle = h("button", "ac-btn ac-btn-sm ac-w64-toggle", expanded ? "收起节点" : "展开节点");
      toggle.type = "button";
      toggle.setAttribute("data-field", "group-task-toggle");
      toggle.setAttribute("data-campaign-id", id);
      toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      toggle.addEventListener("click", function (event) {
        if (event && event.stopPropagation) event.stopPropagation();
        groupTaskToggle(id, entry);
      });
      var openBtn = btn("查看任务 →", "ac-btn-sm ac-btn-link ac-w64-open", function (event) {
        if (event && event.stopPropagation) event.stopPropagation();
        if (id) openDetail(id);
      });
      openBtn.setAttribute("data-field", "group-task-open");
      openBtn.setAttribute("data-campaign-id", id);
      var ctl = h("div", "ac-w64-row");
      ctl.appendChild(toggle);
      ctl.appendChild(openBtn);
      row.appendChild(ctl);
      if (expanded) {
        var nodesBox = h("div", "ac-w64-nodes");
        nodesBox.setAttribute("data-field", "group-task-nodes");
        nodesBox.setAttribute("data-campaign-id", id);
        var record = dock.treeNodes && typeof dock.treeNodes === "object" ? dock.treeNodes[id] : null;
        if (!record || record.loading === true) {
          nodesBox.appendChild(h("div", "ac-w64-muted", "节点加载中…"));
        } else if (record.error) {
          var retry = btn("节点加载失败 · 重试", "ac-btn-sm", function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
            orgRetryNodes(id, orgGroupRawTask(entry, id) || task);
          });
          retry.setAttribute("data-field", "group-nodes-retry");
          retry.setAttribute("data-campaign-id", id);
          nodesBox.appendChild(retry);
        } else {
          var nodes = Array.isArray(record.nodes) ? record.nodes : [];
          if (!nodes.length) nodesBox.appendChild(h("div", "ac-w64-muted", "暂无节点"));
          nodes.forEach(function (node) { nodesBox.appendChild(orgRenderGroupNode(node, id)); });
          if (typeof orgAppendTruncationNote === "function") orgAppendTruncationNote(nodesBox, record, nodes);
        }
        row.appendChild(nodesBox);
      }
      sec.appendChild(row);
    });
    return sec;
  }

  function orgRenderGroupLayerComms(comms) {
    var c = comms || {};
    var open = !!(dock.orgFolds && dock.orgFolds["details:comms"] === true);
    var wrap = h("div", "ac-w64-foldwrap ac-w64-layer-comms");
    var fold = h("details", "ac-w64-fold ac-w64-comms");
    fold.setAttribute("data-field", "group-comms");
    fold.setAttribute("data-layer", "comms");
    if (open) fold.open = true;
    fold.appendChild(h("summary", "", c.summary || "协作动态"));
    fold.addEventListener("toggle", function () { orgGroupFoldToggle("details:comms", !!fold.open); });
    if (open) {
      var body = h("div", "ac-w64-fold-body");
      body.appendChild(h("div", "ac-w64-muted", c.subtitle || "仅展示现有只读 API 可归属的真实记录；不是聊天"));
      var rep = h("div", "ac-w64-col");
      rep.setAttribute("data-field", "group-comms-reports");
      rep.appendChild(h("div", "ac-w64-wrap", "报告：" + (c.reportsLine || "未投影")));
      if (c.reportsNote) rep.appendChild(h("div", "ac-w64-muted ac-w64-wrap", c.reportsNote));
      body.appendChild(rep);
      var pend = h("div", "ac-w64-col ac-w64-sep");
      pend.setAttribute("data-field", "group-comms-pending");
      pend.appendChild(h("div", "ac-w64-wrap", c.pendingLine || ""));
      if (c.pendingAllZero) pend.appendChild(h("div", "ac-w64-muted", c.pendingEmptyText || "暂无待拍板/未决"));
      body.appendChild(pend);
      var duty = h("div", "ac-w64-col ac-w64-sep");
      duty.setAttribute("data-field", "group-comms-duty");
      var dutyItems = Array.isArray(c.dutyItems) ? c.dutyItems : [];
      duty.appendChild(h("div", "ac-w64-dim", (c.dutyKindPrefix || "系统→项目负责人催办/升级（非聊天）") + " · " + fmtNum(num(c.dutyCount)) + " 条"));
      if (dutyItems.length) {
        dutyItems.forEach(function (it) {
          var row = h("div", "ac-w64-row ac-w64-wrap");
          row.setAttribute("data-field", "group-comms-duty-row");
          row.appendChild(badge(it.kindLabel || it.kind || "未登记类型", "mute"));
          row.appendChild(h("span", "ac-w64-muted", it.stateLabel || it.state || ""));
          if (it.campaignObjective) row.appendChild(h("span", "ac-w64-wrap", orgClip(it.campaignObjective, 60)));
          if (it.createdAt) row.appendChild(h("span", "ac-w64-muted", dateTimeText(it.createdAt)));
          duty.appendChild(row);
        });
      } else {
        var de = h("div", "ac-w64-muted", c.dutyEmptyText || "本组暂无系统催办/升级");
        de.setAttribute("data-field", "group-comms-duty-empty");
        duty.appendChild(de);
      }
      body.appendChild(duty);
      fold.appendChild(body);
    }
    wrap.appendChild(fold);
    // 固定转告口径声明：始终可见（不是聊天气泡、不显示 0 条、不伪造消息）。
    var relay = h("div", "ac-w64-relay", c.relayNotice || "项目负责人↔项目负责人转告：插件 API 未投影，暂不可见；真实审计（派发记录，无正文/回执）已存在于运行日志，只读投影/补账方案待用户确认");
    relay.setAttribute("data-field", "group-comms-relay-notice");
    wrap.appendChild(relay);
    return wrap;
  }

  function orgRenderGroupLayerBase(base) {
    var b = base || {};
    var open = !!(dock.orgFolds && dock.orgFolds["details:base"] === true);
    var fold = h("details", "ac-w64-fold ac-w64-layer-base");
    fold.setAttribute("data-field", "group-base");
    fold.setAttribute("data-layer", "base");
    if (open) fold.open = true;
    fold.appendChild(h("summary", "", b.summary || "底座"));
    fold.addEventListener("toggle", function () { orgGroupFoldToggle("details:base", !!fold.open); });
    if (open) {
      var body = h("div", "ac-w64-fold-body");
      var items = Array.isArray(b.items) ? b.items : [];
      items.forEach(function (item) {
        var row = h("div", "ac-w64-row ac-w64-base-item");
        row.setAttribute("data-field", "group-base-item");
        var tone = item && item.tone ? String(item.tone) : "normal";
        if (tone === "danger") row.className += " ac-w64-warn";
        else if (tone === "muted") row.className += " ac-w64-muted";
        row.appendChild(h("span", "ac-w64-wrap", item && item.text ? String(item.text) : ""));
        body.appendChild(row);
      });
      fold.appendChild(body);
    }
    return fold;
  }

  function orgRenderDirArchivedCard(entry) {
    var key = entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "";
    var card = h("div", "ac-org-projectOwner ac-w64-archived-card");
    card.setAttribute("data-field", "org-projectOwner");
    card.setAttribute("data-project-owner-key", key);
    var head = h("div", "ac-org-project-owner-head");
    head.appendChild(h("span", "ac-org-project-owner-name", orgProjectOwnerName(entry)));
    head.appendChild(badge("已归档（仅面板隐藏，可恢复）", "mute"));
    card.appendChild(head);
    var counts = orgTaskStats(entry);
    var meta = h("div", "ac-org-project-owner-units", "在办 " + fmtNum(num(counts.open)) + " · 已结束 " + fmtNum(num(counts.ended)) + " · " + orgUnitsSummary(entry));
    meta.setAttribute("data-field", "org-project-owner-units");
    card.appendChild(meta);
    var actions = h("div", "ac-org-project-owner-actions");
    var gk = typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(key) : null;
    if (gk) {
      var link = h("a", "ac-w64-link ac-org-project-owner-group", "事业群组织页 →");
      link.setAttribute("href", "#/org/" + gk);
      link.setAttribute("data-field", "org-group-open");
      link.setAttribute("data-group-key", gk);
      link.setAttribute("data-project-owner-key", key);
      actions.appendChild(link);
    }
    var archiveKey = entry && (entry.workspacePath || entry.workspaceId) ? String(entry.workspacePath || entry.workspaceId) : "";
    var restoring = !!archiveKey && dock.wsBusy === archiveKey;
    var restore = btn(restoring ? "处理中…" : "恢复", "ac-btn-sm", function () {
      if (archiveKey && !dock.wsBusy) setWorkspaceHidden(archiveKey, false);
    });
    restore.setAttribute("data-field", "org-archived-restore");
    restore.setAttribute("data-project-owner-key", key);
    if (restoring) restore.disabled = true;
    actions.appendChild(restore);
    card.appendChild(actions);
    return card;
  }

  function orgClip(value, max) {
    var text = value === null || value === undefined ? "" : String(value);
    return max && text.length > max ? text.slice(0, max) + "…" : text;
  }

  function orgErrText(error) {
    if (!error) return "未知错误";
    if (typeof error === "string") return error;
    return error.message ? String(error.message) : String(error);
  }

  // 工作区友好名：只用通用字段 workspaceName / label / basename(path) / name，不做任何本机路径硬编码。
  function orgProjectOwnerName(entry) {
    var path = entry && (entry.workspacePath || entry.path || entry.workspaceId) ? String(entry.workspacePath || entry.path || entry.workspaceId) : "";
    var base = "";
    if (path) {
      var parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
      base = parts[parts.length - 1] || "";
    }
    if (entry && entry.workspaceName) return String(entry.workspaceName);
    if (entry && entry.label) return String(entry.label);
    if (base) return base;
    if (entry && entry.name) return String(entry.name);
    return "未命名工作区";
  }

  function orgTaskTitle(task) {
    var raw = task && task.title !== undefined && task.title !== null && String(task.title) !== "" ? task.title : task && task.objective;
    var text = raw === null || raw === undefined ? "" : String(raw).trim();
    return text || "(无目标)";
  }

  function orgUnitsSummary(entry) {
    var primary = entry && entry.primary && typeof entry.primary === "object" ? entry.primary : {};
    var accepted = num(primary.acceptedUnits);
    var total = num(primary.totalUnits);
    if (!total && entry && entry.stats) total = num(entry.stats.acceptedUnits !== undefined ? entry.stats.acceptedUnits : entry.stats.totalUnits);
    if (!total) {
      var tasks = Array.isArray(entry && entry.tasks) ? entry.tasks : [];
      tasks.forEach(function (task) { total += Math.max(0, num(task && task.totalUnits)); accepted += Math.max(0, num(task && task.acceptedUnits)); });
    }
    if (total > 0 || primary.acceptedUnits !== undefined || primary.totalUnits !== undefined) return "验收 " + fmtNum(accepted) + "/" + fmtNum(total);
    return "节点 " + fmtNum(num(entry && entry.stats && entry.stats.nodes));
  }

  // 项目负责人身份行（W63）：卡面/详情头只显示可读角色文案，不裸露 projectOwner_cabinet / session-… 原始 ID，
  // title/aria-label 也不写内部 ID；原会话链接只作为详情页的次要操作保留。
  function orgRenderProjectOwnerIdentity(entry) {
    var row = h("div", "ac-org-project-owner-id");
    row.setAttribute("data-field", "org-project-owner-identity");
    row.appendChild(h("span", "ac-org-role-text", "在岗项目负责人"));
    return row;
  }
  // 详情页次要操作：原会话入口（仅详情，不进入卡片首屏、不裸露原始 ID 文本）。
  function orgRenderDetailSessionAction(entry) {
    var sid = entry && entry.sessionId ? String(entry.sessionId).trim() : "";
    if (!sid) return null;
    var link = sessionLink(sid, "打开项目负责人会话 ↗");
    if (link) {
      link.setAttribute("data-field", "project-owner-detail-session-link");
      link.title = "在 DSH 中打开该项目负责人的原会话";
    }
    return link;
  }
  // W63：与 panel-model 的权威终态集合同口径（status: completed/cancelled/failed/rejected/accepted 或 terminal===true）。
  function orgTaskIsTerminal(task) {
    if (!task || typeof task !== "object") return false;
    if (typeof task.terminal === "boolean" && task.terminal === true) return true;
    if (typeof PM.isOrgTerminalCampaign === "function") return !!PM.isOrgTerminalCampaign(task);
    // 裸源码（未内联 PM）兜底：与 PM 的终态集合一致；delivered 不是终态（待验收仍在办）。
    return ["completed", "cancelled", "failed", "rejected", "accepted"].indexOf(String(task.status || "").trim().toLowerCase()) >= 0;
  }
  function orgTaskStats(entry) {
    var tasks = entry && Array.isArray(entry.tasks) ? entry.tasks : [];
    var active = entry && Array.isArray(entry.active) ? entry.active : tasks.filter(function (t) { return !orgTaskIsTerminal(t); });
    var ended = entry && Array.isArray(entry.ended) ? entry.ended : tasks.filter(orgTaskIsTerminal);
    var blocked = 0;
    var pending = 0;
    active.forEach(function (t) {
      if (String(t && t.status || "").toLowerCase() === "blocked") blocked += 1;
      // W63：待拍板 = 在办任务上的待审批 + 待回答问题（与 attentionCount / 「待决策」页同一口径）；已结束任务不计。
      pending += Math.max(0, num(t && t.pendingApprovals)) + Math.max(0, num(t && t.openQuestions));
    });
    return { open: active.length, blocked: blocked, pending: pending, ended: ended.length, total: active.length + ended.length };
  }

  // 任务摘要签名：status + nodeCount + 五个关键 counts + updatedAt。
  // 缓存携带该签名；摘要变化（完成/失败/新增节点次数/更新时间推进）时旧缓存作废重拉，避免永久陈旧。
  function orgNodeCacheSig(task) {
    if (!task || typeof task !== "object") return null;
    var counts = task.counts && typeof task.counts === "object" ? task.counts : {};
    var countBits = [];
    ["pending", "running", "awaiting-human", "completed", "failed"].forEach(function (key) {
      countBits.push(key + "=" + num(counts[key]));
    });
    var nodeCount = task.nodeCount;
    if (nodeCount === undefined || nodeCount === null) {
      if (typeof task.nodes === "number") nodeCount = task.nodes;
      else if (Array.isArray(task.nodes)) nodeCount = task.nodes.length;
    }
    return [String(task.status === undefined || task.status === null ? "" : task.status), String(nodeCount === undefined || nodeCount === null ? "" : num(nodeCount)), countBits.join(","), String(task.updatedAt === undefined || task.updatedAt === null ? "" : task.updatedAt)].join("|");
  }

  // 节点懒加载队列：最多同时 ORG_NODE_CONCURRENCY 个请求；同 id 在排队/加载/已缓存且签名一致时不重复请求；
  // 缓存签名不一致则删除重拉（loading 中先保留，等结果回来后下一次 render 再按新签名刷新）；
  // 失败缓存保留签名，只在同签名下保留供用户点「重试」，不会在每次 render 自动删了又拉；完成后 setTimeout(0) 重绘。
  // items 接受任务对象（推荐，带签名失效）或 id 字符串（兼容旧调用，不做签名失效）。
  function orgEnsureNodes(items) {
    if (!Array.isArray(items) || !items.length) return;
    if (!dock.treeNodes || typeof dock.treeNodes !== "object") dock.treeNodes = Object.create(null);
    if (!Array.isArray(dock.orgNodeQueue)) dock.orgNodeQueue = [];
    var queued = [];
    var seen = Object.create(null);
    items.forEach(function (raw) {
      var task = raw && typeof raw === "object" ? raw : null;
      var rawId = task ? (task.id !== undefined && task.id !== null ? task.id : (task.campaignId !== undefined ? task.campaignId : "")) : raw;
      var id = rawId === null || rawId === undefined ? "" : String(rawId);
      if (!id || seen[id]) return;
      var sig = task ? orgNodeCacheSig(task) : null;
      if (Object.prototype.hasOwnProperty.call(dock.treeNodes, id)) {
        var cached = dock.treeNodes[id];
        if (cached && typeof cached === "object") {
          if (sig === null) return;
          if (cached.loading === true) return;
          if (cached.sig === sig) return;
          // 摘要已变化或旧缓存无签名：删除后重拉。
          delete dock.treeNodes[id];
        }
      }
      seen[id] = true;
      queued.push({ id: id, sig: sig });
      dock.treeNodes[id] = { loading: true, nodes: [], sig: sig };
    });
    if (!queued.length) return;
    dock.orgNodeQueue = dock.orgNodeQueue.concat(queued);
    orgNodePump();
  }

  function orgNodePump() {
    if (!Array.isArray(dock.orgNodeQueue)) return;
    if (typeof dock.orgNodesActive !== "number") dock.orgNodesActive = 0;
    while (dock.orgNodesActive < ORG_NODE_CONCURRENCY && dock.orgNodeQueue.length) {
      (function (entry) {
        var id = entry && typeof entry === "object" ? String(entry.id || "") : String(entry || "");
        var sig = entry && typeof entry === "object" && entry.sig !== undefined ? entry.sig : null;
        if (!id) return;
        dock.orgNodesActive += 1;
        var request;
        try {
          request = api("/api/campaign?id=" + encodeURIComponent(id) + "&lean=1&limit=200");
        } catch (error) {
          request = Promise.reject(error);
        }
        Promise.resolve(request).then(function (data) {
          var topo = data && data.topology && typeof data.topology === "object" ? data.topology : {};
          var nodes = Array.isArray(topo.nodes) ? topo.nodes : [];
          var reportedTotal = num(topo.total);
          var total = reportedTotal > nodes.length ? reportedTotal : nodes.length;
          var hasMore = topo.hasMore === true || (data && data.hasMore === true) || reportedTotal > nodes.length;
          dock.treeNodes[id] = { loading: false, nodes: nodes, total: total, hasMore: hasMore, sig: sig };
        }, function (error) {
          dock.treeNodes[id] = { loading: false, nodes: [], error: orgErrText(error), sig: sig };
        }).then(function () {
          dock.orgNodesActive = Math.max(0, dock.orgNodesActive - 1);
          orgNodePump();
          orgScheduleRender();
        });
      })(dock.orgNodeQueue.shift());
    }
  }

  function orgScheduleRender() {
    if (dock.orgRenderTimer) return;
    dock.orgRenderTimer = win.setTimeout(function () {
      dock.orgRenderTimer = null;
      if (dock.destroyed) return;
      render();
    }, 0);
  }

  function orgRetryNodes(id, task) {
    if (!id || !dock.treeNodes || typeof dock.treeNodes !== "object") return;
    delete dock.treeNodes[id];
    orgEnsureNodes([task && typeof task === "object" ? task : id]);
    render();
  }

  function orgNodeSummary(node) {
    var summary = node && node.summary;
    if ((summary === null || summary === undefined || summary === "") && node && node.result && typeof node.result === "object") summary = node.result.summary;
    return summary === null || summary === undefined ? "" : String(summary).trim();
  }

  // W70-1：组织视图的错误同样只认当前错误；非 failed 的旧 error 不再当当前错误。
  function orgNodeError(node) {
    return nodeCurrentError(node).trim();
  }

  function orgNodeHistoryText(node) {
    return nodeHistoryEntries(node).map(function (entry) { return (entry.meta ? entry.meta + "：" : "") + entry.message; }).join("；");
  }

  function orgNodeMode(node) {
    var raw = node && (node.nodeMode || node.sessionMode || node.mode);
    if (!raw) return "";
    var text = String(raw);
    return text === "subagent" ? "子代理" : text === "session" ? "独立会话" : text;
  }

  function openProjectOwnerDetail(key, status) {
    if (key === undefined || key === null || String(key) === "") return;
    key = String(key);
    var ck = typeof PM.projectOwnerRouteKeyOf === "function" ? PM.projectOwnerRouteKeyOf(key) : null;
    var hash = ck && typeof PM.buildPanelHash === "function" ? PM.buildPanelHash({ name: "projectOwner", ck: ck }) : null;
    var explicit = typeof status === "string" && ORG_FILTER_STATUSES.indexOf(status) >= 0 ? status : null;
    if (hash) {
      // W69：切项目负责人走 hash 真源；同一项目负责人重入（如「查看已结束任务」）也按显式请求重置状态。
      if (dock.route && dock.route.name === "projectOwner" && dock.route.ck === ck) {
        resetProjectOwnerTransient();
        if (explicit) dock.projectOwnerFilterStatus = explicit;
        dock.selectedProjectOwnerKey = key;
        dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
        saveViewState();
        render();
        return;
      }
      if (navigate(hash)) return;
    }
    // 旧宿主/路由尚未就绪时兜底：保持兼容镜像，路由生效后由 onRouteEnter 对齐。
    dock.selectedProjectOwnerKey = key;
    resetProjectOwnerTransient();
    if (explicit) dock.projectOwnerFilterStatus = explicit;
    dock.view = "list";
    saveViewState();
    render();
  }

  // ---- 第一页：自上而下组织板（人类委托人 → 在岗项目负责人 → 任务 → 末端节点）+ 待决策 / 已归档 / 未归口 / 历史监工折叠区 ----
  // W63：首屏只保留在办注意力与行动入口；经营口径/全库细账退居项目负责人详情的「技术细节」，不在组织首页渲染。
  function orgRenderBoard(view, dirVm) {
    var board = h("div", "ac-orgboard");
    board.setAttribute("data-field", "org-board");
    var root = h("div", "ac-org-chairman");
    root.setAttribute("data-field", "org-chairman");
    var rootTitle = h("div", "ac-org-chairman-title");
    rootTitle.appendChild(h("span", "ac-org-chairman-name", "用户（你）"));
    rootTitle.appendChild(badge("最终负责 · 签字放行", "warn"));
    root.appendChild(rootTitle);
    root.appendChild(h("div", "ac-org-chairman-note", "只做最终负责与签字放行；方向、授权与验收由你把关"));
    board.appendChild(root);
    board.appendChild(h("div", "ac-org-connector"));
    var projectOwners = view && Array.isArray(view.projectOwners) ? view.projectOwners : [];
    var level = h("div", "ac-org-level");
    var head = h("div", "ac-org-level-head");
    head.appendChild(h("span", "ac-org-level-title", "在岗项目负责人 · " + fmtNum(projectOwners.length) + " 位"));
    var totals = view && view.totals && typeof view.totals === "object" ? view.totals : null;
    if (totals || projectOwners.length) {
      // W63：级别栏主数字只讲注意力口径——在办（含受阻/待验收）、受阻子集、待拍板、已结束（折叠在后）。
      var openTotal = 0, blockedTotal = 0, endedTotal = 0;
      projectOwners.forEach(function (entry) {
        var s = orgTaskStats(entry);
        openTotal += s.open; blockedTotal += s.blocked; endedTotal += s.ended;
      });
      var needYou = typeof attentionNumber === "function" ? num(attentionNumber()) : 0;
      var summaryBits = ["在办 " + fmtNum(openTotal)];
      if (blockedTotal > 0) summaryBits.push("受阻 " + fmtNum(blockedTotal));
      if (needYou > 0) summaryBits.push("待拍板 " + fmtNum(needYou));
      summaryBits.push("已结束 " + fmtNum(endedTotal) + "（已折叠）");
      var levelNote = h("span", "ac-org-level-note", summaryBits.join(" · "));
      levelNote.setAttribute("data-field", "org-level-attention");
      head.appendChild(levelNote);
    }
    level.appendChild(head);
    board.appendChild(level);
    var grid = h("div", "ac-org-projectOwners");
    grid.setAttribute("data-field", "org-project-owner-grid");
    if (!view) {
      var unavailable = h("div", "ac-org-empty-note", dock.list && dock.listLoading ? "正在加载组织名册…" : "暂无在岗项目负责人组织信息");
      unavailable.setAttribute("data-field", "org-empty");
      grid.appendChild(unavailable);
    } else if (!projectOwners.length) {
      var archivedCount = Array.isArray(view.archivedProjectOwners) ? view.archivedProjectOwners.length : 0;
      var minText = archivedCount > 0 ? "在岗项目负责人均已归档（" + fmtNum(archivedCount) + " 位），见页面底部「已归档」折叠区" : "名册中暂无在岗项目负责人";
      var none = h("div", "ac-org-empty-note", dock.list && dock.listLoading ? "正在加载组织名册…" : minText);
      none.setAttribute("data-field", "org-empty");
      grid.appendChild(none);
    } else if (dirVm) {
      // W64 目录筛选：在岗卡沿用 W63；已归档命中时渲染只读归档卡（可打开群页/恢复显示）。
      var shownActive = Array.isArray(dirVm.active) ? dirVm.active : [];
      var shownArchived = Array.isArray(dirVm.archived) ? dirVm.archived : [];
      shownActive.forEach(function (entry) { grid.appendChild(orgRenderProjectOwnerCard(entry)); });
      shownArchived.forEach(function (entry) { grid.appendChild(orgRenderDirArchivedCard(entry)); });
      if (dirVm.empty) {
        var dirNone = h("div", "ac-org-empty-note ac-w64-dir-none", "没有符合当前筛选条件的事业群");
        dirNone.setAttribute("data-field", "org-dir-list-empty");
        grid.appendChild(dirNone);
      }
    } else {
      projectOwners.forEach(function (entry) { grid.appendChild(orgRenderProjectOwnerCard(entry)); });
    }
    board.appendChild(grid);
    return board;
  }

  // W63：已结束任务严格单行摘要（任务名 · 短暂时间 · 状态）；units/验收等细节放进 title 悬浮提示，避免窄屏挤成两行。无节点、无会话链接、不可展开内嵌节点。
  function orgRenderEndedRow(task) {
    var id = task && task.id ? String(task.id) : "";
    var title = orgTaskTitle(task);
    var unitsText = task && typeof task.units === "string" ? task.units.trim() : "";
    var when = task && (task.updatedAt || task.endedAt || task.createdAt);
    var verdict = acceptanceText(task && task.acceptance);
    var tooltip = [title];
    if (unitsText && unitsText !== "0/0") tooltip.push("units " + unitsText);
    if (when) tooltip.push(dateTimeText(when) || String(when));
    if (verdict && verdict !== "—") tooltip.push("验收 " + verdict);
    var row = h("button", "ac-org-ended-row");
    row.type = "button";
    row.setAttribute("data-field", "org-ended-task");
    row.setAttribute("data-campaign-id", id);
    var statusKey = String(task && task.status || "").toLowerCase();
    row.setAttribute("data-task-status", statusKey);
    row.title = tooltip.filter(Boolean).join(" · ");
    var titleSpan = h("span", "ac-org-ended-title", orgClip(title, 72));
    titleSpan.title = row.title;
    row.appendChild(titleSpan);
    if (when) row.appendChild(h("span", "ac-org-ended-meta", timeAgo(when) || dateTimeText(when)));
    row.appendChild(badge(statusLabel(statusKey), "mute"));
    row.addEventListener("click", function () { if (id) openDetail(id); });
    return row;
  }

  function orgRenderProjectOwnerTile(entry) {
    var tile = h("span", "ac-org-project-owner-tile");
    tile.setAttribute("aria-hidden", "true");
    var name = orgProjectOwnerName(entry).trim();
    var glyph = name ? Array.from(name)[0] : "C";
    tile.textContent = glyph.toUpperCase();
    return tile;
  }

  // ---------- W72：原生子代理（自动纳管）只读展示 + 同源动作 ----------
  // 归属/父子/live/计数只来自服务端投影 nativeSubagents；面板不做任何归属推断，只展示和提交动作。
  // 旧服务端快照没有该字段时不渲染该区（保持旧 UI/旧测试），新服务端一律给出 unknown|unavailable|ok。
  var NATIVE_MESSAGE_MAX = 4000;

  function orgNativeView(entry) {
    var primary = entry && entry.primary && typeof entry.primary === "object" ? entry.primary : null;
    if (!primary || !Object.prototype.hasOwnProperty.call(primary, "nativeSubagents")) return null;
    if (typeof PM.nativeSubagentsView === "function") return PM.nativeSubagentsView(primary.nativeSubagents);
    return { status: "unknown", reason: "model_missing", observedAt: null, ttlMs: null, residentCount: null, executingCount: null, nodes: [] };
  }

  function orgNativeKey(projectOwnerId, targetId) {
    return String(projectOwnerId === undefined || projectOwnerId === null ? "" : projectOwnerId) + "\u0000" + String(targetId === undefined || targetId === null ? "" : targetId);
  }

  function orgNativeSummaryText(view) {
    if (!view || view.status !== "ok") return "未知";
    var resident = view.residentCount === null ? "未知" : fmtNum(view.residentCount);
    var executing = view.executingCount === null ? "未知" : fmtNum(view.executingCount);
    return "存活驻留 " + resident + " · 正在执行 " + executing;
  }

  function orgNativeSummaryLine(entry, field, zeroPrefix) {
    var view = orgNativeView(entry);
    if (!view) return null;
    var row = h("div", "ac-org-stats ac-native-summary");
    row.setAttribute("data-field", field);
    row.setAttribute("data-native-status", view.status);
    var counts = orgTaskStats(entry);
    var prefix = zeroPrefix === true && counts.total === 0 ? "受管任务 0 · " : "";
    row.textContent = prefix + "原生子代理：" + (view.status === "ok" ? orgNativeSummaryText(view) : "未知");
    return row;
  }

  function orgNativeNoticeNode(projectOwnerId) {
    var notice = dock.nativeNotices && dock.nativeNotices[projectOwnerId];
    if (!notice || !notice.text) return null;
    var ok = notice.tone === "ok";
    var el = h("div", "ac-notice " + (ok ? "ac-notice-ok" : "ac-notice-bad"), notice.text);
    el.setAttribute("data-field", "org-native-notice");
    el.setAttribute("data-tone", ok ? "ok" : "bad");
    return el;
  }

  function orgNativeSetNotice(projectOwnerId, tone, text) {
    if (!dock.nativeNotices) dock.nativeNotices = Object.create(null);
    dock.nativeNotices[projectOwnerId] = { tone: tone, text: text };
  }

  function orgNativeErrorText(err) {
    if (err && err.payload && typeof err.payload.error === "string" && err.payload.error) return err.payload.error;
    if (err && typeof err.message === "string" && err.message) return err.message;
    return "请求失败";
  }

  function orgNativeSend(projectOwnerId, targetId) {
    var key = orgNativeKey(projectOwnerId, targetId);
    if (!projectOwnerId || !targetId || dock.nativeBusy[key] === true) return;
    var draft = dock.nativeDrafts && typeof dock.nativeDrafts[key] === "string" ? dock.nativeDrafts[key] : "";
    var message = draft.replace(/\r\n?/g, "\n").trim();
    if (!message) {
      orgNativeSetNotice(projectOwnerId, "bad", "消息不能为空");
      render();
      return;
    }
    if (message.length > NATIVE_MESSAGE_MAX) {
      orgNativeSetNotice(projectOwnerId, "bad", "消息过长（上限 " + NATIVE_MESSAGE_MAX + " 字符）");
      render();
      return;
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(message)) {
      orgNativeSetNotice(projectOwnerId, "bad", "消息包含不支持的控制字符");
      render();
      return;
    }
    dock.nativeBusy[key] = true;
    render();
    api("/api/native-subagent/message", {
      method: "POST",
      dedupe: false,
      body: { projectOwnerSessionId: projectOwnerId, targetSessionId: targetId, message: message }
    }).then(function (result) {
      delete dock.nativeBusy[key];
      if (!result || result.accepted !== true) {
        orgNativeSetNotice(projectOwnerId, "bad", "原生子代理消息未被宿主接受");
        render();
        return;
      }
      if (dock.nativeDrafts) delete dock.nativeDrafts[key];
      if (dock.nativeCompose === key) dock.nativeCompose = null;
      orgNativeSetNotice(projectOwnerId, "ok", "消息已发送给原生子代理。");
      render();
    }, function (err) {
      delete dock.nativeBusy[key];
      orgNativeSetNotice(projectOwnerId, "bad", "发消息失败：" + orgNativeErrorText(err));
      render();
    });
  }

  function orgNativeInterrupt(projectOwnerId, targetId) {
    var key = orgNativeKey(projectOwnerId, targetId);
    if (!projectOwnerId || !targetId || dock.nativeBusy[key] === true) return;
    dock.nativeBusy[key] = true;
    dock.nativeStopConfirm = null;
    render();
    api("/api/native-subagent/interrupt", {
      method: "POST",
      dedupe: false,
      body: { projectOwnerSessionId: projectOwnerId, targetSessionId: targetId }
    }).then(function (result) {
      delete dock.nativeBusy[key];
      if (!result || result.accepted !== true) {
        orgNativeSetNotice(projectOwnerId, "bad", "停止请求未被宿主接受");
        render();
        return;
      }
      // 宿主只确认收到停止请求；面板绝不据此伪称 stopped，也不自行移除节点。真实结束由宿主 end 事件/后续对账更新。
      orgNativeSetNotice(projectOwnerId, "ok", "已发送停止请求（不保证立即停止，不级联子代理）");
      render();
    }, function (err) {
      delete dock.nativeBusy[key];
      orgNativeSetNotice(projectOwnerId, "bad", "停止请求失败：" + orgNativeErrorText(err));
      render();
    });
  }

  function orgRenderNativeSubagents(entry, opts) {
    var view = orgNativeView(entry);
    if (!view) return null;
    opts = opts || {};
    var projectOwnerId = entry && entry.sessionId !== undefined && entry.sessionId !== null ? String(entry.sessionId) : "";
    var box = h("div", "ac-native-sub");
    box.setAttribute("data-field", "org-native-sub");
    box.setAttribute("data-project-owner-id", projectOwnerId);
    box.setAttribute("data-native-status", view.status);
    box.setAttribute("data-surface", opts.surface || "");

    var head = h("div", "ac-native-head");
    head.appendChild(h("span", "ac-org-subhead", "原生子代理（自动纳管）"));
    var count = h("span", "ac-native-count", orgNativeSummaryText(view));
    count.setAttribute("data-field", "org-native-count");
    count.setAttribute("data-native-status", view.status);
    head.appendChild(count);
    box.appendChild(head);
    box.appendChild(h("div", "ac-native-note", "项目负责人派生的存活子代理自动归此项目负责人；仅操作管理，不计入 campaign 验收单元。"));

    appendIf(box, orgNativeNoticeNode(projectOwnerId));

    if (view.status !== "ok") {
      var unknown = h("div", "ac-native-unknown", "未知：无法确认当前存活驻留与正在执行数量。");
      unknown.setAttribute("data-field", "org-native-unknown");
      box.appendChild(unknown);
      return box;
    }

    var nodes = Array.isArray(view.nodes) ? view.nodes : [];
    if (nodes.length === 0) {
      var empty = h("div", "ac-native-empty", "当前没有存活的原生子代理。");
      empty.setAttribute("data-field", "org-native-empty");
      box.appendChild(empty);
      return box;
    }

    var list = h("div", "ac-native-list");
    nodes.forEach(function (node) {
      if (!node || !node.id) return;
      var key = orgNativeKey(projectOwnerId, node.id);
      var busy = dock.nativeBusy[key] === true;
      var live = node.live === true && node.activity === "running";
      var canAct = view.status === "ok" && live && projectOwnerId !== "";
      var row = h("div", "ac-native-node");
      row.setAttribute("data-field", "org-native-node");
      row.setAttribute("data-target-id", node.id);
      row.setAttribute("data-parent-id", node.parentId || "");
      row.setAttribute("data-depth", String(node.depth));
      var depth = typeof node.depth === "number" && node.depth > 1 ? Math.min(12, Math.floor(node.depth)) : 1;
      row.style.marginLeft = String((depth - 1) * 14) + "px";

      var displayName = node.path || node.name || node.id;
      var nodeHead = h("div", "ac-native-node-head");
      var nameEl = h("span", "ac-native-name", displayName);
      nameEl.title = node.id;
      nodeHead.appendChild(nameEl);
      nodeHead.appendChild(badge(live ? "存活驻留" : "当前非存活", live ? "run" : "mute"));
      nodeHead.appendChild(badge(live && node.executing === true ? "正在执行" : "当前未执行", live && node.executing === true ? "ok" : "mute"));
      row.appendChild(nodeHead);

      if (node.label) row.appendChild(h("div", "ac-native-label", node.label));

      var meta = h("div", "ac-native-node-meta");
      meta.appendChild(h("span", "ac-native-id", node.id));
      if (node.mode) meta.appendChild(h("span", null, "模式 " + node.mode));
      if (node.name && node.name !== displayName) meta.appendChild(h("span", null, "名称 " + node.name));
      if (meta.childNodes.length > 0) row.appendChild(meta);

      var actions = h("div", "ac-native-actions");
      var msgBtn = btn(dock.nativeCompose === key ? "收起输入" : "发消息", "ac-btn-sm", function () {
        if (!canAct || dock.nativeBusy[key] === true) return;
        dock.nativeCompose = dock.nativeCompose === key ? null : key;
        if (dock.nativeCompose === key) dock.afterRender = { focusKey: "native-msg:" + projectOwnerId + ":" + node.id };
        render();
      });
      msgBtn.setAttribute("data-field", "org-native-message-btn");
      msgBtn.setAttribute("data-target-id", node.id);
      msgBtn.disabled = !canAct || busy;
      actions.appendChild(msgBtn);

      var stopBtn = btn("停止当前轮次", "ac-btn-sm ac-btn-quiet", function () {
        if (!canAct || dock.nativeBusy[key] === true) return;
        dock.nativeStopConfirm = key;
        render();
      });
      stopBtn.setAttribute("data-field", "org-native-stop-btn");
      stopBtn.setAttribute("data-target-id", node.id);
      stopBtn.disabled = !canAct || busy;
      actions.appendChild(stopBtn);
      row.appendChild(actions);

      if (dock.nativeCompose === key) {
        var compose = h("div", "ac-native-compose");
        compose.setAttribute("data-field", "org-native-compose");
        var draft = dock.nativeDrafts && typeof dock.nativeDrafts[key] === "string" ? dock.nativeDrafts[key] : "";
        var input = h("textarea", "ac-native-input");
        input.value = draft;
        input.rows = 2;
        input.maxLength = NATIVE_MESSAGE_MAX;
        input.placeholder = "给这个原生子代理发消息…（仅交给项目负责人管理的 live 树节点）";
        input.disabled = busy || !canAct;
        input.setAttribute("data-field", "org-native-message-input");
        input.setAttribute("data-target-id", node.id);
        input.setAttribute("data-focus-key", "native-msg:" + projectOwnerId + ":" + node.id);
        input.addEventListener("input", function () {
          if (!dock.nativeDrafts) dock.nativeDrafts = Object.create(null);
          dock.nativeDrafts[key] = input.value;
        });
        compose.appendChild(input);
        var composeActions = h("div", "ac-native-actions");
        var sendBtn = btn(busy ? "发送中…" : "发送消息", "ac-btn-sm", function () {
          if (!canAct || dock.nativeBusy[key] === true) return;
          orgNativeSend(projectOwnerId, node.id);
        });
        sendBtn.setAttribute("data-field", "org-native-message-send");
        sendBtn.setAttribute("data-target-id", node.id);
        sendBtn.disabled = !canAct || busy;
        composeActions.appendChild(sendBtn);
        var closeBtn = btn("取消", "ac-btn-sm ac-btn-quiet", function () {
          if (dock.nativeCompose === key) dock.nativeCompose = null;
          render();
        });
        closeBtn.setAttribute("data-field", "org-native-message-cancel");
        composeActions.appendChild(closeBtn);
        compose.appendChild(composeActions);
        row.appendChild(compose);
      }

      if (dock.nativeStopConfirm === key) {
        var confirm = h("div", "ac-native-confirm");
        confirm.setAttribute("data-field", "org-native-stop-confirm-box");
        confirm.appendChild(h("div", null, "确认停止「" + displayName + "」的当前轮次？"));
        confirm.appendChild(h("div", "ac-native-note", "只发送停止当前轮次的请求；不保证立即停止，不级联子代理。"));
        var confirmActions = h("div", "ac-native-actions");
        var okBtn = btn(busy ? "发送中…" : "确认发送停止请求", "ac-btn-sm", function () {
          if (!canAct || dock.nativeBusy[key] === true) return;
          orgNativeInterrupt(projectOwnerId, node.id);
        });
        okBtn.setAttribute("data-field", "org-native-stop-confirm");
        okBtn.setAttribute("data-target-id", node.id);
        okBtn.disabled = !canAct || busy;
        confirmActions.appendChild(okBtn);
        var cancelBtn = btn("取消", "ac-btn-sm ac-btn-quiet", function () {
          dock.nativeStopConfirm = null;
          render();
        });
        cancelBtn.setAttribute("data-field", "org-native-stop-cancel");
        confirmActions.appendChild(cancelBtn);
        confirm.appendChild(confirmActions);
        row.appendChild(confirm);
      }
      list.appendChild(row);
    });
    box.appendChild(list);
    return box;
  }

  function orgRenderProjectOwnerCard(entry) {
    var card = h("div", "ac-org-projectOwner" + (orgTaskStats(entry).open === 0 ? " is-idle" : ""));
    card.setAttribute("data-field", "org-projectOwner");
    var key = entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "";
    card.setAttribute("data-project-owner-key", key);
    var counts = orgTaskStats(entry);
    var active = entry && Array.isArray(entry.active) ? entry.active : [];
    var endedList = entry && Array.isArray(entry.ended) ? entry.ended : [];
    card.setAttribute("data-open-count", String(counts.open));
    card.setAttribute("data-ended-count", String(counts.ended));
    var top = h("div", "ac-org-project-owner-head");
    top.appendChild(orgRenderProjectOwnerTile(entry));
    var titleBox = h("div", "ac-org-project-owner-title");
    titleBox.appendChild(h("span", "ac-org-project-owner-name", orgProjectOwnerName(entry)));
    titleBox.appendChild(orgRenderProjectOwnerIdentity(entry));
    top.appendChild(titleBox);
    top.appendChild(badge("在岗", "mute ac-org-on-duty-badge"));
    card.appendChild(top);
    var occ = pmOccupancyView(entry && entry.occupancy);
    if (orgOccupancyAvailable(occ)) {
      var occRow = h("div", "ac-org-occ", occ.text);
      occRow.setAttribute("data-field", "org-project-owner-occupancy");
      occRow.setAttribute("data-occupancy-state", occ.state);
      card.appendChild(occRow);
    }
    // W63：注意力优先——只有存在在办任务时才展示目标/进度口径；0 在办卡保持紧凑，不铺开历史任务。
    if (counts.open > 0 && entry && entry.objective) {
      var fullObj = String(entry.objective);
      var objective = h("p", "ac-org-objective", orgClip(fullObj, 80));
      objective.setAttribute("data-field", "org-project-owner-objective");
      objective.title = fullObj;
      card.appendChild(objective);
    }
    // W63：0 任务卡只留「暂无任务」；0 在办但有已结束的卡紧凑显示「在办 0 · 已结束 E」统计行与折叠条，不渲染空提示。
    if (counts.total > 0) {
      var statsRow = h("div", "ac-org-stats");
      statsRow.setAttribute("data-field", "org-project-owner-stats");
      var statBits = ["在办 " + fmtNum(counts.open)];
      if (counts.blocked > 0) statBits.push("受阻 " + fmtNum(counts.blocked));
      if (counts.pending > 0) statBits.push("待拍板 " + fmtNum(counts.pending));
      if (counts.ended > 0) statBits.push("已结束 " + fmtNum(counts.ended));
      statsRow.textContent = statBits.join(" · ");
      if (counts.pending > 0) statsRow.setAttribute("data-pending-count", String(counts.pending));
      if (counts.blocked > 0) statsRow.setAttribute("data-blocked-count", String(counts.blocked));
      card.appendChild(statsRow);
    }
    // W72：原生子代理计数常驻负载区（不复用/不改口径的 org-project-owner-stats 文案，避免旧断言与受管任务口径混淆）。
    appendIf(card, orgNativeSummaryLine(entry, "org-project-owner-native-summary", true));
    var tasksBox = h("div", "ac-org-project-owner-tasks");
    var idsToLoad = [];
    if (counts.open > 0) {
      tasksBox.appendChild(h("div", "ac-org-subhead", "在办任务 · " + fmtNum(counts.open)));
      active.forEach(function (task) {
        var state = String(task && task.status || "").toLowerCase() === "blocked" ? "blocked" : "active";
        tasksBox.appendChild(orgRenderTaskCard(task, state));
        if (task && task.id) idsToLoad.push(task);
      });
      if (counts.ended > 0) {
        var soft = h("div", "ac-org-project-owner-units", orgUnitsSummary(entry));
        soft.setAttribute("data-field", "org-project-owner-units");
        tasksBox.appendChild(soft);
      }
    } else if (counts.total === 0) {
      // 真正的 0 任务卡：只一行淡灰「暂无任务」；0 在办但有已结束的卡不显示任何空提示，只保留紧凑统计行与默认收起的已结束折叠。
      var noActive = h("div", "ac-org-empty-note ac-org-zero-note", "暂无任务");
      noActive.setAttribute("data-field", "org-project-owner-no-active");
      tasksBox.appendChild(noActive);
    }
    if (counts.ended > 0) {
      // 已结束：独立折叠条，默认收起；只展开最多 3 条单行摘要，完整清单去项目负责人详情「已结束」。展开态走 dock.orgFolds 跨重绘保持。
      var endedFold = h("details", "ac-org-fold-soft ac-org-project-owner-ended");
      endedFold.setAttribute("data-field", "org-project-owner-ended");
      orgBindFold(endedFold, "project-owner-ended:" + key);
      var sum = h("summary", "ac-org-soft-summary");
      sum.appendChild(h("span", "ac-org-soft-caret", "最近已结束"));
      sum.appendChild(h("span", "ac-org-soft-count", fmtNum(counts.ended) + " 条"));
      endedFold.appendChild(sum);
      orgSyncFoldAria(endedFold);
      var endedBody = h("div", "ac-org-ended-body");
      var recent = endedList.slice(0, 3);
      recent.forEach(function (task) { endedBody.appendChild(orgRenderEndedRow(task)); });
      var detailLink = btn(counts.ended > recent.length ? "在项目负责人详情查看全部 " + fmtNum(counts.ended) + " 个已结束任务 →" : "在项目负责人详情查看已结束任务 →", "ac-btn-sm ac-btn-link ac-org-ended-more", function () { openProjectOwnerDetail(key, "ended"); });
      detailLink.setAttribute("data-field", "org-ended-detail-link");
      detailLink.setAttribute("data-project-owner-key", key);
      endedBody.appendChild(detailLink);
      endedFold.appendChild(endedBody);
      tasksBox.appendChild(endedFold);
    }
    card.appendChild(tasksBox);
    appendIf(card, orgRenderNativeSubagents(entry, { surface: "card" }));
    orgEnsureNodes(idsToLoad);
    // 底部操作行：详情为主、归档为安静次要按钮；确认块紧随其后，两段式确认行为不变。
    var actions = h("div", "ac-org-project-owner-actions");
    var openBtn = btn("查看项目负责人详情 →", "ac-btn-sm ac-org-project-owner-open", function () { openProjectOwnerDetail(key); });
    openBtn.setAttribute("data-field", "org-project-owner-open-detail");
    openBtn.setAttribute("data-project-owner-key", key);
    actions.appendChild(openBtn);
    // W64：真实 <a href="#/org/<opaque key>"> 打开该事业群组织页（不绑 click，交给 hashchange）。
    var groupCode = typeof PM.groupKeyOf === "function" ? PM.groupKeyOf(key) : null;
    if (groupCode) {
      var groupLink = h("a", "ac-w64-link ac-org-project-owner-group", "事业群组织页 →");
      groupLink.setAttribute("href", "#/org/" + groupCode);
      groupLink.setAttribute("data-field", "org-group-open");
      groupLink.setAttribute("data-group-key", groupCode);
      groupLink.setAttribute("data-project-owner-key", key);
      actions.appendChild(groupLink);
    }
    var archiveKey = entry && (entry.workspacePath || entry.workspaceId) ? String(entry.workspacePath || entry.workspaceId) : "";
    var archBusy = !!archiveKey && dock.wsBusy === archiveKey;
    if (archiveKey) {
      var archiveBtn = btn(archBusy ? "处理中…" : "归档", "ac-btn-sm ac-btn-quiet ac-org-project-owner-archive", function () {
        if (dock.wsBusy) return;
        dock.wsConfirm = archiveKey;
        releaseFocus();
        render();
      });
      archiveBtn.setAttribute("data-field", "org-project-owner-archive");
      archiveBtn.setAttribute("data-project-owner-key", key);
      archiveBtn.title = "仅从组织页默认列表隐藏，不影响项目负责人在岗/名册、任务调度、审批、会话、账本与 DSH 工作区注册；可在页面底部「已归档」折叠区恢复";
      if (archBusy) archiveBtn.disabled = true;
      actions.appendChild(archiveBtn);
    }
    card.appendChild(actions);
    if (archiveKey && dock.wsConfirm === archiveKey) {
      var archiveConfirm = h("div", "ac-archive-confirm");
      archiveConfirm.setAttribute("data-field", "org-project-owner-archive-confirm");
      archiveConfirm.appendChild(h("span", null, "归档后仅从组织页默认列表隐藏，不影响项目负责人在岗/名册、任务调度、审批、会话、账本与 DSH 工作区注册；可在页面底部『已归档』折叠区恢复。"));
      var archiveOk = btn(archBusy ? "处理中…" : "确认归档", "ac-btn-sm", function () { setWorkspaceHidden(archiveKey, true); });
      archiveOk.setAttribute("data-field", "org-project-owner-archive-confirm-ok");
      if (archBusy) archiveOk.disabled = true;
      archiveConfirm.appendChild(archiveOk);
      var archiveCancel = btn("取消", "ac-btn-sm", function () {
        dock.wsConfirm = null;
        render();
      });
      archiveCancel.setAttribute("data-field", "org-project-owner-archive-cancel");
      archiveConfirm.appendChild(archiveCancel);
      card.appendChild(archiveConfirm);
    }
    return card;
  }

  // 第一页任务行：活跃（全部）/ 最近已结束（recentEnded）；每行下直接挂其末端节点（全量展示）。
  function orgRenderTaskCard(task, state) {
    var id = task && task.id ? String(task.id) : "";
    var statusText = String(task && task.status || "unknown");
    var statusKey = statusText.toLowerCase();
    var card = h("div", "ac-org-task" + (state === "ended" ? " is-ended" : state === "blocked" ? " is-blocked" : ""));
    card.setAttribute("data-field", "org-task");
    card.setAttribute("data-campaign-id", id);
    card.setAttribute("data-task-state", state);
    var head = h("div", "ac-org-task-head");
    var title = orgTaskTitle(task);
    var titleBtn = h("button", "ac-org-task-title", orgClip(title, 110));
    titleBtn.type = "button";
    titleBtn.title = title;
    titleBtn.setAttribute("data-field", "org-task-title");
    titleBtn.setAttribute("data-campaign-id", id);
    titleBtn.addEventListener("click", function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      if (id) openDetail(id);
    });
    head.appendChild(titleBtn);
    var statusBadge = badge(statusLabel(statusKey), campaignTone(statusKey));
    statusBadge.setAttribute("data-field", "org-task-status");
    head.appendChild(statusBadge);
    // W70-1/W70-2：任务卡同样按新真相显示验收态、当前阻断分类与归档标记（历史不抢当前）。
    var orgRaw = findCampaignById(id) || task;
    appendIf(head, campaignArchivedBadge(orgRaw, "org-task-archived"));
    var orgBlocked = campaignBlockedView(orgRaw);
    if (orgBlocked) appendIf(head, blockCategoryBadge(orgBlocked, "org-task-block-category"));
    appendIf(head, acceptanceBadgeFor(orgRaw, "org-task-acceptance"));
    card.appendChild(head);
    var meta = h("div", "ac-org-task-meta");
    var unitsText = task && typeof task.units === "string" ? task.units.trim() : "";
    if (unitsText && unitsText !== "0/0") meta.appendChild(h("span", "ac-chip ac-org-units", "units " + unitsText));
    var dispatchView = pmDispatchChipView(task && task.dispatch);
    if (dispatchView && dispatchView.text) {
      var dispatchChip = h("span", "ac-chip ac-card-dispatch", dispatchView.text);
      dispatchChip.setAttribute("data-field", "dispatch-chip");
      meta.appendChild(dispatchChip);
    }
    var when = task && (task.updatedAt || task.endedAt || task.createdAt);
    if (when) meta.appendChild(h("span", "ac-org-muted", timeAgo(when)));
    if (meta.childNodes.length) card.appendChild(meta);
    card.appendChild(orgRenderTaskNodes(task, "compact"));
    return card;
  }

  // 单次请求超过 200 个节点时的诚实提示（compact / detail 两种 variant 共用）。
  function orgAppendTruncationNote(box, cache, nodes) {
    var loaded = Array.isArray(nodes) ? nodes.length : 0;
    var total = num(cache && cache.total);
    var hasMore = !!(cache && cache.hasMore);
    var overTotal = total > loaded;
    if (!overTotal && !hasMore) return;
    var text = overTotal
      ? "已显示 " + fmtNum(loaded) + " / 共 " + fmtNum(total) + " 个节点（单次上限 200）"
      : "已显示 " + fmtNum(loaded) + " 个节点，还有更多未加载（单次上限 200）";
    var note = h("div", "ac-org-node-note ac-org-muted", text);
    note.setAttribute("data-field", "org-nodes-truncated");
    note.setAttribute("data-loaded", String(loaded));
    note.setAttribute("data-total", String(total));
    box.appendChild(note);
  }

  // 第一页末端节点：状态徽章 + kindLabel + title + 会话链接（全量；无折叠）。
  function orgRenderTaskNodes(task, variant) {
    var id = task && task.id ? String(task.id) : "";
    var box = h("div", "ac-org-nodes");
    box.setAttribute("data-field", variant === "detail" ? "detail-task-nodes" : "org-task-nodes");
    var cache = id && dock.treeNodes ? dock.treeNodes[id] : null;
    if (!id || !cache || cache.loading) {
      var loadingNote = h("div", "ac-org-node-note", "节点加载中…");
      loadingNote.setAttribute("data-field", "org-nodes-loading");
      box.appendChild(loadingNote);
      return box;
    }
    if (cache.error) {
      var errRow = h("div", "ac-org-node-note ac-org-node-err");
      errRow.setAttribute("data-field", "org-nodes-error");
      errRow.appendChild(h("span", "", "节点加载失败：" + orgClip(cache.error, 80)));
      var retry = btn("重试", "ac-btn-sm ac-org-retry", function () { orgRetryNodes(id, task); });
      retry.setAttribute("data-field", "org-nodes-retry");
      retry.setAttribute("data-campaign-id", id);
      errRow.appendChild(retry);
      box.appendChild(errRow);
      return box;
    }
    var nodes = Array.isArray(cache.nodes) ? cache.nodes : [];
    if (!nodes.length) {
      var empty = h("div", "ac-org-node-note", "该任务暂无节点");
      empty.setAttribute("data-field", "org-nodes-empty");
      box.appendChild(empty);
      return box;
    }
    if (variant === "detail") {
      nodes.forEach(function (node) { box.appendChild(orgRenderDetailNode(node, task)); });
      orgAppendTruncationNote(box, cache, nodes);
      return box;
    }
    nodes.forEach(function (node) {
      if (!node || typeof node !== "object") return;
      var row = h("div", "ac-org-node");
      row.setAttribute("data-field", "org-node");
      row.setAttribute("data-node-id", String(node.id || ""));
      row.setAttribute("data-campaign-id", id);
      row.setAttribute("data-node-status", String(node.status || "unknown"));
      row.appendChild(badge(statusLabel(String(node.status || "unknown")), nodeTone(node.status)));
      appendIf(row, nodeAcceptanceBadge(node, "org-node-acceptance"));
      row.appendChild(h("span", "ac-org-node-kind", kindLabel(node.kind || "")));
      row.appendChild(h("span", "ac-org-node-title", String(node.title || node.id || "(未命名)")));
      var summary = orgNodeSummary(node);
      if (summary) {
        var tip = h("span", "ac-org-muted", orgClip(summary, 60));
        tip.title = summary;
        row.appendChild(tip);
      }
      // W70-1：当前错误只认 currentError/failed；有摘要也仍显示当前错误。
      var compactErr = orgNodeError(node);
      if (compactErr) {
        var err = h("span", "ac-org-muted ac-org-node-err", orgClip(compactErr, 60));
        err.title = compactErr;
        err.setAttribute("data-field", "org-node-current-error");
        row.appendChild(err);
      }
      box.appendChild(row);
    });
    orgAppendTruncationNote(box, cache, nodes);
    return box;
  }

  // W63 R1：折叠控件的显式 ARIA 状态。以 details.open 为唯一真相，同步到 details 与 summary（summary 可能尚未挂载）。
  function orgSyncFoldAria(details) {
    if (!details) return;
    var expanded = details.open === true ? "true" : "false";
    details.setAttribute("aria-expanded", expanded);
    var summary = typeof details.querySelector === "function" ? details.querySelector("summary") : null;
    if (summary) summary.setAttribute("aria-expanded", expanded);
  }

  // 折叠区展开态：创建时按 dock.orgFolds[key] 恢复 open；toggle 只同步记录、不触发 render（轮询重绘不回弹）。
  function orgBindFold(details, key) {
    if (!dock.orgFolds || typeof dock.orgFolds !== "object") dock.orgFolds = Object.create(null);
    if (dock.orgFolds[key]) {
      details.open = true;
      details.setAttribute("open", "");
    }
    orgSyncFoldAria(details);
    details.addEventListener("toggle", function () {
      if (!dock.orgFolds || typeof dock.orgFolds !== "object") dock.orgFolds = Object.create(null);
      dock.orgFolds[key] = details.open === true;
      orgSyncFoldAria(details);
    });
    return details;
  }

  // W62：已归档项目负责人折叠区（只列 hiddenWorkspaces 命中的 active primary，仍在岗、任务仍归属原生账本口径）；无归档项不渲染。
  // 默认收起，展开态走 orgBindFold(details,"archived") 跨重绘保持；「恢复」直接调 setWorkspaceHidden(key,false)。
  function orgRenderArchivedFold(view) {
    var list = view && Array.isArray(view.archivedProjectOwners) ? view.archivedProjectOwners : [];
    if (!list.length) return null;
    var details = h("details", "ac-org-fold ac-org-archived");
    details.setAttribute("data-field", "org-archived");
    orgBindFold(details, "archived");
    details.appendChild(h("summary", "ac-org-fold-summary", "已归档（" + fmtNum(list.length) + "）"));
    orgSyncFoldAria(details);
    var inner = h("div", "ac-org-fold-body");
    inner.appendChild(h("div", "ac-org-muted", "以下项目负责人仅从组织页默认列表隐藏；仍在岗、任务照常归属与调度，可随时恢复。"));
    list.forEach(function (entry) {
      var projectOwnerKey = entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "";
      var archiveKey = entry && (entry.workspacePath || entry.workspaceId) ? String(entry.workspacePath || entry.workspaceId) : "";
      var restoring = !!archiveKey && dock.wsBusy === archiveKey;
      var row = h("div", "ac-org-legacy-row ac-org-archived-row");
      row.setAttribute("data-field", "org-archived-row");
      row.setAttribute("data-project-owner-key", projectOwnerKey);
      var head = h("div", "ac-org-legacy-head");
      head.appendChild(h("span", "ac-org-project-owner-name", orgProjectOwnerName(entry)));
      head.appendChild(badge("已归档", "mute"));
      var archivedCounts = orgTaskStats(entry);
      head.appendChild(h("span", "ac-org-muted", "在办 " + fmtNum(archivedCounts.open) + " · 已结束 " + fmtNum(archivedCounts.ended) + " · " + orgUnitsSummary(entry)));
      var restoreBtn = btn(restoring ? "处理中…" : "恢复", "ac-btn-sm", function () {
        if (!archiveKey || dock.wsBusy) return;
        setWorkspaceHidden(archiveKey, false);
      });
      restoreBtn.setAttribute("data-field", "org-archived-restore");
      restoreBtn.setAttribute("data-project-owner-key", projectOwnerKey);
      restoreBtn.title = "恢复到在岗项目负责人主列表（从 ui-hidden.json 移除隐藏记录）";
      if (restoring) restoreBtn.disabled = true;
      head.appendChild(restoreBtn);
      row.appendChild(head);
      inner.appendChild(row);
    });
    details.appendChild(inner);
    return details;
  }

  // W63：未归口任务按终态分组；0 条不渲染空卡。折叠内默认先给「在办」，历史终态收进独立「已结束」嵌套折叠（单行摘要）。
  function orgRenderUnassignedFold(view) {
    var list = view && Array.isArray(view.unassigned) ? view.unassigned : [];
    if (!list.length) return null;
    var active = list.filter(function (task) { return task && !orgTaskIsTerminal(task); });
    var ended = list.filter(function (task) { return task && orgTaskIsTerminal(task); });
    var details = h("details", "ac-org-fold ac-org-fold-quiet");
    details.setAttribute("data-field", "org-unassigned");
    orgBindFold(details, "unassigned");
    details.appendChild(h("summary", "ac-org-fold-summary", "未归口任务 · 在办 " + fmtNum(active.length) + " · 已结束 " + fmtNum(ended.length) + " — 无监工归属"));
    orgSyncFoldAria(details);
    var inner = h("div", "ac-org-fold-body");
    inner.appendChild(h("div", "ac-org-muted", "以下任务没有监工 / 项目负责人归属，不计入在岗项目负责人主线；点击标题打开任务详情。"));
    if (!active.length) {
      var noActive = h("div", "ac-org-empty-note", "当前无在办未归口任务");
      noActive.setAttribute("data-field", "org-unassigned-no-active");
      inner.appendChild(noActive);
    } else {
      var shown = active.slice(0, ORG_UNASSIGNED_PREVIEW);
      shown.forEach(function (task) {
        if (!task || !task.id) return;
        var id = String(task.id);
        var row = h("button", "ac-org-link-row");
        row.type = "button";
        row.setAttribute("data-field", "org-unassigned-row");
        row.setAttribute("data-campaign-id", id);
        row.setAttribute("data-task-status", String(task.status || "unknown"));
        var title = orgTaskTitle(task);
        var titleSpan = h("span", "ac-org-link-title", orgClip(title, 70));
        titleSpan.title = title;
        row.appendChild(titleSpan);
        var statusKey = String(task.status || "unknown").toLowerCase();
        row.appendChild(badge(statusLabel(statusKey), campaignTone(statusKey)));
        var ws = task.workspacePath || task.workspace || task.workspaceId || "";
        if (typeof ws === "string" && ws) row.appendChild(h("span", "ac-org-muted", shortPath(ws)));
        row.addEventListener("click", function () { openDetail(id); });
        inner.appendChild(row);
      });
      if (active.length > shown.length) {
        inner.appendChild(h("div", "ac-org-muted", "其余 " + fmtNum(active.length - shown.length) + " 条在办未在此展开；可到「项目负责人详情 → 技术细节」的全局任务列表查看。"));
      }
    }
    if (ended.length) {
      var endedFold = h("details", "ac-org-fold-soft ac-org-nested-fold");
      endedFold.setAttribute("data-field", "org-unassigned-ended");
      orgBindFold(endedFold, "unassigned-ended");
      endedFold.appendChild(h("summary", "ac-org-soft-summary", "已结束 " + fmtNum(ended.length) + " · 仅摘要"));
      orgSyncFoldAria(endedFold);
      var endedBody = h("div", "ac-org-ended-body");
      ended.forEach(function (task) { if (task && task.id) endedBody.appendChild(orgRenderEndedRow(task)); });
      endedFold.appendChild(endedBody);
      inner.appendChild(endedFold);
    }
    details.appendChild(inner);
    return details;
  }

  function orgRenderLegacyTaskRow(task) {
    if (!task || !task.id) return null;
    var id = String(task.id);
    var title = orgTaskTitle(task);
    var btnRow = h("button", "ac-org-link-row");
    btnRow.type = "button";
    btnRow.setAttribute("data-field", "org-legacy-task");
    btnRow.setAttribute("data-campaign-id", id);
    btnRow.setAttribute("data-task-status", String(task.status || "unknown"));
    btnRow.appendChild(h("span", "ac-org-link-title", orgClip(title, 60)));
    btnRow.addEventListener("click", function () { openDetail(id); });
    return btnRow;
  }

  function orgRenderLegacyHead(group, activeCount, endedCount) {
    var head = h("div", "ac-org-legacy-head");
    head.appendChild(badge("历史监工", "mute"));
    head.appendChild(h("span", "ac-org-muted", "在办 " + fmtNum(activeCount) + " · 已结束 " + fmtNum(endedCount)));
    if (group && group.latestAt) head.appendChild(h("span", "ac-org-muted", "最近 " + (timeAgo(group.latestAt) || dateTimeText(group.latestAt))));
    return head;
  }

  // W63：历史监工只在折叠区展开后可见；有在办任务的组排在前面；纯已结束的组归入独立嵌套折叠（单行摘要），原始 sessionId 不落到 data 属性。
  function orgRenderLegacyFold(view) {
    var groups = orgVisibleLegacy(view);
    if (!groups.length) return null;
    var activeGroups = [];
    var endedOnlyGroups = [];
    groups.forEach(function (group) {
      var tasks = group && Array.isArray(group.tasks) ? group.tasks : [];
      var activeTasks = tasks.filter(function (t) { return t && !orgTaskIsTerminal(t); });
      var endedTasks = tasks.filter(function (t) { return t && orgTaskIsTerminal(t); });
      if (activeTasks.length) activeGroups.push({ group: group, active: activeTasks, ended: endedTasks });
      else if (endedTasks.length) endedOnlyGroups.push({ group: group, ended: endedTasks });
    });
    var details = h("details", "ac-org-fold ac-org-fold-quiet");
    details.setAttribute("data-field", "org-legacy");
    orgBindFold(details, "legacy");
    var summaryBits = [];
    if (activeGroups.length) summaryBits.push("在办 " + fmtNum(activeGroups.length) + " 组");
    if (endedOnlyGroups.length) summaryBits.push("已结束 " + fmtNum(endedOnlyGroups.length) + " 组");
    details.appendChild(h("summary", "ac-org-fold-summary", "历史监工 / 离任记录（" + (summaryBits.length ? summaryBits.join(" · ") : "0 组") + "）"));
    orgSyncFoldAria(details);
    var inner = h("div", "ac-org-fold-body");
    inner.appendChild(h("div", "ac-org-muted", "这些任务由已不在在岗名册的历史监工经办，不混入上方在岗项目负责人主线；点击任务可打开详情。"));
    if (!activeGroups.length) {
      var noActive = h("div", "ac-org-empty-note", "当前无在办的历史监工任务");
      noActive.setAttribute("data-field", "org-legacy-no-active");
      inner.appendChild(noActive);
    }
    activeGroups.forEach(function (bundle) {
      var group = bundle.group;
      var row = h("div", "ac-org-legacy-row");
      row.setAttribute("data-field", "org-legacy-row");
      row.appendChild(orgRenderLegacyHead(group, bundle.active.length, bundle.ended.length));
      bundle.active.forEach(function (task) {
        var taskRow = orgRenderLegacyTaskRow(task);
        if (taskRow) row.appendChild(taskRow);
      });
      if (bundle.ended.length) {
        var endedFold = h("details", "ac-org-fold-soft ac-org-nested-fold");
        endedFold.setAttribute("data-field", "org-legacy-ended");
        orgBindFold(endedFold, "legacy-ended:" + String(group && group.sessionId || group && group.short || "unknown"));
        endedFold.appendChild(h("summary", "ac-org-soft-summary", "该监工已结束 " + fmtNum(bundle.ended.length) + " · 仅摘要"));
        orgSyncFoldAria(endedFold);
        var endedBody = h("div", "ac-org-ended-body");
        bundle.ended.forEach(function (task) { endedBody.appendChild(orgRenderEndedRow(task)); });
        endedFold.appendChild(endedBody);
        row.appendChild(endedFold);
      }
      inner.appendChild(row);
    });
    if (endedOnlyGroups.length) {
      var endedGroupsFold = h("details", "ac-org-fold-soft ac-org-nested-fold");
      endedGroupsFold.setAttribute("data-field", "org-legacy-ended-groups");
      orgBindFold(endedGroupsFold, "legacy-ended-groups");
      endedGroupsFold.appendChild(h("summary", "ac-org-soft-summary", "已结束的历史监工任务 · " + fmtNum(endedOnlyGroups.length) + " 组 · 仅摘要"));
      orgSyncFoldAria(endedGroupsFold);
      var groupsBody = h("div", "ac-org-ended-body");
      endedOnlyGroups.forEach(function (bundle) {
        var group = bundle.group;
        var row = h("div", "ac-org-legacy-row is-ended");
        row.setAttribute("data-field", "org-legacy-ended-group");
        row.appendChild(orgRenderLegacyHead(group, 0, bundle.ended.length));
        bundle.ended.forEach(function (task) { row.appendChild(orgRenderEndedRow(task)); });
        groupsBody.appendChild(row);
      });
      endedGroupsFold.appendChild(groupsBody);
      inner.appendChild(endedGroupsFold);
    }
    details.appendChild(inner);
    return details;
  }

  function renderOrgSection(campaign) {
    projectOwnerStylesOnce();
    var box = h("div", "ac-project-owner-org");
    box.appendChild(h("div", "ac-project-owner-h", "组织架构"));
    var l1 = h("div", "ac-project-owner-lvl");
    l1.appendChild(h("b", null, "用户（你）"));
    l1.appendChild(h("span", "ac-project-owner-role", "最终负责 · 只签字放行"));
    box.appendChild(l1);
    var projectOwnerId = (campaign.projectOwner && campaign.projectOwner.sessionId) || (campaign.supervisor && campaign.supervisor.sessionId) || null;
    var l2 = h("div", "ac-project-owner-lvl");
    l2.appendChild(h("b", null, "事业群项目负责人"));
    if (projectOwnerId) { var cl = sessionLink(projectOwnerId); if (cl) l2.appendChild(cl); }
    var topo = campaign.topology
      ? (campaign.topology + (campaign.topologyDecidedBy === "agent" ? "（项目负责人指定）" : campaign.topologyDecidedBy ? "（规则兜底）" : ""))
      : null;
    if (topo) l2.appendChild(h("span", "ac-project-owner-role", "构型 " + topo));
    box.appendChild(l2);
    var nodes = Array.isArray(dock.nodes) ? dock.nodes : [];
    nodes.slice(0, 12).forEach(function (n) {
      var lv = h("div", "ac-project-owner-lvl ac-project-owner-sub");
      lv.appendChild(h("b", null, n.title || n.id || "节点"));
      lv.appendChild(h("span", "ac-project-owner-role", n.nodeMode === "subagent" ? "项目负责人 · subagent" : "项目负责人 · session"));
      if (n.sessionId) { var nl = sessionLink(n.sessionId); if (nl) lv.appendChild(nl); }
      box.appendChild(lv);
    });
    return box;
  }

  function renderNotice() {
    if (dock.routeNotice) {
      var routeNotice = h("div", "ac-notice ac-notice-warn", String(dock.routeNotice));
      routeNotice.setAttribute("data-field", "route-notice");
      return routeNotice;
    }
    if (!dock.notice) return null;
    var tone = dock.notice.tone === "bad" ? "bad" : (dock.notice.tone === "warn" ? "warn" : "ok");
    return h("div", "ac-notice ac-notice-" + tone, dock.notice.text);
  }

  function renderInjectionWarning() {
    var missing = [];
    if (typeof win.AGENT_CLUSTER_API !== "string" || !win.AGENT_CLUSTER_API) missing.push("AGENT_CLUSTER_API");
    if (typeof win.AGENT_CLUSTER_TOKEN !== "string" || !win.AGENT_CLUSTER_TOKEN) missing.push("AGENT_CLUSTER_TOKEN");
    if (!missing.length) return null;
    return renderBanner("warn", "客户端注入缺失：" + missing.join(" / ") + "。面板会等待并每 5 秒重试；若持续出现，刷新页面或确认插件已启用。", []);
  }

  function renderBanner(tone, text, actions) {
    var wrap = h("div", "ac-banner ac-notice-" + tone);
    wrap.appendChild(h("span", "ac-banner-text", text));
    (actions || []).forEach(function (action) {
      wrap.appendChild(btn(action.label, "ac-btn-sm", action.onClick));
    });
    return wrap;
  }

  function emptyState(title, desc, actions) {
    var wrap = h("div", "ac-empty");
    wrap.appendChild(h("div", "ac-empty-title", title));
    if (desc) wrap.appendChild(h("div", "ac-empty-desc", desc));
    if (actions && actions.length) {
      var row = h("div", "ac-create-row");
      actions.forEach(function (action) { row.appendChild(btn(action.label, "ac-btn-sm", action.onClick)); });
      wrap.appendChild(row);
    }
    return wrap;
  }

  function skeleton(text) {
    var wrap = h("div", "ac-skeleton");
    wrap.appendChild(h("span", "ac-spinner"));
    wrap.appendChild(h("span", null, text));
    return wrap;
  }

  function notify(text, tone) {
    dock.notice = { text: String(text || ""), tone: tone || "ok" };
    if (dock.noticeTimer) win.clearTimeout(dock.noticeTimer);
    dock.noticeTimer = win.setTimeout(function () {
      dock.noticeTimer = null;
      if (dock.destroyed) return;
      dock.notice = null;
      render();
    }, 4500);
    render();
  }

  function copyText(text, label) {
    var done = function (ok) { notify(ok ? (label || "已复制") : "复制失败（浏览器拒绝剪贴板）", ok ? "ok" : "warn"); };
    var value = String(text || "");
    if (!value) { done(false); return; }
    if (win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === "function") {
      win.navigator.clipboard.writeText(value).then(function () { done(true); }, function () { done(fallbackCopy(value)); });
      return;
    }
    done(fallbackCopy(value));
  }

  function fallbackCopy(value) {
    try {
      var area = doc.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "readonly");
      area.style.position = "fixed";
      area.style.opacity = "0";
      doc.body.appendChild(area);
      area.select();
      var ok = doc.execCommand("copy");
      doc.body.removeChild(area);
      return ok;
    } catch (e) {
      return false;
    }
  }

  // ---------- 0012：项目负责人名册 / 持久 duty / 待验收交付（只读投影） ----------
  // 只展示引擎已经算好的状态：谁是项目负责人、duty 是否升级、交付是否待验收都由引擎决定；
  // 面板不推断 tier/优先级，不替人类验收。旧载荷双认：campaign.projectOwner 优先，缺失时退回
  // campaign.supervisor（旧「项目负责人」形状），视图状态 projectOwner:/sup: 两种前缀都读。
  var PROJECT_OWNER_STATE_LABELS = { active: "在岗", idle: "空闲", absent: "缺位", unregistered: "未登记", stale: "已静默", frozen: "已冻结", suspended: "已停用", expired: "已到期", revoked: "已撤销" };
  var PROJECT_OWNER_ROLE_LABELS = { primary: "主项目负责人", temp: "临时项目负责人" };
  var DUTY_KIND_LABELS = {
    "campaign.blocked": "任务受阻",
    "p0.unacked": "P0 未回执",
    "awaiting-human": "等待人类",
    "restart.interrupted": "重启中断",
    "node.failed": "节点失败",
    "planned.unscheduled": "计划未排期",
    "projectOwner.absent": "项目负责人缺位",
    "goal.premature_complete": "目标提前完成",
    "charter.deviation": "章程偏离"
  };
  var DUTY_STATE_LABELS = { open: "待处理", sent: "已推送", acked: "已回执", escalated: "已升级", frozen: "冻结", closed: "已解决", resolved: "已解决", retracted: "已撤回", done: "已解决", cancelled: "已取消" };
  var DELIVERY_STATE_LABELS = { working: "进行中", delivered: "待验收", accepted: "已验收", rejected: "验收未通过" };
  var P0_DUTY_KINDS = { "p0.unacked": true, "projectOwner.absent": true };

  function dutyItems() {
    var raw = dock.list && dock.list.duty && typeof dock.list.duty === "object" ? dock.list.duty : null;
    var items = raw && Array.isArray(raw.items) ? raw.items : [];
    var out = [];
    items.forEach(function (item) {
      if (!item || typeof item !== "object") return;
      out.push({
        id: item.id || null,
        kind: typeof item.kind === "string" && item.kind ? item.kind : "unknown",
        state: typeof item.state === "string" && item.state ? item.state : "open",
        priority: typeof item.priority === "string" ? item.priority : null,
        workspaceId: item.workspaceId || null,
        campaignId: item.campaignId || null,
        revision: item.revision === undefined ? null : item.revision,
        attempts: num(item.attempts),
        createdAt: item.createdAt || null,
        dueAt: item.dueAt || null,
        // 契约里有 ackDeadline；旧投影只有 dueAt，读端双认。
        ackDeadline: item.ackDeadline || item.dueAt || null,
        // W70-1（可选兼容）：若后端投影了闭环事实则原样保留；旧投影无这些字段不影响显示。
        resolvedBy: typeof item.resolvedBy === "string" ? item.resolvedBy : null,
        resolvedAt: item.resolvedAt || item.closedAt || null,
        resolvedReason: typeof item.reason === "string" ? item.reason : (typeof item.resolvedReason === "string" ? item.resolvedReason : null),
        payload: item.payload && typeof item.payload === "object" ? item.payload : null
      });
    });
    return out;
  }

  function dutyKindLabel(kind) {
    return DUTY_KIND_LABELS[kind] || kind || "未知 duty";
  }

  function dutyStateLabel(state) {
    return DUTY_STATE_LABELS[state] || state || "未知";
  }

  // W70-1：duty 若带闭环事实（resolvedBy=system:* / closedAt / closed/resolved/retracted/done），
  // 只读显示「系统已闭环/已解决」，不按未决/升级误报；旧投影只有活动项时此函数返回 false，行为不变。
  function dutyIsSystemResolved(item) {
    if (!item) return false;
    var state = String(item.state || "");
    if (state === "escalated" || state === "frozen" || state === "open" || state === "sent") return false;
    var resolvedBy = typeof item.resolvedBy === "string" ? item.resolvedBy : "";
    if (/^system:/.test(resolvedBy)) return true;
    if (item.resolvedAt || item.closedAt) return true;
    return state === "closed" || state === "resolved" || state === "retracted" || state === "done" || state === "cancelled";
  }

  function dutyResolvedLabel(item) {
    var resolvedBy = item && typeof item.resolvedBy === "string" ? item.resolvedBy : "";
    if (/^system:/.test(resolvedBy)) return "系统已闭环";
    return "已解决";
  }

  function dutyTone(item) {
    if (!item) return "mute";
    if (dutyIsSystemResolved(item)) return "ok";
    if (item.state === "escalated" || item.state === "frozen") return "bad";
    if (item.priority === "p0") return "warn";
    if (item.state === "acked") return "ok";
    if (item.state === "sent") return "run";
    return "plan";
  }

  function dutyAckText(item) {
    var at = asDate(item && item.ackDeadline);
    if (!at) return "ack 截止 —";
    if (at.getTime() <= Date.now()) return "ack 已过期 " + timeAgo(at);
    return "ack 截止 " + dateTimeText(at);
  }

  function dutySummaryText(items) {
    var counts = { open: 0, sent: 0, acked: 0, escalated: 0, frozen: 0, solved: 0 };
    items.forEach(function (item) {
      if (dutyIsSystemResolved(item)) { counts.solved += 1; return; }
      if (counts[item.state] !== undefined) counts[item.state] += 1;
    });
    var parts = [];
    if (counts.open) parts.push("待处理 " + counts.open);
    if (counts.sent) parts.push("已推送 " + counts.sent);
    if (counts.acked) parts.push("已回执 " + counts.acked);
    if (counts.escalated) parts.push("升级 " + counts.escalated);
    if (counts.frozen) parts.push("冻结 " + counts.frozen);
    if (counts.solved) parts.push("系统已闭环/已解决 " + counts.solved);
    return parts.length ? parts.join(" · ") : "无活动 duty";
  }

  function campaignInList(id) {
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    for (var i = 0; i < campaigns.length; i += 1) {
      if (campaigns[i] && campaigns[i].id === id) return true;
    }
    return false;
  }

  // delivered 多来源双认：campaign.delivery.state（新投影）、campaign.deliveryState（引擎列表扁平
  // 字段）、旧状态机 status === "delivered"。
  function campaignDelivery(campaign) {
    var raw = campaign && campaign.delivery && typeof campaign.delivery === "object" ? campaign.delivery : null;
    var state = raw && typeof raw.state === "string" && raw.state ? raw.state : "";
    if (!state && campaign && typeof campaign.deliveryState === "string" && campaign.deliveryState) state = campaign.deliveryState;
    if (!state && campaign && campaign.status === "delivered") state = "delivered";
    if (!state) state = "working";
    return {
      state: state,
      label: DELIVERY_STATE_LABELS[state] || state,
      deliveredAt: raw && raw.deliveredAt ? raw.deliveredAt : null,
      evidenceHash: raw && raw.evidenceHash ? raw.evidenceHash : null,
      acceptanceOwner: raw && raw.acceptanceOwner ? raw.acceptanceOwner : null,
      acceptedAt: raw && raw.acceptedAt ? raw.acceptedAt : null,
      rejectedAt: raw && raw.rejectedAt ? raw.rejectedAt : null,
      rejectionReason: raw && raw.rejectionReason ? raw.rejectionReason : null
    };
  }

  function deliveredCampaigns() {
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    return campaigns.filter(function (campaign) { return campaignDelivery(campaign).state === "delivered"; });
  }

  // 项目负责人双认：新形状 campaign.projectOwner = {projectOwnerId, sessionId, name, role, state, workspaceId, lastSeenAt}；
  // 旧形状 campaign.supervisor = {sessionId, agent}。
  function campaignProjectOwnerOf(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    var projectOwner = campaign.projectOwner && typeof campaign.projectOwner === "object" ? campaign.projectOwner : null;
    if (projectOwner && (projectOwner.projectOwnerId || projectOwner.sessionId || projectOwner.name)) {
      return {
        projectOwnerId: projectOwner.projectOwnerId || campaign.projectOwnerId || null,
        sessionId: projectOwner.sessionId || null,
        name: projectOwner.name || campaign.projectOwnerName || null,
        role: projectOwner.role || campaign.projectOwnerRole || "primary",
        state: projectOwner.state || campaign.projectOwnerState || "unregistered",
        workspaceId: projectOwner.workspaceId || campaign.workspaceId || null,
        lastSeenAt: projectOwner.lastSeenAt || null,
        wakeMisses: projectOwner.wakeMisses,
        tokenSpent: projectOwner.tokenSpent,
        budget: projectOwner.budget
      };
    }
    var sup = campaignSupervisor(campaign);
    if (!sup) return null;
    return {
      projectOwnerId: campaign.projectOwnerId || null,
      sessionId: sup.sessionId || null,
      name: sup.agent || null,
      role: "primary",
      state: sup.sessionId ? "unregistered" : "absent",
      workspaceId: campaign.workspaceId || null
    };
  }

  // engine.projectOwnersView 只投影名册字段；wakeMisses/tokenSpent/budget/lastSeenAt 目前挂在
  // campaign.projectOwner 上，按 workspace/projectOwnerId/sessionId 合并进来（只读展示，不写回）。
  function mergeProjectOwnerProgress(primary, workspaceId) {
    if (!primary) return null;
    var merged = {};
    Object.keys(primary).forEach(function (key) { merged[key] = primary[key]; });
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    var FILL_KEYS = ["wakeMisses", "tokenSpent", "budget", "lastSeenAt", "state", "name", "role"];
    campaigns.forEach(function (campaign) {
      var projectOwner = campaign && campaign.projectOwner && typeof campaign.projectOwner === "object" ? campaign.projectOwner : null;
      if (!projectOwner) return;
      var sameWorkspace = workspaceId && campaign.workspaceId === workspaceId;
      var sameProjectOwner = primary.projectOwnerId && projectOwner.projectOwnerId === primary.projectOwnerId;
      var sameSession = primary.sessionId && projectOwner.sessionId === primary.sessionId;
      if (!sameWorkspace && !sameProjectOwner && !sameSession) return;
      FILL_KEYS.forEach(function (key) {
        if (merged[key] === undefined || merged[key] === null) merged[key] = projectOwner[key];
      });
    });
    return merged;
  }

  function projectOwnerWorkspaces() {
    var projectOwners = dock.list && dock.list.projectOwners && typeof dock.list.projectOwners === "object" ? dock.list.projectOwners : null;
    var raw = projectOwners && Array.isArray(projectOwners.workspaces) ? projectOwners.workspaces : [];
    var list = raw.filter(function (ws) { return ws && typeof ws === "object"; }).map(function (ws) {
      return {
        workspaceId: ws.workspaceId || null,
        // W59：名册工作区 → 面板事业群分组路径（旧服务端不返回时为 null，分组回退按 campaign.workspaceId 匹配）。
        workspacePath: typeof ws.workspacePath === "string" && ws.workspacePath ? ws.workspacePath : null,
        mode: ws.mode || null,
        generation: ws.generation,
        epoch: ws.epoch,
        primary: mergeProjectOwnerProgress(ws.primary && typeof ws.primary === "object" ? ws.primary : null, ws.workspaceId || null),
        tempCandidates: Array.isArray(ws.tempCandidates) ? ws.tempCandidates : [],
        // W59：已结束但仍留在名册里的 primary/temp（只有这些能删；活着的 primary 不在其中）。
        ended: Array.isArray(ws.ended) ? ws.ended.filter(function (item) { return item && typeof item === "object" && (item.role === "primary" || item.role === "temp"); }) : []
      };
    });
    if (list.length) return list;
    // 旧载荷没有 projectOwners.workspaces：从 campaign.projectOwner / campaign.supervisor 派生（按工作区去重）。
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    var seen = Object.create(null);
    var derived = [];
    campaigns.forEach(function (campaign) {
      var projectOwner = campaignProjectOwnerOf(campaign);
      if (!projectOwner || (!projectOwner.sessionId && !projectOwner.name && !projectOwner.projectOwnerId)) return;
      var key = projectOwner.workspaceId || projectOwner.sessionId || projectOwner.projectOwnerId || projectOwner.name;
      if (seen[key]) return;
      seen[key] = true;
      derived.push({ workspaceId: projectOwner.workspaceId || null, workspacePath: null, mode: "derived", generation: null, epoch: null, primary: projectOwner, tempCandidates: [], ended: [] });
    });
    return derived;
  }

  function projectOwnerDisplayName(primary) {
    if (!primary) return "未登记";
    if (primary.name) return String(primary.name);
    var id = primary.sessionId || primary.projectOwnerId;
    return id ? String(id).slice(-8) : "未登记";
  }

  // 主项目负责人没有租约（0013 §6，2026-12-16 新语义）：在岗只看 state，不做任何到期倒计时/告警。
  // 旧载荷里遗留的 leaseUntil 字段一律忽略。
  function onDutyInfo(primary) {
    var state = String((primary && primary.state) || "active");
    if (state === "active") return { text: "在岗（无租约，直到 revoke / 替换 / 工作区删除）", warn: false };
    return { text: "不在岗（" + (PROJECT_OWNER_STATE_LABELS[state] || state) + "）", warn: true };
  }

  // 最近活动：纯展示（lastSeenAt 等时间戳），长时间没调工具不算缺席、不出告警。
  function lastSeenInfo(primary, workspaceId) {
    var at = asDate(primary && (primary.lastSeenAt || primary.lastProgressAt || primary.lastWakeAt));
    if (!at) {
      // 旧投影没有项目负责人心跳：退回该工作区任务的 heartbeatAt / lastEventAt（双认，展示口径）。
      var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
      campaigns.forEach(function (campaign) {
        if (workspaceId && campaign.workspaceId && campaign.workspaceId !== workspaceId) return;
        // 双认：campaign.projectOwner.lastSeenAt（新）→ campaign.heartbeatAt/lastEventAt/updatedAt（旧/列表扁平字段）。
        var candidate = asDate(
          (campaign.projectOwner && campaign.projectOwner.lastSeenAt) || campaign.lastSeenAt || campaign.heartbeatAt || campaign.lastEventAt || campaign.updatedAt
        );
        if (candidate && (!at || candidate.getTime() > at.getTime())) at = candidate;
      });
    }
    if (!at) return { text: "—", warn: false };
    return { text: timeAgo(at), warn: false };
  }

  function budgetInfo(primary) {
    var spent = primary ? primary.tokenSpent : undefined;
    var budget = primary ? primary.budget : undefined;
    if (spent === undefined && budget === undefined) return { text: "—", warn: false };
    var text = (spent === undefined ? "—" : fmtNum(spent)) + " / " + (budget === undefined || budget === null ? "未设" : fmtNum(budget));
    var ratio = budget ? num(spent) / num(budget) : 0;
    return { text: text, warn: ratio >= 0.8 };
  }

  function wakeMissesInfo(primary) {
    if (!primary || primary.wakeMisses === undefined || primary.wakeMisses === null) return { text: "—", warn: false };
    var value = num(primary.wakeMisses);
    return { text: fmtNum(value) + (value > 0 ? " 次未唤醒" : " 次"), warn: value > 0 };
  }

  // P0 通道：① 未回执 P0 汇报 ② escalated/frozen duty ③ p0.unacked / projectOwner.absent 类 duty。
  function p0Signal() {
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    var reports = 0;
    var firstReportCampaign = null;
    campaigns.forEach(function (campaign) {
      var count = typeof unackedP0Count === "function" ? unackedP0Count(campaign) : 0;
      if (count) {
        reports += count;
        if (!firstReportCampaign) firstReportCampaign = campaign;
      }
    });
    var escalated = 0;
    var frozen = 0;
    var p0Duties = 0;
    dutyItems().forEach(function (item) {
      if (dutyIsSystemResolved(item)) return;
      if (item.state === "escalated") escalated += 1;
      if (item.state === "frozen") frozen += 1;
      if (P0_DUTY_KINDS[item.kind] && item.state !== "acked") p0Duties += 1;
    });
    return { reports: reports, firstReportCampaign: firstReportCampaign, escalated: escalated, frozen: frozen, p0Duties: p0Duties, total: reports + escalated + frozen + p0Duties };
  }

  function p0Dot() {
    var signal = p0Signal();
    if (!signal.total) return null;
    var parts = [];
    if (signal.reports) parts.push("未回执 P0 " + fmtNum(signal.reports));
    if (signal.escalated) parts.push("升级 duty " + fmtNum(signal.escalated));
    if (signal.frozen) parts.push("冻结 " + fmtNum(signal.frozen));
    if (signal.p0Duties) parts.push("P0 duty " + fmtNum(signal.p0Duties));
    var dot = h("span", "ac-p0-dot", "P0");
    dot.setAttribute("data-field", "p0-dot");
    dot.setAttribute("data-p0-total", String(signal.total));
    dot.title = "P0 通道：" + parts.join("；") + "。简单汇报只需查看、不阻塞；需要拍板的才进「待决策」。";
    dot.style.cursor = "pointer";
    if (signal.firstReportCampaign && signal.firstReportCampaign.id) {
      (function (id) { dot.addEventListener("click", function () { openDetail(id); }); })(signal.firstReportCampaign.id);
    } else {
      dot.addEventListener("click", function () { navigate("#/decisions"); });
    }
    return dot;
  }

  function projectOwnerField(label, key, info) {
    var field = h("span", "ac-project-owner-field" + (info && info.warn ? " ac-project-owner-field-warn" : ""));
    field.setAttribute("data-field", "project-owner-" + key);
    if (info && info.warn) field.setAttribute("data-warn", "1");
    field.appendChild(h("span", "ac-project-owner-field-label", label));
    field.appendChild(h("span", "ac-project-owner-field-value", info && typeof info === "object" ? String(info.text) : String(info)));
    return field;
  }

  // 0015（W60）/ W63：占用是服务端瞬态投影，纯展示、不告警；只有真实 busy/idle 数据才渲染，缺失/unknown/unavailable 整行不渲染，也不裸显「未知」。
  function orgOccupancyAvailable(view) {
    return !!(view && view.available === true && (view.state === "busy" || view.state === "idle") && view.text);
  }
  function renderProjectOwnerOccupancyLine(occupancy, scope, cls) {
    var view = pmOccupancyView(occupancy);
    if (!orgOccupancyAvailable(view)) return null;
    var row = h("span", cls, view.text);
    row.setAttribute("data-field", "project-owner-occupancy");
    row.setAttribute("data-occupancy-scope", scope);
    row.setAttribute("data-occupancy-state", view.state);
    return row;
  }

  // W59：名册条目的确认键（同一条已结束项目负责人唯一）。
  function projectOwnerRemoveKey(workspaceId, entry) {
    return String(workspaceId || "") + "|" + String((entry && entry.role) || "primary") + "|" + String((entry && (entry.projectOwnerId || entry.sessionId)) || "");
  }

  /** 已结束但仍留在名册里的条目（primary 非 active / temp 非 active 或已到期）：可删，删的是名册记录本身。 */
  function renderEndedProjectOwnerRow(workspaceId, entry) {
    var row = h("div", "ac-project-owner-ended");
    row.setAttribute("data-field", "project-owner-ended-row");
    row.setAttribute("data-role", String(entry.role || "primary"));
    if (entry.projectOwnerId) row.setAttribute("data-project-owner-id", String(entry.projectOwnerId));
    if (entry.sessionId) row.setAttribute("data-session-id", String(entry.sessionId));
    row.appendChild(h("span", null, (entry.role === "temp" ? "临时项目负责人 " : "主项目负责人 ") + projectOwnerDisplayName(entry)));
    var st = String(entry.state || "");
    var label = PROJECT_OWNER_STATE_LABELS[st] || st || "已结束";
    if (st === "active") label = "已到期"; // temp: state 仍 active 但 expiresAt 已过
    row.appendChild(badge(label, "warn"));
    if (entry.role === "temp" && entry.expiresAt) row.appendChild(h("span", "ac-inline-note", "到期 " + dateTimeText(entry.expiresAt)));
    row.appendChild(h("span", "ac-inline-note", "已结束，不在岗"));
    var key = projectOwnerRemoveKey(workspaceId, entry);
    var actions = h("div", "ac-project-owner-ended-actions");
    var busy = dock.projectOwnerBusy === key;
    var delBtn = btn(busy ? "处理中…" : "删除", "ac-btn-sm", function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      requestProjectOwnerRemove(workspaceId, entry);
    });
    delBtn.setAttribute("data-field", "project-owner-remove");
    delBtn.title = "从项目负责人名册永久移除这条已结束记录；不删 DSH 会话、任务与工作区";
    if (busy) delBtn.disabled = true;
    actions.appendChild(delBtn);
    row.appendChild(actions);
    if (dock.projectOwnerConfirm === key) {
      var confirm = h("div", "ac-archive-confirm");
      confirm.setAttribute("data-field", "project-owner-remove-confirm");
      confirm.style.flexBasis = "100%";
      confirm.appendChild(h("span", null, "从项目负责人名册永久移除这条已结束记录（落账本 project_owner.removed）；不删 DSH 会话、任务与工作区。"));
      (function () {
        var ok = btn(busy ? "处理中…" : "确认删除", "ac-btn-sm", function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          setProjectOwnerRemoved(workspaceId, entry);
        });
        ok.setAttribute("data-field", "project-owner-remove-confirm-ok");
        if (busy) ok.disabled = true;
        confirm.appendChild(ok);
      })();
      confirm.appendChild(btn("取消", "ac-btn-sm", function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        dock.projectOwnerConfirm = null;
        render();
      }));
      row.appendChild(confirm);
    }
    return row;
  }

  // W85：人类签字撤销在岗项目负责人的名册身份（primary 释放唯一槽位 / temp 撤销临时条目）。
  // 只走同源 POST /api/projectOwners/revoke；不删会话、任务、工作区，也不改已有 supervisor 绑定。
  function projectOwnerRevokeKey(workspaceId, role, entry) {
    return "revoke|" + String(workspaceId || "") + "|" + String(role || "primary") + "|" + String((entry && (entry.projectOwnerId || entry.sessionId)) || "");
  }

  function projectOwnerRevokeNextStepsText() {
    return "新项目负责人请在目标工作区的新会话里发起合法的 cluster_task action=plan/start（该工作区无 active primary 时自动认领 primary）。已有未终态任务的 supervisor 绑定不会自动转移；接手的在岗 primary 可在会话里用 cluster_user_action action=rebind_supervisor 逐单换绑，原面板/接口入口保留。";
  }

  function requestProjectOwnerRevoke(workspaceId, role, entry) {
    if (!workspaceId || !entry || dock.projectOwnerRevokeBusy) return;
    dock.projectOwnerRevokeConfirm = projectOwnerRevokeKey(workspaceId, role, entry);
    dock.projectOwnerRevokeReason = "";
    releaseFocus();
    doRender();
  }

  function setProjectOwnerRevoked(workspaceId, role, entry, generation) {
    if (!workspaceId || !entry || dock.projectOwnerRevokeBusy) return;
    var reason = String(dock.projectOwnerRevokeReason || "").trim();
    if (!reason) {
      notify("请先填写撤销原因（例如：已交清 HANDOVER，由新项目负责人接管）", "warn");
      return;
    }
    var body = { workspaceId: String(workspaceId), role: role === "temp" ? "temp" : "primary", reason: reason, confirm: true };
    if (entry.projectOwnerId) body.projectOwnerId = String(entry.projectOwnerId);
    if (entry.sessionId) body.sessionId = String(entry.sessionId);
    if (!body.projectOwnerId && !body.sessionId) {
      notify("这条名册记录缺少 projectOwnerId/sessionId，无法定位", "warn");
      return;
    }
    if (typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0) body.expectedGeneration = generation;
    var key = projectOwnerRevokeKey(workspaceId, role, entry);
    dock.projectOwnerRevokeBusy = key;
    dock.projectOwnerRevokeConfirm = null;
    releaseFocus();
    render();
    api("/api/projectOwners/revoke", { method: "POST", body: body }).then(function (data) {
      dock.projectOwnerRevokeBusy = null;
      if (!data || data.ok !== true) {
        notify((data && (data.error || data.code)) || "撤销项目负责人名册身份失败", "warn");
        reloadCurrentDock({ fresh: true });
        return;
      }
      if (dock.list && data.projectOwners && typeof data.projectOwners === "object") dock.list.projectOwners = data.projectOwners;
      // 工作台详情打开时只轻量回读工作台+该详情，绝不回退 /api/state 全量。
      if (dock.list && dock.list.lean === true && dock.route && dock.route.name === "projects") {
        refreshWorkbench({ quiet: true, fresh: true });
      }
      dock.projectOwnerRevokeReason = "";
      if (data.ledgerRecorded === false) {
        notify("项目负责人名册身份已撤销并落盘，但账本 project_owner.revoked 未写入" + (data.ledgerError ? "（" + data.ledgerError + "）" : "") + "；请人工核查/补记。被撤销会话已写入名册墓碑，在本工作区永久不能再认领 primary/temp（重启后仍有效）；它未被删除或停用，其它工具执行权不在本入口强制拦截，请先交清 HANDOVER 并停止旧会话。" + projectOwnerRevokeNextStepsText(), "warn");
        return;
      }
      notify("已撤销该在岗项目负责人的名册身份（账本已记 project_owner.revoked；DSH 会话、任务与工作区未动，但旧会话在本工作区永久不能再认领 primary/temp，重启后仍有效；它未被删除或停用，其它工具执行权不在本入口强制拦截，请先交清 HANDOVER 并停止旧会话）。" + projectOwnerRevokeNextStepsText(), "ok");
    }).catch(function (error) {
      dock.projectOwnerRevokeBusy = null;
      notify("撤销项目负责人名册身份失败：" + errorMessage(error) + "（已从服务端重新拉取状态）", "warn");
      reloadCurrentDock({ fresh: true });
    });
  }

  /** 在岗名册管理块：既挂在普通项目负责人详情页，也挂在旧「项目负责人名册」卡里（同一交互）。 */
  function renderProjectOwnerRosterManagement(workspace) {
    if (!workspace || !workspace.workspaceId) return null;
    var wsId = String(workspace.workspaceId);
    var rows = [];
    var primary = workspace.primary;
    if (primary && primary.sessionId && String(primary.state || "active") === "active") rows.push({ role: "primary", entry: primary });
    (Array.isArray(workspace.tempCandidates) ? workspace.tempCandidates : []).forEach(function (temp) {
      if (temp && temp.sessionId) rows.push({ role: "temp", entry: temp });
    });
    if (!rows.length) return null;
    var section = h("section", "ac-project-owner-revoke");
    section.setAttribute("data-field", "project-owner-roster-management");
    section.appendChild(h("div", "ac-project-owner-name", "项目负责人名册身份管理（只释放项目负责人名册身份）"));
    section.appendChild(h("div", "ac-inline-note",
      "请先交清 HANDOVER 并停止旧会话。这里只释放项目负责人名册身份，不删除 DSH 会话、任务或工作区；被撤销的会话会在本工作区永久被拒绝再次认领 primary/temp（重启后仍有效），但不等于停用或删除，其它工具执行权不在本入口强制拦截。" + projectOwnerRevokeNextStepsText()));
    rows.forEach(function (rowInfo) {
      var role = rowInfo.role;
      var entry = rowInfo.entry;
      var row = h("div", "ac-project-owner-revoke-row");
      row.setAttribute("data-field", "project-owner-revoke-row");
      row.setAttribute("data-role", role);
      var label = role === "primary" ? "主项目负责人" : "临时项目负责人";
      row.appendChild(h("span", null, label + " · " + projectOwnerDisplayName(entry)));
      if (role === "temp" && entry.expiresAt) row.appendChild(h("span", "ac-inline-note", "到期 " + dateTimeText(entry.expiresAt)));
      var key = projectOwnerRevokeKey(wsId, role, entry);
      var busy = dock.projectOwnerRevokeBusy === key;
      var open = dock.projectOwnerRevokeConfirm === key;
      var action = btn(busy ? "处理中…" : (role === "primary" ? "撤销 / 更任旧项目负责人" : "撤销临时项目负责人"), "ac-btn-sm ac-btn-danger", function (event) {
        if (event && event.stopPropagation) event.stopPropagation();
        requestProjectOwnerRevoke(wsId, role, entry);
      });
      action.setAttribute("data-field", "project-owner-revoke");
      action.setAttribute("data-role", role);
      action.title = "先交清 HANDOVER；只释放项目负责人名册身份，不删除会话/任务；新项目负责人请在目标工作区的新会话里发起合法的 cluster_task action=plan/start（无 active primary 时自动认领 primary）";
      if (busy) action.disabled = true;
      row.appendChild(action);
      if (open) {
        var confirm = h("div", "ac-project-owner-revoke-confirm");
        confirm.setAttribute("data-field", "project-owner-revoke-confirm");
        confirm.appendChild(h("span", "ac-project-owner-revoke-confirm-text",
          "只释放项目负责人名册身份，不删除会话/任务；请先交清 HANDOVER 并停止旧会话；被撤销会话在本工作区永久不能再认领 primary/temp（重启后仍有效），但不等于停用或删除，其它工具执行权不在本入口强制拦截。" + projectOwnerRevokeNextStepsText()));
        var input = h("input", "ac-input");
        input.type = "text";
        input.placeholder = "撤销原因（必填），例如：已交清 HANDOVER，由新项目负责人接管";
        input.value = String(dock.projectOwnerRevokeReason || "");
        input.setAttribute("data-field", "project-owner-revoke-reason");
        input.setAttribute("aria-label", "撤销原因");
        input.addEventListener("input", function () { dock.projectOwnerRevokeReason = input.value; });
        confirm.appendChild(input);
        var ok = btn(busy ? "处理中…" : "确认撤销名册身份", "ac-btn-sm ac-btn-danger", function (event) {
          if (event && event.stopPropagation) event.stopPropagation();
          setProjectOwnerRevoked(wsId, role, entry, workspace.generation);
        });
        ok.setAttribute("data-field", "project-owner-revoke-confirm-ok");
        ok.setAttribute("data-role", role);
        ok.disabled = busy;
        confirm.appendChild(ok);
        var cancel = btn("取消", "ac-btn-sm ac-btn-quiet", function (event) {
          if (event && event.stopPropagation) event.stopPropagation();
          dock.projectOwnerRevokeConfirm = null;
          dock.projectOwnerRevokeReason = "";
          render();
        });
        cancel.setAttribute("data-field", "project-owner-revoke-cancel");
        confirm.appendChild(cancel);
        row.appendChild(confirm);
      }
      section.appendChild(row);
    });
    return section;
  }

  function projectOwnerRosterWorkspace(rawProjectOwners, workspaceId) {
    if (!rawProjectOwners || !workspaceId) return null;
    var list = Array.isArray(rawProjectOwners.workspaces) ? rawProjectOwners.workspaces : [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && String(list[i].workspaceId) === String(workspaceId)) return list[i];
    }
    return null;
  }

  function renderProjectOwnerCard(workspace) {
    var primary = workspace.primary || null;
    var card = h("div", "ac-project-owner-card");
    card.setAttribute("data-field", "project-owner-card");
    if (workspace.workspaceId) card.setAttribute("data-workspace", String(workspace.workspaceId));
    var head = h("div", "ac-project-owner-head");
    var title = h("div", "ac-project-owner-title");
    if (primary) {
      title.appendChild(h("span", "ac-project-owner-name", "项目负责人 " + projectOwnerDisplayName(primary)));
      var role = primary.role === "temp" ? "temp" : "primary";
      title.appendChild(badge(PROJECT_OWNER_ROLE_LABELS[role], role === "temp" ? "warn" : "ok"));
      var state = String(primary.state || "active");
      title.appendChild(badge(PROJECT_OWNER_STATE_LABELS[state] || state, state === "active" ? "ok" : (state === "absent" ? "bad" : "warn")));
    } else {
      title.appendChild(h("span", "ac-project-owner-name", "项目负责人未登记"));
      title.appendChild(badge("缺位", "bad"));
    }
    head.appendChild(title);
    var actions = h("div", "ac-zone-actions");
    if (primary && primary.sessionId) {
      (function (sessionId) {
        actions.appendChild(btn("打开项目负责人会话", "ac-btn-sm", function () { jumpToSession(sessionId); }));
      })(primary.sessionId);
    }
    if (actions.childNodes.length) head.appendChild(actions);
    card.appendChild(head);
    // W59：活着的 primary 不提供删除；给一句人话原因（只有已结束条目在下方 ended 区可删）。
    if (primary && String(primary.state || "active") === "active") {
      var liveNote = h("div", "ac-inline-note", "在岗项目负责人不在下方已结束列表删除；如需下线/更任，请用下方「项目负责人名册身份管理」撤销（二次确认、必填原因），撤销后才可重新认领；不再 active 后才出现在下方可删列表。");
      liveNote.setAttribute("data-field", "project-owner-live-note");
      card.appendChild(liveNote);
    }
    var meta = h("div", "ac-project-owner-meta");
    meta.appendChild(h("span", null, "工作区 " + (workspace.workspaceId ? shortId(workspace.workspaceId) : "未登记")));
    if (workspace.workspacePath) meta.appendChild(h("span", null, "路径 " + shortPath(workspace.workspacePath)));
    if (workspace.mode) meta.appendChild(h("span", null, "路由 " + String(workspace.mode)));
    if (workspace.generation !== undefined && workspace.generation !== null) meta.appendChild(h("span", null, "第 " + fmtNum(workspace.generation) + " 代"));
    if (workspace.epoch !== undefined && workspace.epoch !== null) meta.appendChild(h("span", null, "epoch " + fmtNum(workspace.epoch)));
    card.appendChild(meta);
    if (primary) {
      var fields = h("div", "ac-project-owner-fields");
      fields.appendChild(projectOwnerField("在岗", "onduty", onDutyInfo(primary)));
      fields.appendChild(projectOwnerField("最近活动", "last-seen", lastSeenInfo(primary, workspace.workspaceId)));
      fields.appendChild(projectOwnerField("wakeMisses", "wake-misses", wakeMissesInfo(primary)));
      fields.appendChild(projectOwnerField("预算", "budget", budgetInfo(primary)));
      card.appendChild(fields);
      // 0015（W60）：「在岗」字段区之后增加一行占用；旧服务端无 occupancy → 整行不渲染。
      appendIf(card, renderProjectOwnerOccupancyLine(primary.occupancy, "primary", "ac-project-owner-occupancy"));
    }
    appendIf(card, renderProjectOwnerRosterManagement(workspace));
    var temps = Array.isArray(workspace.tempCandidates) ? workspace.tempCandidates : [];
    if (temps.length) {
      var tempWrap = h("div", "ac-project-owner-temps");
      tempWrap.setAttribute("data-field", "project-owner-temps");
      temps.slice(0, 4).forEach(function (temp) {
        if (!temp) return;
        var row = h("div", "ac-project-owner-temp");
        row.appendChild(h("span", null, "临时项目负责人 " + (temp.name ? String(temp.name) : (temp.sessionId ? String(temp.sessionId).slice(-8) : "未命名"))));
        row.appendChild(h("span", null, "到期 " + (temp.expiresAt ? dateTimeText(temp.expiresAt) : "—")));
        if (temp.scope) row.appendChild(h("span", null, "范围 " + String(temp.scope).slice(0, 48)));
        // 0015（W60）：临时项目负责人同样展示占用；缺失不渲染。
        appendIf(row, renderProjectOwnerOccupancyLine(temp.occupancy, "temp", "ac-project-owner-temp-occupancy"));
        tempWrap.appendChild(row);
      });
      if (temps.length > 4) tempWrap.appendChild(h("div", "ac-inline-note", "另有 " + (temps.length - 4) + " 个临时项目负责人未展示"));
      card.appendChild(tempWrap);
    }
    // W59：已结束但仍留在名册里的条目（ended 只由服务端投影给出；旧服务端没有该字段 → 不显示可删行）。
    var ended = Array.isArray(workspace.ended) ? workspace.ended : [];
    if (ended.length) {
      var endedWrap = h("div", "ac-project-owner-ended-wrap");
      endedWrap.setAttribute("data-field", "project-owner-ended");
      endedWrap.appendChild(h("div", "ac-project-owner-ended-title", "已结束、仍留在名册里的项目负责人（" + ended.length + "）· 可删除"));
      ended.forEach(function (entry) { endedWrap.appendChild(renderEndedProjectOwnerRow(workspace.workspaceId, entry)); });
      card.appendChild(endedWrap);
    }
    return card;
  }

  function renderProjectOwnerSection() {
    var workspaces = projectOwnerWorkspaces();
    if (!workspaces.length) return null;
    var wrap = h("div", "ac-project-owner-section");
    wrap.setAttribute("data-field", "project-owner-section");
    var actions = [];
    var dot = p0Dot();
    if (dot) actions.push(dot);
    wrap.appendChild(zoneHead("项目负责人名册", "同工作区只有一个主项目负责人；主项目负责人认领后一直在岗（无租约、不需心跳），直到被 revoke/替换；临时项目负责人按任务创建、到期失效但不晋升。在岗/最近活动/wakeMisses/预算由引擎投影，面板只读。", actions));
    workspaces.slice(0, 8).forEach(function (workspace) { appendIf(wrap, renderProjectOwnerCard(workspace)); });
    if (workspaces.length > 8) wrap.appendChild(h("div", "ac-inline-note", "另有 " + (workspaces.length - 8) + " 个工作区未展示"));
    return wrap;
  }

  function renderDutyRow(item) {
    var systemResolved = dutyIsSystemResolved(item);
    var escalated = !systemResolved && (item.state === "escalated" || item.state === "frozen");
    var row = h("div", "ac-duty-row" + (escalated ? " is-escalated" : ""));
    row.setAttribute("data-field", "duty-row");
    row.setAttribute("data-kind", item.kind);
    row.setAttribute("data-state", item.state);
    if (systemResolved) row.setAttribute("data-resolved", "true");
    if (item.campaignId) row.setAttribute("data-campaign", item.campaignId);
    row.appendChild(h("span", "ac-duty-kind", dutyKindLabel(item.kind)));
    row.appendChild(badge(dutyStateLabel(item.state), dutyTone(item)));
    if (systemResolved) {
      var solvedBadge = badge(dutyResolvedLabel(item), "ok");
      solvedBadge.setAttribute("data-field", "duty-resolved");
      row.appendChild(solvedBadge);
    }
    row.appendChild(h("span", "ac-duty-meta", systemResolved
      ? "已闭环" + (item.resolvedBy ? " · " + String(item.resolvedBy) : "") + (item.resolvedAt ? " · " + timeAgo(item.resolvedAt) : "")
      : "第 " + fmtNum(item.attempts) + " 次 · " + dutyAckText(item)));
    if (item.campaignId) {
      row.appendChild(h("span", "ac-duty-meta", "任务 " + shortId(item.campaignId)));
      if (campaignInList(item.campaignId)) {
        row.title = "查看该任务详情";
        row.style.cursor = "pointer";
        (function (id) { row.addEventListener("click", function () { openDetail(id); }); })(item.campaignId);
      }
    }
    if (item.workspaceId) row.appendChild(h("span", "ac-duty-meta", "工作区 " + shortId(item.workspaceId)));
    if (escalated) row.appendChild(badge("已升级 · 冻结待人类", "bad"));
    if (systemResolved && item.resolvedReason) row.appendChild(h("span", "ac-duty-meta", String(item.resolvedReason)));
    return row;
  }

  function renderDutySection() {
    var items = dutyItems();
    var dot = p0Dot();
    if (!items.length && !dot) return null;
    var wrap = h("div", "ac-duty-section");
    wrap.setAttribute("data-field", "duty-section");
    var head = h("div", "ac-duty-head");
    var toggle = btn((dock.dutyOpen ? "▾ " : "▸ ") + "持久 duty（" + fmtNum(items.length) + "）", "ac-btn-sm ac-duty-toggle", function () {
      dock.dutyOpen = !dock.dutyOpen;
      saveViewState();
      render();
    });
    toggle.setAttribute("data-field", "duty-toggle");
    head.appendChild(toggle);
    if (dot) head.appendChild(dot);
    var escalated = 0;
    var solvedCount = 0;
    items.forEach(function (item) {
      if (dutyIsSystemResolved(item)) { solvedCount += 1; return; }
      if (item.state === "escalated") escalated += 1;
    });
    if (escalated) head.appendChild(badge("升级 " + fmtNum(escalated), "bad"));
    if (solvedCount) head.appendChild(badge("系统已闭环 " + fmtNum(solvedCount), "ok"));
    head.appendChild(h("span", "ac-duty-summary", dutySummaryText(items)));
    wrap.appendChild(head);
    if (!dock.dutyOpen) {
      wrap.appendChild(h("div", "ac-duty-note", "默认折叠：duty 是持久队列（open → sent → acked，未回执按 5/15/45 分钟退避）；升级项走 P0 红点，展开看 kind / 状态 / attempts / ack 截止。"));
      return wrap;
    }
    items.slice(0, 20).forEach(function (item) { appendIf(wrap, renderDutyRow(item)); });
    if (items.length > 20) wrap.appendChild(h("div", "ac-inline-note", "只显示前 20 条，共 " + fmtNum(items.length) + " 条"));
    if (!items.length) wrap.appendChild(h("div", "ac-duty-note", "当前没有活动 duty。"));
    return wrap;
  }

  function renderDeliveredRow(campaign) {
    var delivery = campaignDelivery(campaign);
    var row = h("div", "ac-delivered-row");
    row.setAttribute("data-field", "delivered-row");
    row.setAttribute("data-campaign", campaign.id || "");
    row.appendChild(h("div", "ac-delivered-title", String(campaign.objective || "未命名任务").slice(0, 140)));
    var meta = h("div", "ac-delivered-meta");
    var chip = badge("交付：" + delivery.label, delivery.state === "delivered" ? "warn" : (delivery.state === "accepted" ? "ok" : "mute"));
    chip.className += " ac-delivery-chip";
    chip.setAttribute("data-delivery-state", delivery.state);
    meta.appendChild(chip);
    if (delivery.deliveredAt) meta.appendChild(h("span", null, "交付于 " + timeAgo(delivery.deliveredAt)));
    if (delivery.evidenceHash) meta.appendChild(h("span", null, "证据 " + String(delivery.evidenceHash).slice(0, 12)));
    if (delivery.acceptanceOwner) meta.appendChild(h("span", null, "验收人 " + String(delivery.acceptanceOwner).slice(0, 40)));
    meta.appendChild(h("span", null, "单位 " + fmtUnits(campaign.units)));
    row.appendChild(meta);
    var actions = h("div", "ac-zone-actions");
    (function (id) {
      if (!id) return;
      actions.appendChild(btn("查看证据", "ac-btn-sm", function () { openDetail(id); }));
    })(campaign.id);
    var projectOwner = campaignProjectOwnerOf(campaign);
    if (projectOwner && projectOwner.sessionId) {
      (function (sessionId) {
        actions.appendChild(btn("回项目负责人会话", "ac-btn-sm", function () { jumpToSession(sessionId); }));
      })(projectOwner.sessionId);
    }
    if (actions.childNodes.length) row.appendChild(actions);
    row.appendChild(h("div", "ac-duty-note", "待验收只冻结调度、保留证据；验收签字走人类入口（面板不代签、agent 代签一律 403）。"));
    return row;
  }

  function renderDeliveredSection() {
    var campaigns = deliveredCampaigns();
    if (!campaigns.length) return null;
    var wrap = h("div", "ac-project-owner-section");
    wrap.setAttribute("data-field", "delivered-section");
    wrap.appendChild(zoneHead("待验收交付", "项目负责人宣布交付后停止调度、保留证据；未验收不等于完成（delivered 不是终态）。", []));
    campaigns.slice(0, 8).forEach(function (campaign) { appendIf(wrap, renderDeliveredRow(campaign)); });
    if (campaigns.length > 8) wrap.appendChild(h("div", "ac-inline-note", "另有 " + (campaigns.length - 8) + " 个待验收任务未展示"));
    return wrap;
  }

  // ---------- 项目负责人组织区（人类管理视图） ----------
  function supervisorGroupStatus(group) {
    if (group.pending + group.openQuestions > 0) return "待决策";
    if (group.statuses.blocked) return "受阻";
    if (group.statuses.running || group.statuses.listening) return "运行中";
    if (group.statuses["awaiting-human"]) return "等待人类";
    var values = Object.keys(group.statuses);
    if (values.length && values.every(function (status) { return status === "completed" || status === "cancelled"; })) return "已结束";
    return "规划中";
  }

  function supervisorGroupTone(group) {
    if (group.pending + group.openQuestions > 0) return "warn";
    if (group.statuses.blocked) return "bad";
    if (group.statuses.running || group.statuses.listening) return "ok";
    if (group.statuses["awaiting-human"]) return "warn";
    if (supervisorGroupStatus(group) === "已结束") return "mute";
    return "mute";
  }

  function renderSupervisorCard(group) {
    var archived = supervisorIsArchived(group.key);
    var card = h("div", "ac-supervisor-card" + (archived ? " is-archived" : ""));
    card.setAttribute("data-supervisor", group.key);
    var head = h("div", "ac-supervisor-head");
    var title = h("div", "ac-supervisor-title");
    title.appendChild(h("span", "ac-supervisor-name", group.key === "__unbound__" ? "未绑定项目负责人" : "项目负责人 " + supervisorShortText(group.sample)));
    title.appendChild(badge(supervisorGroupStatus(group), supervisorGroupTone(group)));
    if (archived) title.appendChild(badge("已归档", "mute"));
    head.appendChild(title);

    var actions = h("div", "ac-zone-actions");
    var supervisor = group.campaigns.length ? campaignSupervisor(group.campaigns[0]) : null;
    if (supervisor && supervisor.sessionId) {
      actions.appendChild(btn("打开项目负责人会话", "ac-btn-sm", function () { jumpToSession(supervisor.sessionId); }));
    }
    var pending = group.pending + group.openQuestions;
    if (pending > 0) {
      actions.appendChild(btn("待决策 " + fmtNum(pending), "ac-btn-sm", function () {
        dock.supervisorFilter = group.key;
        dock.attention.loadedAt = null;
        dock.attention.items = [];
        navigate("#/decisions");
        loadAttention({ force: true });
      }));
    }
    actions.appendChild(btn(dock.orgOpen[group.key] ? "收起执行证据" : "执行证据", "ac-btn-sm", function () {
      dock.orgOpen[group.key] = !dock.orgOpen[group.key];
      render();
    }));
    var archiveButton = btn(dock.archiveBusy === group.key ? "归档中…" : (archived ? "取消归档" : "归档"), "ac-btn-sm", function () {
      requestArchiveToggle(group.key, !archived);
    });
    archiveButton.setAttribute("data-field", "archive-supervisor");
    archiveButton.setAttribute("data-supervisor", group.key);
    if (dock.archiveBusy === group.key) archiveButton.disabled = true;
    actions.appendChild(archiveButton);
    head.appendChild(actions);
    card.appendChild(head);

    if (dock.archiveConfirm === group.key) {
      var confirm = h("div", "ac-archive-confirm");
      confirm.setAttribute("data-field", "archive-confirm");
      confirm.appendChild(h("span", null, archived
        ? "取消归档后，这位项目负责人会在默认视图重新出现。"
        : "归档只隐藏这位项目负责人，不删除任务/账本/会话；可在「只看已归档」里恢复。"));
      confirm.appendChild(btn(archived ? "确认取消归档" : "确认归档", "ac-btn-sm", function () {
        setSupervisorArchived(group.key, !archived);
      }));
      confirm.appendChild(btn("取消", "ac-btn-sm", function () {
        dock.archiveConfirm = null;
        render();
      }));
      card.appendChild(confirm);
    }

    var meta = h("div", "ac-supervisor-meta");
    // W63：旧排障卡也拆开在办/已结束；「任务 N」是执行证据总量，不再与在办口径混写。
    var activeInGroup = group.campaigns.filter(function (campaign) { return !campaignIsTerminal(campaign); }).length;
    var endedInGroup = group.campaigns.length - activeInGroup;
    meta.appendChild(h("span", null, "在办 " + fmtNum(activeInGroup) + " · 已结束 " + fmtNum(endedInGroup)));
    meta.appendChild(h("span", null, "待决策 " + fmtNum(pending)));
    meta.appendChild(h("span", null, "最近 " + (group.updatedAt ? timeAgo(group.updatedAt) : "—")));
    // W63：旧排障卡不裸露原始会话标识；只有已经是可读名称（非 session-…）时才显示 agent 文本。
    if (supervisor && supervisor.agent && !/^session-/i.test(String(supervisor.agent))) meta.appendChild(h("span", null, "agent " + supervisor.agent));
    if (archived) {
      var entry = supervisorArchiveTable()[group.key] || {};
      var at = asDate(entry.archivedAt);
      meta.appendChild(h("span", null, "归档于 " + (at ? timeAgo(at.getTime()) : "—")));
    }
    var failedReports = 0;
    var observedShadow = 0;
    group.campaigns.forEach(function (campaign) {
      failedReports += campaignReportCounts(campaign).failed;
      observedShadow += observedSubagentCount(campaign);
    });
    if (failedReports > 0) meta.appendChild(badge("汇报失败 " + fmtNum(failedReports), "danger"));
    if (observedShadow > 0) meta.appendChild(h("span", null, "影子 " + fmtNum(observedShadow)));
    card.appendChild(meta);

    var objectives = [];
    group.campaigns.forEach(function (campaign) {
      var text = String(campaign.objective || "").trim();
      if (text && objectives.indexOf(text) < 0) objectives.push(text);
    });
    if (objectives.length) {
      var objectiveList = h("div", "ac-supervisor-objectives");
      objectives.slice(0, 3).forEach(function (text) {
        objectiveList.appendChild(h("div", "ac-supervisor-objective", text.length > 120 ? text.slice(0, 120) + "…" : text));
      });
      card.appendChild(objectiveList);
    }

    if (dock.orgOpen[group.key]) {
      var evidence = h("div", "ac-evidence");
      evidence.appendChild(h("div", "ac-evidence-title", "执行证据（任务 / 节点 / 账本，只读）"));
      group.campaigns.forEach(function (campaign) { appendIf(evidence, renderCampaignCard(campaign)); });
      card.appendChild(evidence);
    }
    return card;
  }

  // W61 保留的旧 W59/W60 全局视图（仅项目负责人详情的「技术细节」内使用）：统计 / 经营口径 / 集群总览 / 在岗名册 / 待验收 / 全局面板筛选 / 持久 duty / 旧项目负责人卡列表。
  // W63：renderEconomyBlock 只在 dock.advanced 分支中紧跟 renderStats 挂载（消费口径/只读投影不变）；默认详情与组织首页都不渲染。
  // 旧 renderOrgChart 已随 W62 删除（由新组织树取代）。
  function renderLegacyList(body) {
    var banner = errorBanner(dock.listError, function () { loadState({ force: true }); });
    if (banner) body.appendChild(banner);
    if (dock.list && dock.list.supervisorArchiveCorrupt) {
      body.appendChild(errorBanner("项目负责人归档表损坏，已按空表加载（任务/账本未受影响）；下一次归档会重写该文件。", null));
    }
    if (dock.list && dock.list.uiHiddenCorrupt === true) {
      body.appendChild(errorBanner("事业群隐藏表(ui-hidden.json)损坏：已按空表加载，归档隐藏暂不生效；任务、名册、账本未受影响。下一次归档会重写该文件。", null));
    }
    if (!dock.list && dock.listLoading) { body.appendChild(skeleton("加载项目负责人组织…")); return; }
    if (!dock.list) {
      body.appendChild(emptyState("还没有项目负责人数据", "拉取失败或路由前缀未注入；刷新页面或检查 /api/state。", [{ label: "重新加载", onClick: function () { loadState({ force: true }); } }]));
      return;
    }
    // 默认只留「项目负责人卡 + 筛选」；KPI/集群总览/项目负责人名册/待验收/持久 duty 是排障视角，
    // 统一收进「技术细节」，避免一眼看不懂（2026-12-16 人类委托人反馈）。
    if (dock.advanced) {
      appendIf(body, renderStats());
      // W63：全库累计的经营口径属于次级细账，只在项目负责人详情技术细节展开后出现；economy 缺失返回 null 不渲染。
      appendIf(body, renderEconomyBlock());
      appendIf(body, renderClusterOverview());
      appendIf(body, renderProjectOwnerSection());
      appendIf(body, renderDeliveredSection());
    }
    appendIf(body, renderListToolbar());
    if (dock.advanced) appendIf(body, renderDutySection());
    var groups = supervisorGroups(filteredCampaigns());
    if (!groups.length) {
      var actions = [];
      if (hasDisplayFilters()) actions.push({ label: "清空筛选", onClick: clearDisplayFilters });
      if ((dock.archiveFilter || "hide") === "hide" && archivedSupervisorCount() > 0) {
        actions.push({ label: "显示已归档", onClick: function () { dock.archiveFilter = "all"; saveViewState(); render(); } });
      }
      // P1-7：真的一个任务都没有时，说清任务从哪来；不要把它误报成「筛选没结果」。
      if (!(dock.list.campaigns || []).length && !hasActiveDisplayFilters()) {
        appendIf(body, renderCreateNote());
        return;
      }
      body.appendChild(emptyState(
        "当前筛选没有项目负责人",
        (dock.archiveFilter === "only" ? "「只看已归档」下没有匹配的项目负责人。" : "调整项目负责人/状态/归档筛选，或清空筛选后重试。"),
        actions
      ));
      return;
    }
    var wrap = h("div", "ac-supervisors");
    groups.forEach(function (group) { appendIf(wrap, renderSupervisorCard(group)); });
    body.appendChild(wrap);
    var archived = archivedSupervisorCount();
    body.appendChild(h("div", "ac-inline-note", "共 " + supervisorGroups(dock.list.campaigns || []).length + " 位项目负责人"
      + (archived ? "（已归档 " + archived + "）" : "")
      + " · 当前显示 " + groups.length + " 位 · " + (dock.list.campaigns || []).length + " 个任务只作为执行证据 · 全量 " + num(dock.list.total)));
  }

  // ---- W61 第二页：项目负责人详情（单项目负责人视角：切换器 + 头部 + 筛选 + 任务组织树 + 末端工作 + 离职记录 + 技术细节） ----
  // 选中项目负责人：dock.selectedProjectOwnerKey 合法则保留；否则默认第一个有归属任务的 active 项目负责人，全无任务则第一个。
  function orgRenderSwitcher(view, selected) {
    var projectOwners = view && Array.isArray(view.projectOwners) ? view.projectOwners : [];
    var bar = h("div", "ac-org-switcher");
    bar.setAttribute("data-field", "project-owner-switcher");
    bar.setAttribute("role", "tablist");
    bar.appendChild(h("span", "ac-org-muted", "切换项目负责人"));
    if (!projectOwners.length) {
      bar.appendChild(h("span", "ac-org-muted", "暂无在岗项目负责人"));
      return bar;
    }
    projectOwners.forEach(function (entry) {
      var key = entry && entry.key !== undefined && entry.key !== null ? String(entry.key) : "";
      var active = !!(selected && selected.key === entry.key);
      var taskCount = num(entry && entry.stats && entry.stats.total);
      var label = orgProjectOwnerName(entry) + " · " + fmtNum(taskCount) + " 任务";
      var chip = btn(label, "ac-org-switch-btn" + (active ? " is-active" : ""), function () {
        if (active) return;
        openProjectOwnerDetail(key);
      });
      chip.setAttribute("data-field", "project-owner-switch");
      chip.setAttribute("data-project-owner-key", key);
      chip.setAttribute("data-active", active ? "true" : "false");
      chip.setAttribute("data-task-count", String(taskCount));
      chip.setAttribute("role", "tab");
      chip.setAttribute("aria-selected", active ? "true" : "false");
      bar.appendChild(chip);
    });
    return bar;
  }

  function orgRenderDetailFilters(entry, stats, status, q) {
    var box = h("div", "ac-org-filters");
    box.setAttribute("data-field", "project-owner-detail-filters");
    var chips = h("div", "ac-org-chips");
    chips.setAttribute("data-field", "project-owner-filter-status");
    var endedTotal = Math.max(0, num(stats.total) - num(stats.open));
    // W63：注意力优先顺序——在办（默认）→ 已结束（聚合全部终态）→ 受阻 → 全部 → 历史细分（已完成/已取消）。
    var defs = [
      { status: "open", label: "在办", count: num(stats.open) },
      { status: "ended", label: "已结束", count: endedTotal },
      { status: "blocked", label: "受阻", count: num(stats.blocked) },
      { status: "all", label: "全部", count: num(stats.total) },
      { status: "completed", label: "已执行完", count: num(stats.completed) },
      { status: "cancelled", label: "已取消", count: num(stats.cancelled) }
    ];
    defs.forEach(function (def) {
      var active = status === def.status;
      var chip = btn(def.label + " " + fmtNum(def.count), "ac-org-filter-chip" + (active ? " is-active" : ""), function () {
        dock.projectOwnerFilterStatus = def.status;
        saveViewState();
        render();
      });
      chip.type = "button";
      chip.setAttribute("data-field", "project-owner-filter-status-btn");
      chip.setAttribute("data-status", def.status);
      chip.setAttribute("data-active", active ? "true" : "false");
      chip.setAttribute("aria-pressed", active ? "true" : "false");
      chips.appendChild(chip);
    });
    if (num(stats.other) > 0) {
      var other = h("span", "ac-org-muted ac-org-other-note", "其他终态 " + fmtNum(num(stats.other)) + "（失败/拒绝/已验收）");
      other.setAttribute("data-field", "project-owner-filter-other");
      chips.appendChild(other);
    }
    box.appendChild(chips);
    var search = h("input", "ac-org-search");
    search.type = "search";
    search.setAttribute("data-field", "project-owner-filter-q");
    search.setAttribute("placeholder", "搜索任务标题或 ID");
    search.setAttribute("aria-label", "搜索任务标题或 ID");
    search.value = q;
    function readValue(event) {
      if (event && event.target && typeof event.target.value === "string") return event.target.value;
      if (event && typeof event.value === "string") return event.value;
      return typeof search.value === "string" ? search.value : "";
    }
    // 输入期间只更新状态、不重绘（避免打断输入法/光标）；change/blur/Enter 才保存并重绘。
    search.addEventListener("input", function (event) {
      dock.projectOwnerFilterQ = readValue(event);
    });
    search.addEventListener("change", function (event) {
      dock.projectOwnerFilterQ = readValue(event);
      releaseFocus();
      saveViewState();
      render();
    });
    search.addEventListener("keydown", function (event) {
      var key = event && (event.key || event.keyCode);
      if (key === "Enter" || key === 13) {
        if (event.preventDefault) event.preventDefault();
        dock.projectOwnerFilterQ = readValue(event);
        releaseFocus();
        saveViewState();
        render();
      }
    });
    search.addEventListener("blur", function (event) {
      dock.projectOwnerFilterQ = readValue(event);
      saveViewState();
      // 延后重绘：让紧随 blur 的点击（筛选 chip / 清除）先落在原 DOM 上，避免吞掉点击。
      win.setTimeout(function () {
        if (dock.destroyed) return;
        if (dock.view !== "list") return;
        render();
      }, 0);
    });
    box.appendChild(search);
    var clear = btn("清除筛选", "ac-btn-sm ac-org-clear", function () {
      dock.projectOwnerFilterStatus = "open";
      dock.projectOwnerFilterQ = "";
      releaseFocus();
      saveViewState();
      render();
    });
    clear.setAttribute("data-field", "project-owner-filter-clear");
    box.appendChild(clear);
    return box;
  }

  function orgRenderDetailOrg(entry, filtered, stats, status) {
    var section = h("section", "ac-org-detail");
    section.setAttribute("data-field", "project-owner-org-detail");
    var root = h("div", "ac-org-detail-root");
    root.setAttribute("data-field", "project-owner-detail-root");
    root.appendChild(h("span", "ac-org-detail-root-dot"));
    root.appendChild(h("span", "ac-org-detail-root-name", orgProjectOwnerName(entry) + " · 任务组织"));
    root.appendChild(h("span", "ac-org-level-note", "显示 " + fmtNum(filtered.length) + " / " + fmtNum(num(stats.total)) + " 个任务"));
    section.appendChild(root);
    var tasksWrap = h("div", "ac-org-detail-tasks");
    if (!filtered.length) {
      var ownedTotal = Math.max(num(stats.total), entry && Array.isArray(entry.tasks) ? entry.tasks.length : 0);
      var none = h("div", "ac-org-empty-note", ownedTotal > 0 ? (status === "open" && num(stats.total) > 0 ? "当前无在办任务。已结束任务收在下方摘要里。" : "没有符合筛选的任务") : "该项目负责人名下暂无任务");
      none.setAttribute("data-field", "project-owner-detail-empty");
      tasksWrap.appendChild(none);
    } else if (status === "open") {
      var view = h("div", "ac-org-detail-subhead", "在办任务");
      view.setAttribute("data-field", "detail-open-heading");
      tasksWrap.appendChild(view);
      filtered.forEach(function (task) { tasksWrap.appendChild(orgRenderDetailTask(task)); });
    } else {
      var viewLabel = status === "ended" ? "已结束任务 · 仅摘要，点击展开节点" : status === "all" ? "全部任务 · 在办完整展示，已结束仅摘要" : "筛选结果 · 仅摘要";
      var view2 = h("div", "ac-org-detail-subhead", viewLabel);
      view2.setAttribute("data-field", "detail-list-heading");
      tasksWrap.appendChild(view2);
      filtered.forEach(function (task) { tasksWrap.appendChild(orgRenderDetailTask(task)); });
    }
    section.appendChild(tasksWrap);
    // 默认「在办」视图末尾只留一条安静的摘要入口，不把终态任务行/节点放进 DOM；点进去才切到「已结束」页签。
    var endedTotal = Math.max(0, num(stats.total) - num(stats.open));
    if (status === "open" && endedTotal > 0) {
      var bits = ["已执行完 " + fmtNum(num(stats.completed)), "已取消 " + fmtNum(num(stats.cancelled))];
      var otherEnded = Math.max(0, endedTotal - num(stats.completed) - num(stats.cancelled));
      if (otherEnded > 0) bits.push("其他终态 " + fmtNum(otherEnded));
      var endedEntry = btn("已结束 " + fmtNum(endedTotal) + " 条（" + bits.join(" · ") + "）· 查看已结束 →", "ac-org-ended-entry", function () {
        dock.projectOwnerFilterStatus = "ended";
        saveViewState();
        render();
      });
      endedEntry.setAttribute("data-field", "detail-ended-entry");
      endedEntry.setAttribute("data-ended-count", String(endedTotal));
      section.appendChild(endedEntry);
    }
    return section;
  }

  // W63：任务节点。非终态默认展开；终态默认收起且收起时只占一行摘要（任务名 · units/完成数 · 时间 · 验收结论 · 状态，无节点/长摘要/会话链接）。
  // 终态节点只在用户点击展开（dock.detailTaskOpen[id]===true）后按需加载；展开态跨重绘保持，不受轮询影响。
  function orgRenderDetailTask(task) {
    var id = task && task.id ? String(task.id) : "";
    if (!dock.detailTaskOpen || typeof dock.detailTaskOpen !== "object") dock.detailTaskOpen = Object.create(null);
    var terminal = orgTaskIsTerminal(task);
    var hasOverride = Object.prototype.hasOwnProperty.call(dock.detailTaskOpen, id);
    var expanded = hasOverride ? !!dock.detailTaskOpen[id] : !terminal;
    var card = h("div", "ac-org-detail-task" + (terminal ? " is-ended" : " is-open"));
    card.setAttribute("data-field", "detail-task");
    card.setAttribute("data-campaign-id", id);
    card.setAttribute("data-expanded", expanded ? "true" : "false");
    card.setAttribute("data-terminal", terminal ? "true" : "false");
    card.setAttribute("data-task-status", String(task && task.status || "unknown"));
    var head = h("div", "ac-org-detail-task-head");
    var toggle = h("button", "ac-org-detail-task-toggle");
    toggle.type = "button";
    toggle.setAttribute("data-field", "detail-task-toggle");
    toggle.setAttribute("data-campaign-id", id);
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    toggle.appendChild(h("span", "ac-org-caret", expanded ? "▾" : "▸"));
    var title = orgTaskTitle(task);
    var titleSpan = h("span", "ac-org-detail-task-title", orgClip(title, terminal && !expanded ? 64 : 100));
    toggle.appendChild(titleSpan);
    var unitsText = task && typeof task.units === "string" ? task.units.trim() : "";
    var when = task && (task.updatedAt || task.endedAt || task.createdAt);
    var verdict = acceptanceText(task && task.acceptance);
    var hasVerdict = verdict && verdict !== "—";
    var rawTask = findCampaignById(id) || task;
    if (terminal) {
      if (unitsText && unitsText !== "0/0") toggle.appendChild(h("span", "ac-org-ended-meta", "units " + unitsText));
      if (when) toggle.appendChild(h("span", "ac-org-ended-meta", timeAgo(when) || dateTimeText(when)));
      if (hasVerdict) toggle.appendChild(h("span", "ac-org-ended-meta ac-org-ended-verdict", "验收 " + orgClip(verdict, 18)));
    }
    // W63：收起的终态行只留标题/units/短暂时间/状态，完整时间与验收结论放悬浮提示，窄屏也不挤成两行。
    var toggleTip = [title];
    if (terminal) {
      if (unitsText && unitsText !== "0/0") toggleTip.push("units " + unitsText);
      if (when) toggleTip.push(dateTimeText(when) || String(when));
      if (hasVerdict) toggleTip.push("验收 " + verdict);
    }
    toggle.title = toggleTip.filter(Boolean).join(" · ");
    toggle.addEventListener("click", function () {
      dock.detailTaskOpen[id] = !expanded;
      if (!expanded && terminal) orgEnsureNodes([task]);
      render();
    });
    head.appendChild(toggle);
    var statusKey = String(task && task.status || "unknown").toLowerCase();
    var statusBadge = badge(statusLabel(statusKey), terminal ? "mute" : campaignTone(statusKey));
    statusBadge.setAttribute("data-field", "detail-task-status");
    head.appendChild(statusBadge);
    appendIf(head, campaignArchivedBadge(rawTask, "detail-task-archived"));
    appendIf(head, acceptanceBadgeFor(rawTask, "detail-task-acceptance"));
    var open = btn("打开 →", "ac-btn-sm ac-org-detail-open", function () { openDetail(id); });
    open.setAttribute("data-field", "detail-task-open");
    open.setAttribute("data-campaign-id", id);
    head.appendChild(open);
    card.appendChild(head);
    if (!terminal) {
      var meta = h("div", "ac-org-detail-task-meta");
      if (unitsText && unitsText !== "0/0") meta.appendChild(h("span", "ac-chip ac-org-units", "units " + unitsText));
      var dispatchView = pmDispatchChipView(task && task.dispatch);
      if (dispatchView && dispatchView.text) {
        var dispatchChip = h("span", "ac-chip ac-card-dispatch", dispatchView.text);
        dispatchChip.setAttribute("data-field", "dispatch-chip");
        meta.appendChild(dispatchChip);
      }
      if (when) meta.appendChild(h("span", "ac-org-muted", timeAgo(when)));
      if (hasVerdict) meta.appendChild(h("span", "ac-org-muted", "验收：" + orgClip(verdict, 24)));
      // W70-1：只显示当前阻断（status==="blocked"）；含中文分类与下一步，历史不抢当前。
      var detailBlocked = campaignBlockedView(rawTask);
      if (detailBlocked) {
        var blockedNote = h("span", "ac-org-muted ac-org-node-err", "受阻：" + orgClip(detailBlocked.reason || detailBlocked.code || "—", 100) + " · 当前阻断" + (detailBlocked.category ? "（" + blockCategoryLabel(detailBlocked.category) + "）" : ""));
        blockedNote.setAttribute("data-field", "detail-task-blocked");
        blockedNote.setAttribute("data-block-category", detailBlocked.category || "");
        blockedNote.title = blockedHistorySummary(detailBlocked);
        meta.appendChild(blockedNote);
        var detailNext = blockedNextActionText(detailBlocked);
        if (detailNext) {
          var nextNote = h("span", "ac-org-muted", "下一步：" + orgClip(detailNext, 80));
          nextNote.setAttribute("data-field", "detail-task-next-action");
          meta.appendChild(nextNote);
        }
      }
      if (meta.childNodes.length) card.appendChild(meta);
    }
    if (expanded) card.appendChild(orgRenderTaskNodes(task, "detail"));
    return card;
  }

  function orgRenderDetailNode(node, task) {
    var row = h("div", "ac-org-detail-node");
    row.setAttribute("data-field", "detail-node");
    row.setAttribute("data-node-id", String(node.id || ""));
    row.setAttribute("data-campaign-id", String(task && task.id || ""));
    row.setAttribute("data-node-status", String(node.status || "unknown"));
    var head = h("div", "ac-org-detail-node-head");
    head.appendChild(badge(statusLabel(String(node.status || "unknown")), nodeTone(node.status)));
    appendIf(head, nodeAcceptanceBadge(node, "detail-node-acceptance"));
    head.appendChild(h("span", "ac-org-detail-node-kind", kindLabel(node.kind || "")));
    head.appendChild(h("span", "ac-org-detail-node-title", String(node.title || node.id || "(未命名)")));
    var mode = orgNodeMode(node);
    if (mode) head.appendChild(h("span", "ac-chip ac-org-node-mode", mode));
    row.appendChild(head);
    var meta = h("div", "ac-org-detail-node-meta");
    if (node.durationMs !== undefined && node.durationMs !== null) meta.appendChild(h("span", "ac-org-muted", "耗时 " + fmtDuration(node.durationMs)));
    var when = node.endedAt || node.updatedAt || node.startedAt;
    if (when) {
      var whenLabel = node.endedAt ? "结束 " : node.startedAt ? "开始 " : "更新 ";
      meta.appendChild(h("span", "ac-org-muted", whenLabel + (timeAgo(when) || dateTimeText(when))));
    }
    if (meta.childNodes.length) row.appendChild(meta);
    var summary = orgNodeSummary(node);
    var error = orgNodeError(node);
    var noteText = summary || error;
    if (noteText) {
      var note = h("div", "ac-org-detail-node-summary" + (!summary && error ? " is-error" : ""), orgClip(noteText, 120));
      note.setAttribute("data-field", "detail-node-summary");
      note.title = noteText;
      row.appendChild(note);
    }
    // W70-1：当前错误与尝试历史分开；历史错误只读展示，不抢当前。
    if (error) {
      var curErrNote = h("div", "ac-org-detail-node-summary is-error", "当前错误：" + orgClip(error, 160));
      curErrNote.setAttribute("data-field", "detail-node-current-error");
      curErrNote.title = error;
      row.appendChild(curErrNote);
    }
    var nodeHistory = nodeHistoryEntries(node);
    if (nodeHistory.length) {
      var histNote = h("div", "ac-org-detail-node-summary ac-org-muted", "尝试历史（只读）：" + orgClip(nodeHistory.map(function (entry) { return (entry.meta ? entry.meta + "：" : "") + entry.message; }).join("；"), 200));
      histNote.setAttribute("data-field", "detail-node-attempt-history");
      histNote.title = nodeHistory.map(function (entry) { return (entry.meta ? entry.meta + "：" : "") + entry.message; }).join("\n");
      row.appendChild(histNote);
    }
    return row;
  }

  function orgRenderDepartures(entry, campaigns, rawProjectOwners) {
    var dep = pmProjectOwnerDepartureView(rawProjectOwners, campaigns, entry);
    var rosterEnded = dep && Array.isArray(dep.rosterEnded) ? dep.rosterEnded : [];
    var legacy = dep && Array.isArray(dep.legacy) ? dep.legacy : [];
    // W63：没有任何离任/历史经办记录时不渲染空卡，不占用首屏注意力。
    if (!rosterEnded.length && !legacy.length) return null;
    var section = h("section", "ac-org-departures");
    section.setAttribute("data-field", "project-owner-departures");
    section.appendChild(h("div", "ac-org-section-head", "离职记录"));
    section.appendChild(h("div", "ac-org-subhead", "名册离任（正式/临时）"));
    var rosterWrap = h("div", "ac-org-roster-ended");
    rosterWrap.setAttribute("data-field", "departure-roster");
    if (!rosterEnded.length) {
      var rosterNone = h("div", "ac-org-empty-note", "名册中暂无离任/到期记录");
      rosterNone.setAttribute("data-field", "departure-roster-empty");
      rosterWrap.appendChild(rosterNone);
    } else {
      rosterEnded.forEach(function (item) {
        var row = h("div", "ac-org-departure-row");
        row.setAttribute("data-field", "departure-roster-item");
        var top = h("div", "ac-org-departure-top");
        top.appendChild(badge(item.label || "项目负责人离任", "mute"));
        top.appendChild(h("span", "ac-org-departure-state", item.stateLabel || item.state || "已离任"));
        if (item.name) top.appendChild(h("span", "ac-org-muted", String(item.name)));
        row.appendChild(top);
        var meta = h("div", "ac-org-departure-meta");
        if (item.createdAt) meta.appendChild(h("span", "ac-org-muted", "入职 " + dateTimeText(item.createdAt)));
        if (item.expiresAt !== null && item.expiresAt !== undefined && item.expiresAt !== "") meta.appendChild(h("span", "ac-org-muted", "到期 " + dateTimeText(item.expiresAt)));
        row.appendChild(meta);
        rosterWrap.appendChild(row);
      });
    }
    section.appendChild(rosterWrap);
    section.appendChild(h("div", "ac-org-subhead", "历届经办 / 历史监工（已不在在岗名册）"));
    var legacyWrap = h("div", "ac-org-departure-legacy");
    legacyWrap.setAttribute("data-field", "departure-legacy");
    if (!legacy.length) {
      var legacyNone = h("div", "ac-org-empty-note", "暂无历史经办/离任记录");
      legacyNone.setAttribute("data-field", "departure-legacy-empty");
      legacyWrap.appendChild(legacyNone);
    } else {
      legacy.forEach(function (group) {
        var row = h("div", "ac-org-departure-row");
        row.setAttribute("data-field", "departure-legacy-item");
        var top = h("div", "ac-org-departure-top");
        top.appendChild(badge(group && group.label || "历史监工/历届经办", "mute"));
        var stats = group && group.stats && typeof group.stats === "object" ? group.stats : {};
        top.appendChild(h("span", "ac-org-muted", "共 " + fmtNum(num(stats.total)) + " 个任务"));
        row.appendChild(top);
        var meta = h("div", "ac-org-departure-meta");
        var bits = "完成 " + fmtNum(num(stats.completed)) + " · 取消 " + fmtNum(num(stats.cancelled)) + " · 受阻 " + fmtNum(num(stats.blocked));
        if (num(stats.other) > 0) bits += " · 其他 " + fmtNum(num(stats.other));
        meta.appendChild(h("span", "ac-org-muted", bits));
        if (group && group.latestAt) meta.appendChild(h("span", "ac-org-muted", "最近 " + (timeAgo(group.latestAt) || dateTimeText(group.latestAt))));
        row.appendChild(meta);
        legacyWrap.appendChild(row);
      });
    }
    section.appendChild(legacyWrap);
    return section;
  }

  // 技术细节：旧 W59/W60 全局能力（统计/经营口径/总览/在岗名册/待验收/全局面板筛选/持久 duty/旧项目负责人卡列表）只在展开 advanced 时渲染到新详情页下方。
  function orgRenderTechSection() {
    var tech = h("details", "ac-org-tech");
    tech.setAttribute("data-field", "project-owner-tech-section");
    if (dock.advanced) {
      tech.open = true;
      tech.setAttribute("open", "");
    }
    var summary = h("summary", "ac-org-tech-summary");
    summary.appendChild(h("span", "ac-org-tech-title", "技术细节 · 全局筛选 / 在岗项目负责人名册 / 资源与统计"));
    var toggle = btn(dock.advanced ? "收起技术细节" : "展开技术细节", "ac-btn-sm ac-org-tech-toggle", function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      if (event && event.preventDefault) event.preventDefault();
      dock.advanced = !dock.advanced;
      saveViewState();
      render();
    });
    toggle.setAttribute("data-field", "project-owner-tech-toggle");
    toggle.setAttribute("data-role", "adv-toggle");
    summary.appendChild(toggle);
    tech.appendChild(summary);
    if (dock.advanced) {
      var inner = h("div", "ac-org-tech-body");
      inner.setAttribute("data-field", "project-owner-tech-body");
      renderLegacyList(inner);
      tech.appendChild(inner);
    }
    // 点击 summary 原生展开/收起时同步 dock.advanced 并重绘；按钮自身已 preventDefault，不会走到这里。
    tech.addEventListener("toggle", function () {
      if (dock.destroyed) return;
      var open = tech.open === true;
      if (open !== !!dock.advanced) {
        dock.advanced = open;
        saveViewState();
        render();
      }
    });
    return tech;
  }

  // ---------- W34：管理架构图（集群 → 项目负责人 → 任务） ----------
  var ORG_TASKS_MAX = 6;

  /**
   * 只用 CSS 连线（root stem + rail + 每列 stem），不做 SVG 测量：右栏 343px 与整页宽度下
   * 都能自洽，换行时列头仍有向下短线，读起来仍是「集群分叉到项目负责人」。
   * 点项目负责人节点 = 只看该项目负责人；点任务 = 进详情；归档项目负责人用虚线 + 「已归档」badge 区分。
   */
  function allVisibleSupervisorGroups() {
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    return supervisorGroups(archiveFilteredCampaigns(all.filter(campaignMatchesArchiveView)));
  }

  function focusSupervisor(delta) {
    var groups = allVisibleSupervisorGroups();
    if (!groups.length) return;
    var current = dock.supervisorFilter || "all";
    var index = groups.findIndex(function (group) { return group.key === current; });
    var next = index < 0 ? (delta > 0 ? 0 : groups.length - 1) : (index + delta + groups.length) % groups.length;
    dock.supervisorFilter = groups[next].key;
    dock.listShown = LIST_PAGE;
    saveViewState();
    render();
  }

  /**
   * 单项目负责人聚焦时，根节点就是这个项目负责人本身（人类口径：一个项目负责人一个项目负责人地看，根节点直接是「项目负责人」）；
   * 多项目负责人时才退回「Agent 集群」聚合根，并给 ‹ › 逐个切换。
   */
  /**
   * W35b：管理架构树。边表示派生关系（集群派生项目负责人、项目负责人派生任务、任务派生执行体），
   * 叶子可点开详情；任务展开时按需拉取执行体，不把整棵树塞进列表接口。
   */
  function treeOpenOf(prefix, id) {
    var value = dock.treeOpen[prefix + ":" + id];
    // W35b：根与项目负责人默认展开（打开面板先看到整棵树），任务默认收起（展开时才按需拉执行体）。
    return prefix === "task" ? value === true : value !== false;
  }

  function setTreeOpen(prefix, id, open) {
    dock.treeOpen[prefix + ":" + id] = Boolean(open);
    saveViewState();
    render();
  }

  function toggleTree(prefix, id) {
    var open = treeOpenOf(prefix, id);
    if (prefix === "task" && !open) loadTreeNodes(id);
    setTreeOpen(prefix, id, !open);
  }

  function loadTreeNodes(campaignId) {
    if (dock.treeNodes[campaignId]) return;
    dock.treeNodes[campaignId] = { loading: true, nodes: [] };
    render();
    api("/api/campaign?id=" + encodeURIComponent(campaignId) + "&lean=1").then(function (data) {
      var nodes = data && data.topology && Array.isArray(data.topology.nodes) ? data.topology.nodes : [];
      dock.treeNodes[campaignId] = { loading: false, nodes: nodes };
      if (!dock.destroyed) render();
    }).catch(function (error) {
      dock.treeNodes[campaignId] = { loading: false, nodes: [], error: errorMessage(error) };
      if (!dock.destroyed) render();
    });
  }

  function treeRow(level, last, extraClass) {
    var row = h("div", "ac-tree-row" + (last ? " is-last" : "") + (extraClass ? " " + extraClass : ""));
    row.setAttribute("data-level", String(level));
    // P1-6 键盘可达：行本身可聚焦，Enter/Space 触发与鼠标点击相同的展开/打开动作；
    // 行内 ▾/▸ 与行首按钮仍是独立 tab 停靠点（焦点在按钮上时不重复触发行动作）。
    row.setAttribute("tabindex", "0");
    row.setAttribute("role", "treeitem");
    row.addEventListener("keydown", function (event) {
      if (!event || event.target !== row) return;
      if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
      event.preventDefault();
      if (typeof row.click === "function") row.click();
    });
    return row;
  }

  function treeToggle(open, onToggle) {
    var toggle = h("button", "ac-tree-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.textContent = open ? "▾" : "▸";
    toggle.addEventListener("click", function (event) {
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      onToggle();
    });
    return toggle;
  }

  function campaignTreeBadge(campaign) {
    var tone = campaign.status === "blocked" ? "warn" : campaign.status === "completed" ? "ok" : campaignNeedsMe(campaign) ? "warn" : "mute";
    return badge(campaign.status || "unknown", tone);
  }

  function orgSupervisorRow(group, level, last) {
    var archived = supervisorIsArchived(group.key);
    var active = (dock.supervisorFilter || "all") === group.key;
    var open = treeOpenOf("sup", group.key);
    var row = treeRow(level, last, archived ? "is-archived" : "");
    row.setAttribute("data-field", "org-supervisor");
    row.setAttribute("data-supervisor", group.key);
    if (active) row.setAttribute("data-active", "true");
    row.appendChild(treeToggle(open, function () { toggleTree("sup", group.key); }));
    var label = h("span", "ac-tree-label");
    label.appendChild(h("span", null, group.key === "__unbound__" ? "未绑定项目负责人" : "项目负责人 " + supervisorShortText(group.sample)));
    label.appendChild(badge(supervisorGroupStatus(group), supervisorGroupTone(group)));
    if (archived) label.appendChild(badge("已归档", "mute"));
    var meta = h("span", "ac-tree-meta");
    meta.textContent = "任务 " + fmtNum(group.count) + (group.updatedAt ? " · " + timeAgo(group.updatedAt) : "");
    label.appendChild(meta);
    row.appendChild(label);
    row.title = active ? "取消「只看该项目负责人」" : "只看该项目负责人";
    row.addEventListener("click", function () {
      dock.supervisorFilter = active ? "all" : group.key;
      dock.listShown = LIST_PAGE;
      saveViewState();
      render();
    });
    return row;
  }

  function orgRootRow(groups) {
    var row = treeRow(0, false, "");
    row.setAttribute("data-field", "org-root");
    var open = treeOpenOf("root", "all");
    row.appendChild(treeToggle(open, function () { toggleTree("root", "all"); }));
    var label = h("span", "ac-tree-label");
    label.appendChild(h("span", null, "Agent 集群"));
    var total = 0;
    var pending = 0;
    groups.forEach(function (group) { total += group.count; pending += group.pending + group.openQuestions; });
    var meta = h("span", "ac-tree-meta");
    meta.textContent = "项目负责人 " + fmtNum(groups.length) + " · 任务 " + fmtNum(total) + (pending ? " · 待决策 " + fmtNum(pending) : "");
    label.appendChild(meta);
    row.appendChild(label);
    // 根行也参与同一套键盘语义：Enter/Space 收起/展开整棵树。
    row.title = open ? "收起集群架构" : "展开集群架构";
    row.addEventListener("click", function () { toggleTree("root", "all"); });
    return row;
  }

  function appendTaskRows(tree, group, level) {
    var campaigns = group.campaigns.slice().sort(function (a, b) {
      var at = asDate(a.updatedAt || a.createdAt);
      var bt = asDate(b.updatedAt || b.createdAt);
      return (bt ? bt.getTime() : 0) - (at ? at.getTime() : 0);
    });
    if (!campaigns.length) {
      tree.appendChild(h("div", "ac-tree-empty", "该项目负责人当前没有任务"));
      return;
    }
    var shown = campaigns.slice(0, ORG_TASKS_MAX);
    shown.forEach(function (campaign, index) {
      var last = index === shown.length - 1 && campaigns.length <= ORG_TASKS_MAX;
      var open = treeOpenOf("task", campaign.id);
      var stuck = campaignNeedsMe(campaign) || campaign.status === "blocked";
      var row = treeRow(level, last, stuck ? "is-stuck" : "");
      row.setAttribute("data-field", "org-task");
      row.setAttribute("data-campaign", campaign.id);
      row.appendChild(treeToggle(open, function () { toggleTree("task", campaign.id); }));
      var label = h("span", "ac-tree-label is-leaf");
      var badgeWrap = h("span", "ac-tree-leaf-badge");
      badgeWrap.appendChild(campaignTreeBadge(campaign));
      label.appendChild(badgeWrap);
      var main = h("span", "ac-tree-leaf-main", String(campaign.objective || "").trim() || "(无目标)");
      label.appendChild(main);
      var meta = h("span", "ac-tree-leaf-meta", shortId(campaign.id) + (campaign.updatedAt ? " · " + timeAgo(campaign.updatedAt) : ""));
      label.appendChild(meta);
      row.appendChild(label);
      row.title = String(campaign.objective || "") || "打开任务详情";
      row.addEventListener("click", function () { openDetail(campaign.id); });
      tree.appendChild(row);
      if (open) appendNodeRows(tree, campaign, level + 1);
    });
    if (campaigns.length > ORG_TASKS_MAX) {
      tree.appendChild(h("div", "ac-tree-more", "还有 " + (campaigns.length - ORG_TASKS_MAX) + " 个任务（在下方项目负责人卡里展开执行证据）"));
    }
  }

  function appendNodeRows(tree, campaign, level) {
    var cache = dock.treeNodes[campaign.id];
    if (!cache && treeOpenOf("task", campaign.id)) {
      // 展开状态来自 sessionStorage，执行体缓存只在内存：刷新恢复后补一次拉取，
      // 否则已展开的任务会永远停在「加载执行体…」（W35b 实机验收 P2）。
      loadTreeNodes(campaign.id);
    }
    if (!cache || cache.loading) {
      tree.appendChild(h("div", "ac-tree-loading", "加载执行体…"));
      return;
    }
    if (cache.error) {
      tree.appendChild(h("div", "ac-tree-loading", "加载失败：" + cache.error));
      return;
    }
    var nodes = cache.nodes.slice(0, 12);
    if (!nodes.length) {
      tree.appendChild(h("div", "ac-tree-loading", "没有执行节点"));
      return;
    }
    nodes.forEach(function (node, index) {
      var row = treeRow(level, index === nodes.length - 1, "");
      row.setAttribute("data-field", "org-node");
      row.setAttribute("data-node", node.id);
      row.setAttribute("data-campaign", campaign.id);
      row.appendChild(h("span", "ac-tree-toggle", ""));
      var label = h("span", "ac-tree-label is-leaf");
      var kind = node.kind === "unit" ? "单元" : node.kind === "verify" ? "验收" : "节点";
      label.appendChild(h("span", null, kind + " " + (node.title || node.id)));
      label.appendChild(badge(node.status || "unknown", node.status === "failed" ? "warn" : node.status === "accepted" ? "ok" : "mute"));
      // P1-5：执行体口径直接进树行，避免「期望→实际」不一致只藏在详情里。
      appendIf(label, nodeModeBadge(node));
      if (node.startedAt) label.appendChild(h("span", "ac-tree-leaf-meta", "开始 " + timeAgo(node.startedAt)));
      // 执行体会话在独立工作区：必须能一键跳过去，否则人类根本找不到（人类委托人 2026-12-16）。
      appendIf(label, sessionLink(node.sessionId, "会话 ↗"));
      row.appendChild(label);
      row.title = "打开所属任务详情";
      row.addEventListener("click", function () { openDetail(campaign.id); });
      tree.appendChild(row);
    });
  }

  // ---------- W34：项目负责人归档写入（人类专属；失败不静默） ----------
  function setSupervisorArchived(key, archived) {
    if (!key || dock.archiveBusy) return;
    dock.archiveBusy = key;
    dock.archiveConfirm = null;
    if (dock.archiveConfirmTimer) { win.clearTimeout(dock.archiveConfirmTimer); dock.archiveConfirmTimer = null; }
    render();
    api("/api/supervisors/archive", { method: "POST", body: { key: key, archived: archived } }).then(function (data) {
      dock.archiveBusy = null;
      if (!data || data.ok !== true) {
        notify((data && (data.error || data.code)) || "归档失败", "warn");
        return;
      }
      if (dock.list) dock.list.archivedSupervisors = data.archivedSupervisors || {};
      if (archived && dock.supervisorFilter === key) dock.supervisorFilter = "all";
      saveViewState();
      notify(archived ? "已归档该项目负责人（数据未删除，可随时取消归档）" : "已取消归档", "ok");
    }).catch(function (error) {
      dock.archiveBusy = null;
      notify("归档失败：" + errorMessage(error), "warn");
    });
  }

  /** 两段式确认：第一次点只展开确认条，第二次点才真正写；6 秒无操作自动收回。 */
  function requestArchiveToggle(key, archived) {
    if (dock.archiveConfirm === key) { setSupervisorArchived(key, archived); return; }
    dock.archiveConfirm = key;
    if (dock.archiveConfirmTimer) win.clearTimeout(dock.archiveConfirmTimer);
    dock.archiveConfirmTimer = win.setTimeout(function () {
      dock.archiveConfirmTimer = null;
      if (dock.archiveConfirm === key) {
        dock.archiveConfirm = null;
        if (!dock.destroyed) render();
      }
    }, 6000);
    releaseFocus();
    doRender();
  }

  // ---------- W62：组织页项目负责人归档/恢复（面板软隐藏；沿用 W59 的 /api/workspaces/hide 与 ui-hidden.json） ----------
  /** POST /api/workspaces/hide：只写 ui-hidden.json（面板显示层），不动项目负责人在岗/名册、调度/审批/会话/账本与 DSH 工作区注册。失败不静默。 */
  function setWorkspaceHidden(key, hidden) {
    if (!key || dock.wsBusy) return;
    var wantHidden = hidden !== false;
    dock.wsBusy = key;
    dock.wsConfirm = null;
    releaseFocus();
    render();
    api("/api/workspaces/hide", { method: "POST", body: { key: key, hidden: wantHidden } }).then(function (data) {
      dock.wsBusy = null;
      if (!data || data.ok !== true) {
        notify((data && (data.error || data.code)) || "操作失败", "warn");
        return;
      }
      if (dock.list) {
        dock.list.hiddenWorkspaces = data.hiddenWorkspaces && typeof data.hiddenWorkspaces === "object" ? data.hiddenWorkspaces : {};
        // W63 R2：成功写盘后服务端 ui-hidden.json 已合法；立即清掉坏种子提示并重绘，不等下一轮轮询。
        dock.list.uiHiddenCorrupt = typeof data.uiHiddenCorrupt === "boolean" ? data.uiHiddenCorrupt : false;
      }
      if (!wantHidden && dock.wsPinned) delete dock.wsPinned[key];
      // 恢复后 orgFolds.archived 的展开态保留（折叠区无归档项时自然不渲染）。
      notify(wantHidden ? "已归档（仅面板隐藏，不影响在岗/名册、任务调度、审批、会话、账本与 DSH 工作区注册，可恢复）" : "已恢复（回到在岗项目负责人主列表）", "ok");
      if (!dock.destroyed) render();
    }).catch(function (error) {
      dock.wsBusy = null;
      notify("操作失败：" + errorMessage(error) + "（已从服务端重新拉取状态）", "warn");
      loadState({ force: true });
    });
  }

  // ---------- W59：已结束项目负责人名册删除（真删 project-owners.json 条目 + 落账本 project_owner.removed） ----------
  function requestProjectOwnerRemove(workspaceId, entry) {
    if (!workspaceId || !entry || dock.projectOwnerBusy) return;
    dock.projectOwnerConfirm = projectOwnerRemoveKey(workspaceId, entry);
    releaseFocus();
    doRender();
  }

  function setProjectOwnerRemoved(workspaceId, entry) {
    if (!workspaceId || !entry || dock.projectOwnerBusy) return;
    var key = projectOwnerRemoveKey(workspaceId, entry);
    var body = { workspaceId: String(workspaceId), role: entry.role === "temp" ? "temp" : "primary" };
    if (entry.projectOwnerId) body.projectOwnerId = String(entry.projectOwnerId);
    if (entry.sessionId) body.sessionId = String(entry.sessionId);
    if (!body.projectOwnerId && !body.sessionId) {
      notify("这条名册记录缺少 projectOwnerId/sessionId，无法定位", "warn");
      return;
    }
    dock.projectOwnerBusy = key;
    dock.projectOwnerConfirm = null;
    releaseFocus();
    render();
    api("/api/projectOwners/remove", { method: "POST", body: body }).then(function (data) {
      dock.projectOwnerBusy = null;
      if (!data || data.ok !== true) {
        notify((data && (data.error || data.code)) || "删除失败", "warn");
        return;
      }
      if (dock.list && data.projectOwners && typeof data.projectOwners === "object") dock.list.projectOwners = data.projectOwners;
      if (dock.list && dock.list.lean === true && dock.route && dock.route.name === "projects") {
        refreshWorkbench({ quiet: true, fresh: true });
      }
      notify("已从项目负责人名册删除该已结束记录（账本已记 project_owner.removed；DSH 会话与任务未动）", "ok");
      // 服务端若同时下发了隐藏表等字段不强求；下一次轮询 /api/state 会同步。
    }).catch(function (error) {
      dock.projectOwnerBusy = null;
      notify("删除失败：" + errorMessage(error) + "（已从服务端重新拉取状态）", "warn");
      reloadCurrentDock({ fresh: true });
    });
  }

  function filteredCampaigns() {
    var all = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    var campaigns = archiveFilteredCampaigns(projectCampaignList(filterBySupervisor(all).filter(campaignMatchesArchiveView), dock.listFilter)).filter(campaignMatchesClusterFilters);
    var query = String(dock.listQuery || "").trim().toLowerCase();
    if (!query) return campaigns;
    return campaigns.filter(function (campaign) {
      var hay = [campaign.id, campaign.objective, campaign.workspace && campaign.workspace.path, campaign.workspace && campaign.workspace.title, campaign.status].filter(Boolean).join(" ").toLowerCase();
      return hay.indexOf(query) >= 0;
    });
  }

  // 总览分布：条目全部由 clusterDistribution 从传入 summaries 现算，不预置 r1/r2/r3 之类的空档。
  function overviewDistRow(field, label, entries) {
    var row = h("div", "ac-overview-dist");
    row.setAttribute("data-field", field);
    row.appendChild(h("span", "ac-overview-dist-label", label));
    var list = Array.isArray(entries) ? entries : [];
    if (!list.length) row.appendChild(h("span", "ac-ov-chip", "—"));
    list.forEach(function (entry) {
      var chip = h("span", "ac-ov-chip" + (entry.tone ? " is-" + entry.tone : ""), entry.label + "×" + fmtNum(entry.count));
      chip.setAttribute("data-key", entry.key);
      chip.setAttribute("data-count", String(entry.count));
      chip.title = label + " " + entry.key + "：" + fmtNum(entry.count) + " 个任务";
      row.appendChild(chip);
    });
    return row;
  }

  function renderClusterOverview() {
    var campaigns = summarizeCampaigns();
    if (!campaigns.length) return null;
    var overview = clusterOverview(campaigns);
    var server = serverStatusCounts();
    var running = server ? num(server.running) + num(server.listening) : overview.running;
    var awaitingHuman = server ? num(server["awaiting-human"]) : overview.awaitingHuman;
    var blocked = server ? num(server.blocked) : overview.blocked;
    var completed = server ? num(server.completed) : overview.completed;
    var wrap = h("div", "ac-overview");
    wrap.setAttribute("data-field", "cluster-overview");
    var head = h("div", "ac-overview-head");
    head.appendChild(h("span", "ac-overview-title", "集群总览"));
    head.appendChild(h("span", "ac-overview-note", (dock.scope === "history" ? "历史" : "近期") + " " + fmtNum(overview.total) + " 个任务摘要 · " + (server ? "计数取自服务端全量" : "计数取自服务端 summary")));
    wrap.appendChild(head);
    var stats = h("div", "ac-overview-stats");
    [
      { key: "running", label: "运行中", value: running, hint: "执行中 + 值守中" },
      { key: "awaiting-human", label: "待人工", value: awaitingHuman, tone: "warn" },
      { key: "blocked", label: "受阻", value: blocked, tone: "bad" },
      { key: "completed", label: "已执行完", value: completed },
      { key: "needs-me", label: NEEDS_ME_LABEL, value: overview.needsMe, tone: "warn", toggle: true }
    ].forEach(function (def) {
      var cell;
      if (def.toggle) {
        cell = h("button", "ac-overview-stat ac-overview-needs");
        cell.setAttribute("type", "button");
        cell.setAttribute("aria-pressed", dock.needsMeOnly ? "true" : "false");
        if (dock.needsMeOnly) cell.setAttribute("data-active", "true");
        cell.title = "只看需要我：等待人类、有未回答问题或有未决审批的任务";
        cell.addEventListener("click", function () { toggleNeedsMe(); });
      } else {
        cell = h("span", "ac-overview-stat");
      }
      cell.setAttribute("data-stat", def.key);
      cell.appendChild(h("span", "ac-overview-stat-label", def.label));
      cell.appendChild(h("b", "ac-overview-stat-value" + (def.tone && def.value > 0 ? " is-" + def.tone : ""), fmtNum(def.value)));
      if (def.hint) cell.title = def.hint;
      stats.appendChild(cell);
    });
    wrap.appendChild(stats);
    wrap.appendChild(overviewDistRow("cluster-topology", "拓扑", overview.topology.map(function (entry) {
      return { key: entry.key, label: entry.key, count: entry.count };
    })));
    wrap.appendChild(overviewDistRow("cluster-permission", "权限", overview.permission.map(function (entry) {
      return {
        key: entry.key,
        label: PERMISSION_LABELS[entry.key] || entry.key,
        count: entry.count,
        tone: entry.key === "full" ? "bad" : (entry.key === "workspace" ? "warn" : null)
      };
    })));
    wrap.appendChild(overviewDistRow("cluster-risk", "风险", overview.risk.map(function (entry) {
      return {
        key: entry.key,
        label: entry.key,
        count: entry.count,
        tone: entry.key === "r3" ? "bad" : (entry.key === "r2" ? "warn" : null)
      };
    })));
    return wrap;
  }

  function renderStats() {
    var campaigns = dock.list && Array.isArray(dock.list.campaigns) ? dock.list.campaigns : [];
    var server = serverStatusCounts();
    var defs = [
      { key: "all", label: "当前", value: campaigns.length, hint: (dock.scope === "history" ? "历史" : "近期") + "范围内" },
      { key: "active", label: "活动", value: server ? num(server.running) + num(server.listening) : projectCampaignList(campaigns, "active").length, hint: server ? "服务端全量：运行中 + 值守中" : "" },
      { key: "blocked", label: "受阻", value: server ? num(server.blocked) : projectCampaignList(campaigns, "blocked").length, hint: server ? "服务端全量状态计数" : "" },
      { key: "completed", label: "完成", value: server ? num(server.completed) : projectCampaignList(campaigns, "completed").length, hint: server ? "服务端全量状态计数" : "" },
      { key: "attention", label: "待决策", value: attentionNumber(), tone: "warn" }
    ];
    var wrap = h("div", "ac-stats");
    defs.forEach(function (def) {
      var cell = h("button", "ac-stat");
      cell.setAttribute("type", "button");
      if (dock.listFilter === def.key) cell.setAttribute("data-active", "true");
      if (def.hint) cell.title = def.hint;
      cell.appendChild(h("span", "ac-stat-label", def.label));
      cell.appendChild(h("span", "ac-stat-value" + (def.tone === "warn" && def.value > 0 ? " is-warn" : ""), fmtNum(def.value)));
      cell.addEventListener("click", function () {
        if (def.key === "attention") { goView("attention"); return; }
        dock.listFilter = def.key;
        dock.listShown = LIST_PAGE;
        render();
      });
      wrap.appendChild(cell);
    });
    return wrap;
  }

  // 0015（W60）/ W63：经营口径块（全库累计·节点 token，不含项目负责人/规划会话）。
  // 唯一调用点是 renderLegacyList 的 dock.advanced 分支（紧跟 renderStats）：仅项目负责人详情展开「技术细节」后可见；
  // 组织首页与默认详情均不渲染。state.economy 缺失整块不渲染；纯文本、无图表、无告警色。
  function renderEconomyBlock() {
    var economy = dock.list && dock.list.economy && typeof dock.list.economy === "object" ? dock.list.economy : null;
    if (!economy) return null;
    var view = pmEconomyBlockView(economy);
    if (!view) return null;
    var block = h("div", "ac-economy");
    block.setAttribute("data-field", "economy-block");
    if (view.version !== null && view.version !== undefined) block.setAttribute("data-economy-version", String(view.version));
    block.appendChild(h("div", "ac-economy-title", view.title));
    var rows = h("div", "ac-economy-rows");
    (view.rows || []).forEach(function (row) {
      var line = h("div", "ac-economy-row", row.text);
      line.setAttribute("data-economy-row", row.key);
      rows.appendChild(line);
    });
    block.appendChild(rows);
    return block;
  }

  function shortPath(value) {
    if (!value) return "—";
    var text = typeof value === "string" ? value : String(value.path || value.title || "");
    if (!text) return "—";
    var parts = text.split(/[\\/]+/).filter(Boolean);
    return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : text;
  }

  /**
   * 任务页顶部说明：任务由项目负责人会话创建，人类只做决策/回答/补要求。
   * 面板不再提供人类选工作区或配置执行参数的创建表单。
   */
  function renderCreateNote() {
    return h("div", "ac-inline-note ac-create-note", "任务由项目负责人会话创建：在会话里直接说目标，插件按固定模板自动建任务；人类只需在待决策里回答/审批，或回会话补充要求。");
  }

  // 多维筛选的选项一律从当前 summaries 动态生成（含「全部」与各值的任务数），不预置枚举。
  function clusterFilterOptions(campaigns, keyOf, labelOf) {
    return clusterDistribution(campaigns, keyOf).map(function (entry) {
      return { key: entry.key, label: labelOf ? labelOf(entry.key) : entry.key, count: entry.count };
    });
  }

  function clusterFilterSelect(stateKey, dataField, label, entries) {
    var select = h("select", "ac-select ac-select-filter");
    select.setAttribute("data-field", dataField);
    select.title = "按" + label + "筛选（选项来自任务摘要）";
    var current = dock[stateKey] || "all";
    select.appendChild(new Option("全部", "all"));
    var known = current === "all";
    (Array.isArray(entries) ? entries : []).forEach(function (entry) {
      if (entry.key === current) known = true;
      select.appendChild(new Option(entry.label + "（" + fmtNum(entry.count) + "）", entry.key));
    });
    if (!known) select.appendChild(new Option("已选：" + current + "（已无匹配）", current));
    select.value = current;
    select.addEventListener("change", function () {
      dock[stateKey] = select.value || "all";
      dock.listShown = LIST_PAGE;
      saveViewState();
      render();
    });
    return select;
  }

  /**
   * 项目负责人页工具栏（W34 恢复，收窄为项目负责人维度）：搜索 / 项目负责人 / 状态 / 归档 / 只看需要我 / 清空。
   * 拓扑/风险/权限是任务维度筛选，W31b 已从主视图移除，这里不再提供。
   */
  function renderListToolbar() {
    var wrap = h("div", "ac-toolbar");
    wrap.setAttribute("data-field", "supervisor-toolbar");
    var input = h("input", "ac-input");
    input.type = "search";
    input.placeholder = "搜索目标 / 工作区 / ID";
    input.setAttribute("data-field", "search");
    input.value = dock.listQuery || "";
    input.addEventListener("input", function () { dock.listQuery = input.value; dock.listShown = LIST_PAGE; render(); });
    wrap.appendChild(input);

    wrap.appendChild(h("span", "ac-toolbar-label", "项目负责人"));
    wrap.appendChild(supervisorSelect());

    var status = h("select", "ac-select ac-select-filter");
    status.setAttribute("data-field", "status");
    status.title = "按任务状态筛选（只影响展示，不改变验收分母）";
    [["all", "全部状态"], ["active", "活动"], ["attention", "待决策"], ["blocked", "受阻"], ["completed", "完成"], ["paused", "暂停"], ["cancelled", "取消"], ["planned", "计划中"], ["planning", "规划中"], ["running", "运行中"], ["listening", "监听中"], ["awaiting-human", "等待人工"]].forEach(function (pair) {
      status.appendChild(new Option(pair[1], pair[0]));
    });
    status.value = dock.listFilter || "all";
    status.addEventListener("change", function () { dock.listFilter = status.value || "all"; dock.listShown = LIST_PAGE; saveViewState(); render(); });
    wrap.appendChild(status);

    var archive = h("select", "ac-select ac-select-filter");
    archive.setAttribute("data-field", "archive");
    archive.title = "已归档项目负责人默认不占主视图；归档不删除任务/账本，可随时取消";
    archive.appendChild(new Option("隐藏已归档", "hide"));
    archive.appendChild(new Option("全部（含已归档）", "all"));
    archive.appendChild(new Option("只看已归档", "only"));
    archive.value = dock.archiveFilter || "hide";
    archive.addEventListener("change", function () { dock.archiveFilter = archive.value || "hide"; dock.listShown = LIST_PAGE; saveViewState(); render(); });
    wrap.appendChild(archive);

    wrap.appendChild(campaignArchiveToggleButton());
    if (dock.campaignArchiveNotice) {
      var an = h("span", "ac-inline-note ac-archive-notice", dock.campaignArchiveNotice);
      an.setAttribute("data-field", "campaign-archive-notice");
      wrap.appendChild(an);
    }
    if (dock.campaignArchiveError) {
      var ae = h("span", "ac-error-text", dock.campaignArchiveError);
      ae.setAttribute("data-field", "campaign-archive-error");
      wrap.appendChild(ae);
    }

    var summaries = projectCampaignList((dock.list && dock.list.campaigns ? dock.list.campaigns : []).filter(campaignMatchesArchiveView), "all");
    var needsMe = btn("只看需要我（" + fmtNum(clusterOverview(summaries).needsMe) + "）", "ac-btn-sm ac-toggle-needs", toggleNeedsMe);
    needsMe.setAttribute("data-field", "needs-me");
    needsMe.setAttribute("aria-pressed", dock.needsMeOnly ? "true" : "false");
    if (dock.needsMeOnly) needsMe.setAttribute("data-active", "true");
    wrap.appendChild(needsMe);
    if (hasDisplayFilters()) wrap.appendChild(btn("清空筛选", "ac-btn-sm", clearDisplayFilters));
    wrap.appendChild(h("span", "ac-inline-note", "当前筛选 " + filteredCampaigns().length + " / " + (dock.scope === "history" ? "历史" : "近期") + " " + ((dock.list && dock.list.campaigns) ? dock.list.campaigns.length : 0) + " / 全量 " + ((dock.list && dock.list.total) || 0) + (dock.needsMeOnly ? " · 只看需要我" : "")));
    return wrap;
  }

  function nextActionText(campaign) {
    if (campaign.terminal) return "已结束（只读）";
    if (campaign.actionIds.indexOf("approve") >= 0) return "下一步：等批准";
    if (campaign.actionIds.indexOf("answer") >= 0) return "下一步：等回答";
    if (campaign.actionIds.indexOf("retry") >= 0) return "下一步：可重试";
    if (campaign.status === "awaiting-human") return "下一步：等待人工";
    if (campaign.status === "blocked") return "下一步：受阻";
    return "";
  }

  function renderCampaignCard(campaign) {
    var card = h("button", "ac-card");
    card.setAttribute("type", "button");
    card.setAttribute("data-campaign", campaign.id);
    if (campaign.id === dock.selectedId) card.setAttribute("data-selected", "true");
    var needsMe = campaignNeedsMe(campaign);
    var topologyKey = campaignTopologyKey(campaign);
    var permission = campaignPermissionView(campaign);
    if (needsMe) card.setAttribute("data-needs-me", "1");
    card.setAttribute("data-topology", topologyKey);
    card.setAttribute("data-permission", permission.permission);
    var top = h("div", "ac-card-top");
    top.appendChild(h("span", "ac-card-obj", campaign.objective || "(无目标)"));
    var statusText = campaign.statusKnown === false ? (campaign.status || "未知状态") : statusLabel(campaign.status);
    top.appendChild(badge(statusText, campaignTone(campaign.status)));
    // 0012：交付生命周期（delivered 待验收 / accepted / rejected）与状态并存展示。
    var delivery = campaignDelivery(campaign);
    if (delivery.state !== "working") {
      var deliveryBadge = badge("交付：" + delivery.label, delivery.state === "delivered" ? "warn" : (delivery.state === "accepted" ? "ok" : "bad"));
      deliveryBadge.setAttribute("data-delivery-state", delivery.state);
      top.appendChild(deliveryBadge);
    }
    appendIf(top, campaignArchivedBadge(campaign));
    var blocked = campaignBlockedView(campaign);
    appendIf(top, blockedBadge(blocked));
    if (blocked) appendIf(top, blockCategoryBadge(blocked, "card-block-category"));
    adoptionBadges(campaign).forEach(function (chip) { top.appendChild(chip); });
    card.appendChild(top);
    var meta = h("div", "ac-card-meta");
    meta.appendChild(h("span", null, "单元 " + campaign.units));
    meta.appendChild(h("span", null, "节点 " + campaign.nodeCount));
    meta.appendChild(h("span", "ac-card-sup", "项目负责人 " + supervisorShortText(campaign)));
    appendIf(meta, reportCountsBadge(campaignReportCounts(campaign)));
    if (campaign.workspace) meta.appendChild(h("span", null, shortPath(campaign.workspace)));
    if (campaign.stage) meta.appendChild(h("span", null, "阶梯 " + campaign.stage));
    meta.appendChild(h("span", null, timeAgo(campaign.updatedAt || campaign.createdAt)));
    card.appendChild(meta);
    var chips = h("div", "ac-card-chips");
    if (needsMe) {
      var needsChip = h("span", "ac-chip is-warn ac-needs-chip", NEEDS_ME_LABEL);
      needsChip.setAttribute("data-needs-me", "1");
      chips.appendChild(needsChip);
    }
    var topologyChip = h("span", "ac-chip ac-card-topology", "拓扑 " + topologyKey);
    topologyChip.setAttribute("data-topology", topologyKey);
    chips.appendChild(topologyChip);
    var permissionChip = permissionBadge(permission.permission, permission.inferred, "");
    permissionChip.className += " ac-card-permission";
    chips.appendChild(permissionChip);
    // 0015 B3：派工事实 chip（瞬态 dispatch 投影）；dispatch 缺失或 concurrency/verificationMode 任一为空 → 整枚不渲染。
    var dispatchView = pmDispatchChipView(campaign.dispatch);
    if (dispatchView) {
      var dispatchChip = h("span", "ac-chip ac-card-dispatch", dispatchView.text);
      dispatchChip.setAttribute("data-field", "dispatch-chip");
      dispatchChip.setAttribute("data-dispatch-mode", dispatchView.verificationMode);
      chips.appendChild(dispatchChip);
    }
    var observedCount = observedSubagentCount(campaign);
    if (observedCount > 0) {
      var observedChip = badge("影子子代理 " + fmtNum(observedCount) + " 个", "warn");
      observedChip.className += " ac-card-observed";
      observedChip.setAttribute("data-observed-count", String(observedCount));
      observedChip.title = "未纳管 · 仅观测：未受治理、不计容量、不验收";
      chips.appendChild(observedChip);
    }
    campaign.attentionReasons.forEach(function (reason) {
      if (!reason || !reason.label) return;
      chips.appendChild(h("span", "ac-chip" + (reason.severity === "bad" ? " is-bad" : reason.severity === "warn" ? " is-warn" : ""), reason.label));
    });
    if (campaign.deferredCount > 0) chips.appendChild(h("span", "ac-chip", "延后 " + campaign.deferredCount));
    if (campaign.nodeCount > 0) chips.appendChild(h("span", "ac-chip", nodeCountsText(campaign.counts)));
    // W70-1：验收态与历史阻断（只读）——历史不抢当前。
    var accChip = acceptanceBadgeFor(campaign, "card-acceptance");
    if (accChip) chips.appendChild(accChip);
    if (!blocked) {
      var hist = campaignBlockedHistory(campaign);
      if (hist.length) {
        var histChip = h("span", "ac-chip ac-chip-history", "历史阻断 " + hist.length + "（只读）");
        histChip.setAttribute("data-field", "blocked-history-chip");
        histChip.title = hist.map(blockedHistorySummary).join("\n");
        chips.appendChild(histChip);
      }
    }
    // W70-3：预算状态徽标。
    var budgetChip = budgetBadgeFor(campaign, "card-budget-badge");
    if (budgetChip) chips.appendChild(budgetChip);
    if (chips.childNodes.length) card.appendChild(chips);
    var next = nextActionText(campaign);
    if (next) card.appendChild(h("div", "ac-card-note", next));
    if (blocked && blocked.reason) card.appendChild(h("div", "ac-card-reason", "当前阻断：" + String(blocked.reason)));
    var budgetLine = budgetSummaryLine(campaignBudget(campaign));
    if (budgetLine) {
      var bl = h("div", "ac-card-note ac-card-budget", budgetLine);
      bl.setAttribute("data-field", "card-budget");
      card.appendChild(bl);
    }
    card.addEventListener("click", function () { openDetail(campaign.id); });
    return card;
  }

  // ---------- 详情视图 ----------
  function addFact(container, key, value) {
    var row = h("div", "ac-fact");
    row.appendChild(h("span", "ac-fact-k", key));
    row.appendChild(h("span", "ac-fact-v", value === undefined || value === null || value === "" ? "—" : String(value)));
    container.appendChild(row);
    return row;
  }

  function revisionOf(kind) {
    var revisions = dock.detail && dock.detail.revisions;
    var value = revisions && revisions[kind];
    if (!value) return null;
    if (typeof value === "string") return { revision: value };
    return value.revision ? value : null;
  }

  function executionRevisionText() {
    var rev = revisionOf("execution");
    var campaign = dock.detail && dock.detail.campaign;
    if (rev && rev.revision) {
      var source = rev.source === "approved" || rev.approvedBy ? "人工批准" : (rev.source === "auto" || !rev.source ? "自动" : String(rev.source));
      return shortId(rev.revision) + "（" + source + "）";
    }
    if (campaign && campaign.executionRevision) return shortId(campaign.executionRevision);
    return "—";
  }

  function constraintRevisionText() {
    var state = dock.detail && dock.detail.constraintState;
    if (state && state.revision) return shortId(state.revision) + (state.hash ? " · " + String(state.hash).slice(0, 8) : "");
    var rev = revisionOf("constraint");
    return rev && rev.revision ? shortId(rev.revision) : "—";
  }

  function writeScopeText(scope) {
    if (scope === undefined || scope === null) return "默认（任务工作区）";
    if (typeof scope === "string") return scope || "默认";
    if (Array.isArray(scope)) return scope.length ? scope.join("、") : "空";
    if (typeof scope === "object") {
      if (scope.writeScope !== undefined) return writeScopeText(scope.writeScope);
      if (Array.isArray(scope.paths)) return scope.paths.length ? scope.paths.join("、") : "空";
      try {
        var text = JSON.stringify(scope);
        return text.length > 160 ? text.slice(0, 160) + "…" : text;
      } catch (error) { return "（无法序列化）"; }
    }
    return String(scope);
  }

  function renderDetail(body) {
    if (dock.detailLoading && !dock.detail) { body.appendChild(skeleton("加载详情…")); return; }
    if (dock.detailError && !dock.detail) {
      body.appendChild(emptyState("详情加载失败", dock.detailError, [
        { label: "返回", onClick: function () { goBackFromTask(); } },
        { label: "重试", onClick: function () { loadDetail(dock.selectedId, { force: true }); } }
      ]));
      return;
    }
    var campaign = dock.detail && dock.detail.campaign;
    if (!campaign) {
      body.appendChild(emptyState("还没有任务", "起一个 campaign 或回到总览。", [{ label: "返回组织", onClick: function () { goView("projectOwner"); } }]));
      return;
    }
    appendIf(body, renderCurrentTaskBar(campaign));
    appendIf(body, renderDetailHead(campaign));
    // W70-1/W70-3：当前阻断（含分类/下一步/历史只读）与预算状态/续额。
    appendIf(body, renderBlockedBanner(campaign));
    appendIf(body, renderBudgetSection(campaign));
    appendIf(body, renderOrgSection(campaign));
    appendIf(body, renderActionRow(campaign));
    if (dock.actionError) body.appendChild(h("div", "ac-error-text", dock.actionError));
    if (dock.detailError) {
      var banner = errorBanner(dock.detailError, function () { loadDetail(campaign.id, { force: true }); });
      if (banner) body.appendChild(banner);
    }
    if (campaign.terminal) body.appendChild(h("div", "ac-inline-note", "任务已结束：面板只读，不提供控制写操作。"));
    if (campaign.risk === "r3") body.appendChild(h("div", "ac-warn-note", "r3 不可逆：批准必须由人类在「待决策」卡片里显式给出；未回复不等于同意。"));
    else if (campaign.approvalPlan && campaign.approvalPlan.requiresHuman) body.appendChild(h("div", "ac-warn-note", "该任务的审批计划包含需要人类批准的动作。"));
    appendIf(body, renderApprovalSection(campaign));
    appendIf(body, renderAutonomySection(campaign));
    appendIf(body, renderManualsSection(campaign));
    appendIf(body, renderDetailTabs());
    if (dock.detailTab === "lanes") {
      appendIf(body, renderLanesTab());
      // 首次渲染时泳道布局尚未完成，等一帧再画依赖边（此前只在 resize 时画）。
      win.setTimeout(function () {
        if (dock.destroyed || !dock.root) return;
        var wrap = dock.root.querySelector(".ac-lanes-wrap");
        if (wrap) drawLaneEdges(wrap);
      }, 0);
    }
    else if (dock.detailTab === "nodes") appendIf(body, renderNodesTab());
    else if (dock.detailTab === "hierarchy") appendIf(body, renderHierarchyTab());
    else if (dock.detailTab === "constraints") appendIf(body, renderConstraintsTab());
    else if (dock.detailTab === "history") appendIf(body, renderHistoryTab());
    else appendIf(body, renderOverview(campaign));
  }

  function renderDetailHead(campaign) {
    var head = h("div", "ac-detail-head");
    var top = h("div", "ac-detail-top");
    // W63：记住真实来源——从组织首页点进来的终态摘要回到组织首页；从项目负责人详情点进来的回到原项目负责人详情（筛选/展开态保留）。
    top.appendChild(h("span", "ac-detail-title", campaign.objective || "(无目标)"));
    var statusText = campaign.statusKnown === false ? (campaign.status || "未知状态") : statusLabel(campaign.status);
    top.appendChild(badge(statusText, campaignTone(campaign.status)));
    // 0012：交付生命周期（delivered 待验收 / accepted / rejected）与状态并存展示。
    var delivery = campaignDelivery(campaign);
    if (delivery.state !== "working") {
      var deliveryBadge = badge("交付：" + delivery.label, delivery.state === "delivered" ? "warn" : (delivery.state === "accepted" ? "ok" : "bad"));
      deliveryBadge.setAttribute("data-delivery-state", delivery.state);
      top.appendChild(deliveryBadge);
    }
    appendIf(top, campaignArchivedBadge(campaign));
    var detailBlocked = campaignBlockedView(campaign);
    appendIf(top, blockedBadge(detailBlocked));
    if (detailBlocked) appendIf(top, blockCategoryBadge(detailBlocked, "detail-block-category"));
    adoptionBadges(campaign).forEach(function (chip) { top.appendChild(chip); });
    if (campaign.stage) top.appendChild(badge("阶梯 " + campaign.stage, "mute"));
    if (campaign.topology) top.appendChild(badge(String(campaign.topology), "mute"));
    top.appendChild(permissionBadge(campaign.permission, campaign.permissionInferred));
    head.appendChild(top);
    var facts = h("div", "ac-facts");
    addFact(facts, "单元", campaign.units);
    addFact(facts, "节点", String(campaign.nodeCount) + (campaign.counts ? "（" + nodeCountsText(campaign.counts) + "）" : ""));
    addFact(facts, "工作区", campaign.workspace ? shortPath(campaign.workspace) : "—");
    addFact(facts, "项目负责人", supervisorFullText(campaign));
    var projectOwner = campaignProjectOwnerOf(campaign);
    if (projectOwner) addFact(facts, "项目负责人", (projectOwner.name || (projectOwner.sessionId ? String(projectOwner.sessionId).slice(-8) : (projectOwner.projectOwnerId || "—"))) + (projectOwner.role === "temp" ? "（临时）" : "") + (projectOwner.state ? " · " + (PROJECT_OWNER_STATE_LABELS[projectOwner.state] || projectOwner.state) : ""));
    if (delivery.deliveredAt) addFact(facts, "交付", delivery.label + " · " + timeAgo(delivery.deliveredAt));
    addFact(facts, "执行版本", executionRevisionText());
    addFact(facts, "约束版本", constraintRevisionText());
    addFact(facts, "自主度", campaign.autonomy || "—");
    addFact(facts, "风险", campaign.risk || "—");
    addFact(facts, "Token", pmFormatTokens(campaign.tokens.input + campaign.tokens.output));
    // W70-1：验收结论与修复轮次（仅已投影字段）。
    var accFact = acceptanceBadgeFor(campaign, "campaign-acceptance-fact");
    if (accFact) {
      var accRow = addFact(facts, "验收", "");
      accRow.setAttribute("data-field", "campaign-acceptance-row");
      var accVal = accRow.childNodes && accRow.childNodes.length ? accRow.childNodes[accRow.childNodes.length - 1] : accRow;
      accVal.appendChild(accFact);
    }
    var fixText = fixRoundsText(campaign);
    if (fixText) {
      var fixRow = addFact(facts, "修复轮次", fixText);
      fixRow.setAttribute("data-field", "campaign-fix-rounds");
    }
    // W71：预设 / 有效 canary / maxFixRounds 来源（缺失字段整行省略，不猜）。
    campaignPlanRows(campaign).forEach(function (item) {
      var planRow = addFact(facts, item.key, item.value);
      planRow.setAttribute("data-field", item.field);
    });
    // P0：P0 汇报要人类确认，未确认数直接进入 facts，避免要展开报告列表才知道。
    if (Array.isArray(campaign.reports) && campaign.reports.length) {
      var unacked = unackedP0Count(campaign);
      var ackFact = addFact(facts, "未确认汇报", fmtNum(unacked));
      if (unacked > 0) {
        ackFact.setAttribute("data-warn", "true");
        ackFact.title = "P0 汇报需要人类点「确认已读」；未确认会一直计入停批判断";
      }
    }
    // P2-11：容量/队列只在服务端给出 runtime 时展示；字段缺失就省略整行，不猜默认值。
    var runtime = campaign.runtime && typeof campaign.runtime === "object" ? campaign.runtime : null;
    var capacity = runtime && runtime.capacity && typeof runtime.capacity === "object" ? runtime.capacity : null;
    if (capacity) {
      var capBits = [];
      if (capacity.inUse !== undefined || capacity.effectiveK !== undefined) {
        capBits.push("容量 " + num(capacity.inUse) + "/" + num(capacity.effectiveK));
      }
      if (capacity.queued !== undefined) capBits.push("队列 " + fmtNum(num(capacity.queued)));
      if (runtime.deliveryPending !== undefined) capBits.push("投递待发 " + fmtNum(num(runtime.deliveryPending)));
      if (capBits.length) addFact(facts, "容量", capBits.join(" · "));
    }
    addFact(facts, "更新", dateTimeText(campaign.updatedAt || campaign.createdAt));
    head.appendChild(facts);
    var row = h("div", "ac-detail-actions");
    row.appendChild(btn("复制 ID", "ac-btn-sm", function () { copyText(campaign.id, "任务 ID 已复制"); }));
    if (projectOwner && projectOwner.sessionId) {
      row.appendChild(btn("回到项目负责人会话", "ac-btn-sm", function () { jumpToSession(projectOwner.sessionId); }));
    } else if (campaign.supervisor && campaign.supervisor.sessionId) {
      row.appendChild(btn("回到会话", "ac-btn-sm", function () { jumpToSession(campaign.supervisor.sessionId); }));
    }
    // P2-12：导出是可逆的本地动作，但仍要求人类填绝对目录 + confirm:true（服务端还会校验前缀）。
    row.appendChild(btn("导出", "ac-btn-sm", function () { openExportForm(campaign); }));
    row.appendChild(btn("刷新", "ac-btn-sm", function () { loadDetail(campaign.id, { force: true }); }));
    // W70-2：任务归档/放弃/解除归档入口（仅面板验证人类；后端 requireVerifiedHuman 兜底）。
    if (panelHumanVerified()) {
      var archBusy = dock.campaignArchiveBusy;
      var archArchived = campaignIsArchived(campaign);
      var archBtn;
      if (archArchived) {
        archBtn = btn(archBusy && archBusy.kind === "unarchive" ? "解除归档中…" : "解除归档", "ac-btn-sm", function () { setCampaignArchiveConfirm(campaign, "unarchive", 1); });
        archBtn.setAttribute("data-field", "campaign-unarchive-btn");
        if (archBusy) archBtn.disabled = true;
        row.appendChild(archBtn);
      } else {
        archBtn = btn(archBusy && archBusy.kind === "archive" ? "归档中…" : "归档", "ac-btn-sm", function () { setCampaignArchiveConfirm(campaign, "archive", 1); });
        archBtn.setAttribute("data-field", "campaign-archive-btn");
        if (archBusy) archBtn.disabled = true;
        row.appendChild(archBtn);
        if (!campaign.terminal) {
          var abandonBtn = btn(archBusy && archBusy.kind === "abandon" ? "放弃中…" : "放弃并归档", "ac-btn-sm ac-btn-danger", function () { setCampaignArchiveConfirm(campaign, "abandon", 1); });
          abandonBtn.setAttribute("data-field", "campaign-abandon-btn");
          if (archBusy) abandonBtn.disabled = true;
          row.appendChild(abandonBtn);
        }
      }
    }
    head.appendChild(row);
    appendIf(head, renderCampaignArchiveConfirm(campaign));
    if (dock.campaignArchiveNotice) {
      var archNote = h("div", "ac-inline-note ac-archive-notice", dock.campaignArchiveNotice);
      archNote.setAttribute("data-field", "campaign-archive-notice");
      head.appendChild(archNote);
    }
    if (dock.campaignArchiveError) {
      var archErr = h("div", "ac-error-text", dock.campaignArchiveError);
      archErr.setAttribute("data-field", "campaign-archive-error");
      head.appendChild(archErr);
    }
    appendIf(head, renderExportForm(campaign));
    return head;
  }

  // ---------- W70-2：归档确认对话框（内联 alertdialog；abandon 二次确认） ----------
  function renderCampaignArchiveConfirm(campaign) {
    var confirm = dock.campaignArchiveConfirm;
    if (!confirm || !campaign || confirm.campaignId !== campaign.id) return null;
    var kind = confirm.kind;
    var wrap = h("div", "ac-confirm-dialog");
    wrap.setAttribute("role", "alertdialog");
    wrap.setAttribute("aria-modal", "false");
    wrap.setAttribute("data-field", "campaign-archive-confirm");
    wrap.setAttribute("data-kind", kind);
    wrap.setAttribute("data-step", String(confirm.step || 1));
    wrap.setAttribute("data-campaign-id", campaign.id);
    var title = kind === "archive" ? "确认归档任务？" : (kind === "unarchive" ? "确认解除归档？" : (confirm.step === 2 ? "二次确认：放弃并归档（不可撤销）" : "放弃并归档：不可撤销操作"));
    wrap.appendChild(h("div", "ac-confirm-title", title));
    var text = "";
    if (kind === "archive") text = "归档后该任务默认不再出现在活跃列表；证据、账本与历史保留，可随时在「历史/已归档」解除归档。";
    else if (kind === "unarchive") text = "解除归档后该任务会重新出现在活跃列表；已取消或终态的任务不会恢复运行。";
    else if (confirm.step === 2) text = "二次确认：将立即取消该任务并归档。取消不可撤销；证据与账本保留，但该任务不再默认显示。";
    else text = "放弃并归档会取消该任务并归档：取消不可撤销，证据与账本保留但不再默认显示。此操作还需一次二次确认。";
    var textEl = h("div", "ac-confirm-text" + (kind === "abandon" ? " ac-confirm-danger" : ""), text);
    textEl.setAttribute("data-field", "campaign-archive-confirm-text");
    wrap.appendChild(textEl);
    var field = h("label", "ac-field");
    field.appendChild(h("span", "ac-field-label", kind === "abandon" ? "放弃原因（可选，写入归档记录）" : "原因/备注（可选）"));
    var input = h("input", "ac-input");
    input.type = "text";
    input.setAttribute("data-field", "campaign-archive-reason");
    input.setAttribute("placeholder", "可选：填写归档原因");
    input.value = dock.campaignArchiveReason || "";
    input.addEventListener("input", function () { dock.campaignArchiveReason = input.value; });
    field.appendChild(input);
    wrap.appendChild(field);
    if (dock.campaignArchiveError) {
      var err = h("div", "ac-error-text", dock.campaignArchiveError);
      err.setAttribute("data-field", "campaign-archive-error");
      wrap.appendChild(err);
    }
    var actions = h("div", "ac-create-row");
    var busy = dock.campaignArchiveBusy;
    if (kind === "abandon" && confirm.step !== 2) {
      var nextBtn = btn("继续（二次确认）", "ac-btn-danger ac-btn-sm", function () {
        if (!dock.campaignArchiveConfirm) return;
        dock.campaignArchiveConfirm.step = 2;
        render();
      });
      nextBtn.setAttribute("data-field", "campaign-abandon-next");
      if (busy) nextBtn.disabled = true;
      actions.appendChild(nextBtn);
    } else {
      var confirmLabel = kind === "archive" ? "确认归档" : (kind === "unarchive" ? "确认解除归档" : "确认放弃并归档（不可撤销）");
      var okBtn = btn(busy ? "提交中…" : confirmLabel, (kind === "abandon" ? "ac-btn-danger " : "ac-btn-primary ") + "ac-btn-sm", function () { submitCampaignArchive(kind, campaign); });
      okBtn.setAttribute("data-field", kind === "archive" ? "campaign-archive-confirm-btn" : (kind === "unarchive" ? "campaign-unarchive-confirm-btn" : "campaign-abandon-confirm-btn"));
      if (busy) okBtn.disabled = true;
      actions.appendChild(okBtn);
    }
    var cancelBtn = btn("取消", "ac-btn-sm", function () { cancelCampaignArchiveConfirm(); });
    cancelBtn.setAttribute("data-field", "campaign-archive-cancel-btn");
    actions.appendChild(cancelBtn);
    wrap.appendChild(actions);
    return wrap;
  }

  // ---------- W70-1：当前阻断 + 历史阻断（只读） ----------
  function renderBlockedBanner(campaign) {
    var block = campaignBlockedView(campaign);
    var history = campaignBlockedHistory(campaign);
    if (!block && !history.length) return null;
    var wrap = h("div", "ac-preview ac-blocked-banner");
    wrap.setAttribute("data-field", "blocked-banner");
    wrap.setAttribute("data-blocked-current", block ? "true" : "false");
    var head = h("div", "ac-section-title", block ? "当前阻断" + (block.category ? " · " + blockCategoryLabel(block.category) : "") : "当前无阻断（历史仅作只读参考）");
    wrap.appendChild(head);
    if (block) {
      var cur = h("div", "ac-preview-body");
      cur.setAttribute("data-field", "blocked-current");
      var catRow = h("div", "ac-preview-row");
      catRow.appendChild(h("span", "ac-preview-k", "阻断分类"));
      appendIf(catRow, blockCategoryBadge(block, "blocked-current-category"));
      cur.appendChild(catRow);
      if (block.code) {
        var codeRow = h("div", "ac-preview-row");
        codeRow.setAttribute("data-field", "blocked-code");
        codeRow.appendChild(h("span", "ac-preview-k", "code"));
        codeRow.appendChild(h("span", null, block.code));
        cur.appendChild(codeRow);
      }
      var reasonRow = h("div", "ac-preview-row");
      reasonRow.setAttribute("data-field", "blocked-reason");
      reasonRow.appendChild(h("span", "ac-preview-k", "原因"));
      reasonRow.appendChild(h("span", null, block.reason || "—"));
      cur.appendChild(reasonRow);
      if (block.nodeId) cur.appendChild(h("div", "ac-preview-row", "受影响节点：" + block.nodeId));
      var nextText = blockedNextActionText(block);
      if (nextText) {
        var nextRow = h("div", "ac-preview-row");
        nextRow.setAttribute("data-field", "blocked-next-action");
        nextRow.appendChild(h("span", "ac-preview-k", "下一步"));
        nextRow.appendChild(h("span", null, nextText));
        cur.appendChild(nextRow);
      }
      if (typeof block.retryable === "boolean") cur.appendChild(h("div", "ac-preview-row", "可重试：" + (block.retryable ? "是" : "否")));
      if (block.fixRound !== undefined && block.fixRound !== null) cur.appendChild(h("div", "ac-preview-row", "修复轮次：" + String(block.fixRound)));
      if (block.attempt !== undefined && block.attempt !== null) cur.appendChild(h("div", "ac-preview-row", "尝试：" + String(block.attempt) + (block.attemptId ? "（" + block.attemptId + "）" : "")));
      if (block.at) cur.appendChild(h("div", "ac-preview-row", "发生于：" + shortTimeText(block.at)));
      if (Array.isArray(block.fixHints) && block.fixHints.length) {
        var hints = h("div", "ac-preview-row");
        hints.setAttribute("data-field", "blocked-fix-hints");
        hints.appendChild(h("span", "ac-preview-k", "修复提示"));
        hints.appendChild(h("span", null, block.fixHints.join("；")));
        cur.appendChild(hints);
      }
      if (block.evidence && typeof block.evidence === "object") {
        var evText = "";
        try { evText = JSON.stringify(block.evidence); } catch (error) { evText = ""; }
        if (evText) {
          var evRow = h("div", "ac-preview-row");
          evRow.setAttribute("data-field", "blocked-evidence");
          evRow.appendChild(h("span", "ac-preview-k", "证据"));
          evRow.appendChild(h("span", "ac-mono", evText.length > 240 ? evText.slice(0, 240) + "…" : evText));
          cur.appendChild(evRow);
        }
      }
      wrap.appendChild(cur);
    }
    if (history.length) {
      var details = h("details", "ac-blocked-history");
      details.setAttribute("data-field", "blocked-history");
      var summary = h("summary", null, "历史阻断（只读 " + history.length + "）");
      details.appendChild(summary);
      history.slice().reverse().forEach(function (item, idx) {
        var line = h("div", "ac-preview-row ac-history-item", blockedHistorySummary(item));
        line.setAttribute("data-field", "blocked-history-item");
        line.setAttribute("data-history-index", String(idx));
        details.appendChild(line);
      });
      wrap.appendChild(details);
    }
    return wrap;
  }

  // ---------- W70-3：预算区块 + 人类续额表单 ----------
  function budgetRow(wrap, label, value, field, tone) {
    var row = h("div", "ac-budget-row");
    if (field) row.setAttribute("data-field", field);
    row.appendChild(h("span", "ac-budget-k", label));
    row.appendChild(h("span", "ac-budget-v" + (tone === "danger" ? " ac-node-err" : ""), value));
    wrap.appendChild(row);
    return row;
  }

  function renderBudgetSection(campaign) {
    var b = campaignBudget(campaign);
    if (!b) return null;
    var wrap = h("div", "ac-preview ac-budget-section");
    wrap.setAttribute("data-field", "budget-section");
    wrap.setAttribute("data-budget-status", b.status || "");
    var head = h("div", "ac-section-title", "预算与口径（token 软预算由本项目负责人自管）");
    head.setAttribute("data-field", "budget-section-title");
    wrap.appendChild(head);
    var statusLine = h("div", "ac-create-row");
    var statusChip = badge(budgetStatusText(b.status), budgetTone(b.status));
    statusChip.setAttribute("data-field", "detail-budget-status");
    statusChip.setAttribute("data-budget-status", b.status || "");
    statusLine.appendChild(statusChip);
    if (b.budgetN !== undefined && b.budgetN !== null) statusLine.appendChild(h("span", "ac-inline-note", "档位 budgetN=" + String(b.budgetN)));
    if (b.source) statusLine.appendChild(h("span", "ac-inline-note", "来源 " + String(b.source)));
    if (b.formulaVersion) statusLine.appendChild(h("span", "ac-inline-note", "公式 " + String(b.formulaVersion)));
    wrap.appendChild(statusLine);
    var grid = h("div", "ac-budget-grid");
    budgetRow(grid, "上限", budgetLimitsText(b), "budget-limits");
    budgetRow(grid, "已耗", budgetSpentText(b), "budget-spent");
    budgetRow(grid, "口径", "实时累计毛耗 = uncachedInput+cacheRead+cacheWrite+output（含 cacheRead）；token 软上限、阈值与 80%/100% 提醒都按同一实时累计计算。触顶/超限时点快照（spentAtTrip）只作历史留证，不等同当前已耗。", "budget-basis");
    var spent = b.spent && typeof b.spent === "object" ? b.spent : {};
    if (num(spent.unknownReceipts) > 0) {
      var unk = h("div", "ac-warn-note", "存在 unknown 回执 " + fmtNum(num(spent.unknownReceipts)) + " 笔：实际消耗可能更高，tokens 为已知下界。");
      unk.setAttribute("data-field", "budget-unknown");
      grid.appendChild(unk);
    }
    if (b.coverage && typeof b.coverage === "object") {
      var cov = b.coverage;
      var covText = (cov.reliable === true ? "可靠" : (cov.reliable === false ? "不可靠" : "未知")) + (cov.status ? "（" + String(cov.status) + "）" : "");
      var covBits = [];
      if (cov.unknownReceipts !== undefined) covBits.push("unknown 回执 " + fmtNum(num(cov.unknownReceipts)));
      if (cov.missingExpectations !== undefined) covBits.push("缺失期望 " + fmtNum(num(cov.missingExpectations)));
      if (cov.pendingExpectations !== undefined) covBits.push("待定期望 " + fmtNum(num(cov.pendingExpectations)));
      budgetRow(grid, "收据覆盖", covText + (covBits.length ? " · " + covBits.join(" · ") : ""), "budget-coverage");
    }
    var warnText = budgetWarningText(b);
    if (warnText) {
      var wEl = h("div", "ac-warn-note", "⚠ " + warnText);
      wEl.setAttribute("data-field", "budget-warning");
      grid.appendChild(wEl);
    }
    var status = String(b.status || "");
    if (status === "exceeded_blocked" || status === "exceeded_latched" || status === "exceeded") {
      var hardTrip = b.hardTrip && typeof b.hardTrip === "object" ? b.hardTrip : null;
      var exceedBits = ["budget_exceeded：墙钟硬上限（maxWallMs）触顶（" + budgetStatusText(status) + "）"];
      if (hardTrip && hardTrip.reason) exceedBits.push("原因 " + String(hardTrip.reason));
      else if (b.trippedReason) exceedBits.push("原因 " + String(b.trippedReason));
      if (Array.isArray(b.triggerDims) && b.triggerDims.length) exceedBits.push("触发维度 " + b.triggerDims.map(String).join("/"));
      var hardAt = hardTrip && hardTrip.at ? hardTrip.at : b.trippedAt;
      if (hardAt) exceedBits.push("触顶于 " + shortTimeText(hardAt));
      if (hardTrip && hardTrip.spentAtTrip) {
        exceedBits.push("触顶时点快照（非当前累计）tokens " + budgetNumText(hardTrip.spentAtTrip.tokens) + "（unknown " + budgetNumText(hardTrip.spentAtTrip.unknownReceipts) + " 笔）");
      }
      var overText = budgetOverrunText(b);
      if (overText) exceedBits.push(overText);
      exceedBits.push("硬上限：仅墙钟 maxWallMs（tokens 已改为软预算，不参与停批）；需人类复核/调整墙钟");
      var exEl = h("div", "ac-node-err", exceedBits.join(" · "));
      exEl.setAttribute("data-field", "budget-exceeded");
      grid.appendChild(exEl);
    }
    var soft = b.softExceeded && typeof b.softExceeded === "object" ? b.softExceeded : null;
    if (status === "soft_exceeded" || soft) {
      var tb = b.tokenBudget && typeof b.tokenBudget === "object" ? b.tokenBudget : {};
      var softLimit = soft && soft.limit !== undefined && soft.limit !== null ? soft.limit : tb.limit;
      var softLive = tb.spentTokens !== undefined && tb.spentTokens !== null ? tb.spentTokens : spent.tokens;
      var softOver = soft && soft.liveOverrunTokens !== undefined && soft.liveOverrunTokens !== null ? soft.liveOverrunTokens : tb.overrunTokens;
      var softBits = ["soft_exceeded：软超预算 · 继续中"];
      softBits.push("token 软上限 " + budgetNumText(softLimit) + " · 当前实时累计毛耗（含 cacheRead）tokens " + budgetNumText(softLive) + "（超出 " + budgetNumText(softOver) + "）");
      if (soft && soft.spentAtTrip && soft.spentAtTrip.tokens !== undefined) softBits.push("超限时点快照 tokens " + budgetNumText(soft.spentAtTrip.tokens) + "（非当前累计，仅历史留证）");
      softBits.push("不阻断派发/claim、不置 blocked/paused、不产生 awaiting_human/P0、不等待用户；token 软上限在交办时通过 boundary.maxTokens 声明（如需调整请由人类在负责人会话说明，由你调用 cluster_user_action，或在面板处理，或按当前任务边界与项目规则处理）");
      var softEl = h("div", "ac-warn-note", softBits.join(" · "));
      softEl.setAttribute("data-field", "budget-soft-exceeded");
      grid.appendChild(softEl);
    }
    if (status === "legacy_blocked") {
      var legEl = h("div", "ac-node-err", "legacy_blocked：历史 blocked(budget_exceeded) 仍阻断，未自动恢复；当前公开工具不提供预算恢复/调整动作，该状态需人类复核/决定或按当前任务边界与项目规则处理。墙钟硬阻断不可由 agent 恢复。");
      legEl.setAttribute("data-field", "budget-legacy-blocked");
      grid.appendChild(legEl);
    }
    if (b.suggestions !== null && b.suggestions !== undefined) {
      var sugText = "";
      try { sugText = typeof b.suggestions === "string" ? b.suggestions : JSON.stringify(b.suggestions); } catch (error) { sugText = ""; }
      if (sugText) {
        var sEl = h("div", "ac-inline-note", "服务端建议档位（只读，不自动放行；token 软上限在交办时通过 boundary.maxTokens 声明，墙钟硬上限仍须人类）：" + (sugText.length > 200 ? sugText.slice(0, 200) + "…" : sugText));
        sEl.setAttribute("data-field", "budget-suggestions");
        grid.appendChild(sEl);
      }
    }
    if (b.adjustRevision !== undefined && b.adjustRevision !== null) budgetRow(grid, "调整版本", String(b.adjustRevision), "budget-adjust-revision");
    wrap.appendChild(grid);
    if (dock.budgetNotice) {
      var notice = h("div", "ac-inline-note", dock.budgetNotice);
      notice.setAttribute("data-field", "budget-notice");
      wrap.appendChild(notice);
    }
    var actions = h("div", "ac-create-row");
    if (panelHumanVerified()) {
      if (campaignIsArchived(campaign)) {
        actions.appendChild(h("span", "ac-inline-note", "任务已归档：解除归档后可调整预算。"));
      } else if (campaign.terminal) {
        actions.appendChild(h("span", "ac-inline-note", "任务已结束：预算只读，不可调整。"));
      } else {
        var open = dock.budgetForm && dock.budgetForm.campaignId === campaign.id;
        var adjustBtn = btn(open ? "收起调整预算" : "调整预算（人类可选）", "ac-btn-sm", function () { openBudgetForm(campaign); });
        adjustBtn.setAttribute("data-field", "budget-adjust-open");
        adjustBtn.setAttribute("aria-expanded", open ? "true" : "false");
        actions.appendChild(adjustBtn);
      }
    }
    if (actions.childNodes.length) wrap.appendChild(actions);
    if (dock.budgetForm && dock.budgetForm.campaignId === campaign.id) appendIf(wrap, renderBudgetForm(campaign));
    return wrap;
  }

  function renderBudgetForm(campaign) {
    var form = dock.budgetForm;
    if (!form || form.campaignId !== campaign.id) return null;
    var wrap = h("div", "ac-preview ac-budget-form");
    wrap.setAttribute("data-field", "budget-form");
    wrap.appendChild(h("div", "ac-section-title", "人类可选调整（token 软上限在交办时通过 boundary.maxTokens 声明）"));
    wrap.appendChild(h("div", "ac-inline-note", "此处保留人类同源 POST /api/campaign/budget/adjust 的可选复核入口：历史预算阻断与 token 软上限调整由人类在此复核，通常只需在确实要调整 maxWallMs 硬墙时使用；绝对新上限+理由，墙钟降低到已耗时以下需勾选 confirmLower（token 降低不再需确认）。"));
    var grid = h("div", "ac-form-grid");
    function numberField(fieldKey, label, value, placeholder, testField) {
      var f = h("label", "ac-field");
      f.appendChild(h("span", "ac-field-label", label));
      var input = h("input", "ac-input");
      input.type = "number";
      input.min = "1";
      input.step = "1";
      input.setAttribute("data-field", testField);
      input.setAttribute("placeholder", placeholder);
      input.value = value === undefined || value === null ? "" : String(value);
      input.addEventListener("input", function () { form[fieldKey] = input.value; });
      f.appendChild(input);
      return f;
    }
    grid.appendChild(numberField("maxTotalTokens", "新 token 软上限（绝对值；软预算，不阻断）", form.maxTotalTokens, "例如 500000", "budget-max-tokens"));
    grid.appendChild(numberField("maxWallMs", "新墙钟硬上限（毫秒，绝对值）", form.maxWallMs, "例如 1800000", "budget-max-wall"));
    var reasonField = h("label", "ac-field ac-field-full");
    reasonField.appendChild(h("span", "ac-field-label", "理由（必填，≤500 字符）"));
    var reasonInput = h("input", "ac-input");
    reasonInput.type = "text";
    reasonInput.setAttribute("data-field", "budget-reason");
    reasonInput.setAttribute("placeholder", "例如：人类复核后调整墙钟硬上限，或确认取消 token 软预算");
    reasonInput.value = form.reason || "";
    reasonInput.addEventListener("input", function () { form.reason = reasonInput.value; });
    reasonField.appendChild(reasonInput);
    grid.appendChild(reasonField);
    var checkField = h("label", "ac-field ac-field-full ac-check-row");
    var check = h("input", null);
    check.type = "checkbox";
    check.setAttribute("data-field", "budget-confirm-lower");
    check.checked = form.confirmLower === true;
    check.addEventListener("change", function () { form.confirmLower = check.checked === true; });
    checkField.appendChild(check);
    checkField.appendChild(h("span", "ac-check", "若新墙钟硬上限低于当前上限或已耗时，我确认降低（confirmLower；仅墙钟硬上限需要，服务端仍会校验）"));
    grid.appendChild(checkField);
    wrap.appendChild(grid);
    if (form.error) {
      var err = h("div", "ac-error-text", form.error);
      err.setAttribute("data-field", "budget-form-error");
      wrap.appendChild(err);
    }
    if (form.result) {
      var ok = h("div", "ac-inline-note", "预算已调整：" + budgetStatusText(form.result.status) + " · " + budgetSummaryLine(form.result));
      ok.setAttribute("data-field", "budget-form-result");
      wrap.appendChild(ok);
    }
    var actions = h("div", "ac-create-row");
    var submit = btn(form.busy ? "提交中…" : "提交调整", "ac-btn-primary ac-btn-sm", function () { submitBudgetForm(campaign); });
    submit.setAttribute("data-field", "budget-adjust-submit");
    if (form.busy) submit.disabled = true;
    actions.appendChild(submit);
    var cancel = btn("取消", "ac-btn-sm", function () { closeBudgetForm(); });
    cancel.setAttribute("data-field", "budget-adjust-cancel");
    actions.appendChild(cancel);
    wrap.appendChild(actions);
    return wrap;
  }

  // 导出只需要一个绝对目录；默认填任务工作区，人类可改。面板不拼文件、不判断可否导出。
  function openExportForm(campaign) {
    if (!dock.exportForm) {
      dock.exportForm = {
        dir: (campaign && campaign.workspace && campaign.workspace.path) || "",
        busy: false,
        error: null,
        result: null
      };
    } else {
      dock.exportForm = null;
    }
    render();
  }

  function renderExportForm(campaign) {
    var form = dock.exportForm;
    if (!form) return null;
    var wrap = h("div", "ac-preview ac-export-form");
    wrap.setAttribute("data-field", "export-form");
    wrap.appendChild(h("div", "ac-section-title", "导出 campaign 归档"));
    var note = h("div", "ac-inline-note", "目标目录必须是绝对路径，且位于任务工作区内（服务端会校验）。只导出投影/账本/计划/约束 hash，不含节点正文除非服务端支持。");
    wrap.appendChild(note);
    var grid = h("div", "ac-form-grid");
    var field = h("label", "ac-field");
    field.appendChild(h("span", "ac-field-label", "目标目录（绝对路径）"));
    var input = h("input", "ac-input");
    input.setAttribute("data-field", "export-dir");
    input.type = "text";
    input.placeholder = "/absolute/path/under/workspace";
    input.value = form.dir || "";
    input.addEventListener("input", function () { form.dir = input.value; });
    field.appendChild(input);
    grid.appendChild(field);
    wrap.appendChild(grid);
    if (form.error) wrap.appendChild(h("div", "ac-error-text", form.error));
    if (form.result) {
      var detail = form.result.result && typeof form.result.result === "object" ? form.result.result : null;
      var where = form.result.targetDir || (detail && detail.dir) || form.dir;
      var counts = detail && detail.counts && typeof detail.counts === "object" ? detail.counts : null;
      var okText = "已导出到 " + where
        + (counts ? "（" + Object.keys(counts).map(function (key) { return key + " " + counts[key]; }).join(" · ") + "）" : "");
      wrap.appendChild(h("div", "ac-inline-note", okText));
    }
    var actions = h("div", "ac-create-row");
    actions.appendChild(btn(form.busy ? "导出中…" : "导出", "ac-btn-primary ac-btn-sm", function () {
      if (form.busy) return;
      var dir = String(form.dir || "").trim();
      if (!dir || dir.charAt(0) !== "/") { form.error = "请填绝对目录（以 / 开头）"; render(); return; }
      form.busy = true;
      form.error = null;
      form.result = null;
      render();
      api("/api/export", { method: "POST", body: { id: campaign.id, targetDir: dir, confirm: true } }).then(function (result) {
        form.busy = false;
        if (!result || result.ok === false) {
          form.error = actionErrorText({ message: pickErrorText(result, 200) || "export_failed" });
          notify("导出失败：" + form.error, "bad");
          render();
          return;
        }
        form.result = result;
        notify("已导出 campaign 归档", "ok");
        render();
      }).catch(function (error) {
        form.busy = false;
        form.error = actionErrorText(error);
        notify("导出失败：" + form.error, "bad");
        render();
      });
    }));
    actions.appendChild(btn("关闭", "ac-btn-sm", function () { dock.exportForm = null; render(); }));
    wrap.appendChild(actions);
    return wrap;
  }

  function renderActionRow(campaign) {
    var row = h("div", "ac-actions");
    var ids = Array.isArray(campaign.actionIds) ? campaign.actionIds : [];
    function controlButton(id, label, cls, handler) {
      if (ids.indexOf(id) < 0) return;
      var button = btn(label, cls || "ac-btn-sm", handler);
      if (dock.actionBusy === id) { button.disabled = true; button.textContent = "提交中…"; }
      row.appendChild(button);
    }
    controlButton("pause", "暂停", "ac-btn-sm", function () { control("pause"); });
    controlButton("resume", "恢复", "ac-btn-sm", function () { control("resume"); });
    controlButton("retry", "重试", "ac-btn-sm", function () { control("retry"); });
    controlButton("add-constraint", "补充约束", "ac-btn-sm", function () { openConstraintForm("add", null); });
    if (ids.indexOf("cancel") >= 0) {
      row.appendChild(btn(dock.confirmCancel ? "确认取消？" : "取消任务", "ac-btn-danger ac-btn-sm", function () { requestCancel(); }));
    }
    controlButton("delete", dock.confirmDelete ? "确认删除？" : "删除", "ac-btn-danger ac-btn-sm", function () { requestDelete(); });
    row.appendChild(h("span", "ac-inline-note", "不可逆动作在「待决策」卡片里确认；这里只放可逆控制。"));
    return row;
  }

  function approveNow(approval, campaign) {
    if (!approval || dock.approval.busy) return;
    if (!approval.actionable) {
      notify("该审批已过期或状态已变化，刷新后再试", "warn");
      loadState({ quiet: true }).then(function () { return loadAttention({ force: true }); });
      return;
    }
    var target = campaign || (dock.detail && dock.detail.campaign);
    if (!target) { notify("详情未加载，先打开任务详情", "warn"); return; }
    dock.approval.busy = approval.requestId;
    dock.approval.error = null;
    render();
    api("/api/approve", { method: "POST", body: { id: target.id } }).then(function (result) {
      dock.approval.busy = null;
      if (!result || result.ok === false) {
        dock.approval.error = actionErrorText({ message: pickErrorText(result, 200) || "approve_failed" });
        render();
        return;
      }
      notify("已按当前范围批准（人类）", "ok");
      releaseFocus();
      // 先等 /api/state 落地，再按新的 attention 计数拉明细；并发会让旧候选把
      // 已批准的任务重新塞回待决策列表。
      loadState({ quiet: true }).then(function () { return loadAttention({ force: true }); });
    }).catch(function (error) {
      dock.approval.busy = null;
      dock.approval.error = actionErrorText(error);
      render();
    });
  }

  function beginRevise(approval) {
    dock.approval.reviseId = approval.requestId;
    dock.approval.scopeText = typeof approval.scope === "string"
      ? approval.scope
      : JSON.stringify(approval.scope || "", null, 2);
    dock.approval.error = null;
    render();
  }

  function submitRevise(approval, campaign) {
    if (dock.approval.busy) return;
    // 审批 scope 在引擎里是范围文本（如目标摘要），不是必须的 JSON 对象；
    // 面板只做传输，不在客户端发明结构。允许人类写收窄后的纯文本范围。
    var scope = String(dock.approval.scopeText || "").trim();
    if (!scope) { dock.approval.error = "范围不能为空；可写收窄后的工作区/写入范围说明"; render(); return; }
    var target = campaign || (dock.detail && dock.detail.campaign);
    if (!target) return;
    dock.approval.busy = approval.requestId;
    dock.approval.error = null;
    render();
    api("/api/approve", { method: "POST", body: { id: target.id, scope: scope } }).then(function (result) {
      dock.approval.busy = null;
      if (!result || result.ok === false) {
        dock.approval.error = actionErrorText({ message: pickErrorText(result, 200) || "approve_failed" });
        render();
        return;
      }
      dock.approval.reviseId = null;
      notify("已按调整后的范围批准", "ok");
      releaseFocus();
      refreshNow(true);
      loadAttention(true);
    }).catch(function (error) {
      dock.approval.busy = null;
      dock.approval.error = actionErrorText(error);
      render();
    });
  }

  function abandonNow(approval, campaign) {
    if (!approval || dock.approval.busy) return;
    if (dock.approval.abandonId !== approval.requestId) {
      dock.approval.abandonId = approval.requestId;
      dock.approval.error = null;
      render();
      window.setTimeout(function () {
        if (!dock || dock.destroyed) return;
        if (dock.approval.abandonId === approval.requestId) { dock.approval.abandonId = null; render(); }
      }, 4000);
      return;
    }
    var target = campaign || (dock.detail && dock.detail.campaign);
    if (!target) return;
    dock.approval.abandonId = null;
    dock.approval.busy = approval.requestId;
    api("/api/control", { method: "POST", body: { id: target.id, action: "cancel" } }).then(function (result) {
      dock.approval.busy = null;
      if (!result || result.ok === false) {
        dock.approval.error = actionErrorText({ message: pickErrorText(result, 200) || "cancel_failed" });
        render();
        return;
      }
      notify("请求已取消 · 未执行任何写操作", "warn");
      releaseFocus();
      refreshNow(true);
      loadAttention(true);
    }).catch(function (error) {
      dock.approval.busy = null;
      dock.approval.error = actionErrorText(error);
      render();
    });
  }

  function requestCancel() {
    if (dock.actionBusy) return;
    if (!dock.confirmCancel) {
      dock.confirmCancel = true;
      render();
      window.setTimeout(function () {
        if (!dock || dock.destroyed) return;
        if (dock.confirmCancel) { dock.confirmCancel = false; render(); }
      }, 4000);
      return;
    }
    dock.confirmCancel = false;
    control("cancel");
  }

  // 删除不可撤销：第一次点击只进入 4 秒确认态，第二次才真正发 /api/control。
  function clearDeleteConfirm() {
    if (dock.confirmDeleteTimer) {
      win.clearTimeout(dock.confirmDeleteTimer);
      dock.confirmDeleteTimer = null;
    }
    dock.confirmDelete = false;
  }

  function requestDelete() {
    if (dock.actionBusy) return;
    if (!dock.confirmDelete) {
      clearDeleteConfirm();
      dock.confirmDelete = true;
      dock.confirmDeleteTimer = win.setTimeout(function () {
        dock.confirmDeleteTimer = null;
        dock.confirmDelete = false;
        if (!dock.destroyed) render();
      }, 4000);
      notify("删除不可撤销：4 秒内再点一次确认", "warn");
      return;
    }
    clearDeleteConfirm();
    control("delete");
  }

  function control(action) {
    var campaign = dock.detail && dock.detail.campaign;
    if (!campaign || dock.actionBusy) return;
    dock.actionBusy = action;
    dock.actionError = null;
    render();
    api("/api/control", { method: "POST", body: { id: campaign.id, action: action } }).then(function (result) {
      dock.actionBusy = null;
      if (!result || result.ok === false) {
        dock.actionError = actionErrorText({ message: pickErrorText(result, 200) || "control_failed" });
        render();
        return;
      }
      notify("控制指令已提交：" + action, "ok");
      refreshNow(true);
    }).catch(function (error) {
      dock.actionBusy = null;
      dock.actionError = actionErrorText(error);
      render();
    });
  }

  function approvalHistoryRow(item) {
    var row = h("div", "ac-history-item");
    row.appendChild(h("span", "ac-chip" + (item.state === "granted" ? " is-ok" : item.state === "expired" ? " is-warn" : " is-bad"), item.stateLabel || item.state));
    row.appendChild(h("span", null, "actor " + (item.approver || "—")));
    if (item.action) row.appendChild(h("span", null, String(item.action)));
    row.appendChild(h("span", null, dateTimeText(item.decidedAt || item.requestedAt)));
    if (item.scope) row.appendChild(h("span", null, "范围 " + writeScopeText(item.scope)));
    var revision = item.revision || (item.scope && item.scope.executionRevision) || null;
    if (revision) row.appendChild(h("span", null, "版本 " + shortId(revision)));
    return row;
  }

  function renderApprovalCard(approval, campaign) {
    if (!approval.actionable) return approvalHistoryRow(approval);
    var card = h("div", "ac-approval");
    card.appendChild(h("div", "ac-approval-title", "待批准" + (approval.action ? "：" + approval.action : "")));
    var facts = h("div", "ac-facts");
    addFact(facts, "执行版本", executionRevisionText());
    addFact(facts, "约束版本", constraintRevisionText());
    addFact(facts, "工作区", campaign.workspace ? shortPath(campaign.workspace) : "—");
    addFact(facts, "写入范围", writeScopeText(approval.scope));
    addFact(facts, "风险", approval.risk || campaign.risk || "—");
    addFact(facts, "过期", approval.expiresAt ? dateTimeText(approval.expiresAt) + (approval.expired ? "（已过期）" : "") : "—");
    addFact(facts, "请求时间", dateTimeText(approval.requestedAt));
    addFact(facts, "策略版本", approval.policyVersion || campaign.policyVersion || "—");
    card.appendChild(facts);
    if (approval.inputHash || approval.requestId) {
      card.appendChild(h("div", "ac-inline-note", "requestId " + shortId(approval.requestId) + (approval.inputHash ? " · inputHash " + String(approval.inputHash).slice(0, 16) : "")));
    }
    var actions = h("div", "ac-approval-actions");
    var busy = dock.approval.busy === approval.requestId;
    var approveLabel = busy ? "提交中…" : "批准当前范围";
    var approveButton = btn(approveLabel, "ac-btn-primary ac-btn-sm", function () { approveNow(approval, campaign); });
    approveButton.disabled = busy;
    actions.appendChild(approveButton);
    var reviseButton = btn("调整范围", "ac-btn-sm", function () { beginRevise(approval); });
    reviseButton.disabled = busy;
    actions.appendChild(reviseButton);
    actions.appendChild(btn(dock.approval.abandonId === approval.requestId ? "确认放弃？" : "放弃", "ac-btn-danger ac-btn-sm", function () { abandonNow(approval, campaign); }));
    card.appendChild(actions);
    if (dock.approval.reviseId === approval.requestId) {
      var editor = h("div", "ac-preview");
      editor.appendChild(h("div", "ac-preview-title", "调整批准范围（范围文本，收窄后写入 grant）"));
      var area = h("textarea", "ac-textarea");
      area.value = dock.approval.scopeText;
      area.addEventListener("input", function () { dock.approval.scopeText = area.value; });
      editor.appendChild(area);
      var editRow = h("div", "ac-approval-actions");
      editRow.appendChild(btn("按调整后的范围批准", "ac-btn-primary ac-btn-sm", function () { submitRevise(approval, campaign); }));
      editRow.appendChild(btn("取消", "ac-btn-sm", function () { dock.approval.reviseId = null; dock.approval.error = null; render(); }));
      editor.appendChild(editRow);
      card.appendChild(editor);
    }
    if (dock.approval.error) card.appendChild(h("div", "ac-error-text", dock.approval.error));
    card.appendChild(h("div", "ac-inline-note", "放弃 = 请求取消任务（服务端没有单独的 deny 路由）；批准会以人类身份写入 grant。"));
    return card;
  }

  function dedupeApprovals(all) {
    var latestGrant = Object.create(null);
    (Array.isArray(all) ? all : []).forEach(function (item) {
      if (item && item.requestId && item.state === "grant") latestGrant[item.requestId] = item;
    });
    return (Array.isArray(all) ? all : []).filter(function (item) {
      if (!item) return false;
      var key = item.requestId;
      if (!key) return true;
      // 同一 requestId 只保留最新 grant；旧代码曾同时写 granted 请求与 grant 两份。
      if (item.state === "grant") return latestGrant[key] === item;
      if (item.state === "granted" && latestGrant[key]) return false;
      return true;
    });
  }

  function renderApprovalSection(campaign) {
    var section = h("div", "ac-section");
    var all = dedupeApprovals(campaign.approvals);
    var pending = all.filter(function (item) { return item.state === "pending"; });
    var actionable = pending.filter(function (item) { return item.actionable; });
    var history = all.filter(function (item) { return item.state !== "pending"; });
    var head = h("div", "ac-section-title");
    head.appendChild(h("span", null, "审批"));
    head.appendChild(h("span", "ac-chip", "待批准 " + pending.length));
    if (history.length) head.appendChild(h("span", "ac-chip", "历史 " + history.length + "（只读）"));
    section.appendChild(head);
    if (campaign.approvalDetailMissing) {
      section.appendChild(h("div", "ac-warn-note", "服务端报告 " + campaign.pendingApprovals + " 个待审批，但明细未返回（approvalDetailMissing）；请回项目负责人会话处理。"));
      section.appendChild(btn("复制任务 ID", "ac-btn-sm", function () { copyText(campaign.id, "任务 ID 已复制"); }));
    }
    if (!pending.length) {
      section.appendChild(h("div", "ac-inline-note", campaign.terminal ? "任务已结束，无待批准项。" : "当前没有待批准项。"));
    }
    if (actionable.length) appendIf(section, renderApprovalCard(actionable[0], campaign));
    if (pending.length > actionable.length) {
      section.appendChild(h("div", "ac-inline-note", "另有 " + (pending.length - actionable.length) + " 个待批准项不可操作（已过期或状态未知），只读展示。"));
      pending.filter(function (item) { return !item.actionable; }).forEach(function (item) { section.appendChild(approvalHistoryRow(item)); });
    }
    if (history.length) {
      var details = h("details", "ac-details");
      details.setAttribute("data-key", "approval-history");
      details.appendChild(h("summary", null, "审批历史（只读 · " + history.length + "）"));
      history.forEach(function (item) { details.appendChild(approvalHistoryRow(item)); });
      section.appendChild(details);
    }
    return section;
  }

  function isAnswerableQuestionOption(option) {
    return Boolean(option && (option.effect === "approve" || option.effect === "revise" || option.effect === "abandon"));
  }

  function questionOwnerSessionId(campaign) {
    if (!campaign || typeof campaign !== "object") return null;
    var supervisor = campaign.supervisor;
    var projectOwner = campaign.projectOwner;
    var singleInterface = campaign.singleInterface;
    var owner = campaign.owner;
    return (supervisor && supervisor.sessionId)
      || (projectOwner && projectOwner.sessionId)
      || (singleInterface && singleInterface.sessionId)
      || (typeof owner === "string" ? owner : (owner && (owner.sessionId || owner.id)))
      || null;
  }

  function renderQuestionCard(question, campaign) {
    var card = h("div", "ac-question");
    var optionViews = (question.optionViews || []).filter(isAnswerableQuestionOption);
    card.appendChild(h("div", "ac-question-text", question.text || "(空问题)"));
    var meta = h("div", "ac-question-meta");
    meta.appendChild(h("span", null, question.stateLabel || question.state));
    meta.appendChild(h("span", null, question.kind || "question"));
    if (question.reversible === false) meta.appendChild(h("span", null, "不可逆"));
    if (question.expiresAt) meta.appendChild(h("span", null, "过期 " + dateTimeText(question.expiresAt)));
    if (question.nodeId) meta.appendChild(h("span", null, "节点 " + shortId(question.nodeId)));
    card.appendChild(meta);
    if (question.historical) {
      var answerText = question.answer === null || question.answer === undefined ? "—" : (typeof question.answer === "string" ? question.answer : JSON.stringify(question.answer));
      card.appendChild(h("div", "ac-question-meta", "回答：" + answerText + " · " + (question.answeredBy || "—") + " · " + dateTimeText(question.answeredAt)));
      return card;
    }
    var legacyOptions = question.legacyOptions === true
      || ((question.optionViews || []).length > 0 && optionViews.length === 0);
    if (legacyOptions) {
      card.appendChild(h("div", "ac-inline-note", "该问题由旧版本创建，选项缺少显式效果，不能在本面板直接回答。请回到项目负责人会话说明处理方式，或取消该任务后重建。"));
      var ownerSessionId = questionOwnerSessionId(campaign);
      if (ownerSessionId) {
        card.appendChild(btn("回到项目负责人会话", "ac-btn-sm", function () { jumpToSession(ownerSessionId); }));
      }
      return card;
    }
    var actions = h("div", "ac-question-actions");
    var input = h("input", "ac-input ac-question-input");
    input.setAttribute("data-field", "answer:" + question.id);
    input.placeholder = "输入选项 ID/标签（也可点下方选项）";
    optionViews.forEach(function (option) {
      actions.appendChild(btn(option.label, "ac-btn-sm", function () { submitAnswer(question, option.value, campaign); }));
    });
    actions.appendChild(input);
    actions.appendChild(btn("提交回答", "ac-btn-primary ac-btn-sm", function () {
      var text = String(input.value || "").trim();
      if (!text) { notify("先写回答或点选项", "warn"); return; }
      submitAnswer(question, text, campaign);
    }));
    card.appendChild(actions);
    return card;
  }

  // P0 汇报确认：面板只做同源 POST（/api/reports/ack）与本地落账，不判断是否该停批。
  function ackReport(campaign, report) {
    if (!campaign || !report || dock.actionBusy) return;
    var campaignId = campaign.id;
    var reportId = report.id;
    if (!campaignId || !reportId) { notify("汇报缺少 id，无法确认（刷新后重试）", "warn"); return; }
    dock.actionBusy = "ack:" + reportId;
    dock.actionError = null;
    render();
    api("/api/reports/ack", { method: "POST", body: { campaignId: campaignId, reportId: reportId } }).then(function (result) {
      dock.actionBusy = null;
      if (!result || result.ok === false) {
        dock.actionError = actionErrorText({ message: pickErrorText(result, 200) || "ack_failed" });
        notify("确认失败：" + dock.actionError, "bad");
        render();
        return;
      }
      applyReportAck(campaignId, reportId, result);
      notify(result && result.alreadyAcked ? "该汇报此前已确认" : "已确认项目负责人汇报", "ok");
      releaseFocus();
      // 计数与停批状态在服务端：确认后静默重拉一次列表（详情保留本地已确认，避免闪回未确认）。
      loadState({ quiet: true });
    }).catch(function (error) {
      dock.actionBusy = null;
      dock.actionError = actionErrorText(error);
      notify("确认失败：" + dock.actionError, "bad");
      render();
    });
  }

  // 本地落账：详情/列表/待决策里的同一份 report 都标 acked，未确认计数立即归零。
  function applyReportAck(campaignId, reportId, result) {
    var ackAt = new Date().toISOString();
    var ackBy = null;
    if (result && result.report && typeof result.report === "object") {
      ackAt = result.report.ackAt || ackAt;
      ackBy = result.report.ackBy || null;
    }
    function patch(campaign) {
      if (!campaign || !Array.isArray(campaign.reports)) return;
      campaign.reports.forEach(function (item) {
        if (!item || item.id !== reportId) return;
        item.ackState = "acked";
        item.ackAt = ackAt;
        if (ackBy) item.ackBy = ackBy;
      });
    }
    if (dock.detail && dock.detail.campaign && dock.detail.campaign.id === campaignId) patch(dock.detail.campaign);
    if (dock.list && Array.isArray(dock.list.campaigns)) {
      dock.list.campaigns.forEach(function (campaign) { if (campaign && campaign.id === campaignId) patch(campaign); });
    }
    var items = dock.attention && Array.isArray(dock.attention.items) ? dock.attention.items : [];
    items.forEach(function (entry) { if (entry && entry.campaign && entry.campaign.id === campaignId) patch(entry.campaign); });
  }

  function renderAutonomySection(campaign) {
    var questions = Array.isArray(campaign.questions) ? campaign.questions : [];
    var reports = Array.isArray(campaign.reports) ? campaign.reports : [];
    var deferred = Array.isArray(campaign.deferredUnits) ? campaign.deferredUnits : [];
    var supervisor = campaign.supervisor || null;
    if (!questions.length && !reports.length && !deferred.length && !supervisor) return h("div", "ac-section");
    var wrap = h("div", "ac-autonomy");
    var head = h("div", "ac-autonomy-head");
    head.appendChild(h("span", "ac-autonomy-title", "自主推进"));
    head.appendChild(badge("autonomy " + (campaign.autonomy || "auto"), "ok"));
    if (questions.filter(function (q) { return q.actionable; }).length) head.appendChild(badge(questions.filter(function (q) { return q.actionable; }).length + " 个待回答", "warn"));
    wrap.appendChild(head);
    var openQuestions = questions.filter(function (question) { return question.actionable; });
    var pastQuestions = questions.filter(function (question) { return !question.actionable; });
    openQuestions.forEach(function (question) { appendIf(wrap, renderQuestionCard(question, campaign)); });
    if (pastQuestions.length) {
      var qDetails = h("details", "ac-details");
      qDetails.setAttribute("data-key", "question-history");
      qDetails.appendChild(h("summary", null, "已回答/已过期问题（" + pastQuestions.length + "）"));
      pastQuestions.forEach(function (question) { appendIf(qDetails, renderQuestionCard(question, campaign)); });
      wrap.appendChild(qDetails);
    }
    if (reports.length) {
      var reportCounts = campaignReportCounts(campaign);
      var rDetails = h("details", "ac-details");
      rDetails.setAttribute("data-key", "reports");
      var unacked = unackedP0Count(campaign);
      rDetails.appendChild(h("summary", null, "项目负责人报告（" + reports.length + "）"
        + (unacked > 0 ? " · 未确认 " + fmtNum(unacked) : "")
        + (reportCounts.failed > 0 ? " · 汇报失败 " + fmtNum(reportCounts.failed) : "")));
      var reportsBox = h("div", "ac-reports");
      reports.slice(0, 20).forEach(function (report) {
        var row = h("div", "ac-report");
        row.setAttribute("data-report", (report && report.id) || "");
        row.appendChild(h("span", "ac-report-kind", (report && report.kind) || "report"));
        var text = report && (report.text || report.summary || report.message) || "";
        row.appendChild(h("span", "ac-report-text", String(text).slice(0, 400)));
        appendIf(row, reportDeliveryChip(report));
        if (isUnackedP0(report)) {
          var ackBusy = dock.actionBusy === "ack:" + report.id;
          var ackButton = btn(ackBusy ? "确认中…" : "确认已读", "ac-btn-sm", function () { ackReport(campaign, report); });
          ackButton.setAttribute("data-action", "ack-report");
          if (ackBusy) ackButton.disabled = true;
          row.appendChild(ackButton);
        }
        reportsBox.appendChild(row);
      });
      rDetails.appendChild(reportsBox);
      wrap.appendChild(rDetails);
    }
    if (deferred.length) {
      var deferredBox = h("div", "ac-inline-note", "延后单元（" + deferred.length + "）：");
      deferred.slice(0, 8).forEach(function (unit) { deferredBox.textContent += " " + (typeof unit === "string" ? unit : (unit && (unit.unitId || unit.id)) || "?"); });
      wrap.appendChild(deferredBox);
    }
    if (supervisor) {
      var sup = h("div", "ac-question-meta", "项目负责人会话 " + (supervisor.sessionId ? String(supervisor.sessionId).slice(-8) : "—") + " · " + (supervisor.provider || "会话"));
      wrap.appendChild(sup);
      if (supervisor.sessionId) wrap.appendChild(btn("回到项目负责人会话", "ac-btn-sm", function () { jumpToSession(supervisor.sessionId); }));
    }
    return wrap;
  }

  function submitAnswer(question, answer, campaign) {
    if (!question || dock.actionBusy) return;
    if (!question.actionable) {
      notify("该问题已回答、已过期或状态已变化，刷新后再试", "warn");
      loadState({ quiet: true }).then(function () { return loadAttention({ force: true }); });
      return;
    }
    var target = campaign || (dock.detail && dock.detail.campaign);
    if (!target) { notify("详情未加载，先打开任务详情", "warn"); return; }
    var text = typeof answer === "string" ? answer : JSON.stringify(answer);
    dock.actionBusy = "answer:" + question.id;
    dock.actionError = null;
    render();
    api("/api/answer", { method: "POST", body: { id: target.id, questionId: question.id, answer: text, by: "human" } }).then(function (result) {
      dock.actionBusy = null;
      if (!result || result.ok === false) {
        dock.actionError = actionErrorText({ message: pickErrorText(result, 200) || "answer_failed" });
        render();
        return;
      }
      notify("回答已提交", "ok");
      loadState({ quiet: true }).then(function () { return loadAttention({ force: true }); });
    }).catch(function (error) {
      dock.actionBusy = null;
      dock.actionError = actionErrorText(error);
      render();
    });
  }

  function refreshManualCatalog() {
    api("/api/manuals").then(function (result) {
      if (result && Array.isArray(result.manuals)) { dock.manualCatalog = result.manuals; render(); }
    }).catch(function () { /* 目录刷新失败不阻塞 */ });
  }

  // /api/state 已附带手册目录（data.manuals，见 server.state）；直接填充，避免任务页每次刷新都多打一次
  // /api/manuals。只有旧服务端缺这个字段时才补拉一次（失败不阻塞渲染）。
  function ensureManualsLoaded(state) {
    if (state && Array.isArray(state.manuals)) { dock.manualCatalog = state.manuals; return; }
    if (dock.manualCatalogRequested) return;
    dock.manualCatalogRequested = true;
    refreshManualCatalog();
  }

  function startManualEdit(manual) {
    dock.manualEditor = manual
      ? { id: manual.id || "", role: manual.role || "executor", version: String(manual.version || "1"), body: manual.body || "", origin: manual.origin || "user" }
      : { id: "", role: "executor", version: "1", body: "", origin: "user" };
    dock.actionError = null;
    render();
  }

  function loadManualForEdit(id) {
    api("/api/manual?id=" + encodeURIComponent(id)).then(function (result) {
      if (result && result.manual) startManualEdit(result.manual);
    }).catch(function (error) {
      dock.actionError = actionErrorText(error);
      render();
    });
  }

  function saveManual() {
    var editor = dock.manualEditor;
    if (!editor) return;
    dock.actionBusy = "manual-save";
    dock.actionError = null;
    render();
    api("/api/manual", { body: { action: "save", id: editor.id, manualId: editor.id, role: editor.role, version: editor.version, body: editor.body } }).then(function (result) {
      dock.actionBusy = null;
      dock.manualEditor = null;
      notify("手册已保存：" + (result && result.manual ? result.manual.id + " v" + result.manual.version : editor.id), "ok");
      refreshManualCatalog();
    }).catch(function (error) {
      dock.actionBusy = null;
      dock.actionError = actionErrorText(error);
      render();
    });
  }

  function renderManualEditor() {
    var editor = dock.manualEditor;
    var box = h("div", "ac-manual-editor");
    var grid = h("div", "ac-manual-grid");
    function field(placeholder, key) {
      var input = h("input", "ac-input");
      input.placeholder = placeholder;
      input.value = editor[key] || "";
      input.addEventListener("input", function () { editor[key] = input.value; });
      return input;
    }
    grid.appendChild(field("手册 id（小写字母/数字/连字符）", "id"));
    var role = h("select", "ac-input");
    ["executor", "verifier", "integrator", "cell-leader", "auditor", "planner"].forEach(function (item) {
      var option = h("option", null, item);
      option.value = item;
      if (editor.role === item) option.selected = true;
      role.appendChild(option);
    });
    role.addEventListener("change", function () { editor.role = role.value; });
    grid.appendChild(role);
    var version = field("版本（如 1 / 2026.12.13）", "version");
    grid.appendChild(version);
    box.appendChild(grid);
    var body = h("textarea", "ac-input ac-manual-body");
    body.placeholder = "手册正文（Markdown）。可含「## 验收清单」小节，条目会随验收节点下发。";
    body.value = editor.body || "";
    body.addEventListener("input", function () { editor.body = body.value; });
    box.appendChild(body);
    var actions = h("div", "ac-manual-actions");
    actions.appendChild(btn(dock.actionBusy === "manual-save" ? "保存中…" : "保存到本机手册库", "ac-btn-primary ac-btn-sm", saveManual));
    actions.appendChild(btn("取消", "ac-btn-ghost ac-btn-sm", function () { dock.manualEditor = null; render(); }));
    actions.appendChild(h("span", "ac-manual-hint", "保存位置：" + (editor.origin === "builtin" ? "将写入本机用户手册目录（覆盖内置同名）" : "~/.dsh/storages/agent-cluster/shared/manuals/")));
    box.appendChild(actions);
    return box;
  }

  function renderManualsSection(campaign) {
    var manuals = Array.isArray(campaign.manuals) ? campaign.manuals : [];
    var catalog = Array.isArray(dock.manualCatalog) ? dock.manualCatalog : [];
    var wrap = h("div", "ac-manuals");
    var head = h("div", "ac-manuals-head");
    head.appendChild(h("span", "ac-manuals-title", "角色手册"));
    head.appendChild(badge(manuals.length ? manuals.length + " 份已下发" : "未下发", manuals.length ? "ok" : "muted"));
    wrap.appendChild(head);
    wrap.appendChild(h("div", "ac-manuals-note", "角色手册按节点角色自动注入（执行/验收/集成/细胞/审计）；补下发只影响未执行节点，已跑节点保留当时快照。"));
    if (manuals.length) {
      var chips = h("div", "ac-manual-chips");
      manuals.forEach(function (m) {
        var chip = h("span", "ac-manual-chip");
        chip.appendChild(h("span", "ac-mono", String(m.id || "")));
        chip.appendChild(h("span", "ac-manual-chip-meta", "v" + String(m.version || "1") + " · " + String(m.hash || "").slice(0, 8)));
        chips.appendChild(chip);
      });
      wrap.appendChild(chips);
    }
    if (catalog.length) {
      var row = h("div", "ac-manuals-row");
      var input = h("input", "ac-input");
      input.placeholder = "补下发 id，逗号分隔（如 verifier,auditor）";
      input.value = dock.manualDraft || "";
      input.addEventListener("input", function () { dock.manualDraft = input.value; });
      row.appendChild(input);
      var attach = btn(dock.actionBusy === "manual-attach" ? "下发中…" : "补下发", "ac-btn-primary ac-btn-sm", function () {
        var ids = input.value.split(/[,，\s]+/).filter(Boolean);
        if (!ids.length) { dock.actionError = "先填手册 id"; render(); return; }
        dock.actionBusy = "manual-attach";
        dock.actionError = null;
        render();
        api("/api/manual", { body: { campaignId: campaign.id, ids: ids } }).then(function (result) {
          dock.actionBusy = null;
          dock.manualDraft = "";
          var n = (result && ((result.added || []).length + (result.updated || []).length)) || 0;
          notify(n ? "已下发 " + n + " 份手册" : "手册无变化", n ? "ok" : "warn");
          if (dock.selectedId) loadDetail(dock.selectedId, { quiet: true });
        }).catch(function (error) {
          dock.actionBusy = null;
          dock.actionError = actionErrorText(error);
          render();
        });
      });
      attach.disabled = !!dock.actionBusy;
      row.appendChild(attach);
      wrap.appendChild(row);
      wrap.appendChild(h("div", "ac-manuals-note", "可用：" + catalog.map(function (m) { return m.id + "(v" + m.version + ")"; }).join("、")));
      wrap.appendChild(h("div", "ac-manuals-note", "编辑 / 新建 / 删除手册：资源 → 角色手册（环境级共享配置）。"));
    } else {
      wrap.appendChild(h("div", "ac-manuals-note", "手册目录暂不可用（GET /api/manuals 失败或插件未 ready）。"));
    }
    return wrap;
  }

  function renderDetailTabs() {
    var events = dock.detail && Array.isArray(dock.detail.events) ? dock.detail.events.length : 0;
    var ledger = dock.detail && Array.isArray(dock.detail.ledger) ? dock.detail.ledger.length : 0;
    var constraints = constraintItems().length;
    var nodeTotal = dock.nodePage && dock.nodePage.total !== undefined && dock.nodePage.total !== null ? dock.nodePage.total : dock.nodes.length;
    var allTabs = [
      { key: "overview", label: "概览", count: null },
      { key: "lanes", label: "依赖泳道", count: dock.nodes.length },
      { key: "nodes", label: "节点", count: nodeTotal },
      { key: "constraints", label: "约束", count: constraints, advanced: true },
      { key: "hierarchy", label: "管理层级", count: dock.nodes.length, advanced: true },
      { key: "history", label: "历史（账本/事件）", count: events + ledger, advanced: true }
    ];
    // W69：核心视图（概览/依赖泳道/节点）常驻；管理层级/约束/历史折叠到「更多视图」（只在本次会话内存，不写 sessionStorage）。
    var tabs = dock.advanced ? allTabs : allTabs.filter(function (tab) { return !tab.advanced; });
    if (!dock.advanced && tabs.every(function (tab) { return tab.key !== dock.detailTab; })) dock.detailTab = "overview";
    var bar = h("div", "ac-tabbar");
    bar.setAttribute("role", "tablist");
    bar.setAttribute("aria-label", "任务详情页签");
    var taskHashBase = dock.selectedId ? routeHashForTask(dock.selectedId, "overview") : null;
    tabs.forEach(function (tab) {
      var button = h("button", "ac-tab");
      button.type = "button";
      button.setAttribute("role", "tab");
      button.setAttribute("data-focus-key", "detail-tab:" + tab.key);
      button.setAttribute("aria-selected", dock.detailTab === tab.key ? "true" : "false");
      if (dock.detailTab === tab.key) button.setAttribute("data-active", "true");
      button.appendChild(h("span", null, tab.label));
      if (tab.count !== null) button.appendChild(h("span", "ac-tab-count", fmtNum(tab.count)));
      button.addEventListener("click", function () {
        var targetHash = dock.selectedId ? routeHashForTask(dock.selectedId, tab.key) : null;
        if (targetHash && typeof PM.parsePanelHash === "function" && PM.parsePanelHash(orgCurrentHash())) {
          navigate(targetHash);
          return;
        }
        dock.detailTab = tab.key;
        render();
      });
      bar.appendChild(button);
    });
    var toggle = btn(dock.advanced ? "收起更多视图" : "更多视图", "ac-btn-sm ac-tab-adv", function () {
      dock.advanced = !dock.advanced;
      if (!dock.advanced && ["hierarchy", "constraints", "history"].indexOf(dock.detailTab) >= 0) dock.detailTab = "overview";
      render();
    });
    toggle.setAttribute("data-role", "adv-toggle");
    bar.appendChild(toggle);
    return bar;
  }

  // W69：任务详情的唯一返回入口（面包屑内）：回归属项目负责人详情；无归属回组织首页。
  function goBackFromTask() {
    var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
    var entry = routeProjectOwnerEntryForCampaign(currentCampaign(), view);
    if (!entry && dock.selectedProjectOwnerKey) {
      var all = orgGroupList(view);
      for (var i = 0; i < all.length; i += 1) { if (all[i] && String(all[i].key) === String(dock.selectedProjectOwnerKey)) { entry = all[i]; break; } }
    }
    if (entry) navigate(routeHashForProjectOwner(entry.key));
    else navigate("#/org");
  }

  // W69：面包屑导航（组织 › 项目负责人 › 任务 / 组织 › 事业群 / 组织 › 项目负责人），仅项目负责人详情、任务详情、事业群页展示。
  function renderBreadcrumb(route) {
    if (!route || (route.name !== "group" && route.name !== "projectOwner" && route.name !== "task")) return null;
    var nav = h("nav", "ac-breadcrumb");
    nav.setAttribute("aria-label", "当前位置");
    nav.setAttribute("data-field", "breadcrumb");
    var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
    var list = orgGroupList(view);
    function crumbLink(label, hash, field) {
      var a = h("a", "ac-crumb-link", label);
      a.setAttribute("href", hash);
      if (field) a.setAttribute("data-field", field);
      a.addEventListener("click", function (ev) { if (ev && typeof ev.preventDefault === "function") ev.preventDefault(); navigate(hash); });
      return a;
    }
    var home = crumbLink("组织", "#/org", "crumb-org");
    nav.appendChild(home);
    var sep = function () { nav.appendChild(h("span", "ac-crumb-sep", "›")); };
    if (route.name === "group") {
      var cands = typeof PM.resolveGroupByHash === "function" ? PM.resolveGroupByHash(view, route.key) : [];
      var gEntry = cands && cands[0] ? cands[0].entry : null;
      var gName = gEntry && gEntry.name ? String(gEntry.name) : (gEntry && gEntry.key ? String(gEntry.key) : "事业群");
      sep();
      var cur = h("span", "ac-crumb-current", gName);
      cur.setAttribute("aria-current", "page");
      nav.appendChild(cur);
      var back = crumbLink("← 返回组织", "#/org", "crumb-back");
      back.className = "ac-btn-sm ac-crumb-back";
      nav.insertBefore(back, nav.firstChild);
    } else if (route.name === "projectOwner") {
      var entry = null;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && typeof PM.projectOwnerRouteKeyOf === "function" && PM.projectOwnerRouteKeyOf(String(list[i].key)) === route.ck) { entry = list[i]; break; }
      }
      var name = entry && entry.name ? String(entry.name) : (entry && entry.key ? String(entry.key) : "项目负责人详情");
      sep();
      var cur2 = h("span", "ac-crumb-current", name);
      cur2.setAttribute("aria-current", "page");
      nav.appendChild(cur2);
      var back2 = crumbLink("← 返回组织", "#/org", "crumb-back");
      back2.className = "ac-btn-sm ac-crumb-back";
      nav.insertBefore(back2, nav.firstChild);
    } else {
      var camp = currentCampaign();
      var cEntry = routeProjectOwnerEntryForCampaign(camp, view);
      if (cEntry) {
        sep();
        nav.appendChild(crumbLink(cEntry.name ? String(cEntry.name) : String(cEntry.key), routeHashForProjectOwner(cEntry.key), "crumb-projectOwner"));
      }
      sep();
      var title = h("span", "ac-crumb-current", camp && camp.objective ? String(camp.objective) : "任务详情");
      title.setAttribute("aria-current", "page");
      title.setAttribute("data-field", "crumb-task");
      nav.appendChild(title);
      var parentHash = cEntry ? routeHashForProjectOwner(cEntry.key) : "#/org";
      var back3 = crumbLink(cEntry ? "← 返回项目负责人" : "← 返回组织", parentHash, "crumb-back");
      back3.className = "ac-btn-sm ac-crumb-back";
      nav.insertBefore(back3, nav.firstChild);
    }
    return nav;
  }

  /**
   * 管理层级：项目负责人会话 → 任务 → 四段（执行/集成/验收/审计）→ 节点。
   *
   * 引擎里没有运行时 parent/reporting 字段；这里按 planner 的 phase/kind
   * 推导「管理层级」，并把 deps（数据依赖）与 verifies（验收关系）标在节点上。
   * 推导视图不改变账本/分母，点节点仍复用节点检查器。
   */
  function renderHierarchyTab() {
    var root = fragment();
    var campaign = currentCampaign();
    if (!campaign) return root;
    var head = h("div", "ac-section");
    head.appendChild(h("div", "ac-section-title", "管理层级（推导视图）"));
    head.appendChild(h("div", "ac-zone-note", "项目负责人会话 → 任务 → 执行/集成/验收/审计 → 节点。实线=创建/汇报层级，虚线=验收关系；运行时没有 parent 字段，层级按 phase/kind 推导。"));
    root.appendChild(head);

    var tree = h("div", "ac-hier");
    var sup = campaignSupervisor(campaign);
    var supCard = h("div", "ac-hier-card ac-hier-root");
    supCard.appendChild(h("span", "ac-hier-kicker", "项目负责人会话"));
    supCard.appendChild(h("span", "ac-hier-title", sup ? (sup.agent || "项目负责人") + " · " + (sup.sessionId ? String(sup.sessionId).slice(-8) : "会话") : "未绑定项目负责人"));
    supCard.appendChild(h("span", "ac-hier-note", "人类唯一入口：目标/决策/验收都在这个会话里"));
    tree.appendChild(supCard);
    tree.appendChild(h("div", "ac-hier-link", "↓ 创建并监督"));

    var cCard = h("div", "ac-hier-card ac-hier-campaign");
    cCard.appendChild(h("span", "ac-hier-kicker", "任务 " + shortId(campaign.id)));
    cCard.appendChild(h("span", "ac-hier-title", campaign.objective || "(无目标)"));
    cCard.appendChild(h("span", "ac-hier-note", statusLabel(campaign.status) + " · " + fmtUnits(campaign.units) + " 单元 · " + (campaign.topology || "拓扑未定") + " · 风险 " + String(campaign.risk || "—").toUpperCase()));
    tree.appendChild(cCard);

    var all = dock.nodes;
    LANES.forEach(function (lane) {
      var laneNodes = all.filter(function (node) { return laneOf(node) === lane.id; })
        .sort(function (a, b) { return naturalCompare(a.id, b.id); });
      if (!laneNodes.length) return;
      var group = h("div", "ac-hier-group");
      group.setAttribute("data-lane", lane.id);
      group.appendChild(h("div", "ac-hier-group-head", lane.label + "（" + laneNodes.length + "）"));
      var shown = dock.hierarchyAll ? laneNodes : laneNodes.slice(0, 8);
      shown.forEach(function (node) {
        var row = h("button", "ac-hier-node");
        row.type = "button";
        row.setAttribute("data-node", node.id);
        if (dock.inspectNode === node.id) row.setAttribute("data-focus", "true");
        row.appendChild(h("span", "ac-hier-node-id", node.title || node.id));
        row.appendChild(h("span", "ac-hier-node-title", node.title || "(未命名)"));
        row.appendChild(h("span", "ac-hier-node-meta", kindLabel(node.kind) + " · " + statusLabel(node.status)));
        appendIf(row, nodeModeBadge(node));
        appendIf(row, nodeNativeSessionBadge(node));
        appendNodeTeamBadges(row, node);
        if (Array.isArray(node.deps) && node.deps.length) row.appendChild(h("span", "ac-hier-node-edge", "← " + node.deps.join("、")));
        if (Array.isArray(node.verifies) && node.verifies.length) row.appendChild(h("span", "ac-hier-node-verify", "验收 " + node.verifies.join("、")));
        row.addEventListener("click", function () {
          dock.inspectNode = dock.inspectNode === node.id ? null : node.id;
          render();
        });
        group.appendChild(row);
      });
      if (laneNodes.length > shown.length) {
        group.appendChild(btn("展开 " + (laneNodes.length - shown.length) + " 个", "ac-btn-sm", function () {
          dock.hierarchyAll = true;
          render();
        }));
      }
      tree.appendChild(group);
    });
    root.appendChild(tree);
    var inspect = nodeById(dock.inspectNode);
    if (inspect) appendIf(root, renderInspector(inspect));
    root.appendChild(h("div", "ac-inline-note", "管理层级是面板推导视图；账本仍以节点 deps/verifies 与验收记录为准。"));
    return root;
  }

  function renderHistoryTab() {
    var root = fragment();
    var campaign = dock.detail && dock.detail.campaign;
    var approvals = campaign && Array.isArray(campaign.approvals) ? campaign.approvals.filter(function (item) { return item.state !== "pending"; }) : [];
    var events = dock.detail && Array.isArray(dock.detail.events) ? dock.detail.events : [];
    var ledger = dock.detail && Array.isArray(dock.detail.ledger) ? dock.detail.ledger : [];

    if (approvals.length) {
      var section = h("div", "ac-section");
      section.appendChild(h("div", "ac-section-title", "审批历史（只读 · " + approvals.length + "）"));
      approvals.forEach(function (item) { section.appendChild(approvalHistoryRow(item)); });
      root.appendChild(section);
    }

    var eventsSection = h("div", "ac-section");
    var eventsDetails = h("details", "ac-details");
    eventsDetails.setAttribute("data-key", "events");
    eventsDetails.open = true;
    eventsDetails.appendChild(h("summary", null, "事件流（" + events.length + " 条）"));
    var eventList = h("div", "ac-list");
    if (!events.length) eventList.appendChild(h("div", null, "暂无事件（服务端 campaign.events 目前为空）"));
    else {
      events.slice().reverse().forEach(function (event) {
        var label = event && (event.kind || event.type) ? String(event.kind || event.type) : "事件";
        var when = event && (event.at || event.ts) ? " · " + dateTimeText(event.at || event.ts) : "";
        var text = event && (event.text || event.detail) ? " · " + String(event.text || event.detail).slice(0, 160) : "";
        eventList.appendChild(h("div", null, label + when + text));
      });
    }
    eventsDetails.appendChild(eventList);
    eventsSection.appendChild(eventsDetails);
    root.appendChild(eventsSection);

    var ledgerSection = h("div", "ac-section");
    var ledgerDetails = h("details", "ac-details");
    ledgerDetails.setAttribute("data-key", "ledger");
    ledgerDetails.open = true;
    ledgerDetails.appendChild(h("summary", null, "账本（最近 " + ledger.length + " 条 · 含 hash / payload）"));
    var ledgerList = h("div", "ac-list ac-ledger-list");
    if (!ledger.length) ledgerList.appendChild(h("div", null, "暂无账本条目（旧状态可能只保留事件）"));
    else {
      ledger.slice().reverse().forEach(function (entry) {
        var row = h("div", "ac-ledger-row");
        var head = h("div", "ac-ledger-head");
        head.appendChild(h("span", "ac-ledger-seq", "#" + String(entry.seq)));
        head.appendChild(h("span", "ac-ledger-kind", String(entry.kind || "entry")));
        head.appendChild(h("span", "ac-ledger-at", dateTimeText(entry.at)));
        if (entry.hash) head.appendChild(h("span", "ac-mono ac-ledger-hash", String(entry.hash).slice(0, 12)));
        row.appendChild(head);
        if (entry.payload !== undefined && entry.payload !== null) {
          var payload = h("details", "ac-ledger-payload");
          payload.appendChild(h("summary", null, "payload"));
          var pre = h("pre", "ac-payload");
          try {
            pre.textContent = JSON.stringify(entry.payload, null, 2).slice(0, 6000);
          } catch (error) {
            pre.textContent = String(entry.payload).slice(0, 6000);
          }
          payload.appendChild(pre);
          row.appendChild(payload);
        }
        ledgerList.appendChild(row);
      });
    }
    ledgerDetails.appendChild(ledgerList);
    ledgerSection.appendChild(ledgerDetails);
    root.appendChild(ledgerSection);

    root.appendChild(h("div", "ac-inline-note", "账本与事件为只读证据，不计入待决策数；验收结论以账本为准。"));
    return root;
  }

  function renderRedlinesCard(campaign) {
    var redlines = campaign && campaign.redlines;
    if (!redlines || typeof redlines !== "object") return null;
    var section = h("div", "ac-section");
    section.setAttribute("data-redlines", "1");
    section.appendChild(h("div", "ac-section-title", "工作区红线（只读 · 非强制层）"));
    var rows = h("div", "ac-rows");
    if (redlines.source) rows.appendChild(infoRow("来源", redlines.source));
    if (redlines.forbiddenPaths && redlines.forbiddenPaths.length) rows.appendChild(infoRow("禁碰路径", redlines.forbiddenPaths.join(" · "), true));
    if (redlines.allowedPaths && redlines.allowedPaths.length) rows.appendChild(infoRow("允许路径", redlines.allowedPaths.join(" · ")));
    if (redlines.requireApproval && redlines.requireApproval.length) rows.appendChild(infoRow("需审批", redlines.requireApproval.join(" · ")));
    if (redlines.rateLimit) rows.appendChild(infoRow("限速", "rps " + (redlines.rateLimit.rps || "—") + " · 并发 " + (redlines.rateLimit.concurrency || "—")));
    if (redlines.timeWindow) rows.appendChild(infoRow("时间窗", redlines.timeWindow));
    if (redlines.rollbackContact) rows.appendChild(infoRow("回滚联系人", redlines.rollbackContact));
    if (redlines.notes) rows.appendChild(infoRow("备注", redlines.notes));
    if (!rows.childNodes.length) return null;
    section.appendChild(rows);
    return section;
  }

  function renderOverview(campaign) {
    var root = fragment();
    var scorecard = dock.detail.scorecard;
    var grid = h("div", "ac-kpis");
    function kpi(label, value, hint, warn) {
      var box = h("div", "ac-kpi");
      box.appendChild(h("span", "ac-kpi-label", label));
      var v = h("span", "ac-kpi-value" + (warn ? " is-warn" : ""), value);
      box.appendChild(v);
      box.appendChild(h("span", "ac-kpi-hint", hint));
      grid.appendChild(box);
    }
    kpi("验收分母", fmtUnits(campaign.units), "accepted / total 单元");
    kpi("节点", fmtNum(campaign.nodeCount), nodeCountsText(campaign.counts));
    kpi("待决策", fmtNum(campaign.pendingApprovals + campaign.openQuestions), campaign.pendingApprovals + campaign.openQuestions > 0 ? "需人类决定" : "无", campaign.pendingApprovals + campaign.openQuestions > 0);
    kpi("Token", fmtTokens(campaign.tokens), "入 " + fmtNum(campaign.tokens.input) + " / 出 " + fmtNum(campaign.tokens.output));
    kpi("重试", scorecard && typeof scorecard.retries === "number" ? fmtNum(scorecard.retries) : "—", "节点重试次数");
    kpi("人工介入", scorecard && typeof scorecard.humanInterventions === "number" ? fmtNum(scorecard.humanInterventions) : "—", "审批次数");
    root.appendChild(grid);

    var facts = h("div", "ac-section");
    facts.appendChild(h("div", "ac-section-title", "集群状态"));
    var rows = h("div", "ac-rows");
    var blocked = campaignBlockedView(campaign);
    var statusRow = h("div", "ac-inspector-row");
    statusRow.appendChild(h("span", "ac-inspector-key", "状态"));
    var statusVal = h("span", "ac-inspector-val" + (campaign.status === "blocked" ? " ac-error" : ""));
    statusVal.appendChild(h("span", null, statusLabel(campaign.status)));
    var blockedChip = blockedBadge(blocked);
    if (blockedChip) {
      statusVal.appendChild(h("span", null, " "));
      statusVal.appendChild(blockedChip);
    }
    statusRow.appendChild(statusVal);
    rows.appendChild(statusRow);
    if (blocked) {
      var catRow = infoRow("阻断分类", blockCategoryLabel(blocked.category) || "—", true);
      catRow.setAttribute("data-field", "block-category-row");
      catRow.setAttribute("data-block-category", blocked.category || "");
      rows.appendChild(catRow);
      var reasonRow = infoRow("停批原因", [blocked.code, blocked.reason].filter(Boolean).join(" · ") || "—", true);
      reasonRow.setAttribute("data-field", "blocked-reason-row");
      rows.appendChild(reasonRow);
      if (blocked.nodeId) rows.appendChild(infoRow("受影响节点", blocked.nodeId));
      var nextAction = blockedNextActionText(blocked);
      if (nextAction) {
        var naRow = infoRow("下一步", nextAction);
        naRow.setAttribute("data-field", "blocked-next-action-row");
        rows.appendChild(naRow);
      }
      if (typeof blocked.retryable === "boolean") rows.appendChild(infoRow("可重试", blocked.retryable ? "是" : "否"));
      if (blocked.fixRound !== undefined && blocked.fixRound !== null) rows.appendChild(infoRow("修复轮次", String(blocked.fixRound)));
      if (blocked.attempt !== undefined && blocked.attempt !== null) rows.appendChild(infoRow("尝试", String(blocked.attempt) + (blocked.attemptId ? "（" + blocked.attemptId + "）" : "")));
      if (blocked.at) rows.appendChild(infoRow("阻断发生时间", dateTimeText(blocked.at)));
      if (Array.isArray(blocked.fixHints) && blocked.fixHints.length) {
        var hintRow = infoRow("修复提示", blocked.fixHints.join("；"));
        hintRow.setAttribute("data-field", "blocked-fix-hints-row");
        rows.appendChild(hintRow);
      }
      if (blocked.evidence && typeof blocked.evidence === "object") {
        var evText = "";
        try { evText = JSON.stringify(blocked.evidence); } catch (error) { evText = ""; }
        if (evText) {
          var evRow = infoRow("阻断证据", evText.length > 300 ? evText.slice(0, 300) + "…" : evText);
          evRow.setAttribute("data-field", "blocked-evidence-row");
          rows.appendChild(evRow);
        }
      }
    }
    // W70-1：验收结论 / 修复轮次（仅已投影字段）。
    var ovAcc = acceptanceBadgeFor(campaign, "overview-acceptance");
    if (ovAcc) {
      var ovAccRow = h("div", "ac-inspector-row");
      ovAccRow.setAttribute("data-field", "overview-acceptance-row");
      ovAccRow.appendChild(h("span", "ac-inspector-key", "验收"));
      var ovAccVal = h("span", "ac-inspector-val");
      ovAccVal.appendChild(ovAcc);
      ovAccRow.appendChild(ovAccVal);
      rows.appendChild(ovAccRow);
      var accObj = campaignAcceptance(campaign);
      if (accObj && accObj.units && typeof accObj.units === "object") {
        rows.appendChild(infoRow("验收单元", "accepted " + num(accObj.units.accepted) + " / " + num(accObj.units.total) + " · rejected " + num(accObj.units.rejectedIds ? accObj.units.rejectedIds.length : accObj.units.rejected) + " · failed " + num(accObj.units.failedIds ? accObj.units.failedIds.length : accObj.units.failed)));
      }
    }
    var ovFix = fixRoundsText(campaign);
    if (ovFix) {
      var fixRow = infoRow("修复轮次", ovFix);
      fixRow.setAttribute("data-field", "overview-fix-rounds");
      rows.appendChild(fixRow);
    }
    // W71：预设 / canary / maxFixRounds 来源（缺失不显示）。
    campaignPlanRows(campaign).forEach(function (item) {
      var planRow = infoRow(item.key, item.value);
      planRow.setAttribute("data-field", "overview-" + item.field);
      rows.appendChild(planRow);
    });
    // W70-1：历史阻断（只读，不抢当前）。
    var ovHistory = campaignBlockedHistory(campaign);
    if (ovHistory.length) {
      var histRow = h("div", "ac-inspector-row");
      histRow.setAttribute("data-field", "overview-blocked-history");
      histRow.appendChild(h("span", "ac-inspector-key", "历史阻断"));
      var histVal = h("span", "ac-inspector-val");
      var histDetails = h("details", "ac-details");
      histDetails.appendChild(h("summary", null, "只读 " + ovHistory.length + " 条（非当前阻断）"));
      ovHistory.slice().reverse().forEach(function (item) {
        var line = h("div", "ac-history-item", blockedHistorySummary(item));
        line.setAttribute("data-field", "blocked-history-item");
        histDetails.appendChild(line);
      });
      histVal.appendChild(histDetails);
      histRow.appendChild(histVal);
      rows.appendChild(histRow);
    }
    var reportCounts = campaignReportCounts(campaign);
    if (reportCounts.total > 0) {
      rows.appendChild(infoRow("汇报", fmtNum(reportCounts.total) + " 条 · 失败 " + fmtNum(reportCounts.failed)
        + (reportCounts.inbox > 0 ? " · 入箱 " + fmtNum(reportCounts.inbox) : ""), reportCounts.failed > 0));
      if (reportCounts.failed > 0) rows.appendChild(infoRow("汇报投递", "失败 " + fmtNum(reportCounts.failed) + " 条（agent 未收到）", true));
    }
    var adoption = adoptionOf(campaign);
    var adoptionChips = adoptionBadges(campaign);
    if (adoption && adoptionChips.length) {
      var adoptionRow = h("div", "ac-inspector-row");
      adoptionRow.setAttribute("data-adoption-row", "1");
      if (adoption.mode) adoptionRow.setAttribute("data-adoption-mode", String(adoption.mode));
      adoptionRow.appendChild(h("span", "ac-inspector-key", "纳管"));
      var adoptionVal = h("span", "ac-inspector-val ac-adoption-val");
      adoptionChips.forEach(function (chip, index) {
        if (index) adoptionVal.appendChild(h("span", null, " "));
        adoptionVal.appendChild(chip);
      });
      adoptionRow.appendChild(adoptionVal);
      rows.appendChild(adoptionRow);
    }
    var gradeText = adoption ? evidenceGradeText(adoption) : null;
    if (gradeText) {
      var gradeRow = infoRow("证据等级：", gradeText);
      gradeRow.setAttribute("data-evidence-grade", String(adoption.evidenceGrade).trim());
      rows.appendChild(gradeRow);
    }
    var observedCount = observedSubagentCount(campaign);
    if (observedCount > 0) rows.appendChild(infoRow("未纳管子代理", fmtNum(observedCount) + "（governance=unmanaged）"));
    rows.appendChild(infoRow("阶段/拓扑", [campaign.stage ? String(campaign.stage).toUpperCase() : null, campaign.topology].filter(Boolean).join(" · ") || "—"));
    rows.appendChild(infoRow("风险/自主度", [campaign.risk ? String(campaign.risk).toUpperCase() : null, campaign.autonomy].filter(Boolean).join(" · ") || "—"));
    rows.appendChild(infoRow("工作区", campaign.workspace || "未绑定（服务端用默认工作区）"));
    rows.appendChild(infoRow("创建", campaign.createdAt ? timeAgo(campaign.createdAt) + " · " + dateTimeText(campaign.createdAt) : "—"));
    rows.appendChild(infoRow("更新", campaign.updatedAt ? timeAgo(campaign.updatedAt) + " · " + dateTimeText(campaign.updatedAt) : "—"));
    rows.appendChild(infoRow("Mission", campaign.missionComplete ? "已完成" : "未完成"));
    facts.appendChild(rows);
    root.appendChild(facts);

    var observed = observedSubagentArray(campaign);
    if (observed.length) {
      var observedSection = h("div", "ac-section ac-observed-section");
      observedSection.setAttribute("data-observed-count", String(observed.length));
      var observedTitle = h("div", "ac-section-title ac-observed-title");
      observedTitle.appendChild(h("span", null, "影子子代理 " + fmtNum(observed.length) + " 个"));
      observedTitle.appendChild(h("span", null, " "));
      observedTitle.appendChild(badge("未纳管 · 仅观测", "warn"));
      observedSection.appendChild(observedTitle);
      observedSection.appendChild(h("div", "ac-inline-note ac-observed-note", "未受治理、不计容量、不验收"));
      var observedDetails = h("details", "ac-details");
      observedDetails.setAttribute("data-key", "observed-subagents");
      observedDetails.open = true;
      observedDetails.appendChild(h("summary", null, "未纳管子代理（" + observed.length + "）· governance=unmanaged"));
      var observedList = h("div", "ac-observed");
      observed.forEach(function (item) {
        var row = h("div", "ac-observed-row");
        var rowId = observedSubagentId(item);
        if (rowId) row.setAttribute("data-subagent-id", rowId);
        row.appendChild(h("span", "ac-observed-name", observedSubagentLabel(item)));
        appendIf(row, observedSubagentActivityBadge(item));
        var governance = item.governance === undefined || item.governance === null ? "" : String(item.governance).trim();
        if (governance) row.appendChild(badge(governance, "warn"));
        var ungovernedChip = badge("未纳管 · 仅观测", "warn");
        ungovernedChip.className += " ac-observed-ungoverned";
        ungovernedChip.title = "未受治理、不计容量、不验收";
        row.appendChild(ungovernedChip);
        var metaText = observedSubagentMetaText(item);
        if (metaText) row.appendChild(h("span", "ac-row-meta", metaText));
        if (rowId) {
          var idEl = h("span", "ac-mono ac-observed-id", rowId.slice(-8));
          idEl.title = "观测到的子代理 id：" + rowId + "（未纳入治理，面板不提供跳转）";
          row.appendChild(idEl);
        }
        observedList.appendChild(row);
      });
      observedDetails.appendChild(observedList);
      observedSection.appendChild(observedDetails);
      if (dock.advanced) root.appendChild(observedSection);
    }

    if (dock.advanced) {
    var versions = h("div", "ac-section");
    versions.appendChild(h("div", "ac-section-title", "版本与授权"));
    var vrows = h("div", "ac-rows");
    vrows.appendChild(infoRow("执行版本", executionRevisionText()));
    vrows.appendChild(infoRow("约束版本", constraintRevisionText()));
    vrows.appendChild(infoRow("策略版本", campaign.policyVersion || (campaign.approvalPlan && campaign.approvalPlan.policyVersion) || "—"));
    vrows.appendChild(permissionOverviewRow(campaign));
    vrows.appendChild(infoRow("审批计划", campaign.approvalPlan && campaign.approvalPlan.requiresHuman ? "包含需人类批准的动作" : (campaign.approvalPlan ? "无需人类批准" : "—")));
    vrows.appendChild(infoRow("项目负责人会话", campaign.supervisor && campaign.supervisor.sessionId ? String(campaign.supervisor.sessionId).slice(-8) : "—"));
    versions.appendChild(vrows);
    root.appendChild(versions);
    }

    if (scorecard && dock.advanced) {
      var score = h("div", "ac-section");
      score.appendChild(h("div", "ac-section-title", "验收计分（campaign.scorecard）"));
      var scoreRows = h("div", "ac-rows");
      scoreRows.appendChild(infoRow("通过单元", fmtNum(scorecard.acceptedUnits) + " / " + fmtNum(scorecard.totalUnits)));
      scoreRows.appendChild(infoRow("每单元 Token", scorecard.tokensPerAcceptedUnit === null || scorecard.tokensPerAcceptedUnit === undefined ? "—" : fmtNum(scorecard.tokensPerAcceptedUnit)));
      scoreRows.appendChild(infoRow("节点数", fmtNum(scorecard.nodes)));
      scoreRows.appendChild(infoRow("重试/介入", fmtNum(scorecard.retries) + " / " + fmtNum(scorecard.humanInterventions)));
      scoreRows.appendChild(infoRow("耗时", fmtDuration(scorecard.durationMs)));
      score.appendChild(scoreRows);
      root.appendChild(score);
    }
    if (dock.advanced) root.appendChild(h("div", "ac-inline-note", "事件流、账本尾部与审批历史在「历史（账本/事件）」页签。"));
        var redlineCard = renderRedlinesCard(campaign);
    if (redlineCard) root.appendChild(redlineCard);
    return root;
  }

  // ---------- 依赖泳道 ----------
  function computeFocusSet() {
    var focus = dock.detailFocus;
    if (!focus) return null;
    var set = {};
    set[focus] = true;
    dock.nodes.forEach(function (node) {
      if (node.id === focus) {
        node.deps.forEach(function (dep) { set[dep] = true; });
      }
      if (node.deps.indexOf(focus) >= 0) set[node.id] = true;
    });
    return set;
  }

  function renderLanesTab() {
    var root = fragment();
    var head = h("div", "ac-section");
    head.appendChild(h("div", "ac-section-title", "四列泳道：执行 → 集成 → 验收 → 审计"));
    var campaign = (dock.detail && dock.detail.campaign) || {};
    var windowTotal = dock.nodePage && dock.nodePage.total !== undefined ? dock.nodePage.total : dock.nodes.length;
    var topo = pmGroupTopology(dock.nodes, NODES_MAX);
    var groupCounts = topo && Array.isArray(topo.groups) ? topo.groups : [];
    var groupText = groupCounts.map(function (group) { return group.label + " " + fmtNum(group.count); }).join(" · ");
    head.appendChild(h("div", "ac-zone-note", "验收分母 = 全量 units（固定为 " + fmtUnits(campaign.units) + " 个单元；筛选、加载更多都不改变分母）；当前展示窗口 " + dock.nodes.length + " / 共 " + fmtNum(windowTotal) + " 个节点。"));
    head.appendChild(h("div", "ac-dag-note", "窄屏不画依赖边线：<640px 节点区按泳道纵向列表；640–959px 四列可横向滚动（每列最小 160px）；≥960px 四列网格。依赖关系见每张卡片里的「← 上游」按钮。"));
    var legend = h("div", "ac-legend");
    legend.appendChild(h("span", null, "按 phase/组聚合：" + (groupText || "四列泳道")));
    legend.appendChild(h("span", null, "已加载 " + dock.nodes.length + " / 共 " + fmtNum(windowTotal)));
    legend.appendChild(h("span", null, "边 = 依赖（上游 → 下游；只画已加载节点之间）"));
    var unexpanded = topo && topo.hidden > 0 ? topo.hidden : Math.max(0, windowTotal - dock.nodes.length);
    if (unexpanded > 0) legend.appendChild(h("span", null, "未展开 " + fmtNum(unexpanded) + " 个（截断原因：节点窗口 " + NODES_MAX + "；已加载 " + dock.nodes.length + " / 共 " + fmtNum(windowTotal) + "）"));
    else legend.appendChild(h("span", null, "未展开 0 个（节点窗口 " + NODES_MAX + "）"));
    if (dock.detailFocus) legend.appendChild(h("span", null, "聚焦 " + dock.detailFocus + "：再点一次取消"));
    head.appendChild(legend);
    root.appendChild(head);

    if (!dock.nodes.length) {
      root.appendChild(emptyState("暂无节点", "该集群还没有可见节点，或当前筛选没有命中。", [
        { label: "清除筛选", onClick: clearNodeFilter },
        { label: "加载详情", onClick: function () { loadDetail(dock.selectedId, { quiet: false }); } }
      ]));
      return root;
    }

    var focusSet = computeFocusSet();
    var wrap = h("div", "ac-lanes-wrap");
    var lanes = h("div", "ac-lanes");
    LANES.forEach(function (lane) {
      var col = h("div", "ac-lane");
      col.setAttribute("data-lane", lane.id);
      var laneHead = h("div", "ac-lane-head");
      laneHead.appendChild(h("span", null, lane.label));
      var laneNodes = dock.nodes.filter(function (node) { return laneOf(node) === lane.id; })
        .sort(function (a, b) { return naturalCompare(a.id, b.id); });
      laneHead.appendChild(h("span", "ac-lane-count", String(laneNodes.length)));
      col.appendChild(laneHead);
      if (!laneNodes.length) col.appendChild(h("div", "ac-lane-empty", lane.empty));
      laneNodes.forEach(function (node) { appendIf(col, renderNodeCard(node, focusSet)); });
      lanes.appendChild(col);
    });
    wrap.appendChild(lanes);
    wrap.appendChild(h("div", "ac-edge-note"));
    var svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "ac-edges");
    svg.setAttribute("aria-hidden", "true");
    wrap.appendChild(svg);
    root.appendChild(wrap);

    var inspect = nodeById(dock.inspectNode);
    if (inspect) appendIf(root, renderInspector(inspect));
    if (dock.nodePage && dock.nodePage.hasMore) root.appendChild(moreNodesButton());
    return root;
  }

  function renderNodeCard(node, focusSet) {
    var card = h("div", "ac-node");
    card.setAttribute("data-nid", node.id);
    card.setAttribute("tabindex", "0");
    card.setAttribute("role", "button");
    card.title = node.title || node.id;
    if (dock.inspectNode === node.id) card.setAttribute("data-focus", "true");
    if (focusSet && !focusSet[node.id]) card.className += " ac-node-dim";
    var head = h("div", "ac-node-head");
    head.appendChild(h("i", "ac-dot ac-dot-" + nodeTone(node.status)));
    head.appendChild(h("span", "ac-node-id", node.id));
    head.appendChild(h("span", "ac-lane-count", statusLabel(node.status)));
    // W70-1：节点验收态（如 completed · 验收 rejected）与当前错误（仅 currentError/failed）。
    appendIf(head, nodeAcceptanceBadge(node, "node-acceptance"));
    card.appendChild(head);
    card.appendChild(h("div", "ac-node-title", node.title || "(未命名)"));
    var curErr = nodeCurrentError(node);
    if (curErr) {
      var errEl = h("div", "ac-node-err", "当前错误：" + curErr);
      errEl.setAttribute("data-field", "node-current-error");
      card.appendChild(errEl);
    }
    var meta = h("div", "ac-node-meta");
    meta.appendChild(h("span", null, modelShort(node)));
    meta.appendChild(h("span", null, "tok " + fmtTokens(node.tokens)));
    meta.appendChild(nodePermissionBadge(node, ""));
    appendIf(meta, nodeModeBadge(node));
    appendIf(meta, nodeNativeSessionBadge(node));
    appendNodeTeamBadges(meta, node);
    if (node.attempts > 1) meta.appendChild(h("span", null, "重试 " + (node.attempts - 1)));
    if (node.deps.length) {
      node.deps.forEach(function (dep) {
        var chip = h("button", "ac-node-dep", "←" + dep);
        chip.type = "button";
        chip.title = "聚焦依赖 " + dep;
        chip.addEventListener("click", function (event) {
          event.stopPropagation();
          dock.detailFocus = dock.detailFocus === dep ? null : dep;
          dock.inspectNode = dep;
          render();
        });
        meta.appendChild(chip);
      });
    }
    card.appendChild(meta);
    var toggle = function () {
      if (dock.inspectNode === node.id) {
        dock.inspectNode = null;
        dock.detailFocus = null;
      } else {
        dock.inspectNode = node.id;
        dock.detailFocus = node.id;
      }
      render();
    };
    card.addEventListener("click", toggle);
    card.addEventListener("keydown", function (event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    });
    return card;
  }

  function drawLaneEdges(wrap) {
    if (!wrap) return;
    var svg = wrap.querySelector(".ac-edges");
    if (!svg) return;
    var box = wrap.getBoundingClientRect();
    if (!box.width || !box.height) return;
    svg.setAttribute("viewBox", "0 0 " + Math.round(box.width) + " " + Math.round(box.height));
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var cards = {};
    var cardEls = wrap.querySelectorAll(".ac-node[data-nid]");
    for (var i = 0; i < cardEls.length; i += 1) {
      cards[cardEls[i].getAttribute("data-nid")] = cardEls[i];
    }
    var byId = {};
    dock.nodes.forEach(function (node) { byId[node.id] = node; });
    var focus = dock.detailFocus;
    var edges = [];
    dock.nodes.forEach(function (target) {
      target.deps.forEach(function (dep) {
        if (!byId[dep]) return;
        var sourceEl = cards[dep];
        var targetEl = cards[target.id];
        if (!sourceEl || !targetEl) return;
        if (focus && dep !== focus && target.id !== focus) return;
        edges.push({ source: sourceEl, target: targetEl, hot: !!focus });
      });
    });
    var totalEdges = edges.length;
    var truncated = 0;
    if (totalEdges > MAX_EDGES) {
      truncated = totalEdges - MAX_EDGES;
      edges = edges.slice(0, MAX_EDGES);
    }
    var edgeNote = wrap.querySelector(".ac-edge-note");
    if (edgeNote) {
      edgeNote.textContent = truncated > 0
        ? "边线截断：共 " + fmtNum(totalEdges) + " 条依赖，只画前 " + MAX_EDGES + " 条（MAX_EDGES），其余 " + fmtNum(truncated) + " 条未绘制；可用筛选或聚焦收窄。"
        : "";
    }
    edges.forEach(function (edge) {
      var sourceRect = edge.source.getBoundingClientRect();
      var targetRect = edge.target.getBoundingClientRect();
      var x1, y1, x2, y2;
      var sameLane = edge.source.parentNode === edge.target.parentNode;
      if (sameLane) {
        x1 = sourceRect.left + sourceRect.width / 2 - box.left;
        y1 = sourceRect.bottom - box.top;
        x2 = targetRect.left + targetRect.width / 2 - box.left;
        y2 = targetRect.top - box.top;
      } else {
        x1 = sourceRect.right - box.left;
        y1 = sourceRect.top + sourceRect.height / 2 - box.top;
        x2 = targetRect.left - box.left;
        y2 = targetRect.top + targetRect.height / 2 - box.top;
      }
      var dx = Math.max(18, Math.abs(x2 - x1) / 2);
      var path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", "M" + Math.round(x1) + " " + Math.round(y1) +
        " C" + Math.round(x1 + dx) + " " + Math.round(y1) +
        " " + Math.round(x2 - dx) + " " + Math.round(y2) +
        " " + Math.round(x2) + " " + Math.round(y2));
      path.setAttribute("class", edge.hot ? "ac-edge ac-edge-hot" : "ac-edge");
      svg.appendChild(path);
    });
  }

  // 产物四态：available / missing / changed / contentExpired —— 颜色 + 中文文字都必须可见。
  var ARTIFACT_STATUS_VIEW = {
    available: { label: "可用", tone: "ok" },
    missing: { label: "缺失", tone: "bad" },
    changed: { label: "已变更", tone: "warn" },
    contentExpired: { label: "内容过期", tone: "warn" },
    expired: { label: "内容过期", tone: "warn" }
  };

  function artifactStatusHit(artifact) {
    var status = artifact && artifact.status ? String(artifact.status) : "missing";
    var hit = ARTIFACT_STATUS_VIEW[status] || { label: "未知（" + status + "）", tone: "warn" };
    return {
      status: status,
      label: artifact && artifact.statusLabel ? String(artifact.statusLabel) : hit.label,
      tone: hit.tone
    };
  }

  // 验收标记在旧账本/旧 payload 里可能是字符串、布尔或对象；对象直接进 textContent 会变成
  // "[object Object]"。统一投影成可读文本：状态字段优先，其次 accepted 布尔，未知回落「—」。
  function acceptanceScalarText(value) {
    if (typeof value === "string") {
      var text = value.trim();
      return text && text.indexOf("[object Object]") < 0 ? text : "";
    }
    if (typeof value === "boolean") return value ? "已验收" : "未验收";
    if (typeof value === "number") return isFinite(value) ? String(value) : "";
    if (value && typeof value === "object") {
      var nested = ["label", "text", "name"];
      for (var i = 0; i < nested.length; i++) {
        var inner = value[nested[i]];
        if (typeof inner === "string" && inner.trim()) return inner.trim();
      }
    }
    return "";
  }

  function acceptanceText(acceptance) {
    if (acceptance === undefined || acceptance === null) return "—";
    if (typeof acceptance !== "object") return acceptanceScalarText(acceptance) || "—";
    var fields = ["status", "state", "verdict", "result", "acceptedAtVersion"];
    for (var i = 0; i < fields.length; i++) {
      var text = acceptanceScalarText(acceptance[fields[i]]);
      if (text) return text;
    }
    if (acceptance.accepted === true) return "已验收";
    if (acceptance.accepted === false) return "未验收";
    return "—";
  }

  function renderInspector(node) {
    var box = h("div", "ac-inspector");
    var team = teamViewOf(node);
    var title = h("div", "ac-section-title");
    title.appendChild(h("span", null, "节点检查器（证据）"));
    title.appendChild(h("span", "ac-spacer"));
    title.appendChild(btn("关闭", "ac-btn-ghost ac-btn-sm", function () {
      dock.inspectNode = null;
      dock.detailFocus = null;
      render();
    }));
    box.appendChild(title);
    box.appendChild(infoRow("节点", node.id + " · " + kindLabel(node.kind) + " · " + statusLabel(node.status)));
    box.appendChild(infoRow("标题", node.title || "—"));
    box.appendChild(infoRow("执行版本", node.executionRevision ? shortId(node.executionRevision) : "—"));
    box.appendChild(infoRow("验收标记", node.acceptedAtVersion || acceptanceText(node.acceptance)));
    var inspAcc = nodeAcceptanceBadge(node, "inspector-node-acceptance");
    if (inspAcc) {
      var inspAccRow = h("div", "ac-inspector-row");
      inspAccRow.setAttribute("data-field", "inspector-acceptance-state");
      inspAccRow.appendChild(h("span", "ac-inspector-key", "验收态"));
      var inspAccVal = h("span", "ac-inspector-val");
      inspAccVal.appendChild(inspAcc);
      inspAccRow.appendChild(inspAccVal);
      box.appendChild(inspAccRow);
    }
    box.appendChild(infoRow("模型", node.model ? PM.formatModel ? PM.formatModel(node.model) : (node.model.label || "—") : (node.modelReason || "—")));
    if (node.actualModel) box.appendChild(infoRow("实际模型", formatModelValue(node.actualModel)));
    box.appendChild(infoRow("Token", "入 " + fmtNum(node.tokens.input) + " / 出 " + fmtNum(node.tokens.output)));
    box.appendChild(infoRow("尝试", String(node.attempts || 0) + (node.attempts > 1 ? "（含重试 " + (node.attempts - 1) + " 次）" : "")));
    var sessionText = node.sessionId || "未创建或未回传";
    // W68：受管 lead 的团队块只展示尾号；完整会话 ID 仍可通过「复制会话 ID」取用，不在 DOM 文本里裸露。
    if (team && node.sessionId) sessionText = "…" + String(node.sessionId).slice(-8);
    box.appendChild(infoRow("会话", sessionText));
    box.appendChild(infoRow("执行模式", node.modeFallbackReason
      ? "session（subagent 回退：" + String(node.modeFallbackReason) + "）"
      : (node.sessionMode === "subagent" ? "subagent" : (node.sessionMode === "native" ? "native（宿主原生会话）" : "session"))));
    box.appendChild(infoRow("角色手册", node.manualIds && node.manualIds.length ? node.manualIds.join("、") + (node.manualHash ? "（hash " + String(node.manualHash).slice(0, 8) + "）" : "") : "—"));
    box.appendChild(infoRow("写入范围", node.writeScope || "—"));
    var permissionRow = h("div", "ac-inspector-row");
    permissionRow.appendChild(h("span", "ac-inspector-key", "能力权限"));
    var permissionVal = h("span", "ac-inspector-val");
    permissionVal.appendChild(nodePermissionBadge(node, ""));
    permissionRow.appendChild(permissionVal);
    box.appendChild(permissionRow);
    box.appendChild(infoRow("依赖", node.deps.length ? node.deps.join(" → ") : "无"));
    box.appendChild(infoRow("结果摘要", node.summary || "—"));
    box.appendChild(infoRow("验收", acceptanceText(node.acceptance)));
    // W70-1：当前错误只用 currentError（或 failed 的 error）；历史错误放尝试历史，不抢当前。
    var inspectorErr = nodeCurrentError(node);
    if (inspectorErr) {
      var errRow = infoRow("当前错误", inspectorErr, true);
      errRow.setAttribute("data-field", "inspector-current-error");
      box.appendChild(errRow);
    }
    var histEntries = nodeHistoryEntries(node);
    if (histEntries.length) {
      var histBox = h("div", "ac-section ac-node-attempt-history");
      histBox.setAttribute("data-field", "node-attempt-history");
      histBox.appendChild(h("div", "ac-section-title", "尝试历史（只读，非当前错误）"));
      histEntries.forEach(function (entry) {
        var hRow = h("div", "ac-preview-row ac-history-item");
        hRow.setAttribute("data-field", "node-attempt-history-item");
        hRow.appendChild(h("span", "ac-preview-k", entry.meta || "历史"));
        hRow.appendChild(h("span", null, entry.message));
        histBox.appendChild(hRow);
      });
      box.appendChild(histBox);
    }
    appendIf(box, renderNodeTeam(team));

    var checks = Array.isArray(node.constraintChecks) ? node.constraintChecks : [];
    var checkSection = h("div", "ac-section");
    checkSection.appendChild(h("div", "ac-section-title", "约束核对（" + checks.length + "）"));
    if (!checks.length) checkSection.appendChild(h("div", "ac-inline-note", "该节点没有约束核对记录。"));
    checks.forEach(function (check) {
      var state = check && (check.state || check.status) ? String(check.state || check.status) : "unknown";
      var map = { pass: ["通过", "ok"], fail: ["失败", "bad"], unknown: ["未知（不计通过）", "warn"], notExercised: ["未执行（不计通过）", "warn"] };
      var hit = map[state] || ["状态 " + state, "warn"];
      var row = h("div", "ac-question-meta");
      row.appendChild(h("span", "ac-mono", check && (check.constraintId || check.id) ? String(check.constraintId || check.id) : "?"));
      row.appendChild(badge(hit[0], hit[1]));
      if (check && check.evidence) row.appendChild(h("span", null, String(check.evidence).slice(0, 240)));
      checkSection.appendChild(row);
    });
    box.appendChild(checkSection);

    var evidence = Array.isArray(node.evidence) ? node.evidence : null;
    if (evidence && evidence.length) {
      var evSection = h("div", "ac-section");
      evSection.appendChild(h("div", "ac-section-title", "证据（报告）"));
      evidence.forEach(function (item) {
        var row = h("div", "ac-question-meta");
        row.appendChild(h("span", null, String(item && item.title ? item.title : "证据")));
        if (item && item.hash) row.appendChild(h("span", "ac-mono", "sha256:" + String(item.hash).slice(0, 12)));
        evSection.appendChild(row);
      });
      box.appendChild(evSection);
    } else if (node.kind === "verify" || node.kind === "audit") {
      box.appendChild(h("div", "ac-warn-note", "该节点没有回传证据条目；验收不因证据缺失而通过。"));
    }
    var artifacts = Array.isArray(node.artifacts) ? node.artifacts : null;
    var artSection = h("div", "ac-section");
    var artTitle = h("div", "ac-section-title", "产物证据");
    if (node.envelope && node.envelope.stale) artTitle.appendChild(badge("envelope 已失效", "warn"));
    artSection.appendChild(artTitle);
    if (!artifacts) artSection.appendChild(h("div", "ac-warn-note", "服务端未返回产物明细（artifact_detail_unavailable）；不把缺失当通过。"));
    else if (!artifacts.length) artSection.appendChild(h("div", "ac-inline-note", "该节点没有产物。"));
    else {
      artifacts.forEach(function (artifact) {
        var row = h("div", "ac-question-meta");
        var name = artifact && (artifact.name || artifact.path) ? String(artifact.name || artifact.path) : "(未命名产物)";
        row.appendChild(h("span", "ac-mono", name));
        var hit = artifactStatusHit(artifact);
        var chip = badge(hit.label, hit.tone);
        chip.setAttribute("data-status", hit.status);
        chip.title = "status: " + hit.status;
        row.appendChild(chip);
        if (artifact && artifact.reusable === false) row.appendChild(h("span", null, "不可复用"));
        artSection.appendChild(row);
      });
    }
    box.appendChild(artSection);

    var history = Array.isArray(node.history) ? node.history : [];
    if (history.length || node.acceptedVersion) {
      var histSection = h("div", "ac-section");
      var histTitle = h("div", "ac-section-title");
      histTitle.appendChild(h("span", null, "历史验收（只读）"));
      if (node.acceptedVersion) histTitle.appendChild(badge("当时版本已验收", "mute"));
      histSection.appendChild(histTitle);
      if (node.acceptedVersion) histSection.appendChild(h("div", "ac-inline-note", "当时版本 " + shortId(node.acceptedVersion) + " 已验收（不代表当前版本）。"));
      history.forEach(function (entry) {
        var row = h("div", "ac-history-item");
        row.appendChild(h("span", null, entry && entry.acceptedAtVersion ? String(entry.acceptedAtVersion) : (entry && entry.revision ? shortId(entry.revision) : "当时版本")));
        row.appendChild(h("span", null, entry && entry.verdict ? String(entry.verdict) : "—"));
        row.appendChild(h("span", null, dateTimeText(entry && (entry.at || entry.decidedAt))));
        histSection.appendChild(row);
      });
      box.appendChild(histSection);
    }

    var actions = h("div", "ac-inspector-actions");
    actions.appendChild(btn("复制 ID", "ac-btn-sm", function () { copyText(node.id, "已复制节点 ID"); }));
    if (node.sessionId) {
      actions.appendChild(btn("复制会话 ID", "ac-btn-sm", function () { copyText(node.sessionId, "已复制会话 ID"); }));
      actions.appendChild(btn("跳转会话", "ac-btn-sm", function () { jumpToSession(node.sessionId); }));
    }
    box.appendChild(actions);
    return box;
  }

  function formatModelValue(value) {
    if (!value) return "—";
    if (typeof value === "string") return value.indexOf("[object Object]") >= 0 ? "模型未定" : value;
    var text = pmFormatModel ? pmFormatModel(value) : (value.label || value.model || value.id || "—");
    text = String(text === undefined || text === null ? "—" : text);
    return text.indexOf("[object Object]") >= 0 ? "模型未定" : text;
  }

  /** 节点卡片/行内的模型短标签（模型未定时退回原因或占位，不抛 ReferenceError）。 */
  function modelShort(node) {
    if (!node) return "—";
    if (node.model) return formatModelValue(node.model);
    return node.modelReason ? "模型未定" : "—";
  }

  function cancelRevealSessionTimer() {
    if (revealSessionTimer && typeof win.clearTimeout === "function") {
      try { win.clearTimeout(revealSessionTimer); } catch (e) { /* ignore */ }
    }
    revealSessionTimer = null;
  }

  /**
   * W87/C6-C7：宿主 openSession 切主区后，原生侧栏的 session 行可能在折叠分组里渲染/滚出视口。
   * 下一帧短延时起在原生 DOM 中找 [role=treeitem][data-row-key="session:<id>"] 并居中滚入可视区；
   * 找不到时有界重试（50ms × 20），容忍失败、不报错、不新建/修改 workspace。
   */
  function revealSessionRow(sessionId) {
    if (!sessionId) return false;
    var nativeDoc = win && win.document;
    var nativeRoot = nativeDoc && typeof nativeDoc.querySelectorAll === "function" ? nativeDoc : (nativeDoc && nativeDoc.body);
    if (!nativeRoot || typeof nativeRoot.querySelectorAll !== "function") return false;
    var timer = win && typeof win.setTimeout === "function" ? win.setTimeout : null;
    if (!timer) return false;
    var rowKey = "session:" + String(sessionId);
    var tries = 0;
    var maxTries = 20;
    function attempt() {
      revealSessionTimer = null;
      tries += 1;
      var rows = [];
      try { rows = nativeRoot.querySelectorAll('[role="treeitem"]') || []; } catch (e) { rows = []; }
      for (var i = 0; i < rows.length; i += 1) {
        var row = rows[i];
        var key = "";
        try { key = row && typeof row.getAttribute === "function" ? String(row.getAttribute("data-row-key") || "") : ""; } catch (e) { key = ""; }
        if (key === rowKey) {
          safeScrollIntoView(row, { block: "center", inline: "nearest" });
          return;
        }
      }
      if (tries >= maxTries) return;
      try { revealSessionTimer = timer(attempt, 50); } catch (e) { revealSessionTimer = null; }
    }
    cancelRevealSessionTimer();
    try { revealSessionTimer = timer(attempt, 50); } catch (e) { revealSessionTimer = null; return false; }
    return true;
  }

  function jumpToSession(sessionId) {
    var fn = dock.options && typeof dock.options.jump === "function" ? dock.options.jump : null;
    if (!fn && win.AgentClusterPanel && typeof win.AgentClusterPanel.openSession === "function") fn = win.AgentClusterPanel.openSession;
    function finish(ok) {
      if (ok) revealSessionRow(sessionId);
      var message = ok
        ? "已切换到该节点会话"
        : (typeof fn !== "function"
          ? "无法跳转会话：当前宿主未提供 openSession 跳转能力，请在 DSH 原生侧栏手动打开该会话"
          : "无法跳转会话：宿主 openSession 未能切到目标会话（能力尚未就绪或会话不可打开）");
      notify(message, ok ? "ok" : "warn");
      return ok;
    }
    var result = false;
    try {
      result = typeof fn === "function" ? fn(sessionId) : false;
    } catch (e) {
      result = false;
    }
    // W87 真机回归：打开归档节点会话需先 await 宿主 unarchiveSession，再 openSession；
    // makeJump 因此返回 Promise。等待期间保留面板，完成后才切主区并显示结果，避免误报失败。
    if (result && typeof result.then === "function") {
      notify("正在打开该节点会话…", "ok");
      result.then(function (ok) { finish(ok === true); }, function () { finish(false); });
      return true;
    }
    return finish(result === true);
  }

  function nodeById(id) {
    if (!id) return null;
    for (var i = 0; i < dock.nodes.length; i += 1) if (dock.nodes[i].id === id) return dock.nodes[i];
    return null;
  }

  function moreNodesButton() {
    var wrap = h("div", "ac-more");
    var total = dock.nodePage && dock.nodePage.total !== undefined ? dock.nodePage.total : null;
    if (dock.nodes.length >= NODES_MAX) {
      wrap.appendChild(h("span", "ac-count", "已达节点窗口上限 " + NODES_MAX + " 个（共 " + fmtNum(total) + "），请用筛选缩小范围"));
      return wrap;
    }
    var label = dock.moreBusy ? "加载中…" : "加载更多节点（已加载 " + dock.nodes.length + (total !== null ? " / 共 " + total : "") + "）";
    var button = btn(label, "ac-btn-sm", function () { loadDetail(dock.selectedId, { append: true }); });
    button.disabled = !!dock.moreBusy;
    wrap.appendChild(button);
    return wrap;
  }

  // ---------- 节点列表 ----------
  function renderNodesTab() {
    var root = fragment();
    var bar = h("div", "ac-toolbar");
    var kindSelect = h("select", "ac-select");
    [["", "全部类型"], ["unit", "单元"], ["integrate", "集成"], ["verify", "验收"], ["audit", "审计"]].forEach(function (opt) {
      var option = h("option", null, opt[1]);
      option.value = opt[0];
      kindSelect.appendChild(option);
    });
    kindSelect.value = dock.nodeFilter.kind;
    kindSelect.addEventListener("change", function () {
      dock.nodeFilter.kind = kindSelect.value;
      loadDetail(dock.selectedId, { quiet: false });
    });
    bar.appendChild(kindSelect);
    var select = h("select", "ac-select");
    [["", "全部状态"], ["pending", "等待"], ["running", "执行中"], ["awaiting-human", "待人工"], ["completed", "已完成"], ["failed", "失败"]].forEach(function (opt) {
      var option = h("option", null, opt[1]);
      option.value = opt[0];
      select.appendChild(option);
    });
    select.value = dock.nodeFilter.status;
    select.addEventListener("change", function () {
      dock.nodeFilter.status = select.value;
      loadDetail(dock.selectedId, { quiet: false });
    });
    bar.appendChild(select);
    var input = h("input", "ac-input");
    input.type = "search";
    input.placeholder = "搜索 id / 标题 / 任务文本（回车）";
    input.value = dock.nodeFilter.q;
    input.addEventListener("keydown", function (event) {
      if (event.key !== "Enter") return;
      dock.nodeFilter.q = input.value.trim();
      loadDetail(dock.selectedId, { quiet: false });
    });
    bar.appendChild(input);
    bar.appendChild(btn("筛选", "ac-btn-sm", function () {
      dock.nodeFilter.q = input.value.trim();
      loadDetail(dock.selectedId, { quiet: false });
    }));
    if (dock.nodeFilter.kind || dock.nodeFilter.status || dock.nodeFilter.q) {
      bar.appendChild(btn("清除", "ac-btn-ghost ac-btn-sm", clearNodeFilter));
    }
    var total = dock.nodePage && dock.nodePage.total !== undefined ? dock.nodePage.total : dock.nodes.length;
    bar.appendChild(h("span", "ac-count", "已加载 " + dock.nodes.length + " / 共 " + fmtNum(total)));
    var units = dock.detail && dock.detail.campaign ? dock.detail.campaign.units : 0;
    var filtering = !!(dock.nodeFilter.kind || dock.nodeFilter.status || dock.nodeFilter.q);
    root.appendChild(h("div", "ac-section-title", filtering ? "当前筛选（节点列表）" : "节点列表（全量窗口）"));
    root.appendChild(h("div", "ac-zone-note", "当前筛选只影响展示与筛选，不改变验收分母（" + fmtUnits(units) + " 个单元 = 全量 units）；筛选与「加载更多」都不改变分母。"));
    root.appendChild(bar);

    if (!dock.nodes.length) {
      root.appendChild(emptyState("没有匹配的节点", "试试清除筛选，或点「加载更多」。", [{ label: "清除筛选", onClick: clearNodeFilter }]));
    } else {
      var list = h("div", "ac-rows");
      dock.nodes.forEach(function (node) { appendIf(list, renderNodeRow(node)); });
      root.appendChild(list);
    }
    if (dock.nodePage && dock.nodePage.hasMore) root.appendChild(moreNodesButton());
    var inspect = nodeById(dock.inspectNode);
    if (inspect) appendIf(root, renderInspector(inspect));
    return root;
  }

  function renderNodeRow(node) {
    var row = h("button", "ac-row");
    row.type = "button";
    row.setAttribute("data-clickable", "true");
    row.appendChild(badge(statusLabel(node.status), nodeTone(node.status)));
    appendIf(row, nodeAcceptanceBadge(node, "node-row-acceptance"));
    appendIf(row, nodeModeBadge(node));
    appendIf(row, nodeNativeSessionBadge(node));
    appendNodeTeamBadges(row, node);
    row.appendChild(h("span", "ac-mono", node.id));
    var main = h("div", "ac-row-main");
    main.appendChild(h("span", "ac-row-title", node.title || "(未命名)"));
    var manualMeta = node.manualIds && node.manualIds.length ? " · 手册 " + node.manualIds.join(",") : "";
    main.appendChild(h("span", "ac-row-meta", modelShort(node) + " · token " + fmtTokens(node.tokens) + (node.deps.length ? " · 依赖 " + node.deps.join(",") : "") + manualMeta));
    var rowErr = nodeCurrentError(node);
    if (rowErr) {
      var rowErrEl = h("span", "ac-node-err", "当前错误：" + rowErr);
      rowErrEl.setAttribute("data-field", "node-row-current-error");
      main.appendChild(rowErrEl);
    }
    row.appendChild(main);
    row.addEventListener("click", function () {
      dock.inspectNode = node.id;
      dock.detailFocus = node.id;
      render();
    });
    return row;
  }

  function clearNodeFilter() {
    dock.nodeFilter = { kind: "", status: "", q: "" };
    if (dock.selectedId) loadDetail(dock.selectedId, { quiet: false });
  }

  // ---------- 约束（v3 结构化） ----------
  var CONSTRAINT_SCOPE_TYPES = [
    ["campaign", "整个任务"],
    ["node", "指定节点"],
    ["role", "指定角色"],
    ["phase", "指定阶段"],
    ["descendants", "下游闭包"]
  ];
  var CONSTRAINT_TIMING_FROM = [
    ["nextNode", "下一个节点"],
    ["nextTurn", "下一轮"],
    ["immediate", "立即"]
  ];
  var CONSTRAINT_TIMING_ON_CHANGE = [
    ["none", "不影响已完成节点"],
    ["reverify", "已完成节点失效重验"],
    ["retry", "已完成节点新 attempt"],
    ["reapprove", "已完成节点等新 grant"]
  ];
  var CONSTRAINT_ENFORCEMENT = ["prompt", "checklist", "machine", "tool", "approval"];
  var CONSTRAINT_VALIDATION = [["semantic", "语义核对（验收会话）"], ["human", "人类判断"], ["machine", "机器规则"]];

  function constraintItems() {
    var state = dock.detail && dock.detail.constraintState;
    if (state && Array.isArray(state.active) && state.active.length) return state.active;
    var current = dock.detail && dock.detail.constraints;
    if (Array.isArray(current)) return current;
    return [];
  }

  function normalizeConstraintItem(item) {
    if (typeof item === "string") {
      return { id: "", key: "", text: item, legacy: true, status: "active", blocking: true, enforcement: [], validation: "semantic", scope: null, timing: null, source: null };
    }
    if (!item || typeof item !== "object") return null;
    return {
      id: typeof item.id === "string" ? item.id : "",
      key: typeof item.key === "string" ? item.key : "",
      text: typeof item.text === "string" ? item.text : "",
      legacy: !!item.legacy,
      status: typeof item.status === "string" ? item.status : "active",
      blocking: item.blocking !== false,
      enforcement: Array.isArray(item.enforcement) ? item.enforcement : [],
      validation: typeof item.validation === "string" ? item.validation : "semantic",
      scope: item.scope && typeof item.scope === "object" ? item.scope : null,
      timing: item.timing && typeof item.timing === "object" ? item.timing : null,
      source: item.source && typeof item.source === "object" ? item.source : null,
      supersedes: item.supersedes || null,
      createdAt: item.createdAt || null,
      note: item.note || "",
      stale: !!item.stale,
      delivery: item.delivery || null,
      ack: item.ack || null,
      check: item.check || null
    };
  }

  function constraintScopeText(scope) {
    if (!scope) return "—";
    var type = scope.type || "campaign";
    var ids = Array.isArray(scope.ids) ? scope.ids : [];
    if (type === "campaign") return "整个任务";
    return type + (ids.length ? "：" + ids.join(",") : "（空）");
  }

  function constraintTimingText(timing) {
    if (!timing) return "—";
    var from = timing.from || "nextNode";
    var onChange = timing.onChange || "none";
    return from + (onChange && onChange !== "none" ? " · 变化时 " + onChange : "");
  }

  function constraintSourceText(source) {
    if (!source) return "—";
    return (source.kind || "?") + (source.principalId ? " · " + source.principalId : "") + (source.origin ? "（" + source.origin + "）" : "");
  }

  function constraintStatusChip(item) {
    var map = { active: ["生效中", "ok"], withdrawn: ["已撤回", "mute"], superseded: ["已替换", "mute"] };
    var hit = map[item.status] || ["状态 " + item.status, "warn"];
    return badge(hit[0], hit[1]);
  }

  function constraintCheckOf(item) {
    if (item.check) return item.check;
    var state = dock.detail && dock.detail.constraintState;
    if (!state || !Array.isArray(state.nodeChecks)) return null;
    for (var i = 0; i < state.nodeChecks.length; i += 1) {
      var check = state.nodeChecks[i];
      if (check && (check.constraintId === item.id)) return check;
    }
    return null;
  }

  function constraintDeliveryOf(item) {
    if (item.delivery) return item.delivery;
    var state = dock.detail && dock.detail.constraintState;
    if (!state || !Array.isArray(state.deliveries)) return null;
    for (var i = 0; i < state.deliveries.length; i += 1) {
      var delivery = state.deliveries[i];
      if (delivery && delivery.constraintId === item.id) return delivery;
    }
    return null;
  }

  function parseConstraintIds(value) {
    return String(value || "").split(/[,，\s]+/).map(function (part) { return part.trim(); }).filter(Boolean);
  }

  function constraintScopeMatches(node, scope) {
    var type = scope && scope.type ? scope.type : "campaign";
    var ids = scope && Array.isArray(scope.ids) ? scope.ids : [];
    if (type === "campaign") return true;
    if (!ids.length) return false;
    if (type === "node") return ids.indexOf(node.id) >= 0;
    if (type === "role") return ids.indexOf(String(node.role || node.kind || "")) >= 0;
    if (type === "phase") return ids.indexOf(String(node.phaseId || "")) >= 0;
    if (type === "descendants") {
      var byId = {};
      (dock.nodes || []).forEach(function (item) { byId[item.id] = item; });
      var seen = {};
      var stack = Array.isArray(node.deps) ? node.deps.slice() : [];
      while (stack.length) {
        var dep = stack.pop();
        if (!dep || seen[dep]) continue;
        seen[dep] = true;
        if (ids.indexOf(dep) >= 0) return true;
        var up = byId[dep];
        if (up && Array.isArray(up.deps)) stack = stack.concat(up.deps);
      }
      return false;
    }
    return false;
  }

  function isRunningStatus(status) { return status === "running" || status === "awaiting-human"; }

  function constraintEffectPreview() {
    var nodes = Array.isArray(dock.nodes) ? dock.nodes : [];
    var scope = { type: dock.constraint.scopeType, ids: parseConstraintIds(dock.constraint.scopeIds) };
    var matched = nodes.filter(function (node) { return constraintScopeMatches(node, scope); });
    var running = matched.filter(function (node) { return isRunningStatus(node.status); });
    var pending = matched.filter(function (node) { return node.status === "pending"; });
    var completed = matched.filter(function (node) { return node.status === "completed"; });
    var windowed = dock.nodePage && dock.nodePage.total !== undefined && dock.nodePage.total !== null && dock.nodePage.total > nodes.length;
    var lines = [];
    lines.push("命中 " + matched.length + " 个已加载节点" + (windowed ? "（节点窗口 " + nodes.length + " / 共 " + dock.nodePage.total + "）" : ""));
    lines.push(running.length ? "运行中 " + running.length + " 个 → 立即 steer 投递" : "无运行中节点可立即投递");
    lines.push(pending.length ? "未开始 " + pending.length + " 个 → 新约束进入下一个 revision" : "无未开始节点");
    if (completed.length) {
      var onChange = dock.constraint.timingOnChange;
      if (!onChange || onChange === "none") lines.push("已完成 " + completed.length + " 个 → 不失效（保留当时验收）");
      else lines.push("已完成 " + completed.length + " 个 → 按 " + onChange + " 失效（标 stale / 新 attempt / 等新 grant）");
    }
    var warn = "";
    if (!matched.length) warn = "范围未命中任何已加载节点：提交后会进入安全点暂停，等待人类确认，不会静默继续。";
    else if (!running.length && !pending.length) warn = "没有可投递的节点（无运行中/未开始）：提交后会进入安全点暂停，等待人类确认。";
    if (dock.constraint.enforcement.indexOf("machine") >= 0 || dock.constraint.enforcement.indexOf("tool") >= 0 || dock.constraint.validation === "machine") {
      warn = (warn ? warn + " " : "") + "机器执行/验收需要服务端已注册规则，否则会 422 unknown_rule / rule_required。";
    }
    return { lines: lines, warn: warn, matched: matched.length, windowed: windowed };
  }

  function renderConstraintRevisionBar() {
    var state = dock.detail && dock.detail.constraintState;
    var bar = h("div", "ac-approval");
    var head = h("div", "ac-approval-title", "约束版本");
    bar.appendChild(head);
    var facts = h("div", "ac-facts");
    addFact(facts, "revision", state && state.revision ? state.revision : "—");
    addFact(facts, "activeHash", state && state.hash ? String(state.hash).slice(0, 16) : "—");
    addFact(facts, "来源", state && state.revisionSource ? state.revisionSource : "—");
    addFact(facts, "isCurrent", state && state.isCurrent === false ? "否（历史 revision）" : "是");
    bar.appendChild(facts);
    var actions = h("div", "ac-approval-actions");
    actions.appendChild(btn("刷新", "ac-btn-sm", function () { loadDetail(dock.selectedId, { force: true }); }));
    actions.appendChild(btn("查看历史", "ac-btn-ghost ac-btn-sm", function () { dock.constraint.historyOpen = true; dock.constraint.subtab = "history"; render(); }));
    bar.appendChild(actions);
    if (!state) bar.appendChild(h("div", "ac-warn-note", "服务端未返回约束状态（GET /api/constraints 不可用或插件未 ready）；下面展示 campaign.constraints 兼容视图，写入前请先刷新。"));
    return bar;
  }

  function renderConstraintCard(item) {
    var campaign = dock.detail && dock.detail.campaign;
    var card = h("div", "ac-constraint");
    var head = h("div", "ac-constraint-head");
    head.appendChild(h("span", "ac-mono", item.id || "(legacy)"));
    head.appendChild(constraintStatusChip(item));
    head.appendChild(badge(item.blocking ? "阻塞" : "非阻塞", item.blocking ? "warn" : "mute"));
    if (item.stale) head.appendChild(badge("旧版本（stale）", "warn"));
    if (item.legacy) head.appendChild(badge("旧字符串", "mute"));
    card.appendChild(head);
    card.appendChild(h("div", "ac-constraint-text", item.text || "(空约束)"));
    var meta = h("div", "ac-constraint-meta");
    var parts = [];
    if (item.key) parts.push("key " + item.key);
    parts.push("范围 " + constraintScopeText(item.scope));
    parts.push("时机 " + constraintTimingText(item.timing));
    parts.push("执行 " + (item.enforcement.length ? item.enforcement.join("/") : "prompt"));
    parts.push("验收 " + item.validation);
    parts.push("来源 " + constraintSourceText(item.source));
    if (item.createdAt) parts.push("创建 " + dateTimeText(item.createdAt));
    meta.textContent = parts.join(" · ");
    card.appendChild(meta);
    var delivery = constraintDeliveryOf(item);
    if (delivery) {
      var dstate = delivery.state || delivery.status || "unknown";
      var dmap = { delivered: ["投递：已投递", "ok"], pending: ["投递：待投递", "warn"], failed: ["投递：失败", "bad"] };
      var hit = dmap[dstate] || ["投递：" + dstate, "warn"];
      var drow = h("div", "ac-question-meta");
      var dchip = badge(hit[0], hit[1]);
      dchip.setAttribute("data-delivery", dstate);
      drow.appendChild(dchip);
      if (Array.isArray(delivery.nodeIds) && delivery.nodeIds.length) drow.appendChild(h("span", null, "节点 " + delivery.nodeIds.slice(0, 6).join(",") + (delivery.nodeIds.length > 6 ? "…" : "")));
      card.appendChild(drow);
    }
    var ack = item.ack || null;
    if (ack) {
      var arow = h("div", "ac-question-meta");
      arow.appendChild(badge("回执（ack）已确认", "ok"));
      arow.appendChild(h("span", null, (ack.nodeId || "?") + " · " + dateTimeText(ack.at || ack.ackAt) + (ack.note ? " · " + ack.note : "")));
      card.appendChild(arow);
    }
    var check = constraintCheckOf(item);
    if (check) {
      var cstate = check.state || check.status || "unknown";
      var cmap = { pass: ["核对通过", "ok"], fail: ["核对失败", "bad"], unknown: ["核对未知", "warn"], notExercised: ["未执行核对", "warn"] };
      var chit = cmap[cstate] || ["核对 " + cstate, "warn"];
      card.appendChild(h("div", "ac-question-meta", (check.nodeId ? check.nodeId + " · " : "") + chit[0] + (check.evidence ? "：" + String(check.evidence).slice(0, 200) : "")));
    }
    if (campaign && !constraintReadOnly(campaign) && item.status === "active" && item.id && !item.legacy) {
      var actions = h("div", "ac-approval-actions");
      actions.appendChild(btn("替换", "ac-btn-sm", function () { openConstraintForm("supersede", item); }));
      actions.appendChild(btn("撤回", "ac-btn-danger ac-btn-sm", function () { openConstraintForm("withdraw", item); }));
      card.appendChild(actions);
    }
    return card;
  }

  function openConstraintForm(action, item) {
    dock.constraint.action = action;
    dock.constraint.targetId = item && item.id ? item.id : "";
    dock.constraint.error = null;
    dock.constraint.revisionRefreshFor = null;
    if (action === "supersede" && item) {
      dock.constraint.text = item.text;
      dock.constraint.key = item.key || "";
      dock.constraint.blocking = item.blocking !== false;
      dock.constraint.enforcement = item.enforcement && item.enforcement.length ? item.enforcement.slice() : ["prompt"];
      dock.constraint.validation = item.validation || "semantic";
      dock.constraint.scopeType = item.scope && item.scope.type ? item.scope.type : "campaign";
      dock.constraint.scopeIds = item.scope && Array.isArray(item.scope.ids) ? item.scope.ids.join(",") : "";
      dock.constraint.timingFrom = item.timing && item.timing.from ? item.timing.from : "nextNode";
      dock.constraint.timingOnChange = item.timing && item.timing.onChange ? item.timing.onChange : "none";
    }
    dock.detailTab = "constraints";
    dock.constraint.subtab = "active";
    render();
  }

  // 表单打开时 GET /api/constraints 可能还没返回（constraintState=null）：展示可读错误并自动补一次详情
  // 刷新，而不是让「提交约束」静默失败。同一 campaign 只自动补一次，避免 render → loadDetail 循环。
  function requestConstraintRevisionRefresh(campaignId) {
    if (!campaignId) return;
    if (dock.constraint.revisionRefreshFor === campaignId) return;
    dock.constraint.revisionRefreshFor = campaignId;
    Promise.resolve().then(function () {
      if (!dock.detail || !dock.detail.campaign || dock.detail.campaign.id !== campaignId) return;
      loadDetail(campaignId, { force: true });
    });
  }

  function renderConstraintForm() {
    var form = h("div", "ac-preview");
    var action = dock.constraint.action || "add";
    var campaign = dock.detail && dock.detail.campaign;
    var readOnly = constraintReadOnly(campaign);
    var state = dock.detail && dock.detail.constraintState;
    var revisionMissing = !state || !state.revision;
    var titleMap = { add: "新增约束", supersede: "替换约束", withdraw: "撤回约束" };
    form.appendChild(h("div", "ac-preview-title", titleMap[action] || "约束操作"));
    if (readOnly) form.appendChild(h("div", "ac-inline-note", "任务已结束（completed/cancelled）：约束只读，提交已禁用。"));
    if (dock.constraint.targetId) form.appendChild(h("div", "ac-inline-note", "目标：" + dock.constraint.targetId));
    if (revisionMissing) {
      form.appendChild(h("div", "ac-error-text", "缺少约束 revision，正在刷新（GET /api/constraints）；刷新完成前不能提交。"));
      requestConstraintRevisionRefresh(campaign ? campaign.id : "");
    }

    if (action !== "withdraw") {
      var grid = h("div", "ac-form-grid");
      var textField = h("label", "ac-field");
      textField.appendChild(h("span", "ac-field-label", "约束正文（必填）"));
      var textArea = h("textarea", "ac-textarea");
      textArea.value = dock.constraint.text || "";
      textArea.maxLength = 4000;
      textArea.placeholder = "例如：只改 web/panel.js 与 locale；不要新增依赖；中文注释保留。";
      textArea.addEventListener("input", function () { dock.constraint.text = textArea.value; });
      textField.appendChild(textArea);
      grid.appendChild(textField);

      var keyField = h("label", "ac-field");
      keyField.appendChild(h("span", "ac-field-label", "key（可选，替换时保持不变）"));
      var keyInput = h("input", "ac-input");
      keyInput.value = dock.constraint.key || "";
      keyInput.placeholder = "如 delivery.format";
      keyInput.addEventListener("input", function () { dock.constraint.key = keyInput.value; });
      keyField.appendChild(keyInput);
      grid.appendChild(keyField);

      var scopeField = h("label", "ac-field");
      scopeField.appendChild(h("span", "ac-field-label", "范围类型"));
      var scopeSelect = h("select", "ac-select");
      CONSTRAINT_SCOPE_TYPES.forEach(function (pair) {
        var option = h("option", null, pair[1]); option.value = pair[0];
        if (dock.constraint.scopeType === pair[0]) option.selected = true;
        scopeSelect.appendChild(option);
      });
      scopeSelect.addEventListener("change", function () { dock.constraint.scopeType = scopeSelect.value; dock.constraint.error = null; render(); });
      scopeField.appendChild(scopeSelect);
      grid.appendChild(scopeField);

      if (dock.constraint.scopeType !== "campaign") {
        var idsField = h("label", "ac-field");
        idsField.appendChild(h("span", "ac-field-label", "范围 ids（逗号分隔）"));
        var idsInput = h("input", "ac-input");
        idsInput.value = dock.constraint.scopeIds || "";
        idsInput.placeholder = dock.constraint.scopeType === "role" ? "executor,verifier" : "n1,n2";
        idsInput.addEventListener("input", function () { dock.constraint.scopeIds = idsInput.value; });
        idsField.appendChild(idsInput);
        grid.appendChild(idsField);
      }

      var timingField = h("label", "ac-field");
      timingField.appendChild(h("span", "ac-field-label", "生效时机"));
      var timingSelect = h("select", "ac-select");
      CONSTRAINT_TIMING_FROM.forEach(function (pair) {
        var option = h("option", null, pair[1]); option.value = pair[0];
        if (dock.constraint.timingFrom === pair[0]) option.selected = true;
        timingSelect.appendChild(option);
      });
      timingSelect.addEventListener("change", function () { dock.constraint.timingFrom = timingSelect.value; });
      timingField.appendChild(timingSelect);
      grid.appendChild(timingField);

      var changeField = h("label", "ac-field");
      changeField.appendChild(h("span", "ac-field-label", "已完成节点变化"));
      var changeSelect = h("select", "ac-select");
      CONSTRAINT_TIMING_ON_CHANGE.forEach(function (pair) {
        var option = h("option", null, pair[1]); option.value = pair[0];
        if (dock.constraint.timingOnChange === pair[0]) option.selected = true;
        changeSelect.appendChild(option);
      });
      changeSelect.addEventListener("change", function () { dock.constraint.timingOnChange = changeSelect.value; render(); });
      changeField.appendChild(changeSelect);
      grid.appendChild(changeField);

      var validationField = h("label", "ac-field");
      validationField.appendChild(h("span", "ac-field-label", "验收方式"));
      var validationSelect = h("select", "ac-select");
      CONSTRAINT_VALIDATION.forEach(function (pair) {
        var option = h("option", null, pair[1]); option.value = pair[0];
        if (dock.constraint.validation === pair[0]) option.selected = true;
        validationSelect.appendChild(option);
      });
      validationSelect.addEventListener("change", function () {
        dock.constraint.validation = validationSelect.value;
        if (validationSelect.value === "semantic" && dock.constraint.enforcement.indexOf("machine") >= 0) {
          dock.constraint.enforcement = dock.constraint.enforcement.filter(function (v) { return v !== "machine" && v !== "tool"; });
        }
        render();
      });
      validationField.appendChild(validationSelect);
      grid.appendChild(validationField);

      form.appendChild(grid);

      var enforceRow = h("div", "ac-manuals-row");
      enforceRow.appendChild(h("span", "ac-field-label", "执行方式"));
      CONSTRAINT_ENFORCEMENT.forEach(function (name) {
        var label = h("label", "ac-check");
        var box = h("input");
        box.type = "checkbox";
        box.checked = dock.constraint.enforcement.indexOf(name) >= 0;
        box.addEventListener("change", function () {
          var current = dock.constraint.enforcement.filter(function (v) { return v !== name; });
          if (box.checked) current.push(name);
          dock.constraint.enforcement = CONSTRAINT_ENFORCEMENT.filter(function (v) { return current.indexOf(v) >= 0; });
          if (!dock.constraint.enforcement.length) dock.constraint.enforcement = ["prompt"];
          render();
        });
        label.appendChild(box);
        label.appendChild(h("span", null, name));
        enforceRow.appendChild(label);
      });
      form.appendChild(enforceRow);

      var blockingRow = h("label", "ac-check");
      var blockingBox = h("input");
      blockingBox.type = "checkbox";
      blockingBox.checked = dock.constraint.blocking !== false;
      blockingBox.addEventListener("change", function () { dock.constraint.blocking = blockingBox.checked; });
      blockingRow.appendChild(blockingBox);
      blockingRow.appendChild(h("span", null, "阻塞验收（进入验收核对清单）"));
      form.appendChild(blockingRow);

      var preview = constraintEffectPreview();
      var box = h("div", "ac-constraint-meta");
      box.appendChild(h("div", "ac-preview-title", "生效预览（基于已加载节点）"));
      preview.lines.forEach(function (line) { box.appendChild(h("div", null, "· " + line)); });
      if (preview.warn) box.appendChild(h("div", "ac-warn-note", preview.warn));
      form.appendChild(box);
    } else {
      form.appendChild(h("div", "ac-warn-note", "撤回后新 revision 生效；已完成节点保留当时验收记录，不回滚。"));
    }

    var noteField = h("label", "ac-field");
    noteField.appendChild(h("span", "ac-field-label", "操作备注（写入账本）"));
    var noteInput = h("input", "ac-input");
    noteInput.value = dock.constraint.note || "";
    noteInput.placeholder = "例如：人工补充交付格式约束";
    noteInput.addEventListener("input", function () { dock.constraint.note = noteInput.value; });
    noteField.appendChild(noteInput);
    form.appendChild(noteField);

    var actions = h("div", "ac-approval-actions");
    var submit = btn(dock.constraint.busy ? "提交中…" : (action === "withdraw" ? "确认撤回" : "提交约束"), "ac-btn-primary ac-btn-sm", submitConstraintForm);
    submit.disabled = !!dock.constraint.busy || readOnly || revisionMissing;
    submit.title = readOnly ? "任务已结束：约束只读，不能提交" : (revisionMissing ? "缺少当前约束 revision：正在刷新，刷新完成后可提交" : "");
    actions.appendChild(submit);
    actions.appendChild(btn("取消", "ac-btn-sm", function () {
      dock.constraint.action = null;
      dock.constraint.error = null;
      dock.constraint.targetId = "";
      render();
    }));
    form.appendChild(actions);
    if (dock.constraint.error) form.appendChild(h("div", "ac-error-text", dock.constraint.error));
    return form;
  }

  function submitConstraintForm() {
    if (dock.constraint.busy) return;
    var campaign = dock.detail && dock.detail.campaign;
    var state = dock.detail && dock.detail.constraintState;
    if (!campaign) return;
    if (constraintReadOnly(campaign)) {
      dock.constraint.error = "任务已结束（completed/cancelled）：约束只读，提交已禁用。";
      render();
      return;
    }
    var action = dock.constraint.action || "add";
    var operations = [];
    if (action === "withdraw") {
      if (!dock.constraint.targetId) { dock.constraint.error = "撤回必须先选中一条约束"; render(); return; }
      operations.push({ action: "withdraw", targetId: dock.constraint.targetId });
    } else {
      var text = String(dock.constraint.text || "").trim();
      if (!text) { dock.constraint.error = "约束正文不能为空"; render(); return; }
      var scopeIds = parseConstraintIds(dock.constraint.scopeIds);
      var scope = { type: dock.constraint.scopeType || "campaign", ids: scopeIds };
      if (scope.type === "campaign") scope.ids = [];
      if (scope.type !== "campaign" && !scope.ids.length) { dock.constraint.error = "非 campaign 范围必须填 ids"; render(); return; }
      if (scope.type === "role") {
        var roles = ["executor", "verifier", "integrator", "cell-leader", "auditor", "planner"];
        var bad = scope.ids.filter(function (role) { return roles.indexOf(role) < 0; });
        if (bad.length) { dock.constraint.error = "角色只接受小写：" + roles.join("/") + "（非法：" + bad.join(",") + "）"; render(); return; }
      }
      var constraint = {
        text: text,
        blocking: dock.constraint.blocking !== false,
        enforcement: dock.constraint.enforcement && dock.constraint.enforcement.length ? dock.constraint.enforcement.slice() : ["prompt"],
        validation: dock.constraint.validation || "semantic",
        scope: scope,
        timing: { from: dock.constraint.timingFrom || "nextNode", onChange: dock.constraint.timingOnChange || "none" }
      };
      if (dock.constraint.key) constraint.key = dock.constraint.key;
      if (dock.constraint.note) constraint.note = dock.constraint.note;
      if (action === "supersede") {
        if (!dock.constraint.targetId) { dock.constraint.error = "替换必须先选中一条约束"; render(); return; }
        operations.push({ action: "supersede", targetId: dock.constraint.targetId, constraint: constraint });
      } else {
        operations.push({ action: "add", constraint: constraint });
      }
    }
    var body = {
      id: campaign.id,
      baseRevision: state && state.revision ? state.revision : null,
      expectedActiveHash: state && state.hash ? state.hash : null,
      note: dock.constraint.note || "",
      operations: operations
    };
    if (!body.baseRevision) { dock.constraint.error = "缺少当前约束 revision，请先刷新（GET /api/constraints）"; render(); return; }
    dock.constraint.busy = true;
    dock.constraint.error = null;
    render();
    api("/api/constraints", { method: "POST", body: body }).then(function (result) {
      dock.constraint.busy = false;
      var revision = result && result.revision ? " → " + result.revision : "";
      dock.constraint.action = null;
      dock.constraint.targetId = "";
      dock.constraint.key = "";
      dock.constraint.text = "";
      notify("约束已提交" + revision + "（写入账本）", "ok");
      releaseFocus();
      // 提交成功后 campaign 详情与约束投影都要重取：/api/campaign 不带 constraintState，
      // 只刷新详情会让约束卡停在旧 revision（桌面复验要求 F5 才更新）。
      loadDetail(campaign.id, { force: true }).then(function () {
        loadConstraintState(campaign.id);
        loadRevisions(campaign.id);
      });
    }).catch(function (error) {
      dock.constraint.busy = false;
      var payload = error && error.payload ? error.payload : null;
      var code = payload && payload.code ? payload.code : "";
      var detail = payload && payload.message ? payload.message : "";
      var map = {
        stale_revision: "约束版本已变化（409 stale_revision）：已刷新最新版本，请重试。",
        base_revision_mismatch: "提交基于的 revision 已过期（409 base_revision_mismatch）：已刷新，请重试。",
        key_conflict: "同 key 的约束已生效（409 key_conflict）：换 key 或先替换原约束。",
        target_not_active: "目标约束已不在 active 集合（409 target_not_active）。",
        key_mismatch: "替换必须保持同一 key（409 key_mismatch）。",
        too_many_operations: "一次最多 50 条 operation（422）。",
        unknown_rule: "机器规则未注册（422 unknown_rule）。",
        rule_required: "机器执行/验收必须提供已注册规则（422 rule_required）。",
        semantic_rule_forbidden: "语义验收不能携带机器规则（422 semantic_rule_forbidden）。"
      };
      dock.constraint.error = (map[code] || actionErrorText(error)) + (detail && !map[code] ? "（" + detail + "）" : "");
      if (code === "stale_revision" || code === "base_revision_mismatch") loadDetail(campaign.id, { force: true });
      render();
    });
  }

  // completed/cancelled 任务不再接受任何约束写入；terminal 标记与 status 双保险，
  // 防止旧 payload 只带 status、不带 terminal 时漏放行。
  function constraintReadOnly(campaign) {
    if (!campaign) return true;
    var status = String(campaign.status || "");
    return !!campaign.terminal || status === "completed" || status === "cancelled";
  }

  function renderConstraintsTab() {
    var root = fragment();
    var campaign = dock.detail && dock.detail.campaign;
    var items = constraintItems().map(normalizeConstraintItem).filter(Boolean);
    var active = items.filter(function (item) { return item.status === "active"; });
    var retired = items.filter(function (item) { return item.status !== "active"; });
    var state = dock.detail && dock.detail.constraintState;
    var history = state && Array.isArray(state.history) ? state.history : [];
    appendIf(root, renderConstraintRevisionBar());
    if (campaign && constraintReadOnly(campaign)) root.appendChild(h("div", "ac-inline-note", "任务已结束：约束只读，不再提供新增/替换/撤回。"));
    var subtab = dock.constraint.subtab === "history" ? "history" : "active";
    var bar = h("div", "ac-subtabs");
    [["active", "生效中（" + active.length + "）"], ["history", "历史/已失效（" + (retired.length + history.length) + "）"]].forEach(function (pair) {
      var button = btn(pair[1], "ac-tab" + (subtab === pair[0] ? "" : ""), function () { dock.constraint.subtab = pair[0]; render(); });
      if (subtab === pair[0]) button.setAttribute("data-active", "true");
      bar.appendChild(button);
    });
    if (campaign && !constraintReadOnly(campaign)) {
      bar.appendChild(btn("新增约束", "ac-btn-primary ac-btn-sm", function () { openConstraintForm("add", null); }));
    }
    root.appendChild(bar);
    if (dock.constraint.action && subtab === "active") appendIf(root, renderConstraintForm());
    if (subtab === "active") {
      if (!active.length) root.appendChild(emptyState("还没有生效中的约束", "运行中补充的约束会 steer 到执行节点，并进入验收核对清单。", []));
      active.forEach(function (item) { appendIf(root, renderConstraintCard(item)); });
    } else {
      if (retired.length) {
        var retiredSection = h("div", "ac-section");
        retiredSection.appendChild(h("div", "ac-section-title", "已失效约束（" + retired.length + "）"));
        retired.forEach(function (item) { appendIf(retiredSection, renderConstraintCard(item)); });
        root.appendChild(retiredSection);
      }
      var historySection = h("div", "ac-section");
      historySection.appendChild(h("div", "ac-section-title", "约束 revision 历史（" + history.length + "）"));
      if (!history.length) historySection.appendChild(h("div", "ac-inline-note", "服务端未返回 revision 历史（GET /api/constraints history）。"));
      history.slice().reverse().forEach(function (entry) {
        var row = h("div", "ac-history-item");
        row.appendChild(h("span", "ac-mono", entry.revision || "—"));
        if (entry.hash) row.appendChild(h("span", "ac-mono", String(entry.hash).slice(0, 12)));
        row.appendChild(h("span", null, dateTimeText(entry.at || entry.createdAt)));
        row.appendChild(h("span", null, (entry.revisionSource || entry.source || "—") + (entry.note ? " · " + entry.note : "")));
        historySection.appendChild(row);
      });
      root.appendChild(historySection);
    }
    return root;
  }

  // ---------- 模型强度 ----------
  // ---------- 待决策区 ----------
  function attentionFallback(entry) {
    var campaign = entry && entry.campaign ? entry.campaign : (entry && entry.summary ? entry.summary : null);
    var card = h("div", "ac-attention-card");
    var head = h("div", "ac-zone-head");
    head.appendChild(h("span", "ac-zone-title", campaign ? (campaign.objective || campaign.id) : "未知任务"));
    if (campaign && campaign.status) head.appendChild(badge(statusLabel(campaign.status), campaignTone(campaign.status)));
    var actions = h("div", "ac-zone-actions");
    if (campaign && campaign.id) {
      actions.appendChild(btn("详情", "ac-btn-sm", function () { openDetail(campaign.id); }));
      actions.appendChild(btn("复制 ID", "ac-btn-ghost ac-btn-sm", function () { copyText(campaign.id, "任务 ID 已复制"); }));
    }
    head.appendChild(actions);
    card.appendChild(head);
    var note = entry && entry.error ? entry.error : (campaign && campaign.approvalDetailMissing ? "服务端计数里有待决策，但明细不可操作（可能已过期或状态不一致）。" : "明细未加载。");
    card.appendChild(h("div", "ac-warn-note", note));
    if (campaign) {
      var facts = h("div", "ac-facts");
      addFact(facts, "待审批", campaign.pendingApprovals);
      addFact(facts, "待回答", campaign.openQuestions);
      addFact(facts, "执行版本", campaign.executionRevision ? shortId(campaign.executionRevision) : "—");
      card.appendChild(facts);
    }
    return card;
  }

  function renderAttention() {
    var main = h("main", "ac-main");
    main.appendChild(zoneHead("待决策（" + attentionNumber() + "）", "只有「批准 / 回答」需要人类；历史项只读、不计入 n。任务确定后自行推进（autonomy=auto）。标题 n 与下方可操作明细逐条一致（标题取自服务端可操作总数，明细按需加载，未加载的在下方提示）。", [
      btn("刷新", "ac-btn-sm", function () { loadState({ quiet: true }); loadAttention({ force: true }); })
    ]));
    if (dock.supervisorFilter && dock.supervisorFilter !== "all") {
      var scopeNote = h("div", "ac-inline-note", "当前只看项目负责人 " + (dock.supervisorFilter === "__unbound__" ? "未绑定" : String(dock.supervisorFilter).replace(/^[sa]:/, "")) + " 的待决策。");
      var clear = btn("看全部项目负责人", "ac-btn-sm", function () { dock.supervisorFilter = "all"; render(); loadAttention({ force: true }); });
      scopeNote.appendChild(clear);
      main.appendChild(scopeNote);
    }
    if (dock.actionError) {
      main.appendChild(errorBanner("操作失败：" + (dock.actionError.message || dock.actionError.code || "未知错误"), function () {
        dock.actionError = null;
        render();
      }));
    }
    var items = Array.isArray(dock.attention.items) ? dock.attention.items : [];
    if (dock.attention.loading && !items.length) { main.appendChild(skeleton("加载待决策明细…")); return main; }
    if (dock.attention.error && !items.length) {
      main.appendChild(errorBanner("待决策明细加载失败：" + dock.attention.error, function () { loadAttention({ force: true }); }));
      return main;
    }
    var shown = 0;
    items.forEach(function (entry) {
      var campaign = entry && entry.campaign ? entry.campaign : null;
      if (!campaign) { main.appendChild(attentionFallback(entry)); return; }
      var approvals = (campaign.approvals || []).filter(function (item) { return item.actionable; });
      var questions = (campaign.questions || []).filter(function (item) { return item.actionable; });
      if (!approvals.length && !questions.length) {
        main.appendChild(attentionFallback({ campaign: campaign, error: entry.error || "服务端计数里有待决策，但明细不可操作（可能已过期或状态不一致）。" }));
        return;
      }
      shown += 1;
      var card = h("div", "ac-attention-card");
      var head = h("div", "ac-zone-head");
      head.appendChild(h("span", "ac-zone-title", campaign.objective || campaign.id));
      head.appendChild(badge(statusLabel(campaign.status), campaignTone(campaign.status)));
      if (campaign.risk === "r3") head.appendChild(badge("r3 不可逆", "bad"));
      var actions = h("div", "ac-zone-actions");
      actions.appendChild(btn("详情", "ac-btn-sm", function () { openDetail(campaign.id); }));
      head.appendChild(actions);
      card.appendChild(head);
      var meta = h("div", "ac-facts");
      addFact(meta, "工作区", campaign.workspace ? shortPath(campaign.workspace) : "—");
      addFact(meta, "执行版本", campaign.executionRevision ? shortId(campaign.executionRevision) : "—");
      addFact(meta, "约束版本", campaign.constraintRevision ? shortId(campaign.constraintRevision) : "—");
      addFact(meta, "自主度", campaign.autonomy || "—");
      card.appendChild(meta);
      questions.forEach(function (question) { appendIf(card, renderQuestionCard(question, campaign)); });
      approvals.forEach(function (approval) { appendIf(card, renderApprovalCard(approval, campaign)); });
      main.appendChild(card);
    });
    if (!items.length) {
      main.appendChild(emptyState("当前没有需要你决定的事", "所有任务都在自主推进；需要你时（批准 / 问题 / 不可逆动作）会出现在这里。未回复不等于同意。", [
        { label: "刷新", onClick: function () { loadState({ quiet: true }); loadAttention({ force: true }); } }
      ]));
    } else if (!shown && dock.list && dock.list.campaigns.length) {
      main.appendChild(h("div", "ac-inline-note", "列表里有待决策计数，但明细不可操作；请点「刷新」或进入详情核对。"));
    }
    if (dock.attention.loading && items.length) main.appendChild(h("div", "ac-inline-note", "正在刷新明细…"));
    // P1-2：标题来自服务端可操作总数，明细只加载前 12 个任务；差多少就明说，别让人以为列表缺项。
    var attentionTotal = attentionNumber();
    var loadedActionable = attentionLoadedCount();
    if (loadedActionable !== null && attentionTotal > loadedActionable) {
      var more = h("div", "ac-inline-note ac-attention-more", "还有 " + fmtNum(attentionTotal - loadedActionable) + " 个待决策未加载，点刷新。");
      more.appendChild(btn("刷新", "ac-btn-sm", function () { loadState({ quiet: true }); loadAttention({ force: true }); }));
      main.appendChild(more);
    }
    return main;
  }

  function loadAttention(opts) {
    opts = opts || {};
    if (!dock.list || !Array.isArray(dock.list.campaigns)) return Promise.resolve();
    if (dock.attention.loading) {
      if (opts.force) dock.attention.forceQueued = true;
      return dock.attention.inflight || Promise.resolve();
    }
    if (!opts.force && dock.attention.loadedAt && Date.now() - dock.attention.loadedAt < 15000) return Promise.resolve();
    var wantRender = function () { return dock.view === "attention" || dock.view === "projectOwner" || opts.forDesk === true; };
    var candidates = dock.list.campaigns.filter(function (campaign) {
      if (dock.supervisorFilter && dock.supervisorFilter !== "all" && supervisorKey(campaign) !== dock.supervisorFilter) return false;
      return !campaign.terminal && (campaign.pendingApprovals > 0 || campaign.openQuestions > 0 || campaign.approvalDetailMissing);
    });
    if (!candidates.length) {
      dock.attention.items = [];
      dock.attention.loadedAt = Date.now();
      dock.attention.error = null;
      dock.attention.forceQueued = false;
      if (wantRender()) render();
      return Promise.resolve();
    }
    dock.attention.loading = true;
    if (wantRender()) render();
    var tasks = candidates.slice(0, 12).map(function (campaign) { return loadAttentionCampaign(campaign); });
    var run = Promise.all(tasks).then(function (entries) {
      dock.attention.loading = false;
      // 已批准/已回答的条目必须在明细里立刻消失；保留没有可操作项的空壳会让
      // 待决策 n 和卡片一直挂着，看起来像「点了没反应」。
      dock.attention.items = entries.filter(function (entry) {
        if (!entry) return false;
        return attentionEntryCount(entry) > 0 || Boolean(entry.error);
      });
      dock.attention.loadedAt = Date.now();
      dock.attention.error = null;
      if (wantRender()) render();
    }).catch(function (error) {
      dock.attention.loading = false;
      dock.attention.error = errorMessage(error);
      if (wantRender()) render();
    });
    dock.attention.inflight = run.then(function () {
      dock.attention.inflight = null;
      if (dock.attention.forceQueued) {
        dock.attention.forceQueued = false;
        return loadAttention({ force: true, forDesk: true });
      }
    }, function () { dock.attention.inflight = null; });
    return dock.attention.inflight;
  }

  function loadAttentionCampaign(campaign) {
    var params = { id: campaign.id, offset: 0, limit: 1 };
    return api("/api/campaign" + buildQuery(params)).then(function (data) {
      var projected = campaignFromPayload(data, data && data.campaign);
      if (!projected) return { campaign: null, summary: campaign, error: "详情响应里没有 campaign" };
      return { campaign: projected, error: null };
    }).catch(function (error) {
      return { campaign: null, summary: campaign, error: errorMessage(error) };
    });
  }

  // ---------- W74：价值观页（内置默认 + 运行期覆盖层；空盘/未加载也可达） ----------
  var VALUES_KEY_ALIASES = {
    facts: "shishi", "first-principles": "first-principles", ownership: "forward",
    integrity: "integrity", frugality: "thrift", retrospective: "retro"
  };

  function defaultValuesItems() {
    return VALUES_PANEL.map(function (item, index) {
      return {
        id: item.id || item.key, no: index + 1, name: item.name, core: item.core,
        behaviors: (item.behaviors || []).slice(), counter: item.counter || ""
      };
    });
  }

  function normalizeValuesSnapshot(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.items) || raw.items.length !== 6) return null;
    var items = [];
    for (var i = 0; i < raw.items.length; i += 1) {
      var item = raw.items[i];
      if (!item || typeof item !== "object"
        || typeof item.id !== "string" || typeof item.name !== "string" || typeof item.core !== "string"
        || typeof item.counter !== "string" || !Array.isArray(item.behaviors)
        || item.behaviors.some(function (text) { return typeof text !== "string"; })) return null;
      items.push({
        id: item.id, no: i + 1, name: item.name, core: item.core,
        behaviors: item.behaviors.slice(), counter: item.counter
      });
    }
    return { source: raw.source === "custom" ? "custom" : "builtin", items: items, corrupt: raw.corrupt === true };
  }

  function currentValuesSnapshot() {
    return normalizeValuesSnapshot(dock.values) || { source: "builtin", items: defaultValuesItems(), corrupt: false };
  }

  function cloneValuesItems(items) {
    return (items || []).map(function (item, index) {
      return {
        id: item.id, no: index + 1, name: item.name, core: item.core,
        behaviors: (item.behaviors || []).slice(), counter: item.counter || ""
      };
    });
  }

  function startValuesEdit() {
    dock.valuesDraft = cloneValuesItems(currentValuesSnapshot().items);
    dock.valuesEditing = true;
    dock.valuesError = null;
    dock.valuesConfirmReset = false;
    render();
  }

  function cancelValuesEdit() {
    if (dock.valuesBusy === "save") return;
    dock.valuesEditing = false;
    dock.valuesDraft = null;
    dock.valuesError = null;
    render();
  }

  function saveValuesEdits() {
    if (dock.valuesBusy) return;
    var draft = cloneValuesItems(dock.valuesDraft || currentValuesSnapshot().items);
    dock.valuesBusy = "save";
    dock.valuesError = null;
    render();
    api("/api/values", { body: { action: "save", items: draft } }).then(function (result) {
      dock.valuesBusy = null;
      var snapshot = normalizeValuesSnapshot(result && result.values);
      if (!result || result.ok === false || !snapshot) {
        dock.valuesError = (result && result.error) || "服务端未返回可用的价值观";
        render();
        return;
      }
      dock.values = snapshot;
      dock.valuesEditing = false;
      dock.valuesDraft = null;
      dock.valuesConfirmReset = false;
      notify("价值观已保存。保存后只影响之后新组装的各角色价值观上下文（在岗项目负责人、常驻 Leader、成员与节点按角色精选生效）；已发出的提示词、历史证据与账本不改写。", "ok");
    }, function (error) {
      dock.valuesBusy = null;
      dock.valuesError = actionErrorText(error);
      render();
    });
  }

  function askValuesReset() {
    if (dock.valuesBusy) return;
    dock.valuesConfirmReset = true;
    dock.valuesError = null;
    render();
  }

  function cancelValuesReset() {
    if (dock.valuesBusy === "reset") return;
    dock.valuesConfirmReset = false;
    render();
  }

  function applyValuesReset() {
    if (dock.valuesBusy) return;
    dock.valuesBusy = "reset";
    dock.valuesError = null;
    render();
    api("/api/values", { body: { action: "reset" } }).then(function (result) {
      dock.valuesBusy = null;
      var snapshot = normalizeValuesSnapshot(result && result.values);
      if (!result || result.ok === false || !snapshot) {
        dock.valuesError = (result && result.error) || "服务端未返回可用的价值观";
        render();
        return;
      }
      dock.values = snapshot;
      dock.valuesEditing = false;
      dock.valuesDraft = null;
      dock.valuesConfirmReset = false;
      notify("已恢复内置默认价值观。保存后只影响之后新组装的各角色价值观上下文（在岗项目负责人、常驻 Leader、成员与节点按角色精选生效）；已发出的提示词、历史证据与账本不改写。", "ok");
    }, function (error) {
      dock.valuesBusy = null;
      dock.valuesError = actionErrorText(error);
      render();
    });
  }

  function defaultStandingRuleItems() {
    return [{ title: STANDING_RULE.title, text: STANDING_RULE.text }];
  }

  function normalizeStandingRulesSnapshot(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.items) || raw.items.length !== 1) return null;
    var item = raw.items[0];
    if (!item || typeof item !== "object" || typeof item.title !== "string" || typeof item.text !== "string") return null;
    return {
      source: raw.source === "custom" ? "custom" : "builtin",
      items: [{ title: item.title, text: item.text }],
      corrupt: raw.corrupt === true
    };
  }

  function currentStandingRulesSnapshot() {
    return normalizeStandingRulesSnapshot(dock.standingRules) || { source: "builtin", items: defaultStandingRuleItems(), corrupt: false };
  }

  function cloneStandingRuleDraft(item) {
    return { title: item && typeof item.title === "string" ? item.title : "", text: item && typeof item.text === "string" ? item.text : "" };
  }

  function startStandingRulesEdit() {
    if (dock.standingRulesBusy) return;
    dock.standingRulesDraft = cloneStandingRuleDraft(currentStandingRulesSnapshot().items[0]);
    dock.standingRulesEditing = true;
    dock.standingRulesError = null;
    dock.standingRulesConfirmReset = false;
    render();
  }

  function cancelStandingRulesEdit() {
    if (dock.standingRulesBusy === "save") return;
    dock.standingRulesEditing = false;
    dock.standingRulesDraft = null;
    dock.standingRulesError = null;
    render();
  }

  function saveStandingRulesEdits() {
    if (dock.standingRulesBusy) return;
    var draft = cloneStandingRuleDraft(dock.standingRulesDraft || currentStandingRulesSnapshot().items[0]);
    dock.standingRulesBusy = "save";
    dock.standingRulesError = null;
    render();
    api("/api/standing-rules", { body: { action: "save", items: [draft] } }).then(function (result) {
      dock.standingRulesBusy = null;
      var snapshot = normalizeStandingRulesSnapshot(result && result.standingRules);
      if (!result || result.ok === false || !snapshot) {
        dock.standingRulesError = (result && result.error) || "服务端未返回可用的常驻红线";
        render();
        return;
      }
      dock.standingRules = snapshot;
      dock.standingRulesEditing = false;
      dock.standingRulesDraft = null;
      dock.standingRulesConfirmReset = false;
      notify("常驻红线已保存：只更新本机常驻红线配置与之后新组装的受管角色提示词上下文（项目负责人、团队 Leader、任务节点/执行体、原生工作子代理）；跨区临时会话与普通会话不注入；历史证据与账本不改写。", "ok");
    }, function (error) {
      dock.standingRulesBusy = null;
      dock.standingRulesError = actionErrorText(error);
      render();
    });
  }

  function askStandingRulesReset() {
    if (dock.standingRulesBusy) return;
    dock.standingRulesConfirmReset = true;
    dock.standingRulesError = null;
    render();
  }

  function cancelStandingRulesReset() {
    if (dock.standingRulesBusy === "reset") return;
    dock.standingRulesConfirmReset = false;
    render();
  }

  function applyStandingRulesReset() {
    if (dock.standingRulesBusy) return;
    dock.standingRulesBusy = "reset";
    dock.standingRulesError = null;
    render();
    api("/api/standing-rules", { body: { action: "reset" } }).then(function (result) {
      dock.standingRulesBusy = null;
      var snapshot = normalizeStandingRulesSnapshot(result && result.standingRules);
      if (!result || result.ok === false || !snapshot) {
        dock.standingRulesError = (result && result.error) || "服务端未返回可用的常驻红线";
        render();
        return;
      }
      dock.standingRules = snapshot;
      dock.standingRulesEditing = false;
      dock.standingRulesDraft = null;
      dock.standingRulesConfirmReset = false;
      notify("已恢复内置默认常驻红线：只更新本机配置与之后新组装的受管角色提示词上下文（项目负责人、团队 Leader、任务节点/执行体、原生工作子代理）；跨区临时会话与普通会话不注入；历史证据与账本不改写。", "ok");
    }, function (error) {
      dock.standingRulesBusy = null;
      dock.standingRulesError = actionErrorText(error);
      render();
    });
  }

  function renderStandingRulesEditor() {
    var snapshot = currentStandingRulesSnapshot();
    var item = snapshot.items[0];
    var editing = dock.standingRulesEditing === true && dock.standingRulesDraft
      && typeof dock.standingRulesDraft.title === "string" && typeof dock.standingRulesDraft.text === "string";
    var shown = editing ? dock.standingRulesDraft : item;
    var card = h("section", "ac-standing-editor");
    card.setAttribute("data-field", "standing-rules-editor");
    card.setAttribute("aria-label", "常驻红线");
    var head = h("div", "ac-standing-editor-head");
    head.appendChild(h("div", "ac-standing-editor-kicker", "常驻红线 · 最高优先级"));
    var sourceBadge = badge(snapshot.source === "custom" ? "已自定义" : "内置默认", snapshot.source === "custom" ? "warn" : "mute");
    sourceBadge.setAttribute("data-field", "standing-rules-source-badge");
    head.appendChild(sourceBadge);
    card.appendChild(head);
    if (snapshot.corrupt) card.appendChild(h("div", "ac-values-error", "自定义红线文件不可读，当前已回退内置默认；重新保存即可修复。"));
    if (dock.standingRulesError) {
      var errorBox = h("div", "ac-values-error", "保存未生效：" + dock.standingRulesError);
      errorBox.setAttribute("data-field", "standing-rules-error");
      card.appendChild(errorBox);
    }
    if (editing) {
      var form = h("div", "ac-value-edit");
      form.appendChild(h("div", "ac-value-edit-label", "红线标题"));
      var titleInput = h("input", "ac-input ac-value-edit-input");
      titleInput.value = shown.title;
      titleInput.maxLength = 80;
      titleInput.disabled = dock.standingRulesBusy === "save";
      titleInput.setAttribute("aria-label", "常驻红线标题");
      titleInput.setAttribute("data-field", "standing-rules-edit-title");
      titleInput.addEventListener("input", function () { dock.standingRulesDraft.title = titleInput.value; });
      form.appendChild(titleInput);
      form.appendChild(h("div", "ac-value-edit-label", "红线原文"));
      var textInput = h("textarea", "ac-textarea ac-value-edit-textarea");
      textInput.rows = 5;
      textInput.value = shown.text;
      textInput.maxLength = 2000;
      textInput.disabled = dock.standingRulesBusy === "save";
      textInput.setAttribute("aria-label", "常驻红线原文");
      textInput.setAttribute("data-field", "standing-rules-edit-text");
      textInput.addEventListener("input", function () { dock.standingRulesDraft.text = textInput.value; });
      form.appendChild(textInput);
      form.appendChild(h("div", "ac-value-edit-hint", "只改标题与原文；最高优先级、不可被任何任务约束覆盖及“不是技术拦截”的定位说明固定。保存时合并多余空白。"));
      card.appendChild(form);
      var actions = h("div", "ac-values-toolbar-actions");
      var saveBtn = btn(dock.standingRulesBusy === "save" ? "保存中…" : "保存红线", "ac-btn-primary ac-btn-sm", saveStandingRulesEdits);
      saveBtn.setAttribute("data-field", "standing-rules-save-btn");
      saveBtn.disabled = dock.standingRulesBusy === "save";
      actions.appendChild(saveBtn);
      var cancelBtn = btn("取消编辑", "ac-btn-ghost ac-btn-sm", cancelStandingRulesEdit);
      cancelBtn.setAttribute("data-field", "standing-rules-cancel-btn");
      cancelBtn.disabled = dock.standingRulesBusy === "save";
      actions.appendChild(cancelBtn);
      card.appendChild(actions);
    } else {
      card.appendChild(h("h2", "ac-standing-editor-title", shown.title));
      card.appendChild(h("p", "ac-standing-editor-text", shown.text));
      var notes = h("div", "ac-standing-editor-notes");
      notes.appendChild(h("p", "", STANDING_RULE.precedence));
      notes.appendChild(h("p", "", STANDING_RULE.enforcement));
      card.appendChild(notes);
      card.appendChild(h("div", "ac-value-edit-hint", "保存后只更新本机常驻红线配置与之后新组装的受管角色提示词上下文（项目负责人、团队 Leader、任务节点/执行体、原生工作子代理）；跨区临时会话与普通会话不注入；历史证据与账本不改写。"));
      var buttons = h("div", "ac-values-toolbar-actions");
      var editBtn = btn("编辑红线", "ac-btn-sm", startStandingRulesEdit);
      editBtn.setAttribute("data-field", "standing-rules-edit-btn");
      editBtn.disabled = dock.standingRulesBusy === "reset";
      buttons.appendChild(editBtn);
      var resetBtn = btn(dock.standingRulesBusy === "reset" ? "恢复中…" : "恢复默认", "ac-btn-ghost ac-btn-sm", askStandingRulesReset);
      resetBtn.setAttribute("data-field", "standing-rules-reset-btn");
      resetBtn.disabled = dock.standingRulesBusy === "reset" || snapshot.source !== "custom";
      if (snapshot.source !== "custom") resetBtn.title = "当前已是内置默认";
      buttons.appendChild(resetBtn);
      card.appendChild(buttons);
      if (dock.standingRulesConfirmReset === true) {
        var confirmRow = h("div", "ac-values-confirm");
        confirmRow.setAttribute("data-field", "standing-rules-reset-confirm-row");
        confirmRow.appendChild(h("span", "ac-values-confirm-text", "确认恢复内置默认常驻红线？只更新本机配置与之后新组装的受管角色提示词上下文（项目负责人、团队 Leader、任务节点/执行体、原生工作子代理）；跨区临时会话与普通会话不注入；历史证据与账本不改写。"));
        var confirmReset = btn(dock.standingRulesBusy === "reset" ? "恢复中…" : "确认恢复默认", "ac-btn-danger ac-btn-sm", applyStandingRulesReset);
        confirmReset.setAttribute("data-field", "standing-rules-reset-confirm");
        confirmReset.disabled = dock.standingRulesBusy === "reset";
        confirmRow.appendChild(confirmReset);
        var cancelReset = btn("暂不恢复", "ac-btn-ghost ac-btn-sm", cancelStandingRulesReset);
        cancelReset.setAttribute("data-field", "standing-rules-reset-cancel");
        cancelReset.disabled = dock.standingRulesBusy === "reset";
        confirmRow.appendChild(cancelReset);
        card.appendChild(confirmRow);
      }
    }
    return card;
  }

  function renderValuesPage() {
    var snapshot = currentValuesSnapshot();
    var editing = dock.valuesEditing === true && Array.isArray(dock.valuesDraft) && dock.valuesDraft.length === 6;
    var items = editing ? dock.valuesDraft : snapshot.items;
    var main = h("main", "ac-main ac-values");
    main.setAttribute("data-field", "values-page");
    var hero = h("section", "ac-values-hero");
    hero.setAttribute("data-field", "values-hero");
    var backToWorkbench = btn("← 返回项目总览", "ac-btn-sm ac-values-back", function () {
      navigate("#/projects");
    });
    backToWorkbench.setAttribute("data-field", "values-back-workbench");
    backToWorkbench.setAttribute("data-focus-key", "values-back-workbench");
    backToWorkbench.setAttribute("title", "返回项目总览");
    hero.appendChild(backToWorkbench);
    hero.appendChild(h("div", "ac-values-kicker", "六条统一版 · 日常行为准则"));
    var title = h("h1", "ac-values-title ac-page-title-main", "价值观");
    title.id = "ac-values-title";
    title.setAttribute("tabindex", "-1");
    title.setAttribute("data-focus-key", "page-title");
    hero.appendChild(title);
    hero.appendChild(h("p", "ac-values-lead", "给团队 lead 的日常行为准则，也供项目负责人带人/复盘：在派工、汇报、收口时照着做。行为纪律（必须遵守；非工具自动硬闸门），不替代验收/审批闸门；不得借「主动」越权、代签 R2/R3 或擅自对外。"));
    var index = h("div", "ac-values-index");
    index.setAttribute("aria-label", "六条价值观速览（点击跳到对应卡片）");
    items.forEach(function (item) {
      var chip = btn(pad2(item.no) + " " + item.name, "ac-values-chip", function () {
        var card = typeof doc.getElementById === "function" ? doc.getElementById("ac-value-" + item.no) : null;
        if (!card && dock.root && typeof dock.root.querySelector === "function") card = dock.root.querySelector('#ac-value-' + item.no);
        if (card && typeof card.scrollIntoView === "function") {
          try { card.scrollIntoView({ block: "start" }); } catch (err) { /* 旧宿主/测试假 DOM 无平滑滚动 */ }
        }
      });
      chip.setAttribute("data-value-jump", String(item.no));
      chip.setAttribute("data-focus-key", "values-jump:" + item.no);
      index.appendChild(chip);
    });
    hero.appendChild(index);
    hero.appendChild(h("p", "ac-values-source", snapshot.source === "custom"
      ? "口径来源：本机面板已保存的自定义价值观 · 六条全部展示"
      : "口径来源：内置 values 手册（values-core）· 六卡展示；注入按角色精选 core 短句"));

    var toolbar = h("div", "ac-values-toolbar");
    toolbar.setAttribute("data-field", "values-toolbar");
    var toolbarInfo = h("div", "ac-values-toolbar-info");
    var sourceBadge = badge(snapshot.source === "custom" ? "已自定义" : "内置默认", snapshot.source === "custom" ? "warn" : "mute");
    sourceBadge.setAttribute("data-field", "values-source-badge");
    toolbarInfo.appendChild(sourceBadge);
    toolbarInfo.appendChild(h("span", "ac-values-toolbar-note", "保存后只影响之后新组装的各角色价值观上下文（在岗项目负责人、常驻 Leader、成员与节点按角色精选核心句生效）；已发出的提示词、历史证据与账本不改写。"));
    toolbar.appendChild(toolbarInfo);
    var actions = h("div", "ac-values-toolbar-actions");
    if (editing) {
      var saveBtn = btn(dock.valuesBusy === "save" ? "保存中…" : "保存价值观", "ac-btn-primary ac-btn-sm", saveValuesEdits);
      saveBtn.setAttribute("data-field", "values-save-btn");
      saveBtn.disabled = dock.valuesBusy === "save";
      actions.appendChild(saveBtn);
      var cancelBtn = btn("取消编辑", "ac-btn-ghost ac-btn-sm", cancelValuesEdit);
      cancelBtn.setAttribute("data-field", "values-cancel-btn");
      cancelBtn.disabled = dock.valuesBusy === "save";
      actions.appendChild(cancelBtn);
    } else {
      var editBtn = btn("编辑价值观", "ac-btn-sm", startValuesEdit);
      editBtn.setAttribute("data-field", "values-edit-btn");
      actions.appendChild(editBtn);
      var resetBtn = btn(dock.valuesBusy === "reset" ? "恢复中…" : "恢复默认", "ac-btn-ghost ac-btn-sm", askValuesReset);
      resetBtn.setAttribute("data-field", "values-reset-btn");
      resetBtn.disabled = dock.valuesBusy === "reset" || snapshot.source !== "custom";
      if (snapshot.source !== "custom") resetBtn.title = "当前已是内置默认";
      actions.appendChild(resetBtn);
    }
    toolbar.appendChild(actions);
    hero.appendChild(toolbar);
    if (snapshot.corrupt) hero.appendChild(h("div", "ac-values-error", "自定义价值观文件不可读，当前已回退内置默认；重新保存即可修复。"));
    if (dock.valuesError) {
      var errorBox = h("div", "ac-values-error", "保存未生效：" + dock.valuesError);
      errorBox.setAttribute("data-field", "values-error");
      hero.appendChild(errorBox);
    }
    if (!editing && dock.valuesConfirmReset === true) {
      var confirmRow = h("div", "ac-values-confirm");
      confirmRow.setAttribute("data-field", "values-reset-confirm-row");
      confirmRow.appendChild(h("span", "ac-values-confirm-text", "确认恢复内置默认价值观？保存后只影响之后新组装的各角色价值观上下文（在岗项目负责人、常驻 Leader、成员与节点按角色精选核心句生效）；已发出的提示词、历史证据与账本不改写。"));
      var confirmReset = btn(dock.valuesBusy === "reset" ? "恢复中…" : "确认恢复默认", "ac-btn-danger ac-btn-sm", applyValuesReset);
      confirmReset.setAttribute("data-field", "values-reset-confirm");
      confirmReset.disabled = dock.valuesBusy === "reset";
      confirmRow.appendChild(confirmReset);
      var cancelReset = btn("暂不恢复", "ac-btn-ghost ac-btn-sm", cancelValuesReset);
      cancelReset.setAttribute("data-field", "values-reset-cancel");
      cancelReset.disabled = dock.valuesBusy === "reset";
      confirmRow.appendChild(cancelReset);
      hero.appendChild(confirmRow);
    }
    main.appendChild(hero);
    appendIf(main, renderStandingRulesEditor());
    var grid = h("section", "ac-values-grid");
    grid.setAttribute("data-field", "values-grid");
    grid.setAttribute("aria-label", "六条价值观");
    items.forEach(function (item) {
      var card = h("article", "ac-value-card");
      card.id = "ac-value-" + item.no;
      card.setAttribute("data-field", "value-card");
      card.setAttribute("data-value-no", String(item.no));
      card.setAttribute("data-value-key", item.key || VALUES_KEY_ALIASES[item.id] || item.id);
      card.setAttribute("aria-labelledby", "ac-value-name-" + item.no);
      var head = h("div", "ac-value-head");
      head.appendChild(h("span", "ac-value-no", pad2(item.no)));
      var name = h("h2", "ac-value-name", item.name);
      name.id = "ac-value-name-" + item.no;
      head.appendChild(name);
      card.appendChild(head);
      if (editing) {
        var form = h("div", "ac-value-edit");
        form.appendChild(h("div", "ac-value-edit-label", "名称"));
        var nameInput = h("input", "ac-input ac-value-edit-input");
        nameInput.value = item.name;
        nameInput.maxLength = 60;
        nameInput.setAttribute("aria-label", "价值观名称");
        nameInput.setAttribute("data-field", "value-edit-name");
        nameInput.setAttribute("data-value-id", item.id);
        nameInput.setAttribute("data-focus-key", "value-edit-name:" + item.id);
        nameInput.addEventListener("input", function () { item.name = nameInput.value; });
        form.appendChild(nameInput);
        form.appendChild(h("div", "ac-value-edit-label", "核心句"));
        var coreInput = h("input", "ac-input ac-value-edit-input");
        coreInput.value = item.core;
        coreInput.maxLength = 160;
        coreInput.setAttribute("aria-label", "核心价值观核心句");
        coreInput.setAttribute("data-field", "value-edit-core");
        coreInput.setAttribute("data-value-id", item.id);
        coreInput.setAttribute("data-focus-key", "value-edit-core:" + item.id);
        coreInput.addEventListener("input", function () { item.core = coreInput.value; });
        form.appendChild(coreInput);
        form.appendChild(h("div", "ac-value-edit-label", "可观察行为（最多 8 条）"));
        (item.behaviors || []).forEach(function (text, bi) {
          var row = h("div", "ac-value-edit-behavior");
          var area = h("textarea", "ac-textarea ac-value-edit-textarea");
          area.rows = 2;
          area.value = text;
          area.maxLength = 400;
          area.setAttribute("aria-label", "可观察行为第 " + (bi + 1) + " 条");
          area.setAttribute("data-field", "value-edit-behavior");
          area.setAttribute("data-behavior-index", String(bi));
          area.setAttribute("data-value-id", item.id);
          area.setAttribute("data-focus-key", "value-edit-beh:" + item.id + ":" + bi);
          area.addEventListener("input", function () { item.behaviors[bi] = area.value; });
          row.appendChild(area);
          var remove = btn("删除", "ac-btn-ghost ac-btn-sm ac-value-edit-remove", function () {
            if (!Array.isArray(item.behaviors) || bi >= item.behaviors.length) return;
            item.behaviors.splice(bi, 1);
            render();
          });
          remove.setAttribute("data-field", "value-edit-remove-behavior");
          remove.setAttribute("data-behavior-index", String(bi));
          remove.setAttribute("data-value-id", item.id);
          row.appendChild(remove);
          form.appendChild(row);
        });
        if (!Array.isArray(item.behaviors) || item.behaviors.length < 8) {
          var add = btn("＋ 添加可观察行为", "ac-btn-ghost ac-btn-sm", function () {
            if (!Array.isArray(item.behaviors)) item.behaviors = [];
            if (item.behaviors.length >= 8) return;
            item.behaviors.push("");
            render();
          });
          add.setAttribute("data-field", "value-edit-add-behavior");
          add.setAttribute("data-value-id", item.id);
          form.appendChild(add);
        } else {
          form.appendChild(h("div", "ac-value-edit-hint", "已达 8 条上限"));
        }
        form.appendChild(h("div", "ac-value-edit-label", "反例"));
        var counterInput = h("input", "ac-input ac-value-edit-input");
        counterInput.value = item.counter || "";
        counterInput.maxLength = 160;
        counterInput.setAttribute("aria-label", "价值观反例");
        counterInput.setAttribute("data-field", "value-edit-counter");
        counterInput.setAttribute("data-value-id", item.id);
        counterInput.setAttribute("data-focus-key", "value-edit-counter:" + item.id);
        counterInput.addEventListener("input", function () { item.counter = counterInput.value; });
        form.appendChild(counterInput);
        card.appendChild(form);
      } else {
        card.appendChild(h("p", "ac-value-core", item.core));
        var body = h("div", "ac-value-body");
        body.appendChild(h("div", "ac-value-label", "可观察行为"));
        var list = h("ul", "ac-value-behaviors");
        (item.behaviors || []).forEach(function (text) {
          list.appendChild(h("li", "ac-value-behavior", text));
        });
        body.appendChild(list);
        card.appendChild(body);
        var counter = h("div", "ac-value-counter");
        counter.appendChild(h("span", "ac-value-counter-label", "反例"));
        counter.appendChild(h("span", "ac-value-counter-text", item.counter));
        card.appendChild(counter);
      }
      grid.appendChild(card);
    });
    main.appendChild(grid);
    var review = h("section", "ac-values-review");
    review.setAttribute("data-field", "values-operating-review");
    review.appendChild(h("div", "ac-values-review-kicker", "价值观 → 经营动作"));
    review.appendChild(h("h2", "ac-values-review-title", VALUES_OPERATING_REVIEW.title));
    review.appendChild(h("p", "ac-values-review-cadence", VALUES_OPERATING_REVIEW.cadence));
    var reviewGrid = h("div", "ac-values-review-grid");
    VALUES_OPERATING_REVIEW.sections.forEach(function (section) {
      var col = h("div", "ac-values-review-col");
      col.appendChild(h("div", "ac-values-review-subtitle", section.title));
      var list = h("ul", "ac-values-review-list");
      section.items.forEach(function (text) {
        list.appendChild(h("li", "ac-values-review-item", text));
      });
      col.appendChild(list);
      reviewGrid.appendChild(col);
    });
    review.appendChild(reviewGrid);
    main.appendChild(review);
    var check = h("details", "ac-values-check");
    check.setAttribute("data-field", "values-selfcheck");
    check.appendChild(h("summary", "ac-values-check-summary", "自检 6 问（派工 / 汇报 / 收口前各过一遍）"));
    var checkList = h("ol", "ac-values-check-list");
    items.forEach(function (item, i) {
      checkList.appendChild(h("li", "ac-values-check-item", item.name + "：" + VALUES_SELF_CHECK[i]));
    });
    check.appendChild(checkList);
    check.appendChild(h("p", "ac-values-check-foot", "带人培训 / 复盘提纲见内置 values 手册与 lead 手册；本页只列速览与自检，不替代手册原文与验收/审批闸门。"));
    main.appendChild(check);
    return main;
  }

  // ---------- 资源区 ----------
  function renderResources() {
    var main = h("main", "ac-main");
    main.appendChild(zoneHead("资源", "环境级共享配置：模型强度、角色手册、实例信息。改动只影响之后的任务与未执行节点，不改变已跑节点的历史证据。", []));
    var bar = h("div", "ac-subtabs");
    [["models", "模型强度"], ["manuals", "角色手册"], ["capacity", "并行度"], ["instance", "实例信息"], ["diagnostics", "诊断"]].forEach(function (pair) {
      var button = btn(pair[1], "ac-tab", function () {
        var hash = pair[0] === "models" ? "#/resources" : "#/resources/" + pair[0];
        navigate(hash);
      });
      button.setAttribute("data-sec", pair[0]);
      button.setAttribute("data-focus-key", "resource-sec:" + pair[0]);
      if ((dock.resourcesTab || "models") === pair[0]) { button.setAttribute("data-active", "true"); button.setAttribute("aria-current", "true"); }
      bar.appendChild(button);
    });
    main.appendChild(bar);
    var tab = ["manuals", "capacity", "instance", "diagnostics"].indexOf(dock.resourcesTab) >= 0 ? dock.resourcesTab : "models";
    if (tab === "models") {
      var modelsBox = h("div", "ac-section");
      modelsBox.appendChild(h("div", "ac-section-title", "模型强度（按模型覆盖）"));
      modelsBox.appendChild(h("div", "ac-zone-note", "强度 tier 1–3 只能由人类在下方手动标记（models.json）：插件不按模型名字/家族推断，未标记的模型不会被自动选中，标记后才参与选型。"));
      renderModels(modelsBox);
      main.appendChild(modelsBox);
    } else if (tab === "manuals") {
      appendIf(main, renderResourcesManuals());
    } else if (tab === "capacity") {
      appendIf(main, renderCapacitySettings());
    } else if (tab === "diagnostics") {
      appendIf(main, renderDiagnosticsPage());
    } else {
      appendIf(main, renderInstancePanel());
    }
    return main;
  }

  // W69B：诊断页集中承接旧技术细节与旧统计（默认全折叠、按块进内存 dock.diagOpen，不写 sessionStorage）。
  function renderDiagnosticsPage() {
    var wrap = h("div", "ac-diag-page");
    wrap.setAttribute("data-field", "diagnostics-page");
    wrap.appendChild(h("div", "ac-zone-note", "旧技术细节与全局统计只在排障时使用；全部默认折叠，展开只影响当前会话内存。"));
    // W63 损坏表防御随旧排障列表迁到诊断页：非重试型提示，直接可见且不阻断其他诊断折叠；不伪装成可重试的错误框。
    if (dock.list && dock.list.uiHiddenCorrupt === true) {
      appendIf(wrap, errorBanner("事业群隐藏表(ui-hidden.json)损坏：已按空表加载，归档隐藏暂不生效；任务、名册、账本未受影响。下一次归档会重写该文件。", null));
    }
    var defs = [
      // W71：运行时自检（仅当 /api/state.runtime 已投影时显示；旧服务无字段整块为空，不报错）。
      { key: "runtime", title: "运行时与版本（W71 自检）", note: "版本 / defaultsVersion / capabilities / SKILL 状态（只读）", body: function (box) {
        appendIf(box, renderRuntimeInfoPanel());
      } },
      { key: "stats", title: "统计与经营口径", note: "旧面板统计、全库累计经营口径（只读）", body: function (box) {
        appendIf(box, renderStats());
        appendIf(box, renderEconomyBlock());
      } },
      { key: "overview", title: "集群总览与全局面板筛选", note: "集群总览、旧筛选工具栏（归档/项目负责人/风险/关注）与旧项目负责人卡列表", body: function (box) {
        appendIf(box, renderClusterOverview());
        appendIf(box, renderListToolbar());
        appendIf(box, renderProjectOwnerListLegacy());
      } },
      { key: "projectOwners", title: "在岗项目负责人与历史名册", note: "旧项目负责人名册卡（只读）", body: function (box) {
        appendIf(box, renderProjectOwnerSection());
      } },
      { key: "duty", title: "持久 duty 与待验收交付", note: "旧 P0/duty 列表与待验收交付", body: function (box) {
        appendIf(box, renderDutySection());
        appendIf(box, renderDeliveredSection());
      } },
      { key: "instance", title: "实例与运行环境", note: "实例信息、数据目录与版本", body: function (box) {
        appendIf(box, renderInstancePanel());
      } }
    ];
    defs.forEach(function (def) {
      wrap.appendChild(diagFold(def.key, def.title, def.note, def.body));
    });
    return wrap;
  }

  function diagFold(key, title, note, renderBody) {
    var open = dock.diagOpen && dock.diagOpen[key] === true;
    var details = h("details", "ac-w69-more ac-diag-section");
    details.setAttribute("data-field", "diag-" + key);
    if (open) { details.open = true; details.setAttribute("open", ""); }
    var sum = h("summary", "ac-w69-more-summary");
    sum.setAttribute("data-focus-key", "diag:" + key);
    sum.appendChild(h("span", "ac-w69-more-title", title));
    if (note) sum.appendChild(h("span", "ac-zone-note", note));
    details.appendChild(sum);
    var body = h("div", "ac-w69-more-body");
    body.setAttribute("data-fold-body", "diag-" + key);
    if (open) {
      try { renderBody(body); } catch (e) { body.appendChild(h("div", "ac-error-text", "诊断区块渲染失败：" + (e && e.message ? e.message : "未知错误"))); }
      // W69：折叠块闭合时只渲染 summary；打开时才把主体节点挂进 DOM（不是 CSS 隐藏）。
      details.appendChild(body);
    }
    details.addEventListener("toggle", function () {
      if (dock.destroyed) return;
      var nowOpen = details.open === true;
      if (nowOpen === (dock.diagOpen && dock.diagOpen[key] === true)) return;
      if (!dock.diagOpen || typeof dock.diagOpen !== "object") dock.diagOpen = Object.create(null);
      dock.diagOpen[key] = nowOpen;
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "diag:" + key, anchorKey: "diag:" + key, revealKey: nowOpen ? "diag-" + key : null };
      render();
    });
    return details;
  }

  // 旧项目负责人卡列表：仅诊断页展开「总览与全局面板筛选」时使用（保留 W59/W60 旧能力，不占首屏）。
  function renderProjectOwnerListLegacy() {
    var groups = supervisorGroups(filteredCampaigns());
    if (!groups.length) return null;
    var wrap = h("div", "ac-supervisors");
    groups.forEach(function (group) { appendIf(wrap, renderSupervisorCard(group)); });
    return wrap;
  }

  /**
   * 资源 → 并行度：全局 effectiveK（同时执行的节点数上限）。人类可改，立即生效并持久化；
   * 调低只影响之后的新派发，不驱逐已运行节点。
   */
  function renderCapacitySettings() {
    var wrap = h("div", "ac-section");
    wrap.appendChild(h("div", "ac-section-title", "全局并行度"));
    wrap.appendChild(h("div", "ac-zone-note",
      "effectiveK = 同时执行的节点数上限（跨所有任务）。改完立即生效；调低不会中断已在跑的节点，只影响之后的新派发。"));
    var cap = dock.list && dock.list.capacity && typeof dock.list.capacity === "object" ? dock.list.capacity : null;
    if (dock.capacityError) wrap.appendChild(h("div", "ac-error-text", dock.capacityError));
    wrap.appendChild(infoRow("当前并行度", cap && cap.effectiveK !== undefined && cap.effectiveK !== null ? String(cap.effectiveK) : "—"));
    wrap.appendChild(infoRow("在用 / 排队", cap
      ? num(cap.inUse) + " / " + num(cap.queued)
      : "—"));
    var form = h("div", "ac-form-row");
    var input = h("input", "ac-input");
    input.type = "number";
    input.min = "1";
    input.max = "4096";
    input.step = "1";
    input.value = cap && cap.effectiveK ? String(cap.effectiveK) : "10";
    input.setAttribute("aria-label", "全局并行度");
    form.appendChild(input);
    var save = btn(dock.capacitySaving ? "保存中…" : "保存并行度", "ac-btn-primary ac-btn-sm", function () {
      if (dock.capacitySaving) return;
      var k = parseInt(input.value, 10);
      if (!(k >= 1 && k <= 4096)) {
        dock.capacityError = "并行度必须是 1..4096 的整数";
        render();
        return;
      }
      dock.capacitySaving = true;
      dock.capacityError = null;
      render();
      api("/api/capacity", { body: { effectiveK: k } }).then(function (result) {
        dock.capacitySaving = false;
        if (!result || result.ok === false) {
          dock.capacityError = (result && (result.error || result.code)) || "保存被拒绝";
          render();
          return;
        }
        loadState({ force: true });
      }).catch(function (error) {
        dock.capacitySaving = false;
        dock.capacityError = (error && (error.message || error.error)) || "保存失败";
        render();
      });
    });
    form.appendChild(save);
    wrap.appendChild(form);
    wrap.appendChild(h("div", "ac-zone-note", "对话里改也行：让项目负责人调 cluster_* 或直接说「并行度调到 N」；面板改的是引擎级 effectiveK，持久化在实例目录 capacity.json。"));
    return wrap;
  }

  function renderResourcesManuals() {
    var wrap = h("div", "ac-section");
    var catalog = Array.isArray(dock.manualCatalog) ? dock.manualCatalog : [];
    var head = h("div", "ac-section-title");
    head.appendChild(h("span", null, "角色手册（" + catalog.length + " 份）"));
    head.appendChild(h("span", "ac-spacer"));
    head.appendChild(btn("新建手册", "ac-btn-primary ac-btn-sm", function () { startManualEdit(null); }));
    wrap.appendChild(head);
    wrap.appendChild(h("div", "ac-zone-note", "手册按节点角色自动注入（执行/验收/集成/细胞/审计）；保存后影响之后的节点，已跑节点保留当时快照与 hash。"));
    if (dock.actionError) wrap.appendChild(h("div", "ac-error-text", dock.actionError));
    if (!catalog.length) {
      wrap.appendChild(emptyState("手册目录为空或暂不可用", "GET /api/manuals 失败或插件未 ready 时无法编辑；内置手册随版本发布。", [
        { label: "重试", onClick: function () { refreshManualCatalog(); } }
      ]));
    } else {
      catalog.forEach(function (item) {
        var row = h("div", "ac-resource-row");
        row.appendChild(h("span", "ac-mono", item.id));
        row.appendChild(badge("v" + String(item.version || "1"), "mute"));
        row.appendChild(h("span", null, item.origin === "user" ? "用户手册" : "内置"));
        if (item.hash) row.appendChild(h("span", "ac-mono", String(item.hash).slice(0, 8)));
        if (item.updatedAt) row.appendChild(h("span", "ac-count", dateTimeText(item.updatedAt)));
        var actions = h("div", "ac-zone-actions");
        actions.appendChild(btn("编辑", "ac-btn-sm", function () { loadManualForEdit(item.id); }));
        if (item.origin === "user") {
          actions.appendChild(btn("删除", "ac-btn-danger ac-btn-sm", function () {
            if (dock.actionBusy === "manual-delete") return;
            dock.actionBusy = "manual-delete";
            api("/api/manual", { body: { action: "delete", manualId: item.id } }).then(function () {
              dock.actionBusy = null;
              notify("已删除用户手册 " + item.id, "ok");
              refreshManualCatalog();
            }).catch(function (error) {
              dock.actionBusy = null;
              dock.actionError = actionErrorText(error);
              render();
            });
          }));
        }
        row.appendChild(actions);
        wrap.appendChild(row);
      });
    }
    if (dock.manualEditor) appendIf(wrap, renderManualEditor());
    return wrap;
  }

  /** 运行器投影：字符串直出；对象优先 label，其次 provider/model，再退到统计摘要，绝不输出 [object Object]。 */
  function runnerLabel(runner) {
    if (runner === null || runner === undefined || runner === "") return "—";
    if (typeof runner === "string") return runner.trim() || "—";
    if (typeof runner === "number" || typeof runner === "boolean") return String(runner);
    if (typeof runner !== "object") return String(runner);
    if (Array.isArray(runner)) return runner.length ? runner.length + " 个执行器" : "—";
    var label = [runner.label, runner.name, runner.title].filter(function (value) {
      return typeof value === "string" && value.trim();
    })[0];
    if (label) return label.trim();
    var provider = [runner.provider, runner.providerId, runner.provider_id].filter(function (value) {
      return typeof value === "string" && value.trim();
    })[0];
    var model = [runner.model, runner.modelId, runner.model_id, runner.modelKey].filter(function (value) {
      return typeof value === "string" && value.trim();
    })[0];
    if (provider && model) return provider + "/" + model;
    if (provider) return String(provider);
    if (model) return String(model);
    if (typeof runner.events === "number" || typeof runner.children === "number" || runner.root) {
      var bits = [];
      if (typeof runner.events === "number") bits.push("事件 " + fmtNum(runner.events));
      if (typeof runner.children === "number") bits.push("子代理 " + fmtNum(runner.children));
      if (runner.root) bits.push("根会话 " + String(runner.root));
      if (typeof runner.threw === "number" && runner.threw > 0) bits.push("异常 " + fmtNum(runner.threw));
      if (bits.length) return bits.join(" · ");
    }
    var keys = Object.keys(runner).filter(function (key) {
      var value = runner[key];
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    }).slice(0, 5);
    if (keys.length) return keys.map(function (key) { return key + ": " + String(runner[key]); }).join(" · ");
    return "执行器（" + Object.keys(runner).length + " 个字段）";
  }

  // W71：只读运行时自检。只显示已投影字段；缺失返回 null，不猜默认值、不额外发请求。
  var RUNTIME_SKILL_STATUS_LABELS = {
    current: "current（与运行时一致）",
    stale: "stale（SKILL 版本过时）",
    locally_modified: "locally_modified（本机已修改）",
    other_instance: "other_instance（属于其他实例）",
    missing: "missing（未找到）"
  };

  function runtimeListText(value) {
    if (Array.isArray(value)) return value.length ? value.map(String).join("、") : "（空）";
    if (value && typeof value === "object") {
      var keys = Object.keys(value);
      return keys.length ? keys.map(function (key) {
        var v = value[key];
        if (v === null || v === undefined) return key;
        if (typeof v === "object") return key + ":" + runtimeListText(v);
        return key + "=" + String(v);
      }).join(" · ") : "（空）";
    }
    if (value === undefined || value === null || value === "") return "";
    return String(value);
  }
  function runtimeSkillRows(runtime) {
    var skills = runtime.skills && typeof runtime.skills === "object" && !Array.isArray(runtime.skills) ? runtime.skills : (runtime.skill && typeof runtime.skill === "object" && !Array.isArray(runtime.skill) ? { "agent-cluster": runtime.skill } : {});
    var names = Object.keys(skills), rows = [], warning = "";
    for (var i = 0; i < names.length; i++) {
      var name = names[i], skill = skills[name] && typeof skills[name] === "object" && !Array.isArray(skills[name]) ? skills[name] : {};
      var suffix = name === "agent-cluster" ? "" : "-" + name, status = typeof skill.status === "string" ? skill.status.trim() : "";
      if (status) rows.push(["runtime-skill" + suffix + "-status", "SKILL 状态 · " + name, RUNTIME_SKILL_STATUS_LABELS[status] || status, status]);
      if (skill.installedVersion !== undefined) rows.push(["runtime-skill" + suffix + "-installed-version", "已安装 SKILL 版本 · " + name, skill.installedVersion === null ? "未安装/未识别" : String(skill.installedVersion)]);
      if (status && status !== "current") warning += (warning ? "；" : "") + "SKILL 状态 · " + name + "：" + (RUNTIME_SKILL_STATUS_LABELS[status] || status);
    }
    if (warning) warning += "。请核对已加载 SKILL 与运行时版本（只读提示，不在面板自动更新）。";
    return { rows: rows, warning: warning };
  }
  function renderRuntimeInfoPanel() {
    var runtime = dock.list && dock.list.runtime && typeof dock.list.runtime === "object" && !Array.isArray(dock.list.runtime) ? dock.list.runtime : null;
    if (!runtime) return null;
    var rows = [];
    if (runtime.version !== undefined && runtime.version !== null && runtime.version !== "") rows.push(["runtime-version", "运行时版本", String(runtime.version)]);
    if (runtime.defaultsVersion !== undefined && runtime.defaultsVersion !== null && runtime.defaultsVersion !== "") rows.push(["runtime-defaults-version", "默认值版本（defaultsVersion）", String(runtime.defaultsVersion)]);
    if (runtime.skillVersion !== undefined && runtime.skillVersion !== null && runtime.skillVersion !== "") rows.push(["runtime-skill-version", "运行时 SKILL 版本（skillVersion）", String(runtime.skillVersion)]);
    var caps = runtime.capabilities && typeof runtime.capabilities === "object" && !Array.isArray(runtime.capabilities) ? runtime.capabilities : null;
    if (caps) {
      if (caps.topologies !== undefined) rows.push(["runtime-caps-topologies", "能力 · topologies", runtimeListText(caps.topologies)]);
      if (caps.presets !== undefined) rows.push(["runtime-caps-presets", "能力 · presets", runtimeListText(caps.presets)]);
      if (caps.clusterRunFields !== undefined) rows.push(["runtime-caps-cluster-run-fields", "能力 · clusterRunFields", runtimeListText(caps.clusterRunFields)]);
      if (caps.policyFields !== undefined) rows.push(["runtime-caps-policy-fields", "能力 · policyFields", runtimeListText(caps.policyFields)]);
      if (caps.deprecatedPolicyFields !== undefined && (!Array.isArray(caps.deprecatedPolicyFields) || caps.deprecatedPolicyFields.length)) rows.push(["runtime-caps-deprecated-policy-fields", "能力 · 已弃用 policyFields", runtimeListText(caps.deprecatedPolicyFields)]);
      if (caps.planSchemaVersion !== undefined && caps.planSchemaVersion !== null) rows.push(["runtime-caps-plan-schema-version", "能力 · planSchemaVersion", String(caps.planSchemaVersion)]);
      if (caps.skillVersion !== undefined && caps.skillVersion !== null) rows.push(["runtime-caps-skill-version", "能力声明 · skillVersion", String(caps.skillVersion)]);
    }
    var skillInfo = runtimeSkillRows(runtime);
    rows = rows.concat(skillInfo.rows);
    if (!rows.length) return null;
    var wrap = h("div", "ac-section ac-runtime-info"); wrap.setAttribute("data-field", "runtime-info");
    wrap.appendChild(h("div", "ac-section-title", "运行时自检（/api/state.runtime · 只读）"));
    var box = h("div", "ac-rows"); rows.forEach(function (item) {
      var row = infoRow(item[1], item[2]);
      row.setAttribute("data-field", item[0]);
      if (item[3]) row.setAttribute("data-skill-status", item[3]);
      box.appendChild(row);
    });
    wrap.appendChild(box);
    if (skillInfo.warning) { var warn = h("div", "ac-warn-note", skillInfo.warning); warn.setAttribute("data-field", "runtime-skill-warning"); wrap.appendChild(warn); }
    return wrap;
  }

  function renderInstancePanel() {
    var wrap = h("div", "ac-section");
    wrap.appendChild(h("div", "ac-section-title", "实例信息"));
    var list = dock.list || {};
    var rows = h("div", "ac-rows");
    rows.appendChild(infoRow("绑定实例", win.AGENT_CLUSTER_API || locationPrefix() || "同源路由"));
    rows.appendChild(infoRow("默认模型", list.defaultModel ? formatModelValue(list.defaultModel) : "—"));
    rows.appendChild(infoRow("运行器", runnerLabel(list.runner)));
    rows.appendChild(infoRow("队列", String(Array.isArray(list.queue) ? list.queue.length : 0) + " 项"));
    rows.appendChild(infoRow("累计 Token", list.usage ? ("入 " + fmtNum(list.usage.input) + " / 出 " + fmtNum(list.usage.output)) : "—"));
    rows.appendChild(infoRow("存储", list.settings && list.settings.storage ? String(list.settings.storage) : "~/.dsh/storages/agent-cluster/（状态 + 账本）"));
    rows.appendChild(infoRow("面板版本", win.AgentClusterPanel && win.AgentClusterPanel.version ? win.AgentClusterPanel.version : "—"));
    rows.appendChild(infoRow("路由前缀", list.route ? String(list.route) : "—"));
    wrap.appendChild(rows);
    wrap.appendChild(h("div", "ac-inline-note", "面板只显示当前绑定的这个 DSH 实例，不跨实例聚合；账本与事件是跨会话的证据来源。"));
    return wrap;
  }

  function locationPrefix() {
    try { return String(win.location && win.location.origin ? win.location.origin : ""); } catch (e) { return ""; }
  }

  function renderModels(body) {
    if (dock.modelsError) {
      appendIf(body, renderBanner("bad", "模型目录加载失败：" + dock.modelsError, [{ label: "重试", onClick: function () { loadModels({ quiet: false }); } }]));
    }
    if (dock.modelsLoading && !dock.models) {
      body.appendChild(skeleton("正在读取模型目录…"));
      return;
    }
    if (!dock.models) {
      body.appendChild(emptyState("模型目录未加载", "点下方按钮读取 /api/models；若鉴权失败，刷新页面让插件重新注入 token。", [
        { label: "加载模型目录", onClick: function () { loadModels({ quiet: false }); } }
      ]));
      return;
    }
    var payload = dock.models;
    var head = h("div", "ac-section");
    var title = h("div", "ac-section-title");
    title.appendChild(h("span", null, "模型强度与角色覆盖"));
    title.appendChild(h("span", "ac-spacer"));
    title.appendChild(btn("刷新目录", "ac-btn-sm", function () { loadModels({ quiet: false }); }));
    head.appendChild(title);
    head.appendChild(h("div", "ac-hint", "强度（tier）与角色是插件本机覆盖（models.json），不是平台能力声明；未标记的模型不会被自动选中，标记后参与选型。保存会整表覆盖，面板已把当前行与既有覆盖合并。"));
    head.appendChild(h("div", "ac-hint", "默认模型来自 DSH 当前主模型选择；无额度/不可用的 API 点「停用该模型」后，新任务与未执行节点会跳过它，已跑节点不受影响。"));
    if (payload.defaultModel) head.appendChild(infoRow("默认模型", formatModelValue(payload.defaultModel)));
    if (payload.sources.length) head.appendChild(infoRow("目录来源", payload.sources.join(" · ")));
    if (payload.errors.length) head.appendChild(h("div", "ac-error-text", "目录错误：" + payload.errors.join("；")));
    if (dock.modelsError) head.appendChild(h("div", "ac-error-text", dock.modelsError));
    body.appendChild(head);

    var catalog = payload.catalog;
    if (!catalog.length) {
      body.appendChild(emptyState("模型目录为空", "插件读不到 DSH 模型配置：先在 DSH 设置里配置模型，再刷新。", [
        { label: "刷新目录", onClick: function () { loadModels({ quiet: false }); } }
      ]));
      return;
    }
    var overrides = rawModelOverrides();
    catalog.forEach(function (model) {
      appendIf(body, renderModelRow(model, overrides[model.key] || null));
    });
    if (dock.modelSaving) body.appendChild(h("div", "ac-count", "保存中：" + dock.modelSaving));
  }

  function rawModelOverrides() {
    var models = dock.models && dock.models.overrides && dock.models.overrides.models;
    if (!models || typeof models !== "object") return {};
    var out = {};
    Object.keys(models).forEach(function (key) {
      out[key] = models[key] && typeof models[key] === "object" ? models[key] : {};
    });
    return out;
  }

  function cloneOverrides() {
    try {
      return JSON.parse(JSON.stringify(rawModelOverrides()));
    } catch (e) {
      return {};
    }
  }

  function mergeOverride(base, patch) {
    var out = {};
    Object.keys(base || {}).forEach(function (key) { out[key] = base[key]; });
    Object.keys(patch || {}).forEach(function (key) {
      if (patch[key] === undefined) delete out[key];
      else out[key] = patch[key];
    });
    return out;
  }

  function renderModelRow(model, override) {
    var row = h("div", "ac-model-row");
    var top = h("div", "ac-model-top");
    top.appendChild(h("span", "ac-model-name", model.name || model.key || model.id || "模型"));
    if (model.available === false) top.appendChild(badge("不可用", "bad"));
    if (model.toolAllowed === false) top.appendChild(badge("禁工具", "mute"));
    if (model.dataAllowed === false) top.appendChild(badge("禁数据", "mute"));
    var overrideTier = override && typeof override.tier === "number" ? override.tier : null;
    var tierValue = overrideTier != null ? overrideTier : (typeof model.tier === "number" ? model.tier : null);
    top.appendChild(badge(tierValue != null ? "人工强度 " + tierValue : "未标记", tierValue != null ? "ok" : "plan"));
    top.appendChild(badge(originLabel(override && override.origin ? override.origin : model.origin), "mute"));
    row.appendChild(top);
    row.appendChild(h("div", "ac-model-sub", String(model.key || model.id || "") + " · family " + String(model.family || "other") + (model.contextLimit ? " · ctx " + fmtNum(model.contextLimit) : "") + (model.roles && model.roles !== "all" ? " · 当前角色 " + model.roles.join(",") : "")));

    var controls = h("div", "ac-model-controls");
    var tierSelect = h("select", "ac-select");
    tierSelect.title = "强度（tier）标记；未标记不参与自动选型；保存后写本机 models.json";
    [["", "强度：未标记（不参与自动选型）"], ["1", "1 · 基础"], ["2", "2 · 标准"], ["3", "3 · 强"]].forEach(function (opt) {
      var option = h("option", null, opt[1]);
      option.value = opt[0];
      tierSelect.appendChild(option);
    });
    tierSelect.value = overrideTier != null ? String(overrideTier) : "";
    controls.appendChild(tierSelect);
    var roleChecks = [];
    MODEL_ROLES.forEach(function (role) {
      var label = h("label", "ac-check");
      var box = h("input", null, null);
      box.type = "checkbox";
      var overrideRoles = override && Array.isArray(override.roles) && override.roles.length ? override.roles : null;
      box.checked = overrideRoles ? (overrideRoles.indexOf(role.value) >= 0 || overrideRoles.indexOf("all") >= 0) : true;
      label.appendChild(box);
      label.appendChild(h("span", null, role.label));
      controls.appendChild(label);
      roleChecks.push({ value: role.value, box: box });
    });
    row.appendChild(controls);
    row.appendChild(h("div", "ac-hint", "全选 = 不限角色；取消全部勾选也按不限处理（服务端把空 roles 视为无限制）。"));

    var actions = h("div", "ac-model-actions");
    var saving = dock.modelSaving === model.key;
    var available = model.available !== false;
    var save = btn(saving ? "保存中…" : "保存覆盖", "ac-btn-primary ac-btn-sm", function () {
      if (dock.modelSaving) return;
      var patch = {};
      var tierValue = tierSelect.value;
      patch.tier = tierValue ? Number(tierValue) : undefined;
      var chosen = roleChecks.filter(function (item) { return item.box.checked; }).map(function (item) { return item.value; });
      patch.roles = chosen.length === MODEL_ROLES.length ? undefined : chosen;
      saveModelOverride(model.key, patch);
    });
    save.disabled = !!dock.modelSaving;
    actions.appendChild(save);
    var reset = btn("清除标记", "ac-btn-sm", function () {
      if (dock.modelSaving) return;
      saveModelOverride(model.key, null);
    });
    reset.disabled = !!dock.modelSaving || !override;
    actions.appendChild(reset);
    var toggleAvail = btn(available ? "停用该模型" : "启用该模型", "ac-btn-sm", function () {
      if (dock.modelSaving) return;
      saveModelOverride(model.key, { available: !available });
    });
    toggleAvail.title = "停用后新任务与未执行节点不会选择该模型；已跑节点不受影响";
    actions.appendChild(toggleAvail);
    if (override) actions.appendChild(h("span", "ac-count", "已有本机覆盖"));
    row.appendChild(actions);
    return row;
  }

  function saveModelOverride(key, patch) {
    if (!key || dock.modelSaving) return;
    var models = cloneOverrides();
    if (patch === null) {
      // 服务端 /api/models 是合并语义，必须用显式 null 表示删除该模型覆盖；只从请求体删键会被旧值合并回来。
      models[key] = null;
    } else {
      var next = mergeOverride(models[key], patch);
      if (Object.keys(next).length) models[key] = next;
      else models[key] = null;
    }
    dock.modelSaving = key;
    dock.modelsError = null;
    render();
    api("/api/models", { body: { models: models } }).then(function (result) {
      dock.modelSaving = null;
      if (!result || result.ok === false) {
        dock.modelsError = (result && (result.error || (result.errors || []).join("；"))) || "保存被拒绝";
        render();
        return;
      }
      if (Array.isArray(result.models)) {
        if (!dock.models) dock.models = { overrides: { version: 1, models: {} } };
        dock.models.catalog = result.models;
      }
      if (result.overrides && typeof result.overrides === "object") {
        if (!dock.models) dock.models = { catalog: [] };
        dock.models.overrides = result.overrides;
      }
      notify(patch === null ? "已清除该模型的覆盖" : "已保存模型覆盖", "ok");
      loadModels({ quiet: true });
    }).catch(function (error) {
      dock.modelSaving = null;
      dock.modelsError = errorMessage(error);
      render();
    });
  }

  // ---------- 数据加载 ----------
  function loadState(opts) {
    opts = opts || {};
    var seq = ++dock.seq.state;
    dock.fullStateLoading = true;
    if (!opts.quiet) {
      dock.listLoading = true;
      dock.listError = null;
      render();
    }
    var url = "/api/state" + buildQuery({ scope: dock.scope || "all", includeArchived: dock.campaignShowArchived ? "1" : "" });
    return api(url, opts.fresh ? { dedupe: false } : undefined).then(function (data) {
      if (seq !== dock.seq.state) return;
      if (!data || !Array.isArray(data.campaigns)) {
        dock.listLoading = false;
        dock.listError = "state 响应缺少 campaigns 数组（契约不符）";
        render();
        return;
      }
      var campaigns = [];
      data.campaigns.forEach(function (raw) {
        var campaign = campaignFromPayload(raw);
        if (campaign && campaign.id) campaigns.push(campaign);
      });
      dock.list = {
        campaigns: campaigns,
        // 0044 S1：服务端统一工作投影（WorkCard/ProjectCard）；旧服务端缺省为 null，页面显示不可用而不伪造 0。
        workbench: data.workbench && typeof data.workbench === "object" && !Array.isArray(data.workbench) ? data.workbench : null,
        workCards: Array.isArray(data.workCards) ? data.workCards : [],
        projects: Array.isArray(data.projects) ? data.projects : [],
        scope: data.scope || dock.scope || "recent",
        total: num(data.total),
        scopeCounts: data.scopeCounts && typeof data.scopeCounts === "object" ? data.scopeCounts : null,
        supervisors: Array.isArray(data.supervisors) ? data.supervisors : [],
        // 0012：项目负责人名册与持久 duty 都是引擎投影；旧服务端不返回时按空对象降级（双认走 campaign 派生）。
        projectOwners: data.projectOwners && typeof data.projectOwners === "object" ? data.projectOwners : null,
        duty: data.duty && typeof data.duty === "object" ? data.duty : null,
        // W34：归档表随 /api/state 下发；缺失按空表降级（旧服务端不报错）。
        archivedSupervisors: data.archivedSupervisors && typeof data.archivedSupervisors === "object" ? data.archivedSupervisors : {},
        supervisorArchiveCorrupt: data.supervisorArchiveCorrupt === true,
        // W59：事业群面板隐藏表（ui-hidden.json）；缺失按空表降级（旧服务端不报错）。
        hiddenWorkspaces: data.hiddenWorkspaces && typeof data.hiddenWorkspaces === "object" ? data.hiddenWorkspaces : {},
        // 项目卡片 UI 删除表：仅影响工作台投影，承载「已删除项目」折叠列表与恢复入口。
        hiddenProjects: data.hiddenProjects && typeof data.hiddenProjects === "object" && !Array.isArray(data.hiddenProjects) ? data.hiddenProjects : {},
        uiHiddenCorrupt: data.uiHiddenCorrupt === true,
        ledger: Array.isArray(data.ledger) ? data.ledger : [],
        ledgerProjected: Array.isArray(data.ledger),
        ledgerTotal: typeof data.ledgerTotal === "number" && isFinite(data.ledgerTotal) ? data.ledgerTotal : null,
        ledgerLimit: typeof data.ledgerLimit === "number" && isFinite(data.ledgerLimit) ? data.ledgerLimit : null,
        // W65：人类委托人案头只读投影；缺失/不 ready 时由纯模型回退旧数据（不伪造 0 历史）。
        decisionDesk: data.decisionDesk && typeof data.decisionDesk === "object" && !Array.isArray(data.decisionDesk) ? data.decisionDesk : null,
        // W64：/api/state 的 verified 只认布尔；缺失/未加载保留 null（底座据此显示「本次未加载」），不折叠成 false。
        verified: data.verified === true ? true : (data.verified === false ? false : null),
        // 全局并行度（资源→并行度可改）：服务端 capacitySnapshot；旧服务端缺省为 null。
        capacity: data.capacity && typeof data.capacity === "object" ? data.capacity : null,
        // 0015 D：经营口径瞬态投影（全库累计）；旧服务端不返回时缺省为 null，面板整块不渲染。
        economy: data.economy && typeof data.economy === "object" && !Array.isArray(data.economy) ? data.economy : null,
        // W70-2：已归档任务默认不随 /api/state 下发；切换「历史/已归档」时带 includeArchived=1。
        archivedCount: num(data.archivedCount),
        includeArchived: data.includeArchived === true,
        // W71：运行时版本/默认值/能力/SKILL 状态；旧服务端缺省为 null，诊断区不渲染。
        runtime: data.runtime && typeof data.runtime === "object" && !Array.isArray(data.runtime) ? data.runtime : null,
        // 可选：若服务端未来投影面板身份，用于隐藏续额入口；缺失时面板本身即人类入口，由后端 403 兜底。
        humanVerified: typeof data.humanVerified === "boolean" ? data.humanVerified : null,
        actorKind: typeof data.actorKind === "string" ? data.actorKind : null,
        // 服务端全量状态计数（与 scope 无关）：首屏 KPI 用它，避免「近期」范围内漏掉受阻/待人工。
        counts: data.counts && typeof data.counts === "object" ? data.counts : null,
        attention: data.attention && typeof data.attention === "object"
          ? data.attention
          : (PM.attentionBreakdown ? PM.attentionBreakdown(campaigns) : fallbackAttentionBreakdown(campaigns)),
        usage: data.usage && typeof data.usage === "object" ? { input: num(data.usage.input), output: num(data.usage.output) } : null,
        queue: Array.isArray(data.queue) ? data.queue : [],
        settings: data.settings && typeof data.settings === "object" ? data.settings : {},
        workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
        defaultModel: data.defaultModel || null,
        runner: data.runner || null,
        // 六条价值观运行期覆盖层；旧服务端缺省为 null，渲染时回退内置 VALUES_PANEL。
        values: normalizeValuesSnapshot(data.values),
        // 常驻红线运行期人类覆盖层；旧服务端缺省为 null，渲染时回退内置默认。
        standingRules: normalizeStandingRulesSnapshot(data.standingRules),
        route: data.route || null
      };
      dock.values = dock.list.values;
      dock.standingRules = dock.list.standingRules;
      dock.listLoading = false;
      dock.listError = null;
      dock.quietError = null;
      dock.fullStateLoaded = true;
      dock.fullStateLoading = false;
      dock.fullStateError = null;
      dock.lastUpdatedAt = new Date();
      ensureManualsLoaded(data);
      // W69：state 到达后重放 pending 路由（深链/刷新时 hash 是真源）；失败/歧义交给 applyRoute 规范化。
      if (dock.pendingRouteHash && typeof PM.panelRouteNext === "function") {
        var pendingHash = dock.pendingRouteHash;
        dock.pendingRouteHash = null;
        var pendingRes = PM.panelRouteNext(routeInputOfHash(pendingHash));
        if (pendingRes && pendingRes.action === "render") {
          dock.navIntent = null;
          applyResolvedRoute(pendingRes, pendingHash);
        } else if (pendingRes && pendingRes.action === "fallback") {
          applyRoute();
        }
      }
      // W64：首份 /api/state 成功后再解析 org hash / 从记忆恢复群选择；非 projectOwner 视图不触碰 hash。
      if (!dock.orgBootSettled && (dock.view === "projectOwner" || (dock.view === "detail" && dock.detailFrom === "projectOwner"))) {
        dock.orgBootSettled = true;
        var bootHash = orgCurrentHash();
        if (typeof PM.isOrgIntentHash === "function" && PM.isOrgIntentHash(bootHash)) {
          applyOrgHash();
        } else if (dock.view === "projectOwner") {
          orgRestoreFromMemory();
        }
      }
      render();
      // 没选任务时默认打开最近活跃的项目负责人任务（避免渲染期副作用：这里只调一次）。
      if (dock.view === "detail" && !dock.selectedId && campaigns.length) {
        var latest = campaigns.slice().sort(function (a, b) {
          return String((b && (b.updatedAt || b.createdAt)) || "").localeCompare(String((a && (a.updatedAt || a.createdAt)) || ""));
        })[0];
        if (latest && latest.id) openDetail(latest.id);
      }
      if (dock.view === "attention") loadAttention({ quiet: true });
      else if (typeof deskNeedsAttentionPrefetch === "function" && deskNeedsAttentionPrefetch()) loadAttention({ quiet: true, forDesk: true });
    }).catch(function (error) {
      if (seq !== dock.seq.state) return;
      dock.listLoading = false;
      dock.fullStateLoading = false;
      dock.fullStateError = errorMessage(error);
      if (!dock.list) dock.listError = errorMessage(error);
      else dock.quietError = errorMessage(error) + "（" + timeText(new Date()) + "）";
      render();
    });
  }

  // ---------- 0045 工作台首屏瘦身：/api/workbench（摘要+公共投影）与懒加载项目详情 ----------
  function wbErrorText(error) {
    var payload = error && error.payload;
    if (payload && typeof payload === "object") {
      if (typeof payload.error === "string" && payload.error) return payload.error;
      if (Array.isArray(payload.errors) && payload.errors.length) return payload.errors.join("；");
    }
    return errorMessage(error);
  }

  function wbCurrentProject(id) {
    var wb = dock.list && dock.list.workbench;
    var list = wb && Array.isArray(wb.projects) ? wb.projects : [];
    var pid = String(id);
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && String(list[i].id) === pid) return list[i];
    }
    return null;
  }

  function wbReplaceProject(project) {
    if (!project || typeof project !== "object" || !project.id) return false;
    if (!dock.list || !dock.list.workbench || !Array.isArray(dock.list.workbench.projects)) return false;
    var id = String(project.id);
    var found = false;
    var next = dock.list.workbench.projects.map(function (item) {
      if (item && String(item.id) === id) { found = true; return project; }
      return item;
    });
    if (!found) return false;
    dock.list.workbench.projects = next;
    dock.list.projects = next;
    return true;
  }

  /**
   * 首屏/轻量刷新：只读 /api/workbench（不携带 campaigns/workCards/tasks/ledger）。
   * 旧字段以空壳保留，避免其它视图的读取器误把「未加载」当「0 条业务」；
   * 需要全量数据的路由（待决策/任务详情等）才由 loadState 拉 /api/state。
   */
  function finishWorkbenchFlight(opts) {
    dock.workbenchInFlight = false;
    if (dock.workbenchDirtyAgain && !dock.destroyed && workbenchRouteStillCurrent()) {
      dock.workbenchDirtyAgain = false;
      if (dock.workbenchTrailingTimer) win.clearTimeout(dock.workbenchTrailingTimer);
      dock.workbenchTrailingTimer = win.setTimeout(function () {
        dock.workbenchTrailingTimer = null;
        if (!dock.destroyed && workbenchRouteStillCurrent()) loadWorkbench({ quiet: true });
      }, 1500);
    }
  }

  function loadWorkbench(opts) {
    opts = opts || {};
    // 旧服务端一旦回退过，后续刷新直接走全量 state，不再每次先打一个注定 404/契约不符的轻量端点。
    if (dock.workbenchLeanFallback === true) {
      dock.seq.workbench += 1;
      return loadState({ quiet: opts.quiet === true, fresh: opts.fresh === true });
    }
    // 单飞去重：上一个 /api/workbench 仍在请求时绝不并发叠发，只记一次尾随刷新。
    if (dock.workbenchInFlight) {
      dock.workbenchDirtyAgain = true;
      return Promise.resolve(null);
    }
    dock.workbenchInFlight = true;
    dock.workbenchDirtyAgain = false;
    var seq = ++dock.seq.workbench;
    if (!opts.quiet) {
      dock.listLoading = true;
      dock.listError = null;
      render();
    }
    var rawPromise = api("/api/workbench", opts.fresh ? { dedupe: false } : undefined).then(function (data) {
      if (seq !== dock.seq.workbench) return;
      // 离开轻量路由后，慢返回的摘要不得覆盖待决策/组织/任务页已经加载的全量数据。
      if (!workbenchRouteStillCurrent()) return;
      if (!data || typeof data !== "object" || Array.isArray(data) || data.ok === false
        || !Object.prototype.hasOwnProperty.call(data, "workbench")
        || (data.workbench !== null && (typeof data.workbench !== "object" || Array.isArray(data.workbench)))) {
        var bad = new Error(data && (data.error || data.code) ? String(data.error || data.code) : "workbench 响应缺少 workbench 投影（契约不符）");
        bad.payload = data || null;
        // 典型场景：滚动升级时面板先于服务端/旧镜像只有 /api/state。标记后可回退全量，不把页面卡死在错误态。
        bad.leanFallback = true;
        throw bad;
      }
      var wb = data.workbench && typeof data.workbench === "object" && !Array.isArray(data.workbench) ? data.workbench : null;
      var projects = wb && Array.isArray(wb.projects) ? wb.projects.slice() : [];
      var openId = dock.workbenchProjectId ? String(dock.workbenchProjectId) : "";
      var cached = openId && dock.workbenchDetails ? dock.workbenchDetails[openId] : null;
      if (cached && projects.some(function (item) { return item && String(item.id) === openId; })) {
        // 刷新列表时保留已展开的完整详情，避免先闪回摘要/空壳再由详情回填。
        projects = projects.map(function (item) {
          return item && String(item.id) === openId ? cached : item;
        });
        var copy = {};
        Object.keys(wb).forEach(function (key) { copy[key] = wb[key]; });
        copy.projects = projects;
        wb = copy;
      }
      dock.list = {
        // 全量投影未加载：保留空壳结构（不是业务 0），视图按 fullStateLoaded/工作台投影单独判定。
        campaigns: [],
        workbench: wb,
        workCards: [],
        projects: projects,
        scope: "all",
        total: num(data.activeTotal),
        scopeCounts: null,
        supervisors: [],
        projectOwners: data.projectOwners && typeof data.projectOwners === "object" ? data.projectOwners : null,
        duty: null,
        archivedSupervisors: {},
        supervisorArchiveCorrupt: false,
        hiddenWorkspaces: {},
        hiddenProjects: data.hiddenProjects && typeof data.hiddenProjects === "object" && !Array.isArray(data.hiddenProjects) ? data.hiddenProjects : {},
        uiHiddenCorrupt: data.uiHiddenCorrupt === true,
        ledger: [],
        ledgerProjected: false,
        ledgerTotal: null,
        ledgerLimit: null,
        decisionDesk: null,
        verified: null,
        capacity: null,
        economy: null,
        archivedCount: num(data.archivedCount),
        includeArchived: data.includeArchived === true,
        runtime: data.runtime && typeof data.runtime === "object" && !Array.isArray(data.runtime) ? data.runtime : null,
        humanVerified: null,
        actorKind: null,
        counts: data.counts && typeof data.counts === "object" ? data.counts : null,
        attention: data.attention && typeof data.attention === "object" ? data.attention : {},
        usage: data.usage && typeof data.usage === "object"
          ? { input: num(data.usage.input), output: num(data.usage.output) }
          : null,
        queue: [],
        settings: {},
        workspaces: [],
        defaultModel: null,
        runner: null,
        values: normalizeValuesSnapshot(data.values),
        standingRules: normalizeStandingRulesSnapshot(data.standingRules),
        route: data.route || null,
        seat: data.seat && typeof data.seat === "object" ? data.seat : null,
        activeTotal: num(data.activeTotal),
        // 明确标记：当前 dock.list 只是工作台首屏载荷，不是完整 /api/state。
        lean: true,
      };
      dock.values = dock.list.values;
      dock.standingRules = dock.list.standingRules;
      dock.listLoading = false;
      dock.listError = null;
      dock.quietError = null;
      dock.fullStateLoaded = false;
      dock.fullStateLoading = false;
      dock.fullStateError = null;
      dock.lastUpdatedAt = new Date();
      if (data.seat && typeof data.seat === "object") dock.lastSeatSummary = data.seat;
      var sig = "";
      try { sig = JSON.stringify(wb) + "|" + JSON.stringify(dock.list.counts) + "|" + JSON.stringify(dock.list.values) + "|" + JSON.stringify(dock.list.standingRules); } catch (sigErr) { sig = ""; }
      var unchanged = opts.quiet === true && sig !== "" && sig === dock.lastWbRenderSig && dock.list.lean === true;
      dock.lastWbRenderSig = sig;
      if (!unchanged) render();
    }).catch(function (error) {
      if (seq !== dock.seq.workbench) return;
      if (!workbenchRouteStillCurrent()) return;
      // 轻量端点不存在（404/405）或契约不符时回退旧的全量 /api/state，等价于旧服务端仍可用；
      // 鉴权/服务端故障（403/500）不回退，避免用 4.8MB 全量掩盖真实权限/服务错误。
      if ((error && error.leanFallback === true) || (error && (error.status === 404 || error.status === 405))) {
        dock.workbenchLeanFallback = true;
        return loadState({ quiet: opts.quiet === true, fresh: opts.fresh === true });
      }
      dock.listLoading = false;
      var msg = wbErrorText(error);
      if (!dock.list) dock.listError = msg;
      else dock.quietError = msg + "（" + timeText(new Date()) + "）";
      render();
    });
    return rawPromise.then(function (v) { finishWorkbenchFlight(opts); return v; }, function (e) { finishWorkbenchFlight(opts); throw e; });
  }

  function workbenchRouteStillCurrent() {
    var name = dock.route && typeof dock.route.name === "string" ? dock.route.name : "";
    // 启动早期 route 尚未落地时仍接受首份摘要；其余只允许轻量路由。
    return !name || name === "projects" || name === "values";
  }

  /** 刷新工作台；详情打开时同时刷新该详情（失败保留已有详情并提示）。 */
  function refreshWorkbench(opts) {
    opts = opts || {};
    var openId = dock.workbenchProjectId ? String(dock.workbenchProjectId) : "";
    return loadWorkbench(opts).then(function () {
      if (dock.destroyed || !openId) return;
      if (String(dock.workbenchProjectId || "") !== openId) return;
      // 回退到全量 /api/state 时 workbench.projects 已是完整投影，无需再请求轻量详情。
      if (dock.fullStateLoaded === true) return;
      if (!wbCurrentProject(openId)) return;
      return loadWorkbenchProject(openId, { quiet: true, keepDetail: true });
    });
  }

  /**
   * 懒加载完整项目详情；成功后用完整投影替换摘要，并按 id 缓存。
   * 失败：首屏打开显示可见错误 + 重试/返回；已有详情的静默刷新失败则保留详情并报 quietError。
   */
  function loadWorkbenchProject(id, opts) {
    opts = opts || {};
    var pid = String(id);
    var seq = ++dock.seq.workbenchDetail;
    dock.workbenchProjectLoading = true;
    dock.workbenchProjectLoadingId = pid;
    dock.workbenchProjectError = null;
    render();
    return api("/api/workbench/project" + buildQuery({ id: pid }), { dedupe: false }).then(function (data) {
      if (seq !== dock.seq.workbenchDetail || dock.destroyed) return;
      var project = data && data.ok !== false && data.project && typeof data.project === "object" ? data.project : null;
      // 兼容仍返回 state 形状的测试桩/旧服务端：明确从 workbench.projects 取完整项目。
      if (!project && data && data.workbench && Array.isArray(data.workbench.projects)) {
        data.workbench.projects.forEach(function (item) {
          if (!project && item && String(item.id) === pid) project = item;
        });
      }
      if (!project || typeof project !== "object" || String(project.id || "") !== pid) {
        var missing = new Error(data && (data.error || data.code) ? String(data.error || data.code) : "项目详情响应缺少 project（契约不符）");
        missing.payload = data || null;
        throw missing;
      }
      var full = {};
      Object.keys(project).forEach(function (key) { full[key] = project[key]; });
      full.summary = false;
      dock.workbenchDetails[pid] = full;
      dock.workbenchProjectLoading = false;
      dock.workbenchProjectLoadingId = null;
      dock.workbenchProjectError = null;
      wbReplaceProject(full);
      render();
    }).catch(function (error) {
      if (seq !== dock.seq.workbenchDetail || dock.destroyed) return;
      dock.workbenchProjectLoading = false;
      dock.workbenchProjectLoadingId = null;
      var text = wbErrorText(error);
      if (opts.keepDetail === true && dock.workbenchDetails[pid]) {
        dock.quietError = "项目详情刷新失败：" + text + "（已保留上次详情）";
        render();
        return;
      }
      dock.workbenchProjectError = { id: pid, text: text };
      render();
    });
  }

  /**
   * 动作失败后的重新同步：工作台/价值观轻量路由回读对应端点；
   * 其它需要全量 campaign 的视图才回退 loadState（不把工作台拖回 4.8MB）。
   */
  function reloadCurrentDock(opts) {
    opts = opts || {};
    var routeName = dock.route && dock.route.name;
    if (dock.list && dock.list.lean === true && (routeName === "projects" || routeName === "values")) {
      return refreshWorkbench({ quiet: true, fresh: opts.fresh !== false });
    }
    return loadState({ force: true });
  }

  function loadConstraintState(id) {
    if (!id) return Promise.resolve();
    var seq = ++dock.seq.constraint;
    return api("/api/constraints" + buildQuery({ id: id })).then(function (data) {
      if (seq !== dock.seq.constraint) return;
      if (!dock.detail || !dock.detail.campaign || dock.detail.campaign.id !== id) return;
      if (data && data.ok === false) {
        dock.detail.constraintState = null;
        dock.detail.constraintStateError = (data.errors || []).join("；") || data.error || "约束面板暂不可用";
      } else {
        dock.detail.constraintState = data || null;
        dock.detail.constraintStateError = null;
      }
      if (dock.view === "detail" && dock.selectedId === id) render();
    }).catch(function (error) {
      if (seq !== dock.seq.constraint) return;
      if (!dock.detail || !dock.detail.campaign || dock.detail.campaign.id !== id) return;
      dock.detail.constraintStateError = errorMessage(error);
      if (dock.view === "detail") render();
    });
  }

  function loadRevisions(id) {
    if (!id) return Promise.resolve();
    var seq = ++dock.seq.revisions;
    return api("/api/revisions" + buildQuery({ id: id, limit: 30 })).then(function (data) {
      if (seq !== dock.seq.revisions) return;
      if (!dock.detail || !dock.detail.campaign || dock.detail.campaign.id !== id) return;
      dock.detail.revisions = data && data.ok !== false ? data : null;
      if (dock.view === "detail") render();
    }).catch(function () { /* revision 历史缺失不阻塞详情 */ });
  }

  function loadDetail(id, opts) {
    opts = opts || {};
    if (!id) return Promise.resolve();
    var seq = ++dock.seq.detail;
    var append = opts.append === true;
    var limit;
    if (append) {
      limit = Math.min(NODES_PAGE, NODES_MAX - dock.nodes.length);
      if (limit <= 0) {
        dock.moreBusy = false;
        notify("节点窗口已达上限 " + NODES_MAX + " 个，请用状态/关键词筛选缩小范围", "warn");
        render();
        return Promise.resolve();
      }
    } else {
      limit = Math.min(NODES_MAX, Math.max(NODES_PAGE, opts.refresh || dock.detail ? dock.nodes.length : 0));
    }
    var offset = append ? dock.nodes.length : 0;
    var params = nodeFilterParams();
    params.id = id;
    params.offset = offset;
    params.limit = limit;
    params.lean = 1;
    if (append) dock.moreBusy = true;
    else dock.detailLoading = true;
    if (!opts.quiet) dock.detailError = null;
    render();
    return api("/api/campaign" + buildQuery(params)).then(function (data) {
      if (seq !== dock.seq.detail) return;
      if (!data || data.ok === false || !data.campaign) {
        dock.detailLoading = false;
        dock.moreBusy = false;
        dock.detailError = (data && (data.error || (data.errors || []).join("；"))) || "详情响应缺少 campaign 字段（契约不符）";
        render();
        return;
      }
      var campaign = campaignFromPayload(data, data.campaign);
      if (!campaign) {
        dock.detailLoading = false;
        dock.moreBusy = false;
        dock.detailError = "详情里的 campaign 字段无法解析";
        render();
        return;
      }
      dock.detail = {
        campaign: campaign,
        constraints: Array.isArray(data.constraints) ? data.constraints : [],
        approvals: Array.isArray(data.approvals) ? data.approvals : [],
        events: Array.isArray(data.events) ? data.events : [],
        scorecard: data.scorecard && typeof data.scorecard === "object" ? data.scorecard : null,
        ledger: Array.isArray(data.ledger) ? data.ledger : [],
        page: data.page && typeof data.page === "object" ? data.page : null,
        constraintState: null,
        constraintStateError: null,
        revisions: null,
        loadedAt: new Date()
      };
      var nodes = normalizeNodes(data.nodes);
      dock.nodes = append ? mergeNodes(dock.nodes, nodes) : nodes;
      dock.nodePage = dock.detail.page;
      dock.detailLoading = false;
      dock.moreBusy = false;
      dock.detailError = null;
      dock.lastUpdatedAt = new Date();
      render();
      loadConstraintState(id);
      loadRevisions(id);
    }).catch(function (error) {
      if (seq !== dock.seq.detail) return;
      dock.detailLoading = false;
      dock.moreBusy = false;
      dock.detailError = errorMessage(error);
      if (!opts.quiet && error && error.status === 404) {
        notify("任务不存在或已删除，已返回列表", "warn");
        dock.selectedId = null;
        goView("list");
      }
      render();
    });
  }


  function nodeFilterParams() {
    var params = {};
    if (dock.nodeFilter.kind) params.kind = dock.nodeFilter.kind;
    if (dock.nodeFilter.status) params.status = dock.nodeFilter.status;
    if (dock.nodeFilter.q) params.q = dock.nodeFilter.q;
    return params;
  }

  function buildQuery(params) {
    var parts = [];
    Object.keys(params).forEach(function (key) {
      var value = params[key];
      if (value === undefined || value === null || value === "") return;
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    });
    return parts.length ? "?" + parts.join("&") : "";
  }

  function loadModels(opts) {
    opts = opts || {};
    var seq = ++dock.seq.models;
    if (!opts.quiet) {
      dock.modelsLoading = true;
      dock.modelsError = null;
      render();
    }
    return api("/api/models").then(function (data) {
      if (seq !== dock.seq.models) return;
      dock.modelsLoading = false;
      if (!data || data.ok === false) {
        dock.modelsError = (data && (data.error || (data.errors || []).join("；"))) || "模型目录响应异常";
        render();
        return;
      }
      dock.models = {
        catalog: Array.isArray(data.catalog) ? data.catalog : [],
        overrides: data.overrides && typeof data.overrides === "object" ? data.overrides : { version: 1, models: {} },
        sources: Array.isArray(data.sources) ? data.sources : [],
        errors: Array.isArray(data.errors) ? data.errors : [],
        dsh: Array.isArray(data.dsh) ? data.dsh : [],
        defaultModel: data.defaultModel || null,
        loadedAt: new Date()
      };
      dock.modelsError = null;
      dock.lastUpdatedAt = new Date();
      render();
    }).catch(function (error) {
      if (seq !== dock.seq.models) return;
      dock.modelsLoading = false;
      dock.modelsError = errorMessage(error);
      render();
    });
  }

  function refreshNow(force) {
    if (dock.destroyed) return;
    if (dock.view === "resources") {
      // 资源页有未保存的强度/角色选择：SSE 事件不自动重拉，只有用户主动刷新才重新加载。
      if (!dock.models || force === true) loadModels({ quiet: true });
      return;
    }
    // 0045：项目工作台/价值观页轮询只走轻量工作台端点（+ 已打开的详情），不得回拉 /api/state 全量。
    var routeName = dock.route && dock.route.name;
    if (routeName === "projects" || routeName === "values") {
      refreshWorkbench({ quiet: true });
      return;
    }
    loadState({ quiet: true });
    if (dock.view === "attention") loadAttention({ force: true });
    if (dock.view === "detail" && dock.selectedId && !dock.moreBusy) {
      loadDetail(dock.selectedId, { quiet: true, refresh: true });
    }
  }

  function scheduleRefresh(delay) {
    if (dock.destroyed) return;
    if (dock.refreshTimer) win.clearTimeout(dock.refreshTimer);
    dock.refreshTimer = win.setTimeout(function () {
      dock.refreshTimer = null;
      refreshNow();
    }, typeof delay === "number" ? delay : REFRESH_DEBOUNCE_MS);
  }

  function currentCampaign() {
    return dock.detail ? dock.detail.campaign : null;
  }

  // ---------- 视图切换：任务 / 待决策 / 资源 / 详情 ----------
  var VIEWS = ["projectOwner", "list", "attention", "resources", "values", "detail"];

  // W69：所有切换都落到 hash（真源）；这些函数只保留旧调用名作为薄封装。
  function goView(key) {
    if (key === "detail") {
      if (dock.selectedId) { var th = routeHashForTask(dock.selectedId, dock.detailTab); if (th) { navigate(th); return; } }
      if (dock.selectedProjectOwnerKey) { navigate(routeHashForProjectOwner(dock.selectedProjectOwnerKey)); return; }
      navigate("#/org");
      return;
    }
    if (key === "attention") { navigate("#/decisions"); return; }
    if (key === "resources") { navigate("#/resources"); return; }
    if (key === "values") { navigate("#/values"); return; }
    if (key === "list") {
      if (dock.selectedProjectOwnerKey) { navigate(routeHashForProjectOwner(dock.selectedProjectOwnerKey)); return; }
      navigate("#/org");
      return;
    }
    // 组织页签：永远回组织首页（不再恢复上次事业群）。
    navigate("#/org");
  }

  function openDetail(id) {
    if (!id) return;
    id = String(id);
    var view = pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable());
    var camp = currentCampaign();
    var projectOwnerEntry = routeProjectOwnerEntryForCampaign(camp, view);
    if (dock.route && dock.route.name === "task" && dock.selectedId === id) {
      // 同一任务：保留页签与状态，只同步地址（如果当前已带 hash 路由）。
      var sameHash = routeHashForTask(id, dock.detailTab);
      if (sameHash && orgCurrentHash() !== sameHash && typeof PM.parsePanelHash === "function" && PM.parsePanelHash(orgCurrentHash())) navigate(sameHash);
      loadDetail(id, { quiet: false });
      return;
    }
    var hash = routeHashForTask(id, "overview");
    if (!hash) return;
    // 案头/旧入口可能指向尚未进入列表的已知任务：路由解析不到时按旧镜像打开详情（等 state 到达后再对齐），
    // 不让「看任务」静默退回组织页。只有确实不存在的任务才由显式 hash 路由 fallback。
    var tk0 = typeof PM.taskRouteKeyOf === "function" ? PM.taskRouteKeyOf(id) : null;
    var resolvable = tk0 && typeof PM.resolveRouteByKey === "function" ? PM.resolveRouteByKey(view, orgCampaigns(), { name: "task", tk: tk0 }) : null;
    if (!resolvable || resolvable.ok !== true) {
      dock.detail = null;
      dock.nodes = [];
      dock.nodePage = null;
      dock.detailTab = "overview";
      dock.detailFocus = null;
      dock.inspectNode = null;
      dock.detailError = null;
      dock.actionError = null;
      dock.nodeFilter = { kind: "", status: "", q: "" };
      dock.routeLegacyTask = { tk: tk0, id: id };
      if (navigate(hash) && dock.route && dock.route.name === "task" && dock.route.legacy === true) return;
      dock.routeLegacyTask = null;
      dock.route = { name: "task", tk: tk0, legacy: true, __derived: true };
      dock.view = "detail";
      dock.selectedId = id;
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      saveViewState();
      render();
      loadDetail(id, { quiet: false });
      return;
    }
    dock.detail = null;
    dock.nodes = [];
    dock.nodePage = null;
    dock.detailTab = "overview";
    dock.detailFocus = null;
    dock.inspectNode = null;
    dock.detailError = null;
    dock.actionError = null;
    dock.nodeFilter = { kind: "", status: "", q: "" };
    var parsed = typeof PM.parsePanelHash === "function" ? PM.parsePanelHash(hash) : null;
    var ok = navigate(hash);
    if (!ok) {
      // 尚未进入顶层路由流程（state 未就绪或 location 只读）：先以旧镜像渲染，并在路由生效时对齐。
      dock.route = parsed || { name: "task", tk: null, legacy: true };
      dock.route.__derived = true;
      dock.view = "detail";
      dock.selectedId = id;
      if (!camp && dock.list) {
        // 无详情缓存时不能推断来源；保留当前来源。
      }
      saveViewState();
      render();
      loadDetail(id, { quiet: false });
    }
  }

  // 0012 §12 改名：折叠态 key 里含 sup:/projectOwner: 前缀，写端双写、读端双认，旧版本面板也不丢状态。
  function treeOpenForSave(treeOpen) {
    var source = treeOpen && typeof treeOpen === "object" ? treeOpen : {};
    var out = {};
    Object.keys(source).forEach(function (key) {
      out[key] = source[key];
      if (key.indexOf("sup:") === 0) out["projectOwner:" + key.slice(4)] = source[key];
      else if (key.indexOf("projectOwner:") === 0) out["sup:" + key.slice(4)] = source[key];
    });
    return out;
  }

  function treeOpenFromParsed(tree) {
    var source = tree && typeof tree === "object" ? tree : {};
    var out = Object.create(null);
    Object.keys(source).forEach(function (key) {
      out[key] = source[key];
      if (key.indexOf("projectOwner:") === 0) out["sup:" + key.slice(4)] = source[key];
      else if (key.indexOf("sup:") === 0) out["projectOwner:" + key.slice(4)] = source[key];
    });
    return out;
  }

  function saveViewState() {
    // W69：首次挂载只读记忆、不主动写偏好；只有用户真实交互/路由应用后才落盘。
    if (dock.__bootHold === true) return;
    try {
      var route = dock.route && typeof dock.route.name === "string" ? dock.route : { name: "org" };
      var hash = routeHashOf(route);
      var second = dock.projectOwnerFilterSecond && typeof dock.projectOwnerFilterSecond === "object" ? dock.projectOwnerFilterSecond : {};
      // W69 隐私口径：sessionStorage 只存不透明路由 hash、目录筛选与项目负责人次级筛选；不存任务/项目负责人原始 id、路径、搜索词、折叠/滚动/树/advanced。
      win.sessionStorage.setItem(STORE_KEY, JSON.stringify({
        orgViewV: 4,
        lastHash: hash,
        orgDir: {
          status: dock.orgDir && ["active", "archived", "all"].indexOf(dock.orgDir.status) >= 0 ? dock.orgDir.status : "active",
          activity: dock.orgDir && ["any", "open", "idle", "blocked"].indexOf(dock.orgDir.activity) >= 0 ? dock.orgDir.activity : "any",
          q: dock.orgDir && typeof dock.orgDir.q === "string" ? dock.orgDir.q.slice(0, 80) : ""
        },
        projectOwnerUi: {
          s: ORG_FILTER_STATUSES.indexOf(dock.projectOwnerFilterStatus) >= 0 ? dock.projectOwnerFilterStatus : "open",
          f: {
            blockedOnly: second.blockedOnly === true,
            needsHuman: second.needsHuman === true,
            risk: typeof second.risk === "string" ? second.risk : "",
            autonomy: typeof second.autonomy === "string" ? second.autonomy : ""
          }
        }
      }));
    } catch (e) {
      /* sessionStorage 不可用时静默降级 */
    }
  }

  function restoreViewState() {
    dock.restoredHash = null;
    var raw = null;
    try {
      raw = win.sessionStorage.getItem(STORE_KEY);
    } catch (e) {
      return null;
    }
    if (!raw) return null;
    var parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) { return null; }
    if (!parsed || typeof parsed !== "object") return null;
    var rd = parsed.orgDir && typeof parsed.orgDir === "object" ? parsed.orgDir : {};
    dock.orgDir = {
      status: rd.status === "archived" || rd.status === "all" ? rd.status : "active",
      activity: ["open", "idle", "blocked"].indexOf(rd.activity) >= 0 ? rd.activity : "any",
      q: typeof rd.q === "string" ? rd.q.slice(0, 80) : ""
    };
    if (parsed.orgViewV === 4) {
      var last = typeof parsed.lastHash === "string" ? parsed.lastHash : "";
      if (last && typeof PM.parsePanelHash === "function" && PM.parsePanelHash(last)) dock.restoredHash = last;
      var ui = parsed.projectOwnerUi && typeof parsed.projectOwnerUi === "object" ? parsed.projectOwnerUi : null;
      if (ui) {
        var st = typeof ui.s === "string" && ORG_FILTER_STATUSES.indexOf(ui.s) >= 0 ? ui.s : "open";
        dock.projectOwnerFilterStatus = st;
        var f = ui.f && typeof ui.f === "object" ? ui.f : {};
        dock.projectOwnerFilterSecond = {
          blockedOnly: f.blockedOnly === true,
          needsHuman: f.needsHuman === true,
          risk: typeof f.risk === "string" ? f.risk : "",
          autonomy: typeof f.autonomy === "string" ? f.autonomy : ""
        };
        var cur0 = orgCurrentHash();
        var curP0 = cur0 && typeof PM.parsePanelHash === "function" ? PM.parsePanelHash(cur0) : null;
        var tgtP0 = dock.restoredHash && typeof PM.parsePanelHash === "function" ? PM.parsePanelHash(dock.restoredHash) : null;
        var bootProjectOwner = (curP0 && curP0.name === "projectOwner") || (!cur0 && tgtP0 && tgtP0.name === "projectOwner");
        if (bootProjectOwner) dock.__keepProjectOwnerOnEnter = true;
      }
      dock.view = "projectOwner";
      return "projectOwner";
    }
    // ---- 旧版（v1–v3）记忆迁移：只读字段白名单 → 换成新不透明 hash；不再把旧字段当作当前权威状态。 ----
    var legacyView = "projectOwner";
    var legacyHash = "#/org";
    if (parsed.view === "resources") {
      legacyView = "resources";
      var sec = parsed.resourcesTab === "manuals" || parsed.resourcesTab === "instance" || parsed.resourcesTab === "capacity" ? parsed.resourcesTab : "models";
      dock.resourcesTab = sec;
      legacyHash = sec === "models" ? "#/resources" : "#/resources/" + sec;
    } else if (parsed.view === "attention") {
      legacyView = "attention";
      legacyHash = "#/decisions";
    } else if (parsed.view === "detail" && parsed.id) {
      var tk = typeof PM.taskRouteKeyOf === "function" ? PM.taskRouteKeyOf(String(parsed.id)) : null;
      if (tk) {
        legacyView = "detail";
        dock.selectedId = String(parsed.id);
        dock.detailFrom = parsed.from === "attention" ? "attention" : parsed.from === "projectOwner" ? "projectOwner" : "list";
        dock.detailTab = parsed.tab === "lanes" || parsed.tab === "nodes" || parsed.tab === "hierarchy" || parsed.tab === "constraints" || parsed.tab === "history" ? parsed.tab : "overview";
        legacyHash = "#/task/" + tk + (dock.detailTab !== "overview" ? "/" + dock.detailTab : "");
      }
    } else if (parsed.view === "list") {
      legacyView = "list";
      var rawSel = typeof parsed.selectedProjectOwnerKey === "string" && parsed.selectedProjectOwnerKey ? parsed.selectedProjectOwnerKey : null;
      var ck = rawSel && typeof PM.projectOwnerRouteKeyOf === "function" ? PM.projectOwnerRouteKeyOf(rawSel) : null;
      if (ck) {
        dock.selectedProjectOwnerKey = rawSel;
        legacyHash = "#/org/c/" + ck;
        var restoredStatus = typeof parsed.projectOwnerFilterStatus === "string" && ORG_FILTER_STATUSES.indexOf(parsed.projectOwnerFilterStatus) >= 0 ? parsed.projectOwnerFilterStatus : "open";
        if (parsed.orgViewV !== 3 && restoredStatus === "all") restoredStatus = "open";
        dock.projectOwnerFilterStatus = restoredStatus;
        dock.__keepProjectOwnerOnEnter = true;
      }
    } else if (parsed.view === "projectOwner") {
      legacyView = "projectOwner";
      var gk = typeof parsed.orgGroup === "string" && /^g[0-9a-z]{14}$/.test(parsed.orgGroup) ? parsed.orgGroup : null;
      if (gk) {
        dock.orgGroupHash = gk;
        dock.orgGroupTab = parsed.orgTab === "ended" ? "ended" : "open";
        legacyHash = "#/org/" + gk + (dock.orgGroupTab === "ended" ? "?tab=ended" : "");
      }
    }
    dock.restoredHash = legacyHash;
    dock.view = legacyView;
    return legacyView;
  }

  function clearWatchdog(stream) {
    if (stream && stream.watchdog) {
      win.clearTimeout(stream.watchdog);
      stream.watchdog = null;
    }
  }

  function stopStream() {
    var stream = dock.stream;
    if (stream) {
      clearWatchdog(stream);
      if (stream.retryTimer) {
        win.clearTimeout(stream.retryTimer);
        stream.retryTimer = null;
      }
      if (stream.es) {
        try { stream.es.close(); } catch (e) { /* ignore */ }
        stream.es = null;
      }
    }
    if (dock.pollTimer) {
      win.clearInterval(dock.pollTimer);
      dock.pollTimer = null;
    }
    dock.stream = { kind: "off", state: "off", attempts: 0, reason: null, es: null, watchdog: null, retryTimer: null, lastEventAt: null };
  }

  function connectStream(attempt) {
    if (dock.destroyed) return;
    detachStream();
    var seq = ++dock.streamSeq;
    var EventSourceCtor = win.EventSource;
    if (typeof EventSourceCtor !== "function") {
      enterFallback("宿主不支持 EventSource", num(attempt) + 1);
      return;
    }
    // EventSource 不能带 Authorization 头：先 POST 换一次性短时 ticket，
    // 再把 ticket 放 query。长期 token 不再进 URL / 访问日志。
    api("/api/stream-ticket", { method: "POST", body: {}, dedupe: false }).then(function (issued) {
      if (dock.destroyed || seq !== dock.streamSeq) return null;
      if (!issued || typeof issued.ticket !== "string" || !issued.ticket) {
        throw new Error("stream-ticket 响应缺少 ticket");
      }
      try {
        return new EventSourceCtor(streamUrl(issued.ticket));
      } catch (error) {
        throw new Error("EventSource 初始化失败");
      }
    }).then(function (es) {
      if (!es || dock.destroyed || seq !== dock.streamSeq) {
        if (es) { try { es.close(); } catch (e) { /* ignore */ } }
        return;
      }
      attachStream(es, attempt);
    }).catch(function () {
      if (dock.destroyed || seq !== dock.streamSeq) return;
      enterFallback("换取 SSE ticket 失败", num(attempt) + 1);
    });
  }

  function attachStream(es, attempt) {
    if (dock.destroyed) { try { es.close(); } catch (e) { /* ignore */ } return; }
    var stream = { kind: "sse", state: "connecting", attempts: num(attempt), reason: null, es: es, watchdog: null, retryTimer: null, lastEventAt: null };
    dock.stream = stream;
    stream.watchdog = win.setTimeout(function () {
      if (dock.destroyed || dock.stream !== stream) return;
      if (stream.state === "connecting") failStream(stream, "连接超时");
    }, SSE_WATCHDOG_MS);
    es.addEventListener("open", function () {
      if (dock.stream !== stream) return;
      markStreamLive(stream);
    });
    es.addEventListener("hello", function () {
      if (dock.stream !== stream) return;
      markStreamLive(stream);
    });
    es.addEventListener("campaign", function () {
      if (dock.stream !== stream) return;
      stream.lastEventAt = new Date();
      armStallWatch(stream);
      scheduleRefresh();
    });
    es.addEventListener("ping", function () {
      if (dock.stream !== stream) return;
      stream.lastEventAt = new Date();
      armStallWatch(stream);
    });
    es.addEventListener("error", function () {
      if (dock.stream !== stream) return;
      failStream(stream, "连接中断");
    });
    render();
  }

  function streamUrl(ticket) {
    var url = apiUrl("/api/stream");
    if (typeof ticket === "string" && ticket) {
      url += (url.indexOf("?") >= 0 ? "&" : "?") + "ticket=" + encodeURIComponent(ticket);
    }
    return url;
  }

  function markStreamLive(stream) {
    clearWatchdog(stream);
    stream.state = "live";
    stream.attempts = 0;
    stream.reason = null;
    if (dock.pollTimer) {
      win.clearInterval(dock.pollTimer);
      dock.pollTimer = null;
    }
    armStallWatch(stream);
    scheduleRefresh(200);
    render();
  }

  // 实时推送建立后 30s 没有任何事件（hello 之后连 ping 都没有）就认为连接假死：
  // 主动降级轮询，让状态条能说出「数据已 N 分钟未更新」，而不是一直显示「实时」。
  function armStallWatch(stream) {
    if (!stream) return;
    if (stream.stallTimer) win.clearTimeout(stream.stallTimer);
    stream.stallTimer = win.setTimeout(function () {
      stream.stallTimer = null;
      if (dock.destroyed || dock.stream !== stream || stream.state !== "live") return;
      enterFallback("实时推送 " + Math.round(SSE_STALL_MS / 1000) + " 秒无事件", num(stream.attempts) + 1);
    }, SSE_STALL_MS);
  }

  function failStream(stream, reason) {
    if (dock.destroyed || dock.stream !== stream) return;
    clearWatchdog(stream);
    if (stream.es) {
      try { stream.es.close(); } catch (e) { /* ignore */ }
      stream.es = null;
    }
    enterFallback(reason, num(stream.attempts) + 1);
  }

  function detachStream() {
    var stream = dock.stream;
    // 让仍在换取 ticket 的旧连接失效，避免旧 ticket 在新连接后落地。
    dock.streamSeq = (dock.streamSeq || 0) + 1;
    if (!stream) return;
    clearWatchdog(stream);
    if (stream.stallTimer) {
      win.clearTimeout(stream.stallTimer);
      stream.stallTimer = null;
    }
    if (stream.retryTimer) {
      win.clearTimeout(stream.retryTimer);
      stream.retryTimer = null;
    }
    if (stream.es) {
      try { stream.es.close(); } catch (e) { /* ignore */ }
      stream.es = null;
    }
  }

  function startPolling() {
    if (dock.pollTimer) return;
    dock.pollTimer = win.setInterval(function () {
      if (dock.destroyed || doc.hidden) return;
      refreshNow();
    }, POLL_MS);
  }

  function enterFallback(reason, attempts) {
    detachStream();
    dock.stream = { kind: "fallback", state: "polling", attempts: num(attempts), reason: reason || "SSE 不可用", es: null, watchdog: null, retryTimer: null, lastEventAt: null };
    startPolling();
    scheduleStreamRetry(dock.stream, num(attempts));
    render();
  }

  function scheduleStreamRetry(stream, attempts) {
    if (dock.destroyed || dock.stream !== stream) return;
    var delay = Math.min(SSE_MAX_BACKOFF_MS, 1500 * Math.pow(2, Math.max(0, attempts - 1)));
    if (stream.retryTimer) win.clearTimeout(stream.retryTimer);
    stream.retryTimer = win.setTimeout(function () {
      stream.retryTimer = null;
      if (dock.destroyed || dock.stream !== stream) return;
      connectStream(attempts);
    }, delay);
  }

  function retryStream() {
    connectStream(0);
  }

  function onVisibilityChange() {
    if (dock.destroyed || doc.hidden) return;
    if (dock.stream.kind === "fallback") connectStream(0);
    else if (dock.stream.kind === "sse" && dock.stream.state !== "live") connectStream(dock.stream.attempts || 0);
    refreshNow();
  }

  function onResize() {
    if (dock.destroyed || dock.view !== "detail" || dock.detailTab !== "lanes") return;
    if (dock.resizeTimer) win.clearTimeout(dock.resizeTimer);
    dock.resizeTimer = win.setTimeout(function () {
      dock.resizeTimer = null;
      if (dock.destroyed || !dock.root) return;
      var wrap = dock.root.querySelector(".ac-lanes-wrap");
      if (wrap) drawLaneEdges(wrap);
    }, 120);
  }

  // ---------- 挂载 / 卸载 ----------
  // 键盘：Esc 只关闭最近一层（确认态 → 调整范围 → 节点检查器/聚焦 → 详情焦点），
  // 不提交、不删除任何业务状态；其余交互仍由原生 button/Enter/Space 完成。
  function closeTopLayer() {
    // W69A：Esc 只关闭最近一层可见确认/调整/检查器；不提交、不删除业务状态。
    if (dock.workbenchDeleteConfirmId) { if (!dock.workbenchHiddenBusyId) wbClearHideConfirm(); return true; }
    if (dock.confirmDelete) { clearDeleteConfirm(); return true; }
    if (dock.confirmCancel) { dock.confirmCancel = false; return true; }
    if (dock.wsConfirm) { dock.wsConfirm = null; return true; }
    if (dock.archiveConfirm) { dock.archiveConfirm = null; if (dock.archiveConfirmTimer) { win.clearTimeout(dock.archiveConfirmTimer); dock.archiveConfirmTimer = null; } return true; }
    if (dock.approval.reviseId) { dock.approval.reviseId = null; dock.approval.error = null; return true; }
    if (dock.inspectNode) { dock.inspectNode = null; return true; }
    if (dock.detailFocus) { dock.detailFocus = null; return true; }
    return false;
  }

  function onDockKeydown(event) {
    if (!event || (event.key !== "Escape" && event.key !== "Esc")) return;
    if (!closeTopLayer()) return;
    event.preventDefault();
    event.stopPropagation();
    dock.renderPending = false;
    if (!dock.destroyed) doRender();
  }

  function bindDockEvents(root) {
    root.addEventListener("focusout", function () {
      win.setTimeout(flushPendingRender, 0);
    });
    // 原生 select 的 change 是「完成态」：立刻重绘，不等 focusout。
    // render() 对聚焦 SELECT 的推迟是为了不打断展开中的下拉，change 时下拉已收起；
    // 且 change 之后旧 select 被替换、焦点自然回到文档，不会影响继续操作。
    root.addEventListener("change", function (event) {
      var target = event && event.target;
      if (!target || target.tagName !== "SELECT") return;
      dock.renderPending = false;
      doRender();
    });
    dock.keydownHandler = onDockKeydown;
    root.addEventListener("keydown", onDockKeydown);
    if (!dock.resizeBound) {
      win.addEventListener("resize", onResize);
      dock.resizeBound = true;
    }
    if (!dock.visibilityBound) {
      doc.addEventListener("visibilitychange", onVisibilityChange);
      dock.visibilityBound = true;
    }
    // W64：只监听 hashchange（真实 hash 导航）；不听 popstate、不调用 History API。
    if (!dock.hashBound && typeof win.addEventListener === "function") {
      win.addEventListener("hashchange", onRouteChange);
      dock.hashBound = true;
    }
  }

  function unbindDockEvents(root) {
    if (dock.keydownHandler) {
      if (root) root.removeEventListener("keydown", dock.keydownHandler);
      dock.keydownHandler = null;
    }
    if (dock.resizeBound) {
      win.removeEventListener("resize", onResize);
      dock.resizeBound = false;
    }
    if (dock.visibilityBound) {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      dock.visibilityBound = false;
    }
    if (dock.hashBound && typeof win.removeEventListener === "function") {
      win.removeEventListener("hashchange", onRouteChange);
      dock.hashBound = false;
    }
  }

  function teardownDock(expectedRoot) {
    if (expectedRoot && dock.root && dock.root !== expectedRoot) return;
    var root = dock.root;
    stopStream();
    if (dock.refreshTimer) {
      win.clearTimeout(dock.refreshTimer);
      dock.refreshTimer = null;
    }
    if (dock.noticeTimer) {
      win.clearTimeout(dock.noticeTimer);
      dock.noticeTimer = null;
    }
    if (dock.resizeTimer) {
      win.clearTimeout(dock.resizeTimer);
      dock.resizeTimer = null;
    }
    if (dock.confirmTimer) {
      win.clearTimeout(dock.confirmTimer);
      dock.confirmTimer = null;
    }
    // W87 独立验收修正：这里不能取消 revealSessionTimer。会话入口刚在宿主 openSession 的同一
    // 事件里安排侧栏定位；React 提交卸载后会调用本 teardown，若清掉定时器则 C7 失效。
    // reveal 定时器有界（20×50ms），由下一次 reveal 或自身完成清理，不随面板生命周期取消。
    clearDeleteConfirm();
    dock.confirmCancel = false;
    unbindDockEvents(root);
    dockSeq += 1;
    dock.seq.state += 1;
    dock.seq.detail += 1;
    dock.seq.models += 1;
    dock.destroyed = true;
    dock.root = null;
    dock.container = null;
    if (root && root.parentNode) root.parentNode.removeChild(root);
  }

  function resetDockState() {
    var preservedSeq = dock.seq;
    var next = freshDockState();
    Object.keys(next).forEach(function (key) { dock[key] = next[key]; });
    dock.seq = preservedSeq;
    dock.destroyed = false;
  }

  function mountDock(container, options) {
    if (!container || typeof container.appendChild !== "function") return function () {};
    teardownDock();
    ensureStyle();
    resetDockState();
    dock.options = options && typeof options === "object" ? options : {};
    var root = h("div", pageMode() ? "ac-root ac-root-page" : "ac-root");
    container.appendChild(root);
    dock.root = root;
    dock.container = container;
    dock.destroyed = false;
    bindDockEvents(root);
    // W69：hash 是唯一路由真源。空 hash → 把旧记忆迁移成规范 hash 并落地；显式 hash → 直接解析；非面板 hash → 不认领、不改写。
    var bootHash = orgCurrentHash();
    dock.__bootHold = true;
    var bootParsed = typeof PM.parsePanelHash === "function" ? PM.parsePanelHash(bootHash) : null;
    var restored = restoreViewState();
    connectStream(0);
    if (bootHash === "" || bootHash === "#" || bootHash === "#/") {
      var restoredOk = dock.restoredHash && typeof PM.parsePanelHash === "function" && PM.parsePanelHash(dock.restoredHash);
      var target = restoredOk ? dock.restoredHash : "#/projects";
      dock.restoredHash = null;
      dock.navIntent = "push";
      var replaced = false;
      try {
        if (win.location && typeof win.location.replace === "function") { win.location.replace(target); replaced = true; }
      } catch (e) { replaced = false; }
      if (!replaced) orgSetHash(target);
      if (orgCurrentHash() === target && dock.lastAppliedHash !== target && dock.pendingRouteHash !== target) {
        applyRoute();
      } else if (orgCurrentHash() !== target) {
        // 只读 location：按迁移目标在内存里落地一次路由（地址栏无法改写时不卡空白）。
        applyRoute();
      }
      dock.navIntent = null;
      if (orgCurrentHash() !== target && typeof PM.parsePanelHash === "function" && PM.panelRouteNext && typeof PM.parsePanelHash === "function" && !PM.parsePanelHash(orgCurrentHash())) {
        // 只读 location 且 hash 为空：applyRoute 不会处理空 hash，直接按目标路由渲染。
        var parsedTarget = PM.parsePanelHash(target);
        if (parsedTarget) {
          var r2 = PM.panelRouteNext(routeInputOfHash(target));
          if (r2 && r2.action === "render") applyResolvedRoute(r2, target);
        }
      }
    } else if (bootParsed || /^#\/org(\/|$|\?)/.test(bootHash)) {
      // 0044 S1：旧组织深链（含已失效/格式旧的 #/org… 链接）也要进入统一路由做规范化重定向。
      applyRoute();
    }
    dock.__bootHold = false;
    render();
    // 0045：首屏分流。项目工作台/价值观页只拉 /api/workbench（摘要+公共投影）；
    // 其余路由（待决策/任务详情/资源/非面板 hash）维持原来的 /api/state 全量。
    var startHash = orgCurrentHash() || dock.lastAppliedHash || "";
    var startRoute = startHash && typeof PM.parsePanelHash === "function" ? PM.parsePanelHash(startHash) : null;
    var leanStart = Boolean(startRoute && (startRoute.name === "projects" || startRoute.name === "values"));
    if (!startHash && (bootHash === "" || bootHash === "#" || bootHash === "#/")) leanStart = true;
    if (leanStart) loadWorkbench({ quiet: false });
    else loadState({ quiet: false });
    if (!bootParsed && bootHash !== "" && bootHash !== "#" && bootHash !== "#/") {
      // 非面板 hash（宿主其他页签）：不改写 hash；旧逻辑仍需按恢复视图加载一次数据（若已恢复）。
      if (restored === "detail" && dock.selectedId) loadDetail(dock.selectedId, { quiet: false });
      else if (restored === "resources") loadModels({ quiet: false });
      else if (restored === "attention") loadAttention({ force: true });
    }
    var ownedRoot = root;
    return function dispose() {
      teardownDock(ownedRoot);
    };
  }

  // ---------- 侧栏页脚入口 ----------
  function flashSeatHint(seat, hint, tip) {
    if (seat.destroyed) return;
    seat.hint = hint;
    seat.tip = tip || hint;
    renderSeat(seat);
    if (seat.hintTimer) win.clearTimeout(seat.hintTimer);
    seat.hintTimer = win.setTimeout(function () {
      seat.hintTimer = null;
      if (seat.destroyed) return;
      seat.hint = "";
      renderSeat(seat);
    }, 3500);
  }

  function applySeatOpenResult(seat, result) {
    if (seat.destroyed) return;
    if (result === "opened" || result === undefined || result === null || result === true) {
      seat.hint = "";
      seat.tip = "已打开右栏面板";
      renderSeat(seat);
      win.setTimeout(function () { if (!seat.destroyed) loadSeat(seat); }, 800);
      return;
    }
    if (result === "no-session") {
      flashSeatHint(seat, "先打开会话", "先打开一个会话，再点这里打开右栏面板。");
      return;
    }
    if (result === "unavailable") {
      flashSeatHint(seat, "右栏不可用", "当前布局没有挂载右栏面板：请从左侧「集群治理」入口打开面板，或切到带该入口的布局。");
      return;
    }
    flashSeatHint(seat, "打开失败", "打开右栏面板失败（" + String(result) + "）。");
  }

  function clickSeat(seat) {
    if (seat.destroyed) return;
    if (typeof seat.open !== "function") {
      flashSeatHint(seat, "需右栏入口", "当前宿主未提供打开回调：请从左侧「集群治理」入口打开面板（或切到带该入口的布局）。");
      return;
    }
    var result = null;
    try {
      result = seat.open();
    } catch (error) {
      result = "error";
    }
    if (result && typeof result.then === "function") {
      result.then(function (value) { applySeatOpenResult(seat, value); }, function () {
        flashSeatHint(seat, "打开失败", "打开右栏面板失败（open() 抛错）。");
      });
      return;
    }
    applySeatOpenResult(seat, result);
  }

  function renderSeat(seat) {
    var root = seat.root;
    if (!root) return;
    root.setAttribute("data-tone", seat.tone || "idle");
    clearEl(root);
    var button = h("button", "ac-seat-btn");
    button.type = "button";
    button.title = seat.tip || "打开集群治理面板";
    button.appendChild(h("i", "ac-seat-dot"));
    button.appendChild(h("span", "ac-seat-label", seat.label || "集群治理"));
    if (seat.meta) button.appendChild(h("span", "ac-seat-meta", seat.meta));
    button.addEventListener("click", function () { clickSeat(seat); });
    root.appendChild(button);
    if (seat.hint) root.appendChild(h("div", "ac-seat-hint", seat.hint));
  }

  function loadSeat(seat) {
    if (seat.destroyed) return;
    // 工作台 lean 响应已带同源 seat 摘要且更新时间新鲜（<90s）：直接复用缓存，不再单独触发 seat 请求。
    if (dock.workbenchLeanFallback !== true && dock.lastSeatSummary && dock.lastUpdatedAt && (Date.now() - dock.lastUpdatedAt.getTime()) < 90000) {
      applySeatSummary(seat, dock.lastSeatSummary);
      return Promise.resolve(dock.lastSeatSummary);
    }
    // 0045：座位角标走极小端点（未归档活动池；attention 只算非终态），不生拉 4.8MB state。
    if (dock.workbenchLeanFallback === true) return loadSeatFromLegacyState(seat);
    if (dock.seatInFlight) return Promise.resolve(null);
    dock.seatInFlight = true;
    var seatReq = api("/api/workbench/seat", { dedupe: false }).then(function (data) {
      if (seat.destroyed) return;
      var summary = data && data.seat && typeof data.seat === "object" ? data.seat : null;
      if (!summary) throw new Error("seat 响应缺少 seat 投影（契约不符）");
      dock.lastSeatSummary = summary;
      applySeatSummary(seat, summary);
    }).catch(function (error) {
      if (seat.destroyed) return;
      if (error && (error.status === 404 || error.status === 405)) {
        // 旧服务端没有 seat 端点：记住回退标志，按旧实现从 /api/state 派生角标。
        dock.workbenchLeanFallback = true;
        return loadSeatFromLegacyState(seat);
      }
      applySeatError(seat);
    }).catch(function (error) {
      if (seat.destroyed) return;
      if (error && (error.status === 404 || error.status === 405)) {
        // 旧服务端没有 seat 端点：记住回退标志，按旧实现从 /api/state 派生角标。
        dock.workbenchLeanFallback = true;
        return loadSeatFromLegacyState(seat);
      }
      applySeatError(seat);
    });

    seatReq.then(function () { dock.seatInFlight = false; }, function () { dock.seatInFlight = false; });  }

  function applySeatSummary(seat, summary) {
      var attention = num(summary.attention);
      var running = num(summary.running);
      var campaigns = num(summary.campaigns);
      seat.tone = attention ? "warn" : "ok";
      seat.meta = attention ? "· " + attention + " 待决策" : (running ? "· " + running + " 运行中" : "");
      seat.tip = attention ? "有 " + attention + " 个集群需要人工决定" : (campaigns ? campaigns + " 个集群" : "打开集群治理面板");
      renderSeat(seat);
  }

  function applySeatError(seat) {
    seat.tone = "bad";
    seat.meta = "";
    seat.tip = "面板接口不可用：" + (win.AGENT_CLUSTER_API ? "鉴权失败或路由未就绪" : "AGENT_CLUSTER_API 未注入");
    renderSeat(seat);
  }

  function loadSeatFromLegacyState(seat) {
    return api("/api/state", { dedupe: false }).then(function (data) {
      if (seat.destroyed) return;
      var campaigns = data && Array.isArray(data.campaigns) ? data.campaigns : [];
      var attention = projectAttentionCount(campaigns);
      var running = campaigns.filter(function (raw) {
        return raw && (raw.status === "running" || raw.status === "listening");
      }).length;
      applySeatSummary(seat, { attention: attention, running: running, campaigns: campaigns.length });
    }).catch(function () {
      if (seat.destroyed) return;
      applySeatError(seat);
    });
  }

  function mountSeat(container, options) {
    if (!container || typeof container.appendChild !== "function") return function () {};
    ensureStyle();
    var seat = {
      root: null,
      open: options && typeof options.open === "function" ? options.open : null,
      destroyed: false,
      timer: null,
      hintTimer: null,
      tone: "idle",
      label: "集群治理",
      meta: "",
      hint: "",
      tip: "打开集群治理面板"
    };
    var root = h("div", "ac-seat");
    container.appendChild(root);
    seat.root = root;
    renderSeat(seat);
    loadSeat(seat);
    seat.timer = win.setInterval(function () {
      if (seat.destroyed || doc.hidden) return;
      loadSeat(seat);
    }, SEAT_POLL_MS);
    return function dispose() {
      if (seat.destroyed) return;
      seat.destroyed = true;
      if (seat.timer) win.clearInterval(seat.timer);
      if (seat.hintTimer) win.clearTimeout(seat.hintTimer);
      if (root.parentNode) root.parentNode.removeChild(root);
    };
  }

  // ===== W65 人类委托人案头（只读投影 + 旧数据回退；DOM 事件在每次全量重绘时用闭包重绑）=====
  function deskW65Css() {
    return `
.ac-desk{margin:0 0 12px;padding:12px 14px;border:1px solid rgba(0,0,0,.08);border-radius:12px;background:#fff;color:#1d1d1f;font-size:13px;line-height:1.5;overflow-wrap:anywhere;word-break:break-word;box-sizing:border-box;max-width:100%}
.ac-desk *{box-sizing:border-box}
.ac-desk-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;margin:0 0 8px}
.ac-desk-title{margin:0;font-size:14px;font-weight:600;color:#1d1d1f}
.ac-desk-sub{font-size:12px;color:#86868b}
.ac-desk-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr);gap:14px;align-items:start}
.ac-desk-pending,.ac-desk-recent{min-width:0}
.ac-desk-section-title{margin:0 0 6px;font-size:12px;font-weight:600;color:#6e6e73}
.ac-desk-card{border:1px solid rgba(0,0,0,.08);border-radius:8px;background:#f7f7f8;padding:10px 12px;margin:0 0 8px;min-width:0}
.ac-desk-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-bottom:3px}
.ac-desk-card-title{font-weight:600;font-size:13px;color:#1d1d1f;overflow-wrap:anywhere}
.ac-desk-tag{display:inline-flex;align-items:center;font-size:12px;line-height:1.4;padding:1px 6px;border-radius:6px;border:1px solid rgba(0,0,0,.08);color:#6e6e73;background:#fff;white-space:nowrap}
.ac-desk-tag.is-warn{color:#8a5300;border-color:rgba(138,83,0,.28)}
.ac-desk-tag.is-danger{color:#d70015;border-color:rgba(215,0,21,.28)}
.ac-desk-why{color:#6e6e73;font-size:12px;margin:0 0 4px}
.ac-desk-deadline{font-size:12px;color:#86868b;margin:0 0 4px}
.ac-desk-deadline.is-overdue{color:#d70015;font-weight:600}
.ac-desk-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px}
.ac-desk-btn{cursor:pointer;font:inherit;font-size:12px;line-height:1.4;padding:5px 10px;border-radius:8px;border:1px solid rgba(0,0,0,.14);background:#fff;color:#1d1d1f;white-space:normal;text-align:center;max-width:100%}
.ac-desk-btn.is-primary{border-color:#2563eb;color:#fff;background:#2563eb}
.ac-desk-btn:disabled{opacity:.55;cursor:default}
.ac-desk-btn:focus-visible{outline:2px solid #2563eb;outline-offset:1px}
.ac-desk-reply{margin:0 0 6px;padding:8px 10px;border:1px solid rgba(0,0,0,.08);border-radius:8px;background:#fff;color:#1d1d1f;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;max-width:100%;overflow:auto}
.ac-desk-copy-status{font-size:12px;color:#8a5300}
.ac-desk-copy-status:empty{display:none}
.ac-desk-inline-error{font-size:12px;color:#d70015;margin-top:4px}
.ac-desk-note{font-size:12px;color:#86868b;margin:4px 0}
.ac-desk-ack-note{font-size:12px;color:#6e6e73;margin:6px 0 0}
.ac-desk-delivery-label{font-size:12px;color:#8a5300;margin:6px 0;line-height:1.55}
.ac-desk-draft{margin:6px 0 0}
.ac-desk-draft-title{font-size:12px;color:#6e6e73;margin:0 0 3px;font-weight:600}
.ac-desk-reject-input{width:100%;max-width:100%;font:inherit;font-size:12px;line-height:1.4;padding:6px 8px;border-radius:8px;border:1px solid rgba(0,0,0,.14);background:#fff;color:#1d1d1f;margin:4px 0 6px}
.ac-desk-recent-item{display:block;width:100%;text-align:left;font:inherit;font-size:12px;line-height:1.5;color:#1d1d1f;background:transparent;border:0;border-radius:8px;padding:6px 8px;margin:0 0 2px;cursor:pointer;overflow-wrap:anywhere}
.ac-desk-recent-item:hover{background:#f7f7f8}
.ac-desk-recent-item:focus-visible{outline:2px solid #2563eb;outline-offset:1px}
.ac-desk-recent-top{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px}
.ac-desk-recent-time{color:#86868b;font-size:12px;white-space:nowrap}
.ac-desk-recent-title{font-weight:500;color:#1d1d1f;overflow-wrap:anywhere}
.ac-desk-recent-meta{color:#86868b;font-size:12px;display:flex;flex-wrap:wrap;gap:2px 8px;margin-top:1px}
.ac-desk-empty{font-size:12px;line-height:1.6;color:#6e6e73;margin:4px 0}
.ac-desk-loading{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;color:#6e6e73;padding:4px 0}
.ac-desk-more{margin-top:6px}
.ac-desk-recent-note{font-size:12px;color:#86868b;margin-top:4px}
@media (max-width:979px){.ac-desk-grid{grid-template-columns:minmax(0,1fr);gap:10px}}
@media (max-width:719px){.ac-desk{padding:10px}.ac-desk-grid{grid-template-columns:minmax(0,1fr)}}
`;
  }

  // 把本页刚刚确认成功的 key 从 live 投影里过滤掉（只读投影在 quiet 刷新到达前可能仍是旧的）。
  // fallback 同时把 duty 置为 acked，并把 campaign.reports 中对应 P0 标为 acked（r.id 优先、兼容旧 reportId）。
  function deskFilterFallbackAcks(list) {
    var keys = dock.deskAckedKeys;
    if (!keys || !list || typeof PM.deskKey !== "function") return list;
    var changed = false;
    var out = {};
    var lkeys = Object.keys(list);
    for (var l = 0; l < lkeys.length; l += 1) out[lkeys[l]] = list[lkeys[l]];
    var duty = list.duty;
    if (duty && Array.isArray(duty.items)) {
      var dutyChanged = false;
      var items = [];
      for (var i = 0; i < duty.items.length; i += 1) {
        var raw = duty.items[i];
        if (raw && raw.kind === "p0.unacked") {
          var payload = raw.payload || {};
          var reportId = payload.reportId;
          var st = String(raw.state || "open").toLowerCase();
          if (reportId && st !== "acked" && st !== "superseded" && st !== "resolved") {
            var k = PM.deskKey("ack", raw.campaignId, reportId);
            if (keys[k]) {
              var copyItem = {};
              var rkeys = Object.keys(raw);
              for (var r = 0; r < rkeys.length; r += 1) copyItem[rkeys[r]] = raw[rkeys[r]];
              copyItem.state = "acked";
              items.push(copyItem);
              dutyChanged = true;
              changed = true;
              continue;
            }
          }
        }
        items.push(raw);
      }
      if (dutyChanged) {
        var dutyCopy = {};
        var dkeys = Object.keys(duty);
        for (var d = 0; d < dkeys.length; d += 1) dutyCopy[dkeys[d]] = duty[dkeys[d]];
        dutyCopy.items = items;
        out.duty = dutyCopy;
      }
    }
    if (Array.isArray(list.campaigns)) {
      var camps = [];
      var campsChanged = false;
      for (var ci = 0; ci < list.campaigns.length; ci += 1) {
        var camp = list.campaigns[ci];
        if (!camp || typeof camp !== "object" || !Array.isArray(camp.reports)) { camps.push(camp); continue; }
        var reports = [];
        var reportChanged = false;
        for (var ri = 0; ri < camp.reports.length; ri += 1) {
          var rep = camp.reports[ri];
          if (!rep || typeof rep !== "object") { reports.push(rep); continue; }
          var rid = "";
          if (typeof rep.id === "string" && /^rep-[A-Za-z0-9_.-]+$/.test(rep.id)) rid = rep.id;
          else if (typeof rep.reportId === "string" && /^rep-[A-Za-z0-9_.-]+$/.test(rep.reportId)) rid = rep.reportId;
          var rst = String(rep.ackState || "").toLowerCase();
          if (rid && rst !== "acked" && rst !== "superseded" && keys[PM.deskKey("ack", camp.id, rid)]) {
            var repCopy = {};
            var pkeys = Object.keys(rep);
            for (var pk = 0; pk < pkeys.length; pk += 1) repCopy[pkeys[pk]] = rep[pkeys[pk]];
            repCopy.ackState = "acked";
            reports.push(repCopy);
            reportChanged = true;
            changed = true;
            continue;
          }
          reports.push(rep);
        }
        if (reportChanged) {
          var campCopy = {};
          var ckeys = Object.keys(camp);
          for (var ck = 0; ck < ckeys.length; ck += 1) campCopy[ckeys[ck]] = camp[ckeys[ck]];
          campCopy.reports = reports;
          camps.push(campCopy);
          campsChanged = true;
        } else {
          camps.push(camp);
        }
      }
      if (campsChanged) out.campaigns = camps;
    }
    return changed ? out : list;
  }

  function deskModelState() {
    var list = dock.list;
    if (!list || !dock.deskAckedKeys) return list;
    var dd = list.decisionDesk;
    var liveValid = !!(dd && dd.version === 1 && dd.ready === true && dd.pending &&
      Array.isArray(dd.pending.sign) && Array.isArray(dd.pending.ack) &&
      Array.isArray(dd.pending.decide) && Array.isArray(dd.pending.accept));
    if (!liveValid) return deskFilterFallbackAcks(list);
    var keys = dock.deskAckedKeys;
    var any = false;
    for (var k in keys) {
      if (Object.prototype.hasOwnProperty.call(keys, k) && keys[k]) { any = true; break; }
    }
    if (!any) return list;
    var acked = [];
    var rest = [];
    for (var i = 0; i < dd.pending.ack.length; i += 1) {
      var it = dd.pending.ack[i];
      if (it && keys[it.key]) acked.push(it); else rest.push(it);
    }
    if (!acked.length) return list;
    var buckets = ["sign", "ack", "decide", "accept"];
    var pending = {};
    var counts = {};
    var actionable = 0;
    for (var b = 0; b < buckets.length; b += 1) {
      var name = buckets[b];
      var arr = name === "ack" ? rest : dd.pending[name];
      pending[name] = arr;
      counts[name] = Array.isArray(arr) ? arr.length : 0;
      actionable += counts[name];
    }
    counts.actionable = actionable;
    var copy = {};
    var dkeys = Object.keys(dd);
    for (var d = 0; d < dkeys.length; d += 1) copy[dkeys[d]] = dd[dkeys[d]];
    copy.pending = pending;
    copy.counts = counts;
    var out = {};
    var lkeys = Object.keys(list);
    for (var l = 0; l < lkeys.length; l += 1) out[lkeys[l]] = list[lkeys[l]];
    out.decisionDesk = copy;
    return out;
  }

  function deskComputeModel() {
    try {
      if (typeof PM.chairmanDeskModel !== "function") return null;
      return PM.chairmanDeskModel({
        state: deskModelState(),
        attention: dock.attention,
        now: Date.now(),
        loading: !dock.list && !dock.listError
      });
    } catch (err) {
      return null;
    }
  }

  function deskNeedsAttentionPrefetch() {
    if (!dock.list) return false;
    // W64 约定：组织页直达不为待决策明细发请求（旧测试明确断言）；其余视图才按需补齐回退来源。
    var hash = win.location && typeof win.location.hash === "string" ? win.location.hash : "";
    if (hash.indexOf("#/org/") === 0) return false;
    var dd = dock.list.decisionDesk;
    if (dd && dd.version === 1 && dd.ready === true) return false;
    var attn = dock.attention;
    if (!attn || attn.loading) return false;
    if (attn.loadedAt && Date.now() - attn.loadedAt < 15000) return false;
    return true;
  }

  function deskRefreshAttention(force) {
    if (typeof loadAttention !== "function") return Promise.resolve();
    try {
      return loadAttention({ quiet: true, force: force === true, forDesk: true });
    } catch (err) {
      return Promise.resolve();
    }
  }

  function deskMs(value) {
    if (typeof value === "number" && isFinite(value)) return value;
    if (typeof value === "string" && value) {
      var parsed = Date.parse(value);
      if (isFinite(parsed)) return parsed;
    }
    return NaN;
  }

  function deskPad2(n) { return n < 10 ? "0" + n : String(n); }

  function deskFormatTime(value, nowMs) {
    var ms = deskMs(value);
    if (!isFinite(ms)) return "";
    var d = new Date(ms);
    var n = new Date(typeof nowMs === "number" && isFinite(nowMs) ? nowMs : Date.now());
    var hm = deskPad2(d.getHours()) + ":" + deskPad2(d.getMinutes());
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return hm;
    return deskPad2(d.getMonth() + 1) + "-" + deskPad2(d.getDate()) + " " + hm;
  }

  function deskWhyText(item) {
    var why = item && item.whyCode;
    if (why === "irreversible-sign") return "不可逆操作，需要你本人签字放行。";
    if (why === "approval-pending") return "有待你批准的审批。";
    if (why === "question-open") return "有一个问题需要你选一项。";
    if (why === "p0-ack") return "有一份 P0 汇报待你确认。";
    if (why === "delivery-pending") return "有一项交付待你验收。";
    if (item && item.kind === "approval") return "有待你批准的审批。";
    if (item && item.kind === "question") return "有一个问题需要你选一项。";
    return "";
  }

  function deskResultLabel(result) {
    var map = {
      approved: "批准",
      revised: "要求调整",
      abandoned: "放弃",
      answered: "已回答",
      acked: "已确认 P0 汇报",
      accepted: "验收通过",
      rejected: "拒收",
      "self-decided": "项目负责人自决"
    };
    return map[result] || "已记录";
  }

  function deskActorLabel(kind) {
    if (kind === "human") return "人类";
    if (kind === "projectOwner") return "项目负责人代理";
    if (kind === "system") return "系统";
    return "未知";
  }

  function deskViaLabel(via) {
    var map = { panel: "面板", conversation: "会话回执", legacy: "旧记录", self: "项目负责人自决", unknown: "来源未知" };
    return map[via] || "来源未知";
  }

  function deskSpinner() {
    var span = h("span", "ac-spinner");
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  function deskLoadingRow(text) {
    var row = h("div", "ac-desk-loading");
    row.appendChild(deskSpinner());
    row.appendChild(h("span", "", text));
    return row;
  }

  function deskButton(text, cls, action, onClick) {
    var b = h("button", cls || "ac-desk-btn", text);
    b.setAttribute("type", "button");
    if (action) b.setAttribute("data-action", action);
    if (typeof onClick === "function") b.addEventListener("click", onClick);
    return b;
  }

  function deskOpenAttention(item) {
    dock.supervisorFilter = "all";
    if (typeof releaseFocus === "function") releaseFocus();
    try { goView("attention"); } catch (err) {
      if (dock.view !== "attention") { navigate("#/decisions"); }
    }
    if (typeof loadAttention === "function") {
      try { loadAttention({ force: true, forDesk: true }); } catch (err) {}
    }
  }

  function deskOpenTask(item) {
    if (!item || typeof item.campaignId !== "string" || !item.campaignId) return;
    if (typeof releaseFocus === "function") releaseFocus();
    try {
      if (typeof openDetail === "function") openDetail(item.campaignId);
    } catch (err) {}
  }

  function renderChairmanDesk(opts) {
    var mode = opts && opts.mode === "inbox" ? "inbox" : "full";
    var model = deskComputeModel();
    dock.deskLastModel = model;
    var section = h("section", "ac-desk" + (mode === "inbox" ? " ac-desk-inbox-mode" : ""));
    section.setAttribute("data-field", "chairman-desk");
    section.setAttribute("data-desk-mode", mode);
    section.setAttribute("aria-labelledby", "ac-desk-title");
    if (model && model.source) section.setAttribute("data-desk-source", String(model.source));
    var head = h("div", "ac-desk-head");
    var title = h("h2", "ac-desk-title", mode === "inbox" ? "待你拍板" : "用户案头");
    title.id = "ac-desk-title";
    head.appendChild(title);
    head.appendChild(h("span", "ac-desk-sub", mode === "inbox" ? "只读摘要 · 完整案头在「待决策」" : "只读视图 · 待拍板与最近拍板"));
    section.appendChild(head);
    if (!model) {
      section.appendChild(h("div", "ac-desk-empty", "案头模型暂不可用，请刷新重试。"));
      if (mode === "inbox") section.appendChild(renderDeskGoDecisions());
      return section;
    }
    if (model.loading) {
      section.appendChild(deskLoadingRow("正在读取用户案头…"));
      return section;
    }
    if (mode === "inbox") return renderChairmanDeskInbox(section, model);
    var notices = model.notices || {};
    if (model.source !== "live" && notices.warming) {
      section.appendChild(h("div", "ac-desk-note", "案头全量数据加载中，以下为当前可见摘要。"));
    }
    var grid = h("div", "ac-desk-grid");
    var left = h("div", "ac-desk-pending");
    var right = h("div", "ac-desk-recent");
    left.appendChild(h("h3", "ac-desk-section-title", "待你拍板"));
    right.appendChild(h("h3", "ac-desk-section-title", "最近拍板"));

    // 左栏：四桶待拍板（sign → ack → decide → accept）。
    var buckets = ["sign", "ack", "decide", "accept"];
    var cardCount = 0;
    for (var b = 0; b < buckets.length; b += 1) {
      var bucket = buckets[b];
      var arr = model.pending && Array.isArray(model.pending[bucket]) ? model.pending[bucket] : [];
      for (var i = 0; i < arr.length; i += 1) {
        var card = deskRenderCard(arr[i], bucket, model);
        if (card) { left.appendChild(card); cardCount += 1; }
      }
    }
    if (cardCount === 0) {
      var emptyText = "";
      if (!dock.list && dock.listError) {
        emptyText = "案头数据读取失败，暂时无法确认是否有待拍板事项。";
      } else if (model.source !== "live") {
        if (!notices.stateReady) {
          emptyText = "案头状态暂不可用，请稍后重试。";
        } else if (notices.attentionError) {
          emptyText = "待决策明细加载失败，暂时无法确认是否有待拍板事项。";
        } else if (notices.attentionLoading) {
          emptyText = "正在读取待拍板明细…";
        } else if (!notices.attentionReady) {
          emptyText = "待拍板明细尚未加载，暂时无法确认是否没有待办。可到「待决策」页查看全部。";
        } else if (notices.approvalDetailMissing) {
          emptyText = "部分审批明细未返回，暂时无法确认是否全部可批准，请稍后刷新。";
        } else if (notices.partial) {
          emptyText = "部分案头数据暂不可用，暂时无法确认是否没有待办。";
        } else {
          emptyText = "现在没有需要你拍板的事。项目负责人在自主推进，有新的签字或汇报会出现在这里。";
        }
      } else {
        emptyText = "现在没有需要你拍板的事。项目负责人在自主推进，有新的签字或汇报会出现在这里。";
      }
      left.appendChild(h("div", "ac-desk-empty", emptyText));
      if (dock.listError || notices.attentionError) {
        var retryRow = h("div", "ac-desk-actions");
        retryRow.appendChild(deskButton("重试", "ac-desk-btn", "desk-retry", function () {
          if (typeof loadState === "function") loadState({ quiet: false });
          deskRefreshAttention(true);
        }));
        left.appendChild(retryRow);
      }
    } else if (model.source !== "live" && notices.partial) {
      left.appendChild(h("div", "ac-desk-note", "部分数据源未返回，以上案头可能不完整。"));
    }
    if (model.source !== "live" && notices.approvalDetailMissing && cardCount > 0) {
      left.appendChild(h("div", "ac-desk-note", "有待审批明细未返回，请去项目负责人对话或待决策查看全部。"));
    }

    // 右栏（窄屏在下方）：只显示人类拍板记录；空态如实区分 live / fallback。
    var recent = model.recent || { items: [], total: null, hasMore: false, available: false };
    var items = Array.isArray(recent.items) ? recent.items : [];
    var ledgerReady = model.source === "live" || recent.available !== false;
    if (!ledgerReady) {
      right.appendChild(h("div", "ac-desk-empty", "还没有可显示的拍板记录（最近账本窗口暂不可用，稍后重试）"));
    } else if (items.length === 0) {
      right.appendChild(h("div", "ac-desk-empty", model.source === "live"
        ? "还没有可显示的拍板记录"
        : "还没有可显示的拍板记录（当前仅统计最近 100 条账本事件）"));
    } else {
      var shown = num(dock.deskRecentShown);
      if (shown < 3) shown = 3;
      if (shown > 30) shown = 30;
      var visible = items.slice(0, shown);
      for (var r = 0; r < visible.length; r += 1) {
        right.appendChild(deskRenderRecentItem(visible[r], model));
      }
      if (items.length > shown) {
        var moreRow = h("div", "ac-desk-more");
        moreRow.appendChild(deskButton("展开更多", "ac-desk-btn", "desk-more-recent", function () {
          var current = num(dock.deskRecentShown);
          if (current < 3) current = 3;
          dock.deskRecentShown = Math.min(30, Math.min(items.length, current + 7));
          render();
        }));
        right.appendChild(moreRow);
      } else if (recent.hasMore === true) {
        right.appendChild(h("div", "ac-desk-recent-note", "仅显示最近 30 条拍板记录"));
      }
      if (model.source !== "live") {
        right.appendChild(h("div", "ac-desk-recent-note", "当前仅统计最近 100 条账本事件"));
      }
    }
    grid.appendChild(left);
    grid.appendChild(right);
    section.appendChild(grid);
    return section;
  }

  function renderDeskGoDecisions() {
    var row = h("div", "ac-desk-inbox-go");
    var link = h("a", "ac-desk-golink", "去处理 →");
    link.setAttribute("href", "#/decisions");
    link.setAttribute("data-focus-key", "desk-go-decisions");
    link.addEventListener("click", function (ev) { if (ev && typeof ev.preventDefault === "function") ev.preventDefault(); navigate("#/decisions"); });
    row.appendChild(link);
    return row;
  }

  // W69B：组织首页只读摘要——N 项待你拍板 + 最多 3 条安全标题 + 「去处理 →」；不出现批准/确认/签字/接受/复制按钮。
  function renderChairmanDeskInbox(section, model) {
    var counts = model.counts || {};
    var pending = [];
    ["sign", "ack", "decide", "accept"].forEach(function (bucket) {
      var arr = model.pending && Array.isArray(model.pending[bucket]) ? model.pending[bucket] : [];
      arr.forEach(function (item) { pending.push({ bucket: bucket, item: item }); });
    });
    var total = num(counts.actionable);
    if (!counts || counts.actionable === undefined) total = pending.length;
    var bucketLabels = { sign: "待签字", ack: "待确认", decide: "待拍板", accept: "待验收" };
    var box = h("div", "ac-desk-inbox");
    box.setAttribute("data-field", "desk-inbox");
    var line = h("div", "ac-desk-inbox-count", "共 " + fmtNum(total) + " 项待你拍板");
    box.appendChild(line);
    if (pending.length) {
      var list = h("div", "ac-desk-inbox-list");
      pending.slice(0, 3).forEach(function (entry) {
        var item = entry.item || {};
        var row = h("div", "ac-desk-inbox-row");
        row.appendChild(h("span", "ac-desk-inbox-kind", bucketLabels[entry.bucket] || "待处理"));
        row.appendChild(h("span", "ac-desk-inbox-title", PM.deskSafeTitle ? PM.deskSafeTitle(item.title || "") : String(item.title || "")));
        list.appendChild(row);
      });
      box.appendChild(list);
    } else if (!dock.list && dock.listError) {
      box.appendChild(h("div", "ac-desk-inbox-note", "案头数据读取失败，暂时无法确认是否有待拍板事项。"));
    } else if (!model.source || model.source !== "live") {
      var notices = model.notices || {};
      if (notices.stateReady === false) box.appendChild(h("div", "ac-desk-inbox-note", "案头状态暂不可用，请稍后重试。"));
      else if (notices.attentionLoading) box.appendChild(h("div", "ac-desk-inbox-note", "正在读取待拍板明细…"));
      else if (!notices.attentionReady) box.appendChild(h("div", "ac-desk-inbox-note", "待拍板明细尚未加载，进入「待决策」查看。"));
      else if (notices.partial || notices.approvalDetailMissing) box.appendChild(h("div", "ac-desk-inbox-note", "部分案头数据暂不可用，进入「待决策」查看。"));
    }
    var recent = model.recent && Array.isArray(model.recent.items) ? model.recent.items : [];
    if (recent.length) {
      var last = recent[0];
      var safeTitle = PM.deskSafeTitle ? PM.deskSafeTitle(last.title || "") : String(last.title || "");
      var recentRow = h("div", "ac-desk-inbox-recent");
      recentRow.appendChild(h("span", "ac-desk-inbox-kind", "最近拍板"));
      recentRow.appendChild(h("span", "ac-desk-inbox-title", safeTitle));
      if (typeof deskResultLabel === "function") recentRow.appendChild(h("span", "ac-desk-tag", deskResultLabel(last.result)));
      box.appendChild(recentRow);
    } else {
      box.appendChild(h("div", "ac-desk-inbox-note", "还没有可显示的拍板记录"));
    }
    box.appendChild(renderDeskGoDecisions());
    section.appendChild(box);
    return section;
  }

  // W69B：待决策 = 人类委托人案头完整版（签字/确认/拍板/验收 + 最近拍板）+ 可按任务展开的明细清单。
  function renderDecisionsPage() {
    var main = h("main", "ac-main ac-decisions-page");
    main.setAttribute("data-field", "decisions-page");
    var more = h("details", "ac-w69-more ac-decisions-all");
    more.setAttribute("data-field", "decisions-all-tasks");
    if (dock.decisionsAllOpen === true) more.open = true;
    var sum = h("summary", "ac-w69-more-summary");
    sum.setAttribute("data-focus-key", "decisions-all-summary");
    sum.appendChild(h("span", "ac-w69-more-title", "按任务查看全部待办与审批明细"));
    sum.appendChild(h("span", "ac-zone-note", "案头卡可按事项直接处理；这里按任务汇总，供核对与跳转详情。"));
    more.appendChild(sum);
    var inner = h("div", "ac-w69-more-body");
    inner.setAttribute("data-fold-body", "decisions-all");
    appendIf(inner, renderAttention());
    more.appendChild(inner);
    more.addEventListener("toggle", function () {
      if (dock.destroyed) return;
      var open = more.open === true;
      if (open !== (dock.decisionsAllOpen === true)) {
        dock.decisionsAllOpen = open;
        dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "decisions-all-summary", anchorKey: "decisions-all-summary", revealKey: open ? "decisions-all" : null };
        render();
      }
    });
    main.appendChild(more);
    return main;
  }

  function deskRenderCard(item, bucket, model) {
    if (!item || typeof item !== "object") return null;
    var key = typeof item.key === "string" ? item.key : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(key)) return null;
    var card = h("div", "ac-desk-card");
    card.setAttribute("data-desk-bucket", bucket);
    card.setAttribute("data-desk-kind", String(item.kind || ""));
    card.setAttribute("data-desk-key", key);
    var head = h("div", "ac-desk-card-head");
    head.appendChild(h("span", "ac-desk-card-title", PM.deskSafeTitle(item.title || "")));
    var deadlineMs = deskMs(item.deadline);
    var overdue = isFinite(deadlineMs) && deadlineMs < Date.now();
    if (bucket === "ack" || item.kind === "report" || item.kind === "ack") {
      if (item.escalated === true) head.appendChild(h("span", "ac-desk-tag is-warn", "已升级"));
      if (item.ackState === "gate-blocked") head.appendChild(h("span", "ac-desk-tag is-warn", "已停批"));
    }
    if (bucket === "sign" && item.risk) {
      var riskText = String(item.risk).toUpperCase();
      if (/^R[0-4]$/.test(riskText)) head.appendChild(h("span", "ac-desk-tag", riskText));
    }
    card.appendChild(head);
    var why = deskWhyText(item);
    if (why) card.appendChild(h("div", "ac-desk-why", why));
    if (isFinite(deadlineMs)) {
      card.appendChild(h("div", "ac-desk-deadline" + (overdue ? " is-overdue" : ""),
        "期限 " + deskFormatTime(deadlineMs, Date.now()) + (overdue ? " · 已过期" : "")));
    }
    if (bucket === "sign") {
      card.appendChild(deskRenderSignCard(item, key));
    } else if (bucket === "ack") {
      card.appendChild(deskRenderAckCard(item, key));
    } else if (bucket === "decide") {
      card.appendChild(deskRenderDecideCard(item));
    } else if (bucket === "accept") {
      card.appendChild(deskRenderAcceptCard(item, key));
    }
    return card;
  }

  function deskRenderRecentItem(rec, model) {
    var btn = h("button", "ac-desk-recent-item");
    btn.setAttribute("type", "button");
    btn.setAttribute("data-desk-recent-seq", String(rec.seq));
    var top = h("span", "ac-desk-recent-top");
    var timeText = deskFormatTime(rec.at, model.now);
    if (timeText) top.appendChild(h("span", "ac-desk-recent-time", timeText));
    var safeTitle = PM.deskSafeTitle(rec.title || "");
    top.appendChild(h("span", "ac-desk-recent-title", safeTitle));
    top.appendChild(h("span", "ac-desk-tag", deskResultLabel(rec.result)));
    btn.appendChild(top);
    var meta = h("span", "ac-desk-recent-meta");
    meta.appendChild(h("span", "ac-desk-recent-who", deskActorLabel(rec.actorKind)));
    meta.appendChild(h("span", "ac-desk-recent-via", deskViaLabel(rec.via)));
    btn.appendChild(meta);
    btn.setAttribute("aria-label", "查看拍板记录：" + safeTitle + "（" + deskResultLabel(rec.result) + "）");
    btn.addEventListener("click", function () { deskOpenTask(rec); });
    btn.addEventListener("keydown", function (ev) {
      if (!ev || (ev.key !== "Enter" && ev.key !== " " && ev.key !== "Spacebar")) return;
      if (ev.preventDefault) ev.preventDefault();
      deskOpenTask(rec);
    });
    return btn;
  }

  function deskReplyPre(text, slot, key) {
    var pre = h("pre", "ac-desk-reply");
    pre.setAttribute("data-desk-reply-slot", String(slot));
    pre.textContent = typeof text === "string" ? text : "";
    return pre;
  }

  function deskStatusSpan(key, slot) {
    var s = h("span", "ac-desk-copy-status");
    s.setAttribute("aria-live", "polite");
    s.setAttribute("data-desk-reply-slot", String(slot));
    var m = dock.deskManualCopy;
    if (m && m.key === key && m.slot === slot && typeof m.text === "string") s.textContent = m.text;
    return s;
  }

  function deskIsCopied(key, slot) {
    var c = dock.deskCopied;
    return !!(c && c.key === key && c.slot === slot && (!c.until || c.until > Date.now()));
  }

  function deskCopyLabel(base, key, slot) {
    return deskIsCopied(key, slot) ? "已复制" : base;
  }

  function deskRenderSignCard(item, key) {
    var actions = h("div", "ac-desk-actions");
    var go = deskButton("去面板签字", "ac-desk-btn is-primary", "open-approval", function () {
      deskOpenAttention(item);
    });
    actions.appendChild(go);
    return actions;
  }

  function deskRenderAckCard(item, key) {
    var frag = doc.createDocumentFragment();
    var canAck = false;
    try { canAck = typeof PM.canAckReport === "function" && PM.canAckReport(item) === true; } catch (err) { canAck = false; }
    var actions = h("div", "ac-desk-actions");
    if (canAck) {
      var busy = dock.deskAckBusyKey === key;
      var ackBtn = deskButton(busy ? "确认中…" : "面板确认已读", "ac-desk-btn is-primary", "ack-report", function () {
        ackDeskReport(item);
      });
      if (busy) ackBtn.disabled = true;
      actions.appendChild(ackBtn);
    }
    actions.appendChild(deskButton("看任务", "ac-desk-btn", "open-task", function () {
      deskOpenTask(item);
    }));
    frag.appendChild(actions);
    if (canAck) {
      frag.appendChild(h("div", "ac-desk-ack-note", item.ackUnblocks === true
        ? "确认后引擎将清除该汇报闸门并续跑。"
        : "确认只记回执，不会自动解封任务；任务若仍停在收口，需让项目负责人续跑或重试整单。"));
    }
    var err = dock.deskAckErrors && dock.deskAckErrors[key];
    if (err) frag.appendChild(h("div", "ac-desk-inline-error", err));
    return frag;
  }

  function deskRenderDecideCard(item) {
    var frag = doc.createDocumentFragment();
    var actions = h("div", "ac-desk-actions");
    actions.appendChild(deskButton(item.kind === "question" ? "去面板回答" : "去批准", "ac-desk-btn is-primary", item.kind === "question" ? "open-question" : "open-approval", function () {
      deskOpenAttention(item);
    }));
    frag.appendChild(actions);
    return frag;
  }

  function deskRenderAcceptCard(item, key) {
    var frag = doc.createDocumentFragment();
    var actions = h("div", "ac-desk-actions");
    actions.appendChild(deskButton("看证据", "ac-desk-btn", "open-delivery", function () {
      deskOpenTask(item);
    }));
    actions.appendChild(deskButton("回项目负责人会话", "ac-desk-btn", "open-task", function () {
      deskOpenTask(item);
    }));
    frag.appendChild(actions);
    var acceptText = null;
    var rejectReason = dock.deskRejectReasons && typeof dock.deskRejectReasons[key] === "string" ? dock.deskRejectReasons[key] : "";
    var rejectText = null;
    try {
      acceptText = PM.buildDeliveryDraft(item, { verdict: "accept" });
      rejectText = PM.buildDeliveryDraft(item, { verdict: "reject", reason: rejectReason });
    } catch (err) { acceptText = null; rejectText = null; }
    if (!acceptText && !rejectText) return frag;
    frag.appendChild(h("div", "ac-desk-delivery-label",
      "带前提草稿 · 面板暂无验收按钮；草稿不会自动提交，请按当前公开流程处理。"));
    if (acceptText) {
      var acceptBox = h("div", "ac-desk-draft");
      acceptBox.appendChild(h("div", "ac-desk-draft-title", "验收通过草稿"));
      var acceptPre = deskReplyPre(acceptText, 0, key);
      var acceptStatus = deskStatusSpan(key, 0);
      var acceptBtn = deskButton(deskCopyLabel("复制通过草稿", key, 0), "ac-desk-btn", "copy-reply", function () {
        var text = PM.buildDeliveryDraft(item, { verdict: "accept" });
        if (!text) return;
        acceptPre.textContent = text;
        copyReplyText(acceptPre, "已复制，请粘贴回项目负责人会话", acceptBtn, { key: key, slot: 0, statusEl: acceptStatus });
      });
      acceptBtn.setAttribute("aria-label", "复制回复给项目负责人");
      var acceptRow = h("div", "ac-desk-actions");
      acceptRow.appendChild(acceptBtn);
      acceptRow.appendChild(acceptStatus);
      acceptBox.appendChild(acceptPre);
      acceptBox.appendChild(acceptRow);
      frag.appendChild(acceptBox);
    }
    if (rejectText) {
      var rejectBox = h("div", "ac-desk-draft");
      rejectBox.appendChild(h("div", "ac-desk-draft-title", "拒收草稿"));
      var input = h("input", "ac-desk-reject-input");
      input.setAttribute("type", "text");
      input.setAttribute("maxlength", "200");
      input.setAttribute("aria-label", "拒收原因");
      input.setAttribute("placeholder", "填写拒收原因（仅保存在本页内存）");
      input.value = rejectReason;
      var rejectPre = deskReplyPre(rejectText, 1, key);
      var rejectStatus = deskStatusSpan(key, 1);
      var rejectBtn = deskButton(deskCopyLabel("复制拒收草稿", key, 1), "ac-desk-btn", "copy-reply", function () {
        var val = String(input.value || "").trim();
        if (dock.deskRejectReasons) dock.deskRejectReasons[key] = input.value || "";
        if (!val) {
          rejectStatus.textContent = "请先填写拒收原因";
          if (typeof input.focus === "function") { try { input.focus(); } catch (err) {} }
          return;
        }
        var text = PM.buildDeliveryDraft(item, { verdict: "reject", reason: val });
        if (!text) return;
        rejectPre.textContent = text;
        copyReplyText(rejectPre, "已复制，请粘贴回项目负责人会话", rejectBtn, { key: key, slot: 1, statusEl: rejectStatus });
      });
      rejectBtn.setAttribute("aria-label", "复制回复给项目负责人");
      input.addEventListener("input", function () {
        var val = String(input.value || "");
        if (dock.deskRejectReasons) dock.deskRejectReasons[key] = val;
        var m = dock.deskManualCopy;
        if (m && m.key === key && m.slot === 1) dock.deskManualCopy = null;
        var c = dock.deskCopied;
        if (c && c.key === key && c.slot === 1) dock.deskCopied = null;
        var next = PM.buildDeliveryDraft(item, { verdict: "reject", reason: val });
        if (typeof next === "string") rejectPre.textContent = next;
        rejectStatus.textContent = "";
        rejectBtn.textContent = "复制拒收草稿";
      });
      rejectBox.appendChild(input);
      rejectBox.appendChild(rejectPre);
      var rejectRow = h("div", "ac-desk-actions");
      rejectRow.appendChild(rejectBtn);
      rejectRow.appendChild(rejectStatus);
      rejectBox.appendChild(rejectRow);
      frag.appendChild(rejectBox);
    }
    return frag;
  }

  function deskSelectPre(pre) {
    try {
      if (!pre) return false;
      var d = pre.ownerDocument || doc;
      var sel = typeof win.getSelection === "function" ? win.getSelection() : (d && typeof d.getSelection === "function" ? d.getSelection() : null);
      if (!sel || !d || typeof d.createRange !== "function") return false;
      var range = d.createRange();
      range.selectNodeContents(pre);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch (err) { return false; }
  }

  function copyReplyText(pre, label, btn, opts) {
    if (!pre || typeof pre.textContent !== "string" || !pre.textContent) {
      try { notify("没有可复制的模板", "warn"); } catch (err) {}
      return Promise.resolve(false);
    }
    var options = opts || {};
    var key = typeof options.key === "string" ? options.key : "";
    var slot = options.slot;
    var statusEl = options.statusEl || null;
    var text = pre.textContent;
    var timer = typeof win.setTimeout === "function" ? win.setTimeout : (typeof setTimeout === "function" ? setTimeout : null);
    var cancel = typeof win.clearTimeout === "function" ? win.clearTimeout : (typeof clearTimeout === "function" ? clearTimeout : null);
    function settleSuccess() {
      dock.deskManualCopy = null;
      dock.deskCopied = { key: key, slot: slot, until: Date.now() + 1600 };
      if (btn) btn.textContent = "已复制";
      if (statusEl) statusEl.textContent = "";
      try { notify(typeof label === "string" && label ? label : "已复制，请粘贴回项目负责人会话", "ok"); } catch (err) {}
      if (timer) {
        if (dock.deskCopyTimer && cancel) { try { cancel(dock.deskCopyTimer); } catch (err) {} }
        dock.deskCopyTimer = timer(function () {
          dock.deskCopyTimer = null;
          var c = dock.deskCopied;
          if (c && c.key === key && c.slot === slot) {
            dock.deskCopied = null;
            try { render(); } catch (err) {}
          }
        }, 1600);
      }
      return true;
    }
    function settleManual() {
      dock.deskCopied = null;
      var selected = deskSelectPre(pre);
      var msg = selected ? "请手动复制（已选中，Ctrl/⌘+C）" : "请手动复制（Ctrl/⌘+C）";
      dock.deskManualCopy = { key: key, slot: slot, text: msg };
      if (statusEl) statusEl.textContent = msg;
      try { notify(selected ? "请手动复制（已选中）" : "请手动复制（请先选中模板文本）", "warn"); } catch (err) {}
      var newPre = null;
      var newStatus = null;
      try {
        var d = pre.ownerDocument;
        if (key && slot !== undefined && d && typeof d.querySelector === "function") {
          newPre = d.querySelector('.ac-desk-card[data-desk-key="' + key + '"] .ac-desk-reply[data-desk-reply-slot="' + slot + '"]');
          newStatus = d.querySelector('.ac-desk-card[data-desk-key="' + key + '"] .ac-desk-copy-status[data-desk-reply-slot="' + slot + '"]');
        }
      } catch (err) { newPre = null; newStatus = null; }
      if (!newPre) newPre = pre;
      selected = deskSelectPre(newPre);
      var finalMsg = selected ? "请手动复制（已选中，Ctrl/⌘+C）" : "请手动复制（Ctrl/⌘+C）";
      var m = dock.deskManualCopy;
      if (m && m.key === key && m.slot === slot) m.text = finalMsg;
      if (newStatus) newStatus.textContent = finalMsg;
      return false;
    }
    function attemptFallback() {
      var ok = false;
      try { ok = typeof fallbackCopy === "function" && fallbackCopy(text) === true; } catch (err) { ok = false; }
      return ok ? settleSuccess() : settleManual();
    }
    try {
      var clip = win.navigator && win.navigator.clipboard;
      if (clip && typeof clip.writeText === "function") {
        var p;
        try { p = clip.writeText(text); } catch (err) { p = Promise.reject(err); }
        return Promise.resolve(p).then(function () { return settleSuccess(); }, function () { return attemptFallback(); });
      }
    } catch (err) {}
    return Promise.resolve(attemptFallback());
  }

  function deskPatchLocalAck(item, result) {
    try {
      var list = dock.list;
      if (!list) return;
      var dutyItems = list.duty && Array.isArray(list.duty.items) ? list.duty.items : [];
      for (var i = 0; i < dutyItems.length; i += 1) {
        var d = dutyItems[i];
        if (!d || d.kind !== "p0.unacked" || d.campaignId !== item.campaignId) continue;
        var payload = d.payload || {};
        if (payload.reportId !== item.reportId) continue;
        d.state = "acked";
        d.ackedAt = new Date().toISOString();
      }
    } catch (err) {}
  }

  function deskAckFailure(item, status, code, message) {
    dock.deskAckBusyKey = null;
    var msg = message !== undefined && message !== null && String(message) ? String(message) : "确认失败";
    var codeText = code !== undefined && code !== null ? String(code) : "";
    var gone = status === 409 || status === 422 || /report_not_ackable|superseded/i.test(msg + " " + codeText);
    var text = gone ? "该汇报已失效或不可确认，已刷新案头；请稍后重试。" : ("确认失败：" + msg);
    if (!dock.deskAckErrors) dock.deskAckErrors = Object.create(null);
    dock.deskAckErrors[item.key] = text;
    try { if (typeof releaseFocus === "function") releaseFocus(); } catch (err) {}
    try { notify(gone ? "该汇报已失效/不可确认，请刷新" : ("确认失败：" + msg), gone ? "warn" : "bad"); } catch (err) {}
    try { if (typeof loadState === "function") loadState({ quiet: true }); } catch (err) {}
    deskRefreshAttention(true);
    try { render(); } catch (err) {}
  }

  function ackDeskReport(item) {
    if (!item || typeof item !== "object") return Promise.resolve(false);
    var key = item.key;
    var cid = item.campaignId;
    var rid = item.reportId || item.itemId;
    if (!key || !cid || !rid) return Promise.resolve(false);
    if (dock.deskAckBusyKey === key) return Promise.resolve(false);
    try {
      if (typeof PM.canAckReport !== "function" || PM.canAckReport(item) !== true) {
        notify("该汇报不可从案头确认，请刷新后重试。", "warn");
        return Promise.resolve(false);
      }
    } catch (err) { return Promise.resolve(false); }
    if (dock.deskAckErrors) delete dock.deskAckErrors[key];
    dock.deskAckBusyKey = key;
    render();
    return api("/api/reports/ack", { method: "POST", body: { campaignId: cid, reportId: rid } }).then(function (result) {
      if (result && result.ok === false) {
        deskAckFailure(item, result.code === "report_not_ackable" ? 409 : 0, result.code, result.error || result.message || "确认失败");
        return result;
      }
      dock.deskAckBusyKey = null;
      var already = !!(result && (result.alreadyAcked === true || result.duplicate === true || result.already === true));
      if (!dock.deskAckedKeys) dock.deskAckedKeys = Object.create(null);
      dock.deskAckedKeys[key] = true;
      try { if (typeof applyReportAck === "function") applyReportAck(cid, rid, result || {}); } catch (err) {}
      deskPatchLocalAck(item, result || {});
      try { if (typeof releaseFocus === "function") releaseFocus(); } catch (err) {}
      try {
        notify(already ? "该汇报此前已确认（回执已记录）" : "已确认已读，已记录回执；确认不会自动解除任务收口。", "ok");
      } catch (err) {}
      var p = Promise.resolve();
      try {
        if (typeof loadState === "function") p = Promise.resolve(loadState({ quiet: true })).catch(function () {});
      } catch (err) {}
      var q = deskRefreshAttention(true);
      return Promise.all([p, Promise.resolve(q).catch(function () {})]).then(function () { return result; });
    }, function (error) {
      var status = error && typeof error.status === "number" ? error.status : 0;
      var code = error && error.payload && error.payload.code;
      var message = error && error.message ? String(error.message) : "确认失败";
      deskAckFailure(item, status, code, message);
      return false;
    });
  }

  // ===== 0044 S1：项目工作台（默认首页） =====
  // 唯一数据源是 /api/state.workbench（服务端 lib/work-projection.js 纯投影）。
  // 面板只做展示与同源跳转，不推断业务结论、不伪造 0 业务指标。
  function workbenchCss() {
    return [
      ".ac-wb{display:flex;flex-direction:column;gap:14px}",
      ".ac-wb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}",
      ".ac-wb-head-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
      ".ac-wb-title{font-size:20px;font-weight:650;letter-spacing:-.01em;margin:0}",
      ".ac-wb-summary{font-size:13px;line-height:1.5;color:var(--ac-text-2);margin-top:4px;overflow-wrap:anywhere}",
      ".ac-wb-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;align-items:stretch;min-width:0}",
      "@media (max-width:980px){.ac-wb-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}",
      "@media (max-width:640px){.ac-wb-grid{grid-template-columns:minmax(0,1fr)}}",
      "@container acpanel (max-width:1040px){.ac-wb-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}",
      "@container acpanel (max-width:720px){.ac-wb-grid{grid-template-columns:minmax(0,1fr)}}",
      ".ac-wb-project-card{border:1px solid var(--ac-border);border-radius:14px;background:var(--ac-surface);box-shadow:0 1px 2px rgba(0,0,0,.035);padding:14px;display:flex;flex-direction:column;gap:9px;min-width:0;cursor:pointer;overflow-wrap:anywhere;transition:border-color .15s,box-shadow .15s}",
      ".ac-wb-project-card:hover,.ac-wb-project-card:focus-visible{border-color:var(--ac-accent);box-shadow:0 3px 14px rgba(0,0,0,.08);outline:none}",
      ".ac-wb-project-card:focus{outline:2px solid var(--ac-accent);outline-offset:2px}",
      ".ac-wb-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0}",
      ".ac-wb-card-name{font-size:16px;font-weight:650;margin:0;min-width:0;overflow-wrap:anywhere}",
      ".ac-wb-card-owner{font-size:12px;color:var(--ac-text-2);min-width:0;overflow-wrap:anywhere}",
      ".ac-wb-card-north{padding:8px 10px;border:1px solid rgba(0,113,227,.22);border-radius:10px;background:rgba(0,113,227,.045);min-width:0;display:flex;flex-direction:column;gap:2px}",
      ".ac-wb-card-kicker{font-size:12px;font-weight:650;color:var(--ac-text-3);letter-spacing:.04em}",
      ".ac-wb-card-north-label{font-size:12px;color:var(--ac-text-2);font-weight:600;overflow-wrap:anywhere}",
      ".ac-wb-card-north-value{font-size:22px;line-height:1.2;font-weight:680;letter-spacing:-.01em;overflow-wrap:anywhere}",
      ".ac-wb-card-unit{font-size:12px;font-weight:500;color:var(--ac-text-3);margin-left:4px}",
      ".ac-wb-card-north-meta{font-size:12px;color:var(--ac-text-3);line-height:1.4;overflow-wrap:anywhere}",
      ".ac-wb-card-north-item{min-width:0}.ac-wb-card-north-item+.ac-wb-card-north-item{padding-top:6px;border-top:1px solid rgba(0,113,227,.14)}",
      ".ac-wb-card-goal{font-size:12px;line-height:1.5;color:var(--ac-text-2);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ac-wb-card-block{display:flex;flex-direction:column;gap:3px;min-width:0;padding-top:7px;border-top:1px dashed var(--ac-border)}.ac-wb-card-empty{font-size:12px;line-height:1.4;color:var(--ac-text-3)}",
      ".ac-wb-card-funnel{display:flex;flex-wrap:wrap;gap:3px 9px;min-width:0;font-size:12px;line-height:1.5;color:var(--ac-text-2)}.ac-wb-card-funnel-item{min-width:0;overflow-wrap:anywhere}.ac-wb-card-metric-list{display:flex;flex-wrap:wrap;gap:3px 9px;min-width:0;font-size:12px;line-height:1.5;color:var(--ac-text-2)}.ac-wb-card-metric-item{min-width:0;overflow-wrap:anywhere}.ac-wb-card-funnel-item b,.ac-wb-card-metric-item b{font-weight:650;color:var(--ac-text-1)}",
      ".ac-wb-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:auto}",
      ".ac-wb-card-open{font-size:12px;font-weight:600;color:var(--ac-accent)}",
      ".ac-wb-card-delete{flex:0 0 auto;color:var(--ac-text-2)}",
      ".ac-wb-card-delete:hover:not(:disabled){color:var(--ac-danger,#c0392b);border-color:var(--ac-danger,#c0392b)}",
      ".ac-wb-hide-confirm{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px dashed var(--ac-border-strong,#b9b9c0);border-radius:10px;background:var(--ac-surface-muted,#f6f6f7);cursor:default;min-width:0}",
      ".ac-wb-hide-confirm-title{font-size:13px;font-weight:650;color:var(--ac-text-1);overflow-wrap:anywhere}",
      ".ac-wb-hide-confirm-text{font-size:12px;line-height:1.6;color:var(--ac-text-2);overflow-wrap:anywhere}",
      ".ac-wb-hide-confirm-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".ac-wb-hidden{margin-top:2px;padding-top:10px;border-top:1px solid var(--ac-border);min-width:0}",
      ".ac-wb-hidden-summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--ac-text-2);user-select:none;overflow-wrap:anywhere}",
      ".ac-wb-hidden-summary:focus-visible{outline:2px solid var(--ac-accent);outline-offset:2px}",
      ".ac-wb-hidden-body{display:flex;flex-direction:column;gap:6px;margin-top:8px;min-width:0}",
      ".ac-wb-hidden-empty{font-size:12px;color:var(--ac-text-3)}",
      ".ac-wb-hidden-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--ac-border);border-radius:8px;background:var(--ac-surface-subtle,#fafafa);min-width:0}",
      ".ac-wb-hidden-info{display:flex;flex-direction:column;gap:2px;flex:1 1 200px;min-width:0}",
      ".ac-wb-hidden-name{font-size:13px;font-weight:600;color:var(--ac-text-1);overflow-wrap:anywhere}",
      ".ac-wb-hidden-meta{font-size:12px;line-height:1.5;color:var(--ac-text-3);overflow-wrap:anywhere}",
      ".ac-wb-pager{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:10px;padding:2px 0;font-size:12px;color:var(--ac-text-2)}",
      ".ac-wb-pager-info{white-space:nowrap;font-variant-numeric:tabular-nums}",
      ".ac-wb-detail{display:flex;flex-direction:column;gap:12px;min-width:0}",
      ".ac-wb-detail-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}",
      ".ac-wb-crumb{font-size:12px;color:var(--ac-text-3)}",
      ".ac-wb-detail-title{margin:0;font-size:22px;line-height:1.25}",
      ".ac-wb-owner-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}",
      ".ac-wb-owner-manage{min-width:0;display:flex;flex-direction:column;gap:8px}",
      ".ac-wb-owner-manage-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}",
      ".ac-wb-owner-manage-note{font-size:12px;line-height:1.5;color:var(--ac-text-3);overflow-wrap:anywhere}",
      ".ac-wb-project-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}",
      ".ac-wb-meta{display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--ac-text-3);margin-top:4px}",
      ".ac-wb-stage{display:inline-flex;align-items:center;font-size:12px;padding:1px 9px;border-radius:999px;background:var(--ac-surface-muted,#f4f4f5);color:var(--ac-text-2);white-space:nowrap}",
      ".ac-wb-kicker{font-size:12px;font-weight:650;color:var(--ac-text-3);letter-spacing:.05em;margin:0 0 5px}",
      ".ac-wb-north{padding:13px 15px;border:1px solid rgba(0,113,227,.22);border-radius:12px;background:rgba(0,113,227,.045)}",
      ".ac-wb-north-label{font-size:12px;color:var(--ac-text-2);font-weight:600}",
      ".ac-wb-north-value{font-size:30px;line-height:1.2;font-weight:680;letter-spacing:-.02em;margin:4px 0 2px;word-break:break-word}",
      ".ac-wb-north-unit{font-size:13px;font-weight:500;color:var(--ac-text-3);margin-left:5px}",
      ".ac-wb-north-meta{font-size:12px;color:var(--ac-text-3);line-height:1.5;word-break:break-all}",
      ".ac-wb-north-item{min-width:0}.ac-wb-north-item+.ac-wb-north-item{margin-top:12px;padding-top:10px;border-top:1px solid rgba(0,113,227,.14)}",
      ".ac-wb-funnel{display:flex;align-items:stretch;gap:6px;flex-wrap:wrap}",
      ".ac-wb-funnel-stage{flex:1 1 110px;min-width:0;padding:8px 10px;border:1px solid var(--ac-border);border-radius:10px;background:var(--ac-surface-subtle,#fafafa)}",
      ".ac-wb-funnel-label{font-size:12px;color:var(--ac-text-2);overflow-wrap:anywhere}",
      ".ac-wb-funnel-value{font-size:19px;font-weight:650;line-height:1.35}",
      ".ac-wb-funnel-unit{font-size:12px;font-weight:500;color:var(--ac-text-3);margin-left:3px}",
      ".ac-wb-funnel-meta{font-size:12px;color:var(--ac-text-3);line-height:1.45;word-break:break-all}",
      ".ac-wb-funnel-arrow{align-self:center;color:var(--ac-text-3);font-size:14px}",
      ".ac-wb-result{padding:14px 15px;border:1px solid rgba(52,199,89,.35);border-radius:12px;background:rgba(52,199,89,.055)}",
      ".ac-wb-result-title{font-size:15px;font-weight:650;margin:0 0 6px}",
      ".ac-wb-result-line{font-size:12px;line-height:1.55;color:var(--ac-text-2);margin-top:4px;overflow-wrap:anywhere}",
      ".ac-wb-result-list{margin:4px 0 0;padding-left:17px;font-size:12px;line-height:1.55}",
      ".ac-wb-details{margin-top:2px;border-top:1px solid var(--ac-border);padding-top:12px}",
      ".ac-wb-details>summary{cursor:pointer;font-size:12px;color:var(--ac-text-2);font-weight:600;user-select:none}",
      ".ac-wb-details-body{display:flex;flex-direction:column;gap:12px;margin-top:12px}",
      ".ac-wb-goal{font-size:13px;line-height:1.6;padding:10px 12px;border-radius:10px;background:var(--ac-surface-subtle,#fafafa);border:1px solid var(--ac-border)}",
      ".ac-wb-goal-label{font-size:12px;font-weight:600;color:var(--ac-text-3);letter-spacing:.04em;margin-right:6px}",
      ".ac-wb-goal-done{display:block;margin-top:4px;color:var(--ac-text-2);font-size:12px}",
      ".ac-wb-section-title{font-size:12px;font-weight:650;color:var(--ac-text-2);letter-spacing:.02em;margin:0 0 6px}",
      ".ac-wb-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}",
      ".ac-wb-metric{border:1px solid var(--ac-border);border-radius:10px;padding:9px 11px;background:var(--ac-surface-subtle,#fafafa)}",
      ".ac-wb-metric-label{font-size:12px;color:var(--ac-text-2)}",
      ".ac-wb-metric-value{font-size:20px;font-weight:650;letter-spacing:-.01em;margin:2px 0;word-break:break-word}",
      ".ac-wb-metric-unit{font-size:12px;font-weight:500;color:var(--ac-text-3);margin-left:3px}",
      ".ac-wb-metric-meta{font-size:12px;color:var(--ac-text-3);word-break:break-all}",
      ".ac-wb-warn{border:1px solid rgba(217,119,6,.28);background:rgba(255,159,10,.08);border-radius:10px;padding:10px 12px}",
      ".ac-wb-warn-row{font-size:12px;line-height:1.55;color:#6b3d00;padding:2px 0}",
      ".ac-wb-cols{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:14px}",
      "@media (max-width:880px){.ac-wb-cols{grid-template-columns:1fr}}",
      ".ac-wb-card{border:1px solid var(--ac-border);border-radius:10px;padding:10px 12px;background:var(--ac-surface);margin-bottom:8px}",
      ".ac-wb-card:last-child{margin-bottom:0}",
      ".ac-wb-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".ac-wb-card-title{font-size:13px;font-weight:600;min-width:0;overflow-wrap:anywhere}",
      ".ac-wb-chip{display:inline-flex;align-items:center;font-size:12px;padding:1px 8px;border-radius:999px;background:var(--ac-surface-muted,#f4f4f5);color:var(--ac-text-2);white-space:nowrap}",
      ".ac-wb-chip.is-warn{background:rgba(255,159,10,.14);color:#8a5300}",
      ".ac-wb-chip.is-blocked{background:rgba(255,69,58,.10);color:#b00010}",
      ".ac-wb-chip.is-ok{background:rgba(52,199,89,.12);color:#1a7f37}",
      ".ac-wb-card-meta{display:flex;flex-wrap:wrap;gap:8px;font-size:12px;color:var(--ac-text-3);margin-top:4px}",
      ".ac-wb-gaps{margin:5px 0 0;padding-left:16px;font-size:12px;line-height:1.55;color:#8a5300}",
      ".ac-wb-closeout{border:1px solid rgba(0,113,227,.18);border-radius:8px;padding:6px 8px;margin-top:6px;background:rgba(0,113,227,.035);font-size:12px;line-height:1.5;color:var(--ac-text-2);overflow-wrap:anywhere}",
      ".ac-wb-closeout-title{font-weight:600;color:var(--ac-text-1)}",
      ".ac-wb-next{font-size:12px;line-height:1.55;margin-top:6px;color:var(--ac-text-2)}",
      ".ac-wb-link{color:var(--ac-accent);text-decoration:none;font-size:12px}",
      ".ac-wb-link:hover{text-decoration:underline}",
      ".ac-wb-empty-line{font-size:12px;color:var(--ac-text-3);padding:4px 0}",
      ".ac-wb-evidence{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:5px}",
      ".ac-wb-evidence li{font-size:12px;line-height:1.5;padding:6px 8px;border:1px solid var(--ac-border);border-radius:8px;background:var(--ac-surface-subtle,#fafafa);overflow-wrap:anywhere}",
      ".ac-wb-evidence-kind{font-size:12px;font-weight:600;color:var(--ac-text-3);margin-right:6px;text-transform:uppercase;letter-spacing:.04em}",
      ".ac-wb-evidence-at{float:right;font-size:12px;color:var(--ac-text-3);margin-left:8px}",
      ".ac-wb-reports{margin-top:12px}",
      ".ac-wb-report{border:1px solid var(--ac-border);border-radius:8px;padding:7px 9px;margin-bottom:6px;background:var(--ac-surface-subtle,#fafafa)}",
      ".ac-wb-report-meta{font-size:12px;color:var(--ac-text-3);display:flex;flex-wrap:wrap;gap:8px}",
      ".ac-wb-report-text{font-size:12px;line-height:1.55;color:var(--ac-text-2);margin-top:3px;overflow-wrap:anywhere}",
      ".ac-wb-team{border:1px solid var(--ac-border);border-radius:10px;padding:8px 10px;margin-bottom:6px}",
      ".ac-wb-team-name{font-size:13px;font-weight:600}",
      ".ac-wb-team-meta{font-size:12px;color:var(--ac-text-3);margin-top:2px;display:flex;flex-wrap:wrap;gap:8px}",
      ".ac-wb-team-charter{font-size:12px;line-height:1.5;color:var(--ac-text-2);margin-top:4px;overflow-wrap:anywhere}",
      ".ac-wb-parallel{display:flex;flex-direction:column;gap:7px;padding:11px 13px;border:1px solid var(--ac-border);border-radius:12px;background:var(--ac-surface-subtle,#fafafa);min-width:0}",
      ".ac-wb-parallel-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}",
      ".ac-wb-parallel-title{font-size:13px;font-weight:650;color:var(--ac-text-1)}",
      ".ac-wb-parallel-text{font-size:12px;line-height:1.55;color:var(--ac-text-2);overflow-wrap:anywhere}",
      ".ac-wb-parallel-note{font-size:12px;line-height:1.5;color:var(--ac-text-3);overflow-wrap:anywhere}",
      ".ac-wb-parallel-form{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".ac-wb-parallel-input{width:104px;flex:0 0 auto}"
    ].join("");
  }

  function wbLinkDom(hash, label) {
    var link = h("a", "ac-wb-link", label);
    link.setAttribute("href", hash);
    link.addEventListener("click", function (ev) {
      if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
      navigate(hash);
    });
    return link;
  }

  function wbStateTone(state) {
    if (state === "blocked") return " ac-wb-chip is-blocked";
    if (state === "delivered") return " ac-wb-chip is-warn";
    if (state === "verified" || state === "accepted") return " ac-wb-chip is-ok";
    return " ac-wb-chip";
  }

  function wbCloseoutDom(closeout) {
    if (!closeout || typeof closeout !== "object") return null;
    var phase = String(closeout.phase || "");
    var reasonLabels = {
      final_report_received: "已收到终局报告",
      final_report_received_but_members_running: "已收到报告，成员仍在运行",
      lead_pending_input: "Leader 仍有待处理输入",
      leader_turn_running: "Leader 回合仍在运行",
      lead_turn_running: "Leader 回合仍在运行",
      watch_timeout: "等待总超时",
      follow_up_wait_timeout: "追等超时",
      follow_up_limit: "追等轮次达上限",
      turn_follow_up_limit: "Leader 回合追问达上限",
      final_report_missing: "未收到合格终局报告",
      runtime_restarted: "宿主重启时交办尚未收口",
      prompt_failed: "交办 prompt 未送达 Leader",
      watch_failed: "收取交办结果失败",
      team_governance_violation: "团队治理违规",
      completed: "Leader 回合正常结束",
    };
    var label = phase;
    if (phase === "reported_waiting_closeout") label = "已报待收口（交办仍进行中）";
    else if (phase === "waiting_final_report") label = "等待终局报告（交办仍进行中）";
    else if (phase === "waiting_follow_up") label = "等待终局报告 · 追等（交办仍进行中）";
    else if (phase === "settled") label = "交办已收口" + (closeout.settledState ? "（" + closeout.settledState + "）" : "");
    var box = h("div", "ac-wb-closeout");
    box.setAttribute("data-field", "work-closeout");
    box.setAttribute("data-closeout-phase", phase);
    box.appendChild(h("div", "ac-wb-closeout-title", "收口：" + (label || "未知")));
    var parts = [];
    if (closeout.reason) {
      var reasonLabel = reasonLabels[closeout.reason] ? reasonLabels[closeout.reason] + "（" + closeout.reason + "）" : closeout.reason;
      parts.push((phase === "settled" ? "收口原因 " : "等待原因 ") + reasonLabel);
    }
    if (closeout.rounds !== null && closeout.rounds !== undefined) {
      parts.push("追等轮次 " + closeout.rounds + "/" + (closeout.maxRounds !== null && closeout.maxRounds !== undefined ? closeout.maxRounds : "?"));
    }
    if (closeout.waitDeadlineAt) parts.push("截止 " + closeout.waitDeadlineAt);
    if (closeout.reportId) parts.push("终局报告 " + closeout.reportId);
    if (closeout.reportEvidenceCount) parts.push("报告证据 " + closeout.reportEvidenceCount + " 条");
    if (closeout.followUpSkippedReason) parts.push("已跳过 Leader 追问（" + closeout.followUpSkippedReason + "）");
    if (closeout.settledAt) parts.push("收口时间 " + closeout.settledAt);
    if (closeout.receipt) {
      var receipt = closeout.receipt;
      var state = String(receipt.deliveryState || "");
      var receiptLabel = state === "delivered" ? "已送达 sponsor"
        : state === "suppressed" ? "已抑制（未送达）"
          : state === "failed" ? "未送达"
            : state === "pending" ? "待投递" : (state || "状态未知");
      var receiptParts = [receiptLabel];
      if (receipt.attempts) receiptParts.push("尝试 " + receipt.attempts + " 次");
      if (receipt.error) receiptParts.push(receipt.error);
      parts.push("终态回执 " + receiptParts.join("，"));
      box.setAttribute("data-receipt-state", state);
    } else if (phase === "settled") {
      parts.push("尚无终态回执记录");
    }
    if (parts.length) box.appendChild(h("div", "ac-wb-closeout-meta", parts.join(" · ")));
    return box;
  }

  function wbWorkCardDom(card) {
    var wrap = h("div", "ac-wb-card");
    wrap.setAttribute("data-field", "work-card");
    wrap.setAttribute("data-work-state", card.state);
    wrap.setAttribute("data-work-source", card.source);
    var head = h("div", "ac-wb-card-head");
    head.appendChild(h("span", wbStateTone(card.state).slice(1), card.stateLabel));
    head.appendChild(h("span", "ac-wb-card-title", card.goal));
    wrap.appendChild(head);
    var meta = h("div", "ac-wb-card-meta");
    meta.appendChild(h("span", null, card.sourceLabel));
    meta.appendChild(h("span", null, "负责人：" + card.owner.name + (card.owner.state && card.owner.state !== "unknown" ? "（" + card.owner.state + "）" : "")));
    wrap.appendChild(meta);
    var closeoutDom = wbCloseoutDom(card.closeout);
    if (closeoutDom) wrap.appendChild(closeoutDom);
    if (card.doneWhen) wrap.appendChild(h("div", "ac-wb-card-goal", "完成标准：" + card.doneWhen));
    if (card.gaps.length) {
      var gaps = h("ul", "ac-wb-gaps");
      card.gaps.slice(0, 3).forEach(function (gap) { gaps.appendChild(h("li", null, gap)); });
      wrap.appendChild(gaps);
    }
    if (card.evidence.length) wrap.appendChild(wbEvidenceList(card.evidence.slice(0, 3), ""));
    var next = card.nextAction;
    if (next && next.text) {
      var nextLine = h("div", "ac-wb-next", "下一动作（" + next.owner + "）：" + next.text);
      wrap.appendChild(nextLine);
    }
    if (card.source === "campaign" && card.taskId && typeof routeHashForTask === "function") {
      var hash = routeHashForTask(card.taskId, "overview");
      if (hash) wrap.appendChild(wbLinkDom(hash, "查看任务详情 →"));
    }
    if (card.sessionId && typeof jumpToSession === "function") {
      wrap.appendChild(btn("打开原生会话 →", "ac-btn-sm", function () { jumpToSession(card.sessionId); }));
    }
    return wrap;
  }

  function wbEvidenceList(items, emptyText) {
    if (!items || !items.length) return h("div", "ac-wb-empty-line", emptyText);
    var list = h("ul", "ac-wb-evidence");
    items.forEach(function (item) {
      var li = h("li");
      if (item.asOf) li.appendChild(h("span", "ac-wb-evidence-at", item.asOf));
      li.appendChild(h("span", "ac-wb-evidence-kind", item.kind));
      if (item.title) {
        li.appendChild(h("div", null, item.title));
      }
      li.appendChild(h("div", null, item.ref));
      list.appendChild(li);
    });
    return list;
  }

  function wbMetricMeta(metric) {
    return [metric.asOf ? "截至 " + metric.asOf : "未标时间", metric.evidence ? "证据：" + metric.evidence : "无证据指针"].join(" · ");
  }

  function wbNorthStarDom(project) {
    var box = h("div", "ac-wb-north");
    box.setAttribute("data-field", "northstar");
    box.appendChild(h("div", "ac-wb-kicker", "主目标进度（北极星 northStars）"));
    var stars = Array.isArray(project.northStars) && project.northStars.length
      ? project.northStars
      : (project.northStar ? [project.northStar] : []);
    if (!stars.length) {
      box.appendChild(h("div", "ac-wb-empty-line", "尚未上报主目标进度指标。"));
      return box;
    }
    stars.forEach(function (star, index) {
      var item = h("div", "ac-wb-north-item");
      item.setAttribute("data-northstar-index", String(index));
      item.appendChild(h("div", "ac-wb-north-label", star.label));
      var value = h("div", "ac-wb-north-value", star.value === null || star.value === undefined ? "未上报数值" : String(star.value));
      if (star.unit) value.appendChild(h("span", "ac-wb-north-unit", star.unit));
      item.appendChild(value);
      var meta = [star.asOf ? "截至 " + star.asOf : "未标时间", star.evidence ? "证据：" + star.evidence : "无证据指针"].join(" · ");
      item.appendChild(h("div", "ac-wb-north-meta", meta));
      box.appendChild(item);
    });
    return box;
  }

  function wbOutcomeMetricsDom(project) {
    var wrap = h("div");
    wrap.setAttribute("data-field", "outcome-metrics");
    wrap.appendChild(h("div", "ac-wb-section-title", "关键指标（过程指标，非完成判据）"));
    if (!project.outcomeMetrics.length) {
      wrap.appendChild(h("div", "ac-wb-empty-line", "尚未上报关键指标。"));
      return wrap;
    }
    var grid = h("div", "ac-wb-metrics");
    project.outcomeMetrics.forEach(function (metric) {
      var box = h("div", "ac-wb-metric");
      box.appendChild(h("div", "ac-wb-metric-label", metric.label));
      var value = h("div", "ac-wb-metric-value", metric.value === null ? "未上报" : String(metric.value));
      if (metric.unit) value.appendChild(h("span", "ac-wb-metric-unit", metric.unit));
      box.appendChild(value);
      box.appendChild(h("div", "ac-wb-metric-meta", wbMetricMeta(metric)));
      grid.appendChild(box);
    });
    wrap.appendChild(grid);
    return wrap;
  }

  function wbFunnelDom(project) {
    var wrap = h("div");
    wrap.setAttribute("data-field", "funnel");
    var funnel = project.funnel;
    wrap.appendChild(h("div", "ac-wb-section-title", funnel && funnel.title ? funnel.title : "漏斗"));
    if (!funnel) {
      wrap.appendChild(h("div", "ac-wb-empty-line", "尚未上报漏斗。"));
      return wrap;
    }
    var topMeta = [funnel.asOf ? "截至 " + funnel.asOf : "", funnel.evidence ? "证据：" + funnel.evidence : ""].filter(Boolean);
    if (topMeta.length) wrap.appendChild(h("div", "ac-wb-metric-meta", topMeta.join(" · ")));
    var line = h("div", "ac-wb-funnel");
    funnel.stages.forEach(function (stage, index) {
      if (index) line.appendChild(h("span", "ac-wb-funnel-arrow", "→"));
      var box = h("div", "ac-wb-funnel-stage");
      box.setAttribute("data-funnel-stage", stage.key || stage.label);
      box.appendChild(h("div", "ac-wb-funnel-label", stage.label));
      var value = h("div", "ac-wb-funnel-value", stage.value === null || stage.value === undefined ? "未上报" : String(stage.value));
      if (stage.unit) value.appendChild(h("span", "ac-wb-funnel-unit", stage.unit));
      box.appendChild(value);
      var meta = [stage.asOf ? "截至 " + stage.asOf : "", stage.evidence ? "证据：" + stage.evidence : ""].filter(Boolean);
      if (meta.length) box.appendChild(h("div", "ac-wb-funnel-meta", meta.join(" · ")));
      line.appendChild(box);
    });
    wrap.appendChild(line);
    return wrap;
  }

  function wbHumanDecisionsDom(project) {
    if (!project.humanDecisions.length) return null;
    var decisions = h("div", "ac-wb-warn");
    decisions.setAttribute("data-field", "human-decisions");
    decisions.appendChild(h("div", "ac-wb-section-title", "待真人决定"));
    project.humanDecisions.forEach(function (item) {
      var row = h("div", "ac-wb-warn-row");
      row.appendChild(h("span", null, item.text + " "));
      if (item.taskId && typeof routeHashForTask === "function") {
        var hash = routeHashForTask(item.taskId, "overview");
        if (hash) row.appendChild(wbLinkDom(hash, "查看 →"));
      }
      decisions.appendChild(row);
    });
    return decisions;
  }

  function wbFinalResultDom(project) {
    var result = project.finalResult;
    if (!result) return null;
    var box = h("div", "ac-wb-result");
    box.setAttribute("data-field", "final-result");
    box.appendChild(h("div", "ac-wb-result-title", "项目结果 / 阶段结果"));
    if (result.summary) box.appendChild(h("div", "ac-wb-result-line", result.summary));
    var reached = result.goalReached === true ? "已达成" : (result.goalReached === false ? "未达成" : "未记录（不由 agent 推断）");
    box.appendChild(h("div", "ac-wb-result-line", "目标：" + reached));
    if (result.outcomeMetrics.length) {
      box.appendChild(h("div", "ac-wb-section-title", "关键结果"));
      var metricsList = h("ul", "ac-wb-result-list");
      result.outcomeMetrics.forEach(function (metric) {
        metricsList.appendChild(h("li", null, metric.label + "：" + (metric.value === null ? "未上报" : String(metric.value)) + (metric.unit ? " " + metric.unit : "") + (metric.asOf ? "（截至 " + metric.asOf + "）" : "")));
      });
      box.appendChild(metricsList);
    } else {
      box.appendChild(h("div", "ac-wb-result-line", "关键结果：未上报。"));
    }
    box.appendChild(h("div", "ac-wb-section-title", "关键证据"));
    if (result.evidence.length) box.appendChild(wbEvidenceList(result.evidence, ""));
    else box.appendChild(h("div", "ac-wb-empty-line", "未上报关键证据。"));
    box.appendChild(h("div", "ac-wb-result-line", "残留风险：" + (result.residualRisks.length ? "" : "未上报")));
    if (result.residualRisks.length) {
      var risks = h("ul", "ac-wb-result-list");
      result.residualRisks.forEach(function (risk) { risks.appendChild(h("li", null, risk)); });
      box.appendChild(risks);
    }
    if (result.acceptedBy) {
      box.appendChild(h("div", "ac-wb-result-line", "真人最终接受：" + result.acceptedBy + (result.acceptedAt ? " · " + result.acceptedAt : "")));
    }
    if (result.nextAction && result.nextAction.text) {
      box.appendChild(h("div", "ac-wb-result-line", "下一动作（" + result.nextAction.owner + "）：" + result.nextAction.text));
    }
    return box;
  }

  function wbOpenProject(id) {
    if (!id) return;
    var pid = String(id);
    dock.workbenchProjectId = pid;
    dock.workbenchOwnerManageOpen = false;
    dock.workbenchDeleteConfirmId = null;
    dock.workbenchProjectError = null;
    if (dock.workbenchHiddenError && dock.workbenchHiddenError.scope === "hide") dock.workbenchHiddenError = null;
    dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
    var known = wbCurrentProject(pid);
    if (known && known.summary !== true) {
      // 兼容回退/旧服务端已给出完整项目：无需再请求轻量详情端点。
      render();
      return;
    }
    // 0045：点开项目才懒加载完整详情（首屏/列表只带 summary）。
    loadWorkbenchProject(pid, { quiet: false });
  }

  function wbBackToProjects() {
    // 取消在飞详情请求，避免返回列表后旧详情回填/覆盖。
    dock.seq.workbenchDetail += 1;
    dock.workbenchProjectLoading = false;
    dock.workbenchProjectLoadingId = null;
    dock.workbenchProjectError = null;
    dock.workbenchProjectId = null;
    dock.workbenchOwnerManageOpen = false;
    dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
    render();
  }

  function wbStopProjectActionEvent(ev) {
    if (!ev) return;
    if (typeof ev.stopPropagation === "function") ev.stopPropagation();
    if (typeof ev.preventDefault === "function") ev.preventDefault();
  }

  function wbHiddenProjectItems() {
    var raw = dock.list && dock.list.hiddenProjects;
    if (PM && typeof PM.hiddenProjectsView === "function") {
      var view = PM.hiddenProjectsView(raw || {});
      return view && Array.isArray(view.items) ? view.items : [];
    }
    var items = [];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      Object.keys(raw).forEach(function (id) {
        if (id.indexOf("project:") !== 0 || id.length <= 8) return;
        var entry = raw[id] && typeof raw[id] === "object" ? raw[id] : {};
        var ms = Date.parse(entry.hiddenAt || "");
        items.push({
          id: id,
          name: String(entry.name || id.slice(8)).slice(0, 160),
          hiddenAt: String(entry.hiddenAt || "").slice(0, 64),
          hiddenAtMs: isFinite(ms) ? ms : null,
          by: String(entry.by || "").slice(0, 80),
          note: String(entry.note || "").slice(0, 300)
        });
      });
      items.sort(function (a, b) {
        var at = a.hiddenAtMs === null ? -Infinity : a.hiddenAtMs;
        var bt = b.hiddenAtMs === null ? -Infinity : b.hiddenAtMs;
        if (at !== bt) return bt - at;
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
    }
    return items;
  }

  function wbClearHideConfirm() {
    if (dock.workbenchHiddenBusyId) return false;
    var id = dock.workbenchDeleteConfirmId;
    dock.workbenchDeleteConfirmId = null;
    if (dock.workbenchHiddenError && dock.workbenchHiddenError.scope === "hide") dock.workbenchHiddenError = null;
    if (id) dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-hide-trigger:" + id };
    return true;
  }

  function wbCancelProjectHide() {
    if (!wbClearHideConfirm()) return;
    render();
  }

  function wbProjectHideFailedText(result) {
    if (result && result.ok === true) return "";
    return String((result && (result.error || result.code)) || "服务端未确认项目卡片操作").slice(0, 300);
  }

  function wbProjectActionFollowupError(scope, id, result) {
    if (dock.quietError) {
      return { scope: scope, id: id, text: "操作已提交，但刷新项目总览失败：" + String(dock.quietError) + "；请稍后点「刷新」确认。" };
    }
    if (result && result.ledgerRecorded === false) {
      return { scope: scope, id: id, text: "操作已生效，但账本记录失败：" + String(result.ledgerError || "未知原因").slice(0, 200) + "；卡片状态不会因记账失败回滚。" };
    }
    return null;
  }

  function wbSubmitProjectHide(project) {
    if (!project || !project.id || dock.workbenchHiddenBusyId) return;
    var id = String(project.id);
    if (dock.workbenchDeleteConfirmId !== id) return;
    var name = typeof project.name === "string" ? project.name : String(project.name || "");
    dock.workbenchHiddenBusyId = id;
    dock.workbenchHiddenError = null;
    dock.workbenchHiddenNotice = null;
    render();
    api("/api/projects/hide", { body: { id: id, expectedName: name, hidden: true, confirm: true } }).then(function (result) {
      if (!result || result.ok !== true) {
        var failed = new Error(wbProjectHideFailedText(result));
        failed.payload = result;
        throw failed;
      }
      if (dock.destroyed || dock.workbenchHiddenBusyId !== id) return;
      dock.workbenchHiddenBusyId = null;
      dock.workbenchDeleteConfirmId = null;
      dock.workbenchHiddenNotice = result.changed === false
        ? "项目卡片「" + name + "」此前已删除；已重新读取工作台。"
        : "已删除项目卡片「" + name + "」：仅从工作台隐藏，可随时在「已删除项目」中恢复；工作文件、团队、任务与历史未删除。";
      dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
      return loadWorkbench({ quiet: true, fresh: true }).then(function () {
        if (dock.destroyed) return;
        var follow = wbProjectActionFollowupError("hide", id, result);
        if (follow) {
          dock.workbenchHiddenError = follow;
          dock.workbenchHiddenNotice = null;
          render();
        }
      });
    }).catch(function (error) {
      if (dock.destroyed || dock.workbenchHiddenBusyId !== id) return;
      dock.workbenchHiddenBusyId = null;
      dock.workbenchHiddenError = { scope: "hide", id: id, text: "删除项目卡片失败：" + errorMessage(error) };
      dock.workbenchHiddenNotice = null;
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: dock.workbenchDeleteConfirmId === id ? "wb-hide-confirm-ok" : "page-title" };
      render();
    });
  }

  function wbRestoreHiddenProject(item) {
    if (!item || !item.id || dock.workbenchHiddenBusyId) return;
    var id = String(item.id);
    var name = typeof item.name === "string" ? item.name : String(item.name || id);
    dock.workbenchHiddenBusyId = id;
    dock.workbenchHiddenError = null;
    dock.workbenchHiddenNotice = null;
    render();
    api("/api/projects/hide", { body: { id: id, hidden: false } }).then(function (result) {
      if (!result || result.ok !== true) {
        var failed = new Error(wbProjectHideFailedText(result));
        failed.payload = result;
        throw failed;
      }
      if (dock.destroyed || dock.workbenchHiddenBusyId !== id) return;
      dock.workbenchHiddenBusyId = null;
      dock.workbenchHiddenNotice = result.changed === false
        ? "项目卡片「" + name + "」已在工作台可见；已重新读取工作台。"
        : "已恢复项目卡片「" + name + "」，工作台重新显示该卡片。";
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-hidden-summary" };
      return loadWorkbench({ quiet: true, fresh: true }).then(function () {
        if (dock.destroyed) return;
        var follow = wbProjectActionFollowupError("restore", id, result);
        if (follow) {
          dock.workbenchHiddenError = follow;
          dock.workbenchHiddenNotice = null;
          render();
        }
      });
    }).catch(function (error) {
      if (dock.destroyed || dock.workbenchHiddenBusyId !== id) return;
      dock.workbenchHiddenBusyId = null;
      dock.workbenchHiddenError = { scope: "restore", id: id, text: "恢复项目卡片失败：" + errorMessage(error) };
      dock.workbenchHiddenNotice = null;
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-restore:" + id };
      render();
    });
  }

  function wbRenderHideConfirm(project) {
    var id = String(project.id);
    var busy = dock.workbenchHiddenBusyId === id;
    var dialog = h("div", "ac-wb-hide-confirm");
    dialog.setAttribute("data-field", "workbench-hide-confirm");
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-label", "确认删除项目卡片：" + project.name);
    dialog.addEventListener("click", function (ev) { wbStopProjectActionEvent(ev); });
    dialog.addEventListener("keydown", function (ev) {
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
    });
    dialog.appendChild(h("div", "ac-wb-hide-confirm-title", "删除项目卡片「" + project.name + "」？"));
    var text = "仅从项目总览隐藏这张卡片，可随时在「已删除项目」中恢复。不会删除工作文件、任务、团队、报告或历史，也不会停止正在运行的工作。";
    dialog.appendChild(h("div", "ac-wb-hide-confirm-text", text));
    var actions = h("div", "ac-wb-hide-confirm-actions");
    var cancel = btn("取消", "ac-btn-sm", function (ev) {
      wbStopProjectActionEvent(ev);
      wbCancelProjectHide();
    });
    cancel.setAttribute("data-field", "workbench-hide-cancel");
    cancel.disabled = busy;
    var ok = btn(busy ? "删除中…" : "确认删除项目", "ac-btn-danger ac-btn-sm", function (ev) {
      wbStopProjectActionEvent(ev);
      wbSubmitProjectHide(project);
    });
    ok.setAttribute("data-field", "workbench-hide-confirm-ok");
    ok.setAttribute("data-focus-key", "wb-hide-confirm-ok");
    ok.disabled = busy;
    actions.appendChild(cancel);
    actions.appendChild(ok);
    dialog.appendChild(actions);
    if (busy) dialog.setAttribute("aria-busy", "true");
    return dialog;
  }

  function wbRenderHiddenProjects() {
    var items = wbHiddenProjectItems();
    if (!items.length) return null;
    var details = h("details", "ac-wb-hidden");
    details.setAttribute("data-field", "workbench-hidden-list");
    if (dock.workbenchHiddenOpen === true) {
      details.open = true;
      details.setAttribute("open", "");
    }
    var summary = h("summary", "ac-wb-hidden-summary", "已删除项目（" + items.length + " 个，可恢复）");
    summary.setAttribute("data-focus-key", "wb-hidden-summary");
    details.appendChild(summary);
    if (dock.workbenchHiddenOpen === true) {
      var body = h("div", "ac-wb-hidden-body");
      items.forEach(function (item) {
        var row = h("div", "ac-wb-hidden-row");
        row.setAttribute("data-field", "workbench-hidden-project");
        row.setAttribute("data-project-id", item.id);
        var info = h("div", "ac-wb-hidden-info");
        info.appendChild(h("div", "ac-wb-hidden-name", item.name));
        var meta = (item.hiddenAt ? "删除于 " + (timeAgo(item.hiddenAt) || item.hiddenAt) : "删除时间未记录")
          + (item.note ? " · 备注：" + item.note : "")
          + " · 工作文件、团队、任务与历史未删除";
        info.appendChild(h("div", "ac-wb-hidden-meta", meta));
        row.appendChild(info);
        var busy = dock.workbenchHiddenBusyId === item.id;
        var restore = btn(busy ? "恢复中…" : "恢复", "ac-btn-sm", function (ev) {
          wbStopProjectActionEvent(ev);
          wbRestoreHiddenProject(item);
        });
        restore.setAttribute("data-field", "workbench-hidden-restore");
        restore.setAttribute("data-project-id", item.id);
        restore.setAttribute("data-focus-key", "wb-restore:" + item.id);
        restore.setAttribute("aria-label", "恢复项目卡片：" + item.name);
        restore.disabled = busy;
        row.appendChild(restore);
        body.appendChild(row);
      });
      details.appendChild(body);
    }
    details.addEventListener("toggle", function () {
      if (dock.destroyed) return;
      var nowOpen = details.open === true;
      if (nowOpen === (dock.workbenchHiddenOpen === true)) return;
      dock.workbenchHiddenOpen = nowOpen;
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-hidden-summary", anchorKey: "wb-hidden-summary" };
      render();
    });
    return details;
  }

  function wbOwnerStateLabel(project) {
    if (!project.owner || !project.owner.state || project.owner.state === "unknown") return "";
    return PROJECT_OWNER_STATE_LABELS[project.owner.state] || project.owner.state;
  }

  function wbCardValueText(value, unit) {
    var text = value === null || value === undefined ? "未上报" : String(value);
    return unit ? text + " " + unit : text;
  }

  function wbCardNorthDom(project) {
    var north = h("div", "ac-wb-card-north");
    north.setAttribute("data-field", "card-northstar");
    north.appendChild(h("div", "ac-wb-card-kicker", "北极星"));
    var stars = Array.isArray(project.northStars) && project.northStars.length
      ? project.northStars
      : (project.northStar ? [project.northStar] : []);
    if (!stars.length) {
      north.appendChild(h("div", "ac-wb-card-north-meta", "尚未上报北极星。"));
      return north;
    }
    stars.forEach(function (star, index) {
      var item = h("div", "ac-wb-card-north-item");
      item.setAttribute("data-northstar-index", String(index));
      item.appendChild(h("div", "ac-wb-card-north-label", star.label));
      var value = h("div", "ac-wb-card-north-value", star.value === null || star.value === undefined ? "未上报" : String(star.value));
      if (star.unit) value.appendChild(h("span", "ac-wb-card-unit", star.unit));
      item.appendChild(value);
      north.appendChild(item);
    });
    return north;
  }

  function wbCardFunnelDom(project) {
    var funnel = project.funnel;
    var box = h("div", "ac-wb-card-block");
    box.setAttribute("data-field", "card-funnel");
    box.appendChild(h("div", "ac-wb-card-kicker", "漏斗"));
    if (!funnel || !Array.isArray(funnel.stages) || !funnel.stages.length) {
      box.appendChild(h("div", "ac-wb-card-empty", "尚未上报漏斗。"));
      return box;
    }
    if (funnel.title) box.title = funnel.title;
    var line = h("div", "ac-wb-card-funnel");
    funnel.stages.forEach(function (stage) {
      if (!stage) return;
      var item = h("span", "ac-wb-card-funnel-item");
      item.appendChild(h("span", null, stage.label + " "));
      var value = h("b", null, stage.value === null || stage.value === undefined ? "未上报" : String(stage.value));
      if (stage.unit) value.appendChild(h("span", "ac-wb-card-unit", stage.unit));
      item.appendChild(value);
      line.appendChild(item);
    });
    box.appendChild(line);
    return box;
  }

  function wbCardMetricsDom(project) {
    var metrics = Array.isArray(project.outcomeMetrics) ? project.outcomeMetrics : [];
    if (!metrics.length) return null;
    var box = h("div", "ac-wb-card-block");
    box.setAttribute("data-field", "card-outcome-metrics");
    box.appendChild(h("div", "ac-wb-card-kicker", "关键指标"));
    var line = h("div", "ac-wb-card-metric-list");
    metrics.forEach(function (metric) {
      if (!metric) return;
      var item = h("span", "ac-wb-card-metric-item");
      item.appendChild(h("span", null, metric.label + " "));
      item.appendChild(h("b", null, wbCardValueText(metric.value, metric.unit)));
      line.appendChild(item);
    });
    box.appendChild(line);
    return box;
  }

  function renderProjectCard(project) {
    var card = h("article", "ac-wb-project-card");
    card.setAttribute("data-field", "workbench-project");
    card.setAttribute("data-project-id", project.id);
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute("aria-label", "查看项目详情：" + project.name);
    var head = h("div", "ac-wb-card-head");
    head.appendChild(h("h2", "ac-wb-card-name", project.name));
    if (project.stage) head.appendChild(h("span", "ac-wb-chip", project.stage));
    card.appendChild(head);
    var ownerText = project.owner ? project.owner.name : "未绑定";
    var ownerState = wbOwnerStateLabel(project);
    card.appendChild(h("div", "ac-wb-card-owner", "负责人：" + ownerText + (ownerState ? " · " + ownerState : "")));
    var goalLine = h("div", "ac-wb-card-goal", "主目标：" + (project.goal || "未填写项目目标"));
    goalLine.setAttribute("data-field", "card-project-goal");
    if (project.goal) goalLine.title = project.goal;
    card.appendChild(goalLine);
    card.appendChild(wbCardNorthDom(project));
    card.appendChild(wbCardFunnelDom(project));
    var metrics = wbCardMetricsDom(project);
    if (metrics) card.appendChild(metrics);

    var foot = h("div", "ac-wb-card-foot");
    foot.appendChild(h("span", "ac-wb-card-open", "点开项目看详情 →"));
    var actions = h("div", "ac-wb-owner-actions");
    var ownerSessionId = project.owner && project.owner.kind === "session" && project.owner.id ? String(project.owner.id) : "";
    if (ownerSessionId && typeof jumpToSession === "function") {
      var openOwner = btn("负责人会话 ↗", "ac-btn-sm ac-btn-primary", function (ev) {
        wbStopProjectActionEvent(ev);
        jumpToSession(ownerSessionId);
      });
      openOwner.setAttribute("data-field", "card-owner-session");
      openOwner.setAttribute("data-project-id", String(project.id));
      actions.appendChild(openOwner);
    }
    var hideBtn = btn("隐藏项目", "ac-btn-sm ac-wb-card-delete", function (ev) {
      wbStopProjectActionEvent(ev);
      dock.workbenchHiddenError = null;
      dock.workbenchHiddenNotice = null;
      dock.workbenchDeleteConfirmId = String(project.id);
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-hide-confirm-ok" };
      render();
    });
    hideBtn.setAttribute("data-field", "workbench-project-hide");
    hideBtn.setAttribute("data-project-id", String(project.id));
    hideBtn.setAttribute("data-focus-key", "wb-hide-trigger:" + project.id);
    hideBtn.setAttribute("aria-haspopup", "dialog");
    hideBtn.setAttribute("aria-label", "隐藏项目卡片（可恢复）：" + project.name);
    hideBtn.title = "仅从工作台隐藏卡片，可恢复；不删除工作文件、团队、任务或历史";
    actions.appendChild(hideBtn);
    foot.appendChild(actions);
    card.appendChild(foot);
    if (dock.workbenchDeleteConfirmId === String(project.id)) {
      card.appendChild(wbRenderHideConfirm(project));
    }
    card.addEventListener("click", function (ev) {
      var target = ev && ev.target;
      if (target && target !== card) {
        var tag = String(target.tagName || "").toUpperCase();
        if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return;
      }
      wbOpenProject(project.id);
    });
    card.addEventListener("keydown", function (ev) {
      if (!ev) return;
      var target = ev.target;
      if (target && target !== card) {
        var tag = String(target.tagName || "").toUpperCase();
        if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return;
      }
      if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
        if (typeof ev.preventDefault === "function") ev.preventDefault();
        wbOpenProject(project.id);
      }
    });
    return card;
  }

  function wbOwnerRosterForProject(project) {
    var raw = dock.list && dock.list.projectOwners;
    var wsId = project.workspaceId || project.id;
    var roster = wsId ? projectOwnerRosterWorkspace(raw, String(wsId)) : null;
    if (roster) return roster;
    if (!project.owner || !project.owner.id) return null;
    var ownerId = String(project.owner.id);
    var matches = (raw && Array.isArray(raw.workspaces) ? raw.workspaces : []).filter(function (ws) {
      if (!ws || !ws.primary) return false;
      return String(ws.primary.sessionId || "") === ownerId || String(ws.primary.projectOwnerId || "") === ownerId;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  function renderWorkbenchOwnerManagement(project) {
    var wrap = h("section", "ac-wb-owner-manage");
    wrap.setAttribute("data-field", "workbench-owner-manage");
    var roster = wbOwnerRosterForProject(project);
    var managed = roster ? renderProjectOwnerRosterManagement(roster) : null;
    if (!managed) {
      wrap.appendChild(h("div", "ac-wb-owner-manage-note", roster
        ? "该工作区当前没有可撤销的在岗项目负责人名册条目。"
        : "未找到该项目的在岗项目负责人名册记录，无法撤销；请刷新后重试或核对项目负责人名册。"));
      return wrap;
    }
    var heading = h("div", "ac-wb-owner-manage-head");
    heading.appendChild(h("div", "ac-wb-section-title", "负责人管理 / 撤销负责人"));
    var close = btn("收起", "ac-btn-sm ac-btn-quiet", function () {
      dock.workbenchOwnerManageOpen = false;
      render();
    });
    close.setAttribute("data-field", "workbench-owner-manage-close");
    heading.appendChild(close);
    wrap.appendChild(heading);
    appendIf(wrap, managed);
    return wrap;
  }

  function renderProjectDetailDetails(project) {
    // 项目总目标与完成标准放在首屏 details 外直显（不再默认折叠藏起），与主目标进度/过程指标区分。
    var goal = h("div", "ac-wb-goal");
    goal.setAttribute("data-field", "project-goal-summary");
    goal.appendChild(h("span", "ac-wb-goal-label", "主目标（goal）"));
    goal.appendChild(h("span", null, project.goal || "未设置项目目标（由项目负责人补充）"));
    if (project.doneWhen) goal.appendChild(h("span", "ac-wb-goal-done", "完成标准（doneWhen）：" + project.doneWhen));
    var details = h("details", "ac-wb-details");
    details.setAttribute("data-field", "workbench-details");
    details.appendChild(h("summary", null, "展开全部工作、团队、报告与证据"));
    var detailBody = h("div", "ac-wb-details-body");

    var cols = h("div", "ac-wb-cols");
    var workCol = h("div");
    workCol.appendChild(h("div", "ac-wb-section-title", "全部工作"));
    if (project.allWork.length) {
      project.allWork.forEach(function (card) { workCol.appendChild(wbWorkCardDom(card)); });
    } else {
      workCol.appendChild(h("div", "ac-wb-empty-line", "暂无工作。"));
    }
    cols.appendChild(workCol);

    var sideCol = h("div");
    var teamsBox = h("div");
    teamsBox.setAttribute("data-field", "project-teams");
    teamsBox.appendChild(h("div", "ac-wb-section-title", "团队"));
    if (project.teams.length) {
      project.teams.forEach(function (team) {
        var box = h("div", "ac-wb-team");
        box.setAttribute("data-team-id", team.id);
        box.appendChild(h("div", "ac-wb-team-name", team.name));
        var tmeta = h("div", "ac-wb-team-meta");
        tmeta.appendChild(h("span", null, "状态 " + team.status));
        tmeta.appendChild(h("span", null, "Leader " + (team.leaderName || "未命名")));
        if (team.maxWorkers !== null) tmeta.appendChild(h("span", null, "上限 " + team.maxWorkers + " 人"));
        box.appendChild(tmeta);
        if (team.charter) box.appendChild(h("div", "ac-wb-team-charter", "职责：" + team.charter));
        if (team.leaderSessionId && typeof jumpToSession === "function") {
          box.appendChild(btn("打开 Leader 会话 →", "ac-btn-sm", function () { jumpToSession(team.leaderSessionId); }));
        }
        teamsBox.appendChild(box);
      });
    } else {
      teamsBox.appendChild(h("div", "ac-wb-empty-line", "未发现常驻团队。"));
    }
    sideCol.appendChild(teamsBox);
    var evWrap = h("div");
    evWrap.setAttribute("data-field", "latest-evidence");
    evWrap.style.marginTop = "12px";
    evWrap.appendChild(h("div", "ac-wb-section-title", "最新证据"));
    evWrap.appendChild(wbEvidenceList(project.latestEvidence, "暂无证据指针。"));
    sideCol.appendChild(evWrap);
    cols.appendChild(sideCol);
    detailBody.appendChild(cols);

    var reportsBox = h("div", "ac-wb-reports");
    reportsBox.setAttribute("data-field", "project-reports");
    reportsBox.appendChild(h("div", "ac-wb-section-title", "报告"));
    if (project.reports.length) {
      project.reports.forEach(function (report) {
        var box = h("div", "ac-wb-report");
        box.setAttribute("data-report-id", report.id || "");
        var rmeta = h("div", "ac-wb-report-meta");
        var sourceLabel = report.source === "team_report" ? "团队汇报" : (report.source === "campaign" ? "项目报告" : "报告");
        rmeta.appendChild(h("span", null, sourceLabel));
        rmeta.appendChild(h("span", null, report.kind));
        if (report.teamName) rmeta.appendChild(h("span", null, report.teamName));
        if (report.at) rmeta.appendChild(h("span", null, report.at));
        box.appendChild(rmeta);
        box.appendChild(h("div", "ac-wb-report-text", report.text));
        reportsBox.appendChild(box);
      });
    } else {
      reportsBox.appendChild(h("div", "ac-wb-empty-line", "暂无报告。"));
    }
    detailBody.appendChild(reportsBox);

    if (project.nextAction && project.nextAction.text) {
      detailBody.appendChild(h("div", "ac-wb-next", "项目下一动作（" + project.nextAction.owner + "）：" + project.nextAction.text));
    }
    details.appendChild(detailBody);
    var detailWrap = h("div", "ac-wb-detail-goal-wrap");
    detailWrap.appendChild(goal);
    detailWrap.appendChild(details);
    return detailWrap;
  }

  function wbParallelismMessage(project, kind) {
    var entry = kind === "error" ? dock.workbenchParallelismError : dock.workbenchParallelismNotice;
    if (!entry || entry.projectId !== project.id || !entry.text) return null;
    var box = h("div", "ac-notice " + (kind === "error" ? "ac-notice-bad" : "ac-notice-ok"), String(entry.text));
    box.setAttribute("data-field", "project-parallelism-" + kind);
    return box;
  }

  /**
   * 项目详情内的「默认并行度限额」：只对服务端附带了真实注册项目容量投影的卡片显示可编辑表单。
   * 没有投影 / 配置损坏时如实说明，不伪造 5，也不在客户端做恒定上限假设。
   */
  function renderProjectParallelism(project) {
    var wrap = h("div", "ac-wb-parallel");
    wrap.setAttribute("data-field", "project-parallelism");
    wrap.setAttribute("data-project-id", String(project.id));
    wrap.setAttribute("data-focus-key", "wb-parallelism:" + project.id);
    var capacity = project.projectCapacity;
    var head = h("div", "ac-wb-parallel-head");
    head.appendChild(h("div", "ac-wb-parallel-title", "默认并行度限额"));
    if (!capacity) {
      wrap.appendChild(head);
      wrap.appendChild(h("div", "ac-wb-parallel-note", "服务端未提供本项目并行度投影（可能不是已注册工作区项目，或工作区注册表暂不可用）；暂不可配置。"));
      return wrap;
    }
    var invalid = capacity.status === "state_invalid";
    var over = capacity.status === "over_capacity" || capacity.overCapacity === true;
    var chip = h("span", "ac-wb-chip" + (invalid ? " is-blocked" : (over ? " is-warn" : "")),
      invalid ? "配置损坏 · 只读" : (over ? "超限 · 暂停新增" : (capacity.configured ? "已配置" : "默认")));
    chip.setAttribute("data-field", "project-parallelism-status");
    head.appendChild(chip);
    wrap.appendChild(head);
    var workspaceId = capacity.workspaceId || project.workspaceId;
    if (invalid) {
      wrap.appendChild(h("div", "ac-wb-parallel-text",
        "已用 " + capacity.counted + " 支常驻团队（active " + capacity.active + " · draining " + capacity.draining + "）。当前限额不可用，新增常驻团队已暂停；既有团队与在飞工作不受影响。"));
    } else {
      wrap.appendChild(h("div", "ac-wb-parallel-text",
        "当前限额 " + capacity.limit + " 支常驻团队（每支 1 个独立 Leader 会话；" + (capacity.configured ? "按项目配置" : "默认 " + capacity.defaultLimit) + "）。已用 " + capacity.counted
          + " 支：active " + capacity.active + " · draining " + capacity.draining + "，active/draining 常驻团队各占 1 个 Leader 会话，retired 不占名额。"));
      var remaining = capacity.remaining === null || capacity.remaining === undefined ? "—" : String(capacity.remaining);
      wrap.appendChild(h("div", "ac-wb-parallel-note", "剩余可新增 " + remaining + " 支；达到限额时拒绝新增常驻团队，调低限额不会终止既有团队或在飞工作。"));
    }
    wrap.appendChild(h("div", "ac-wb-parallel-note",
      "Session 内 DSH 原生 subagent 不占这个额度，其并发随 DSH 原生容量/宿主限额；本限额只约束本项目新增常驻团队（每个团队 1 个独立 Leader 会话）。"));
    if (capacity.message) wrap.appendChild(h("div", "ac-wb-parallel-note", capacity.message));
    var errorBox = wbParallelismMessage(project, "error");
    if (errorBox) wrap.appendChild(errorBox);
    var noticeBox = wbParallelismMessage(project, "notice");
    if (noticeBox) wrap.appendChild(noticeBox);
    if (invalid || capacity.editable !== true) {
      if (!invalid) wrap.appendChild(h("div", "ac-wb-parallel-note", "当前状态不可编辑。"));
      return wrap;
    }
    if (!workspaceId) {
      wrap.appendChild(h("div", "ac-wb-parallel-note", "缺少稳定的 workspaceId，暂不可配置；不会以文件路径冒名保存。"));
      return wrap;
    }
    var id = String(project.id);
    var busy = dock.workbenchParallelismBusyId === id;
    var draft = dock.workbenchParallelismDraft && dock.workbenchParallelismDraft.projectId === id
      ? dock.workbenchParallelismDraft.value
      : null;
    var form = h("div", "ac-wb-parallel-form");
    var input = h("input", "ac-input ac-wb-parallel-input");
    input.type = "number";
    input.min = "1";
    input.step = "1";
    input.value = draft === null || draft === undefined ? String(capacity.limit || capacity.defaultLimit || 5) : String(draft);
    input.disabled = busy;
    input.setAttribute("data-field", "project-parallelism-input");
    input.setAttribute("data-focus-key", "wb-parallelism-input");
    input.setAttribute("aria-label", "项目默认并行度限额（≥1 的整数）");
    input.addEventListener("input", function () {
      dock.workbenchParallelismDraft = { projectId: id, value: String(input.value) };
      if (dock.workbenchParallelismError && dock.workbenchParallelismError.projectId === id) {
        dock.workbenchParallelismError = null;
      }
    });
    form.appendChild(input);
    var save = btn(busy ? "保存中…" : "保存限额", "ac-btn-sm ac-btn-primary", function () {
      if (dock.workbenchParallelismBusyId) return;
      var raw = String(input.value === undefined || input.value === null ? "" : input.value).trim();
      if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        dock.workbenchParallelismError = { projectId: id, text: "请输入 ≥1 的整数（不支持小数、科学计数法或超大数）。" };
        dock.workbenchParallelismNotice = null;
        dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-parallelism-input" };
        render();
        return;
      }
      var nextLimit = Number(raw);
      dock.workbenchParallelismBusyId = id;
      dock.workbenchParallelismDraft = { projectId: id, value: raw };
      dock.workbenchParallelismError = null;
      dock.workbenchParallelismNotice = null;
      dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-parallelism-input" };
      render();
      api("/api/projects/parallelism", { body: { workspaceId: workspaceId, limit: nextLimit } }).then(function (result) {
        if (!result || result.ok !== true) {
          var failed = new Error("项目并行度配置失败");
          failed.payload = result;
          throw failed;
        }
        if (dock.destroyed || dock.workbenchParallelismBusyId !== id) return;
        dock.workbenchParallelismBusyId = null;
        dock.workbenchParallelismDraft = null;
        dock.workbenchParallelismNotice = {
          projectId: id,
          text: result.changed === false
            ? "项目并行度限额未变化（仍为 " + String(result.limit) + "）；已重新读取工作台。"
            : "已保存项目默认并行度限额：" + String(result.limit) + " 支常驻团队（每支 1 个独立 Leader 会话）。仅影响本项目新增常驻团队，既有团队与在飞工作不被终止。",
        };
        return refreshWorkbench({ quiet: true, fresh: true }).then(function () {
          if (dock.destroyed) return;
          var follow = wbProjectActionFollowupError("parallelism", id, result);
          if (follow) {
            dock.workbenchParallelismError = { projectId: id, text: follow.text };
            render();
          }
        });
      }).catch(function (error) {
        if (dock.destroyed || dock.workbenchParallelismBusyId !== id) return;
        dock.workbenchParallelismBusyId = null;
        dock.workbenchParallelismError = {
          projectId: id,
          text: "保存项目并行度限额失败：" + String((error && error.payload && error.payload.error) || errorMessage(error)),
        };
        dock.workbenchParallelismNotice = null;
        dock.afterRender = { scrollTop: routeScrollTop(), focusKey: "wb-parallelism-input" };
        render();
      });
    });
    save.disabled = busy;
    save.setAttribute("data-field", "project-parallelism-save");
    save.setAttribute("data-focus-key", "wb-parallelism-save");
    form.appendChild(save);
    wrap.appendChild(form);
    wrap.appendChild(h("div", "ac-wb-parallel-note", "只允许已验证的人类修改；同值保存不会重复写盘或记账。"));
    return wrap;
  }

  function renderProjectDetail(project) {
    var section = h("section", "ac-wb-detail");
    section.setAttribute("data-field", "workbench-detail");
    section.setAttribute("data-project-id", project.id);
    var top = h("div", "ac-wb-detail-top");
    var back = btn("← 全部项目", "ac-btn-sm", wbBackToProjects);
    back.setAttribute("data-field", "workbench-back");
    top.appendChild(back);
    top.appendChild(h("span", "ac-wb-crumb", "项目详情"));
    section.appendChild(top);

    var head = h("div", "ac-wb-project-head");
    var left = h("div");
    var title = h("h1", "ac-wb-title ac-wb-detail-title", project.name);
    title.setAttribute("data-focus-key", "page-title");
    left.appendChild(title);
    var meta = h("div", "ac-wb-meta");
    if (project.owner) {
      var ownerState = wbOwnerStateLabel(project);
      meta.appendChild(h("span", null, "负责人：" + project.owner.name + (ownerState ? "（" + ownerState + "）" : "")));
    } else {
      meta.appendChild(h("span", null, "负责人：未绑定"));
    }
    if (project.stage) meta.appendChild(h("span", null, project.stage));
    left.appendChild(meta);
    head.appendChild(left);
    var headActions = h("div", "ac-wb-owner-actions");
    if (project.owner && project.owner.kind === "session" && project.owner.id && typeof jumpToSession === "function") {
      var openBtn = btn("打开项目负责人会话 →", "ac-btn-sm", function () { jumpToSession(project.owner.id); });
      openBtn.setAttribute("data-field", "workbench-owner-session");
      headActions.appendChild(openBtn);
    }
    head.appendChild(headActions);
    section.appendChild(head);

    var manageRow = h("div", "ac-wb-owner-actions");
    var manageBtn = btn(dock.workbenchOwnerManageOpen ? "收起负责人管理" : "负责人管理 / 撤销负责人", "ac-btn-sm" + (dock.workbenchOwnerManageOpen ? "" : " ac-btn-danger"), function () {
      dock.workbenchOwnerManageOpen = !dock.workbenchOwnerManageOpen;
      render();
    });
    manageBtn.setAttribute("data-field", "workbench-owner-manage-toggle");
    manageBtn.setAttribute("aria-expanded", dock.workbenchOwnerManageOpen ? "true" : "false");
    manageRow.appendChild(manageBtn);
    section.appendChild(manageRow);
    if (dock.workbenchOwnerManageOpen) appendIf(section, renderWorkbenchOwnerManagement(project));
    appendIf(section, renderProjectParallelism(project));

    appendIf(section, wbNorthStarDom(project));
    appendIf(section, wbOutcomeMetricsDom(project));
    appendIf(section, wbFunnelDom(project));
    var decisions = wbHumanDecisionsDom(project);
    if (decisions) section.appendChild(decisions);
    var result = wbFinalResultDom(project);
    if (result) section.appendChild(result);
    appendIf(section, renderProjectDetailDetails(project));
    return section;
  }

  var WORKBENCH_PAGE_SIZE = 6;

  function wbGoPage(page) {
    if (!Number.isInteger(page) || page < 0 || dock.workbenchPage === page) return;
    dock.workbenchPage = page;
    dock.afterRender = { scrollTop: 0, focusKey: "page-title" };
    render();
  }

  function wbSummaryDom(model) {
    var projectCount = model && model.counts && Number.isFinite(model.counts.projects)
      ? model.counts.projects
      : (model && Array.isArray(model.projects) ? model.projects.length : 0);
    var summary = h("div", "ac-wb-summary", "项目 " + projectCount);
    summary.setAttribute("data-field", "workbench-summary");
    summary.title = "只看项目负责人上报的项目级事实；点开项目查看详情";
    return summary;
  }

  function wbPagerDom(total, page, pages) {
    var pager = h("div", "ac-wb-pager");
    pager.setAttribute("data-field", "workbench-pager");
    var prev = btn("上一页", "ac-btn-sm", function () { wbGoPage(page - 1); });
    prev.setAttribute("data-field", "workbench-prev-page");
    prev.disabled = page <= 0;
    if (prev.disabled) prev.setAttribute("aria-disabled", "true");
    pager.appendChild(prev);
    var info = h("span", "ac-wb-pager-info", "第 " + (page + 1) + " / " + pages + " 页 · 共 " + total + " 个项目");
    info.setAttribute("data-field", "workbench-page-info");
    pager.appendChild(info);
    var next = btn("下一页", "ac-btn-sm", function () { wbGoPage(page + 1); });
    next.setAttribute("data-field", "workbench-next-page");
    next.disabled = page >= pages - 1;
    if (next.disabled) next.setAttribute("aria-disabled", "true");
    pager.appendChild(next);
    return pager;
  }

  function wbDetailTopRow() {
    var top = h("div", "ac-wb-detail-top");
    var back = btn("← 全部项目", "ac-btn-sm", wbBackToProjects);
    back.setAttribute("data-field", "workbench-back");
    top.appendChild(back);
    top.appendChild(h("span", "ac-wb-crumb", "项目详情"));
    return top;
  }

  /** 摘要项目点开后、详情到达前的加载态（明确说正在读取，不伪造空详情/0 业务）。 */
  function renderWorkbenchDetailLoading(id) {
    var section = h("section", "ac-wb-detail");
    section.setAttribute("data-field", "workbench-detail-loading");
    section.setAttribute("data-project-id", id);
    section.setAttribute("aria-busy", "true");
    section.appendChild(wbDetailTopRow());
    section.appendChild(skeleton("正在读取项目详情…"));
    return section;
  }

  /** 详情读取失败：可见错误 + 重试 + 返回，不显示空项目。 */
  function renderWorkbenchDetailError(id, text) {
    var section = h("section", "ac-wb-detail");
    section.setAttribute("data-field", "workbench-detail-error");
    section.setAttribute("data-project-id", id);
    section.setAttribute("role", "alert");
    section.appendChild(wbDetailTopRow());
    var notice = h("div", "ac-notice ac-notice-bad", "项目详情读取失败：" + String(text || "未知错误"));
    notice.setAttribute("role", "alert");
    section.appendChild(notice);
    var actions = h("div", "ac-wb-owner-actions");
    var retry = btn("重试", "ac-btn-sm ac-btn-primary", function () { wbOpenProject(id); });
    retry.setAttribute("data-field", "workbench-detail-retry");
    actions.appendChild(retry);
    section.appendChild(actions);
    return section;
  }

  function renderWorkbench() {
    var wrap = h("div", "ac-wb");
    wrap.setAttribute("data-field", "workbench");
    var model = PM && typeof PM.workbenchView === "function"
      ? PM.workbenchView(dock.list || {})
      : { available: false, projects: [], workCards: [], counts: null };
    var head = h("div", "ac-wb-head");
    var titles = h("div");
    var title = h("h1", "ac-wb-title", "项目总览");
    title.setAttribute("data-focus-key", "page-title");
    titles.appendChild(title);
    head.appendChild(titles);
    head.appendChild(wbHeadActionsDom());
    wrap.appendChild(head);

    if (dock.listLoading && !dock.list) {
      wrap.appendChild(skeleton("正在读取项目总览…"));
      return wrap;
    }
    if (dock.listError) {
      wrap.appendChild(h("div", "ac-notice ac-notice-bad", "工作台加载失败：" + String(dock.listError)));
      return wrap;
    }
    if (!model.available) {
      wrap.appendChild(h("div", "ac-notice ac-notice-warn", "统一工作投影暂不可用（当前服务端未返回 workbench）；未显示任何伪造的项目/指标数字。请确认插件版本一致后刷新。"));
      return wrap;
    }
    titles.appendChild(wbSummaryDom(model));
    var hiddenItems = wbHiddenProjectItems();
    if (dock.list && dock.list.uiHiddenCorrupt === true) {
      var corruptNote = h("div", "ac-notice ac-notice-bad", "隐藏表 ui-hidden.json 无法解析：本次已删除项目按空表显示（不会自动删除该文件）。请先备份并修复文件，再隐藏或恢复项目卡片。");
      corruptNote.setAttribute("data-field", "workbench-ui-hidden-corrupt");
      corruptNote.setAttribute("role", "alert");
      wrap.appendChild(corruptNote);
    }
    if (dock.workbenchHiddenError) {
      var actionError = h("div", "ac-notice ac-notice-bad", String(dock.workbenchHiddenError.text || "项目卡片操作失败"));
      actionError.setAttribute("data-field", "workbench-hidden-error");
      actionError.setAttribute("role", "alert");
      wrap.appendChild(actionError);
    }
    if (dock.workbenchHiddenNotice) {
      var actionNotice = h("div", "ac-notice ac-notice-ok", String(dock.workbenchHiddenNotice));
      actionNotice.setAttribute("data-field", "workbench-hidden-notice");
      actionNotice.setAttribute("role", "status");
      wrap.appendChild(actionNotice);
    }
    // 后台静默刷新失败（如详情保留时刷新失败、SSE 回读失败）：不静默吞错，也不清空已有内容。
    if (dock.quietError && !dock.workbenchHiddenError) {
      var quietNotice = h("div", "ac-notice ac-notice-warn", String(dock.quietError));
      quietNotice.setAttribute("data-field", "workbench-quiet-error");
      quietNotice.setAttribute("role", "status");
      wrap.appendChild(quietNotice);
    }

    if (!model.projects.length) {
      var emptyDesc = hiddenItems.length
        ? "当前没有可见项目。已删除项目卡片 " + hiddenItems.length + " 个，可在下方展开并恢复；只隐藏卡片，工作文件、团队、任务与历史未删除。"
        : "还没有在岗项目负责人或项目种子。项目负责人上岗并上报项目卡后，这里会出现主目标、北极星、漏斗与关键指标。";
      var empty = emptyState("暂无项目", emptyDesc, []);
      wrap.appendChild(empty);
      appendIf(wrap, wbRenderHiddenProjects());
      return wrap;
    }

    var selectedId = dock.workbenchProjectId === null || dock.workbenchProjectId === undefined ? "" : String(dock.workbenchProjectId);
    var selected = null;
    if (selectedId) {
      model.projects.forEach(function (project) {
        if (!selected && String(project.id) === selectedId) selected = project;
      });
    }
    var selectedLoading = selectedId && dock.workbenchProjectLoading === true
      && String(dock.workbenchProjectLoadingId || "") === selectedId;
    var selectedError = selectedId && dock.workbenchProjectError && String(dock.workbenchProjectError.id || "") === selectedId
      ? dock.workbenchProjectError : null;
    // 完整详情（summary!==true）优先展示，即使后台刷新详情中也不闪回加载态/空壳。
    if (selected && selected.summary !== true) {
      appendIf(wrap, renderProjectDetail(selected));
      return wrap;
    }
    if (selectedLoading) {
      appendIf(wrap, renderWorkbenchDetailLoading(selectedId));
      return wrap;
    }
    if (selectedError) {
      appendIf(wrap, renderWorkbenchDetailError(selectedId, selectedError.text));
      return wrap;
    }
    if (selected) {
      // 摘要已加载但详情既不在加载也不在报错（异常/旧缓存路径）：明确进入加载态并补拉。
      appendIf(wrap, renderWorkbenchDetailLoading(selectedId));
      if (dock.__bootHold !== true) loadWorkbenchProject(selectedId, { quiet: true });
      return wrap;
    }
    if (selectedId) {
      dock.workbenchProjectId = null;
      dock.workbenchOwnerManageOpen = false;
    }

    var pages = Math.max(1, Math.ceil(model.projects.length / WORKBENCH_PAGE_SIZE));
    var page = Number.isInteger(dock.workbenchPage) ? dock.workbenchPage : 0;
    if (page < 0) page = 0;
    if (page >= pages) page = pages - 1;
    dock.workbenchPage = page;
    var visible = model.projects.slice(page * WORKBENCH_PAGE_SIZE, (page + 1) * WORKBENCH_PAGE_SIZE);
    var grid = h("div", "ac-wb-grid");
    grid.setAttribute("data-field", "workbench-grid");
    visible.forEach(function (project) { appendIf(grid, renderProjectCard(project)); });
    wrap.appendChild(grid);
    if (pages > 1) wrap.appendChild(wbPagerDom(model.projects.length, page, pages));
    appendIf(wrap, wbRenderHiddenProjects());
    return wrap;
  }

  function wbHeadActionsDom() {
    var headActions = h("div", "ac-wb-head-actions");
    var resourcesEntry = btn("资源", "ac-btn-sm", function () { navigate("#/resources"); });
    resourcesEntry.setAttribute("data-field", "workbench-resources-link");
    resourcesEntry.setAttribute("data-focus-key", "workbench-resources-link");
    resourcesEntry.setAttribute("title", "模型强度、角色手册、并行度、实例信息与诊断");
    resourcesEntry.setAttribute("aria-label", "资源：模型强度、角色手册、并行度、实例信息与诊断");
    headActions.appendChild(resourcesEntry);
    var valuesEntry = btn("价值观", "ac-btn-sm ac-btn-primary", function () { navigate("#/values"); });
    valuesEntry.setAttribute("data-field", "workbench-values-link");
    valuesEntry.setAttribute("data-focus-key", "workbench-values-link");
    valuesEntry.setAttribute("title", "查看六条价值观、编辑与自检");
    headActions.appendChild(valuesEntry);
    headActions.appendChild(btn("刷新", "ac-btn-sm", function () { refreshWorkbench({ quiet: false }); }));
    return headActions;
  }

  win.AgentClusterPanel = {
    mountSeat: mountSeat,
    mountDock: mountDock,
    revealSessionRow: revealSessionRow,
    version: "0.1.1"
  };
})(typeof window !== "undefined" ? window : undefined);
