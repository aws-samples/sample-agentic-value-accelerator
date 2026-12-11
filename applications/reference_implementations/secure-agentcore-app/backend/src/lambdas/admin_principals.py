"""
Lambda function backing the admin access-visualization/edit page.

GET  /admin/principals                   — list customers, admin users, and the agent
POST /admin/principals/{username}/role    — move a user between Customer/Admin
POST /admin/principals/{username}/scope   — grant/revoke the agent's gateway scope

Admin-only access is enforced by the EXISTING authorizer/policy layer
(authorization_policy.py): a Customer's resource pattern never matches
/admin/*, so API Gateway denies a Customer before this function is ever
invoked. This function does not re-check the caller's own role — that
would be a second, easy-to-drift copy of the same rule.

Editing the agent's scope is a structurally different, riskier operation
than a human's group toggle (see the identity-access-governance plan):
`UpdateUserPoolClient` replaces the ENTIRE client config, Cognito validates
only that the scope string is well-formed (not that the agent still works
without it), and a dropped scope doesn't break anything until the agent's
NEXT token request — possibly long after the edit, nowhere near the admin
page. `update_agent_scope` below closes that gap itself: it tests the
change with a real token request immediately after applying it, and rolls
back to the exact prior config if the result doesn't match what was asked
for, rather than leaving a silently-broken client for the agent to discover
on its own.
"""

import base64
import json
import logging
import os

import boto3
import requests
from botocore.exceptions import ClientError

logger = logging.getLogger()
logger.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

cognito = boto3.client("cognito-idp")

USER_POOL_ID = os.environ.get("COGNITO_USER_POOL_ID", "")
CUSTOMER_GROUP_NAME = os.environ.get("CUSTOMER_GROUP_NAME", "Customer")
ADMIN_GROUP_NAME = os.environ.get("ADMIN_GROUP_NAME", "Admin")
AGENT_CLIENT_ID = os.environ.get("AGENT_CLIENT_ID", "")
AGENT_GATEWAY_SCOPE = os.environ.get("AGENT_GATEWAY_SCOPE", "")
COGNITO_DOMAIN = os.environ.get("COGNITO_DOMAIN", "").rstrip("/")

_MANAGED_GROUPS = (CUSTOMER_GROUP_NAME, ADMIN_GROUP_NAME)
_AGENT_USERNAME = "order-management-agent"

# How long to wait for Cognito's token endpoint when verifying a scope
# change. Short — this is a synchronous call inside an admin's edit action,
# not a background job, and a hung token endpoint shouldn't hang the page.
_TOKEN_TEST_TIMEOUT_S = 10

_CORS_HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
}


def _response(status_code, body):
    return {
        "statusCode": status_code,
        "headers": _CORS_HEADERS,
        "body": json.dumps(body),
    }


def _describe_agent_client():
    """Full current config for the agent's M2M app client, incl. its secret
    (DescribeUserPoolClient returns ClientSecret for a confidential client —
    no separate Secrets Manager read needed)."""
    resp = cognito.describe_user_pool_client(
        UserPoolId=USER_POOL_ID, ClientId=AGENT_CLIENT_ID
    )
    return resp["UserPoolClient"]


def _agent_enabled(client_config=None):
    """Whether the agent's gateway scope is currently granted."""
    try:
        client_config = client_config or _describe_agent_client()
    except ClientError as err:
        logger.warning("describe_user_pool_client for agent failed: %s", err)
        return None
    return AGENT_GATEWAY_SCOPE in (client_config.get("AllowedOAuthScopes") or [])


def _agent_principal():
    return {
        "username": _AGENT_USERNAME,
        "type": "agent",
        "role": None,
        "scope": AGENT_GATEWAY_SCOPE,
        "clientId": AGENT_CLIENT_ID,
        "enabled": _agent_enabled(),
        "editable": True,
    }


def _list_cognito_users():
    """All users in the pool, paginated. A demo-sized pool; a real deployment
    with many thousands of users would want ListUsersInGroup x2 instead of a
    full scan, but this also surfaces users not yet in either group."""
    users = []
    kwargs = {"UserPoolId": USER_POOL_ID}
    while True:
        resp = cognito.list_users(**kwargs)
        users.extend(resp.get("Users", []))
        token = resp.get("PaginationToken")
        if not token:
            break
        kwargs["PaginationToken"] = token
    return users


def _username_and_email(user):
    username = user.get("Username", "")
    email = username
    for attr in user.get("Attributes", []):
        if attr.get("Name") == "email":
            email = attr.get("Value", username)
            break
    return username, email


def _role_for_user(username):
    """The one group, among the two this page manages, a user belongs to.

    None if the user isn't in either yet (a newly-created account before an
    admin has assigned a role) — the UI surfaces this as "no role" rather
    than guessing one.
    """
    try:
        resp = cognito.admin_list_groups_for_user(
            UserPoolId=USER_POOL_ID, Username=username
        )
    except ClientError as err:
        logger.warning("admin_list_groups_for_user(%s) failed: %s", username, err)
        return None
    group_names = {g.get("GroupName") for g in resp.get("Groups", [])}
    if ADMIN_GROUP_NAME in group_names:
        return ADMIN_GROUP_NAME
    if CUSTOMER_GROUP_NAME in group_names:
        return CUSTOMER_GROUP_NAME
    return None


