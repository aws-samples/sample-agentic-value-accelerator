/**
 * Audit Trail side panel.
 *
 * Polls the read-only GET /audit endpoint (same API Gateway as the agent proxy)
 * and renders the "who -> tool -> decision -> trace" trail the agent and API
 * authorizer emit to CloudWatch. This is the live, server-side proof that
 * end-to-end attribution survives regardless of identity provider.
 */

(function () {
  // Derive the audit endpoint from the configured agentcore endpoint by
  // swapping the trailing path for /audit (same API Gateway base).
  function auditEndpoint() {
    // ConfigAccessor is module-scoped (not on window), so read the global
    // APP_CONFIG directly; fall back to ConfigAccessor if it happens to exist.
    const api =
      (window.APP_CONFIG && window.APP_CONFIG.api && window.APP_CONFIG.api.agentcoreEndpoint) ||
      (typeof ConfigAccessor !== "undefined" && ConfigAccessor.getApiConfig().agentcoreEndpoint) ||
      "";
    if (!api) return "";
    try {
      const u = new URL(api);
      u.pathname = "/audit";
      u.search = "";
      return u.toString();
    } catch (_) {
      return api.replace(/\/[^/]*$/, "") + "/audit";
    }
  }

  const DECISION_META = {
    success:          { cls: "ok",    label: "SUCCESS" },
    allow:            { cls: "ok",    label: "ALLOW" },
    requested:        { cls: "info",  label: "REQUESTED" },
    consent_required: { cls: "warn",  label: "CONSENT REQUIRED" },
    blocked:          { cls: "deny",  label: "BLOCKED" },
    deny:             { cls: "deny",  label: "DENY" },
  };

  const ACTION_LABEL = {
    "tool.invoke": "tool call",
    "oauth.delegated": "delegated auth",
    "api.authorize": "API authz",
  };

  function fmtTime(ms) {
    const d = new Date(ms);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function render(events) {
    const list = document.getElementById("audit-list");
    const empty = document.getElementById("audit-empty");
    if (!list) return;
    list.innerHTML = "";
    if (!events || events.length === 0) {
      if (empty) empty.style.display = "block";
      return;
    }
    if (empty) empty.style.display = "none";

    for (const e of events) {
      const meta = DECISION_META[e.decision] || { cls: "info", label: (e.decision || "").toUpperCase() };
      const who = e.userEmail && e.userEmail !== "unknown-user"
        ? e.userEmail
        : (e.userEmail === "unknown-user" ? "unknown (no user token)" : "—");

      const item = document.createElement("div");
      item.className = "audit-item " + meta.cls;
      item.innerHTML = `
        <div class="audit-row1">
          <span class="audit-decision ${meta.cls}">${meta.label}</span>
          <span class="audit-time">${fmtTime(e.timestamp)}</span>
        </div>
        <div class="audit-row2">
          <span class="audit-user" title="Cognito identity">${escapeHtml(who)}</span>
          <span class="audit-arrow">&rarr;</span>
          <span class="audit-tool" title="${escapeHtml(ACTION_LABEL[e.action] || e.action)}">${escapeHtml(e.tool || "")}</span>
        </div>
        ${e.traceId ? `<div class="audit-trace" title="OpenTelemetry trace id (correlates agent &rarr; gateway &rarr; API)">trace ${escapeHtml(e.traceId.slice(0, 16))}…</div>` : ""}
      `;
      list.appendChild(item);
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function poll() {
    const url = auditEndpoint();
    const status = document.getElementById("audit-status");
    if (!url) {
      if (status) status.textContent = "no endpoint";
      return;
    }
    try {
      const resp = await fetch(url + "?limit=40", { method: "GET" });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const data = await resp.json();
      render(data.events || []);
      if (status) status.textContent = `${data.count} event${data.count === 1 ? "" : "s"} · last ${data.lookbackMinutes}m`;
    } catch (err) {
      if (status) status.textContent = "unavailable";
      console.warn("audit poll failed:", err);
    }
  }

  function start() {
    poll();
    setInterval(poll, 5000); // refresh every 5s
    const refresh = document.getElementById("audit-refresh");
    if (refresh) refresh.addEventListener("click", poll);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }

  // expose for manual refresh after a chat turn
  window.refreshAuditTrail = poll;
})();
