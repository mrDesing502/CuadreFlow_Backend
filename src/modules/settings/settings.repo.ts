import { Types } from 'mongoose';
import { mergeEngineSettings, type EngineSettings, type EngineSettingsOverrides } from '../../engine/index.js';
import { SettingsModel, type SettingsDoc } from './settings.model.js';
import { engineOverridesSchema, engineSettingsSchema } from './settings.schemas.js';

export const settingsRepo = {
  /**
   * Parámetros del motor del negocio: valores por defecto + `settings.matching` validado.
   * Si lo guardado no valida, se usan los valores por defecto (nunca un valor sin validar).
   */
  async getEngineSettings(businessId: string | Types.ObjectId): Promise<EngineSettings> {
    const doc = await SettingsModel.findOne({ businessId: new Types.ObjectId(String(businessId)) }).lean<SettingsDoc>().exec();
    const parsed = engineOverridesSchema.safeParse(doc?.matching ?? {});
    const merged = mergeEngineSettings(parsed.success ? (parsed.data as EngineSettingsOverrides) : {});
    return engineSettingsSchema.parse(merged) as EngineSettings;
  },

  /** Solo para scripts y tests (F4 expone la edición con versionado). */
  async upsertMatching(businessId: Types.ObjectId, matching: EngineSettingsOverrides): Promise<void> {
    const data = engineOverridesSchema.parse(matching);
    await SettingsModel.updateOne({ businessId }, { $set: { matching: data }, $setOnInsert: { version: 1 } }, { upsert: true }).exec();
  },
};