def list_principals():
    principals = []
    for user in _list_cognito_users():
        username, email = _username_and_email(user)
        principals.append(
            {
                "username": username,
                "email": email,
                "type": "human",
                "role": _role_for_user(username),
                "editable": True,
            }
        )
    principals.append(_agent_principal())
    return _response(200, {"principals": principals})


def update_principal_role(username, role):
    if role not in _MANAGED_GROUPS:
        return _response(
            400, {"message": f"role must be one of {_MANAGED_GROUPS}", "role": role}
        )

    # Remove from whichever managed group the user currently holds, then add
    # to the target one. admin_remove_user_from_group is a no-op (not an
    # error) if the user wasn't in that group, so this is safe to call
    # unconditionally for both groups rather than looking the current one up
    # first — one fewer round trip, same result.
    for group in _MANAGED_GROUPS:
        if group == role:
            continue
        try:
            cognito.admin_remove_user_from_group(
                UserPoolId=USER_POOL_ID, Username=username, GroupName=group
            )
        except ClientError as err:
            logger.warning(
                "admin_remove_user_from_group(%s, %s) failed: %s",
                username, group, err,
            )

    try:
        cognito.admin_add_user_to_group(
            UserPoolId=USER_POOL_ID, Username=username, GroupName=role
        )
    except ClientError as err:
        logger.error("admin_add_user_to_group(%s, %s) failed: %s", username, role, err)
        return _response(
            502, {"message": "Failed to update role", "error": str(err)}
        )

    return _response(200, {"username": username, "role": role})


# --- agent scope editing -----------------------------------------------

# UpdateUserPoolClient's parameter set is NOT identical to what
# DescribeUserPoolClient returns (ClientSecret, CreationDate,
# LastModifiedDate are read-only / not accepted on update); passing the
# describe response straight back would raise an UnexpectedParameter error.
# This is the one allowlist of fields worth round-tripping for this client —
# add to it if a future change needs another property preserved.
_UPDATABLE_CLIENT_FIELDS = (
    "ClientName",
    "RefreshTokenValidity",
    "ExplicitAuthFlows",
    "SupportedIdentityProviders",
    "CallbackURLs",
    "LogoutURLs",
    "AllowedOAuthFlows",
    "AllowedOAuthScopes",
    "AllowedOAuthFlowsUserPoolClient",
    "PreventUserExistenceErrors",
    "EnableTokenRevocation",
    "EnablePropagateAdditionalUserContextData",
)


def _updatable_fields(client_config):
    return {k: v for k, v in client_config.items() if k in _UPDATABLE_CLIENT_FIELDS}


def _apply_agent_client_config(fields):
    cognito.update_user_pool_client(
        UserPoolId=USER_POOL_ID, ClientId=AGENT_CLIENT_ID, **fields
    )


