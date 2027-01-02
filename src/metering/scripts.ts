/**
 * The Redis side of local metering. Every step that must not be seen half done
 * is one script. The scripts build their own key names, so they need a single
 * primary; Redis Cluster is not supported.
 *
 * Keys, all under `revkeen:v1:<namespace>:`
 *   q:<shard>     list    events waiting to be sent, oldest first: "<seq> <json>"
 *   lock:<shard>  string  the process sending that shard
 *   s:<S>         hash    one balance; S is "<meter>|<subscription>|<customer>"
 *     base, bn    RevKeen's total and event count at `as_of`
 *     counted     the part of `base` that takes from the allowance; `trial_end`
 *                 is when the free trial running at `as_of` ends, or "". Both
 *                 belong to the total stored as `counted_gen`
 *     cur, n      the same plus every pending event, so a read is constant work
 *     gen         goes up with each total stored; a slower, older one is refused
 *     chg         goes up with each change RevKeen announces
 *   s:<S>:p, :o   hash, zset  pending events (key -> "seq|quantity|unique"), by age
 *   s:<S>:u, :k   sets    unique values pending, and those RevKeen has counted
 *   s:<S>:d       zset    keys RevKeen has recorded lately, by when: the same key
 *                 again is already in `base`, so it must not be added on top
 *   s:<S>:r       zset    reservations "<id>|<quantity>", by when they expire
 *                 A customer's benefits are a balance too, with "benefits" as the
 *                 meter and one field, `benefits` (json), in place of the numbers.
 *   held          zset    balances being kept up to date, by when last read
 *   dirty         set     balances to fetch again
 *   c:<customer>  set     the balances of one RevKeen customer
 *   feed, pull, settings, seq
 *
 * A pending event leaves a balance only when RevKeen says it has recorded it
 * (APPLY), when it was refused (SETTLE), or when nobody reads the balance: then
 * the next read starts from RevKeen's total, which already includes it.
 */

export const SHARDS = 8;
/** A balance nobody has read for this long is no longer kept up to date. */
export const HELD_FOR_MS = 3_600_000;
/**
 * How many recorded keys one balance remembers, and for how long after the last
 * one. A repeat that comes later is corrected when RevKeen answers `duplicate`.
 */
const RECORDED_KEYS = 10_000;
const RECORDED_SECONDS = 600;

