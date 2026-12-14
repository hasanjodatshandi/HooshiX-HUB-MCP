import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Layout, NoticeView } from "./panel-views.js";
export type WebOptions = {
  origin: string;
  prefix: string;
  secure: boolean;
  allowRegistration: boolean;
};
export const textField = (v: unknown, n = 256) =>
  typeof v === "string" && v.length <= n ? v : "";
export const formBody = express.urlencoded({
  extended: false,
  limit: "8kb",
  parameterLimit: 35,
});
export function page(
  res: Response,
  opts: WebOptions,
  title: string,
  children: ReactNode,
  status = 200,
) {
  res
    .status(status)
    .set({
      "Cache-Control": "no-store",
      // Preserve Origin on same-origin browser form POSTs without leaking paths off-site.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    })
    .type("html")
    .send(
      "<!doctype html>" +
        renderToStaticMarkup(
          Layout({ title, stylesheet: opts.prefix + "/console.css", children }),
        ),
    );
}
export function sameOrigin(opts: WebOptions) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.get("origin") !== opts.origin) {
      page(
        res,
        opts,
        "درخواست مجاز نیست",
        NoticeView("فرم را از همین سامانه باز کن."),
        403,
      );
      return;
    }
    next();
  };
}
