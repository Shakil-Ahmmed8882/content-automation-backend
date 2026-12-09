import type { NextFunction, Request, Response } from "express";
import httpStatus from "http-status";
import { Prisma } from "../../generated/prisma/client";
import { ConnectorError } from "../module/connection/connection.interface";
import { AppError } from "../utils/appError";

type ErrorDetails = { statusCode: number; message: string };
const UNKNOWN_ERROR: ErrorDetails = {
	statusCode: httpStatus.INTERNAL_SERVER_ERROR,
	message: "Internal Server Error",
};

const mapPrismaError = (err: unknown): ErrorDetails | null => {
	if (err instanceof Prisma.PrismaClientValidationError) {
		return {
			statusCode: httpStatus.BAD_REQUEST,
			message: "You have provided incorrect field type or missing fields",
		};
	}
	if (err instanceof Prisma.PrismaClientKnownRequestError) {
		if (err.code === "P2002") {
			return { statusCode: httpStatus.BAD_REQUEST, message: "Duplicate Key Error" };
		}
		if (err.code === "P2003") {
			return { statusCode: httpStatus.BAD_REQUEST, message: "Foreign key constraint failed" };
		}
		if (err.code === "P2025") {
			return {
				statusCode: httpStatus.BAD_REQUEST,
				message:
					"An operation failed because it depends on one or more records that were required but not found.",
			};
		}
		return null;
	}
	if (err instanceof Prisma.PrismaClientInitializationError) {
		if (err.errorCode === "P1000") {
			return {
				statusCode: httpStatus.UNAUTHORIZED,
				message: "Authentication failed against database server. Please check your credentials",
			};
		}
		if (err.errorCode === "P1001") {
			return { statusCode: httpStatus.BAD_REQUEST, message: "Can't reach database server" };
		}
		return null;
	}
	if (err instanceof Prisma.PrismaClientUnknownRequestError) {
		return {
			statusCode: httpStatus.INTERNAL_SERVER_ERROR,
			message: "Error occurred during query execution",
		};
	}
	return null;
};

const mapError = (err: unknown): ErrorDetails => {
	if (err instanceof AppError) {
		return { statusCode: err.statusCode, message: err.message };
	}
	return mapPrismaError(err) ?? UNKNOWN_ERROR;
};

const errorCodeForResponse = (err: unknown): string | undefined => {
	if (err instanceof ConnectorError) {
		return err.code;
	}
	if (err instanceof AppError && "code" in err && typeof err.code === "string") {
		return err.code;
	}
	return undefined;
};

const platformKeyForResponse = (err: unknown): string | undefined => {
	if (err instanceof AppError && "platformKey" in err && typeof err.platformKey === "string") {
		return err.platformKey;
	}
	return undefined;
};

export const globalErrorHandler = (
	err: unknown,
	_req: Request,
	res: Response,
	_next: NextFunction,
) => {
	const details = mapError(err);
	const errorCode = errorCodeForResponse(err);
	const platformKey = platformKeyForResponse(err);

	res.status(details.statusCode).json({
		success: false,
		statusCode: details.statusCode,
		name: err instanceof AppError ? err.name : "Error",
		message: details.message,
		...(errorCode ? { code: errorCode } : {}),
		...(platformKey ? { platformKey } : {}),
	});
};
