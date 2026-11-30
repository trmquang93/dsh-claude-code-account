/**
 * Browser half of the Claude Code account plugin: a sidebar entry and a page
 * that lists the signed-in accounts, switches the active one, and adds another
 * through the Claude authorize page.
 *
 * Plain prebuilt client module — the Host serves these bytes directly, so this
 * file must stay a `window.__ModuleLoader__.load({ id, factory })` bundle and
 * may require only the platform seed modules. Everything the page does goes
 * through the `claudeCodeAccounts/*` Typert Remotes; it holds no tokens.
 */
window.__ModuleLoader__.load({
  id: "@trmquang93/dsh-claude-code-account",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var react = require("react");
    var h = react.createElement;

    var PANEL_ID = "claude-accounts";
    var POLL_MS = 5000;

    var COLOR_LABEL = "var(--dsw-alias-label-primary, #1f1f1f)";
    var COLOR_SECONDARY = "var(--dsw-alias-label-secondary, #5c5c5c)";
    var COLOR_BORDER = "var(--dsw-alias-border-l1, rgba(127,127,127,0.22))";
    var COLOR_FILL = "var(--dsw-alias-fill-l1, rgba(127,127,127,0.10))";
    var COLOR_ERROR = "var(--dsw-alias-state-error-primary, #c2410c)";
    var COLOR_OK = "var(--dsw-alias-state-success-primary, #15803d)";
    var COLOR_ACCENT = "var(--dsw-alias-button-primary-fill, #0a7cff)";
    var COLOR_ACCENT_LABEL = "var(--dsw-alias-label-primary-foreground, #ffffff)";

    var ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

    /** Call one `claudeCodeAccounts/*` Remote and unwrap the connection envelope. */
    async function callApi(ctx, method, args) {
      var result = await ctx.connection.rpc.call("/api", "claudeCodeAccounts/" + method, { args: args || {} });
      if (result && result.ok === true) return result.value;
      var failure = result && result.error;
      var message =
        failure && typeof failure === "object"
          ? failure.message || failure.code || JSON.stringify(failure)
          : String(failure);
      throw new Error(message || "request failed");
    }

    function messageOf(error) {
      return String(error && error.message ? error.message : error);
    }

    var buttonBase = {
      border: "1px solid " + COLOR_BORDER,
      background: COLOR_FILL,
      color: COLOR_LABEL,
      borderRadius: "6px",
      padding: "5px 12px",
      fontSize: "13px",
      cursor: "pointer",
    };
    var primaryButton = Object.assign({}, buttonBase, {
      background: COLOR_ACCENT,
      color: COLOR_ACCENT_LABEL,
      borderColor: "transparent",
    });
    var inputStyle = {
      border: "1px solid " + COLOR_BORDER,
      background: "transparent",
      color: COLOR_LABEL,
      borderRadius: "6px",
      padding: "5px 8px",
      fontSize: "13px",
      minWidth: 0,
    };

    function Button(props) {
      var style = props.primary ? primaryButton : buttonBase;
      if (props.disabled) style = Object.assign({}, style, { opacity: 0.5, cursor: "default" });
      return h("button", { type: "button", style: style, disabled: props.disabled, onClick: props.onClick }, props.children);
    }

    function Badge(props) {
      return h(
        "span",
        {
          style: {
            fontSize: "11px",
            padding: "1px 8px",
            borderRadius: "999px",
            border: "1px solid " + (props.color || COLOR_BORDER),
            color: props.color || COLOR_SECONDARY,
          },
        },
        props.children,
      );
    }

    function expiryText(iso) {
      if (!iso) return "";
      var minutes = Math.round((Date.parse(iso) - Date.now()) / 60000);
      if (!isFinite(minutes)) return "";
      if (minutes <= 0) return "token expired, refreshes on next use";
      if (minutes < 120) return "token valid " + minutes + " min";
      return "token valid " + Math.round(minutes / 60) + " h";
    }

    /** One account row. */
    function AccountRow(props) {
      var account = props.account;
      return h(
        "div",
        {
          style: {
            display: "flex",
            alignItems: "center",
            gap: "12px",
            padding: "12px 14px",
            border: "1px solid " + (account.active ? COLOR_ACCENT : COLOR_BORDER),
            borderRadius: "8px",
          },
        },
        h(
          "div",
          { style: { flex: 1, minWidth: 0 } },
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
            h("span", { style: { fontSize: "14px", fontWeight: 600, color: COLOR_LABEL } }, account.account),
            account.subscriptionType ? h(Badge, null, account.subscriptionType) : null,
            account.active ? h(Badge, { color: COLOR_OK }, "Active") : null,
            account.signedIn ? null : h(Badge, { color: COLOR_ERROR }, "Not signed in"),
          ),
          h(
            "div",
            { style: { fontSize: "12px", color: COLOR_SECONDARY, marginTop: "3px", overflowWrap: "anywhere" } },
            [account.email, account.configDir, account.active ? expiryText(props.accessExpiresAt) : ""]
              .filter(Boolean)
              .join(" · "),
          ),
        ),
        account.signedIn && !account.active
          ? h(Button, { disabled: props.busy, onClick: () => props.onSwitch(account.account) }, "Use this account")
          : null,
        account.signedIn && !account.active
          ? h(Button, { disabled: props.busy, onClick: () => props.onRemove(account) }, "Remove")
          : null,
        !account.signedIn ? h(Button, { disabled: props.busy, onClick: () => props.onLogin(account.account) }, "Sign in") : null,
      );
    }

    /** A pending sign-in: the authorize link and the code field. */
    function LoginCard(props) {
      var login = props.login;
      var codeState = react.useState("");
      var code = codeState[0];
      var setCode = codeState[1];
      var waiting = login.state === "awaiting_code" || login.state === "starting";
      var title = "Signing in “" + login.account + "”";
      var body;
      if (waiting || login.state === "submitting") {
        body = [
          h(
            "div",
            { key: "step1", style: { fontSize: "13px", color: COLOR_SECONDARY } },
            "1. Open the Claude page, sign in with the account you want, and click Authorize.",
          ),
          login.url
            ? h(
                "a",
                {
                  key: "link",
                  href: login.url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  style: { fontSize: "13px", color: COLOR_ACCENT, width: "fit-content" },
                },
                "Open Claude authorize page ↗",
              )
            : h("div", { key: "wait", style: { fontSize: "13px", color: COLOR_SECONDARY } }, "Waiting for the link…"),
          h("div", { key: "step2", style: { fontSize: "13px", color: COLOR_SECONDARY } }, "2. Paste the code it shows:"),
          h(
            "div",
            { key: "form", style: { display: "flex", gap: "8px" } },
            h("input", {
              style: Object.assign({}, inputStyle, { flex: 1 }),
              value: code,
              placeholder: "code",
              onChange: (event) => setCode(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter" && code.trim() !== "") props.onSubmit(login.account, code);
              },
            }),
            h(
              Button,
              {
                primary: true,
                disabled: props.busy || code.trim() === "" || login.state === "submitting",
                onClick: () => props.onSubmit(login.account, code),
              },
              login.state === "submitting" ? "Checking…" : "Submit",
            ),
            h(Button, { disabled: props.busy, onClick: () => props.onCancel(login.account) }, "Cancel"),
          ),
          login.message && login.state === "awaiting_code"
            ? h("div", { key: "msg", style: { fontSize: "12px", color: COLOR_ERROR } }, login.message)
            : null,
        ];
      } else {
        body = [
          h(
            "div",
            { key: "msg", style: { fontSize: "13px", color: COLOR_ERROR } },
            login.message || "The sign-in " + login.state + ".",
          ),
          h("div", { key: "dismiss" }, h(Button, { onClick: () => props.onDismiss(login.account) }, "Dismiss")),
        ];
      }
      return h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "12px 14px",
            border: "1px dashed " + COLOR_ACCENT,
            borderRadius: "8px",
          },
        },
        h("div", { style: { fontSize: "14px", fontWeight: 600, color: COLOR_LABEL } }, title),
        body,
      );
    }

    function AddAccount(props) {
      var nameState = react.useState("");
      var name = nameState[0];
      var setName = nameState[1];
      var valid = ACCOUNT_NAME.test(name.trim());
      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "6px" } },
        h("div", { style: { fontSize: "13px", fontWeight: 600, color: COLOR_LABEL } }, "Add an account"),
        h(
          "div",
          { style: { display: "flex", gap: "8px" } },
          h("input", {
            style: Object.assign({}, inputStyle, { flex: 1, maxWidth: "260px" }),
            value: name,
            placeholder: "name, e.g. work",
            onChange: (event) => setName(event.target.value),
            onKeyDown: (event) => {
              if (event.key === "Enter" && valid && !props.busy) {
                props.onLogin(name.trim());
                setName("");
              }
            },
          }),
          h(
            Button,
            {
              primary: true,
              disabled: props.busy || !valid,
              onClick: () => {
                props.onLogin(name.trim());
                setName("");
              },
            },
            "Sign in",
          ),
        ),
        h(
          "div",
          { style: { fontSize: "12px", color: COLOR_SECONDARY } },
          "Letters, digits, - and _. The login is kept in ~/.claude-<name>; your other accounts keep working.",
        ),
      );
    }

    function AccountsPanel(props) {
      var ctx = props.ctx;
      var viewState = react.useState(null);
      var view = viewState[0];
      var setView = viewState[1];
      var errorState = react.useState("");
      var error = errorState[0];
      var setError = errorState[1];
      var busyState = react.useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];
      var dismissedState = react.useState({});
      var dismissed = dismissedState[0];
      var setDismissed = dismissedState[1];

      var refresh = react.useCallback(async () => {
        try {
          setView(await callApi(ctx, "overview"));
          setError("");
        } catch (failure) {
          setError(messageOf(failure));
        }
      }, [ctx]);

      react.useEffect(() => {
        void refresh();
        var timer = setInterval(() => void refresh(), POLL_MS);
        return () => clearInterval(timer);
      }, [refresh]);

      /** Run one mutation, then show the state it left behind. */
      var run = (task) => {
        setBusy(true);
        setError("");
        return task()
          .then((value) => value)
          .catch((failure) => setError(messageOf(failure)))
          .then(async () => {
            await refresh();
            setBusy(false);
          });
      };

      var onLogin = (account) =>
        run(async () => {
          var next = Object.assign({}, dismissed);
          delete next[account];
          setDismissed(next);
          await callApi(ctx, "login", { account: account });
        });
      var onSubmit = (account, code) => run(() => callApi(ctx, "submitCode", { account: account, code: code }));
      var onCancel = (account) => run(() => callApi(ctx, "cancelLogin", { account: account }));
      var onSwitch = (account) => run(() => callApi(ctx, "switchTo", { account: account }));
      var onRemove = (account) => {
        var note =
          "Sign “" + account.account + "” out of Claude Code?\n\n" +
          "Its login is deleted from the keychain, so the Claude Code CLI using " + account.configDir +
          " will be signed out too. Its settings and history stay.";
        if (!window.confirm(note)) return;
        void run(() => callApi(ctx, "remove", { account: account.account }));
      };
      var onDismiss = (account) => {
        var next = Object.assign({}, dismissed);
        next[account] = true;
        setDismissed(next);
      };

      var logins =
        view === null
          ? []
          : view.logins.filter((login) => {
              if (login.state === "done" || login.state === "cancelled" || login.state === "idle") return false;
              return !(dismissed[login.account] === true && (login.state === "failed" || login.state === "expired"));
            });
      var accountRows = view === null ? [] : view.accounts;
      var activeAccount = view === null ? undefined : accountRows.find((entry) => entry.active);

      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0, width: "100%", overflow: "auto" } },
        h(
          "header",
          {
            style: {
              display: "flex",
              alignItems: "center",
              gap: "12px",
              padding: "14px 18px",
              borderBottom: "1px solid " + COLOR_BORDER,
            },
          },
          h("h1", { style: { margin: 0, fontSize: "16px", color: COLOR_LABEL, flex: 1 } }, "Claude accounts"),
          h(
            Button,
            { disabled: busy, onClick: () => run(() => callApi(ctx, "sync")) },
            "Refresh token",
          ),
        ),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "14px", padding: "18px", maxWidth: "720px" } },
          h(
            "div",
            { style: { fontSize: "13px", color: COLOR_SECONDARY } },
            activeAccount
              ? "DSH sends Claude model requests with “" + activeAccount.account + "”. Switching applies to the next request."
              : "No account is active yet. Sign in below.",
          ),
          error ? h("div", { style: { fontSize: "13px", color: COLOR_ERROR, overflowWrap: "anywhere" } }, error) : null,
          view && view.lastError
            ? h("div", { style: { fontSize: "12px", color: COLOR_ERROR, overflowWrap: "anywhere" } }, "Last sync error: " + view.lastError)
            : null,
          view === null && !error ? h("div", { style: { fontSize: "13px", color: COLOR_SECONDARY } }, "Loading…") : null,
          accountRows.map((account) =>
            h(AccountRow, {
              key: account.account,
              account: account,
              accessExpiresAt: view.accessExpiresAt,
              busy: busy,
              onSwitch: onSwitch,
              onRemove: onRemove,
              onLogin: onLogin,
            }),
          ),
          logins.map((login) =>
            h(LoginCard, {
              key: login.account,
              login: login,
              busy: busy,
              onSubmit: onSubmit,
              onCancel: onCancel,
              onDismiss: onDismiss,
            }),
          ),
          h(AddAccount, { busy: busy, onLogin: onLogin }),
        ),
      );
    }

    class PanelErrorBoundary extends react.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error: error };
      }
      componentDidCatch(error) {
        console.error("claude-accounts: panel render failed", error);
      }
      render() {
        if (this.state.error !== null) {
          return h(
            "div",
            { style: { padding: "24px", color: COLOR_ERROR, fontSize: "13px" } },
            "Claude accounts page failed to render: ",
            messageOf(this.state.error),
          );
        }
        return this.props.children;
      }
    }

    function AccountsPage(props) {
      return h(PanelErrorBoundary, null, h(AccountsPanel, props));
    }

    function AccountsIcon() {
      return h(
        "svg",
        {
          width: "16",
          height: "16",
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "1.3",
          "aria-hidden": "true",
        },
        h("circle", { cx: "6", cy: "5.5", r: "2.3" }),
        h("path", { d: "M2 13c0-2.2 1.8-3.8 4-3.8s4 1.6 4 3.8" }),
        h("circle", { cx: "11.5", cy: "6.5", r: "1.8" }),
        h("path", { d: "M11 9.4c1.9 0 3 1.2 3 3" }),
      );
    }

    /** Register into a slot without letting a fault abort client boot. */
    function mountSlot(ctx, slot, register) {
      ctx.slots.inject(slot, () => {
        try {
          return register();
        } catch (error) {
          console.error("claude-accounts: '" + slot + "' registration failed:", error);
          return () => {};
        }
      });
    }

    /**
     * Mount the browser half.
     * @param ctx - client context with slots and connection.
     */
    function apply(ctx) {
      mountSlot(ctx, "main", () =>
        ctx.slots.register(
          { name: "main", key: PANEL_ID, inject: () => ({ ctx: ctx }) },
          AccountsPage,
        ),
      );
      mountSlot(ctx, "sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 17, label: () => "Claude accounts" },
          AccountsIcon,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = ["slots", "connection"];
    exports.PANEL_ID = PANEL_ID;
    return module.exports;
  },
});
