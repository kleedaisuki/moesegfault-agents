export interface Principal {
  account_id: string;
  csrf_token?: string;
  via_api_key: boolean;
  billing_refresh_failed: boolean;
}

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  WORKSPACES: R2Bucket;
  CONVERSATIONS: R2Bucket;
  DIAGNOSTICS: R2Bucket;
  SESSIONS: DurableObjectNamespace;
  SESSION_4G: DurableObjectNamespace;
  AUTH_SESSIONS: DurableObjectNamespace;
  CONVERSATION_STATE: DurableObjectNamespace;
  MODEL_OPERATIONS: DurableObjectNamespace;
  FILE_INGEST: DurableObjectNamespace;
  INGRESS_RATE_LIMITER?: RateLimiter;
  ACCOUNT_RATE_LIMITER?: RateLimiter;
  MUTATION_RATE_LIMITER?: RateLimiter;
  ASSETS?: Fetcher;
  AI?: Ai;
  VECTORIZE?: VectorizeIndex;
  DATA_ENCRYPTION_KEY: string;
  IDENTITY_ISSUER: string;
  IDENTITY_WEB_CLIENT_ID: string;
  IDENTITY_NATIVE_CLIENT_ID: string;
  IDENTITY_NATIVE_REDIRECT_URI: string;
  IDENTITY_REDIRECT_URI: string;
  IDENTITY_CLIENT_KID: string;
  IDENTITY_CLIENT_PRIVATE_JWK?: string;
  BILLING_API_ORIGIN: string;
  BILLING_PRODUCT_ID: string;
  APP_ORIGIN: string;
  ALLOWED_ORIGIN: string;
  ENVIRONMENT: string;
  BUILD_ID?: string;
  DEFAULT_PROVIDER: string;
  DEFAULT_MODEL: string;
  MODEL_REGISTRY_JSON: string;
  MODEL_PRICING_JSON: string;
  RESOURCE_PRICING_JSON: string;
  RUN_RESOURCE_RESERVATION_MICROUSD?: string;
  FREE_GRANT_BUDGET_MICROUSD_PER_DAY?: string;
  SUBSCRIBE_URL?: string;
  BILLING_MODE?: string;
  OPENROUTER_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  OPENROUTER_BASE_URL?: string;
  DEEPSEEK_BASE_URL?: string;
  HOSTED_TOOL_RUNTIMES?: string;
  FILE_SEARCH_PROFILE_JSON?: string;
  [key: string]: unknown;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = Record<string, unknown>;
