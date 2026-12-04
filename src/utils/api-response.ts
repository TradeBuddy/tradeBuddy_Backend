import type { Response } from "express";

export function sendSuccess<T>(
  res: Response,
  data: T,
  message = "Request successful",
  statusCode = 200
): Response {
  return res.status(statusCode).json({
    success: true,
    message,
    data,
  });
}

export function sendError(
  res: Response,
  message: string,
  code: string,
  statusCode = 500,
  details?: Record<string, unknown>
): Response {
  return res.status(statusCode).json({
    success: false,
    message,
    error: details ? { code, details } : { code },
  });
}
