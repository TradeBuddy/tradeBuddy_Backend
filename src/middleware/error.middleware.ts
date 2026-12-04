import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors.js";
import { sendError } from "../utils/api-response.js";
import { logger } from "../utils/logger.js";

export function errorMiddleware(
  error: Error,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction
): void {
  if (error instanceof AppError) {
    logger.warn(
      { code: error.code, path: req.path, message: error.message },
      "Handled application error"
    );

    sendError(res, error.message, error.code, error.statusCode, error.details);
    return;
  }

  logger.error({ error, path: req.path }, "Unhandled error");

  sendError(res, "Something went wrong", "INTERNAL_SERVER_ERROR", 500);
}

export function notFoundMiddleware(req: Request, res: Response): void {
  sendError(res, `Route ${req.method} ${req.path} not found`, "ROUTE_NOT_FOUND", 404);
}
