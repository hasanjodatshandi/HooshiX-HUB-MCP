import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const styles = readFileSync(new URL("./approval.css", import.meta.url), "utf8");
if (/<\/style/i.test(styles)) throw new Error("CSS صفحه معتبر نیست.");
const digest = createHash("sha256").update(styles).digest("base64");

// Allow only the bundled stylesheet; the approval page does not run scripts.
export const pagePolicy =
  "default-src 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'sha256-" +
  digest +
  "'";

function PageTemplate({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <html lang="fa" dir="rtl">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title + " | HooshiX"}</title>
        <style>{styles}</style>
      </head>
      <body className="min-h-screen bg-slate-950 text-slate-100">
        <main className="mx-auto flex min-h-screen max-w-xl items-center px-5 py-10 sm:px-8">
          {children}
        </main>
      </body>
    </html>
  );
}

export function renderPage(title: string, content: ReactNode): string {
  return (
    "<!doctype html>" +
    renderToStaticMarkup(<PageTemplate title={title}>{content}</PageTemplate>)
  );
}
