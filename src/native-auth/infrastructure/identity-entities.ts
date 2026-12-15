import { defineEntity, p } from "@mikro-orm/core";
export const IdentityAccount = defineEntity({
  name: "NativeIdentityAccount",
  tableName: "accounts",
  properties: {
    id: p.text().primary(),
    email: p.text().unique(),
    name: p.text(),
    admin: p.integer(),
    active: p.integer(),
    permissions: p.text(),
    salt: p.text(),
    hash: p.text(),
  },
});
export const PanelSession = defineEntity({
  name: "NativePanelSession",
  tableName: "panel_sessions",
  properties: {
    hash: p.text().primary(),
    accountId: p.text().fieldName("account_id"),
    expires: p.integer(),
  },
  indexes: [{ properties: ["accountId"], name: "panel_account" }],
});
export const IdentityOAuth = defineEntity({
  name: "NativeIdentityOAuth",
  tableName: "oauth",
  properties: {
    model: p.text().primary(),
    id: p.text().primary(),
    payload: p.text(),
    expires: p.integer().nullable(),
    consumed: p.integer().nullable(),
    grantId: p.text().fieldName("grant_id").nullable(),
    accountId: p.text().fieldName("account_id").nullable(),
    uid: p.text().nullable(),
    userCode: p.text().fieldName("user_code").nullable(),
  },
  indexes: [
    { properties: ["grantId"], name: "oauth_grant" },
    { properties: ["accountId"], name: "oauth_account" },
    { properties: ["model", "uid"], name: "oauth_uid" },
    { properties: ["model", "userCode"], name: "oauth_code" },
    { properties: ["expires"], name: "oauth_expiry" },
  ],
});
export const IdentityAttempt = defineEntity({
  name: "NativeIdentityAttempt",
  tableName: "attempts",
  properties: {
    key: p.text().primary(),
    count: p.integer(),
    expires: p.integer(),
  },
});
export const IdentitySessionGeneration = defineEntity({
  name: "NativeIdentitySessionGeneration",
  tableName: "account_session_generations",
  properties: {
    accountId: p.text().fieldName("account_id").primary(),
    generation: p.integer(),
  },
});
export const IdentityAccountDeletion = defineEntity({
  name: "NativeIdentityAccountDeletion",
  tableName: "account_deletions",
  properties: { accountId: p.text().fieldName("account_id").primary() },
});
export const IdentityAudit = defineEntity({
  name: "NativeIdentityAudit",
  tableName: "audit",
  properties: {
    id: p.integer().primary().autoincrement(),
    at: p.integer(),
    actor: p.text(),
    action: p.text(),
    target: p.text(),
  },
});
export const IdentityEmailVerification = defineEntity({
  name: "NativeIdentityEmailVerification",
  tableName: "verified_emails",
  properties: {
    accountId: p.text().fieldName("account_id").primary(),
    verifiedAt: p.integer().fieldName("verified_at"),
  },
});
export const IdentityEmailAction = defineEntity({
  name: "NativeIdentityEmailAction",
  tableName: "email_actions",
  properties: {
    hash: p.text().primary(),
    kind: p.text(),
    email: p.text(),
    name: p.text(),
    accountId: p.text().fieldName("account_id").nullable(),
    expires: p.integer(),
  },
  indexes: [
    { properties: ["email", "kind"], name: "email_actions_mail_kind" },
    { properties: ["expires"], name: "email_actions_expiry" },
  ],
});
export const identityEntities = [
  IdentityAccount,
  PanelSession,
  IdentityOAuth,
  IdentitySessionGeneration,
  IdentityAccountDeletion,
  IdentityAttempt,
  IdentityAudit,
  IdentityEmailVerification,
  IdentityEmailAction,
];
export type IdentityAccountRow = {
  id: string;
  email: string;
  name: string;
  admin: number;
  active: number;
  permissions: string;
  salt: string;
  hash: string;
};
export type IdentityOAuthRow = {
  model: string;
  id: string;
  payload: string;
  expires: number | null;
  consumed: number | null;
  grant_id: string | null;
  account_id: string | null;
  uid: string | null;
  user_code: string | null;
};
export type IdentityTables = {
  accounts: IdentityAccountRow;
  verified_emails: { account_id: string; verified_at: number };
  email_actions: {
    hash: string;
    kind: string;
    email: string;
    name: string;
    account_id: string | null;
    expires: number;
  };
  panel_sessions: { hash: string; account_id: string; expires: number };
  oauth: IdentityOAuthRow;
  account_session_generations: { account_id: string; generation: number };
  account_deletions: { account_id: string };
  attempts: { key: string; count: number; expires: number };
  audit: { at: number; actor: string; action: string; target: string };
};
