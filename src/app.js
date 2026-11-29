const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const morgan = require('morgan');
const hpp = require('hpp');
const path = require('path');
const swaggerUi = require('swagger-ui-express');

const config = require('./config');
const { swaggerSpec } = require('./config/swagger.config');
const { createCorsOptions } = require('./config/cors.config');
const { createGlobalLimiter } = require('./config/rate-limit.config');
const { errorHandler, notFoundHandler } = require('./common/filters/error-handler');
const logger = require('./libs/logger');

// ─── Route imports ───────────────────────────────────────────────────────────
const authRoutes = require('./modules/auth/auth.routes');
const rbacRoutes = require('./modules/auth/rbac.routes');
const catalogRoutes = require('./modules/catalog/catalog.routes');
const assessmentRoutes = require('./modules/assessments/assessments.routes');
const enrollmentRoutes = require('./modules/enrollment/enrollment.routes');
const taskRoutes = require('./modules/tasks/tasks.routes');
const teamRoutes = require('./modules/teams/teams.routes');
const githubRoutes = require('./modules/github-integration/github-integration.routes');
const certificateRoutes = require('./modules/certificates/certificates.routes');
const trainerRoutes = require('./modules/trainer/trainer.routes');
const trainerApplicationsRoutes = require('./modules/trainer-applications/trainer-applications.routes');
const adminRoutes = require('./modules/admin/admin.routes');
const tpoRoutes = require('./modules/tpo/tpo.routes');
const scheduleRoutes = require('./modules/schedule/schedule.routes');
const paymentRoutes = require('./modules/payments/payments.routes');
const internshipRoutes = require('./modules/internships/internships.routes');
const notificationRoutes = require('./modules/notifications/notifications.routes');

const app = express();

// ─── Security middleware ─────────────────────────────────────────────────────
app.use(
  helmet({
    contentSecurityPolicy: false, // Allows Swagger UI to load assets cleanly
  }),
);
app.use(hpp());

// ─── CORS ─────────────────────────────────────────────────────────────────────
app.use(createCorsOptions());

// ─── Request parsing ──────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// ─── Compression ──────────────────────────────────────────────────────────────
app.use(compression());

// ─── HTTP request logging ────────────────────────────────────────────────────
const morganFormat = config.isDev ? 'dev' : 'combined';
app.use(
  morgan(morganFormat, {
    stream: { write: (msg) => logger.info(msg.trim()) },
    skip: (_req, res) => config.isTest || res.statusCode < 400,
  }),
);

// ─── Rate limiting ───────────────────────────────────────────────────────────
if (!config.isTest) {
  app.use(createGlobalLimiter());
}

// ─── Static files (uploaded files for local storage) ─────────────────────────
app.use('/uploads', express.static(path.join(process.cwd(), 'public/uploads')));

// ─── Swagger API Documentation ───────────────────────────────────────────────
const swaggerUiOptions = {
  customSiteTitle: 'Internship Portal API Documentation',
  customCss: '.swagger-ui .topbar { display: none }',
};

app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, swaggerUiOptions));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, swaggerUiOptions));

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// ─── API Routes ──────────────────────────────────────────────────────────────
const api = config.server.apiPrefix;

app.use(`${api}/auth`, authRoutes);
app.use(`${api}/rbac`, rbacRoutes);
app.use(api, catalogRoutes);
app.use(`${api}/assessments`, assessmentRoutes);
app.use(api, enrollmentRoutes);
app.use(api, taskRoutes);
app.use(`${api}/teams`, teamRoutes);
app.use(`${api}/github`, githubRoutes);
app.use(`${api}/certificates`, certificateRoutes);
app.use(`${api}/trainer`, trainerRoutes);
app.use(`${api}/trainer-applications`, trainerApplicationsRoutes);
app.use(`${api}/admin`, adminRoutes);
app.use(`${api}/tpo`, tpoRoutes);
app.use(`${api}/internships`, internshipRoutes);
app.use(`${api}/notifications`, notificationRoutes);
app.use(api, scheduleRoutes);
app.use(`${api}/payments`, paymentRoutes);

// ─── 404 catch-all ───────────────────────────────────────────────────────────
app.use(notFoundHandler);

// ─── Global error handler (must be last) ─────────────────────────────────────
app.use(errorHandler);

module.exports = app;
