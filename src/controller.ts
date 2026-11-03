import { Request, Response } from 'express';
import 'dotenv/config';
import { httpResponse } from './responses';
import { AppError, saveBatch } from './service';

export class IndexController {
  async batch(req: Request, res: Response): Promise<Response> {
    try {
      const requiredFields = [
        'batch_id',
        'batch_seq',
        'datalogger_id',
        'trip_status',
        'position',
        'direction',
        'sensors'
      ];

      const missingFields = requiredFields.filter(field => !req.body[field]);

      if (missingFields.length > 0) {
        const errorMessage = `Missing required fields: ${missingFields.join(', ')}`;
        return res.status(400).json(httpResponse({ error: errorMessage }));
      }

      await saveBatch({ ...req.body });

      return res.json(httpResponse({
        batch_id: req.body.batch_id,
        batch_seq: req.body.batch_seq,
      }));

    } catch (error: any) {
      if( error instanceof AppError) {
        return res.status(error.code).json(httpResponse({ error: error.message }));
      }
    }
    return res.status(500).json(httpResponse({ error: 'Unknown error' }));
  }
}

export default new IndexController()
