window.__ModuleLoader__.load({
	id: "dsh-pr-checks",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		//#region "PR checks" widget (sidebar.footer.action)
		/** "PR checks" widget: status and progress of the checks (GitHub Actions) of the open PRs.
		* Registers into the stock `sidebar.footer.action` slot — survives DSH updates
		* (no patch to the sidebar bundle is required).
		*/
		const PR_CHECKS_POLL_MS = 30000;
		const PR_CHECKS_COLORS = {
			success: "#3fb950",
			failure: "#f85149",
			running: "#d29922",
			neutral: "#6e7681"
		};

		function prCheckState(check) {
			var status = check.status;
			if (status === "IN_PROGRESS" || status === "QUEUED" || status === "PENDING") return "running";
			var conclusion = check.conclusion;
			if (conclusion === "FAILURE" || conclusion === "ERROR") return "failure";
			if (conclusion === "SUCCESS") return "success";
			return "neutral";
		}

		function prChecksState(pr) {
			var states = pr.checks.map(prCheckState);
			if (states.some((s) => s === "failure")) return "failure";
			if (states.some((s) => s === "running")) return "running";
			if (pr.checks.length > 0 && states.every((s) => s === "success")) return "success";
			return "neutral";
		}

		// Lets the item take the full footer row (the container is a flex row with
		// wrap: the widget sits on the first line and the icons (e.g. the cordis
		// panel) wrap to the next line). Hashed sidebar class — if a DSH update
		// renames it, the widget still renders, just without the wrap (item next
		// to the icon).
		(function prChecksInjectCss() {
			if (typeof document === "undefined") return;
			if (document.querySelector("style[data-plugin-css=pr-checks]") !== null) return;
			var tag = document.createElement("style");
			tag.dataset.plugin = "dsh-pr-checks";
			tag.dataset.pluginCss = "pr-checks";
			tag.textContent = ".hHd-Xa_footerActions{flex-wrap:wrap}";
			document.head.appendChild(tag);
		})();

		function PrChecksBar({ pr }) {
			const state = prChecksState(pr);
			const pct = pr.total === 0 ? 0 : Math.round((pr.done / pr.total) * 100);
			return react.createElement("div", { style: { flex: "1", minWidth: 0, height: 4, borderRadius: 2, background: "var(--dsw-alias-border-l2)", overflow: "hidden" } },
				react.createElement("div", { style: { height: "100%", borderRadius: 2, background: PR_CHECKS_COLORS[state], width: pct + "%", transition: "width .4s ease, background-color .4s ease" } })
			);
		}

		function PrChecksDots({ pr }) {
			if (pr.checks.length === 0) return null;
			return react.createElement("div", { style: { display: "flex", gap: 3, flexWrap: "wrap", marginTop: 3, minWidth: 0 } },
				pr.checks.map((check, index) => react.createElement("span", {
					key: index,
					title: `${check.name} — ${check.conclusion || check.status}`,
					style: { width: 6, height: 6, borderRadius: "50%", background: PR_CHECKS_COLORS[prCheckState(check)], flex: "none" }
				}))
			);
		}

		function PrChecksRow({ pr }) {
			return react.createElement("a", {
				href: pr.url,
				target: "_blank",
				rel: "noreferrer",
				style: { display: "block", padding: "4px 6px", borderRadius: 8, textDecoration: "none", color: "inherit" }
			},
				react.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 } },
					react.createElement("span", { style: { flex: "1", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, lineHeight: "16px", color: "var(--dsw-alias-label-primary)" } }, pr.title),
					react.createElement("span", { style: { flex: "none", fontSize: 11, lineHeight: "16px", color: "var(--dsw-alias-label-secondary)", fontVariantNumeric: "tabular-nums" } }, `#${pr.number}`)
				),
				react.createElement("div", { style: { display: "flex", alignItems: "center", gap: 6, marginTop: 3 } },
					react.createElement(PrChecksBar, { pr: pr }),
					react.createElement("span", { style: { flex: "none", fontSize: 10, lineHeight: "12px", color: "var(--dsw-alias-label-secondary)", fontVariantNumeric: "tabular-nums" } }, pr.total === 0 ? "\u2014" : `${pr.done}/${pr.total}`)
				),
				react.createElement(PrChecksDots, { pr: pr })
			);
		}

		function PrChecksWidget(props) {
			const wide = props.wide;
			const [payload, setPayload] = react.useState(null);
			const [failed, setFailed] = react.useState(false);
			react.useEffect(() => {
				let disposed = false;
				const load = () => {
					fetch("/api/pr-checks", { headers: { accept: "application/json" }, cache: "no-store" })
						.then((res) => {
							if (!res.ok) throw new Error(`http ${res.status}`);
							return res.json();
						})
						.then((json) => {
							if (disposed) return;
							setPayload(json);
							setFailed(false);
						})
						.catch(() => {
							if (!disposed) setFailed(true);
						});
				};
				load();
				const timer = window.setInterval(load, PR_CHECKS_POLL_MS);
				return () => {
					disposed = true;
					window.clearInterval(timer);
				};
			}, []);
			if (!wide) return null;
			const workspaces = !failed && payload !== null ? (payload.workspaces || []) : [];
			// Only PRs with checks still running: when they finish, the PR drops out
			// of the list; with nothing running, the whole widget hides.
			const visible = workspaces
				.map((ws) => ({
					...ws,
					projects: ws.projects
						.map((proj) => ({
							...proj,
							prs: proj.prs.filter((pr) => pr.checks.some((c) => prCheckState(c) === "running"))
						}))
						.filter((proj) => proj.prs.length > 0)
				}))
				.filter((ws) => ws.projects.length > 0);
			let body;
			if (failed) {
				body = react.createElement("div", { style: { padding: "6px 4px", fontSize: 12, lineHeight: "16px", color: "var(--dsw-alias-label-secondary)" } }, "PR checks unavailable");
			} else if (payload === null) {
				body = react.createElement("div", { style: { padding: "6px 4px", fontSize: 12, lineHeight: "16px", color: "var(--dsw-alias-label-secondary)" } }, "Loading\u2026");
			} else if (visible.length === 0) {
				return null;
			} else {
				body = react.createElement("div", { style: { maxHeight: 260, overflowY: "auto", overflowX: "hidden", padding: "2px 0 4px" } },
					visible.map((ws) => react.createElement("div", { key: ws.id, style: { marginTop: 2 } },
						react.createElement("div", { style: { padding: "4px 6px 2px", fontSize: 11, fontWeight: 600, letterSpacing: ".02em", color: "var(--dsw-alias-label-primary)" } }, ws.title),
						ws.projects.map((proj) => react.createElement("div", { key: proj.repo, style: { marginLeft: 6 } },
							react.createElement("div", { style: { padding: "2px 6px 0", fontSize: 11, lineHeight: "15px", color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, proj.name),
							proj.prs.map((pr) => react.createElement(PrChecksRow, { key: String(pr.number), pr: pr }))
						))
					))
				);
			}
			return react.createElement("div", { style: { flex: "none", width: "100%", minWidth: 0, margin: "0 -4px", borderTop: "1px solid var(--dsw-alias-border-l2)", marginTop: 6, paddingTop: 2 } },
				react.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8, padding: "8px 4px 2px" } },
					react.createElement("span", { style: { fontSize: 11, fontWeight: 600, letterSpacing: ".06em", textTransform: "uppercase", color: "var(--dsw-alias-label-secondary)" } }, "PR checks")
				),
				body
			);
		}
		//#endregion
		/** Services required by the widget. */
		const inject = ["slots"];
		/** Registers the PR checks widget into the stock sidebar footer slot. */
		function apply(ctx) {
			ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
				name: "sidebar.footer.action",
				id: "pr-checks"
			}, PrChecksWidget));
		}
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
