// Sentry must be imported first to properly instrument all modules
import { Sentry } from "./instrument";

import cors from "cors";
import type { NextFunction, Request, Response } from "express";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import pinoHttp from "pino-http";
import proxyAddr from "proxy-addr";

import packageJson from "../package.json";
import { Env } from "./config/env";

import contractRoutes from "./routes/contract_data";
import keysRoutes from "./routes/keys";
import networkLimitsRoutes from "./routes/network_limits";

import { connect } from "./utils/connect";
import { logger, pinoHttpOptions } from "./utils/logger";

// ── App Setup ────────────────────────────────────────────────────────

const app = express();

// ── Middleware ────────────────────────────────────────────────────────

const trustProxyCidrs = Env.trustProxy;
app.set("trust proxy", proxyAddr.compile(trustProxyCidrs)); // Trust proxy CIDRs
app.use(cors({ origin: Env.corsOrigins, methods: ["GET", "OPTIONS"] })); // Allow CORS for specified origins
app.use(helmet()); // Sets security headers
app.use(pinoHttp(pinoHttpOptions)); // HTTP request logger

app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 1000,
    skip: req => req.path === "/health",
    message: {
      error: "Too Many Requests",
      message: "Too many requests from this IP, please try again later.",
    },
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

// ── Routes ───────────────────────────────────────────────────────────

app.get("/", (_, res) => {
  res.redirect("/health");
});

app.get("/health", (_, res) => {
  const health: Record<string, unknown> = {
    status: "healthy",
    timestamp: new Date().toISOString(),
  };

  if (Env.debug) {
    health.service = "Stellar Lab API";
    health.version = packageJson.version;
    health.commit = Env.gitCommit;
    health.uptime = process.uptime();
    health.environment = Env.environment;
  }

  res.json(health);
});

app.use("/api", contractRoutes);
app.use("/api", keysRoutes);
app.use("/api", networkLimitsRoutes);

// ── Error Handling ───────────────────────────────────────────────────

// Sentry error handler must be registered after all routes but before other error handlers
Sentry.setupExpressErrorHandler(app);

// Global error handler — prevents unhandled exceptions from leaking to clients
app.use(
  (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(err);
      return;
    }
    req.log.error(
      { err, method: req.method, url: req.originalUrl },
      "Unhandled error",
    );
    res.status(500).json({ error: "Internal Server Error" });
  },
);

// ── Database ─────────────────────────────────────────────────────────

let closeDbConnection: (() => Promise<void>) | null = null;

async function initializeDatabase() {
  logger.info("Connecting to database...");
  const { prisma, close } = await connect();

  closeDbConnection = close;

  logger.info("Database connected successfully");

  if (Env.debug) {
    const tables = await prisma.$queryRaw`
    SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
    `;
    logger.debug({ tables }, "Available tables");
  }
}

// ── Server Lifecycle ─────────────────────────────────────────────────

let server: ReturnType<typeof app.listen> | null = null;

async function startServer() {
  // Validate configuration before touching the database so a bad value is
  // reported as such rather than as a connection failure.
  try {
    // Reading the key fails fast if it's set but invalid (the getter throws).
    // Warn when it's absent so operators and metrics can see cursors are unsigned.
    if (!Env.cursorSigningKey) {
      logger.warn(
        "⚠️ CURSOR_SIGNING_KEY is not set — pagination cursors are unsigned",
      );
    }
    // Reading the getter validates it: throws if unset or not pubnet/testnet.
    logger.info(
      { networkPassphrase: Env.networkPassphrase },
      "Serving network",
    );
  } catch (error) {
    Sentry.captureException(error);
    await Sentry.flush(2000);
    logger.fatal({ err: error }, "Invalid configuration");
    process.exit(1);
  }

  try {
    await initializeDatabase();

    server = app.listen(Env.port, () => {
      logger.info({ port: Env.port }, "Server is running");
    });
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        logger.fatal({ port: Env.port }, `Port ${Env.port} is already in use`);
        process.exit(1);
      }
      throw err;
    });
    server.requestTimeout = 60_000;
    server.headersTimeout = 65_000;
  } catch (error) {
    Sentry.captureException(error);
    await Sentry.flush(2000);
    logger.fatal({ err: error }, "Failed to connect to database");
    process.exit(1);
  }
}

const SHUTDOWN_TIMEOUT_MS = 10_000;

let isShuttingDown = false;

async function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info("Shutting down gracefully...");

  if (server) {
    const s = server;
    await Promise.race([
      new Promise<void>(resolve =>
        s.close(() => {
          logger.info("HTTP server closed");
          resolve();
        }),
      ),
      new Promise<void>(resolve =>
        setTimeout(() => {
          logger.warn("Graceful shutdown timed out, forcing exit");
          resolve();
        }, SHUTDOWN_TIMEOUT_MS),
      ),
    ]);
  }

  if (closeDbConnection) {
    try {
      await closeDbConnection();
    } catch (error) {
      logger.error({ err: error }, "Error closing database connection");
      Sentry.captureException(error);
    }
  }

  await Sentry.flush(2000);
  process.exit(0);
}

process.on("SIGINT", gracefulShutdown);
process.on("SIGUSR2", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);

const catchUnhandled = (err: unknown) => {
  logger.fatal({ err }, "Unhandled error");
  Sentry.captureException(err);
  Sentry.flush(2000).finally(() => process.exit(1));
};
process.on("unhandledRejection", catchUnhandled);
process.on("uncaughtException", catchUnhandled);

startServer();
