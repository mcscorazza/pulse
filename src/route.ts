import express, { json, Request, Response } from "express";
import IndexController from "./controller";
const router = express.Router();

/**
 * @openapi
 *
 * /:
 *  get:
 *    tags:
 *      - Status
 *    description: Responds OK if api is up and running
 *    responses:
 *      200:
 *        description: App is up and running
 */
router.get("/", (req: Request, res: Response) => {
  res.status(200).json({ message: "Ok" });
});

/**
 * @openapi
 * /batch:
 *   post:
 *     tags:
 *       - Batch
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               batch_id:
 *                 type: string
 *                 description: Unique batch identifier.
 *               batch_seq:
 *                 type: integer
 *                 description: Incremental integer starting from 1.
 *               datalogger_id:
 *                 type: string
 *                 description: Identifier of the datalogger (identical to inventory).
 *               trip_status:
 *                 type: string
 *                 enum: [START, ON_GOING, FINISH]
 *                 description: Status of the trip.
 *               direction:
 *                 type: string
 *                 enum: [A_TO_B, B_TO_A]
 *                 description: Direction of the trip.
 *               position:
 *                 type: array
 *                 items:
 *                   type: number
 *                 minItems: 2
 *                 maxItems: 2
 *                 description: Array with latitude and longitude.
 *               sensors:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       description: Sensor identifier (identical to inventory).
 *                     value:
 *                       type: array
 *                       description: Sensor readings, which can be an array of numbers or objects.
 *                       items:
 *                         anyOf:
 *                           - type: number
 *                           - type: object
 *                             properties:
 *                               x:
 *                                 type: number
 *                               y:
 *                                 type: number
 *                               z:
 *                                 type: number
 *                             required:
 *                               - x
 *                               - y
 *                               - z
 *                     timestamp:
 *                       type: integer
 *                       description: Numeric timestamp.
 *                   required:
 *                     - id
 *                     - value
 *                     - timestamp
 *             required:
 *               - batch_id
 *               - batch_seq
 *               - datalogger_id
 *               - trip_status
 *               - direction
 *               - position
 *               - sensors
 *             example:
 *               batchId: "c8c71d65-e810-4024-8f1e-cbba6fa71bc7"
 *               batchSeq: 1
 *               dataloggerId: "DL00001"
 *               tripStatus: "START"
 *               direction: "A_TO_B"
 *               latitude: -23.5594638
 *               longitude: -46.6591489
 *               sensors:
 *                 - id: "STG12423"
 *                   value:
 *                     - 567.44
 *                     - 438.20
 *                     - 210.61
 *                   timestamp: 1832523375
 *                 - id: "STG00142"
 *                   value:
 *                     - 665.90
 *                     - 234.80
 *                     - 664.00
 *                   timestamp: 1732575375
 *                 - id: "ACL00213"
 *                   value:
 *                     - x: 0.5
 *                       y: 1.0
 *                       z: 0.25
 *                     - x: 0.5
 *                       y: 0.9
 *                       z: 0.45
 *                   timestamp: 1732575375
 *     responses:
 *       200:
 *         description: Successful operation
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 batch_id:
 *                   type: string
 *                   description: Unique batch identifier.
 *                 batch_seq:
 *                   type: integer
 *                   description: The sequence number of the batch.
 *                 success:
 *                   type: boolean
 *                   description: Indicates if the operation was successful.
 *                 missing_batch_sequences:
 *                   type: array
 *                   items:
 *                     type: integer
 *                   description: Array of missing batch sequence numbers.
 *             example:
 *               batch_id: "c8c71d65-e810-4024-8f1e-cbba6fa71bc7"
 *               batch_seq: 35
 *               success: true
 *               missing_batch_sequences: [2, 23, 34]
 *       400:
 *         description: Bad Request - The request could not be processed due to client error.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *             example:
 *               success: false
 *               message: "Error message"
 *       500:
 *         description: Internal Server Error - An unknown error occurred.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *             example:
 *               success: false
 *               message: "Unknown error"
 */

router.post(
  "/batch",
  json({ limit: "1mb" }),
  async (req: Request, res: Response) => {
    await IndexController.batch(req, res);
  }
);

router.post("/echo", async (req: Request, res: Response) => {
  const { body } = req;
  res.status(200).json({ body });
});

export default router;
