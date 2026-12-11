/**
 * Access Admin page — visualize and edit who (customers, admin users, the
 * agent) has access to the Orders API.
 *
 * This page's own gating (sign-in required, Admin-group required) is UX
 * only. The real enforcement is server-side: a Customer-role token is
 * already refused on /admin/* by the existing authorizer/policy layer
 * (authorization_policy.py) — this page just avoids showing a graph/editor
 * nobody but an Admin could use anyway.
 *
 * Built with Cytoscape.js (vanilla JS, no framework) to match this app's
 * no-bundler style — see auth.js's header comment for the same rationale
 * applied to the MSAL->Cognito swap.
 */

(function () {
  const ADMIN_GROUP = "Admin";
  const ROLE_COLORS = {
    Admin: "#fbbf24",
    Customer: "#38bdf8",
    agent: "#a78bfa",
    unassigned: "#64748b",
  };

  let cy = null;
  let principalsById = {};
  let selectedUsername = null;

  // -------------------------------------------------------------------
  // Config / auth helpers
  // -------------------------------------------------------------------

  function adminEndpoint() {
    const api = ConfigAccessor.getApiConfig();
    return api.adminEndpoint || "";
  }

  function currentGroups() {
    const account = getActiveAccount();
    if (!account) return null;
    const claims = account.idTokenClaims || {};
    return claims["cognito:groups"] || [];
  }

  async function authHeader() {
    const tokens = await getAccessToken();
    return { Authorization: `Bearer ${tokens.accessToken}` };
  }

  // -------------------------------------------------------------------
  // Gate: exactly one of signin-prompt / denied / content is shown
  // -------------------------------------------------------------------

  function showGate(which, detail) {
    const nodes = {
      signin: document.getElementById("admin-signin-prompt"),
      denied: document.getElementById("admin-denied"),
      content: document.getElementById("admin-content"),
    };
    for (const key of Object.keys(nodes)) {
      if (nodes[key]) nodes[key].style.display = key === which ? "block" : "none";
    }
    if (which === "denied" && detail) {
      const el = document.getElementById("admin-denied-detail");
      if (el) el.textContent = detail;
    }
  }

  async function checkGateAndLoad() {
    const account = getActiveAccount();
    if (!account) {
      showGate("signin");
      return;
    }
    const groups = currentGroups();
    if (!groups.includes(ADMIN_GROUP)) {
      showGate(
        "denied",
        `Signed in as ${account.name || account.username}, in group(s): ${
          groups.length ? groups.join(", ") : "none"
        }.`
      );
      return;
    }
    showGate("content");
    await loadPrincipals();
  }

  // -------------------------------------------------------------------
  // Data load + graph render
  // -------------------------------------------------------------------

  function setStatus(text) {
    const el = document.getElementById("admin-status");
    if (el) el.textContent = text;
  }

  async function loadPrincipals() {
    const endpoint = adminEndpoint();
    if (!endpoint) {
      setStatus("admin endpoint not configured");
      return;
    }
    setStatus("loading…");
    try {
      const headers = await authHeader();
      const resp = await fetch(endpoint, { method: "GET", headers });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const principals = data.principals || [];
      principalsById = {};
      for (const p of principals) principalsById[p.username] = p;
      renderGraph(principals);
      setStatus(`${principals.length} principal${principals.length === 1 ? "" : "s"}`);
    } catch (err) {
      console.error("Failed to load principals:", err);
      setStatus("failed to load — see console");
    }
  }

  function roleColor(principal) {
    if (principal.type === "agent") {
      // Reuses the "no role yet" gray for a disabled agent — same meaning
      // (no access), no new legend entry needed.
      return principal.enabled === false ? ROLE_COLORS.unassigned : ROLE_COLORS.agent;
    }
    return ROLE_COLORS[principal.role] || ROLE_COLORS.unassigned;
  }

  function renderGraph(principals) {
    const container = document.getElementById("admin-graph");
    if (!container || typeof cytoscape === "undefined") return;

    const elements = [
      { data: { id: "orders-api", label: "Orders API" }, classes: "resource-node" },
    ];
    for (const p of principals) {
      elements.push({
        data: { id: p.username, label: p.email || p.username, role: p.role },
        classes: p.type === "agent" ? "agent-node" : "human-node",
      });
      elements.push({ data: { id: `${p.username}->orders-api`, source: p.username, target: "orders-api" } });
    }

    if (cy) {
      cy.destroy();
    }

    cy = cytoscape({
      container,
      elements,
      style: [
        {
          selector: "node",
          style: {
            label: "data(label)",
            color: "#e2e8f0",
            "font-size": 11,
            "text-valign": "bottom",
            "text-margin-y": 6,
            "background-color": (el) =>
              el.hasClass("resource-node")
                ? "#22d3ee"
                : roleColor(principalsById[el.id()] || {}),
            shape: (el) => (el.hasClass("agent-node") ? "diamond" : "ellipse"),
            width: (el) => (el.hasClass("resource-node") ? 54 : 36),
            height: (el) => (el.hasClass("resource-node") ? 54 : 36),
            "border-width": 2,
            "border-color": "rgba(148, 163, 184, 0.5)",
          },
        },
        {
          selector: "edge",
          style: {
            width: 1.5,
            "line-color": "rgba(148, 163, 184, 0.4)",
            "curve-style": "bezier",
            "target-arrow-shape": "triangle",
            "target-arrow-color": "rgba(148, 163, 184, 0.4)",
          },
        },
      ],
      layout: { name: "concentric", concentric: (el) => (el.hasClass("resource-node") ? 2 : 1), levelWidth: () => 1 },
      userZoomingEnabled: true,
      userPanningEnabled: true,
      boxSelectionEnabled: false,
    });

    cy.on("tap", "node", (evt) => {
      const id = evt.target.id();
      if (id === "orders-api") return;
      selectPrincipal(id);
    });
  }

  // -------------------------------------------------------------------
  // Edit panel
  // -------------------------------------------------------------------

  function selectPrincipal(username) {
    selectedUsername = username;
    const principal = principalsById[username];
    if (!principal) return;

    document.getElementById("admin-edit-empty").style.display = "none";
    document.getElementById("admin-edit-form").style.display = "block";
    document.getElementById("admin-edit-title").textContent = principal.email || principal.username;
    document.getElementById("admin-edit-error").style.display = "none";

    const humanBox = document.getElementById("admin-edit-human");
    const agentBox = document.getElementById("admin-edit-agent");

    if (principal.type === "agent") {
      humanBox.style.display = "none";
      agentBox.style.display = "block";
      document.getElementById("admin-edit-sub").textContent = "Agent";
      document.getElementById("admin-agent-scope").textContent = principal.scope || "(none)";
      document.getElementById("admin-agent-client").textContent = principal.clientId || "(none)";
      document.getElementById("admin-agent-enabled").value = principal.enabled === false ? "false" : "true";
      document.getElementById("admin-agent-error").style.display = "none";
    } else {
      agentBox.style.display = "none";
      humanBox.style.display = "block";
      document.getElementById("admin-edit-sub").textContent = principal.role
        ? `Currently: ${principal.role}`
        : "No role assigned yet";
      const select = document.getElementById("admin-role-select");
      select.value = principal.role || "Customer";
    }
  }

  async function saveRole() {
    if (!selectedUsername) return;
    const role = document.getElementById("admin-role-select").value;
    const errorEl = document.getElementById("admin-edit-error");
    errorEl.style.display = "none";

    try {
      const headers = await authHeader();
      const resp = await fetch(
        `${adminEndpoint()}/${encodeURIComponent(selectedUsername)}/role`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ role }),
        }
      );
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        throw new Error(body.message || `HTTP ${resp.status}`);
      }
      // Re-fetch rather than patch locally — the source of truth is Cognito
      // group membership, and this keeps the graph honest after any
      // concurrent edit from another admin session.
      await loadPrincipals();
      selectPrincipal(selectedUsername);
    } catch (err) {
      console.error("Failed to update role:", err);
      errorEl.textContent = err.message || "Failed to update role.";
      errorEl.style.display = "block";
    }
  }

  async function saveAgentScope() {
    if (!selectedUsername) return;
    const enabled = document.getElementById("admin-agent-enabled").value === "true";
    const errorEl = document.getElementById("admin-agent-error");
    errorEl.style.display = "none";

    // A disable is consequential enough (breaks the agent's tool calls
    // until re-enabled) to ask first, rather than a bare click.
    if (!enabled && !window.confirm("Disable the agent's gateway access? Its tool calls will stop working until re-enabled.")) {
      return;
    }

    try {
      const headers = await authHeader();
      const resp = await fetch(
        `${adminEndpoint()}/${encodeURIComponent(selectedUsername)}/scope`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
        }
      );
      const body = await resp.json().catch(() => ({}));

      if (!resp.ok && resp.status !== 207) {
        throw new Error(body.message || `HTTP ${resp.status}`);
      }

      // selectPrincipal() resets admin-agent-error, so show the 207
      // "applied but unverified" warning AFTER it, not before — otherwise
      // the refresh below would clear it immediately.
      await loadPrincipals();
      selectPrincipal(selectedUsername);
      if (resp.status === 207) {
        errorEl.textContent = body.message || "Applied, but not verified — re-check before relying on it.";
        errorEl.style.display = "block";
      }
    } catch (err) {
      console.error("Failed to update agent scope:", err);
      errorEl.textContent = err.message || "Failed to update agent scope.";
      errorEl.style.display = "block";
    }
  }

  // -------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------

  function start() {
    const saveBtn = document.getElementById("admin-save-role");
    if (saveBtn) saveBtn.addEventListener("click", saveRole);
    const saveAgentBtn = document.getElementById("admin-save-agent-scope");
    if (saveAgentBtn) saveAgentBtn.addEventListener("click", saveAgentScope);

    // No race with auth.js's own async handleRedirect() here: Cognito's
    // redirectUri is fixed to the app root (index.html), so a sign-in
    // started from this page always completes on index.html, not here —
    // by the time a signed-in user is actually looking at admin.html,
    // their tokens are already in sessionStorage and getActiveAccount()
    // resolves synchronously. The tradeoff is a sign-in from this page
    // lands you back on the chat page rather than back here; fine for v1.
    checkGateAndLoad();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
