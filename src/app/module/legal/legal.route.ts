import { Router } from "express";
import { validateRequest } from "../../middleware/validateRequest";
import { LegalController } from "./legal.controller";
import { LegalValidation } from "./legal.validation";

const router = Router();
router.post(
	"/facebook/deauthorize",
	validateRequest(LegalValidation.signedRequest),
	LegalController.deauthorize,
);
router.post(
	"/facebook/data-deletion",
	validateRequest(LegalValidation.signedRequest),
	LegalController.requestDataDeletion,
);
router.get("/data-deletion/:code", LegalController.deletionStatus);

export const LegalRoutes = router;
