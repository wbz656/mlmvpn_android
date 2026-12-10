//
// Subscription admission caps for Config Studio.
//

function studioIsFreeUser(user) {
  return !!(user && typeof user.username === 'string' &&
    user.username.toLowerCase().endsWith('_free'));
}

/**
 * Whether this account has run out of TIME, as opposed to out of volume.
 */
function studioExpiryAt(user) {
  if (!user) return 0;
  if (user.expires_at) return Number(user.expires_at) || 0;
  if (!user.expiry_days || !user.created_at) return 0;
  return new Date(user.created_at).getTime() + (user.expiry_days * 24 * 60 * 60 * 1000);
}

function isUserExpired(user) {
  if (studioIsFreeUser(user)) return false;
  const at = studioExpiryAt(user);
  return at > 0 && Date.now() > at;
}

async function resetDailyIfDue(env, user) {
  if (studioIsFreeUser(user)) return;
  const now = Date.now();
  if ((now - (user.daily_reset_at || 0)) <= 86400000) return;
  try {
    await env.DB.prepare(
      "UPDATE users SET daily_used_gb = 0, daily_used_bytes = 0, daily_reset_at = ? WHERE " +
      (user.uid ? "uid = ?" : "username = ?")
    ).bind(now, user.uid || user.username).run();
    user.daily_used_gb = 0;
    user.daily_used_bytes = 0;
    user.daily_reset_at = now;
  } catch (e) { }
}

async function studioResetQuotaIfDue(env, user) {
  if (studioIsFreeUser(user)) return;
  const policy = user && user.quota_reset_policy;
  if (!policy || policy === 'none') return;
  const period = policy === 'daily' ? 86400000
    : policy === 'weekly' ? 7 * 86400000
    : policy === 'monthly' ? 30 * 86400000
    : 0;
  if (!period) return;

  const now = Date.now();
  let next = Number(user.quota_reset_at) || 0;
  if (!next) {
    try {
      await env.DB.prepare('UPDATE users SET quota_reset_at = ? WHERE uid = ?').bind(now + period, user.uid).run();
      user.quota_reset_at = now + period;
    } catch (e) { }
    return;
  }
  if (now < next) return;

  while (next <= now) next += period;
  try {
    await env.DB.prepare(
      'UPDATE users SET used_bytes = 0, used_gb = 0, quota_reset_at = ?, updated_at = ? WHERE uid = ?'
    ).bind(next, now, user.uid).run();
    user.used_bytes = 0;
    user.used_gb = 0;
    user.quota_reset_at = next;
  } catch (e) { }
}

function isUserCapped(user) {
  if (studioIsFreeUser(user)) return false;
  if (!user || user.is_active === 0) return true;
  const quota = studioQuotaOf(user);
  if (quota > 0 && studioTotalUsedOf(user) >= quota) return true;
  const daily = studioDailyQuotaOf(user);
  if (daily > 0 && studioDailyUsedOf(user) >= daily) return true;
  if (isUserExpired(user)) return true;
  return false;
}

function studioRoomBytes(user, pending) {
  if (studioIsFreeUser(user)) return Infinity;
  let room = Infinity;
  const quota = studioQuotaOf(user);
  if (quota > 0) room = Math.min(room, quota - studioTotalUsedOf(user));
  const daily = studioDailyQuotaOf(user);
  if (daily > 0) room = Math.min(room, daily - studioDailyUsedOf(user));
  return room - (pending || 0);
}

function studioCommitThreshold(user) {
  return studioThresholdFor(studioRoomBytes(user, 0));
}

async function studioAdmitConnection(env, ctx, found, request) {
  let user = found && found.user;
  let rowAt = found ? found.at : Date.now();
  if (!user || user.is_active === 0 || user.deleted_at) {
    return {
      ok: false,
      kind: user ? 'tunnel.disabled' : 'tunnel.unknown_credential',
      uid: user && (user.uid || user.username),
      detail: user ? user.username : null,
    };
  }

  const freeUser = studioIsFreeUser(user);
  await resetDailyIfDue(env, user);
  await studioResetQuotaIfDue(env, user);

  let room = studioMeterRoom(user);
  if ((isUserCapped(user) || room <= 0) && found.cached && found.load) {
    studioDropCachedUser(found.kind, found.key);
    const fresh = await found.load();
    if (fresh) {
      user = fresh;
      rowAt = Date.now();
      await resetDailyIfDue(env, user);
      await studioResetQuotaIfDue(env, user);
      room = studioRoomBytes(user, studioMeterUnwritten(user));
    }
  }

  if (!user || user.is_active === 0) {
    return { ok: false, kind: 'tunnel.disabled', uid: user && (user.uid || user.username), detail: user && user.username };
  }
  if (!freeUser && (isUserCapped(user) || room <= 0)) {
    const kind = isUserExpired(user) ? 'tunnel.expired'
      : (studioDailyQuotaOf(user) > 0 && studioDailyUsedOf(user) >= studioDailyQuotaOf(user)
        ? 'tunnel.daily_quota' : 'tunnel.quota');
    if (isUserExpired(user)) {
      try {
        await env.DB.prepare('UPDATE users SET is_active = 0, last_active = 0 WHERE ' + (user.uid ? 'uid = ?' : 'username = ?'))
          .bind(user.uid || user.username).run();
      } catch (e) { }
    }
    return { ok: false, kind, uid: user.uid || user.username, detail: user.username };
  }

  await studioStartOnFirstConnect(env, user);

  // A username ending in _free is an unrestricted/free account. It bypasses volume,
  // expiry, and device/IP connection limits across every transport.
  if (studioIsFreeUser(user)) {
    return { ok: true, user, presence: { allow: true, skip: true, mode: 'free' }, rowAt };
  }

  const presence = await studioPresenceAdmit(env, ctx, user, request);
  if (!presence.allow) {
    return { ok: false, kind: 'tunnel.' + (presence.reason || 'refused'), uid: user.uid || user.username, detail: user.username };
  }
  return { ok: true, user, presence, rowAt };
}

async function studioStartOnFirstConnect(env, user) {
  if (studioIsFreeUser(user)) return;
  if (!user || user.expiry_mode !== 'on_first_connect') return;
  if (user.first_connect_at) return;
  const days = Number(user.activation_days) || 0;
  const now = Date.now();
  const expiresAt = days > 0 ? now + days * 86400000 : null;
  try {
    await env.DB.prepare(
      'UPDATE users SET first_connect_at = ?, expires_at = ?, expiry_days = ?, updated_at = ? WHERE uid = ?'
    ).bind(now, expiresAt, days > 0 ? days : null, now, user.uid).run();
    user.first_connect_at = now;
    user.expires_at = expiresAt;
    user.expiry_days = days > 0 ? days : null;
  } catch (e) { }
}
