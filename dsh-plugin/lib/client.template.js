window.__ModuleLoader__.load({
	/**
	 * 部分代码改编自 cyber-im-avatar，Copyright (c) 2026 cyber-im-avatar contributors，
	 * MIT License；来源 URL 与完整许可正文见 NOTICE（See NOTICE）。
	 */
	id: "dsh-agent-cluster",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");

/* ===== inline web/panel-model.js (generated namespace, do not edit this block) ===== */
/*__PANEL_MODEL_JS__*/
/* ===== end inline panel-model ===== */

/* ===== inline web/panel.js (source of truth, do not edit this block) ===== */
/*__PANEL_JS__*/
/* ===== end inline ===== */

		/** 侧栏列表行与主区页面共用同一个 id，DSH 用 key 把两者配对。 */
		const ENTRY_ID = "dsh-agent-cluster";
		const ENTRY_TITLE = "集群治理";

		function service(ctx, name) {
			try {
				return ctx && typeof ctx.get === "function" ? ctx.get(name) : null;
			} catch (e) {
				return null;
			}
		}

		/** 节点「打开会话」：回到 DSH 原生对话，并让主区离开本插件页面。 */
		function makeJump(ctx) {
			return (sessionId) => {
				if (!sessionId) return Promise.resolve(false);
				try {
					const nav = service(ctx, "uiWorkspace");
					if (!nav || typeof nav.openSession !== "function") return Promise.resolve(false);
					// W87真机回归：集群节点/项目负责人会话在空闲后由宿主归档，直接 openSession 会被归档监控
					// 立即清空主区。仅在用户点「打开会话」时恢复它在原 workspace 列表的位置，再打开；
					// 不创建 workspace、不改会话归属。宿主没有 unarchiveSession 时仍按原路径尝试。
					const restore = typeof nav.unarchiveSession === "function"
						? Promise.resolve(nav.unarchiveSession(sessionId))
						: Promise.resolve();
					return restore.then(() => {
						nav.openSession(sessionId);
						try {
							const layout = service(ctx, "layout");
							if (layout && typeof layout.selectPanel === "function") layout.selectPanel(null);
						} catch (e) { /* 主区切换失败不影响打开会话 */ }
						// W87/C7：下一帧短延时把原生侧栏里该 session 行滚入视口（含折叠的「未分组」）；
						// 仅滚动已有行，找不到有界重试后放弃，不新建/修改 workspace。
						try {
							const panel = window.AgentClusterPanel;
							if (panel && typeof panel.revealSessionRow === "function") panel.revealSessionRow(sessionId);
						} catch (e) { /* 滚动侧栏失败不影响主区切换 */ }
						return true;
					}).catch((e) => {
						console.warn("[agent-cluster] openSession failed:", String((e && e.message) || e));
						return false;
					});
				} catch (e) {
					console.warn("[agent-cluster] openSession failed:", String((e && e.message) || e));
					return Promise.resolve(false);
				}
			};
		}

		function clusterSlots(ctx) {
			try {
				const slots = ctx.slots;
				return slots && typeof slots.inject === "function" && typeof slots.register === "function" ? slots : null;
			} catch (e) {
				return null;
			}
		}

		/** 16px 内联图标：三节点集群（颜色跟随宿主 currentColor）。 */
		function EntryIcon(props) {
			const size = props && typeof props.size === "number" && props.size > 0 ? props.size : 16;
			return React.createElement("svg", {
				viewBox: "0 0 16 16",
				width: size,
				height: size,
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.3,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				style: { display: "block" }
			},
				React.createElement("circle", { cx: 8, cy: 3.2, r: 1.8 }),
				React.createElement("circle", { cx: 3.2, cy: 12.4, r: 1.8 }),
				React.createElement("circle", { cx: 12.8, cy: 12.4, r: 1.8 }),
				React.createElement("path", { d: "M6.8 4.8 4.2 10.8M9.2 4.8l2.6 6M5 12.4h6" })
			);
		}

		/** 主区页面：整页形态的集群面板（与侧栏列表行同一 id）。 */
		function DockPage() {
			const ref = React.useRef(null);
			React.useEffect(() => {
				if (!ref.current) return undefined;
				let unmount = null;
				try {
					const panel = window.AgentClusterPanel;
					if (panel && typeof panel.mountDock === "function") {
						unmount = panel.mountDock(ref.current, { page: true });
					}
				} catch (e) {
					console.error("[agent-cluster] dock mount failed:", e);
				}
				return () => { try { if (typeof unmount === "function") unmount(); } catch (e) { /* noop */ } };
			}, []);
			return React.createElement("div", {
				ref: ref,
				className: "ac-host ac-host-page",
				style: { height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }
			});
		}

		/**
		 * 把入口注册成两个配对的 root slot：
		 *   - `main`（keyed）承载整页面板；
		 *   - `sidebar.panellist`（list）是左上角列表里的行，点击由 shell 切主区。
		 * slots.inject 的回调在 slot 可用时执行，返回的清理函数交给 ctx.effect。
		 */
		function registerEntryUI(ctx) {
			const slots = clusterSlots(ctx);
			if (!slots) {
				console.warn("[agent-cluster] slots service unavailable; sidebar entry not registered");
				return false;
			}
			const install = () => slots.inject("main", () => slots.inject("sidebar.panellist", () => {
				const page = slots.register({ name: "main", key: ENTRY_ID }, DockPage);
				let entry = null;
				try {
					entry = slots.register({
						name: "sidebar.panellist",
						id: ENTRY_ID,
						order: 40,
						label: () => ENTRY_TITLE
					}, EntryIcon);
				} catch (e) {
					try { if (typeof page === "function") page(); } catch (te) { /* noop */ }
					throw e;
				}
				return () => {
					try { if (typeof entry === "function") entry(); } finally {
						try { if (typeof page === "function") page(); } catch (e) { /* noop */ }
					}
				};
			}));
			try {
				if (typeof ctx.effect === "function") {
					ctx.effect(install, "agent-cluster: sidebar entry and page");
				} else {
					install();
				}
				return true;
			} catch (e) {
				console.error("[agent-cluster] sidebar entry registration failed:", e);
				return false;
			}
		}

		function apply(ctx) {
			if (window.AgentClusterPanel) {
				window.AgentClusterPanel.openSession = makeJump(ctx);
			}
			registerEntryUI(ctx);
		}
		apply.inject = ["slots"];

		exports.apply = apply;
		exports.inject = ["slots"];
		return module.exports;
	}
});
