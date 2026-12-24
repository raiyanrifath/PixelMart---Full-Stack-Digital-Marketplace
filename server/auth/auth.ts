import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { connectMongo, getDatabaseMode } from '../db/mongo.ts';
import { env, isHttpsUrl } from '../config/env.ts';

type BetterAuthInstance = ReturnType<typeof createAuthInstance>;

function createAuthInstance(db: Awaited<ReturnType<typeof connectMongo>>['db'], client: Awaited<ReturnType<typeof connectMongo>>['client']) {
  const secureCookies = isHttpsUrl(env.appUrl) || env.isProduction;

  const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
  if (env.googleClientId && env.googleClientSecret) {
    socialProviders.google = {
      clientId: env.googleClientId,
      clientSecret: env.googleClientSecret,
    };
  }

  return betterAuth({
    secret: env.betterAuthSecret,
    baseURL: env.appUrl,
    basePath: '/api/auth',
    database:
      getDatabaseMode() === 'atlas'
        ? mongodbAdapter(db, { client })
        : mongodbAdapter(db),
    trustedOrigins: [
      env.appUrl,
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'https://*.run.app',
    ],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      maxPasswordLength: 128,
      requireEmailVerification: false,
      autoSignIn: true,
    },
    socialProviders,
    user: {
      modelName: 'users',
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'buyer',
          input: false,
        },
        isBlocked: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
        isVerifiedSeller: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
        },
        storeName: {
          type: 'string',
          required: false,
          input: false,
        },
        storeBio: {
          type: 'string',
          required: false,
          input: false,
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh daily
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const normalizedEmail = String(user.email || '').trim().toLowerCase();
            const assignedRole =
              env.adminEmail && normalizedEmail === env.adminEmail ? 'admin' : 'buyer';
            return {
              data: {
                ...user,
                email: normalizedEmail,
                role: assignedRole,
                isBlocked: false,
                isVerifiedSeller: false,
              },
            };
          },
        },
      },
    },
    advanced: {
      useSecureCookies: secureCookies,
      defaultCookieAttributes: secureCookies
        ? {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
            partitioned: true,
          }
        : {
            httpOnly: true,
            secure: false,
            sameSite: 'lax',
          },
    },
  });
}

let cachedAuth: BetterAuthInstance | null = null;

export async function getAuth(): Promise<BetterAuthInstance> {
  if (cachedAuth) return cachedAuth;
  const { db, client } = await connectMongo();
  cachedAuth = createAuthInstance(db, client);
  return cachedAuth;
}
