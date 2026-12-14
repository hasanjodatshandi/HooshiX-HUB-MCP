import type Provider from "oidc-provider";
import type { Account } from "../domain/accounts.js";
import type { IdentityConfig } from "../config.js";
import { allowedResource, CHATGPT_CLIENT } from "./provider.js";

type Session = Awaited<ReturnType<Provider["interactionDetails"]>>;
const strings = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string")
    : [];
const OIDC = ["openid", "profile", "email", "offline_access"];
function requests(details: Session, cfg: IdentityConfig) {
  const prompt = details.prompt.details;
  const client = String(details.params.client_id);
  const resource = allowedResource(cfg, client);
  const missing = prompt.missingResourceScopes;
  const wanted =
    resource &&
    missing &&
    typeof missing === "object" &&
    !Array.isArray(missing)
      ? strings((missing as Record<string, unknown>)[resource])
      : [];
  return {
    client,
    resource,
    wanted,
    oidc: strings(prompt.missingOIDCScope),
    claims: strings(prompt.missingOIDCClaims),
  };
}
export function displayedPermissions(
  details: Session,
  cfg: IdentityConfig,
  account: Account,
) {
  const q = requests(details, cfg);
  return [
    ...new Set([
      ...q.oidc.filter((s) => OIDC.includes(s)),
      ...(q.client === CHATGPT_CLIENT ? ["offline_access"] : []),
      ...q.wanted.filter((x) => account.permissions.includes(x)),
    ]),
  ];
}
export async function consentGrant(
  provider: Provider,
  details: Session,
  cfg: IdentityConfig,
  account: Account,
) {
  const q = requests(details, cfg);
  const current = details.grantId
    ? await provider.Grant.find(details.grantId)
    : undefined;
  if (
    current &&
    (current.accountId !== account.id || current.clientId !== q.client)
  )
    throw new Error("Grant account or client mismatch");
  const grant =
    current ??
    new provider.Grant({ accountId: account.id, clientId: q.client });
  const scopes = q.oidc.filter((x) => OIDC.includes(x));
  if (q.client === CHATGPT_CLIENT && !scopes.includes("offline_access"))
    scopes.push("offline_access");
  if (scopes.length) grant.addOIDCScope(scopes.join(" "));
  const claims = q.claims.filter((x) =>
    ["sub", "name", "email", "email_verified"].includes(x),
  );
  if (claims.length) grant.addOIDCClaims(claims);
  if (q.resource && q.wanted.length) {
    const accepted = q.wanted.filter((x) => account.permissions.includes(x));
    const denied = q.wanted.filter((x) => !account.permissions.includes(x));
    if (accepted.length) grant.addResourceScope(q.resource, accepted);
    if (denied.length) grant.rejectResourceScope(q.resource, denied);
  }
  return grant.save();
}
