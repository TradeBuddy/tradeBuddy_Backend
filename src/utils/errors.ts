export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly isOperational: boolean;
  /** Machine-readable context the client can act on (e.g. what changed before a lock was refused). */
  public readonly details?: Record<string, unknown>;

  constructor(message: string, statusCode: number, code: string, details?: Record<string, unknown>) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = true;
    this.details = details;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super(message, 404, "NOT_FOUND");
  }
}

export class BadRequestError extends AppError {
  constructor(message = "Bad request") {
    super(message, 400, "BAD_REQUEST");
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(message, 401, "UNAUTHORIZED");
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(message, 403, "FORBIDDEN");
  }
}

/** Live market data is off: the central (admin) Upstox account is not connected or its token has expired. */
export class BrokerNotConnectedError extends AppError {
  constructor(message = "Live market data is unavailable right now. Please contact your admin.") {
    super(message, 403, "BROKER_NOT_CONNECTED");
  }
}

export class ConflictError extends AppError {
  constructor(message = "Resource already exists", details?: Record<string, unknown>) {
    super(message, 409, "CONFLICT", details);
  }
}

export class DatabaseError extends AppError {
  constructor(message = "Database operation failed") {
    super(message, 500, "DATABASE_ERROR");
  }
}

export class ExternalServiceError extends AppError {
  constructor(message = "External service request failed") {
    super(message, 502, "EXTERNAL_SERVICE_ERROR");
  }
}

/** A premium feature without a valid subscription (402 - the client shows the upgrade / renew prompt). */
export class SubscriptionRequiredError extends AppError {
  /** `trialEnded`: what ran out was the free trial (no plan was ever bought), so the prompt says so. */
  constructor(feature: string, expired: boolean, trialEnded = false) {
    super(
      trialEnded
        ? "Your free trial has ended - choose a plan to keep using this feature"
        : expired
          ? "Your subscription has ended - renew to keep using this feature"
          : "This feature needs an active subscription or free trial",
      402,
      "SUBSCRIPTION_REQUIRED",
      { feature, expired, trialEnded }
    );
  }
}