const PRELUDE = `
local P = ARGV[1]
local TTL = 604800
local call = redis.call
local function now() local t = call('TIME'); return t[1] * 1000 + math.floor(t[2] / 1000) end
local function int(n) return string.format('%.0f', n) end
local function fold(s, agg, q, u)
  if agg == 'sum' then call('HINCRBYFLOAT', s, 'cur', q)
  elseif agg == 'count' then call('HINCRBYFLOAT', s, 'cur', 1)
  elseif agg == 'max' then
    local c = call('HMGET', s, 'cur', 'n')
    if (tonumber(c[2]) or 0) == 0 or tonumber(q) > tonumber(c[1]) then call('HSET', s, 'cur', q) end
  elseif agg == 'last' then call('HSET', s, 'cur', q)
  elseif u ~= '' and call('SISMEMBER', s .. ':k', u) == 0 and call('SADD', s .. ':u', u) == 1 then
    call('HINCRBYFLOAT', s, 'cur', 1)
  end
  call('HINCRBY', s, 'n', 1)
end
local function refold(s)
  local b = call('HMGET', s, 'base', 'bn', 'agg')
  call('HSET', s, 'cur', b[1] or '0', 'n', b[2] or '0')
  call('DEL', s .. ':u')
  for _, id in ipairs(call('ZRANGE', s .. ':o', 0, -1)) do
    local q, u = string.match(call('HGET', s .. ':p', id), '^%d+|([^|]*)|(.*)$')
    fold(s, b[3], q, u)
  end
end
local function drop(s, id) call('HDEL', s .. ':p', id); call('ZREM', s .. ':o', id) end
local function recorded(s, id)
  drop(s, id)
  local d = s .. ':d'
  call('ZADD', d, now(), id); call('ZREMRANGEBYRANK', d, 0, -${RECORDED_KEYS + 1}); call('EXPIRE', d, ${RECORDED_SECONDS})
end
local function touch(s) for _, x in ipairs({ '', ':p', ':o', ':u', ':k', ':r' }) do call('EXPIRE', s .. x, TTL) end end
-- The usage that takes from the allowance, or false when this copy cannot say.
local function counted(s, t)
  local v = call('HMGET', s, 'cur', 'base', 'counted', 'counted_gen', 'gen', 'trial_end', 'agg')
  -- Never stored, or the last total was stored by an older SDK.
  if not v[4] or v[4] ~= v[5] then return false end
  if v[6] ~= '' then
    -- In a free trial nothing recorded here takes from the allowance. Once it is
    -- over, only RevKeen knows which of the pending events it received in time.
    if t < tonumber(v[6]) then return v[3] end
    return false
  end
  local free = tonumber(v[2]) - tonumber(v[3])
  if free == 0 then return v[1] end
  if v[7] == 'sum' or v[7] == 'count' then return string.format('%.17g', tonumber(v[1]) - free) end
  return false -- max, last and count_unique cannot take usage away again
end
local function release(S) call('ZREM', P .. 'held', S); call('SREM', P .. 'dirty', S); call('HDEL', P .. 's:' .. S, 'loaded', 'dirty_at') end
local function mark(S, t)
  if not call('ZSCORE', P .. 'held', S) then return end
  local s = P .. 's:' .. S
  call('HINCRBY', s, 'chg', 1); call('HSETNX', s, 'dirty_at', int(t)); call('SADD', P .. 'dirty', S)
end
local function current(S, gen) return (call('HGET', P .. 's:' .. S, 'gen') or '0') == gen and call('ZSCORE', P .. 'held', S) end
local function stored(S, chg, as_of, customer)
  local s = P .. 's:' .. S
  call('HSET', s, 'as_of', as_of, 'loaded', '1'); call('HDEL', s, 'none_until'); call('HINCRBY', s, 'gen', 1)
  if (call('HGET', s, 'chg') or '0') == chg then call('HDEL', s, 'dirty_at'); call('SREM', P .. 'dirty', S)
  -- It changed while this answer was on its way, so it has to be read again.
  else call('SADD', P .. 'dirty', S) end
  touch(s)
  call('SADD', P .. 'c:' .. customer, S); call('EXPIRE', P .. 'c:' .. customer, TTL)
end
`;

const script = (body: string) => PRELUDE + body;

/** shard, idempotency key, S or "", aggregation, quantity, unique value, json, reservation or "" */
export const TRACK = script(`
local seq = call('INCR', P .. 'seq')
call('RPUSH', P .. 'q:' .. ARGV[2], int(seq) .. ' ' .. ARGV[8])
if ARGV[4] ~= '' then
  local s = P .. 's:' .. ARGV[4]
  if not call('ZSCORE', s .. ':d', ARGV[3]) and call('HSETNX', s .. ':p', ARGV[3], int(seq) .. '|' .. ARGV[6] .. '|' .. ARGV[7]) == 1 then
    call('ZADD', s .. ':o', seq, ARGV[3])
    call('HSETNX', s, 'agg', ARGV[5])
    fold(s, call('HGET', s, 'agg'), ARGV[6], ARGV[7])
  end
  -- Found only on the balance it was held on: usage elsewhere does not free it.
  call('ZREM', s .. ':r', ARGV[9])
  touch(s)
end
return 1`);

/**
 * S, reservation, quantity, limit or "" for the allowance, for how long
 * -> [1 or 0, what is left], or nothing when the balance is not loaded.
 * The check and the hold are one step, so parallel requests cannot pass a limit.
 */
export const RESERVE = script(`
local s, t = P .. 's:' .. ARGV[2], now()
local v = call('HMGET', s, 'loaded', 'cur', 'credited')
if not v[1] or not call('ZSCORE', P .. 'held', ARGV[2]) then return false end
call('ZREMRANGEBYSCORE', s .. ':r', '-inf', int(t))
local limit, used = tonumber(ARGV[5]), v[2] -- a limit of the merchant's own is on all usage
if not limit then
  limit, used = tonumber(v[3]), counted(s, t)
  if not used then return false end
end
local left, wanted = limit - tonumber(used), tonumber(ARGV[4])
for _, hold in ipairs(call('ZRANGE', s .. ':r', 0, -1)) do left = left - tonumber(string.match(hold, '|(.*)$')) end
-- 0.1 + 0.2 is a little more than 0.3 here, and must still fit in 0.3.
if wanted > left + 1e-9 then return { 0, tostring(left) } end
call('ZADD', s .. ':r', int(t + tonumber(ARGV[6])), ARGV[3]); touch(s)
return { 1, tostring(left - wanted) }`);

