import { findTrackedPlayer } from '../app/data/tracked-players';
import { enrichProfileWithArchive } from '../app/lib/profile-archive';
import { summarizeLab, type LabFeed, type LabPlayer } from '../app/lib/pro-lab';
import type { FaceitMatch } from '../app/lib/faceit-matches';
import type { PlayerProfile, PlayerSample } from '../app/lib/tracker-types';
import { proCohort } from '../app/data/pro-cohort';
import { readProfileArchive } from './profile-data';

/*
 * Player profiles must not depend on one live FACEIT read. FACEIT's edge rejects
 * individual requests from Cloudflare at random (about 1 in 5 got through in the
 * collector's records), and one profile needs six of them. Order of preference:
 *   1. a complete stored profile (served at once, refreshed in the background)
 *   2. a live read, with missing history or statistics filled from storage
 *   3. the collector's archive, which holds the last 20 matches of each pro
 * Everything stored is real observed data and keeps its own observation time.
 */
export type ProfilePayload = { player: PlayerProfile; updatedAt?: string; historyAvailable?: boolean; statsAvailable?: boolean };
type Stored = { version: 1; storedAt: number; payload: ProfilePayload };
type Bucket = Pick<R2Bucket, 'get' | 'put'>;
type Background = Pick<ExecutionContext, 'waitUntil'>;
type Options = { url: URL; bucket?: Bucket; ctx: Background; read: () => Promise<Response>; now?: number };

const PREFIX = 'last-good/v2/player/';
const FRESH_MS = 10 * 60_000;
const STALE_MS = 6 * 3600_000;
const RETRY_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Last refresh attempt per profile in this isolate; stops a busy page from hammering FACEIT. */
const attempts = new Map<string, number>();

