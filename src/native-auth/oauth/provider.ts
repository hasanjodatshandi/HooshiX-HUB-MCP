import Provider, {
  errors,
  interactionPolicy,
  type KoaContextWithOIDC,
  type Configuration,
  type Client,
  type ClientMetadata,
} from "oidc-provider";
import type { NativeAuthStore } from "../infrastructure/sqlite-store.js";
import type { AccountService } from "../application/account-service.js";
import { oauthAdapter } from "../infrastructure/oidc-adapter.js";
import type { IdentityKeys } from "../infrastructure/keys.js";
import type { IdentityConfig } from "../config.js";
import type { DeviceTabProof } from "./device-tab-proof.js";
import { ACCOUNT_SCOPES, DEVICE_PAIR, MCP_SCOPES } from "../domain/accounts.js";

export const CHATGPT_CLIENT = "hooshix-chatgpt";
export const DEVICE_CLIENT = "hooshix-device";
export const APPROVAL_CLIENT = "hooshix-browser-approval";
export const JWT_AGE_SECONDS = 240;
// Offline retention is a consented, client-specific OAuth policy. It never widens MCP scopes.
const hasChatGptOfflineConsent = (ctx: KoaContextWithOIDC) =>
  ctx.oidc.grant
    ?.getOIDCScopeFiltered(["offline_access"])
    .split(" ")
    .includes("offline_access") === true;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export function allowedResource(cfg: IdentityConfig, clientId: string) {
  if (clientId === CHATGPT_CLIENT) return cfg.origin + "/mcp";
  if (clientId === DEVICE_CLIENT) return cfg.origin + "/pair/oauth";
  return undefined;
}
function makeClients(cfg: IdentityConfig): ClientMetadata[] {
  const result: ClientMetadata[] = [
    {
      client_id: DEVICE_CLIENT,
      client_name: "HooshiX VS Code",
      token_endpoint_auth_method: "none",
      grant_types: [DEVICE_GRANT],
      response_types: [],
      id_token_signed_response_alg: "ES256",
    },
  ];
  if (cfg.chatGptRedirects.length)
    result.push({
      client_id: CHATGPT_CLIENT,
      client_name: "ChatGPT",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      redirect_uris: cfg.chatGptRedirects,
      id_token_signed_response_alg: "ES256",
    });
  if (cfg.approvalRedirects.length)
    result.push({
      client_id: APPROVAL_CLIENT,
      client_name: "HooshiX Browser Approval",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      redirect_uris: cfg.approvalRedirects,
      id_token_signed_response_alg: "ES256",
    });
  return result;
}
export function buildProvider(
  cfg: IdentityConfig,
  store: NativeAuthStore,
  accounts: AccountService,
  keys: IdentityKeys,
  deviceProof: DeviceTabProof,
  devicePages: Pick<
    NonNullable<NonNullable<Configuration["features"]>["deviceFlow"]>,
    "userCodeInputSource" | "userCodeConfirmSource" | "successSource"
  >,
) {
  const policy = interactionPolicy.base();
  policy
    .get("consent")!
    .checks.add(
      new interactionPolicy.Check(
        "hooshix_chatgpt_offline_consent",
        "ChatGPT connection renewal requires user consent",
        "consent_required",
        (ctx) =>
          ctx.oidc.client?.clientId === CHATGPT_CLIENT &&
          !hasChatGptOfflineConsent(ctx),
      ),
    );
  const settings: Configuration = {
    adapter: (name) => oauthAdapter(store.db, name, deviceProof.forSession),
    clients: makeClients(cfg),
    jwks: keys.jwks,
    cookies: {
      keys: keys.cookieKeys,
      long: { secure: cfg.secure, sameSite: "lax" },
      short: { secure: cfg.secure, sameSite: "lax" },
    },
    pkce: { required: () => true },
    clientBasedCORS: (_ctx, origin) => origin === cfg.origin,
    scopes: ["openid", "profile", "email", "offline_access"],
    claims: {
      openid: ["sub"],
      profile: ["name"],
      email: ["email", "email_verified"],
    },
    interactions: {
      policy,
      url: (_ctx, details) => cfg.prefix + "/interaction/" + details.uid,
    },
    findAccount: async (_ctx, id) => {
      const a = await accounts.account(id);
      if (!a?.active) return undefined;
      return {
        accountId: id,
        claims: async () => ({
          sub: id,
          name: a.name,
          email: a.email,
          email_verified: await store.emailVerified(id),
        }),
      };
    },
    routes: {
      authorization: "/authorize",
      token: "/token",
      jwks: "/jwks",
      revocation: "/revoke",
      device_authorization: "/device/authorize",
      code_verification: "/device",
      end_session: "/logout",
    },
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      userinfo: { enabled: false },
      revocation: { enabled: true },
      deviceFlow: {
        enabled: true,
        charset: "base-20",
        mask: "****-****",
        ...devicePages,
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: (_ctx, client: Client, candidates) =>
          candidates?.length
            ? candidates.find(
                (candidate) =>
                  candidate === allowedResource(cfg, client.clientId),
              )
            : allowedResource(cfg, client.clientId),
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, resource, client) => {
          if (allowedResource(cfg, client.clientId) !== resource)
            throw new errors.InvalidTarget();
          return {
            audience: resource,
            scope:
              client.clientId === DEVICE_CLIENT
                ? DEVICE_PAIR
                : MCP_SCOPES.join(" "),
            accessTokenTTL: JWT_AGE_SECONDS,
            accessTokenFormat: "jwt",
            jwt: { sign: { alg: "ES256" } },
          };
        },
      },
    },
    extraTokenClaims: async (_ctx, token) => {
      const id = "accountId" in token ? token.accountId : undefined;
      const a = typeof id === "string" ? await accounts.account(id) : undefined;
      if (!a?.active) throw new errors.InvalidGrant("Account inactive");
      const restricted = (token.scope ?? "")
        .split(" ")
        .filter((x) => (ACCOUNT_SCOPES as readonly string[]).includes(x));
      if (restricted.some((s) => !a.permissions.includes(s)))
        throw new errors.InvalidGrant("Account permission changed");
      const grantId = "grantId" in token ? token.grantId : undefined;
      const generation =
        typeof grantId === "string"
          ? await store.oauthGrantGeneration(a.id, grantId)
          : undefined;
      if (generation === undefined)
        throw new errors.InvalidGrant("Account session ended");
      return { azp: token.clientId, session_generation: generation };
    },
    issueRefreshToken: (ctx, client, source) =>
      client.clientId === CHATGPT_CLIENT &&
      client.grantTypeAllowed("refresh_token") &&
      source.kind === "AuthorizationCode" &&
      hasChatGptOfflineConsent(ctx),
    expiresWithSession: (ctx, source) =>
      !(source.clientId === CHATGPT_CLIENT && hasChatGptOfflineConsent(ctx)),
    rotateRefreshToken: true,
    ttl: {
      AccessToken: JWT_AGE_SECONDS,
      AuthorizationCode: 90,
      DeviceCode: 600,
      Interaction: 600,
      Session: 1800,
      Grant: 30 * 86400,
      RefreshToken: 7 * 86400,
      IdToken: JWT_AGE_SECONDS,
    },
  };
  const provider = new Provider(cfg.issuer, settings);
  // The service binds to loopback; a staging TLS reverse proxy may forward the scheme.
  provider.proxy = cfg.secure;
  return provider;
}
