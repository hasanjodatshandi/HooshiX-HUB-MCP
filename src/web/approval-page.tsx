import { renderPage } from "./page-template.js";
export { pagePolicy as approvalPagePolicy } from "./page-template.js";

// Renders a decision form; a future server route must validate and record the decision.
export type ApprovalView = {
  title: string;
  operation: string;
  csrf: string;
};

function ApprovalPage({ view }: { view: ApprovalView }) {

  return (
    <section
      className="w-full rounded-3xl border border-slate-800 bg-slate-900 p-6 shadow-2xl sm:p-9"
      aria-labelledby="approval-title"
    >
      <div className="flex items-center justify-between gap-4">
        <span
          className="text-sm font-bold tracking-wide text-cyan-300"
          dir="ltr"
        >
          HooshiX
        </span>
        <span className="rounded-full border border-slate-700 px-3 py-1 text-xs text-slate-300">
          درخواست تأیید
        </span>
      </div>
      <h1
        id="approval-title"
        className="mt-7 text-2xl font-bold leading-relaxed"
      >
        {view.title}
      </h1>
      <p className="mt-2 text-sm leading-7 text-slate-300">جزئیات درخواست را بررسی کن و بعد تأیید یا رد را انتخاب کن.</p>
      <pre
          dir="ltr"
          className="mt-5 max-h-52 overflow-auto rounded-xl border border-slate-800 bg-slate-950 p-4 text-left text-sm whitespace-pre-wrap break-all text-cyan-200"
        >
        {view.operation}
      </pre>
      <form
        method="post"
        action="/approval/decision"
        className="mt-8 grid gap-3 sm:grid-cols-2"
      >
        <input type="hidden" name="csrf" value={view.csrf} />
        <button
          type="submit"
          name="decision"
          value="approve"
          className="min-h-12 cursor-pointer rounded-xl bg-cyan-300 px-4 py-3 font-semibold text-slate-950 hover:bg-cyan-200 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-cyan-300"
        >
          تأیید یک‌باره
        </button>
        <button
          type="submit"
          name="decision"
          value="deny"
          className="min-h-12 cursor-pointer rounded-xl border border-slate-700 px-4 py-3 font-semibold text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-cyan-300"
        >
          رد درخواست
        </button>
      </form>
      <p className="mt-5 text-xs leading-6 text-slate-400">
        این صفحه رمز سیستم یا دسترسی مدیر نمی‌گیرد.
      </p>
    </section>
  );
}

export function renderApprovalPage(view: ApprovalView): string {
  return renderPage(view.title, <ApprovalPage view={view} />);
}
