const { z } = require('zod');
const { isIP } = require('node:net');

const originSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}, 'Expected an exact HTTP(S) origin without a path');

const seconds = (fallback, max) => z.string().regex(/^\d+$/).transform(Number)
  .pipe(z.number().int().min(1).max(max)).prefault(String(fallback));

// Encoding/shape checks reject common mistakes; randomness must come from a CSPRNG.
function strongSigningSecret(value) {
  if (!/^(?:[a-fA-F0-9]{2}){32,64}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'hex');
  const counts = new Map();
  for (const byte of bytes) counts.set(byte, (counts.get(byte) || 0) + 1);
  if (counts.size < 16 || Math.max(...counts.values()) > bytes.length / 4) return false;
  if (/^(.{1,64})\1+$/i.test(value)) return false;
  if (/secret|change.?me|replace|placeholder|default|password|example/i.test(bytes.toString('utf8'))) return false;
  const step = (bytes[1] - bytes[0] + 256) % 256;
  return !bytes.every((byte, index) => !index || (byte - bytes[index - 1] + 256) % 256 === step);
}

function proxyAddress(value) {
  const parts = value.split('/');
  const version = isIP(parts[0]);
  if (!version || parts.length > 2) return false;
  if (parts.length === 1) return true;
  return /^\d+$/.test(parts[1]) && Number(parts[1]) > 0 && Number(parts[1]) <= (version === 4 ? 32 : 128);
}

const envSchema = z.object({
  RECOVERY_SMTP_USER: z.email().max(254).optional().or(z.literal('')),
  RECOVERY_SMTP_PASSWORD: z.string().min(1).max(512).optional().or(z.literal('')),
  RECOVERY_EMAIL_FROM: z.email().max(254).optional().or(z.literal('')),
  RECOVERY_TOKEN_TTL_SECONDS: seconds(900, 1800),
  // disabled: request intake only. operator: intake plus operator-reviewed fulfillment
  // processed by the server worker. enabled: self-service review and confirmation.
  ACCOUNT_DELETION_AUTOMATION: z.enum(['enabled', 'operator', 'disabled']).default('disabled'),
  // 32 random bytes as hex; encrypts the requester's email until the completion notice is sent.
  ACCOUNT_DELETION_NOTICE_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/).refine(strongSigningSecret).optional().or(z.literal('')),
  // How sign-in codes are sent by SMS. test: no SMS, the code is always 123456 (never in production).
  OTP_PROVIDER: z.enum(['blacksms', 'test', 'disabled']).default('disabled'),
  BLACKSMS_API_KEY: z.string().min(8).max(512).optional().or(z.literal('')),
  // The approved sender ID BLACKSMS sends codes from. Without it codes are not sent.
  BLACKSMS_SENDER_ID: z.string().regex(/^[A-Za-z0-9]{1,20}$/).optional().or(z.literal('')),
  // Phone push notifications. fcm: Firebase Cloud Messaging with the service
  // account file at FIREBASE_CREDENTIALS_FILE (outside the project, never committed).
  PUSH_PROVIDER: z.enum(['fcm', 'disabled']).default('disabled'),
  FIREBASE_CREDENTIALS_FILE: z.string().max(1024).regex(/^\/[^\0]+\.json$/).optional().or(z.literal('')),
  API_BIND_HOST: z.string().refine((value) => Boolean(isIP(value))).optional(),
  TRUSTED_PROXIES: z.string().default('').transform((value) =>
    value.split(',').map((address) => address.trim()).filter(Boolean)
  ).pipe(z.array(z.string().refine(proxyAddress)).max(10)),
  CLOUDINARY_CLOUD_NAME: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional().or(z.literal('')),
  CLOUDINARY_API_KEY: z.string().regex(/^[0-9]{1,100}$/).optional().or(z.literal('')),
  CLOUDINARY_API_SECRET: z.string().min(10).max(256).optional().or(z.literal('')),
  JWT_ACCESS_SECRET: z.string().refine(strongSigningSecret),
  JWT_ISSUER: z.string().trim().min(1).max(200),
  JWT_AUDIENCE: z.string().trim().min(1).max(200),
  ACCESS_TOKEN_TTL_SECONDS: seconds(600, 900),
  REFRESH_TOKEN_TTL_SECONDS: seconds(604800, 2592000),
  SESSION_TTL_SECONDS: seconds(2592000, 7776000),
  ENABLE_BOOTSTRAP_ROUTES: z.enum(['true', 'false']).default('false'),
  MONGO_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\/[^\s]+$/, 'Expected a MongoDB connection URI'),
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(65535)).prefault('3000'),
  BOOTSTRAP_PORT: seconds(3002, 65535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ALLOWED_ORIGINS: z.string().default('').transform((value) =>
    value.split(',').map((origin) => origin.trim()).filter(Boolean)
  ).pipe(z.array(originSchema)),
}).superRefine((env, context) => {
  const photoKeys = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
  if (photoKeys.some((key) => env[key]) && !photoKeys.every((key) => env[key])) {
    context.addIssue({ code: 'custom', path: ['CLOUDINARY_CLOUD_NAME'], message: 'Configure all Cloudinary credentials or leave all empty' });
  }
  if (env.ACCOUNT_DELETION_AUTOMATION !== 'disabled') {
    // Automated deletion must be able to send its completion notice.
    for (const key of ['ACCOUNT_DELETION_NOTICE_KEY', 'RECOVERY_SMTP_USER', 'RECOVERY_SMTP_PASSWORD', 'RECOVERY_EMAIL_FROM']) {
      if (!env[key]) context.addIssue({ code: 'custom', path: [key], message: 'Required when account deletion automation is enabled' });
    }
  }
  if (env.PUSH_PROVIDER === 'fcm' && !env.FIREBASE_CREDENTIALS_FILE) {
    context.addIssue({ code: 'custom', path: ['FIREBASE_CREDENTIALS_FILE'], message: 'Required when PUSH_PROVIDER is fcm' });
  }
  if (env.OTP_PROVIDER === 'blacksms' && !env.BLACKSMS_API_KEY) {
    context.addIssue({ code: 'custom', path: ['BLACKSMS_API_KEY'], message: 'Required when OTP_PROVIDER is blacksms' });
  }
  if (env.OTP_PROVIDER === 'test' && ['production', 'staging'].includes(env.NODE_ENV)) {
    context.addIssue({ code: 'custom', path: ['OTP_PROVIDER'], message: 'The test OTP provider is for development only' });
  }
  if (env.ENABLE_BOOTSTRAP_ROUTES === 'true') {
    if (!['development', 'test'].includes(env.NODE_ENV)) {
      context.addIssue({ code: 'custom', path: ['ENABLE_BOOTSTRAP_ROUTES'], message: 'Bootstrap is local development/test only' });
    }
    if (env.BOOTSTRAP_PORT === env.PORT) {
      context.addIssue({ code: 'custom', path: ['BOOTSTRAP_PORT'], message: 'Bootstrap requires a separate port' });
    }
  }
});

