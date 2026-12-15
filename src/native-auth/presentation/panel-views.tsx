import type { ReactNode } from "react";
import { ACCOUNT_SCOPES, type Account } from "../domain/accounts.js";
const labels: Record<string, string> = {
  "mcp:status:read": "وضعیت اتصال",
  "mcp:files:read": "خواندن فایل",
  "mcp:files:list": "فهرست فایل",
  "mcp:files:write": "ساخت فایل",
  "mcp:files:edit": "ویرایش فایل",
  "mcp:files:delete": "حذف فایل",
  "mcp:terminal:shell": "اجرای ترمینال",
  "mcp:runner:run": "اجرای رانر",
  "mcp:projects:read": "خواندن پروژه",
  "mcp:projects:write": "مدیریت پروژه",
  "device:pair": "اتصال دستگاه",
  offline_access: "تمدید اتصال بدون ورود مجدد",
  openid: "شناسهٔ حساب",
  email: "ایمیل حساب",
  profile: "نام حساب",
};
export const scopeLabel = (scope: string) => labels[scope] ?? scope;

export function Layout({
  title,
  stylesheet,
  children,
}: {
  title: string;
  stylesheet: string;
  children: ReactNode;
}) {
  return (
    <html lang="fa" dir="rtl">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title + " · هوشیکس"}</title>
        <link rel="stylesheet" href={stylesheet} />
      </head>
      <body>
        <main>
          <header>هوشیکس / مدیریت هویت</header>
          <h1>{title}</h1>
          {children}
        </main>
      </body>
    </html>
  );
}
export function LoginView({
  action,
  message,
  registration,
  forgotten,
}: {
  action: string;
  message?: string;
  registration?: string;
  forgotten?: string;
}) {
  return (
    <section className="narrow">
      {message && (
        <p className="notice" role="alert">
          {message}
        </p>
      )}
      <form method="post" action={action}>
        <label className="field">
          ایمیل
          <input
            type="email"
            name="email"
            dir="ltr"
            maxLength={254}
            required
            autoComplete="username"
          />
        </label>
        <label className="field">
          رمز عبور
          <input
            type="password"
            name="password"
            dir="ltr"
            maxLength={256}
            required
            autoComplete="current-password"
          />
        </label>
        <button>ورود</button>
      </form>
      {registration && (
        <p>
          <a href={registration}>ساخت حساب</a>
        </p>
      )}
      {forgotten && (
        <p>
          <a href={forgotten}>رمز عبورم را فراموش کرده‌ام</a>
        </p>
      )}
    </section>
  );
}
export function CreateAccountForm({ action }: { action: string }) {
  return (
    <form method="post" action={action}>
      <label className="field">
        نام
        <input name="name" required maxLength={100} autoComplete="name" />
      </label>
      <label className="field">
        ایمیل
        <input
          name="email"
          dir="ltr"
          type="email"
          maxLength={254}
          required
          autoComplete="email"
        />
      </label>
      <label className="field">
        رمز عبور (حداقل ۱۲ نویسه)
        <input
          name="password"
          dir="ltr"
          type="password"
          minLength={12}
          maxLength={256}
          required
          autoComplete="new-password"
        />
      </label>
      <button>ایجاد حساب</button>
    </form>
  );
}
export function AccountView({
  base,
  user,
  devices,
  emailVerified,
  verifyAllowed,
}: {
  base: string;
  user: Account;
  devices?: ReactNode;
  emailVerified?: boolean;
  verifyAllowed?: boolean;
}) {
  return (
    <>
      <p>
        {user.name} · <bdi>{user.email}</bdi>
      </p>
      {devices}
      <section>
        <h2>امنیت حساب</h2>
        <p>
          {emailVerified
            ? "ایمیل تأیید شده است."
            : "ایمیل هنوز تأیید نشده است."}
        </p>
        {!emailVerified && verifyAllowed && (
          <form method="post" action={base + "/verify-email/request"}>
            <button className="secondary">ارسال ایمیل تأیید</button>
          </form>
        )}
        <p>
          <a href={base + "/change-password"}>تغییر رمز عبور</a>
        </p>
      </section>
      <section>
        <h2>مجوز ابزارها</h2>
        <ul>
          {user.permissions.map((x) => (
            <li key={x}>{scopeLabel(x)}</li>
          ))}
        </ul>
      </section>
      {user.admin && (
        <p>
          <a href={base + "/users"}>مدیریت کاربران</a>
        </p>
      )}
      <form method="post" action={base + "/revoke"}>
        <button className="secondary">
          قطع همهٔ نشست‌ها و اتصال دستگاه‌ها
        </button>
      </form>
      <form method="post" action={base + "/logout"}>
        <button className="secondary">خروج از حساب در مرورگر</button>
      </form>
    </>
  );
}
export function UsersView({
  base,
  users,
  deletionAvailable,
  deletionRequested,
  pendingDeletions,
}: {
  base: string;
  users: Account[];
  deletionAvailable: boolean;
  deletionRequested: boolean;
  pendingDeletions: number;
}) {
  return (
    <>
      <p>
        <a href={base}>بازگشت به حساب</a>
      </p>
      {deletionRequested && (
        <p role="status" className="notice">
          حساب حذف و دسترسی آن قطع شد.
        </p>
      )}
      {pendingDeletions > 0 && (
        <p role="status">
          پاک‌سازی داده‌های هاب برای {pendingDeletions} حساب در انتظار تکمیل
          است.
        </p>
      )}
      <section className="narrow">
        <h2>کاربر جدید</h2>
        <CreateAccountForm action={base + "/users"} />
      </section>
      {users.map((u) => (
        <article key={u.id}>
          <h2>{u.name}</h2>
          <p>
            <bdi>{u.email}</bdi>
          </p>
          {u.admin ? (
            <p>مدیر سامانه</p>
          ) : (
            <>
              <form
                method="post"
                action={base + "/users/" + encodeURIComponent(u.id)}
              >
                <div className="grid">
                  <label>
                    <input
                      type="checkbox"
                      name="active"
                      value="1"
                      defaultChecked={u.active}
                    />{" "}
                    حساب فعال
                  </label>
                  {ACCOUNT_SCOPES.map((s) => (
                    <label key={s}>
                      <input
                        type="checkbox"
                        name="scope"
                        value={s}
                        defaultChecked={u.permissions.includes(s)}
                      />{" "}
                      {scopeLabel(s)}
                    </label>
                  ))}
                </div>
                <p>
                  <small>
                    با ذخیرهٔ این تغییر، نشست‌های قبلی این حساب لغو می‌شوند.
                  </small>
                </p>
                <button>ذخیرهٔ مجوزها</button>
              </form>
              {deletionAvailable && (
                <p>
                  <a
                    href={
                      base + "/users/" + encodeURIComponent(u.id) + "/delete"
                    }
                  >
                    حذف کاربر
                  </a>
                </p>
              )}
            </>
          )}
        </article>
      ))}
    </>
  );
}
export function AccountDeletionView({
  base,
  account,
  retry,
}: {
  base: string;
  account: Account;
  retry: boolean;
}) {
  return (
    <section className="narrow">
      <p>
        با حذف حساب <bdi>{account.email}</bdi>، دسترسی کاربر قطع می‌شود و
        داده‌های وابسته در هوشیکس، از جمله نشست‌ها، دستگاه‌های ثبت‌شده،
        پروژه‌ها، حافظه‌ها و کارهای پس‌زمینه و Runner پاک می‌شوند.
      </p>
      <p>
        این عملیات قابل بازگشت نیست. فایل‌های روی دستگاه‌ها و نسخه‌های پشتیبان
        قبلی باقی می‌مانند.
      </p>
      {retry && (
        <p role="alert" className="notice">
          ایمیل واردشده با ایمیل این حساب مطابقت ندارد.
        </p>
      )}
      <form
        method="post"
        action={base + "/users/" + encodeURIComponent(account.id) + "/delete"}
      >
        <label>
          برای تأیید، ایمیل حساب را وارد کن
          <input
            type="email"
            name="confirmation"
            dir="ltr"
            required
            maxLength={254}
            autoComplete="off"
          />
        </label>
        <button className="danger">حذف دائمی کاربر</button>
      </form>
      <p>
        <a href={base + "/users"}>بازگشت به فهرست کاربران</a>
      </p>
    </section>
  );
}
export function ConsentView({
  action,
  client,
  scopes,
}: {
  action: string;
  client: string;
  scopes: string[];
}) {
  return (
    <section className="narrow">
      <p>
        درخواست اتصال از <bdi>{client}</bdi>
      </p>
      <ul>
        {scopes.map((s) => (
          <li key={s}>{scopeLabel(s)}</li>
        ))}
      </ul>
      <form method="post" action={action} className="bar">
        <button name="choice" value="allow">
          اجازهٔ اتصال
        </button>
        <button name="choice" value="deny" className="secondary">
          رد درخواست
        </button>
      </form>
    </section>
  );
}
export function NoticeView(text: string) {
  return (
    <p className="notice" role="alert">
      {text}
    </p>
  );
}
