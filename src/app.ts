import express from "express";
import bodyParser from "body-parser";
import cors from "cors";

import { Request, Response, NextFunction } from "express";
import { Routes } from "./routes";
import { initBugSnagMiddleware } from "./lib/middleware/bugsnag";
import { requestLogging } from "./lib/middleware/requestLogging";

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS?.split(",");

const { addBugSnagRequestHandler, addBugSnagErrorHandler } =
  initBugSnagMiddleware();

const app = express();

addBugSnagRequestHandler(app);

app.use(
  cors({
    origin: (origin, callback) => {
      if (
        ALLOWED_ORIGINS &&
        (origin || "").match(new RegExp(ALLOWED_ORIGINS.join("|")))
      )
        return callback(null, origin);
      callback(null, process.env.STATIC_SITE || "http://polls.pizza");
    },
    methods: "GET,HEAD,PUT,PATCH,POST,DELETE",
    allowedHeaders: "Content-Type,Authorization",
    optionsSuccessStatus: 200,
  }),
);
app.use("/webhook", bodyParser.raw({ type: "*/*" }));
// feedflag's bulk intake carries description JSONB blobs; a single
// fat-but-valid observation near the default 100kb would be rejected at the
// door (feedflag #76 — senders now batch by bytes and stay polite, but one
// oversized row must still LAND, not 413 at the middleware before the
// controller can even log it). Scoped to the route prefix so every other
// route keeps the default limit.
app.use("/feed-observations", bodyParser.json({ limit: "512kb" }));
app.use(bodyParser.json());
// Twilio inbound webhooks POST application/x-www-form-urlencoded (MMS-003).
app.use(bodyParser.urlencoded({ extended: false }));

app.set("trust proxy", true);

// Structured per-request logging (FEAT-004) — mounted before route
// registration so it wraps every controller action.
app.use(requestLogging);

Routes.forEach(({ method, route, controller, action }) => {
  (app as any)[method](
    route,
    (req: Request, res: Response, next: NextFunction) => {
      // Capture the registered route pattern for request logging so log
      // lines stay low-cardinality (no raw URLs, no query strings).
      (req as any).routePattern = route;
      const result = new (controller as any)()[action](req, res, next);
      if (result instanceof Promise) {
        result
          .then((controllerResult) =>
            controllerResult !== null && controllerResult !== undefined
              ? res.send(controllerResult)
              : undefined,
          )
          .catch((e) => {
            next(e);
          });
      } else if (result !== null && result !== undefined) {
        res.json(result);
      }
    },
  );
});

// Request-parsing failures (4xx from body-parser/raw-body) are client
// junk, not app faults. A scanner burst on 2026-12-13 POSTed a 133kb
// WordPress-style batch payload to /wp-json/batch/v1 and the 413 rejection
// surfaced as an unhandled ERROR in the logs and Bugsnag. Answer the whole
// parser-error family cleanly — entity.too.large, entity.parse.failed
// (malformed JSON), request.aborted, charset.unsupported, etc. — and stop
// here, BEFORE the Bugsnag error handler, so this noise never reaches the
// error tab.
//
// Discriminator: body-parser errors are http-errors carrying BOTH a 4xx
// `status` and a machine `type`. Deliberately not a blanket status<500
// check — the RDS Data API driver surfaces infra faults as 400-NAMED
// errors (BadRequestException during Aurora resume, see
// src/lib/retryDatabaseResume.ts) with NO `type`, and those must keep
// reaching Bugsnag. Controllers throw plain Errors (no status) and answer
// their own 4xxs via res.status() — those never take this path either.
app.use(
  (
    err: Error & { status?: number; type?: string },
    _req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    if (
      err.status &&
      err.status >= 400 &&
      err.status < 500 &&
      typeof err.type === "string"
    ) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  },
);

addBugSnagErrorHandler(app);

export default app;
