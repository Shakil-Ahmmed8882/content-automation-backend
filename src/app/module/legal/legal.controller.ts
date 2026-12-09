import type { Request, Response } from "express";
import httpStatus from "http-status";
import { catchAsync } from "../../utils/catchAsync";
import { sendResponse } from "../../utils/sendResponse";
import { LegalService } from "./legal.service";

const deauthorize = catchAsync(async (req: Request, res: Response) => {
	await LegalService.deauthorize(req.body.signed_request);
	res.status(httpStatus.OK).json({});
});

const requestDataDeletion = catchAsync(async (req: Request, res: Response) => {
	const result = await LegalService.requestDataDeletion(req.body.signed_request);
	res.status(httpStatus.OK).json(result);
});

const deletionStatus = catchAsync(async (req: Request, res: Response) => {
	const result = await LegalService.deletionStatus(req.params.code as string);
	sendResponse(res, {
		statusCode: httpStatus.OK,
		success: true,
		message: "Deletion status fetched successfully",
		data: result,
	});
});

export const LegalController = { deauthorize, requestDataDeletion, deletionStatus };
