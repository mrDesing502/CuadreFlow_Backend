import { Types } from 'mongoose';
import { mergeEngineSettings, type EngineSettings, type EngineSettingsOverrides } from '../../engine/index.js';
import { SettingsModel, type SettingsDoc } from './settings.model.js';
import { engineOverridesSchema, engineSettingsSchema } from './settings.schemas.js';

const DEFAULT_RETENTION_MONTHS = 12;

export interface SettingsView {
  matching: EngineSettings;
  retention: { months: number };
  version: number;
}

const validMonths = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 120;
const oid = (id: string | Types.ObjectId) => new Types.ObjectId(String(id));

export const settingsRepo = {
  /**
   * Parámetros del motor del negocio: valores por defecto + `settings.matching` validado.
   * Si lo guardado no valida, se usan los valores por defecto (nunca un valor sin validar).
   */
  async getEngineSettings(businessId: string | Types.ObjectId): Promise<EngineSettings> {
    const doc = await SettingsModel.findOne({ businessId: oid(businessId) }).lean<SettingsDoc>().exec();
    const parsed = engineOverridesSchema.safeParse(doc?.matching ?? {});
    const merged = mergeEngineSettings(parsed.success ? (parsed.data as EngineSettingsOverrides) : {});
    return engineSettingsSchema.parse(merged) as EngineSettings;
  },

  /** Solo para scripts y tests (la API usa `replace` con versión). */
  async upsertMatching(businessId: Types.ObjectId, matching: EngineSettingsOverrides): Promise<void> {
    const data = engineOverridesSchema.parse(matching);
    await SettingsModel.updateOne({ businessId }, { $set: { matching: data }, $setOnInsert: { version: 1 } }, { upsert: true }).exec();
  },

  /** Meses de retención del negocio (12 si no hay documento o el valor es inválido). */
  async getRetentionMonths(businessId: string | Types.ObjectId): Promise<number> {
    const doc = await SettingsModel.findOne({ businessId: oid(businessId) }).lean<SettingsDoc>().exec();
    const m = doc?.retention?.months;
    return validMonths(m) ? m : DEFAULT_RETENTION_MONTHS;
  },

  /** Vista completa (efectiva) para la API; `version` 1 si no hay documento. */
  async getView(businessId: string | Types.ObjectId): Promise<SettingsView> {
    const doc = await SettingsModel.findOne({ businessId: oid(businessId) }).lean<SettingsDoc>().exec();
    return {
      matching: await settingsRepo.getEngineSettings(businessId),
      retention: { months: await settingsRepo.getRetentionMonths(businessId) },
      version: doc?.version ?? 1,
    };
  },

  /**
   * Reemplazo completo con bloqueo optimista. `false` si `version` no coincide
   * (o si dos altas simultáneas chocan en el índice único).
   */
  async replace(businessId: string | Types.ObjectId, data: { matching: EngineSettings; retention: { months: number } }, version: number): Promise<boolean> {
    const id = oid(businessId);
    const updated = await SettingsModel.findOneAndUpdate(
      { businessId: id, version },
      { $set: { matching: data.matching, retention: data.retention }, $inc: { version: 1 } },
    ).exec();
    if (updated) return true;
    if (version !== 1) return false;
    try {
      await SettingsModel.create({ businessId: id, matching: data.matching, retention: data.retention, version: 2 });
      return true;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return false;
      throw e;
    }
  },
};
