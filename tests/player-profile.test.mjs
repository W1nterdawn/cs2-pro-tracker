import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from 'esbuild';

const result = await build({ entryPoints: ['worker/player-profile.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { servePlayerProfile, nextProfileToWarm } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`);

const DONK = 'e5e8e2a6-d716-4493-b949-e16965f41654', OTHER = '11111111-2222-4333-8444-555555555555';
const now = Date.parse('2026-12-31T04:00:00Z'), checkedAt = '2026-12-31T00:17:02.000Z';
const sample = id => ({ id, playedAt: '2026-12-29T18:23:43.000Z', map: 'dust2', result: 'W', kills: 48, deaths: 24, adr: 96.4, kr: 1.02, headshots: 50 });
const feed = { version: 1, observedAt: checkedAt, players: [{ id: DONK, name: 'donk', lookup: 'donk666', directoryTeam: 'Spirit', checkedAt, samples: [sample('m-new'), sample('m-1')] }] };
const live = (over = {}) => ({ updatedAt: new Date(now).toISOString(), historyAvailable: true, statsAvailable: true, ...over, player: {
  id: DONK, nickname: 'donk', faceitNickname: 'donk666', team: 'Spirit', avatar: 'a.png', elo: 5000, level: 10, lifetime: { matches: 9 }, frequentTeammates: [], ranking: {},
  recentMatches: [{ id: 'm-1', playedAt: '2026-12-20T00:00:00Z', result: 'W', score: '13-5', competitionName: 'Europe 5v5 Queue', kills: 20, deaths: 10, kd: 2, assists: 4 }], ...over.player } });
function setup(seed = {}) {
  const files = new Map(Object.entries({ 'public/v1.json': feed, ...seed })), jobs = [];
  let reads = 0;
  const bucket = {
    get: async key => files.has(key) ? { size: 100, json: async () => structuredClone(files.get(key)) } : null,
    put: async (key, body) => { files.set(key, JSON.parse(body)); },
    list: async () => ({ objects: [...files.keys()].map(key => ({ key, uploaded: new Date(now) })) }),
  };
  const get = (path, reply, at = now) => servePlayerProfile({ url: new URL('https://x.test/api/players/' + path), bucket, now: at, ctx: { waitUntil: job => jobs.push(job) }, read: async () => { reads++; return reply(); } });
  return { files, bucket, jobs, get, reads: () => reads };
}
const blocked = () => Response.json({ error: 'x' }, { status: 502 });
const key = `last-good/v2/player/id-${DONK}.json`;

test('a blocked FACEIT read still returns a pro profile with its archived history', async () => {
  const s = setup(), response = await s.get('donk666', blocked);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-cs2-profile'), 'archive');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { player } = await response.json();
  assert.deepEqual(player.recentMatches.map(m => m.id), ['m-new', 'm-1']);
  assert.equal(player.recentMatches[0].kd, 2);
  assert.equal(player.historyObservedAt, checkedAt);
  assert.equal(player.elo, null, 'missing values stay missing');
  assert.equal(s.files.has(key), false, 'a fallback is never stored as a live read');
});

test('archived matches pick up the avatar and score already in the match feed', async () => {
  const teams = [{ name: 'a', score: 7, players: [{ id: OTHER }] }, { name: 'b', score: 13, players: [{ id: DONK }] }];
  const s = setup({ 'last-good/v1/faceit-matches.json': { items: [{ id: 'm-new', teams, tracked: [{ id: DONK, avatar: 'pic.png' }] }] } });
  const { player } = await (await s.get('donk666', blocked)).json();
  assert.equal(player.avatar, 'pic.png');
  assert.equal(player.recentMatches[0].score, '13-7');
  assert.equal(player.recentMatches[1].score, null);
});

test('failed history is filled from storage while live ELO is kept, and is never stored', async () => {
  const s = setup(), response = await s.get('donk666', () => Response.json(live({ historyAvailable: false, player: { recentMatches: [] } })));
  const { player } = await response.json();
  assert.equal(player.elo, 5000);
  assert.equal(player.recentMatches.length, 2);
  assert.equal(player.recentSummary.wins, 2);
  assert.equal(response.headers.get('x-cs2-profile'), 'live-repaired');
  assert.equal(s.files.has(key), false);
});

test('complete reads are stored, served without another read, then refreshed in the background', async () => {
  const s = setup();
  assert.equal((await s.get('donk666', () => Response.json(live()))).headers.get('x-cs2-profile'), 'live');
  assert.ok(s.files.has(key));
  assert.equal((await s.get('donk666', blocked, now + 60_000)).headers.get('x-cs2-profile'), 'stored');
  assert.equal(s.reads(), 1);
  const stale = await s.get('donk666', blocked, now + 20 * 60_000);
  assert.equal(stale.headers.get('x-cs2-profile'), 'stored-stale');
  await Promise.all(s.jobs);
  assert.equal(s.reads(), 2);
  assert.equal((await stale.json()).player.elo, 5000);
});

test('an old stored profile merges newer archived matches and keeps recorded scores', async () => {
  const s = setup({ [key]: { version: 1, storedAt: now - 48 * 3600_000, payload: live() } });
  const { player } = await (await s.get('donk666', blocked)).json();
  assert.deepEqual(player.recentMatches.map(m => m.id), ['m-new', 'm-1']);
  assert.equal(player.recentMatches[1].score, '13-5');
  assert.equal(player.elo, 5000);
});

test('identity conflicts and unknown players are never answered from storage', async () => {
  const s = setup({ [`last-good/v2/player/id-${OTHER}.json`]: { version: 1, storedAt: now, payload: live({ player: { id: OTHER, nickname: 'someone', faceitNickname: 'someone' } }) } });
  assert.equal((await s.get(`donk666?playerId=${OTHER}`, () => Response.json({}, { status: 409 }))).status, 409);
  assert.equal((await s.get(`notsomeone?playerId=${OTHER}`, blocked)).status, 502);
  assert.equal((await s.get(`someone?playerId=${OTHER}`, blocked)).status, 200);
  assert.equal((await s.get('nobody_here', () => Response.json({}, { status: 404 }))).status, 404);
});

test('warming picks a tracked pro without a stored profile', async () => {
  const s = setup({ [key]: {} });
  const lookup = await nextProfileToWarm(s.bucket, now);
  assert.ok(lookup && lookup !== 'donk666');
});
