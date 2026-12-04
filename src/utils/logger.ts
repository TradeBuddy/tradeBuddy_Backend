import axios from "axios";
import pino from "pino";
import { env } from "../config/env.js";

const MAX_BODY_CHARS = 1_000;

function truncatedBody(data: unknown): unknown {
  if (data === undefined || data === null) return data;
  const text = typeof data === "string" ? data : JSON.stringify(data);
  return text.length > MAX_BODY_CHARS ? `${text.slice(0, MAX_BODY_CHARS)}… [${text.length} chars]` : (typeof data === "string" ? data : JSON.parse(text));
}

/**
 * Errors are logged as `{ error }` (and sometimes `{ err }`) all over the codebase. Pino's default
 * only serializes `err`, so an AxiosError under `error` was written whole: request config, every
 * header - including the broker's `Authorization: Bearer <access token>` - and the raw request. That
 * leaked live Upstox tokens into the pm2 logs and grew one log file to several GB.
 * An AxiosError becomes method/url/status/code/message plus a truncated response body - never headers.
 */
export function serializeError(value: unknown): unknown {
  if (axios.isAxiosError(value)) {
    const config = value.config;
    return {
      type: "AxiosError",
      message: value.message,
      code: value.code,
      status: value.response?.status,
      method: config?.method?.toUpperCase(),
      url: config?.url && !/^https?:\/\//.test(config.url) ? `${config.baseURL ?? ""}${config.url}` : config?.url,
      response: truncatedBody(value.response?.data),
    };
  }
  if (value instanceof Error) {
    const serialized = pino.stdSerializers.err(value) as unknown as Record<string, unknown>;
    // A wrapped AxiosError (error.cause) goes through the same filter.
    if ("cause" in value && value.cause !== undefined) serialized.cause = serializeError(value.cause);
    return serialized;
  }
  return value;
}

export const logger = pino({
  level: env.isProduction ? "info" : "debug",
  serializers: { error: serializeError, err: serializeError },
  // Belt and braces for anything logged outside an error object.
  redact: {
    paths: ["accessToken", "*.accessToken", "access_token", "*.access_token", "headers.authorization", "headers.Authorization", "*.headers.authorization", "*.headers.Authorization"],
    censor: "[redacted]",
  },
  transport: env.isProduction
    ? undefined
    : {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:HH:MM:ss",
          ignore: "pid,hostname",
        },
      },
});
