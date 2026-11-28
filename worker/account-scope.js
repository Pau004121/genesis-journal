/** An omitted account preserves the original API default; an explicit bad ID never falls back. */
export async function ownedAccount(db, ownerId, payload = {}) {
  if (Object.hasOwn(payload, 'profile_id')) {
    const id = payload.profile_id;
    const profile = typeof id === 'string' && id.length > 0 && id.length <= 100
      ? await db.prepare('SELECT * FROM profiles WHERE id = ? AND owner_id = ?').bind(id, ownerId).first() : null;
    if (!profile) { const error = new Error('Account not found'); error.status = 404; throw error; }
    return profile;
  }
  return db.prepare('SELECT * FROM profiles WHERE owner_id = ? ORDER BY created_at,id LIMIT 1').bind(ownerId).first();
}

export async function ownedAccounts(db, ownerId) {
  return (await db.prepare('SELECT * FROM profiles WHERE owner_id = ? ORDER BY created_at,id').bind(ownerId).all()).results;
}
