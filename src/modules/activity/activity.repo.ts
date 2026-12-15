import { ActivityModel, type ActivityDoc } from './activity.model.js';

export const activityRepo = {
  async insert(entry: Omit<ActivityDoc, 'createdAt'>) {
    await ActivityModel.create(entry);
  },
};
