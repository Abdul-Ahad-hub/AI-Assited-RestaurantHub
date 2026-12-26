import { getDb } from './db';

/**
 * Legacy seed identifier sets kept purely for compatibility and database purity checks.
 * Dummy/demo accounts and restaurants live strictly in hardcoded memory (server/demoData.ts)
 * and are NEVER inserted into SQLite or PostgreSQL.
 */
export const SEED_USER_IDS = new Set([
  'usr_admin_1',
  'usr_owner_abdul',
  'usr_owner_zaffran',
  'usr_owner_smash',
  'usr_customer_1',
  'usr_customer_2'
]);

export const SEED_RESTAURANT_IDS = new Set([
  'rest_abdul_ahad',
  'rest_zaffran',
  'rest_smash',
  'rest_sakura',
  'rest_napoli',
  'rest_levant',
  'rest_green',
  'rest_cedar',
  'rest_emerald',
  'rest_pending_lahore'
]);

/**
 * Ensures the real database schema is initialized and free of any legacy seed records.
 * Intentionally inserts zero rows.
 */
export function ensureSeeded() {
  getDb();
}
