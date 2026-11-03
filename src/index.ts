/* import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { httpResponse } from "./responses";
import { Batch, saveBatch } from "./service";

const requiredFields = [
  'batch_id',
  'batch_seq',
  'datalogger_id',
  'trip_status',
  'position',
  'direction',
  'sensors'
];

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const payloadString = JSON.stringify(event);
    const payloadSizeInBytes = Buffer.byteLength(payloadString, 'utf8');

    if (payloadSizeInBytes > 1048576) { // 1MB
      return httpResponse({ error: "Payload exceeds 1MB limit." }, 413);
    }

    const batch = JSON.parse(event.body as string) || {} as Batch;

    const missingFields = requiredFields.filter(field => !batch[field]);

    if (missingFields.length > 0) {
      const errorMessage = `Missing required fields: ${missingFields.join(', ')}`;
      return httpResponse({ error: errorMessage });
    }

    const missing_batch_sequences = await saveBatch(batch);

    return httpResponse({ batch_id: batch.batch_id, batch_seq: batch.batch_seq, missing_batch_sequences });

  } catch (error) {
    console.error(`Failed to process order: ${error instanceof Error ? error.message : 'Unknown error'}`);
    if (error instanceof Error && error.name === "AppError") {
      return httpResponse({ error: error.message }, 500)
    }
    return httpResponse({ error: 'Unknown error' }, 500)
  }
}; */

import express from "express";
import cors from "cors";
import path from "path";
import cookieParser from "cookie-parser";
import logger from "morgan";
import indexRouter from "./route";
import "dotenv/config";
// import swaggerDocs from "./utils/swagger";

const app = express();

app.use(cors());
app.use(logger("dev"));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "./public")));

const port = Number(process.env.PORT) || 3000;

// Routes
app.use("/", indexRouter);

app.set("port", port);

app.listen(port, "0.0.0.0", () => {
  console.log(`Server running on port ${port}`);
  // swaggerDocs(app, port);
});