export function EmailRequestForm({
  action,
  signup = false,
}: {
  action: string;
  signup?: boolean;
}) {
  return (
    <form method="post" action={action} className="narrow">
      {signup && (
        <label className="field">
          نام
          <input name="name" required maxLength={100} autoComplete="name" />
        </label>
      )}
      <label className="field">
        ایمیل
        <input
          type="email"
          name="email"
          dir="ltr"
          required
          maxLength={254}
          autoComplete="email"
        />
      </label>
      <button>
        {signup ? "ارسال لینک تأیید ایمیل" : "ارسال لینک بازیابی رمز"}
      </button>
    </form>
  );
}

export function PasswordActionForm({
  action,
  verify = false,
  change = false,
}: {
  action: string;
  verify?: boolean;
  change?: boolean;
}) {
  return (
    <form method="post" action={action} className="narrow">
      {change && (
        <label className="field">
          رمز فعلی
          <input
            type="password"
            dir="ltr"
            name="current"
            required
            autoComplete="current-password"
            maxLength={256}
          />
        </label>
      )}
      {!verify && (
        <label className="field">
          رمز تازه (حداقل ۱۲ نویسه)
          <input
            name="password"
            type="password"
            dir="ltr"
            required
            minLength={12}
            maxLength={256}
            autoComplete="new-password"
          />
        </label>
      )}
      {!verify && (
        <label className="field">
          تکرار رمز تازه
          <input
            name="confirmation"
            type="password"
            dir="ltr"
            required
            minLength={12}
            maxLength={256}
            autoComplete="new-password"
          />
        </label>
      )}
      <button>{verify ? "تأیید ایمیل" : "ذخیرهٔ رمز تازه"}</button>
    </form>
  );
}
