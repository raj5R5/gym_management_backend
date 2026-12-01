const { loadConfig } = require('./config/env');
const { createLogger } = require('./config/logger');
const { createDatabase } = require('./config/database');
const { createApp, createBootstrapApp } = require('./app');
const { initializePasswords } = require('./modules/auth/password');
const { verifyIdentityIndexes, migrateIdentityIndexes } = require('./config/identityIndexes');
const { dropUniqueMemberCodeIndex, backfillMemberPhoneKeys, backfillTrainerPhoneKeys, dropUniqueVisitDayIndex,
  backfillLinkedPhoneVerification } = require('./modules/members/member.migrations');

function flushLogger(logger) {
  return new Promise((resolve, reject) => logger.flush((error) => error ? reject(error) : resolve()));
}

async function startServer({
  config = loadConfig(),
  logger = createLogger(config),
  database = createDatabase({ logger }),
  initializePasswordVerification = initializePasswords,
} = {}) {
  let app;
  let server;
  let bootstrapApp;
  let stopDailyPush;
  let stopAnnouncementDispatcher;
  let bootstrapServer;
  let stopping = false;
  let shutdownPromise;

  const onSignal = (signal) => {
    shutdown(signal).catch(() => { process.exitCode = 1; });
  };
  const onSigterm = () => onSignal('SIGTERM');
  const onSigint = () => onSignal('SIGINT');
  const removeSignalHandlers = () => {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
  };

  function shutdown(reason) {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    if (app) app.locals.ready = false;
    if (bootstrapApp) bootstrapApp.locals.ready = false;
    shutdownPromise = (async () => {
      logger.info({ reason }, 'API server shutting down');
      const deadline = setTimeout(() => {
        logger.error('Graceful shutdown timed out');
        server?.closeAllConnections();
        bootstrapServer?.closeAllConnections();
        logger.flush();
        process.exit(1);
      }, 10_000);
      deadline.unref();
      let failed = false;
      try {
        // Start closing both listeners immediately, then drain before MongoDB closes.
        const closed = await Promise.allSettled([server, bootstrapServer]
          .filter((listener) => listener?.listening)
          .map((listener) => new Promise((resolve, reject) => {
            listener.close((error) => error ? reject(error) : resolve());
          })));
        if (closed.some((result) => result.status === 'rejected')) {
          failed = true;
          logger.error('HTTP server shutdown failed');
        }
        try {
          await app?.locals.memberPhotoService?.stopCleanup();
          await app?.locals.ownerPhotoService?.stopCleanup();
          await app?.locals.recoveryService?.stop();
          await app?.locals.deletionWorker?.stop();
          stopDailyPush?.();
          await stopAnnouncementDispatcher?.();
          await database.disconnect();
        } catch {
          failed = true;
          logger.error('MongoDB shutdown failed');
        }
        logger.info('API server stopped');
        // The default logger writes to stdout; flush it, but do not close shared stdout.
        await flushLogger(logger);
      } finally {
        clearTimeout(deadline);
        removeSignalHandlers();
      }
      if (failed) {
        const error = new Error('API shutdown failed.');
        error.code = 'SHUTDOWN_FAILED';
        throw error;
      }
    })();
    return shutdownPromise;
  }

  process.once('SIGTERM', onSigterm);
  process.once('SIGINT', onSigint);
  try {
    await database.connect(config);
    if (stopping) throw new Error('Startup interrupted.');
    await initializePasswordVerification();
    if (stopping) throw new Error('Startup interrupted.');
    app = createApp({ config, logger, database });
    if (database.connection?.models?.AuthSession) {
      await dropUniqueMemberCodeIndex(database.connection.models.MemberProfile);
      await dropUniqueVisitDayIndex(database.connection.models.MemberVisit);
      await Promise.all([
        database.connection.models.AuthSession.createIndexes(),
        database.connection.models.PasswordRecovery?.createIndexes(),
        database.connection.models.AccountDeletionRequest?.createIndexes(),
        database.connection.models.DeletionFulfillment?.createIndexes(),
        database.connection.models.DeletionJob?.createIndexes(),
        database.connection.models.Gym.createIndexes(),
        database.connection.models.RefreshTokenRecord.createIndexes(),
        database.connection.models.MemberProfile.createIndexes(),
        database.connection.models.MemberPhotoOperation?.createIndexes(),
        database.connection.models.MemberPhotoCleanup?.createIndexes(),
        database.connection.models.OwnerProfile?.createIndexes(),
        database.connection.models.OwnerPhotoOperation?.createIndexes(),
        database.connection.models.OwnerPhotoCleanup?.createIndexes(),
        database.connection.models.TrainerProfile.createIndexes(),
        database.connection.models.TrainerVisit?.createIndexes(),
        database.connection.models.TrainerMemberAssignment.createIndexes(),
        database.connection.models.MembershipPlan.createIndexes(),
        database.connection.models.MemberSubscription.createIndexes(),
        database.connection.models.RenewalOperation.createIndexes(),
        database.connection.models.Payment.createIndexes(),
        database.connection.models.MemberActivation.createIndexes(),
        database.connection.models.MemberOnboardingOperation.createIndexes(),
        database.connection.models.NotificationSeen?.createIndexes(),
        database.connection.models.LoginThrottle?.createIndexes(),
        database.connection.models.EmailVerification?.createIndexes(),
        database.connection.models.PhoneOtp?.createIndexes(),
        database.connection.models.PhoneSignupTicket?.createIndexes(),
        database.connection.models.JoinRequest?.createIndexes(),
        database.connection.models.PhoneCheck?.createIndexes(),
        database.connection.models.PushDevice?.createIndexes(),
        database.connection.models.DailyPushRun?.createIndexes(),
        database.connection.models.Announcement?.createIndexes(),
        database.connection.models.Holiday?.createIndexes(),
        database.connection.models.HolidayExtension?.createIndexes(),
      ]);
      await backfillMemberPhoneKeys(database.connection.models.MemberProfile, logger);
      await backfillTrainerPhoneKeys(database.connection.models.TrainerProfile);
      await backfillLinkedPhoneVerification(database.connection.models.MemberProfile,
        database.connection.models.UserAccount, logger);
    }
    if (config.enableBootstrapRoutes && ['development', 'test'].includes(config.nodeEnv)) {
      bootstrapApp = createBootstrapApp({ config, logger, database });
      await migrateIdentityIndexes(database.connection);
      // Explicitly create only the bootstrap domain indexes; never drop existing indexes.
      await Promise.all([
        database.connection.models.Gym.createIndexes(),
      ]);
    }
    if (database.connection?.models?.UserAccount) await verifyIdentityIndexes(database.connection);
    if (bootstrapApp) {
      await new Promise((resolve, reject) => {
        bootstrapServer = bootstrapApp.listen(config.bootstrapPort, '127.0.0.1');
        bootstrapServer.once('listening', resolve);
        bootstrapServer.once('error', reject);
      });
      bootstrapServer.on('error', () => {
        logger.error('Bootstrap listener error');
        process.exitCode = 1;
        onSignal('bootstrap_http_error');
      });
      logger.warn({ port: bootstrapServer.address().port }, 'Bootstrap listener bound to loopback; never proxy this port');
    }
    if (stopping) throw new Error('Startup interrupted.');
    await new Promise((resolve, reject) => {
      server = config.bindHost ? app.listen(config.port, config.bindHost) : app.listen(config.port);
      server.once('listening', resolve);
      server.once('error', reject);
    });
    app.locals.memberPhotoService?.startCleanup();
    app.locals.ownerPhotoService?.startCleanup();
    app.locals.deletionWorker?.start();
    stopDailyPush = app.locals.dailyPush?.start();
    stopAnnouncementDispatcher = app.locals.announcementDispatcher?.start();
    logger.info({ port: config.port }, 'API server started');
    server.on('error', () => {
      logger.error('HTTP server error');
      process.exitCode = 1;
      onSignal('http_error');
    });
    return { app, server, bootstrapApp, bootstrapServer, shutdown };
  } catch (failure) {
    const databaseFailed = failure.code === 'DATABASE_CONNECTION_FAILED';
    if (failure.code === 'IDENTITY_INDEX_MISSING') logger.error(failure.message);
    if (failure.code === 'PASSWORD_INITIALIZATION_FAILED') logger.error('Password verification initialization failed');
    logger.error(databaseFailed
      ? 'API startup failed: MongoDB connection unavailable'
      : 'API startup failed; HTTP service is unavailable');
    try {
      await shutdown('startup_failure');
    } catch {
      logger.error('Startup cleanup failed');
      await flushLogger(logger);
    }
    const error = new Error('Unable to start API server.');
    error.code = 'STARTUP_FAILED';
    throw error;
  }
}

if (require.main === module) {
  startServer().catch((error) => {
    const message = error.code === 'INVALID_CONFIGURATION'
      ? error.message : 'Unable to start API server.';
    process.stderr.write(`API startup failed: ${message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { startServer };
