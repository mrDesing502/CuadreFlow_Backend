import { Errors } from '../../lib/http/errors.js';
import { activityService } from '../activity/activity.service.js';
import { settingsRepo } from './settings.repo.js';
import type { UpdateSettingsBody } from './settings.schemas.js';

export const settingsService = {
  get: (businessId: string) => settingsRepo.getView(businessId),

  async update(actor: { businessId: string; userId: string; requestId?: string }, body: UpdateSettingsBody) {
    const before = await settingsRepo.getView(actor.businessId);
    const ok = await settingsRepo.replace(actor.businessId, { matching: body.matching as typeof before.matching, retention: body.retention }, body.version);
    if (!ok) throw Errors.conflict('La configuración cambió: recarga e intenta de nuevo');
    // Solo nombres de bloques cambiados, nunca valores.
    const changed = (Object.keys(body.matching) as (keyof typeof before.matching)[]).filter(
      (k) => JSON.stringify(before.matching[k]) !== JSON.stringify(body.matching[k]),
    );
    if (before.retention.months !== body.retention.months) changed.push('retention' as never);
    await activityService.record({
      businessId: actor.businessId,
      userId: actor.userId,
      action: 'settings.update',
      entityType: 'settings',
      reason: `bloques: ${changed.join(',') || 'ninguno'}`,
      ...(actor.requestId ? { requestId: actor.requestId } : {}),
    });
    return settingsRepo.getView(actor.businessId);
  },
};
