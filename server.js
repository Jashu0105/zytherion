require("dotenv").config();
const path = require("path");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

const config = require("./src/config/env");
const { db } = require("./src/db/database");
const { bootstrapZytherionOrganization } = require("./src/services/orgBootstrap");

const authRoutes = require("./src/routes/authRoutes");
const userRoutes = require("./src/routes/userRoutes");
const orgRoutes = require("./src/routes/orgRoutes");
const providerRoutes = require("./src/routes/providerRoutes");
const agentRoutes = require("./src/routes/agentRoutes");
const conversationRoutes = require("./src/routes/conversationRoutes");
const chatRoutes = require("./src/routes/chatRoutes");
const usageRoutes = require("./src/routes/usageRoutes");
const publicApisRoutes = require("./src/routes/publicApisRoutes");

function createApp() {
  const app = express();
  app.set("trust proxy", 1);

  const connectSrcAllowlist = [
    "'self'",
    "https://aegisai-backend-ifvc.onrender.com",
  ];
  if (config.frontendUrl && /^https?:\/\//i.test(config.frontendUrl)) {
    connectSrcAllowlist.push(config.frontendUrl);
  }

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "https://cdnjs.cloudflare.com"],
          scriptSrcAttr: ["'none'"],
          styleSrc: ["'self'", "https://fonts.googleapis.com", "'unsafe-inline'"],
          styleSrcElem: ["'self'", "https://fonts.googleapis.com"],
          styleSrcAttr: ["'unsafe-inline'"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:", "blob:"],
          connectSrc: connectSrcAllowlist,
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use(
    cors({
      origin:
        config.nodeEnv === "production"
          ? [
              "https://zytherion-topaz.vercel.app",
              config.frontendUrl,
              "http://localhost:3000",
              "http://127.0.0.1:3000",
            ].filter(Boolean)
          : "*",
      credentials: true,
    })
  );

  app.use(express.json({ limit: "8mb" }));

  // Health & architecture metadata
  app.get("/api/health", (req, res) => {
    const dbStatus = db.getStatus();
    res.json({
      status: "ok",
      product: "Zytherion AI",
      organization: "Zytherion Technologies",
      tagline: "Intelligence. Without Limits.",
      database:
        config.nodeEnv === "production"
          ? { mode: dbStatus.mode, mongoConfigured: dbStatus.mongoConfigured }
          : dbStatus,
      timestamp: new Date().toISOString(),
    });
  });

  // API routes
  app.use("/api/auth", authRoutes);
  app.use("/api/user", userRoutes);
  app.use("/api", publicApisRoutes);
  app.use("/api", orgRoutes);
  app.use("/api", providerRoutes);
  app.use("/api", agentRoutes);
  app.use("/api", conversationRoutes);
  app.use("/api", usageRoutes);
  app.use("/", chatRoutes);

  // Serve frontend workspace
  const frontendDir = path.join(__dirname, "frontend");
  app.use(express.static(frontendDir));

  app.get("/", (req, res) => {
    res.sendFile(path.join(frontendDir, "index.html"));
  });

  // Global error handler (never leaks raw internals in production)
  app.use((err, req, res, next) => {
    console.error("Global Error Handler:", err.message);
    if (err.type === "entity.too.large") {
      return res.status(413).json({ message: "Payload too large (max 8MB)." });
    }
    res.status(err.statusCode || 500).json({
      message: err.publicMessage || "Internal server error",
    });
  });

  app.use((req, res) => {
    res.status(404).json({ message: "Route not found" });
  });

  return app;
}

async function initializeBackend() {
  await db.connect();
  await bootstrapZytherionOrganization();
}

if (require.main === module) {
  initializeBackend()
    .then(() => {
      const app = createApp();
      const server = app.listen(config.port, () => {
        console.log(`✅ Zytherion AI Core running on http://localhost:${config.port}`);
        console.log(`🏢 Initial Organization: Zytherion Technologies (${db.getStatus().mode})`);
      });
      const shutdown = () => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref();
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
    })
    .catch((err) => {
      console.error("❌ Failed to initialize Zytherion AI Core:", err);
      process.exit(1);
    });
}

module.exports = {
  createApp,
  initializeBackend,
};