def _request_agent_token(client_secret, scope):
    """Real client-credentials token request against Cognito's own OAuth2
    token endpoint — not a boto3 call; Cognito doesn't expose this grant
    through InitiateAuth/AdminInitiateAuth (those are user-flow APIs).

    Returns "granted" (200, a token came back), "denied" (400 invalid_scope
    — Cognito explicitly refused this scope for this client), or
    "inconclusive" (anything else: timeout, 5xx, unexpected body) — kept
    distinct from "denied" so a transient network blip is never mistaken
    for "the scope change didn't take," which would trigger a needless
    rollback of a perfectly good edit.
    """
    if not COGNITO_DOMAIN:
        return "inconclusive"
    basic = base64.b64encode(f"{AGENT_CLIENT_ID}:{client_secret}".encode()).decode()
    try:
        resp = requests.post(
            f"{COGNITO_DOMAIN}/oauth2/token",
            headers={
                "Authorization": f"Basic {basic}",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            data={"grant_type": "client_credentials", "scope": scope},
            timeout=_TOKEN_TEST_TIMEOUT_S,
        )
    except requests.RequestException as err:
        logger.warning("agent token test request failed: %s", err)
        return "inconclusive"

    if resp.status_code == 200 and "access_token" in (resp.json() if resp.content else {}):
        return "granted"
    if resp.status_code == 400:
        # Any 4xx here means Cognito refused the grant — "denied" regardless
        # of the specific error code. Disabling the scope can surface as
        # invalid_scope, but disabling it the way Cognito actually requires
        # (AllowedOAuthFlowsUserPoolClient=False, since it rejects an empty
        # scope list under flows still nominally on — see update_agent_scope)
        # turns the whole client_credentials grant off for this client,
        # which Cognito reports as unauthorized_client instead. Both mean
        # the same thing from here: the agent cannot get this token.
        return "denied"
    logger.warning(
        "agent token test got an unexpected response: %s %s", resp.status_code, resp.text[:300]
    )
    return "inconclusive"


def update_agent_scope(enabled: bool):
    try:
        before = _describe_agent_client()
    except ClientError as err:
        logger.error("describe_user_pool_client for agent failed: %s", err)
        return _response(502, {"message": "Failed to read the agent's current configuration"})

    client_secret = before.get("ClientSecret", "")
    current_scopes = list(before.get("AllowedOAuthScopes") or [])
    was_enabled = AGENT_GATEWAY_SCOPE in current_scopes

    if enabled == was_enabled:
        # Already in the requested state — nothing to apply or verify.
        return _response(200, {"username": _AGENT_USERNAME, "enabled": enabled})

    before_fields = _updatable_fields(before)
    after_fields = dict(before_fields)
    if enabled:
        after_fields["AllowedOAuthScopes"] = sorted(set(current_scopes) | {AGENT_GATEWAY_SCOPE})
        after_fields["AllowedOAuthFlowsUserPoolClient"] = True
        after_fields["AllowedOAuthFlows"] = sorted(
            set(before.get("AllowedOAuthFlows") or []) | {"client_credentials"}
        )
    else:
        # Cognito rejects AllowedOAuthScopes=[] while
        # AllowedOAuthFlowsUserPoolClient is True ("AllowedOAuthFlows and
        # AllowedOAuthScopes are required if user pool client is allowed to
        # use OAuth flows") — confirmed against the real API, not assumed.
        # With only one scope on this resource server, there's no second
        # scope to fall back to, so "disabled" has to mean turning OAuth
        # flows off for the client entirely, not just emptying the scope
        # list under flows that are still nominally on.
        after_fields["AllowedOAuthScopes"] = [s for s in current_scopes if s != AGENT_GATEWAY_SCOPE]
        after_fields["AllowedOAuthFlowsUserPoolClient"] = False
        after_fields["AllowedOAuthFlows"] = []

    try:
        _apply_agent_client_config(after_fields)
    except ClientError as err:
        logger.error("update_user_pool_client (apply) failed: %s", err)
        return _response(502, {"message": "Failed to update the agent's scope", "error": str(err)})

    # Verify with a REAL token request — the whole reason this function
    # exists instead of just calling update_user_pool_client directly. See
    # the module docstring: Cognito validates the scope string's shape, not
    # whether this change leaves the agent working.
    result = _request_agent_token(client_secret, AGENT_GATEWAY_SCOPE)
    expected = "granted" if enabled else "denied"

    if result == expected:
        return _response(200, {"username": _AGENT_USERNAME, "enabled": enabled})

    if result == "inconclusive":
        # The edit DID apply — Cognito accepted it — but the verification
        # call itself didn't give a clear answer (network blip, timeout).
        # Report this distinctly from a confirmed failure: the change is
        # live, just unconfirmed, so the admin can re-check rather than be
        # told the edit silently failed when it didn't.
        return _response(
            207,
            {
                "username": _AGENT_USERNAME,
                "enabled": enabled,
                "verified": False,
                "message": "Change applied, but verifying it against Cognito's token endpoint didn't get a clear answer. Re-check before relying on it.",
            },
        )

    # The verification call gave a DEFINITE answer and it's the wrong one —
    # roll back to the exact prior config rather than leave the agent in a
    # state nobody confirmed actually works.
    try:
        _apply_agent_client_config(before_fields)
    except ClientError as err:
        logger.error("update_user_pool_client (rollback) failed: %s", err)
        return _response(
            502,
            {
                "message": (
                    "Scope change did not take effect as expected, AND the "
                    "automatic rollback failed — the agent's client is now "
                    "in an unconfirmed state. Check it directly in Cognito."
                ),
                "error": str(err),
            },
        )

    return _response(
        502,
        {
            "message": (
                f"Scope change was applied but verification showed it did not "
                f"take effect (expected '{expected}', got '{result}') — rolled "
                f"back to the previous configuration automatically."
            ),
        },
    )


def lambda_handler(event, context):
    method = event.get("httpMethod", "")
    resource = event.get("resource", "")
    try:
        if method == "GET":
            return list_principals()

        if method == "POST":
            path_params = event.get("pathParameters") or {}
            username = path_params.get("username", "")
            if not username:
                return _response(400, {"message": "username is required"})
            try:
                body = json.loads(event.get("body") or "{}")
            except json.JSONDecodeError:
                return _response(400, {"message": "Invalid JSON body"})

            if resource.endswith("/scope"):
                if username != _AGENT_USERNAME:
                    return _response(400, {"message": "scope edits apply only to the agent"})
                enabled = body.get("enabled")
                if not isinstance(enabled, bool):
                    return _response(400, {"message": "'enabled' must be a boolean"})
                return update_agent_scope(enabled)

            role = body.get("role", "")
            return update_principal_role(username, role)

        return _response(405, {"message": f"Unsupported method: {method}"})
    except Exception as err:  # noqa: BLE001 — fail closed with a safe message
        logger.exception("admin_principals handler failed")
        return _response(500, {"message": "Internal error", "error": str(err)})