function loadConfig(environment = process.env) {
  const result = envSchema.safeParse(environment);
  if (!result.success) {
    // Report field names, never raw environment values.
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    const error = new Error(`Invalid environment configuration: ${fields.join(', ')}`);
    error.code = 'INVALID_CONFIGURATION';
    throw error;
  }
  return Object.freeze({
    recovery: Object.freeze({ user: result.data.RECOVERY_SMTP_USER,
      password: result.data.RECOVERY_SMTP_PASSWORD, from: result.data.RECOVERY_EMAIL_FROM,
      ttl: result.data.RECOVERY_TOKEN_TTL_SECONDS }),
    accountDeletion: Object.freeze({ mode: result.data.ACCOUNT_DELETION_AUTOMATION,
      automated: result.data.ACCOUNT_DELETION_AUTOMATION === 'enabled',
      noticeKey: result.data.ACCOUNT_DELETION_NOTICE_KEY ? Buffer.from(result.data.ACCOUNT_DELETION_NOTICE_KEY, 'hex') : null }),
    otp: Object.freeze({ provider: result.data.OTP_PROVIDER, blackSmsApiKey: result.data.BLACKSMS_API_KEY || undefined,
      blackSmsSenderId: result.data.BLACKSMS_SENDER_ID || undefined }),
    push: Object.freeze({ provider: result.data.PUSH_PROVIDER, credentialsFile: result.data.FIREBASE_CREDENTIALS_FILE || undefined }),
    cloudinary: Object.freeze({ cloudName: result.data.CLOUDINARY_CLOUD_NAME,
      apiKey: result.data.CLOUDINARY_API_KEY, apiSecret: result.data.CLOUDINARY_API_SECRET }),
    jwtAccessSecret: result.data.JWT_ACCESS_SECRET,
    jwtIssuer: result.data.JWT_ISSUER,
    jwtAudience: result.data.JWT_AUDIENCE,
    accessTokenTtl: result.data.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtl: result.data.REFRESH_TOKEN_TTL_SECONDS,
    sessionTtl: result.data.SESSION_TTL_SECONDS,
    nodeEnv: result.data.NODE_ENV,
    mongoUri: result.data.MONGO_URI,
    enableBootstrapRoutes: result.data.ENABLE_BOOTSTRAP_ROUTES === 'true',
    port: result.data.PORT,
    bindHost: result.data.API_BIND_HOST,
    trustedProxies: Object.freeze([...new Set(result.data.TRUSTED_PROXIES)]),
    bootstrapPort: result.data.BOOTSTRAP_PORT,
    logLevel: result.data.LOG_LEVEL,
    allowedOrigins: Object.freeze([...new Set(result.data.ALLOWED_ORIGINS)]),
  });
}

module.exports = { loadConfig };