/** S, reservation */
export const FREE = script(
  `return call('ZREM', P .. 's:' .. ARGV[2] .. ':r', ARGV[3])`,
);

/**
 * (S, reservation or "")...: usage for S went to RevKeen without this Redis. No
 * server may use the copy until it is read again, and a total that was asked for
 * before this is refused, because it may not include that usage.
 */
export const FORGET = script(`
for i = 2, #ARGV, 2 do
  local s = P .. 's:' .. ARGV[i]
  call('ZREM', s .. ':r', ARGV[i + 1])
  if call('EXISTS', s) == 1 then call('HINCRBY', s, 'gen', 1); call('HDEL', s, 'loaded') end
end
return 1`);

/** S -> [held and loaded, cur, credited, start, end, subscription, as_of, dirty_at, none, benefits, now, counted] */
export const READ = script(`
local S, t = ARGV[2], now()
local v = call('HMGET', P .. 's:' .. S, 'loaded', 'cur', 'credited', 'start', 'end', 'sub', 'as_of', 'dirty_at', 'none_until', 'benefits')
if call('ZSCORE', P .. 'held', S) then call('ZADD', P .. 'held', int(t), S) else v[1] = false end
v[9] = tonumber(v[9]) and tonumber(v[9]) > t and '1' or false
v[11] = int(t)
v[12] = counted(P .. 's:' .. S, t)
return v`);

/** limit, S... -> per S: [gen, chg, now, keys, unique values not counted yet] */
export const BEGIN = script(`
local out, t = {}, int(now())
for i = 3, #ARGV do
  local S = ARGV[i]; local s = P .. 's:' .. S
  call('ZADD', P .. 'held', 'NX', t, S)
  local ids = call('ZRANGE', s .. ':o', 0, tonumber(ARGV[2]) - 1)
  local us, seen = {}, {}
  if #ids > 0 and call('HGET', s, 'agg') == 'count_unique' then
    for _, v in ipairs(call('HMGET', s .. ':p', unpack(ids))) do
      local u = string.match(v, '^%d+|[^|]*|(.*)$')
      if u ~= '' and not seen[u] and call('SISMEMBER', s .. ':k', u) == 0 then seen[u] = true; us[#us + 1] = u end
    end
  end
  local g = call('HMGET', s, 'gen', 'chg')
  out[#out + 1] = { g[1] or '0', g[2] or '0', t, ids, us }
end
return out`);

/** S, gen, chg, as_of, aggregation, total, count, credited, start, end, subscription, customer, counted, trial end, #keys, keys..., unique values... */
export const APPLY = script(`
local S = ARGV[2]; local s = P .. 's:' .. S
if not current(S, ARGV[3]) then return 0 end
local was = call('HMGET', s, 'sub', 'start')
if was[1] ~= ARGV[12] or was[2] ~= ARGV[10] then call('DEL', s .. ':k') end
call('HSET', s, 'agg', ARGV[6], 'base', ARGV[7], 'bn', ARGV[8], 'credited', ARGV[9], 'start', ARGV[10], 'end', ARGV[11],
  'sub', ARGV[12], 'counted', ARGV[14], 'trial_end', ARGV[15])
local n = tonumber(ARGV[16])
for i = 17, 16 + n do recorded(s, ARGV[i]) end
for i = 17 + n, #ARGV do call('SADD', s .. ':k', ARGV[i]) end
refold(s)
stored(S, ARGV[4], ARGV[5], ARGV[13])
call('HSET', s, 'counted_gen', call('HGET', s, 'gen'))
return 1`);