const same = (a: string | null | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();
const statFields = ['map', 'kills', 'deaths', 'assists', 'kd', 'kr', 'adr', 'headshots'] as const;

async function readStored(bucket: Bucket | undefined, key: string): Promise<Stored | null> {
  if (!bucket) return null;
  try {
    const object = await bucket.get(key);
    const value = object ? await object.json<Stored>() : null;
    return value?.version === 1 && value.payload?.player?.id && Array.isArray(value.payload.player.recentMatches) ? value : null;
  } catch { return null; }
}

async function store(bucket: Bucket | undefined, payload: ProfilePayload, now: number, nicknameKey: string | null) {
  if (!bucket) return;
  const body = JSON.stringify({ version: 1, storedAt: now, payload } satisfies Stored);
  const options = { httpMetadata: { contentType: 'application/json' } };
  const keys = new Set([`${PREFIX}id-${payload.player.id}.json`, ...(nicknameKey ? [nicknameKey] : [])]);
  await Promise.allSettled([...keys].map(key => bucket.put(key, body, options)));
}

const complete = (payload: ProfilePayload) => payload.historyAvailable !== false && payload.statsAvailable !== false;
const ratio = (kills: number | null, deaths: number | null) => kills != null && deaths ? Math.round(kills / deaths * 100) / 100 : null;

function archivedMatches(row: LabPlayer): PlayerSample[] {
  return row.samples.map(sample => ({ ...sample, mode: '5v5', score: null, opponent: null, competitionName: 'FACEIT', assists: null, kd: ratio(sample.kills, sample.deaths) }));
}

function summaries(matches: PlayerSample[]): Pick<PlayerProfile, 'recentSummary' | 'recentPerformance'> {
  const wins = matches.filter(m => m.result === 'W').length, losses = matches.filter(m => m.result === 'L').length;
  const sample = summarizeLab(matches, matches.length || 1), round = (value: number | null) => value == null ? null : Math.round(value * 100) / 100;
  return {
    recentSummary: { sampleSize: matches.length, wins, losses, // Stored matches older than 90 days have no result; do not report a rate from a handful.
      winRate: wins + losses && (wins + losses) * 2 >= matches.length ? Math.round(wins / (wins + losses) * 100) : null, streak: null },
    recentPerformance: { sampleSize: matches.filter(m => m.kills != null).length, kd: round(sample.kd.value), kr: round(sample.kr.value), adr: round(sample.adr.value), headshots: round(sample.headshots.value) },
  };
}

/** Real stored matches for a player whose live history could not be read, newest source first. */
function storedHistory(id: string, stored: Stored | null, feed: LabFeed): { matches: PlayerSample[]; observedAt: string } | null {
  const row = feed.players.find(player => player.id === id);
  const archivedAt = Date.parse(row?.checkedAt || '');
  const archived = row?.samples.length && Number.isFinite(archivedAt) ? { matches: archivedMatches(row), at: archivedAt } : null;
  const saved = stored?.payload.player.recentMatches.length ? { matches: stored.payload.player.recentMatches, at: stored.storedAt } : null;
  if (!archived && !saved) return null;
  const [first, second] = archived && (!saved || archived.at > saved.at) ? [archived, saved] : [saved!, archived];
  const older = new Map((second?.matches || []).map(match => [match.id, match]));
  const seen = new Set(first.matches.map(match => match.id));
  const merged = first.matches.map(match => {
    const previous = older.get(match.id);
    if (!previous) return match;
    const result = { ...match, score: match.score ?? previous.score, assists: match.assists ?? previous.assists, playedAt: match.playedAt ?? previous.playedAt };
    if (match.competitionName === 'FACEIT') result.competitionName = previous.competitionName;
    return result;
  });
  return { matches: [...merged, ...(second?.matches || []).filter(match => !seen.has(match.id))].slice(0, 30), observedAt: new Date(first.at).toISOString() };
}

/** A profile assembled only from the archive: identity and matches, no ELO, level or rank. */
function archiveProfile(id: string, feed: LabFeed): ProfilePayload | null {
  const row = feed.players.find(player => player.id === id);
  if (!row?.samples.length) return null;
  const tracked = findTrackedPlayer(row.lookup);
  const matches = archivedMatches(row);
  return { updatedAt: row.checkedAt || feed.observedAt, player: {
    id, nickname: row.name, faceitNickname: row.lookup, team: tracked?.team || row.directoryTeam, avatar: null, country: tracked?.country || null,
    elo: null, level: null, faceitUrl: null, ranking: { region: null, regionPosition: null, countryPosition: null }, lifetime: {},
    recentMaps: [], mapPool: [], frequentTeammates: [], recentMatches: matches, ...summaries(matches),
  } };
}

/** Avatar and final scores already collected by the FACEIT match feed. */
async function withFeedDetails(player: PlayerProfile, bucket: Bucket | undefined): Promise<PlayerProfile> {
  try {
    const object = await bucket?.get('last-good/v1/faceit-matches.json');
    const items = object ? (await object.json<{ items?: FaceitMatch[] }>()).items : null;
    if (!Array.isArray(items)) return player;
    const scores = new Map(items.flatMap(match => {
      const own = match.teams.findIndex(team => team.players.some(candidate => candidate.id === player.id));
      const mine = match.teams[own]?.score, theirs = match.teams[1 - own]?.score;
      return own >= 0 && mine != null && theirs != null ? [[match.id, `${mine}-${theirs}`] as const] : [];
    }));
    const avatar = items.flatMap(match => match.tracked).find(candidate => candidate.id === player.id && candidate.avatar)?.avatar || null;
    return { ...player, avatar: player.avatar || avatar, recentMatches: player.recentMatches.map(match => ({ ...match, score: match.score ?? scores.get(match.id) ?? null })) };
  } catch { return player; }
}

/** Fill gaps in a partial live profile; live values always win. */
export function repairProfile(payload: ProfilePayload, stored: Stored | null, feed: LabFeed): ProfilePayload {
  let player = payload.player;
  let historyObservedAt: string | undefined;
  if (payload.historyAvailable === false) {
    const history = storedHistory(player.id, stored, feed);
    if (history) {
      player = { ...player, recentMatches: history.matches, ...summaries(history.matches), frequentTeammates: stored?.payload.player.frequentTeammates || [] };
      historyObservedAt = history.observedAt;
    }
  } else if (payload.statsAvailable === false && stored) {
    const previous = new Map(stored.payload.player.recentMatches.map(match => [match.id, match]));
    player = { ...player, recentMatches: player.recentMatches.map(match => {
      const saved = previous.get(match.id);
      return saved ? { ...match, ...Object.fromEntries(statFields.map(key => [key, match[key] ?? saved[key]])) } : match;
    }) };
  }
  if (!Object.values(player.lifetime).some(value => value != null) && stored) player = { ...player, lifetime: stored.payload.player.lifetime };
  return { ...payload, player: historyObservedAt ? { ...player, historyObservedAt } : player };
}

function respond(payload: ProfilePayload, feed: LabFeed, source: string, now: number, cacheable = false) {
  const player = enrichProfileWithArchive(payload.player, feed, now);
  return Response.json({ ...payload, player }, { headers: { 'cache-control': cacheable ? 'public, max-age=60' : 'no-store', 'x-cs2-profile': source } });
}

async function liveProfile(read: () => Promise<Response>): Promise<{ response: Response | null; payload: ProfilePayload | null }> {
  try {
    const response = await read();
    if (!response.ok) return { response, payload: null };
    const payload = await response.clone().json() as ProfilePayload;
    return { response, payload: payload.player?.id && Array.isArray(payload.player.recentMatches) ? payload : null };
  } catch { return { response: null, payload: null }; }
}

export async function servePlayerProfile({ url, bucket, ctx, read, now = Date.now() }: Options): Promise<Response> {
  const requestedId = url.searchParams.get('playerId');
  let nickname = '';
  try { nickname = decodeURIComponent(url.pathname.split('/').pop() || '').trim(); } catch { /* the route rejects it */ }
  const tracked = findTrackedPlayer(nickname);
  // Invalid or contradictory identities are the route's to reject; storage never answers them.
  if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(nickname) || (requestedId && !UUID.test(requestedId)) || (tracked && (!tracked.faceitPlayerId || (requestedId && requestedId !== tracked.faceitPlayerId)))) return read();

  const id = tracked?.faceitPlayerId || requestedId;
  const nicknameKey = `${PREFIX}name-${nickname.toLowerCase()}.json`;
  const key = id ? `${PREFIX}id-${id}.json` : nicknameKey;
  const [found, feed] = await Promise.all([readStored(bucket, key), readProfileArchive(bucket)]);
  // An untracked link carries both a nickname and an ID; a stored profile must match both.
  const stored = found && (tracked || [found.payload.player.nickname, found.payload.player.faceitNickname].some(name => same(name, nickname))) ? found : null;

  const refresh = async () => {
    attempts.set(key, now);
    const live = await liveProfile(read);
    if (live.payload && complete(live.payload)) await store(bucket, live.payload, now, id ? null : nicknameKey);
    return live;
  };
  const age = stored ? now - stored.storedAt : Infinity;
  if (stored && age < STALE_MS) {
    if (age >= FRESH_MS && now - (attempts.get(key) || 0) > RETRY_MS) ctx.waitUntil(refresh().then(() => undefined, () => undefined));
    return respond(stored.payload, feed, age < FRESH_MS ? 'stored' : 'stored-stale', now, age < FRESH_MS);
  }

  // Finish the read even if the visitor leaves, so the next one finds a stored copy.
  const job = refresh();
  ctx.waitUntil(job.then(() => undefined, () => undefined));
  const { response, payload } = await job;
  if (payload && payload.historyAvailable === false) {
    const repaired = repairProfile(payload, stored, feed);
    return respond({ ...repaired, player: await withFeedDetails(repaired.player, bucket) }, feed, 'live-repaired', now);
  }
  if (payload) return respond(repairProfile(payload, stored, feed), feed, complete(payload) ? 'live' : 'live-repaired', now, complete(payload));
  if (response?.status === 404 && !tracked) return response;
  const fallback = stored?.payload || (id ? archiveProfile(id, feed) : null);
  if (fallback) {
    const history = storedHistory(fallback.player.id, stored, feed);
    const player = history ? { ...fallback.player, recentMatches: history.matches, historyObservedAt: history.observedAt, ...summaries(history.matches) } : fallback.player;
    return respond({ ...fallback, player: await withFeedDetails(player, bucket) }, feed, stored ? 'stored-old' : 'archive', now);
  }
  return response || Response.json({ error: 'FACEIT 数据暂时无法读取' }, { status: 502, headers: { 'cache-control': 'no-store' } });
}

/** The tracked pro whose stored profile is missing or oldest; refreshed when a location can reach FACEIT. */
export async function nextProfileToWarm(bucket: Pick<R2Bucket, 'list'> | undefined, now = Date.now()): Promise<string | null> {
  if (!bucket) return null;
  try {
    const listed = await bucket.list({ prefix: `${PREFIX}id-`, limit: 1000 });
    const uploaded = new Map(listed.objects.map(object => [object.key, object.uploaded.getTime()]));
    const oldest = proCohort.map(player => ({ lookup: player.lookup, at: uploaded.get(`${PREFIX}id-${player.id}.json`) || 0 })).sort((a, b) => a.at - b.at)[0];
    return oldest && now - oldest.at > 3600_000 ? oldest.lookup : null;
  } catch { return null; }
}
