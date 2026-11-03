import { DynamoDBClient, } from "@aws-sdk/client-dynamodb"
import { PutCommand } from "@aws-sdk/lib-dynamodb"

export class AppError extends Error {
  code: number
  constructor(message: string, code: number = 500) {
    super(message)
    this.name = "AppError"
    this.code = code
  }
}

export type Batch = {
  batch_id: string
  batch_seq: number
  datalogger_id: string
  trip_status: string
  direction: string
  battery: string
  position: number[]
  sensors: string
}

const client = new DynamoDBClient({})

export const saveBatch = async (batch: Batch): Promise<any> => {
  const TABLE_NAME = process.env.TABLE_NAME

  const {
    batch_id,
    batch_seq,
    datalogger_id,
    trip_status,
    direction,
    position,
    battery,
    sensors,
  } = batch

  try {
    const putCommand = new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        id: `${batch_id}_${batch_seq}`,
        batch_id,
        batch_seq,
        datalogger_id,
        trip_status,
        direction,
        position,
        battery,
        sensors,
        timestamp: Date.now()
      },
      ConditionExpression: "attribute_not_exists(id)",
    })

    await client.send(putCommand);
    console.log(`Stored batch id: ${batch_id}_${batch_seq}`);
  } catch (error: any) {
    if (error.name === "ConditionalCheckFailedException") {
      throw new AppError("Batch Sequence already exist", 409);
    }

    throw new AppError("Error saving batch", 500);
  }
}