/** S, gen, chg, as_of, customer, json */
export const BENEFITS = script(`
if not current(ARGV[2], ARGV[3]) then return 0 end
call('HSET', P .. 's:' .. ARGV[2], 'benefits', ARGV[7])
stored(ARGV[2], ARGV[4], ARGV[5], ARGV[6])
return 1`);

/** S, for how long: there is nothing to show here */
export const NONE = script(`
release(ARGV[2])
local s = P .. 's:' .. ARGV[2]
call('HSET', s, 'none_until', int(now() + tonumber(ARGV[3]))); touch(s)
return 1`);

/** shard, token, lock ms, limit -> entries, or 0 when another process is sending */
export const TAKE = script(`
local lock, q = P .. 'lock:' .. ARGV[2], P .. 'q:' .. ARGV[2]
local owner = call('GET', lock)
if owner and owner ~= ARGV[3] then return 0 end
local rows = call('LRANGE', q, 0, tonumber(ARGV[5]) - 1)
if #rows == 0 then call('DEL', lock) else call('SET', lock, ARGV[3], 'PX', ARGV[4]) end
return rows`);

/** shard, token */
export const UNLOCK = script(`
if call('GET', P .. 'lock:' .. ARGV[2]) == ARGV[3] then call('DEL', P .. 'lock:' .. ARGV[2]) end
return 1`);

/** shard, token, how many were taken, #again, again..., then (outcome, S, key, seq)... */
export const SETTLE = script(`
if call('GET', P .. 'lock:' .. ARGV[2]) ~= ARGV[3] then return 0 end
local q, again, t, refolds = P .. 'q:' .. ARGV[2], tonumber(ARGV[5]), now(), {}
call('LTRIM', q, ARGV[4], -1)
for i = 5 + again, 6, -1 do call('LPUSH', q, ARGV[i]) end
for i = 6 + again, #ARGV, 4 do
  local S, id = ARGV[i + 1], ARGV[i + 2]; local s = P .. 's:' .. S
  if ARGV[i] == 'refused' then
    local v = call('HGET', s .. ':p', id)
    if v and string.match(v, '^%d+') == ARGV[i + 3] then drop(s, id); refolds[S] = true end
  elseif call('ZSCORE', P .. 'held', S) then
    if ARGV[i] == 'duplicate' then mark(S, t) end
  else
    recorded(s, id); call('HDEL', s, 'loaded')
  end
end
for S in pairs(refolds) do refold(P .. 's:' .. S) end
return 1`);

/** lock ms -> the cursor, or 0 when another process has asked recently */
export const PULL = script(`
if not call('SET', P .. 'pull', '1', 'NX', 'PX', ARGV[2]) then return 0 end
return call('HGET', P .. 'feed', 'cursor') or ''`);

/** cursor, reset, held for ms, #pairs, (customer, meter or "" for all)... */
export const FEED = script(`
local t = now()
for _, S in ipairs(call('ZRANGEBYSCORE', P .. 'held', '-inf', int(t - tonumber(ARGV[4])))) do release(S) end
if ARGV[3] == '1' then for _, S in ipairs(call('ZRANGE', P .. 'held', 0, -1)) do mark(S, t) end end
for i = 6, 5 + tonumber(ARGV[5]) * 2, 2 do
  for _, S in ipairs(call('SMEMBERS', P .. 'c:' .. ARGV[i])) do
    if string.sub(S, 1, #ARGV[i + 1]) == ARGV[i + 1] then mark(S, t) end
  end
end
call('HSET', P .. 'feed', 'cursor', ARGV[2])
return 1`);

/** customer: everything held for them may have changed */
export const CHANGED = script(`
local t = now()
for _, S in ipairs(call('SMEMBERS', P .. 'c:' .. ARGV[2])) do mark(S, t) end
return 1`);

/** limit -> S... */
export const DIRTY = script(`return call('SPOP', P .. 'dirty', ARGV[2])`);
/** S... */
export const REDIRTY = script(
  `for i = 2, #ARGV do call('SADD', P .. 'dirty', ARGV[i]) end return 1`,
);
/** json or "" -> json */
export const SETTINGS = script(`
if ARGV[2] ~= '' then call('SET', P .. 'settings', ARGV[2]) end
return call('GET', P .. 'settings') or ''`);
