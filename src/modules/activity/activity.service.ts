import { Types } from 'mongoose';
import { activityRepo } from './activity.repo.js';
import type { ActivityAction } from './activity.model.js';

export interface RecordInput {
  businessId: string;
  userId: string;
  action: ActivityAction;
  entityType?: string;
  entityId?: string;
  reason?: string;
  requestId?: string;
}

export const activityService = {
  record(input: RecordInput) {
    return activityRepo.insert({
      businessId: new Types.ObjectId(input.businessId),
      userId: new Types.ObjectId(input.userId),
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ? new Types.ObjectId(input.entityId) : undefined,
      reason: input.reason,
      requestId: input.requestId,
    });
  },
};
