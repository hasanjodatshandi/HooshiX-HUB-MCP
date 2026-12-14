export type EmailAction = "signup" | "verify" | "reset";
export type EmailActionMessage = {
  to: string;
  kind: EmailAction;
  link: string;
};
export type EmailActionSender = (message: EmailActionMessage) => Promise<void>;
export const validEmail = (email: string) =>
  email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
export const validEmailTicket = (token: string) =>
  /^[A-Za-z0-9_-]{43}$/.test(token);
